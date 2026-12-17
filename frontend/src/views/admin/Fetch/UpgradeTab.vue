<template>
  <div class="tab-panel upgrade-tab">
    <!-- ===== 洗版统计与执行 ===== -->
    <section v-loading="planLoading" class="section-card">
      <div class="section-head">
        <h3 class="section-title">{{ t("admin.fetch.upgrade.stats") }}</h3>
        <div class="stat-chips">
          <el-tag type="warning">{{ t("admin.fetch.upgrade.pending", { count: upgradePlan?.belowBar ?? 0 }) }}</el-tag>
          <el-tag type="info">{{ t("admin.fetch.upgrade.cooled", { count: upgradePlan?.cooled ?? 0 }) }}</el-tag>
          <el-tag type="info">{{ t("admin.fetch.upgrade.attempted", { count: upgradePlan?.attempted ?? 0 }) }}</el-tag>
          <span v-if="upgradePlan" class="hint">{{ t("admin.fetch.upgrade.total", { count: upgradePlan.total }) }}</span>
        </div>
      </div>
      <div class="section-actions">
        <el-button type="primary" :loading="upgradeStarting" @click="doStartUpgrade">
          <MfIcon name="Download" />{{ t("admin.fetch.upgrade.start") }}
        </el-button>
        <el-button :loading="upgradeAttemptsResetting" @click="doResetUpgradeAttempts">
          {{ t("admin.fetch.upgrade.resetAttempts") }}
        </el-button>
        <el-button :loading="planLoading" @click="loadUpgradeStats()">
          <MfIcon name="RefreshCw" />{{ t("admin.fetch.upgrade.reload") }}
        </el-button>
      </div>
      <p class="section-desc action-hint">{{ t("admin.fetch.upgrade.autoContinueHint") }}</p>
    </section>

    <!-- ===== 洗版设置 ===== -->
    <section v-loading="upgradeConfigLoading" class="section-card">
      <div class="section-head">
        <h3 class="section-title">{{ t("admin.fetch.upgrade.settings") }}</h3>
      </div>
      <el-alert
        v-if="upgradeConfigLoadFailed"
        class="load-alert"
        type="error"
        :closable="false"
        show-icon
        :title="t('admin.fetch.upgrade.configLoadFailed')"
      />
      <el-form label-position="top" class="upgrade-form" @submit.prevent>
        <div class="config-grid">
          <el-form-item :label="t('admin.fetch.upgrade.batchLimit')">
            <el-input-number v-model="upgradeConfig.batchLimit" :min="1" :max="500" controls-position="right" />
          </el-form-item>
          <el-form-item class="span-2" :label="t('admin.fetch.upgrade.losslessRoot')">
            <el-input v-model="upgradeConfig.losslessRoot" :placeholder="t('admin.fetch.upgrade.losslessRootPlaceholder')" />
            <div class="hint">{{ t("admin.fetch.upgrade.losslessRootHint") }}</div>
          </el-form-item>
          <el-form-item :label="t('admin.fetch.upgrade.upgradeCooldownDays')">
            <el-input-number v-model="upgradeConfig.upgradeCooldownDays" :min="1" :max="365" :step="1" controls-position="right" />
            <div class="hint">{{ t("admin.fetch.upgrade.upgradeCooldownDaysHint") }}</div>
          </el-form-item>
          <el-form-item :label="t('admin.fetch.upgrade.upgradeAutoEnabled')">
            <el-switch v-model="upgradeConfig.upgradeAutoEnabled" />
            <div class="hint">{{ t("admin.fetch.upgrade.upgradeAutoEnabledHint") }}</div>
          </el-form-item>
          <el-form-item :label="t('admin.fetch.upgrade.upgradeAutoIntervalDays')">
            <el-input-number
              v-model="upgradeConfig.upgradeAutoIntervalDays"
              :min="1"
              :max="365"
              :step="1"
              controls-position="right"
              :disabled="!upgradeConfig.upgradeAutoEnabled"
            />
            <div class="hint">{{ t("admin.fetch.upgrade.upgradeAutoIntervalDaysHint") }}</div>
          </el-form-item>
          <el-form-item :label="t('admin.fetch.upgrade.upgradeAutoTimeOfDay')">
            <el-input
              v-model="upgradeConfig.upgradeAutoTimeOfDay"
              placeholder="03:00"
              class="time-input"
              :disabled="!upgradeConfig.upgradeAutoEnabled"
            />
            <div class="hint">{{ t("admin.fetch.upgrade.upgradeAutoTimeOfDayHint") }}</div>
          </el-form-item>
          <el-form-item :label="t('admin.fetch.upgrade.upgradeAutoContinue')">
            <el-switch v-model="upgradeConfig.upgradeAutoContinue" />
            <div class="hint">{{ t("admin.fetch.upgrade.upgradeAutoContinueHint") }}</div>
          </el-form-item>
        </div>

        <!-- 目标门槛：后端固定由洗版档给出，前端只读展示，不参与保存 -->
        <div class="threshold-block">
          <div class="threshold-head">
            <span class="threshold-title">{{ t("admin.fetch.upgrade.thresholdTitle") }}</span>
            <span class="hint">{{ t("admin.fetch.upgrade.thresholdHint") }}</span>
          </div>
          <div class="threshold-grid">
            <div class="threshold-item">
              <span class="threshold-label">{{ t("admin.fetch.upgrade.compressedMinKbps") }}</span>
              <strong class="threshold-value">{{ formatKbps(upgradeConfig.compressedMinKbps) }}</strong>
              <span class="hint">{{ t("admin.fetch.upgrade.compressedMinKbpsHint") }}</span>
            </div>
            <div class="threshold-item">
              <span class="threshold-label">{{ t("admin.fetch.upgrade.uncompressedMinKbps") }}</span>
              <strong class="threshold-value">{{ formatKbps(upgradeConfig.uncompressedMinKbps) }}</strong>
              <span class="hint">{{ t("admin.fetch.upgrade.uncompressedMinKbpsHint") }}</span>
            </div>
          </div>
        </div>

        <div class="section-actions">
          <span v-if="upgradeDirty" class="dirty-chip">{{ t("admin.fetch.unsavedChanges") }}</span>
          <el-button
            type="primary"
            :loading="upgradeSaving"
            :disabled="!upgradeConfigLoaded || upgradeSaving || !upgradeDirty"
            @click="saveUpgradeConfig"
          >
            {{ t("admin.fetch.upgrade.save") }}
          </el-button>
        </div>
      </el-form>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ElMessage, ElMessageBox } from "element-plus";
import { apiErrorText } from "@/utils/apiError";
import {
  getUpgradeConfig,
  getUpgradePlan,
  resetUpgradeAttempts,
  startUpgradeTask,
  updateUpgradeConfig,
  type UpgradePlan,
} from "@/api/fetch";
import type { UpgradeConfigForm } from "./types";
import { shortId } from "./jobFormat";

const props = defineProps<{ active: boolean }>();
const emit = defineEmits<{ (e: "navigate", tab: "upgradeJobs"): void }>();
const { t } = useI18n();

function defaultUpgradeConfig(): UpgradeConfigForm {
  return {
    sourceIds: [],
    batchLimit: 20,
    losslessRoot: "",
    compressedMinKbps: 700,
    uncompressedMinKbps: 1400,
    upgradeCooldownDays: 30,
    upgradeAutoEnabled: false,
    upgradeAutoIntervalDays: 30,
    upgradeAutoTimeOfDay: "03:00",
    upgradeAutoContinue: true,
  };
}

// ---------- 洗版设置 ----------
const upgradeConfig = reactive<UpgradeConfigForm>(defaultUpgradeConfig());
const upgradeConfigLoading = ref(false);
const upgradeConfigLoaded = ref(false);
const upgradeConfigLoadFailed = ref(false);
const upgradeSaving = ref(false);
const upgradeBaseline = ref("");

const upgradeDirty = computed(
  () => upgradeConfigLoaded.value && serializeUpgradeConfig() !== upgradeBaseline.value,
);

function serializeUpgradeConfig(): string {
  return JSON.stringify(upgradeConfig);
}

/** 规范化 HH:mm；非法返回 null。 */
function normalizeTimeOfDay(raw: unknown): string | null {
  const s = String(raw ?? "").trim();
  if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(s)) return null;
  const [h, m] = s.split(":");
  return `${h.padStart(2, "0")}:${m}`;
}

async function loadUpgradeConfig(): Promise<void> {
  upgradeConfigLoading.value = true;
  try {
    const remote = await getUpgradeConfig();
    const merged = defaultUpgradeConfig();
    Object.assign(merged, remote);
    if (!Array.isArray(merged.sourceIds)) merged.sourceIds = [];
    // 冷却/定时四件套钳制（与后端 PUT 校验同口径）：整数 1-365 + HH:mm 格式。
    merged.upgradeCooldownDays = Math.min(365, Math.max(1, Math.floor(Number(merged.upgradeCooldownDays) || 30)));
    merged.upgradeAutoEnabled = !!merged.upgradeAutoEnabled;
    merged.upgradeAutoIntervalDays = Math.min(
      365,
      Math.max(1, Math.floor(Number(merged.upgradeAutoIntervalDays) || 30)),
    );
    if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(String(merged.upgradeAutoTimeOfDay ?? ""))) {
      merged.upgradeAutoTimeOfDay = "03:00";
    }
    if (merged.upgradeAutoContinue == null) merged.upgradeAutoContinue = true;
    Object.assign(upgradeConfig, merged);
    upgradeConfigLoaded.value = true;
    upgradeConfigLoadFailed.value = false;
    upgradeBaseline.value = serializeUpgradeConfig();
  } catch (e: any) {
    upgradeConfigLoadFailed.value = true;
    ElMessage.error(apiErrorText(e, t("admin.fetch.upgrade.configLoadFailed")));
  } finally {
    upgradeConfigLoading.value = false;
  }
}

async function saveUpgradeConfig(): Promise<void> {
  if (!upgradeConfigLoaded.value) {
    ElMessage.warning(t("admin.fetch.config.notLoaded"));
    return;
  }
  const time = normalizeTimeOfDay(upgradeConfig.upgradeAutoTimeOfDay);
  if (!time) {
    ElMessage.warning(t("admin.fetch.config.timeInvalid"));
    return;
  }
  upgradeConfig.upgradeAutoTimeOfDay = time;
  upgradeSaving.value = true;
  try {
    // 目标门槛（compressedMinKbps / uncompressedMinKbps）由后端固定、仅展示，不随 PUT 提交。
    const { compressedMinKbps: _c, uncompressedMinKbps: _u, ...payload } = upgradeConfig;
    await updateUpgradeConfig(payload);
    upgradeBaseline.value = serializeUpgradeConfig();
    ElMessage.success(t("admin.fetch.upgrade.saved"));
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("admin.fetch.upgrade.saveFailed")));
  } finally {
    upgradeSaving.value = false;
  }
}

// ---------- 洗版统计 ----------
const planLoading = ref(false);
const upgradeStarting = ref(false);
const upgradeAttemptsResetting = ref(false);
const upgradePlan = ref<UpgradePlan | null>(null);

function formatKbps(n?: number): string {
  return n == null ? "-" : `${n} kbps`;
}

// silent=true 用于页签内的轮询：不闪「刷新统计」按钮的 loading，也不重复弹错误提示。
async function loadUpgradeStats(opts?: { silent?: boolean }): Promise<void> {
  const silent = opts?.silent === true;
  if (!silent) planLoading.value = true;
  try {
    upgradePlan.value = await getUpgradePlan();
  } catch (e: any) {
    if (!silent) ElMessage.error(apiErrorText(e, t("admin.fetch.upgrade.loadFailed")));
  } finally {
    if (!silent) planLoading.value = false;
  }
}

// 洗版统计轮询：任务在后台自动续批时，统计必须自己动起来。
// 只在「洗版」页签可见期间跑；页面隐藏（切到别的浏览器页签）时空转一次不发请求。
const UPGRADE_STATS_POLL_MS = 5000;
let upgradeStatsPoll: ReturnType<typeof setInterval> | null = null;
function stopUpgradeStatsPoll(): void {
  if (upgradeStatsPoll) {
    clearInterval(upgradeStatsPoll);
    upgradeStatsPoll = null;
  }
}
function startUpgradeStatsPoll(): void {
  stopUpgradeStatsPoll();
  upgradeStatsPoll = setInterval(() => {
    if (document.hidden) return;
    void loadUpgradeStats({ silent: true });
  }, UPGRADE_STATS_POLL_MS);
}

async function doStartUpgrade(): Promise<void> {
  upgradeStarting.value = true;
  try {
    // 全库范围触发（不带 songIds）：一批终态后自动续下一批，重启容器也会接上。
    const job = await startUpgradeTask({ limit: upgradeConfig.batchLimit });
    ElMessage.success(t("admin.fetch.upgrade.started", { id: shortId(job?.id) }));
    emit("navigate", "upgradeJobs");
    // 建批即预记冷却 → 本轮可洗数应立刻下降；这里主动拉一次，避免切回统计页签前看到旧数。
    void loadUpgradeStats({ silent: true });
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("admin.fetch.upgrade.startFailed")));
  } finally {
    upgradeStarting.value = false;
  }
}

// 清空洗版冷却记录：下一次所有歌都可重新触发洗版。
async function doResetUpgradeAttempts(): Promise<void> {
  try {
    await ElMessageBox.confirm(
      t("admin.fetch.upgrade.resetAttemptsConfirm"),
      t("admin.fetch.upgrade.resetAttempts"),
      { type: "warning" },
    );
  } catch {
    return;
  }
  upgradeAttemptsResetting.value = true;
  try {
    const cleared = await resetUpgradeAttempts();
    ElMessage.success(t("admin.fetch.upgrade.resetAttemptsDone", { count: cleared }));
    await loadUpgradeStats();
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("admin.fetch.upgrade.resetAttemptsFailed")));
  } finally {
    upgradeAttemptsResetting.value = false;
  }
}

function onActivate(): void {
  if (!upgradeConfigLoaded.value) void loadUpgradeConfig();
  void loadUpgradeStats();
  startUpgradeStatsPoll();
}
function onDeactivate(): void {
  stopUpgradeStatsPoll();
}

onMounted(() => {
  if (props.active) onActivate();
});
watch(
  () => props.active,
  (v) => {
    if (v) onActivate();
    else onDeactivate();
  },
);
onUnmounted(stopUpgradeStatsPoll);

async function refresh(): Promise<void> {
  await Promise.all([loadUpgradeConfig(), loadUpgradeStats()]);
}

defineExpose({ refresh });
</script>

<style lang="scss" scoped>
.tab-panel { max-width: 1200px; }
.section-card {
  border: 1px solid var(--mf-border-2);
  background: var(--mf-surface-1);
  border-radius: 12px;
  padding: 18px 20px;
  margin-bottom: 16px;
}
.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.section-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--fnos-text-primary);
}
.section-desc {
  margin: 0 0 12px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--fnos-text-tertiary);
}
.action-hint { margin: 12px 0 0; }
.section-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-top: 14px;
}
.stat-chips {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.hint { font-size: 12px; color: var(--fnos-text-tertiary); line-height: 1.6; }
.load-alert { margin-bottom: 12px; }
.config-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 4px 20px;
  align-items: start;
}
.config-grid .span-2 { grid-column: span 2; }
.upgrade-form :deep(.el-form-item) { margin-bottom: 16px; }
.time-input { width: 120px; }
.threshold-block {
  border-top: 1px dashed var(--mf-border-2);
  padding-top: 14px;
  margin-top: 4px;
}
.threshold-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.threshold-title { font-size: 13px; font-weight: 600; color: var(--fnos-text-secondary); }
.threshold-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 12px;
}
.threshold-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border: 1px solid var(--mf-border-1);
  border-radius: 8px;
  background: var(--mf-fill-1);
}
.threshold-label { font-size: 12px; color: var(--fnos-text-secondary); }
.threshold-value { font-size: 18px; font-weight: 600; color: var(--fnos-text-primary); }
.dirty-chip {
  font-size: 12px;
  color: var(--el-color-warning);
  white-space: nowrap;
}

@media (max-width: 768px) {
  .section-card { padding: 14px; }
  .config-grid { grid-template-columns: 1fr; }
  .config-grid .span-2 { grid-column: auto; }
  .section-actions { gap: 8px; }
}
</style>
