<template>
  <div class="admin-fetch">
    <div class="page-header">
      <h2>{{ t("admin.fetch.title") }}</h2>
      <el-button :loading="headerRefreshing" @click="refreshCurrentTab">
        <MfIcon name="RefreshCw" />{{ t("common.refresh") }}
      </el-button>
    </div>

    <el-tabs v-model="activeTab" class="fetch-tabs">
      <!-- ===== 1. 配置 ===== -->
      <el-tab-pane :label="t('admin.fetch.tabConfig')" name="config">
        <div v-loading="configLoading" class="tab-panel config-tab">
          <el-alert
            v-if="configLoadFailed"
            class="load-alert"
            type="error"
            :closable="false"
            show-icon
            :title="t('admin.fetch.config.loadFailed')"
          />
          <el-form label-position="top" class="config-form" @submit.prevent>
            <!-- 基础 -->
            <section class="section-card">
              <div class="section-head">
                <h3 class="section-title">{{ t("admin.fetch.config.basic") }}</h3>
              </div>
              <div class="config-grid">
                <el-form-item :label="t('admin.fetch.config.enabled')">
                  <div class="field-inline">
                    <el-switch v-model="config.enabled" />
                    <span class="hint">{{ t("admin.fetch.config.enabledHint") }}</span>
                  </div>
                </el-form-item>
                <el-form-item :label="t('admin.fetch.config.downloadRoot')">
                  <el-input v-model="config.downloadRoot" />
                  <div class="hint">{{ t("admin.fetch.config.downloadRootHint") }}</div>
                </el-form-item>
                <el-form-item :label="t('admin.fetch.config.cacheRoot')">
                  <el-input v-model="config.cacheRoot" />
                  <div class="hint">{{ t("admin.fetch.config.cacheRootHint") }}</div>
                </el-form-item>
              </div>
            </section>

            <!-- 音质门槛 -->
            <section class="section-card">
              <div class="section-head">
                <h3 class="section-title">{{ t("admin.fetch.config.quality") }}</h3>
              </div>
              <div class="config-grid">
                <el-form-item :label="t('admin.fetch.config.qualityFloor')">
                  <el-select v-model="config.qualityFloor">
                    <el-option v-for="o in floorOptions" :key="o" :label="floorLabel(o)" :value="o" />
                  </el-select>
                </el-form-item>
                <el-form-item :label="t('admin.fetch.config.minBitrateKbps')">
                  <el-input-number v-model="config.minBitrateKbps" :min="0" :step="10" controls-position="right" />
                  <div class="hint">{{ t("admin.fetch.config.minBitrateKbpsHint") }}</div>
                </el-form-item>
                <el-form-item :label="t('admin.fetch.config.minSampleRateHz')">
                  <el-input-number v-model="config.minSampleRateHz" :min="0" :step="1000" controls-position="right" />
                </el-form-item>
                <el-form-item :label="t('admin.fetch.config.preferLossless')">
                  <el-switch v-model="config.preferLossless" />
                </el-form-item>
                <el-form-item :label="t('admin.fetch.config.durationToleranceSec')">
                  <el-input-number
                    v-model="config.durationToleranceSec"
                    :min="0"
                    :max="60"
                    :step="1"
                    controls-position="right"
                  />
                  <div class="hint">{{ t("admin.fetch.config.durationToleranceSecHint") }}</div>
                </el-form-item>
              </div>
            </section>

            <template v-if="configStage >= 2">
              <!-- 匹配与重试 -->
              <section class="section-card">
                <div class="section-head">
                  <h3 class="section-title">{{ t("admin.fetch.config.semantics") }}</h3>
                </div>
                <div class="config-grid">
                  <el-form-item :label="t('admin.fetch.config.skipIfInLibrary')">
                    <el-switch v-model="config.skipIfInLibrary" />
                    <div class="hint">{{ t("admin.fetch.config.skipIfInLibraryHint") }}</div>
                  </el-form-item>
                  <el-form-item :label="t('admin.fetch.config.strictBestTier')">
                    <el-switch v-model="config.strictBestTier" />
                    <div class="hint">{{ t("admin.fetch.config.strictBestTierHint") }}</div>
                  </el-form-item>
                  <el-form-item :label="t('admin.fetch.config.downloadCooldownDays')">
                    <el-input-number
                      v-model="config.downloadCooldownDays"
                      :min="0"
                      :max="365"
                      controls-position="right"
                    />
                    <div class="hint">{{ t("admin.fetch.config.downloadCooldownDaysHint") }}</div>
                  </el-form-item>
                  <el-form-item :label="t('admin.fetch.config.deadSongPurgeThreshold')">
                    <el-input-number
                      v-model="config.deadSongPurgeThreshold"
                      :min="0"
                      :max="20"
                      controls-position="right"
                    />
                    <div class="hint">{{ t("admin.fetch.config.deadSongPurgeThresholdHint") }}</div>
                  </el-form-item>
                  <el-form-item :label="t('admin.fetch.config.jobRetentionDays')">
                    <el-input-number
                      v-model="config.jobRetentionDays"
                      :min="0"
                      :max="3650"
                      controls-position="right"
                    />
                    <div class="hint">{{ t("admin.fetch.config.jobRetentionDaysHint") }}</div>
                  </el-form-item>
                </div>
              </section>

              <!-- 转码与响度 -->
              <section class="section-card">
                <div class="section-head">
                  <h3 class="section-title">{{ t("admin.fetch.config.transcode") }}</h3>
                </div>
                <el-alert class="transcode-warn" type="warning" :closable="false" show-icon>
                  {{ t("admin.fetch.config.transcodeWarn") }}
                </el-alert>
                <p class="section-desc">{{ t("admin.fetch.config.transcodeLoudnessHint") }}</p>
                <div class="config-grid">
                  <el-form-item :label="t('admin.fetch.config.transcodeEnabled')">
                    <el-switch v-model="config.transcodeEnabled" />
                  </el-form-item>
                  <el-form-item :label="t('admin.fetch.config.transcodeTarget')">
                    <el-select v-model="config.transcodeTarget">
                      <el-option label="FLAC" value="flac" />
                    </el-select>
                  </el-form-item>
                  <el-form-item :label="t('admin.fetch.config.transcodeSampleRateHz')">
                    <el-select v-model="config.transcodeSampleRateHz">
                      <el-option :label="t('admin.fetch.config.transcodeFollow')" value="follow" />
                      <el-option label="44100 Hz" :value="44100" />
                      <el-option label="48000 Hz" :value="48000" />
                    </el-select>
                    <div class="hint">{{ t("admin.fetch.config.transcodeSampleRateFollowHint") }}</div>
                  </el-form-item>
                  <el-form-item :label="t('admin.fetch.config.transcodeBitDepth')">
                    <el-select v-model="config.transcodeBitDepth">
                      <el-option :label="t('admin.fetch.config.transcodeFollow')" value="follow" />
                      <el-option label="16 bit" :value="16" />
                      <el-option label="24 bit" :value="24" />
                    </el-select>
                    <div v-if="config.transcodeBitDepth === 'follow'" class="hint">
                      {{ t("admin.fetch.config.transcodeBitDepthFollowHint") }}
                    </div>
                    <div v-if="config.transcodeBitDepth === 24" class="hint">
                      {{ t("admin.fetch.config.transcodeBitDepth24Hint") }}
                    </div>
                  </el-form-item>
                  <el-form-item :label="t('admin.fetch.config.transcodeKeepOriginal')">
                    <el-switch v-model="config.transcodeKeepOriginal" />
                    <div class="hint">{{ t("admin.fetch.config.transcodeKeepOriginalHint") }}</div>
                  </el-form-item>
                </div>
              </section>
            </template>

            <template v-if="configStage >= 3">
              <!-- 全库下载 -->
              <section class="section-card">
                <div class="section-head">
                  <h3 class="section-title">{{ t("admin.fetch.library.title") }}</h3>
                </div>
                <div class="config-grid">
                  <el-form-item :label="t('admin.fetch.config.libraryAutoContinue')">
                    <el-switch v-model="config.libraryAutoContinue" />
                    <div class="hint">{{ t("admin.fetch.config.libraryAutoContinueHint") }}</div>
                  </el-form-item>
                  <el-form-item :label="t('admin.fetch.config.libraryCooldownDays')">
                    <el-input-number
                      v-model="config.libraryCooldownDays"
                      :min="1"
                      :max="365"
                      controls-position="right"
                    />
                    <div class="hint">{{ t("admin.fetch.config.libraryCooldownDaysHint") }}</div>
                  </el-form-item>
                  <el-form-item :label="t('admin.fetch.config.libraryAutoEnabled')">
                    <el-switch v-model="config.libraryAutoEnabled" />
                    <div class="hint">{{ t("admin.fetch.config.libraryAutoEnabledHint") }}</div>
                  </el-form-item>
                  <el-form-item :label="t('admin.fetch.config.libraryAutoIntervalDays')">
                    <el-input-number
                      v-model="config.libraryAutoIntervalDays"
                      :min="1"
                      :max="365"
                      controls-position="right"
                      :disabled="!config.libraryAutoEnabled"
                    />
                    <div class="hint">{{ t("admin.fetch.config.libraryAutoIntervalDaysHint") }}</div>
                  </el-form-item>
                  <el-form-item :label="t('admin.fetch.config.libraryAutoTimeOfDay')">
                    <el-input
                      v-model="config.libraryAutoTimeOfDay"
                      placeholder="03:00"
                      class="time-input"
                      :disabled="!config.libraryAutoEnabled"
                    />
                    <div class="hint">{{ t("admin.fetch.config.libraryAutoTimeOfDayHint") }}</div>
                  </el-form-item>
                </div>
              </section>

              <!-- 并发、限速与网络 -->
              <section class="section-card">
                <div class="section-head">
                  <h3 class="section-title">{{ t("admin.fetch.config.concurrency") }}</h3>
                </div>
                <div class="config-grid">
                  <el-form-item :label="t('admin.fetch.config.maxConcurrentJobs')">
                    <el-input-number v-model="config.maxConcurrentJobs" :min="1" :max="16" controls-position="right" />
                    <div class="hint">{{ t("admin.fetch.config.maxConcurrentJobsHint") }}</div>
                  </el-form-item>
                  <el-form-item :label="t('admin.fetch.config.maxConcurrentTargets')">
                    <el-input-number v-model="config.maxConcurrentTargets" :min="1" :max="64" controls-position="right" />
                    <div class="hint">{{ t("admin.fetch.config.maxConcurrentTargetsHint") }}</div>
                  </el-form-item>
                  <el-form-item :label="t('admin.fetch.config.maxConcurrentDownloads')">
                    <el-input-number
                      v-model="config.maxConcurrentDownloads"
                      :min="1"
                      :max="32"
                      controls-position="right"
                    />
                  </el-form-item>
                  <el-form-item :label="t('admin.fetch.config.maxConcurrentTranscodes')">
                    <el-input-number
                      v-model="config.maxConcurrentTranscodes"
                      :min="1"
                      :max="16"
                      controls-position="right"
                    />
                    <div class="hint">{{ t("admin.fetch.config.maxConcurrentTranscodesHint") }}</div>
                  </el-form-item>
                  <el-form-item :label="t('admin.fetch.config.maxConcurrentPerHost')">
                    <el-input-number
                      v-model="config.maxConcurrentPerHost"
                      :min="1"
                      :max="16"
                      controls-position="right"
                    />
                  </el-form-item>
                  <el-form-item :label="t('admin.fetch.config.perHostMinIntervalMs')">
                    <el-input-number
                      v-model="config.perHostMinIntervalMs"
                      :min="0"
                      :step="100"
                      controls-position="right"
                    />
                  </el-form-item>
                  <el-form-item :label="t('admin.fetch.config.rateLimitKBps')">
                    <el-input-number v-model="config.rateLimitKBps" :min="0" :step="128" controls-position="right" />
                    <div class="hint">{{ t("admin.fetch.config.rateLimitHint") }}</div>
                  </el-form-item>
                  <el-form-item class="span-all" :label="t('admin.fetch.config.ssrfTrustedHosts')">
                    <el-input
                      :model-value="ssrfHostsText"
                      :placeholder="t('admin.fetch.config.ssrfTrustedHostsPlaceholder')"
                      @update:model-value="onSsrfInput"
                    />
                    <div class="hint">{{ t("admin.fetch.config.ssrfTrustedHostsHint") }}</div>
                  </el-form-item>
                </div>
              </section>

              <!-- 落盘与来源 -->
              <section class="section-card">
                <div class="section-head">
                  <h3 class="section-title">{{ t("admin.fetch.config.sources") }}</h3>
                </div>
                <div class="config-grid">
                  <el-form-item :label="t('admin.fetch.config.conflict')">
                    <el-select v-model="config.fileConflictPolicy">
                      <el-option v-for="o in conflictOptions" :key="o" :label="conflictLabel(o)" :value="o" />
                    </el-select>
                    <div class="hint">{{ t("admin.fetch.config.fileConflictPolicyHint") }}</div>
                  </el-form-item>
                </div>
                <div class="sub-block">
                  <h4 class="sub-title">{{ t("admin.fetch.config.sourcePriority") }}</h4>
                  <p class="section-desc">{{ t("admin.fetch.config.sourcePriorityHint") }}</p>
                  <div class="priority-list">
                    <div v-for="(s, i) in config.sourcePriority" :key="i" class="priority-row">
                      <span class="priority-idx">{{ i + 1 }}</span>
                      <el-input v-model="config.sourcePriority[i]" size="small" class="priority-input" />
                      <el-button
                        size="small"
                        :disabled="i === 0"
                        :title="t('common.moveUp')"
                        @click="movePriority(i, -1)"
                      >&#8593;</el-button>
                      <el-button
                        size="small"
                        :disabled="i === config.sourcePriority.length - 1"
                        :title="t('common.moveDown')"
                        @click="movePriority(i, 1)"
                      >&#8595;</el-button>
                      <el-button
                        size="small"
                        type="danger"
                        plain
                        :title="t('admin.fetch.config.sourceRemove')"
                        @click="removePriority(i)"
                      ><MfIcon name="X" /></el-button>
                    </div>
                    <div v-if="!config.sourcePriority.length" class="hint">
                      {{ t("admin.fetch.config.sourcePriorityEmpty") }}
                    </div>
                    <div class="priority-add">
                      <el-input
                        v-model="priorityInput"
                        size="small"
                        :placeholder="t('admin.fetch.config.sourcePriorityPlaceholder')"
                        @keyup.enter="addPriority"
                      />
                      <el-button size="small" @click="addPriority">
                        <MfIcon name="Plus" />{{ t("admin.fetch.config.sourceAdd") }}
                      </el-button>
                    </div>
                    <div class="avail-sources">
                      <span class="hint">{{ t("admin.fetch.config.sourceAvailable") }}:</span>
                      <template v-if="availableSources.length">
                        <el-tag
                          v-for="src in availableSources"
                          :key="src.pluginId"
                          class="src-tag"
                          size="small"
                          @click="addSourceTag(src)"
                        >{{ src.platform || src.pluginId }}</el-tag>
                      </template>
                      <span v-else class="hint">{{ t("admin.fetch.config.sourceAvailableEmpty") }}</span>
                    </div>
                  </div>
                </div>
              </section>
            </template>
          </el-form>

          <div class="sticky-actions">
            <span v-if="configDirty" class="dirty-chip">{{ t("admin.fetch.unsavedChanges") }}</span>
            <el-button
              type="primary"
              :loading="configSaving"
              :disabled="configLoading || !configLoaded || configSaving || !configDirty"
              @click="saveConfig"
            >{{ t("admin.fetch.config.save") }}</el-button>
          </div>
        </div>
      </el-tab-pane>

      <!-- ===== 2. 新建下载 ===== -->
      <el-tab-pane :label="t('admin.fetch.tabCreate')" name="create" lazy>
        <CreateTab ref="createTabRef" :active="activeTab === 'create'" @navigate="onNavigate" />
      </el-tab-pane>

      <!-- ===== 3. 下载任务 ===== -->
      <el-tab-pane :label="t('admin.fetch.tabJobs')" name="jobs" lazy>
        <JobListPanel ref="downloadJobsRef" :kinds="DOWNLOAD_JOB_KINDS" :active="activeTab === 'jobs'" />
      </el-tab-pane>

      <!-- ===== 4. 洗版 ===== -->
      <el-tab-pane :label="t('admin.fetch.tabUpgrade')" name="upgrade" lazy>
        <UpgradeTab ref="upgradeTabRef" :active="activeTab === 'upgrade'" @navigate="onNavigate" />
      </el-tab-pane>

      <!-- ===== 5. 洗版任务 ===== -->
      <el-tab-pane :label="t('admin.fetch.tabUpgradeJobs')" name="upgradeJobs" lazy>
        <JobListPanel
          ref="upgradeJobsRef"
          :kinds="UPGRADE_JOB_KINDS"
          :active="activeTab === 'upgradeJobs'"
          :empty-title="t('admin.fetch.jobs.emptyUpgradeTitle')"
          :empty-hint="t('admin.fetch.jobs.emptyUpgradeHint')"
        />
      </el-tab-pane>

      <!-- ===== 6. 标签修复 ===== -->
      <el-tab-pane :label="t('admin.fetch.tabTagRepair')" name="tagRepair" lazy>
        <TagRepairTab
          ref="tagRepairTabRef"
          :active="activeTab === 'tagRepair'"
          :config="config"
          :config-loaded="configLoaded"
          :saving="tagRepairSaving"
          @save-settings="saveTagRepairSettings"
        />
      </el-tab-pane>
    </el-tabs>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useI18n } from "vue-i18n";
import { ElMessage, ElMessageBox } from "element-plus";
import { apiErrorText } from "@/utils/apiError";
import { getFetchConfig, getFetchSources, updateFetchConfig, type FetchSourceInfo } from "@/api/fetch";
import CreateTab from "./CreateTab.vue";
import UpgradeTab from "./UpgradeTab.vue";
import TagRepairTab from "./TagRepairTab.vue";
import JobListPanel from "./JobListPanel.vue";
import type { FetchConfigForm } from "./types";

const { t } = useI18n();
const route = useRoute();
const router = useRouter();

// ==================== 页签与路由 ====================
const TAB_NAMES = ["config", "create", "jobs", "upgrade", "upgradeJobs", "tagRepair"] as const;
type TabName = (typeof TAB_NAMES)[number];
function parseTab(v: unknown): TabName {
  return typeof v === "string" && (TAB_NAMES as readonly string[]).includes(v) ? (v as TabName) : "config";
}
const activeTab = ref<TabName>(parseTab(route.query.tab));
// 页签与地址栏同步：刷新/分享链接可直达对应页签，浏览器前进后退可切换页签。
watch(activeTab, (v) => {
  if (parseTab(route.query.tab) === v) return;
  const query = { ...route.query };
  if (v === "config") delete query.tab;
  else query.tab = v;
  void router.replace({ path: route.path, query });
});
watch(
  () => route.query.tab,
  (tab) => {
    const next = parseTab(tab);
    if (next !== activeTab.value) activeTab.value = next;
  },
);
function onNavigate(tab: TabName): void {
  activeTab.value = tab;
}

// ==================== 任务列表分栏白名单 ====================
// 下载任务 = 全部非洗版（search / import / library / retry / manual）；洗版任务 = upgrade。
// 「下载任务列表」= 全部非洗版 kind（洗版单独一栏）。新增 kind 必须显式决定归哪一栏。
const DOWNLOAD_JOB_KINDS = ["search", "import", "library", "retry", "manual"];
const UPGRADE_JOB_KINDS = ["upgrade"];

const createTabRef = ref<InstanceType<typeof CreateTab> | null>(null);
const upgradeTabRef = ref<InstanceType<typeof UpgradeTab> | null>(null);
const tagRepairTabRef = ref<InstanceType<typeof TagRepairTab> | null>(null);
const downloadJobsRef = ref<InstanceType<typeof JobListPanel> | null>(null);
const upgradeJobsRef = ref<InstanceType<typeof JobListPanel> | null>(null);

// ==================== 配置页签（含标签修复共享设置） ====================
type ConfigForm = FetchConfigForm;

function defaultConfig(): ConfigForm {
  return {
    enabled: true,
    downloadRoot: "/MUSIC/DOWNLOAD",
    cacheRoot: "/MUSIC/DOWNLOADCACHE",
    qualityFloor: "any",
    minBitrateKbps: 90,
    durationToleranceSec: 10,
    minSampleRateHz: 44100,
    preferLossless: true,
    skipIfInLibrary: true,
    strictBestTier: true,
    downloadCooldownDays: 7,
    deadSongPurgeThreshold: 2,
    transcodeEnabled: true,
    transcodeTarget: "flac",
    transcodeSampleRateHz: "follow",
    transcodeBitDepth: "follow",
    transcodeKeepOriginal: false,
    maxConcurrentDownloads: 2,
    maxConcurrentJobs: 2,
    maxConcurrentTargets: 3,
    maxConcurrentTranscodes: 4,
    maxConcurrentPerHost: 1,
    perHostMinIntervalMs: 500,
    rateLimitKBps: 0,
    fileConflictPolicy: "keepBetter",
    sourcePriority: [],
    ssrfTrustedHosts: [],
    jobRetentionDays: 30,
    libraryAutoContinue: true,
    libraryCooldownDays: 30,
    libraryAutoEnabled: false,
    libraryAutoIntervalDays: 1,
    libraryAutoTimeOfDay: "03:00",
    tagRepairEnabled: true,
    tagRepairIntervalHours: 168,
    tagRepairScope: "both",
    chineseVariant: "simplified",
    upgradeCompressedMinKbps: 700,
    upgradeUncompressedMinKbps: 1400,
  };
}

const config = reactive<ConfigForm>(defaultConfig());
const configLoading = ref(false);
const configSaving = ref(false);
const configLoaded = ref(false);
const configLoadFailed = ref(false);
const configBaseline = ref("");
const availableSources = ref<FetchSourceInfo[]>([]);

const floorOptions = ["lossless", "hires", "320", "256", "192", "128", "any"];
const conflictOptions = ["skip", "overwrite", "rename", "keepBetter"];
const priorityInput = ref("");

function floorLabel(v: string): string {
  if (v === "lossless" || v === "hires" || v === "any") return t(`admin.fetch.floor.${v}`);
  return `${v} kbps`;
}
function conflictLabel(v: string): string {
  return t(`admin.fetch.conflictOption.${v}`);
}

// 可信内网主机：输入框保留用户原文（避免每敲一个逗号就被重写成去空格短串），
// 真正提交/判脏时再解析成去空、去重数组。
const ssrfHostsText = ref("");
function parseSsrfHosts(text: string): string[] {
  return Array.from(new Set(text.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean)));
}
function onSsrfInput(v: string): void {
  ssrfHostsText.value = v;
  config.ssrfTrustedHosts = parseSsrfHosts(v);
}

// 转码采样率/位深为「可选」字段：UI 用 "follow" 表示「跟随源」，提交时省略该键。
function buildConfigPayload(): Record<string, unknown> {
  const payload: Record<string, unknown> = { ...config };
  if (payload.transcodeSampleRateHz === "follow") delete payload.transcodeSampleRateHz;
  if (payload.transcodeBitDepth === "follow") delete payload.transcodeBitDepth;
  return payload;
}

const configDirty = computed(
  () => configLoaded.value && JSON.stringify(buildConfigPayload()) !== configBaseline.value,
);

function normalizeTimeOfDay(raw: unknown): string | null {
  const s = String(raw ?? "").trim();
  if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(s)) return null;
  const [h, m] = s.split(":");
  return `${h.padStart(2, "0")}:${m}`;
}

function validateConfigTimes(): boolean {
  const normalized = normalizeTimeOfDay(config.libraryAutoTimeOfDay);
  if (!normalized) {
    ElMessage.warning(t("admin.fetch.config.timeInvalid"));
    return false;
  }
  config.libraryAutoTimeOfDay = normalized;
  return true;
}

async function loadConfig(): Promise<void> {
  configLoading.value = true;
  try {
    const remote = await getFetchConfig();
    const merged = defaultConfig();
    Object.assign(merged, remote);
    // 远端缺省/空值/显式 "auto" → UI 的「跟随源」语义（提交时省略该键）。
    if (remote.transcodeSampleRateHz == null) merged.transcodeSampleRateHz = "follow";
    if (remote.transcodeBitDepth == null || (remote.transcodeBitDepth as unknown) === "auto") {
      merged.transcodeBitDepth = "follow";
    }
    if (!Array.isArray(merged.sourcePriority)) merged.sourcePriority = [];
    if (!Array.isArray(merged.ssrfTrustedHosts)) merged.ssrfTrustedHosts = [];
    if (merged.jobRetentionDays == null) merged.jobRetentionDays = 30;
    if (merged.maxConcurrentJobs == null) merged.maxConcurrentJobs = 2;
    if (merged.maxConcurrentTargets == null) merged.maxConcurrentTargets = 3;
    if (merged.maxConcurrentTranscodes == null) merged.maxConcurrentTranscodes = 4;
    if (merged.libraryAutoContinue == null) merged.libraryAutoContinue = true;
    if (merged.downloadCooldownDays == null) merged.downloadCooldownDays = 7;
    if (merged.deadSongPurgeThreshold == null) merged.deadSongPurgeThreshold = 2;
    if (merged.libraryCooldownDays == null) merged.libraryCooldownDays = 30;
    if (merged.libraryAutoEnabled == null) merged.libraryAutoEnabled = false;
    if (merged.libraryAutoIntervalDays == null) merged.libraryAutoIntervalDays = 1;
    if (!merged.libraryAutoTimeOfDay) merged.libraryAutoTimeOfDay = "03:00";
    if (merged.tagRepairEnabled == null) merged.tagRepairEnabled = true;
    if (merged.tagRepairIntervalHours == null) merged.tagRepairIntervalHours = 168;
    if (
      merged.tagRepairScope !== "download" &&
      merged.tagRepairScope !== "lossless" &&
      merged.tagRepairScope !== "both"
    ) {
      merged.tagRepairScope = "both";
    }
    if (merged.chineseVariant !== "traditional") merged.chineseVariant = "simplified";
    // 洗版目标门槛（kbps）：64-8192 钳制（配置页签保存时随整份覆盖项一起回传，避免被清空）。
    merged.upgradeCompressedMinKbps = Math.min(
      8192,
      Math.max(64, Math.floor(Number(merged.upgradeCompressedMinKbps) || 700)),
    );
    merged.upgradeUncompressedMinKbps = Math.min(
      8192,
      Math.max(64, Math.floor(Number(merged.upgradeUncompressedMinKbps) || 1400)),
    );
    Object.assign(config, merged);
    ssrfHostsText.value = (config.ssrfTrustedHosts ?? []).join(", ");
    configLoaded.value = true;
    configLoadFailed.value = false;
    configBaseline.value = JSON.stringify(buildConfigPayload());
  } catch (e: any) {
    configLoadFailed.value = true;
    ElMessage.error(apiErrorText(e, t("admin.fetch.config.loadFailed")));
  } finally {
    configLoading.value = false;
  }
}

async function loadSources(): Promise<void> {
  try {
    availableSources.value = await getFetchSources();
  } catch {
    availableSources.value = [];
  }
}

async function saveConfig(): Promise<void> {
  if (!configLoaded.value) {
    ElMessage.warning(t("admin.fetch.config.notLoaded"));
    return;
  }
  if (!validateConfigTimes()) return;
  configSaving.value = true;
  try {
    config.ssrfTrustedHosts = parseSsrfHosts(ssrfHostsText.value);
    await updateFetchConfig(buildConfigPayload());
    configBaseline.value = JSON.stringify(buildConfigPayload());
    ElMessage.success(t("admin.fetch.config.saved"));
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("admin.fetch.config.saveFailed")));
  } finally {
    configSaving.value = false;
  }
}

// 「标签修复」页签的设置也落在同一份 fetch 配置里：后端 PUT /config 是整体替换语义，
// 必须提交完整字段（含 chineseVariant），否则其它覆盖项会被清空回默认值。
const tagRepairSaving = ref(false);
async function saveTagRepairSettings(): Promise<void> {
  if (!configLoaded.value) {
    ElMessage.warning(t("admin.fetch.config.notLoaded"));
    return;
  }
  if (tagRepairSaving.value) return;
  if (!validateConfigTimes()) return;
  tagRepairSaving.value = true;
  try {
    config.ssrfTrustedHosts = parseSsrfHosts(ssrfHostsText.value);
    await updateFetchConfig(buildConfigPayload());
    configBaseline.value = JSON.stringify(buildConfigPayload());
    ElMessage.success(t("admin.fetch.tagRepair.saved"));
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("admin.fetch.tagRepair.saveFailed")));
  } finally {
    tagRepairSaving.value = false;
  }
}

function addPriority(): void {
  const v = priorityInput.value.trim();
  if (!v) return;
  if (!config.sourcePriority.includes(v)) config.sourcePriority.push(v);
  priorityInput.value = "";
}
function addSourceTag(src: FetchSourceInfo): void {
  const id = src.pluginId || src.platform;
  if (id && !config.sourcePriority.includes(id)) config.sourcePriority.push(id);
}
function removePriority(i: number): void {
  config.sourcePriority.splice(i, 1);
}
function movePriority(i: number, delta: number): void {
  const j = i + delta;
  if (j < 0 || j >= config.sourcePriority.length) return;
  const list = config.sourcePriority;
  [list[i], list[j]] = [list[j], list[i]];
}

// 配置页分组较多，一次性实例化全部 Element Plus 控件是首屏最大的一段长任务；
// 拆成 3 段渐进渲染：首屏只出「基础 + 音质门槛」，其余分组在后续空闲帧补齐。
const configStage = ref(1);
const CONFIG_STAGES = 3;
let configDisposed = false;
function scheduleConfigStages(): void {
  const queue = (cb: () => void) => {
    if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(cb, { timeout: 400 });
    else setTimeout(cb, 40);
  };
  const step = () => {
    if (configDisposed || configStage.value >= CONFIG_STAGES) return;
    configStage.value += 1;
    if (configStage.value < CONFIG_STAGES) queue(step);
  };
  queue(step);
}

// ==================== 顶部刷新（刷新当前页签） ====================
const headerRefreshing = ref(false);
async function refreshCurrentTab(): Promise<void> {
  if (headerRefreshing.value) return;
  if (activeTab.value === "config" && configDirty.value) {
    try {
      await ElMessageBox.confirm(
        t("admin.fetch.config.refreshDiscardConfirm"),
        t("common.refresh"),
        { type: "warning" },
      );
    } catch {
      return;
    }
  }
  headerRefreshing.value = true;
  try {
    switch (activeTab.value) {
      case "config":
        await Promise.all([loadConfig(), loadSources()]);
        break;
      case "create":
        await createTabRef.value?.refresh();
        break;
      case "jobs":
        await downloadJobsRef.value?.refresh();
        break;
      case "upgrade":
        await upgradeTabRef.value?.refresh();
        break;
      case "upgradeJobs":
        await upgradeJobsRef.value?.refresh();
        break;
      case "tagRepair":
        await tagRepairTabRef.value?.refresh();
        break;
    }
  } finally {
    headerRefreshing.value = false;
  }
}

onMounted(() => {
  // 首屏只拉「配置」页签要用的两个接口；其余页签均为双端懒加载，切到对应页签才拉。
  void loadConfig();
  void loadSources();
  scheduleConfigStages();
});

onUnmounted(() => {
  configDisposed = true;
});
</script>

<style lang="scss" scoped>
.admin-fetch { padding: 24px 32px 130px; max-width: 1400px; margin: 0 auto; }
.page-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
  flex-wrap: wrap;
  gap: 12px;
  h2 { font-size: 28px; font-weight: 700; margin: 0; }
}
.fetch-tabs { margin-top: 8px; }

.tab-panel { max-width: 1200px; }
.hint { font-size: 12px; color: var(--fnos-text-tertiary); line-height: 1.6; }

/* 统一分组卡片 */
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
.sub-block {
  padding-top: 14px;
  margin-top: 14px;
  border-top: 1px dashed var(--mf-border-2);
}
.sub-title {
  margin: 0 0 10px;
  font-size: 13px;
  font-weight: 600;
  color: var(--fnos-text-secondary);
}
.load-alert { margin-bottom: 12px; }

/* 配置 */
.config-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 4px 20px;
  align-items: start;
}
.config-grid .span-all { grid-column: 1 / -1; }
.config-form :deep(.el-form-item) { margin-bottom: 16px; }
.field-inline { display: flex; align-items: center; gap: 10px; }
.transcode-warn { margin: 4px 0 12px; }
.time-input { width: 120px; }

.priority-list { width: 100%; }
.priority-row { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
.priority-idx { flex: 0 0 18px; text-align: center; font-size: 12px; color: var(--fnos-text-tertiary); }
.priority-input { flex: 1; min-width: 0; }
.priority-add { display: flex; gap: 8px; margin-top: 8px; max-width: 460px; }
.avail-sources { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
.src-tag { cursor: pointer; }

.sticky-actions {
  position: sticky;
  bottom: 12px;
  z-index: 5;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 12px;
  padding: 10px 16px;
  border: 1px solid var(--mf-border-2);
  border-radius: 10px;
  background: var(--mf-popover-bg);
  box-shadow: var(--mf-shadow-card);
}
.dirty-chip { font-size: 12px; color: var(--el-color-warning); white-space: nowrap; }

@media (max-width: 768px) {
  .admin-fetch { padding: 20px 16px; }
  .page-header h2 { font-size: 24px; }
  .section-card { padding: 14px; }
  .config-grid { grid-template-columns: 1fr; }
  .config-grid .span-all { grid-column: auto; }
  .sticky-actions { padding: 8px 12px; }
}
</style>
