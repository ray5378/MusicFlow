<template>
  <el-dialog
    :model-value="modelValue"
    :title="t('groups.airplayBufferTitle')"
    width="440px"
    :append-to-body="true"
    @update:model-value="(v: any) => emit('update:modelValue', !!v)"
    @open="syncFromProps"
  >
    <div class="al-body">
      <div v-if="name" class="al-device">{{ name }}</div>
      <div v-if="targets.length > 1" class="al-count">{{ t("groups.airplayBufferGroupTargets", { n: targets.length }) }}</div>
      <p class="al-desc">{{ t('groups.airplayBufferDesc') }}</p>
      <el-select v-model="value" style="width: 100%" :disabled="saving">
        <el-option :label="t('groups.airplayBufferAuto')" :value="0" />
        <el-option v-for="ms in options" :key="ms" :label="`${ms} ms`" :value="ms" />
      </el-select>
    </div>
    <template #footer>
      <el-button @click="emit('update:modelValue', false)">{{ t("common.cancel") }}</el-button>
      <el-button type="primary" :loading="saving" @click="save">{{ t("common.save") }}</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
// ==================== C-14/O-03:按设备 AP2 抖动缓冲深度 ====================
//
// 与 MA `buffer_depth` 同量级(Automatic / 500–3000ms)。后端：
//   airplay_device_state.ap2_latency_ms(0=自动) → bridgePrepare.ap2.latencyMin。
// 0 = 自动(跟随 MF_AIRPLAY_AP2_LATENCY_MS / AP2_DEFAULT_LATENCY_FRAMES)。
//
// 入口由后端 playerPage 行 action(`component:"airplay-latency"`)在 AP2 capable
// 且 manage 权限时下发，壳只负责弹窗与 PUT。
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { ElMessage } from "element-plus";
import api from "@/api";
import { apiErrorText } from "@/utils/apiError";

const props = defineProps<{
  modelValue: boolean;
  /** 单设备入口(设备行 action)。 */
  deviceId?: string;
  /** 组入口:批量写组内全部 AP2 capable 成员。 */
  deviceIds?: string[];
  name?: string;
  latencyMs?: number;
}>();
const emit = defineEmits<{
  (e: "update:modelValue", v: boolean): void;
  (e: "saved"): void;
}>();

const { t } = useI18n();
const PRESET = [500, 1000, 2000, 3000];
const value = ref(0);
const saving = ref(false);

/** 写目标:组入口优先 deviceIds,单设备入口回落 deviceId。 */
const targets = computed(() => {
  const list = (props.deviceIds ?? []).filter((x) => typeof x === "string" && x.length > 0);
  if (list.length > 0) return list;
  return props.deviceId ? [props.deviceId] : [];
});

/** 预设档 + 当前落库值(兼容经 API 写入的非预设值，避免下拉空白)。 */
const options = computed(() => {
  const cur = props.latencyMs && props.latencyMs > 0 ? [props.latencyMs] : [];
  return Array.from(new Set([...PRESET, ...cur])).sort((a, b) => a - b);
});

function syncFromProps(): void {
  value.value = props.latencyMs && props.latencyMs > 0 ? props.latencyMs : 0;
}

async function save(): Promise<void> {
  if (targets.value.length === 0) return;
  saving.value = true;
  try {
    // 组入口 = 逐台写同一值(每台落库,便于单设备后续单独覆盖)。
    for (const id of targets.value) {
      await api.put(`/rest/api/v1/airplay/devices/${encodeURIComponent(id)}/ap2-latency`, {
        latencyMs: value.value,
      });
    }
    ElMessage.success(t("groups.airplayBufferSaved"));
    emit("saved");
    emit("update:modelValue", false);
  } catch (e) {
    ElMessage.error(apiErrorText(e, t("common.saveFailed")));
  } finally {
    saving.value = false;
  }
}
</script>

<style scoped>
.al-body { display: flex; flex-direction: column; gap: 10px; }
.al-device { font-size: 13px; color: var(--fnos-text-secondary); }
.al-count { font-size: 12px; color: var(--fnos-text-tertiary); }
.al-desc { margin: 0; font-size: 12px; color: var(--fnos-text-tertiary); line-height: 1.6; }
</style>
