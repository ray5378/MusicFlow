<template>
  <el-dialog
    :model-value="modelValue"
    :title="t('groups.sendspinDeviceVolumeTitle', { name })"
    width="480px"
    :append-to-body="true"
    @update:model-value="(v: any) => emit('update:modelValue', !!v)"
    @open="open"
    @closed="onClosed"
  >
    <div class="form-tip">{{ t('groups.sendspinDeviceVolumeTip') }}</div>

    <div class="device-vol-row">
      <MfIcon
        :name="muted ? 'VolumeX' : 'Volume2'"
        :size="18"
        class="device-vol-icon"
        :class="{ muted, 'is-off': !ready }"
        @click="toggleMute"
      />
      <el-slider
        class="device-vol-slider"
        :model-value="volume"
        :min="0"
        :max="100"
        :show-tooltip="false"
        :disabled="!ready"
        @input="onVolumeInput"
      />
      <span class="device-vol-num" :class="{ 'is-off': !ready }">{{ volume }}</span>
    </div>
    <div v-if="!ready" class="device-vol-hint">{{ t('groups.sendspinDeviceVolumeOffHint') }}</div>
    <div v-else class="device-vol-hint ok">{{ t('groups.sendspinDeviceVolumeOnHint', { port }) }}</div>

    <div class="device-vol-foot">
      <span class="device-link-status" :class="ready ? 'is-on' : 'is-off'">
        <span class="dot" />{{ ready ? t('groups.sendspinLinkOn') : t('groups.sendspinLinkOff') }}
      </span>
      <el-button v-if="canManage" size="small" text @click="emit('open-esphome')">
        <MfIcon name="KeyRound" />{{ t('groups.sendspinEsphomeKey') }}
      </el-button>
    </div>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { ElMessage } from "element-plus";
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
  (e: "open-esphome"): void;
  (e: "closed"): void;
}>();

const { t } = useI18n();
const authStore = useAuthStore();
const canManage = computed(() => authStore.isAdmin || authStore.hasPerm(PERM.RENDERER_MANAGE));

const volume = ref(0);
const muted = ref(false);
const ready = ref(false);
const port = ref(6053);

let volumeTimer: ReturnType<typeof setTimeout> | null = null;

function writeMessage(code: string): string {
  switch (code) {
    case "no-bridge": return t("groups.sendspinWriteNoBridge");
    case "not-connected": return t("groups.sendspinWriteNotConnected");
    case "no-entity": return t("groups.sendspinWriteNoEntity");
    default: return t("groups.sendspinWriteFailed");
  }
}

function applyState(d: any): void {
  if (!d) return;
  port.value = Number(d.port) || 6053;
  ready.value = !!d.connected;
  if (typeof d.volume === "number") volume.value = d.volume;
  muted.value = !!d.muted;
}

async function fetchState(): Promise<void> {
  if (!props.clientId) return;
  try {
    const res = await api.get(`/rest/api/v1/sendspin/devices/${encodeURIComponent(props.clientId)}/esphome`);
    applyState(res.data || null);
  } catch {
    // 保持当前 UI，不打断已渲染的弹窗。
  }
}

function open(): void {
  volume.value = 0;
  muted.value = false;
  ready.value = false;
  port.value = 6053;
  void fetchState();
}

function reset(): void {
  if (volumeTimer) {
    clearTimeout(volumeTimer);
    volumeTimer = null;
  }
}

function onClosed(): void {
  reset();
  emit("closed");
}

function onVolumeInput(v: number | number[]): void {
  const val = Array.isArray(v) ? v[0] : v;
  volume.value = val;
  if (volumeTimer) clearTimeout(volumeTimer);
  volumeTimer = setTimeout(() => { void postVolume(val); }, 250);
}

async function postVolume(val: number): Promise<void> {
  if (!props.clientId) return;
  try {
    const res = await api.put(
      `/rest/api/v1/sendspin/devices/${encodeURIComponent(props.clientId)}/esphome/volume`,
      { volume: val },
    );
    if (!res.data?.success) ElMessage.error(writeMessage(res.data?.code || ""));
  } catch (e: unknown) {
    ElMessage.error(apiErrorText(e, t("groups.sendspinWriteFailed")));
  }
}

async function toggleMute(): Promise<void> {
  if (!props.clientId || !ready.value) return;
  const next = !muted.value;
  try {
    const res = await api.put(
      `/rest/api/v1/sendspin/devices/${encodeURIComponent(props.clientId)}/esphome/muted`,
      { muted: next },
    );
    if (res.data?.success) muted.value = next;
    else ElMessage.error(writeMessage(res.data?.code || ""));
  } catch (e: unknown) {
    ElMessage.error(apiErrorText(e, t("groups.sendspinWriteFailed")));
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
.device-vol-foot { margin-top: 14px; display: flex; align-items: center; gap: 8px;
  .device-link-status { margin-left: 0; }
}
.device-vol-row {
  display: flex; align-items: center; gap: 10px; margin-top: 14px;
  .device-vol-icon {
    flex: none; color: var(--fnos-text-secondary); cursor: pointer; transition: color 0.15s;
    &:hover { color: var(--fnos-text-primary); }
    &.muted { color: var(--fnos-red); }
    &.is-off { color: var(--fnos-text-muted); cursor: not-allowed; }
  }
  .device-vol-slider { flex: 1; }
  .device-vol-num {
    flex: none; min-width: 34px; text-align: right;
    font-size: 13px; color: var(--fnos-text-secondary); font-variant-numeric: tabular-nums;
    &.is-off { color: var(--fnos-text-muted); }
  }
}
.device-vol-hint {
  margin-top: 4px; font-size: 12px; color: var(--fnos-text-muted);
  &.ok { color: var(--fnos-text-tertiary); }
}
</style>
