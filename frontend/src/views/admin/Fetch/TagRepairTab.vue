<template>
  <div class="tab-panel tag-repair-tab">
    <!-- ===== 本地标签修复 ===== -->
    <section class="section-card">
      <div class="section-head">
        <h3 class="section-title">{{ t("admin.fetch.tagRepair.localTitle") }}</h3>
        <div class="section-tools">
          <el-tag :type="tagRepairTagType">{{ tagRepairStateLabel }}</el-tag>
          <el-button
            v-if="tagRepairStatus.running"
            type="danger"
            size="small"
            :disabled="tagRepairStatus.stopping"
            :loading="tagRepairBusyStop"
            @click="onTagRepairStop"
          >{{ t("admin.fetch.tagRepair.stopBtn") }}</el-button>
          <el-button size="small" :loading="statusRefreshing" @click="refreshLocalStatus">
            <MfIcon name="RefreshCw" />{{ t("admin.fetch.tagRepair.reload") }}
          </el-button>
        </div>
      </div>
      <div v-if="!tagRepairStatus.running && tagRepairStatus.resumable" class="hint notice">
        {{ t("admin.fetch.tagRepair.resumableLabel") }}
      </div>
      <div v-else-if="!tagRepairStatus.running && tagRepairStatus.stopped" class="hint notice">
        {{ t("admin.fetch.tagRepair.stoppedHint") }}
      </div>

      <!-- 修复概览：统计 / 来源分布 / 运行进度 -->
      <div class="sub-block">
        <h4 class="sub-title">{{ t("admin.fetch.tagRepair.overviewTitle") }}</h4>
        <div class="tag-repair-stats">
          <div class="stat-card">
            <div class="stat-value">{{ tagRepairStatRepaired }}</div>
            <div class="stat-label">{{ t("admin.fetch.tagRepair.statRepaired") }}</div>
          </div>
          <div class="stat-card">
            <div class="stat-value">{{ tagRepairStatPending }}</div>
            <div class="stat-label">{{ t("admin.fetch.tagRepair.statPending") }}</div>
          </div>
          <div class="stat-card">
            <div class="stat-value">{{ tagRepairStatTotal }}</div>
            <div class="stat-label">{{ t("admin.fetch.tagRepair.statTotal") }}</div>
          </div>
          <div class="stat-card">
            <div class="stat-value">{{ tagRepairStatUnobtainable }}</div>
            <div class="stat-label">{{ t("admin.fetch.tagRepair.statUnobtainable") }}</div>
          </div>
        </div>

        <div v-if="tagRepairPlatformRows.length" class="tag-repair-source">
          <div class="source-head">
            <span class="source-title">{{ t("admin.fetch.tagRepair.sourceTitle") }}</span>
            <span class="hint">{{ t("admin.fetch.tagRepair.sourceHint") }}</span>
          </div>
          <div class="source-rows">
            <div v-for="row in tagRepairPlatformRows" :key="row.key" class="source-row">
              <span class="source-name">{{ row.label }}</span>
              <div class="source-bar">
                <div class="source-bar-fill" :style="{ width: row.percent + '%' }" />
              </div>
              <span class="source-count">{{ row.count }} · {{ row.percent }}%</span>
            </div>
          </div>
        </div>

        <div v-if="tagRepairStatus.running && tagRepairStatus.progress" class="tag-repair-progress">
          <div class="progress-head">
            <span>{{ tagRepairProgressLabel }}</span>
            <span>{{ tagRepairProgressText }}</span>
          </div>
          <el-progress
            :percentage="tagRepairProgressPercent"
            :indeterminate="tagRepairProgressIndeterminate"
            :stroke-width="10"
          />
        </div>
      </div>

      <!-- 自动修复设置（提交时沿用整份配置，由父级统一保存） -->
      <div class="sub-block">
        <h4 class="sub-title">{{ t("admin.fetch.tagRepair.settings") }}</h4>
        <p class="section-desc">{{ t("admin.fetch.tagRepair.settingsHint") }}</p>
        <el-form label-position="top" class="tag-repair-form" @submit.prevent>
          <div class="config-grid">
            <el-form-item :label="t('admin.fetch.tagRepair.enabled')">
              <el-switch v-model="config.tagRepairEnabled" />
            </el-form-item>
            <el-form-item :label="t('admin.fetch.tagRepair.intervalHours')">
              <el-input-number
                v-model="config.tagRepairIntervalHours"
                :min="1"
                :max="8760"
                controls-position="right"
                :disabled="!config.tagRepairEnabled"
              />
            </el-form-item>
            <el-form-item :label="t('admin.fetch.tagRepair.scopeLabel')">
              <el-select v-model="config.tagRepairScope" style="width: 100%">
                <el-option :label="t('admin.fetch.tagRepair.scopeDownload')" value="download" />
                <el-option :label="t('admin.fetch.tagRepair.scopeLossless')" value="lossless" />
                <el-option :label="t('admin.fetch.tagRepair.scopeBoth')" value="both" />
              </el-select>
            </el-form-item>
            <el-form-item :label="t('admin.fetch.tagRepair.textVariantLabel')">
              <el-select v-model="config.chineseVariant" style="width: 100%">
                <el-option :label="t('admin.fetch.tagRepair.textVariantSimplified')" value="simplified" />
                <el-option :label="t('admin.fetch.tagRepair.textVariantTraditional')" value="traditional" />
              </el-select>
            </el-form-item>
          </div>
          <p class="section-desc">{{ t("admin.fetch.tagRepair.textVariantHint") }}</p>
          <div class="section-actions">
            <el-button
              type="primary"
              :loading="saving"
              :disabled="!configLoaded || saving"
              @click="emit('save-settings')"
            >{{ t("admin.fetch.tagRepair.save") }}</el-button>
            <span v-if="!configLoaded" class="hint">{{ t("admin.fetch.config.notLoaded") }}</span>
          </div>
        </el-form>
      </div>

      <!-- 手动修复 -->
      <div class="sub-block">
        <h4 class="sub-title">{{ t("admin.fetch.tagRepair.manualTitle") }}</h4>
        <div class="repair-modes">
          <div class="mode-card">
            <div class="mode-name">{{ t("admin.fetch.tagRepair.mediaTitle") }}</div>
            <p class="section-desc">{{ t("admin.fetch.tagRepair.mediaDesc") }}</p>
            <el-button
              type="primary"
              :loading="tagRepairBusyMedia"
              :disabled="!configLoaded || tagRepairStatus.running"
              @click="onTagRepairMedia"
            >{{ t("admin.fetch.tagRepair.mediaBtn") }}</el-button>
          </div>
          <div class="mode-card">
            <div class="mode-name">{{ t("admin.fetch.tagRepair.allTitle") }}</div>
            <el-alert class="tag-repair-alert" type="warning" :closable="false" show-icon>
              {{ t("admin.fetch.tagRepair.allWarn") }}
            </el-alert>
            <p class="section-desc">{{ t("admin.fetch.tagRepair.allDesc") }}</p>
            <el-button
              type="primary"
              :loading="tagRepairBusyAll"
              :disabled="!configLoaded || tagRepairStatus.running"
              @click="onTagRepairAll"
            >{{ t("admin.fetch.tagRepair.allBtn") }}</el-button>
          </div>
        </div>

        <div class="force-row">
          <div class="force-text">
            <div class="mode-name">{{ t("admin.fetch.tagRepair.forceTitle") }}</div>
            <p class="section-desc">{{ t("admin.fetch.tagRepair.forceHint") }}</p>
          </div>
          <el-button
            size="small"
            :loading="tagRepairBusyForce"
            :disabled="!configLoaded || tagRepairStatus.running"
            @click="onTagRepairForce"
          >{{ t("admin.fetch.tagRepair.forceBtn") }}</el-button>
        </div>
        <p class="hint write-hint">{{ t("admin.fetch.tagRepair.writeHint") }}</p>
      </div>
    </section>

    <!-- ===== 云盘（WebDAV）标签修复 ===== -->
    <section class="section-card">
      <div class="section-head">
        <h3 class="section-title">{{ t("admin.fetch.tagRepair.wdavTitle") }}</h3>
      </div>
      <p class="section-desc">{{ t("admin.fetch.tagRepair.wdavDesc") }}</p>

      <div class="wdav-source-row">
        <span class="wdav-label">{{ t("admin.fetch.tagRepair.wdavSource") }}</span>
        <el-select
          v-model="wdavSourceId"
          class="wdav-source-select"
          :disabled="wdavRunning"
          :loading="wdavSourcesLoading"
          @change="onWdavSourceChange"
        >
          <el-option
            v-for="s in wdavSources"
            :key="s.id"
            :label="s.name + '（' + s.songCount + ' ' + t('admin.fetch.tagRepair.wdavSongUnit') + '）'"
            :value="s.id"
          />
        </el-select>
      </div>

      <div class="wdav-browser">
        <div class="wdav-crumbs">
          <el-button size="small" :disabled="!wdavDir || wdavDir === '/' || wdavBrowsing" @click="wdavGoUp">
            {{ t("admin.fetch.tagRepair.wdavUp") }}
          </el-button>
          <span class="hint wdav-path">{{ wdavDir || "/" }}</span>
          <el-button size="small" :loading="wdavBrowsing" @click="reloadWdavDir">
            {{ t("admin.fetch.tagRepair.reload") }}
          </el-button>
        </div>
        <div class="wdav-list">
          <div v-for="e in wdavEntries" :key="e.path" class="wdav-row">
            <el-button
              size="small"
              text
              class="wdav-name"
              :disabled="!e.isDir"
              @click="e.isDir ? enterWdavDir(e.path) : undefined"
            >
              {{ e.isDir ? "📁" : "🎵" }} {{ e.name }}
            </el-button>
            <el-button v-if="e.isDir" size="small" type="primary" link @click="toggleWdavTarget(e.path)">
              {{ isWdavTarget(e.path) ? t("admin.fetch.tagRepair.wdavUnpick") : t("admin.fetch.tagRepair.wdavPick") }}
            </el-button>
          </div>
          <div v-if="!wdavEntries.length" class="hint">{{ t("admin.fetch.tagRepair.wdavEmpty") }}</div>
        </div>
      </div>

      <div v-if="wdavTargets.length" class="wdav-targets">
        <el-tag v-for="tg in wdavTargets" :key="tg.dir" closable class="wdav-tag" @close="removeWdavTarget(tg.dir)">
          {{ tg.dir }}
        </el-tag>
      </div>

      <div class="section-actions">
        <el-button
          :loading="wdavPreviewing"
          :disabled="!wdavTargets.length || wdavRunning"
          @click="onWdavPreview"
        >{{ t("admin.fetch.tagRepair.wdavPreview") }}</el-button>
        <el-button
          type="primary"
          :loading="wdavStarting"
          :disabled="!wdavTargets.length || wdavRunning"
          @click="onWdavRun"
        >{{ t("admin.fetch.tagRepair.wdavRun") }}</el-button>
        <el-button v-if="wdavRunning" :loading="wdavStopping" @click="onWdavStop">
          {{ t("admin.fetch.tagRepair.wdavStop") }}
        </el-button>
      </div>

      <div v-if="wdavPreview" class="hint notice">
        {{ t("admin.fetch.tagRepair.wdavPreviewResult", { n: wdavPreview.candidates, min: Math.max(1, Math.round(wdavPreview.estSeconds / 60)) }) }}
      </div>
      <div v-if="wdavState" class="wdav-progress">
        <el-progress :percentage="wdavPercent" :status="wdavState.running ? undefined : 'success'" />
        <div class="hint">
          {{ t("admin.fetch.tagRepair.wdavProgress", { done: wdavState.done, total: wdavState.total, fixed: wdavState.fixed, skipped: wdavState.skipped, failed: wdavState.failed }) }}
        </div>
        <div v-if="wdavState.current" class="hint">
          {{ t("admin.fetch.tagRepair.wdavCurrent") }}: {{ wdavState.current.title }}
        </div>
        <div v-if="wdavState.lastError" class="hint wdav-err">
          {{ t("admin.fetch.tagRepair.wdavLastError") }}: {{ wdavState.lastError }}
        </div>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch, type Ref } from "vue";
import { useI18n } from "vue-i18n";
import { ElMessage, ElMessageBox } from "element-plus";
import { apiErrorText } from "@/utils/apiError";
import {
  browseWdav,
  getTagRepairStatus,
  getWdavSources,
  getWdavStatus,
  previewWdav,
  runTagRepair,
  runWdavRepair,
  stopTagRepair,
  stopWdavRepair,
  type TagRepairMode,
  type TagRepairProgress,
  type TagRepairStatus,
  type WdavEntry,
  type WdavRepairState,
  type WdavSourceItem,
  type WdavTarget,
} from "@/api/fetch";
import type { TagRepairConfigSlice } from "./types";

const props = defineProps<{
  active: boolean;
  config: TagRepairConfigSlice;
  configLoaded: boolean;
  saving: boolean;
}>();

const emit = defineEmits<{ (e: "save-settings"): void }>();

const { t } = useI18n();

// 组件卸载后丢弃在途响应，禁止再写状态或重建轮询定时器。
let disposed = false;

// ==================== 本地标签修复 ====================
const tagRepairStatus = ref<TagRepairStatus>({
  enabled: false,
  intervalHours: 168,
  scope: "both",
  queueSize: 0,
  running: false,
  lastResult: null,
  lastResults: {},
  stats: { total: 0, pending: 0, repaired: 0, unobtainableTotal: 0, platforms: [] },
  progress: null,
});
const tagRepairBusyMedia = ref(false);
const tagRepairBusyAll = ref(false);
const tagRepairBusyForce = ref(false);
const tagRepairBusyStop = ref(false);
const statusRefreshing = ref(false);
let tagRepairPoll: ReturnType<typeof setInterval> | null = null;

// 挡位显示名：兼容历史值 "full"（旧版全量挡位）映射到「全量」文案；未知/缺省归到队列。
function tagRepairModeLabel(mode?: string): string {
  if (mode === "all" || mode === "full") return t("admin.fetch.tagRepair.modeAll");
  if (mode === "media") return t("admin.fetch.tagRepair.modeMedia");
  return t("admin.fetch.tagRepair.modeQueue");
}

// ---------- 实时统计（已修复 / 待修复 / 全部） ----------
// 已修复口径 = 后端完成标记行数（每首修复即写标记），直接取用；不再叠加本轮 progress。
const tagRepairStatRepaired = computed(() => tagRepairStatus.value.stats?.repaired ?? 0);
// 待修复：运行中取「本阶段剩余」（总数 - 已处理）；空闲取 DB 待修候选数。
const tagRepairStatPending = computed(() => {
  const s = tagRepairStatus.value;
  const p = s.progress;
  if (s.running && p && p.total > 0) return Math.max(0, p.total - p.checked);
  return s.stats?.pending ?? 0;
});
const tagRepairStatTotal = computed(() => tagRepairStatus.value.stats?.total ?? 0);
const tagRepairStatUnobtainable = computed(() => tagRepairStatus.value.stats?.unobtainableTotal ?? 0);

// 三态文案：运行中 / 停止中… / 已停止（有被停止的遗留快照）/ 空闲
const tagRepairStateLabel = computed(() => {
  const s = tagRepairStatus.value;
  if (s.running) return s.stopping ? t("admin.fetch.tagRepair.stopping") : t("admin.fetch.tagRepair.running");
  if (s.stopped && !s.resumable) return t("admin.fetch.tagRepair.stoppedLabel");
  return t("admin.fetch.tagRepair.idle");
});
const tagRepairTagType = computed<"primary" | "success" | "info" | "warning" | "danger">(() => {
  const s = tagRepairStatus.value;
  if (s.running) return s.stopping ? "danger" : "warning";
  return "info";
});

// 标签来源分布（按完成标记行的 platform 聚合，后端 DB 聚合、无实时探测）。
const PLATFORM_LABEL_KEYS: Record<string, string> = {
  qq: "admin.fetch.tagRepair.platformQq",
  netease: "admin.fetch.tagRepair.platformNetease",
  kugou: "admin.fetch.tagRepair.platformKugou",
  kuwo: "admin.fetch.tagRepair.platformKuwo",
};
const tagRepairPlatformRows = computed(() => {
  const list = tagRepairStatus.value.stats?.platforms ?? [];
  const total = list.reduce((s, r) => s + (r.count ?? 0), 0);
  return list
    .filter((r) => (r.count ?? 0) > 0)
    .map((r) => {
      const key = r.platform ? PLATFORM_LABEL_KEYS[r.platform] : "";
      const label = key
        ? t(key)
        : r.platform
          ? r.platform
          : t("admin.fetch.tagRepair.platformUnknown");
      return {
        key: r.platform || "__unknown__",
        label,
        count: r.count ?? 0,
        percent: total > 0 ? Math.round(((r.count ?? 0) / total) * 100) : 0,
      };
    })
    .sort((a, b) => b.count - a.count);
});

// 运行中进度条：scan 阶段为不定长（indeterminate），repair 阶段按 checked/total 显示百分比。
const tagRepairProgressIndeterminate = computed(() => tagRepairStatus.value.progress?.phase === "scan");
const tagRepairProgressPercent = computed(() => {
  const p = tagRepairStatus.value.progress;
  if (!p || p.total <= 0) return 0;
  return Math.min(100, Math.round((p.checked / p.total) * 100));
});
const tagRepairProgressLabel = computed(() => {
  const p = tagRepairStatus.value.progress;
  if (!p) return "";
  const phase = p.phase === "scan" ? t("admin.fetch.tagRepair.phaseScan") : t("admin.fetch.tagRepair.phaseRepair");
  return `${tagRepairModeLabel(p.mode)} · ${phase}`;
});
const tagRepairProgressText = computed(() => {
  const p = tagRepairStatus.value.progress;
  if (!p) return "";
  if (p.phase === "scan") {
    return t("admin.fetch.tagRepair.progressTextScan", { checked: p.checked, total: p.total });
  }
  return t("admin.fetch.tagRepair.progressText", {
    checked: p.checked,
    total: p.total,
    fixed: p.fixed,
    skipped: p.skipped ?? 0,
    unobtainable: p.unobtainable ?? 0,
  });
});

function formatTagRepairResult(r: NonNullable<TagRepairStatus["lastResult"]>): string {
  return t("admin.fetch.tagRepair.resultLine", {
    mode: tagRepairModeLabel(r.mode),
    fixed: r.fixed ?? 0,
    cover: r.coverFixed ?? 0,
    lyric: r.lyricFixed ?? 0,
    album: r.albumFixed ?? 0,
    meta: r.metaFixed ?? 0,
    miss: r.unobtainable ?? 0,
  });
}

async function loadTagRepairStatus(): Promise<void> {
  try {
    const wasRunning = tagRepairStatus.value.running;
    const next = await getTagRepairStatus();
    if (disposed) return;
    tagRepairStatus.value = next;
    // 运行中每 5s 轮询一次；到终态停表并提示。
    if (next.running && !tagRepairPoll) {
      tagRepairPoll = setInterval(() => {
        if (document.hidden) return;
        void loadTagRepairStatus();
      }, 5000);
    } else if (!next.running && tagRepairPoll) {
      clearInterval(tagRepairPoll);
      tagRepairPoll = null;
      if (wasRunning && next.lastResult && !next.stopped) {
        ElMessage.success(formatTagRepairResult(next.lastResult));
      }
    }
  } catch {
    /* 状态获取失败不打扰 */
  }
}

async function refreshLocalStatus(): Promise<void> {
  statusRefreshing.value = true;
  try {
    await loadTagRepairStatus();
  } finally {
    statusRefreshing.value = false;
  }
}

// 两个入口共用：统一的 loading 管理 + 409「忙」识别（避免重复处理）。
async function runTagRepairMode(mode: TagRepairMode, busy: Ref<boolean>, force = false): Promise<void> {
  busy.value = true;
  try {
    // 本次扫描范围沿用当前选择（未保存也即时生效）；保存设置则持久化给定时常规扫用。
    await runTagRepair(mode, props.config.tagRepairScope, force);
    if (mode === "media") ElMessage.success(t("admin.fetch.tagRepair.mediaStarted"));
    else ElMessage.success(t("admin.fetch.tagRepair.allStarted"));
  } catch (e: any) {
    if (e?.response?.status === 409) ElMessage.warning(t("admin.fetch.tagRepair.running"));
    else ElMessage.error(apiErrorText(e, t("admin.fetch.tagRepair.saveFailed")));
  } finally {
    busy.value = false;
    void loadTagRepairStatus();
  }
}

function onTagRepairMedia(): void {
  void runTagRepairMode("media", tagRepairBusyMedia);
}
function onTagRepairAll(): void {
  void runTagRepairMode("all", tagRepairBusyAll);
}
/** 强制重试：走常规挡位 + force（忽略终态不可得标记，把已判死的歌重新探一遍）。 */
function onTagRepairForce(): void {
  void runTagRepairMode("media", tagRepairBusyForce, true);
}

async function onTagRepairStop(): Promise<void> {
  if (tagRepairBusyStop.value) return;
  try {
    await ElMessageBox.confirm(
      [
        t("admin.fetch.tagRepair.stopConsequence1"),
        t("admin.fetch.tagRepair.stopConsequence2"),
        t("admin.fetch.tagRepair.stopConsequence3"),
        t("admin.fetch.tagRepair.stopConsequence4"),
      ].join("\n"),
      t("admin.fetch.tagRepair.stopConfirm"),
      {
        type: "warning",
        confirmButtonText: t("common.confirm"),
        cancelButtonText: t("common.cancel"),
        confirmButtonClass: "el-button--danger",
      },
    );
  } catch {
    return;
  }
  tagRepairBusyStop.value = true;
  try {
    const r = await stopTagRepair();
    if (r.stopped) ElMessage.success(t("admin.fetch.tagRepair.stopRequested"));
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("admin.fetch.tagRepair.saveFailed")));
  } finally {
    tagRepairBusyStop.value = false;
    void loadTagRepairStatus();
  }
}

// ==================== 云盘（WebDAV）标签修复 ====================
// 独立于本地修复：选定云盘目录 → 预演（只统计）→ 开始（一首一首串行，可续跑）。
const wdavLoaded = ref(false);
const wdavSources = ref<WdavSourceItem[]>([]);
const wdavSourcesLoading = ref(false);
const wdavSourceId = ref("");
const wdavDir = ref("");
const wdavEntries = ref<WdavEntry[]>([]);
const wdavTargets = ref<WdavTarget[]>([]);
const wdavBrowsing = ref(false);
const wdavPreviewing = ref(false);
const wdavStarting = ref(false);
const wdavStopping = ref(false);
const wdavPreview = ref<{ candidates: number; estSeconds: number } | null>(null);
const wdavState = ref<WdavRepairState | null>(null);
const wdavRunning = computed(() => wdavState.value?.running === true);
const wdavPercent = computed(() => {
  const st = wdavState.value;
  if (!st || !st.total) return 0;
  return Math.min(100, Math.round((st.done / st.total) * 100));
});
let wdavPoll: ReturnType<typeof setInterval> | null = null;

function stopWdavPoll(): void {
  if (wdavPoll) {
    clearInterval(wdavPoll);
    wdavPoll = null;
  }
}

async function loadWdavSources(): Promise<void> {
  wdavSourcesLoading.value = true;
  try {
    const list = await getWdavSources();
    if (disposed) return;
    wdavSources.value = list;
    if (!wdavSourceId.value && list.length) {
      wdavSourceId.value = list[0].id;
      await reloadWdavDir();
    }
  } catch {
    /* 云盘源不可用时静默（面板仍可用本地修复） */
  } finally {
    wdavSourcesLoading.value = false;
  }
}

async function onWdavSourceChange(): Promise<void> {
  wdavDir.value = "";
  wdavEntries.value = [];
  wdavTargets.value = [];
  wdavPreview.value = null;
  if (!wdavRunning.value) wdavState.value = null;
  await reloadWdavDir();
}

async function reloadWdavDir(): Promise<void> {
  if (!wdavSourceId.value) return;
  wdavBrowsing.value = true;
  try {
    const list = await browseWdav(wdavSourceId.value, wdavDir.value || "/");
    if (disposed) return;
    wdavEntries.value = list;
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("admin.fetch.tagRepair.wdavFailed")));
    wdavEntries.value = [];
  } finally {
    wdavBrowsing.value = false;
  }
}

async function enterWdavDir(path: string): Promise<void> {
  wdavDir.value = path;
  await reloadWdavDir();
}

async function wdavGoUp(): Promise<void> {
  const cur = wdavDir.value || "/";
  const i = cur.lastIndexOf("/");
  wdavDir.value = i <= 0 ? "" : cur.slice(0, i);
  await reloadWdavDir();
}

function isWdavTarget(dir: string): boolean {
  return wdavTargets.value.some((tg) => tg.dir === dir);
}

function toggleWdavTarget(dir: string): void {
  if (!wdavSourceId.value) return;
  if (isWdavTarget(dir)) {
    wdavTargets.value = wdavTargets.value.filter((tg) => tg.dir !== dir);
  } else {
    wdavTargets.value = [...wdavTargets.value, { sourceId: wdavSourceId.value, dir }];
  }
  wdavPreview.value = null;
}

function removeWdavTarget(dir: string): void {
  wdavTargets.value = wdavTargets.value.filter((tg) => tg.dir !== dir);
  wdavPreview.value = null;
}

async function onWdavPreview(): Promise<void> {
  wdavPreviewing.value = true;
  try {
    wdavPreview.value = await previewWdav(wdavTargets.value);
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("admin.fetch.tagRepair.wdavFailed")));
  } finally {
    wdavPreviewing.value = false;
  }
}

function startWdavPoll(): void {
  stopWdavPoll();
  wdavPoll = setInterval(async () => {
    if (disposed || document.hidden) return;
    try {
      const st = await getWdavStatus();
      if (disposed) return;
      wdavState.value = st;
      if (!st?.running) stopWdavPoll();
    } catch {
      /* 轮询失败忽略，下一拍再试 */
    }
  }, 3000);
}

async function loadWdavStatus(): Promise<void> {
  try {
    const st = await getWdavStatus();
    if (disposed) return;
    wdavState.value = st;
    if (st?.running) startWdavPoll();
  } catch {
    /* 忽略 */
  }
}

async function onWdavRun(): Promise<void> {
  wdavStarting.value = true;
  try {
    const st = await runWdavRepair(wdavTargets.value);
    if (disposed) return;
    wdavState.value = st;
    ElMessage.success(t("admin.fetch.tagRepair.wdavStarted"));
    startWdavPoll();
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("admin.fetch.tagRepair.wdavFailed")));
  } finally {
    wdavStarting.value = false;
  }
}

async function onWdavStop(): Promise<void> {
  wdavStopping.value = true;
  try {
    await stopWdavRepair();
    ElMessage.info(t("admin.fetch.tagRepair.wdavStopping"));
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("admin.fetch.tagRepair.wdavFailed")));
  } finally {
    wdavStopping.value = false;
  }
}

async function initWdav(): Promise<void> {
  if (wdavLoaded.value) return;
  wdavLoaded.value = true;
  await Promise.all([loadWdavSources(), loadWdavStatus()]);
}

// ==================== 激活 / 刷新 / 清理 ====================
function onActivate(): void {
  // 每次进入页签都刷新一次状态，避免停在其他页签期间定时任务/后台运行导致的状态陈旧。
  void loadTagRepairStatus();
  // WebDAV 相关接口只在首次进入标签修复页签时才拉（默认配置页首屏不付这部分请求）。
  if (!wdavLoaded.value) void initWdav();
}

async function refresh(): Promise<void> {
  const wdavTask = (async () => {
    if (!wdavLoaded.value) {
      await initWdav();
      return;
    }
    await loadWdavSources();
    if (wdavSourceId.value) await reloadWdavDir();
    await loadWdavStatus();
  })();
  await Promise.all([loadTagRepairStatus(), wdavTask]);
}

onMounted(() => {
  if (props.active) onActivate();
});
watch(
  () => props.active,
  (v) => {
    if (v) onActivate();
  },
);
onUnmounted(() => {
  disposed = true;
  if (tagRepairPoll) {
    clearInterval(tagRepairPoll);
    tagRepairPoll = null;
  }
  stopWdavPoll();
});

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
.section-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.section-desc {
  margin: 0 0 12px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--fnos-text-tertiary);
}
.section-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-top: 14px;
}
.hint { font-size: 12px; color: var(--fnos-text-tertiary); line-height: 1.6; }
.notice { margin: 0 0 12px; }
.sub-block {
  padding-top: 14px;
  margin-top: 14px;
  border-top: 1px dashed var(--mf-border-2);
}
.sub-block:first-of-type { padding-top: 4px; margin-top: 4px; border-top: none; }
.sub-title {
  margin: 0 0 10px;
  font-size: 13px;
  font-weight: 600;
  color: var(--fnos-text-secondary);
}

/* 概览 */
.tag-repair-stats {
  display: grid;
  grid-template-columns: repeat(4, minmax(120px, 1fr));
  gap: 12px;
  margin: 0 0 16px;
  max-width: 720px;
}
.stat-card {
  background: var(--mf-fill-1);
  border: 1px solid var(--mf-border-2);
  border-radius: 8px;
  padding: 12px 16px;
  text-align: center;
}
.stat-value { font-size: 26px; font-weight: 700; line-height: 1.2; color: var(--fnos-text-primary); }
.stat-label { margin-top: 4px; font-size: 12px; color: var(--fnos-text-tertiary); }
.tag-repair-progress { margin: 0 0 8px; max-width: 720px; }
.progress-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  margin-bottom: 6px;
  font-size: 12px;
  color: var(--fnos-text-tertiary);
}

/* 标签来源分布 */
.tag-repair-source { margin: 0 0 16px; max-width: 720px; }
.source-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
.source-title { font-size: 13px; font-weight: 600; }
.source-rows { display: flex; flex-direction: column; gap: 8px; }
.source-row { display: grid; grid-template-columns: 96px 1fr 96px; align-items: center; gap: 10px; }
.source-name {
  font-size: 13px;
  color: var(--fnos-text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.source-bar { height: 10px; border-radius: 5px; background: var(--mf-fill-2); overflow: hidden; }
.source-bar-fill {
  height: 100%;
  border-radius: 5px;
  background: var(--fnos-primary, #409eff);
  transition: width 0.3s ease;
}
.source-count {
  font-size: 12px;
  color: var(--fnos-text-tertiary);
  text-align: right;
  white-space: nowrap;
}

/* 设置与手动修复 */
.tag-repair-form :deep(.el-form-item) { margin-bottom: 16px; }
.config-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 4px 20px;
  align-items: start;
}
.repair-modes {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: 12px;
}
.mode-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 14px;
  border: 1px solid var(--mf-border-1);
  border-radius: 10px;
  background: var(--mf-fill-1);
}
.mode-card .section-desc { margin: 0; }
.mode-card .el-button { align-self: flex-start; }
.mode-name { font-size: 14px; font-weight: 600; color: var(--fnos-text-primary); }
.tag-repair-alert { margin: 0; padding: 8px 10px; }
.force-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  margin-top: 14px;
  padding: 12px 14px;
  border: 1px solid var(--mf-border-1);
  border-radius: 10px;
  background: var(--mf-fill-1);
}
.force-text { flex: 1 1 320px; min-width: 0; }
.force-text .section-desc { margin: 4px 0 0; }
.write-hint { margin-top: 12px; }

/* 云盘 WebDAV */
.wdav-source-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.wdav-label { font-size: 13px; color: var(--fnos-text-secondary); white-space: nowrap; }
.wdav-source-select { min-width: 240px; flex: 0 1 420px; }
.wdav-browser {
  margin-top: 8px;
  border: 1px solid var(--mf-border-2);
  border-radius: 8px;
  padding: 8px;
  background: var(--mf-fill-1);
}
.wdav-crumbs { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
.wdav-path { flex: 1; word-break: break-all; }
.wdav-list { max-height: 240px; overflow: auto; }
.wdav-row { display: flex; justify-content: space-between; align-items: center; padding: 2px 0; }
.wdav-name {
  flex: 1;
  justify-content: flex-start;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.wdav-targets { margin-top: 8px; display: flex; flex-wrap: wrap; gap: 6px; }
.wdav-tag { max-width: 100%; }
.wdav-progress { margin-top: 10px; display: flex; flex-direction: column; gap: 4px; }
.wdav-err { color: var(--el-color-danger); }

@media (max-width: 768px) {
  .section-card { padding: 14px; }
  .tag-repair-stats { grid-template-columns: repeat(2, 1fr); max-width: 100%; }
  .config-grid { grid-template-columns: 1fr; }
  .section-actions { gap: 8px; }
  .wdav-source-select { flex-basis: 100%; }
  .source-row { grid-template-columns: 80px 1fr 76px; }
}
</style>
