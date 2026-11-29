<template>
  <el-dialog
    :model-value="modelValue"
    :title="t('groups.airplayPairTitle')"
    width="420px"
    :append-to-body="true"
    @update:model-value="(v: any) => emit('update:modelValue', !!v)"
    @closed="onClosed"
  >
    <div class="form-tip">{{ t('groups.airplayPairTip', { name: displayName }) }}</div>
    <el-input
      v-model="pin"
      class="pair-pin-input"
      :placeholder="t('groups.airplayPairPh')"
      maxlength="4"
      inputmode="numeric"
      clearable
      @input="onPinInput"
      @keyup.enter="submit"
    />
    <div class="form-tip">{{ t('groups.airplayPairPinHint') }}</div>
    <template #footer>
      <el-button @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</el-button>
      <el-button type="primary" :loading="pairing" :disabled="pin.length !== 4" @click="submit">
        {{ t('groups.airplayPairSubmit') }}
      </el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { ElMessage } from "element-plus";
import api from "@/api";
import { apiErrorText } from "@/utils/apiError";

const props = defineProps<{
  modelValue: boolean;
  deviceId: string;
  name?: string;
}>();

const emit = defineEmits<{
  (e: "update:modelValue", value: boolean): void;
  (e: "paired"): void;
  (e: "closed"): void;
}>();

const { t } = useI18n();
const pin = ref("");
const pairing = ref(false);
const displayName = computed(() => props.name || "");

function failText(rawCode: string): string {
  switch (rawCode) {
    case "ap2-pin": return t("groups.airplayPairErrPin");
    case "ap2-timeout": return t("groups.airplayPairErrTimeout");
    case "ap2-persist": return t("groups.airplayPairErrPersist");
    case "ap2-unsupported": return t("groups.airplayPairErrUnsupported");
    case "ap2-fail": return t("groups.airplayPairErrFail");
    case "INVALID_PARAM": return t("groups.airplayPairErrInvalid");
    case "UNAVAILABLE": return t("groups.airplayPairErrTimeout");
    case "INTERNAL": return t("groups.airplayPairErrPersist");
    case "UPSTREAM_ERROR": return t("groups.airplayPairErrFail");
    default: return "";
  }
}

function onPinInput(v: string): void {
  pin.value = String(v || "").replace(/\D/g, "").slice(0, 4);
}

function reset(): void {
  pin.value = "";
  pairing.value = false;
}

function onClosed(): void {
  reset();
  emit("closed");
}

async function submit(): Promise<void> {
  if (!props.deviceId || pairing.value) return;
  const code = pin.value.trim();
  if (!/^\d{4}$/.test(code)) {
    ElMessage.warning(t("groups.airplayPairPinInvalid"));
    return;
  }
  pairing.value = true;
  try {
    await api.post(`/rest/api/v1/airplay/devices/${encodeURIComponent(props.deviceId)}/pair`, { pin: code });
    ElMessage.success(t("groups.airplayPairOk", { name: displayName.value }));
    emit("paired");
    emit("update:modelValue", false);
  } catch (e: unknown) {
    const body = (e as any)?.response?.data || {};
    const rawCode = String(body.ap2Code || body.code || "");
    ElMessage.error(failText(rawCode) || apiErrorText(e, t("groups.airplayPairErrFail")));
  } finally {
    pairing.value = false;
  }
}
</script>

<style lang="scss" scoped>
.form-tip { font-size: 12px; color: var(--fnos-text-tertiary); margin-top: 6px; }
.pair-pin-input {
  margin-top: 10px;
  :deep(.el-input__inner) {
    letter-spacing: 8px; text-align: center;
    font-size: 20px; font-variant-numeric: tabular-nums;
  }
}
</style>
