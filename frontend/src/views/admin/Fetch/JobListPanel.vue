<!--
  MusicFetch 任务列表面板（可复用）。
  ------------------------------------------------------------------------------
  「下载任务」与「洗版任务」现在是两个独立 tab，但列表本身完全同构 —— 只是要看的
  job kind 不同。与其把上百行模板复制两份（迟早漂移），不如抽成这个面板，由 props
  的 `kinds` 决定拉哪几类任务：
    - 下载任务 tab：kinds = ["search", "import", "library", "retry", "manual"]（全部非洗版）
    - 洗版任务 tab：kinds = ["upgrade"]
  面板自带筛选、轮询、详情弹窗与逐条操作；父组件用 `ref.refresh()` 刷新，并传入
  `active` 控制轮询只在可见页签进行。
-->
<template>
  <div class="job-list-panel">
    <div class="jobs-toolbar">
      <div class="jobs-filters">
        <span class="hint">{{ t('admin.fetch.jobs.autoRefreshHint') }}</span>
        <el-select v-model="statusFilter" size="small" class="filter-select" @change="refresh">
          <el-option :label="t('admin.fetch.jobs.filterAll')" value="" />
          <el-option v-for="s in jobStatusOptions" :key="s" :label="statusText(s)" :value="s" />
        </el-select>
        <el-select v-model="limit" size="small" class="limit-select" @change="refresh">
          <el-option label="10" :value="10" />
          <el-option label="20" :value="20" />
          <el-option label="50" :value="50" />
          <el-option label="100" :value="100" />
        </el-select>
      </div>
      <el-button size="small" :loading="jobsLoading" @click="refresh"><MfIcon name="RefreshCw" />{{ t('admin.fetch.jobs.refresh') }}</el-button>
      <el-button size="small" type="danger" plain @click="doClearJobs">{{ t('admin.fetch.jobs.clearAll') }}</el-button>
    </div>

    <el-alert v-if="jobsError" type="error" :closable="false" :title="jobsError" class="jobs-error" />

    <el-table v-if="jobs.length" :data="jobs" stripe v-loading="jobsLoading" @row-dblclick="openDetail">
      <el-table-column :label="t('admin.fetch.jobs.colId')" width="120">
        <template #default="{ row }"><span class="mono">{{ shortId(row.id) }}</span></template>
      </el-table-column>
      <el-table-column v-if="kinds.length > 1" :label="t('admin.fetch.jobs.colKind')" width="100">
        <template #default="{ row }">{{ kindText(row.kind) }}</template>
      </el-table-column>
      <el-table-column :label="t('admin.fetch.jobs.colStatus')" width="110">
        <template #default="{ row }">
          <el-tag :type="statusTagType(row.status)" size="small">{{ statusText(row.status) }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column :label="t('admin.fetch.jobs.colTotal')" width="80" align="center">
        <template #default="{ row }">{{ row.counts?.total ?? 0 }}</template>
      </el-table-column>
      <el-table-column :label="t('admin.fetch.jobs.colDone')" width="80" align="center">
        <template #default="{ row }">{{ row.counts?.done ?? 0 }}</template>
      </el-table-column>
      <el-table-column :label="t('admin.fetch.jobs.colFailed')" width="80" align="center">
        <template #default="{ row }"><span :class="{ 'cell-fail': (row.counts?.failed ?? 0) > 0 }">{{ row.counts?.failed ?? 0 }}</span></template>
      </el-table-column>
      <el-table-column :label="t('admin.fetch.jobs.colSkipped')" width="80" align="center">
        <template #default="{ row }">{{ row.counts?.skipped ?? 0 }}</template>
      </el-table-column>
      <el-table-column :label="t('admin.fetch.jobs.colBytes')" width="110">
        <template #default="{ row }">{{ formatBytes(row.counts?.bytes) }}</template>
      </el-table-column>
      <el-table-column :label="t('admin.fetch.jobs.colCreatedAt')" width="150">
        <template #default="{ row }">{{ formatDateTime(row.createdAt) }}</template>
      </el-table-column>
      <el-table-column :label="t('admin.fetch.jobs.colActions')" width="250" fixed="right">
        <template #default="{ row }">
          <el-button size="small" @click="openDetail(row)">{{ t('admin.fetch.jobs.view') }}</el-button>
          <el-button v-if="isActiveStatus(row.status)" size="small" plain @click="doCancel(row)">{{ t('admin.fetch.jobs.cancel') }}</el-button>
          <el-button v-if="isActiveStatus(row.status)" size="small" type="danger" plain @click="doForceStop(row)">{{ t('admin.fetch.jobs.forceStop') }}</el-button>
          <el-button v-if="!isActiveStatus(row.status)" size="small" type="danger" plain @click="doDeleteJob(row)">{{ t('admin.fetch.jobs.delete') }}</el-button>
        </template>
      </el-table-column>
    </el-table>
    <EmptyState
      v-else-if="!jobsLoading"
      icon="box"
      :title="emptyTitle || t('admin.fetch.jobs.emptyTitle')"
      :description="emptyHint || t('admin.fetch.jobs.emptyDesc')"
      compact
    />

    <!-- ===== 任务详情 ===== -->
    <el-dialog v-model="detailVisible" :title="t('admin.fetch.jobs.detailTitle')" width="min(1160px, 96vw)" :append-to-body="true">
      <div v-if="detail" v-loading="detailLoading" class="detail-body">
        <div class="detail-head">
          <div class="detail-meta">
            <span class="mono">{{ detail.id }}</span>
            <el-tag :type="statusTagType(detail.status)" size="small">{{ statusText(detail.status) }}</el-tag>
          </div>
          <div class="detail-counts">
            <span>{{ t('admin.fetch.jobs.colTotal') }}: {{ detail.counts?.total ?? 0 }}</span>
            <span>{{ t('admin.fetch.jobs.colDone') }}: {{ detail.counts?.done ?? 0 }}</span>
            <span v-if="(detail.counts?.failed ?? 0) > 0" class="cell-fail">{{ t('admin.fetch.jobs.colFailed') }}: {{ detail.counts.failed }}</span>
            <span>{{ t('admin.fetch.jobs.colSkipped') }}: {{ detail.counts?.skipped ?? 0 }}</span>
            <span>{{ t('admin.fetch.jobs.colBytes') }}: {{ formatBytes(detail.counts?.bytes) }}</span>
            <span>{{ t('admin.fetch.jobs.duration') }}: {{ jobDuration(detail) }}</span>
          </div>
        </div>
        <el-alert
          v-if="detail.error"
          type="error"
          :closable="false"
          :title="t('admin.fetch.jobs.jobError', { error: detail.error })"
        />
        <div class="detail-actions">
          <el-button size="small" type="warning" :disabled="!(detail.counts?.failed ?? 0)" @click="doRetryAll">
            <MfIcon name="RotateCcw" />{{ t('admin.fetch.jobs.retryAll') }}
          </el-button>
          <el-button v-if="isActiveStatus(detail.status)" size="small" plain @click="doCancel(detail)">{{ t('admin.fetch.jobs.cancel') }}</el-button>
          <el-button v-if="isActiveStatus(detail.status)" size="small" type="danger" plain @click="doForceStop(detail)">{{ t('admin.fetch.jobs.forceStop') }}</el-button>
        </div>
        <el-table v-if="detail.items && detail.items.length" :data="detail.items" stripe size="small" class="detail-table">
          <el-table-column :label="t('admin.fetch.jobs.detailColSong')" min-width="170">
            <template #default="{ row }">
              <div class="song-cell">
                <span class="song-title">{{ row.title }}</span>
                <span v-if="row.artist" class="song-artist">{{ row.artist }}</span>
              </div>
            </template>
          </el-table-column>
          <el-table-column :label="t('admin.fetch.jobs.detailColStatus')" width="110">
            <template #default="{ row }">
              <el-tag :type="statusTagType(row.status)" size="small">{{ statusText(row.status) }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column :label="t('admin.fetch.jobs.detailColSource')" width="120">
            <template #default="{ row }">{{ sourceText(row.chosen) }}</template>
          </el-table-column>
          <el-table-column :label="t('admin.fetch.jobs.detailColQuality')" width="150">
            <template #default="{ row }">{{ qualityText(row.chosen) }}</template>
          </el-table-column>
          <el-table-column :label="t('admin.fetch.jobs.detailColError')" min-width="150" show-overflow-tooltip>
            <template #default="{ row }">
              <span v-if="row.errorCode" class="cell-fail">{{ errorText(row.errorCode) }}</span>
              <span v-else-if="row.errorMsg">{{ row.errorMsg }}</span>
            </template>
          </el-table-column>
          <el-table-column :label="t('admin.fetch.jobs.detailColPath')" min-width="180" show-overflow-tooltip>
            <template #default="{ row }"><span class="mono">{{ row.finalPath || '-' }}</span></template>
          </el-table-column>
          <el-table-column :label="t('admin.fetch.jobs.detailColReplaced')" min-width="200" show-overflow-tooltip>
            <template #default="{ row }">
              <span v-if="row.replaced">
                {{ t('admin.fetch.jobs.replaced') }}
                <span class="mono">{{ replacedText(row.replaced) }}</span>
              </span>
            </template>
          </el-table-column>
          <el-table-column :label="t('admin.fetch.jobs.detailColActions')" width="90">
            <template #default="{ row }">
              <el-button size="small" :disabled="!canRetryItem(row.status)" @click="retryItem(row)">{{ t('admin.fetch.jobs.retry') }}</el-button>
            </template>
          </el-table-column>
        </el-table>
        <div v-else class="hint empty-items">{{ t('admin.fetch.jobs.noItems') }}</div>
      </div>
      <div v-else v-loading="detailLoading" class="detail-empty">
        <span v-if="detailError" class="hint">{{ detailError }}</span>
      </div>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, watch, onMounted, onUnmounted } from "vue";
import { useI18n } from "vue-i18n";
import { ElMessage, ElMessageBox } from "element-plus";
import EmptyState from "@/components/EmptyState.vue";
import { apiErrorText } from "@/utils/apiError";
import {
  listFetchJobs,
  getFetchJob,
  drainJob,
  forceStopJob,
  clearFetchJobs,
  deleteFetchJob,
  retryFetchJob,
} from "@/api/fetch";
import type { FetchJobSummary, FetchJobDetail } from "@/api/fetch";
import {
  isActiveStatus,
  statusText as fmtStatusText,
  statusTagType,
  errorText as fmtErrorText,
  kindText as fmtKindText,
  shortId,
  formatBytes,
  formatDateTime,
  jobDuration,
  sourceText,
  qualityText,
  replacedText,
  type TFn,
} from "./jobFormat";

const props = withDefaults(
  defineProps<{
    /** 只拉这几类任务（后端 kind IN 过滤）。下载面板传全部非洗版，洗版面板传 ["upgrade"]。 */
    kinds: string[];
    /** 是否在挂载时立即拉一次。 */
    immediate?: boolean;
    /** 当前页签是否可见：不可见时停止轮询，避免后台空转请求。 */
    active?: boolean;
    /** 空状态标题/说明覆盖（洗版列表与下载列表文案不同）。 */
    emptyTitle?: string;
    emptyHint?: string;
  }>(),
  { immediate: true, active: true },
);

const emit = defineEmits<{ (e: "created", payload: { id: string }): void }>();

const { t } = useI18n();
const tt = t as unknown as TFn;

// 模板里保持与原实现同名的薄封装，避免大面积改模板。
const statusText = (s?: string) => fmtStatusText(tt, s);
const errorText = (c?: string) => fmtErrorText(tt, c);
const kindText = (k?: string) => fmtKindText(tt, k);

const jobs = ref<FetchJobSummary[]>([]);
const jobsLoading = ref(false);
const jobsError = ref("");
const statusFilter = ref("");
// 默认只显示最近 10 条历史；下拉可切 20/50/100 查看更多。
const limit = ref(10);
const jobStatusOptions = ["pending", "running", "done", "partial", "cancelled", "failed"];

async function fetchJobList(): Promise<FetchJobSummary[]> {
  return listFetchJobs({
    limit: limit.value,
    status: statusFilter.value || undefined,
    kinds: props.kinds,
  });
}

function listKey(): string {
  return `${statusFilter.value}\u0000${limit.value}\u0000${props.kinds.join(",")}`;
}

// 单飞（single-flight）：挂载时的首次拉取、父组件切 tab / 新建任务后的 `refresh()`、以及
// 2s 轮询 `pollTick()` 都走 `fetchListOnce()` —— **参数相同**的并发调用复用同一个在途请求，
// 避免重复打接口、也避免同 key 的两个请求互相覆盖（旧响应盖新）。参数不同（用户改了筛选/
// 条数）的刷新各自独立，不会被合并吞掉。
let inflight: { key: string; promise: Promise<FetchJobSummary[]> } | null = null;

/** 带单飞的列表拉取（手动刷新 + 轮询共用）。 */
function fetchListOnce(): Promise<FetchJobSummary[]> {
  const key = listKey();
  if (inflight && inflight.key === key) return inflight.promise;
  const promise = fetchJobList().finally(() => {
    if (inflight?.key === key) inflight = null;
  });
  inflight = { key, promise };
  return promise;
}

async function refresh() {
  jobsLoading.value = true;
  jobsError.value = "";
  try {
    jobs.value = await fetchListOnce();
    ensurePolling();
  } catch (e: any) {
    jobsError.value = apiErrorText(e, t("admin.fetch.jobs.loadFailed"));
  } finally {
    jobsLoading.value = false;
  }
}

// 进行中的任务每 2 秒轮询一次；全部结束/取消后自动停止。
let pollTimer: ReturnType<typeof setInterval> | null = null;

function hasActiveJobs(): boolean {
  return jobs.value.some((j) => isActiveStatus(j.status));
}
function ensurePolling() {
  if (props.active && hasActiveJobs()) {
    if (!pollTimer) pollTimer = setInterval(pollTick, 2000);
  } else {
    stopPolling();
  }
}
function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}
async function pollTick() {
  if (!props.active || document.hidden) return;
  try {
    // 走 fetchListOnce（而非直接 fetchJobList）：与手动刷新共用单飞，避免同 key 并发的两个
    // 请求互相覆盖（旧响应盖新）。2026-10-16 修正。
    jobs.value = await fetchListOnce();
    if (detailVisible.value && detailId.value) {
      const d = await getFetchJob(detailId.value);
      if (d) detail.value = d;
    }
  } catch {
    /* 轮询失败静默，下个 tick 再试 */
  }
  if (!props.active || !hasActiveJobs()) stopPolling();
}

// ---------- 任务详情 ----------
const detailVisible = ref(false);
const detailId = ref("");
const detail = ref<FetchJobDetail | null>(null);
const detailLoading = ref(false);
// 详情拉取失败时的占位文案（2026-10-16 修正）：以前失败只弹一个瞬时 toast、弹窗正文空白。
const detailError = ref("");

async function openDetail(job: any) {
  detailId.value = job.id;
  detailVisible.value = true;
  detailLoading.value = true;
  detailError.value = "";
  try {
    detail.value = await getFetchJob(job.id);
    ensurePolling();
  } catch (e: any) {
    detail.value = null;
    detailError.value = apiErrorText(e, t("admin.fetch.jobs.detailFailed"));
    ElMessage.error(detailError.value);
  } finally {
    detailLoading.value = false;
  }
}

// 删除单条任务记录（仅终态；运行中先取消）。
async function doDeleteJob(job: any) {
  try {
    await ElMessageBox.confirm(
      t("admin.fetch.jobs.deleteConfirm", { id: shortId(job.id) }),
      t("admin.fetch.jobs.delete"),
      { type: "warning" },
    );
  } catch {
    return;
  }
  try {
    await deleteFetchJob(job.id);
    ElMessage.success(t("admin.fetch.jobs.deleted"));
    if (detailVisible.value && detailId.value === job.id) detailVisible.value = false;
    await refresh();
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("admin.fetch.jobs.deleteFailed")));
  }
}

// 一键清空任务记录（只清终态）。
async function doClearJobs() {
  try {
    await ElMessageBox.confirm(t("admin.fetch.jobs.clearConfirm"), t("admin.fetch.jobs.clearAll"), {
      type: "warning",
    });
  } catch {
    return;
  }
  try {
    const r = await clearFetchJobs();
    ElMessage.success(t("admin.fetch.jobs.cleared", { n: r.cleared ?? 0 }));
    await refresh();
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("admin.fetch.jobs.clearFailed")));
  }
}

// 二次确认弹窗文案：主句 + 后果清单（列表）两段结构，别糊成一坨。
function confirmHtml(intro: string, items: string[]): string {
  const lis = items.map((s) => `<li style="margin:2px 0;">${s}</li>`).join("");
  return `<div><p style="margin:0 0 8px;">${intro}</p><ul style="margin:0;padding-left:18px;">${lis}</ul></div>`;
}

// 取消（排空式停止）：确认后把在途 + 缓存待转码的歌跑完并落地，未开始条目落取消。
async function doCancel(job: any) {
  try {
    await ElMessageBox.confirm(
      confirmHtml(t("admin.fetch.jobs.cancelConfirm", { id: shortId(job.id) }), [
        t("admin.fetch.jobs.cancelConsequence1"),
        t("admin.fetch.jobs.cancelConsequence2"),
        t("admin.fetch.jobs.cancelConsequence3"),
        t("admin.fetch.jobs.cancelConsequence4"),
        t("admin.fetch.jobs.cancelConsequence5"),
      ]),
      t("admin.fetch.jobs.cancel"),
      { type: "warning", dangerouslyUseHTMLString: true },
    );
  } catch {
    return;
  }
  try {
    await drainJob(job.id);
    ElMessage.success(t("admin.fetch.jobs.cancelled"));
    await refresh();
    if (detailVisible.value && detailId.value === job.id && detail.value) {
      const d = await getFetchJob(job.id);
      if (d) detail.value = d;
    }
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("admin.fetch.jobs.cancelFailed")));
  }
}

// 完全停止（硬终止）：确认后立刻中断在途下载与转码，未完成条目不落地。
async function doForceStop(job: any) {
  try {
    await ElMessageBox.confirm(
      confirmHtml(t("admin.fetch.jobs.forceStopConfirm", { id: shortId(job.id) }), [
        t("admin.fetch.jobs.forceStopConsequence1"),
        t("admin.fetch.jobs.forceStopConsequence2"),
        t("admin.fetch.jobs.forceStopConsequence3"),
        t("admin.fetch.jobs.forceStopConsequence4"),
      ]),
      t("admin.fetch.jobs.forceStop"),
      { type: "error", dangerouslyUseHTMLString: true },
    );
  } catch {
    return;
  }
  try {
    await forceStopJob(job.id);
    ElMessage.success(t("admin.fetch.jobs.forceStopRequested"));
    await refresh();
    if (detailVisible.value && detailId.value === job.id && detail.value) {
      const d = await getFetchJob(job.id);
      if (d) detail.value = d;
    }
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("admin.fetch.jobs.forceStopFailed")));
  }
}

// 顶部按钮：重试当前任务的全部失败项（job 级端点，onlyFailed）。
async function doRetryAll() {
  if (!detail.value) return;
  try {
    const newId = await retryFetchJob(detail.value.id, { onlyFailed: true });
    // 后端无可重试条目时返回 jobId:null（2026-10-16 修正：以前直接把 null 当成功弹「重试已开始 -」）。
    if (!newId) {
      ElMessage.warning(t("admin.fetch.jobs.retryNone"));
      return;
    }
    ElMessage.success(t("admin.fetch.jobs.retryStarted", { id: shortId(newId) }));
    detailVisible.value = false;
    emit("created", { id: newId });
    await refresh();
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("admin.fetch.jobs.retryFailed")));
  }
}

// 逐曲重试：同走 job 级端点，传 targetIds 只重试该曲（targetId 缺失时退回只重试失败项）。
function canRetryItem(s?: string): boolean {
  return s === "failed" || s === "skipped" || s === "cancelled";
}
async function retryItem(item: any) {
  try {
    const opts = detail.value && item.targetId
      ? { targetIds: [item.targetId as string] }
      : { onlyFailed: true };
    const newId = await retryFetchJob(detailId.value, opts);
    if (!newId) {
      ElMessage.warning(t("admin.fetch.jobs.retryNone"));
      return;
    }
    ElMessage.success(t("admin.fetch.jobs.retryStarted", { id: shortId(newId) }));
    detailVisible.value = false;
    emit("created", { id: newId });
    await refresh();
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("admin.fetch.jobs.retryFailed")));
  }
}

onMounted(() => {
  if (props.immediate && props.active) void refresh();
});
watch(
  () => props.active,
  (v) => {
    if (v) void refresh();
    else stopPolling();
  },
);
onUnmounted(stopPolling);

defineExpose({ refresh });
</script>

<style lang="scss" scoped>
.hint { font-size: 12px; color: var(--fnos-text-tertiary); line-height: 1.6; }
.mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
.cell-fail { color: var(--mf-red-text); font-weight: 600; }

.jobs-toolbar {
  display: flex; justify-content: space-between; align-items: center;
  flex-wrap: wrap; gap: 12px; margin-bottom: 12px;
}
.jobs-filters { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.filter-select { width: 140px; }
.limit-select { width: 100px; }
.jobs-error { margin-bottom: 12px; }

.detail-body { min-height: 120px; }
.detail-empty { min-height: 160px; }
.detail-head { display: flex; justify-content: space-between; align-items: flex-start; flex-wrap: wrap; gap: 10px; margin-bottom: 10px; }
.detail-meta { display: flex; align-items: center; gap: 10px; }
.detail-counts { display: flex; gap: 14px; flex-wrap: wrap; font-size: 12px; color: var(--fnos-text-tertiary); }
.detail-actions { display: flex; gap: 10px; margin: 12px 0; flex-wrap: wrap; }
.detail-table { margin-top: 4px; }
.song-cell { display: flex; flex-direction: column; }
.song-title { color: var(--fnos-text-primary); }
.song-artist { font-size: 12px; color: var(--fnos-text-tertiary); }
.empty-items { padding: 24px 0; text-align: center; }

@media (max-width: 768px) {
  .jobs-filters { width: 100%; }
  .detail-head { flex-direction: column; align-items: flex-start; }
  .detail-counts { gap: 6px 12px; }
  .mono { word-break: break-all; }
}
</style>
