<template>
  <el-dialog
    :model-value="modelValue"
    :title="t('groups.sendspinEsphomeDialogTitle', { name })"
    width="520px"
    :append-to-body="true"
    @update:model-value="(v: any) => emit('update:modelValue', !!v)"
    @open="open"
    @closed="onClosed"
  >
    <div class="device-esphome-state">
      <span class="device-link-status" :class="connected ? 'is-on' : 'is-off'">
        <span class="dot" />{{ connected ? t('groups.sendspinLinkOn') : t('groups.sendspinLinkOff') }}
      </span>
      <span class="device-esphome-state-text">
        {{ connected
          ? t('groups.sendspinEsphomeOnHint', { port })
          : t('groups.sendspinEsphomeOffHint') }}
      </span>
    </div>

    <div class="device-esphome-title">{{ t('groups.sendspinEsphomeTitle') }}</div>
    <div class="device-esphome-desc">{{ t('groups.sendspinEsphomeDesc') }}</div>
    <div class="device-esphome-fields">
      <el-input
        v-model="psk"
        type="password"
        show-password
        clearable
        :placeholder="t('groups.sendspinEsphomeKeyPh')"
        :disabled="!canManage"
      />
      <el-input-number v-model="port" :min="1" :max="65535" size="small" style="width: 120px" :disabled="!canManage" />
    </div>
    <div class="device-esphome-actions">
      <el-button size="small" :loading="testing" :disabled="!canManage" @click="testConnection">
        <MfIcon name="Cable" />{{ t('groups.sendspinTest') }}
      </el-button>
      <el-button size="small" type="primary" :loading="saving" :disabled="!canManage" @click="save">
        {{ t('groups.sendspinEsphomeSave') }}
      </el-button>
      <el-button
        v-if="pskConfigured"
        size="small"
        type="danger"
        plain
        :loading="saving"
        :disabled="!canManage"
        @click="clear"
      >{{ t('groups.sendspinEsphomeClear') }}</el-button>
    </div>
    <div v-if="result" class="test-result" :class="{ ok: result.success }">{{ result.message }}</div>
    <div v-else-if="pskConfigured" class="device-esphome-status">{{ t('groups.sendspinEsphomeConfigured') }}</div>
    <div v-if="!canManage" class="form-tip">{{ t('groups.sendspinEsphomeAdminOnly') }}</div>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import api from "@/api";
import { apiErrorText } from "@/utils/apiError";
import { useAuthStore } from "@/stores/auth";
import { PERM } from "@/utils/perms";

const props = defineProps<{
  modelValue: boolean;
  clientId: string;
  name?: string;
}>();

const emit = defineEmits<{
  (e: "update:modelValue", value: boolean): void;
  (e: "closed"): void;
  (e: "changed"): void;
}>();

const { t } = useI18n();
const authStore = useAuthStore();
const canManage = computed(() => authStore.isAdmin || authStore.hasPerm(PERM.RENDERER_MANAGE));

const psk = ref("");
const port = ref(6053);
const pskConfigured = ref(false);
const connected = ref(false);
const testing = ref(false);
const saving = ref(false);
const result = ref<{ success: boolean; message: string } | null>(null);

function probeMessage(d: any): string {
  switch (d?.errorCode) {
    case "no_psk": return t("groups.sendspinTestMissingKey");
    case "no_host": return t("groups.sendspinTestOffline");
    case "timeout": return t("groups.sendspinTestTimeout");
    case "auth": return t("groups.sendspinTestAuth");
    case "network": return t("groups.sendspinTestNetwork");
    default: return t("groups.sendspinTestFailed", { error: d?.error || "unknown" });
  }
}

/** @param withPsk 只在刚打开、用户还没输入时回填密钥。 */
function applyState(d: any, withPsk: boolean): void {
  if (!d) return;
  pskConfigured.value = !!d.pskConfigured;
  connected.value = !!d.connected;
  port.value = Number(d.port) || 6053;
  if (withPsk && typeof d.psk === "string") psk.value = d.psk;
}

async function fetchState(): Promise<any | null> {
  if (!props.clientId) return null;
  try {
    const res = await api.get(`/rest/api/v1/sendspin/devices/${encodeURIComponent(props.clientId)}/esphome`);
    return res.data || null;
  } catch {
    return null;
  }
}

function open(): void {
  psk.value = "";
  result.value = null;
  testing.value = false;
  saving.value = false;
  void fetchState().then((d) => applyState(d, true));
}

function reset(): void {
  psk.value = "";
  result.value = null;
  testing.value = false;
  saving.value = false;
}

function onClosed(): void {
  reset();
  emit("closed");
}

async function refreshState(): Promise<void> {
  applyState(await fetchState(), false);
}

async function save(): Promise<void> {
  if (!props.clientId || saving.value) return;
  const value = psk.value.trim();
  if (!value) {
    result.value = { success: false, message: t("groups.sendspinEsphomeKeyEmpty") };
    return;
  }
  saving.value = true;
  result.value = null;
  try {
    const res = await api.put(
      `/rest/api/v1/sendspin/devices/${encodeURIComponent(props.clientId)}/esphome`,
      { psk: value, port: port.value },
    );
    if (res.data?.success) {
      pskConfigured.value = true;
      psk.value = "";
      result.value = {
        success: true,
        message: res.data?.online
          ? t("groups.sendspinEsphomeSavedOnline")
          : t("groups.sendspinEsphomeSavedOffline"),
      };
      await refreshState();
      emit("changed");
    }
  } catch (e: unknown) {
    result.value = { success: false, message: apiErrorText(e, t("common.operationFailed")) };
  } finally {
    saving.value = false;
  }
}

async function clear(): Promise<void> {
  if (!props.clientId || saving.value) return;
  saving.value = true;
  result.value = null;
  try {
    const res = await api.put(
      `/rest/api/v1/sendspin/devices/${encodeURIComponent(props.clientId)}/esphome`,
      { psk: "", port: port.value },
    );
    if (res.data?.success) {
      pskConfigured.value = false;
      result.value = { success: true, message: t("groups.sendspinEsphomeCleared") };
      await refreshState();
      emit("changed");
    }
  } catch (e: unknown) {
    result.value = { success: false, message: apiErrorText(e, t("common.operationFailed")) };
  } finally {
    saving.value = false;
  }
}

async function testConnection(): Promise<void> {
  if (!props.clientId || testing.value) return;
  const value = psk.value.trim();
  if (!value && !pskConfigured.value) {
    result.value = { success: false, message: t("groups.sendspinTestMissingKey") };
    return;
  }
  testing.value = true;
  result.value = null;
  try {
    const res = await api.post(
      `/rest/api/v1/sendspin/devices/${encodeURIComponent(props.clientId)}/esphome/test`,
      { psk: value, port: port.value },
      { timeout: 20000 },
    );
    const d = res.data || {};
    if (!d.ok) {
      result.value = { success: false, message: probeMessage(d) };
      return;
    }
    const name = d.deviceName || d.host || "";
    const version = d.esphomeVersion || "";
    const p = Array.isArray(d.players) && d.players.length ? d.players[0] : null;
    result.value = p
      ? {
          success: true,
          message: t("groups.sendspinTestOkWithState", {
            host: d.host,
            name,
            version,
            state: p.stateName,
            volume: Math.round((p.volume || 0) * 100),
          }),
        }
      : { success: true, message: t("groups.sendspinTestOk", { host: d.host, name, version }) };
    await refreshState();
  } catch (e: unknown) {
    result.value = { success: false, message: apiErrorText(e, t("groups.sendspinTestFailed", { error: "unknown" })) };
  } finally {
    testing.value = false;
  }
}
</script>

<style lang="scss" scoped>
.form-tip { font-size: 12px; color: var(--fnos-text-tertiary); margin-top: 6px; }
.device-link-status {
  display: inline-flex; align-items: center; gap: 4px;
  margin-left: 6px; padding: 0 7px; border-radius: 8px;
  font-size: 11px; line-height: 18px; white-space: nowrap;
  border: 1px solid transparent;
  .dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex: none; }
  &.is-on { color: var(--fnos-green); background: rgba(107, 171, 69, 0.14); border-color: rgba(107, 171, 69, 0.35); }
  &.is-off { color: var(--fnos-text-muted); background: rgba(255, 255, 255, 0.06); border-color: rgba(255, 255, 255, 0.1); }
}
.device-esphome-state { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-bottom: 12px;
  .device-link-status { margin-left: 0; }
  .device-esphome-state-text { font-size: 12px; color: var(--fnos-text-tertiary); }
}
.device-esphome-title { font-size: 13px; font-weight: 600; color: var(--fnos-text-primary); }
.device-esphome-desc { margin-top: 4px; font-size: 12px; line-height: 1.6; color: var(--fnos-text-tertiary); }
.device-esphome-fields { margin-top: 10px; display: flex; gap: 8px; align-items: center; }
.device-esphome-actions { margin-top: 10px; display: flex; gap: 8px; }
.device-esphome-status { margin-top: 8px; font-size: 12px; color: var(--fnos-text-tertiary); }
.test-result { margin-top: 8px; font-size: 13px; color: var(--el-color-danger); &.ok { color: var(--el-color-success); } }
</style>
