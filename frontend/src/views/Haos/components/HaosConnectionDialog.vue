<template>
  <el-dialog
    :model-value="modelValue"
    :append-to-body="true"
    :title="t('haos.connection.settings')"
    width="520px"
    class="haos-conn-dialog"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="haos-conn">
      <div class="haos-conn__hint">{{ t("haos.connection.hint") }}</div>
      <label class="haos-conn__label">{{ t("haos.connection.url") }}</label>
      <el-input
        v-model="url"
        :placeholder="t('haos.connection.urlPlaceholder')"
        maxlength="300"
        @keyup.enter="onSave"
      />
      <label class="haos-conn__label">{{ t("haos.connection.token") }}</label>
      <el-input
        v-model="token"
        type="password"
        show-password
        :placeholder="configured ? t('haos.connection.tokenPlaceholderKeep') : t('haos.connection.tokenPlaceholderNew')"
        maxlength="4096"
        autocomplete="off"
        @keyup.enter="onSave"
      />
      <div class="haos-conn__switch">
        <el-switch v-model="allowSelfSigned" :active-text="t('haos.connection.selfSigned')" />
      </div>
    </div>
    <template #footer>
      <el-button v-if="configured" type="danger" plain :loading="saving" @click="onDisconnect">
        {{ t("haos.connection.disconnect") }}
      </el-button>
      <el-button @click="emit('update:modelValue', false)">{{ t("haos.editor.cancel") }}</el-button>
      <el-button type="primary" :loading="saving" @click="onSave">{{ t("haos.connection.save") }}</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ElMessage, ElMessageBox } from "element-plus";
import { deleteHaosUserConfig, saveHaosUserConfig } from "../api";
import type { HaosStatus } from "../types";

const props = defineProps<{
  modelValue: boolean;
  configured: boolean;
  initialUrl?: string;
  initialAllowSelfSigned?: boolean;
}>();

const emit = defineEmits<{
  (e: "update:modelValue", value: boolean): void;
  (e: "saved", status: HaosStatus): void;
  (e: "disconnected", status: HaosStatus): void;
}>();

const { t } = useI18n();
const url = ref("");
const token = ref("");
const allowSelfSigned = ref(false);
const saving = ref(false);

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return;
    url.value = props.initialUrl ?? "";
    token.value = "";
    allowSelfSigned.value = props.initialAllowSelfSigned === true;
  },
);

function validUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return ["http:", "https:", "ws:", "wss:"].includes(u.protocol.toLowerCase()) && !!u.hostname;
  } catch {
    return false;
  }
}

async function onSave(): Promise<void> {
  if (!validUrl(url.value)) {
    ElMessage.warning(t("haos.connection.urlInvalid"));
    return;
  }
  if (!props.configured && !token.value.trim()) {
    ElMessage.warning(t("haos.connection.tokenRequired"));
    return;
  }
  saving.value = true;
  try {
    const status = await saveHaosUserConfig({
      haUrl: url.value.trim(),
      ...(token.value.trim() ? { haToken: token.value.trim() } : {}),
      allowSelfSigned: allowSelfSigned.value,
    });
    ElMessage.success(t("haos.connection.saved"));
    emit("saved", status);
    emit("update:modelValue", false);
  } catch (e: any) {
    ElMessage.error(e?.message || t("haos.connection.saveFailed"));
  } finally {
    saving.value = false;
  }
}

async function onDisconnect(): Promise<void> {
  try {
    await ElMessageBox.confirm(t("haos.connection.disconnectConfirm"), t("haos.connection.settings"), {
      confirmButtonText: t("haos.connection.disconnect"),
      cancelButtonText: t("haos.editor.cancel"),
      type: "warning",
    });
  } catch {
    return;
  }
  saving.value = true;
  try {
    const status = await deleteHaosUserConfig();
    ElMessage.success(t("haos.connection.disconnected"));
    emit("disconnected", status);
    emit("update:modelValue", false);
  } catch (e: any) {
    ElMessage.error(e?.message || t("haos.connection.saveFailed"));
  } finally {
    saving.value = false;
  }
}
</script>

<style lang="scss" scoped>
.haos-conn {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 4px 2px 8px;
}
.haos-conn__hint {
  font-size: 12px;
  line-height: 1.6;
  color: var(--fnos-text-secondary);
  background: var(--mf-fill-1);
  border: 1px solid var(--mf-border-1);
  border-radius: 8px;
  padding: 10px 12px;
}
.haos-conn__label {
  font-size: 13px;
  font-weight: 600;
  color: var(--fnos-text-primary);
}
.haos-conn__switch {
  padding-top: 4px;
}
</style>
