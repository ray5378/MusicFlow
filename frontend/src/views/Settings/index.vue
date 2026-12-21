<template>
  <div class="settings-page" ref="pageEl">
    <div class="page-header"><h2>{{ t('settings.title') }}</h2></div>

    <!-- ===== 外观 ===== -->
    <el-card>
      <h3>{{ t('settings.appearance') }}</h3>
      <div class="setting-item">
        <div class="setting-label"><div class="title">{{ t('language.label') }}</div><div class="desc">{{ t('language.desc') }}</div></div>
        <div class="setting-value">
          <el-select :model-value="localeStore.lang" style="width: 160px" @change="onLangChange">
            <el-option :label="t('language.zh-CN')" value="zh-CN" />
            <el-option :label="t('language.en-US')" value="en-US" />
          </el-select>
        </div>
      </div>
    </el-card>

    <!-- ===== 外观皮肤（日间 × 夜间，两套风格） ===== -->
    <el-card>
      <h3>{{ t('settings.theme.title') }}</h3>
      <p class="theme-desc">{{ t('settings.theme.desc') }}</p>
      <div class="theme-grid" role="radiogroup" :aria-label="t('settings.theme.title')">
        <button
          v-for="opt in themeOptions"
          :key="opt.value"
          type="button"
          class="theme-card"
          :class="[`is-${opt.value}`, { active: themeStore.skin === opt.value }]"
          role="radio"
          :aria-checked="themeStore.skin === opt.value"
          :aria-label="`${t(opt.nameKey)}（${t(opt.modeKey)}）`"
          @click="themeStore.setSkin(opt.value)"
        >
          <span class="theme-preview" aria-hidden="true">
            <span class="tp-side" />
            <span class="tp-body">
              <span class="tp-row">
                <span class="tp-cover" />
                <span class="tp-lines"><i /><i /></span>
              </span>
              <span class="tp-row tp-row-2">
                <span class="tp-tile" />
                <span class="tp-tile" />
                <span class="tp-tile" />
              </span>
            </span>
            <span class="tp-bar" />
            <span class="tp-check"><MfIcon v-if="themeStore.skin === opt.value" name="Check" :size="12" /></span>
          </span>
          <span class="theme-meta">
            <span class="theme-name">
              {{ t(opt.nameKey) }}
              <em v-if="opt.value === 'light-clean'" class="theme-default">{{ t('settings.theme.default') }}</em>
            </span>
            <span class="theme-mode">{{ t(opt.modeKey) }}</span>
          </span>
          <span class="theme-tip">{{ t(opt.descKey) }}</span>
        </button>
      </div>
    </el-card>

    <!-- ===== 系统（仅管理员） ===== -->
    <template v-if="authStore.isAdmin">
      <el-card class="mt-card" data-settings-load="version">
        <h3>{{ t('settings.systemInfo') }}</h3>
        <el-descriptions :column="1" border size="small">
          <el-descriptions-item :label="t('settings.serverVersion')">{{ serverVersion }}</el-descriptions-item>
          <el-descriptions-item :label="t('settings.gitHash')">{{ gitCommit }}</el-descriptions-item>
          <el-descriptions-item :label="t('settings.projectUrl')">
            <a href="https://github.com/ray5378/MusicFlow" target="_blank" rel="noopener" class="gh-link">{{ t('settings.githubRepo') }} ↗</a>
          </el-descriptions-item>
        </el-descriptions>
      </el-card>

      <el-card class="mt-card" data-settings-load="proxy">
        <h3>{{ t('settings.proxy') }}</h3>
        <div class="setting-item">
          <div class="setting-label">
            <div class="title">{{ t('settings.proxyEnable.title') }}</div>
            <div class="desc">{{ t('settings.proxyEnable.desc') }}</div>
          </div>
          <div class="setting-value"><el-switch v-model="proxyEnabled" :loading="proxySaving" @change="onProxyToggle" /></div>
        </div>
        <div class="setting-item">
          <div class="setting-label"><div class="title">{{ t('settings.proxyUrl.title') }}</div><div class="desc">{{ t('settings.proxyUrl.desc') }}</div></div>
          <div class="setting-value proxy-actions">
            <el-input v-model="proxyUrl" :placeholder="t('settings.proxyPlaceholder')" class="proxy-input" clearable />
            <el-button :loading="proxyTesting" @click="testProxy">{{ t('settings.testProxy') }}</el-button>
            <el-button type="primary" :loading="proxySaving" @click="saveProxy">{{ t('common.save') }}</el-button>
          </div>
        </div>
      </el-card>

      <el-card class="mt-card" data-settings-load="batchPace">
        <h3>{{ t('settings.batchPace.title') }}</h3>
        <div class="setting-item">
          <div class="setting-label">
            <div class="title">{{ t('settings.batchPace.title') }}</div>
            <div class="desc">{{ t('settings.batchPace.desc') }}</div>
          </div>
          <div class="setting-value batch-pace-actions">
            <el-select :model-value="batchPace" style="width: 160px" @change="saveBatchPace">
              <el-option :label="t('settings.batchPace.slow')" value="slow" />
              <el-option :label="t('settings.batchPace.standard')" value="standard" />
              <el-option :label="t('settings.batchPace.full')" value="full" />
            </el-select>
            <span class="pace-hint">{{ batchPaceHint }}</span>
          </div>
        </div>
      </el-card>

      <el-card class="mt-card" data-settings-load="daily">
        <h3>{{ t('settings.scheduled') }}</h3>
        <div class="setting-item">
          <div class="setting-label">
            <div class="title">{{ t('settings.dailySync.title') }}</div>
            <div class="desc">{{ t('settings.dailySync.desc') }}</div>
          </div>
          <div class="setting-value"><el-switch v-model="dailyEnabled" @change="saveDailyConfig" /></div>
        </div>
        <div class="setting-item">
          <div class="setting-label">
            <div class="title">{{ t('settings.dailyTime.title') }}</div>
            <div class="desc">{{ t('settings.dailyTime.desc') }}</div>
          </div>
          <div class="setting-value">
            <el-time-picker
              v-model="dailyTime"
              format="HH:mm"
              value-format="HH:mm"
              :placeholder="t('settings.dailyTime.placeholder')"
              style="width: 140px"
              @change="saveDailyConfig"
            />
          </div>
        </div>
      </el-card>

      <el-card class="mt-card" data-settings-load="memory">
        <h3>{{ t('settings.memoryReclaim.title') }}</h3>
        <div class="setting-item">
          <div class="setting-label">
            <div class="title">{{ t('settings.memoryReclaim.autoTitle') }}</div>
            <div class="desc">{{ t('settings.memoryReclaim.autoDesc') }}</div>
          </div>
          <div class="setting-value">
            <el-switch v-model="memoryAutoReclaim" @change="saveMemorySettings" />
          </div>
        </div>
        <div class="setting-item">
          <div class="setting-label">
            <div class="title">{{ t('settings.memoryReclaim.idleTitle') }}</div>
            <div class="desc">{{ t('settings.memoryReclaim.idleDesc') }}</div>
          </div>
          <div class="setting-value memory-actions">
            <el-input-number v-model="memoryIdleMinutes" :min="1" :max="60" size="small" @change="saveMemorySettings" />
            <span class="pace-hint">{{ t('settings.memoryReclaim.idleUnit') }}</span>
            <el-button type="primary" :loading="reclaiming" @click="reclaimNow">{{ t('settings.memoryReclaim.reclaimNow') }}</el-button>
          </div>
        </div>
      </el-card>

      <el-card class="mt-card" data-settings-load="logLevel">
        <h3>{{ t('settings.logLevel.title') }}</h3>
        <div class="setting-item">
          <div class="setting-label">
            <div class="title">{{ t('settings.logLevel.levelTitle') }}</div>
            <div class="desc">{{ t('settings.logLevel.levelDesc') }}</div>
          </div>
          <div class="setting-value log-level-actions">
            <el-select :model-value="logLevel" style="width: 190px" @change="saveLogLevel">
              <el-option
                v-for="lv in logLevels"
                :key="lv"
                :label="t(`settings.logLevel.levels.${lv}`)"
                :value="lv"
              />
            </el-select>
            <span class="pace-hint">{{ logLevelHint }}</span>
          </div>
        </div>
      </el-card>
    </template>

    <!-- ===== 服务配置(原 compose 环境变量) ===== -->
    <el-card class="mt-card" data-settings-load="service">
      <h3>{{ t('settings.service.title') }}</h3>
      <div class="setting-item">
        <div class="setting-label"><div class="title">{{ t('settings.service.cors.title') }}</div><div class="desc">{{ t('settings.service.cors.desc') }}</div></div>
        <div class="setting-value"><el-input v-model="corsOriginsText" type="textarea" :rows="3" class="service-input" placeholder="http://192.168.1.10:5173" /></div>
      </div>
      <div class="setting-item">
        <div class="setting-label"></div>
        <div class="setting-value"><el-button type="primary" :loading="serviceSaving" @click="saveServiceConfig">{{ t('common.save') }}</el-button></div>
      </div>
    </el-card>

    <!-- ===== 智能随机播放(默认窗口 / 保留期 / 逐歌单覆盖;普通用户只读) ===== -->
    <el-card class="mt-card" data-settings-load="smartShuffle">
      <h3>{{ t('settings.smartShuffle.title') }}</h3>
      <p class="theme-desc">{{ t('settings.smartShuffle.desc') }}</p>
      <div class="setting-item">
        <div class="setting-label"><div class="title">{{ t('settings.smartShuffle.defaultDays') }}</div><div class="desc">{{ t('settings.smartShuffle.defaultDaysDesc') }}</div></div>
        <div class="setting-value">
          <el-input-number v-model="smartDefaultDays" :min="1" :max="3650" :disabled="!smartCanEdit" />
          <el-button v-if="smartCanEdit" type="primary" :loading="smartSaving" @click="saveSmartDefaultDays">{{ t('common.save') }}</el-button>
        </div>
      </div>
      <div class="setting-item">
        <div class="setting-label"><div class="title">{{ t('settings.smartShuffle.retention') }}</div><div class="desc">{{ t('settings.smartShuffle.retentionDesc') }}</div></div>
        <div class="setting-value"><span class="pace-hint">{{ t('settings.smartShuffle.retentionValue', { days: smartRetentionDays }) }}</span></div>
      </div>
      <div v-for="w in smartWindows" :key="w.playlistId" class="setting-item">
        <div class="setting-label">
          <div class="title">{{ w.playlistId }}</div>
          <div class="desc">{{ w.source === 'override' ? t('settings.smartShuffle.override') : t('settings.smartShuffle.defaultSource') }} · {{ t('settings.smartShuffle.effectiveDays', { days: w.days }) }}</div>
        </div>
        <div class="setting-value">
          <template v-if="smartCanEdit">
            <el-input-number
              :model-value="smartOverrideDraft[w.playlistId] ?? w.days"
              :min="1"
              :max="3650"
              @change="(v: any) => { if (typeof v === 'number') smartOverrideDraft[w.playlistId] = v }"
            />
            <el-button type="primary" :loading="smartSaving" @click="saveSmartOverride(w.playlistId, smartOverrideDraft[w.playlistId] ?? w.days)">{{ t('common.save') }}</el-button>
            <el-button v-if="w.source === 'override'" :loading="smartSaving" @click="clearSmartOverride(w.playlistId)">{{ t('settings.smartShuffle.clearOverride') }}</el-button>
          </template>
          <span v-else class="pace-hint">{{ t('settings.smartShuffle.effectiveDays', { days: w.days }) }}</span>
        </div>
      </div>
    </el-card>

    <!-- ===== 通用 ===== -->
    <el-card class="mt-card">
      <h3>{{ t('settings.general') }}</h3>
      <div class="setting-item">
        <div class="setting-label"><div class="title">{{ t('settings.clearCache.title') }}</div><div class="desc">{{ t('settings.clearCache.desc') }}</div></div>
        <div class="setting-value"><el-button @click="clearCache">{{ t('settings.clearCache.title') }}</el-button></div>
      </div>
      <div class="setting-item">
        <div class="setting-label"><div class="title">{{ t('settings.about.title') }}</div><div class="desc">{{ t('settings.about.desc') }}</div></div>
        <div class="setting-value">
          <a href="https://github.com/ray5378/MusicFlow" target="_blank" rel="noopener" class="gh-link">{{ t('settings.githubRepo') }} ↗</a>
        </div>
      </div>
    </el-card>

  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, onMounted, onUnmounted } from "vue";
import { useI18n } from "vue-i18n";
import { ElMessage, ElMessageBox } from "element-plus";
import { isRetentionDecreaseConfirmError } from "../../utils/smartShuffleUi";
import api from "@/api";
import { useAuthStore } from "@/stores/auth";
import { useLocaleStore } from "@/stores/locale";
import { useThemeStore, type ThemeSkin } from "@/stores/theme";
import { apiErrorText } from "@/utils/apiError";
import type { AppLocale } from "@/locales";

const { t } = useI18n();
const authStore = useAuthStore();
const localeStore = useLocaleStore();
const themeStore = useThemeStore();

// 外观皮肤：先日间后夜间，两套风格（简洁 / 玻璃）
const themeOptions: { value: ThemeSkin; nameKey: string; modeKey: string; descKey: string }[] = [
  { value: "light-clean", nameKey: "settings.theme.skins.light-clean.name", modeKey: "settings.theme.day", descKey: "settings.theme.skins.light-clean.desc" },
  { value: "light-glass", nameKey: "settings.theme.skins.light-glass.name", modeKey: "settings.theme.day", descKey: "settings.theme.skins.light-glass.desc" },
  { value: "dark-clean", nameKey: "settings.theme.skins.dark-clean.name", modeKey: "settings.theme.night", descKey: "settings.theme.skins.dark-clean.desc" },
  { value: "dark-glass", nameKey: "settings.theme.skins.dark-glass.name", modeKey: "settings.theme.night", descKey: "settings.theme.skins.dark-glass.desc" },
];

function onLangChange(lang: AppLocale) {
  localeStore.setLang(lang);
}

// ---------- 版本 / 哈希（前后端 lockstep 绑定发布，仅展示后端版本） ----------
const serverVersion = ref("—");
const gitCommit = ref("—");
async function loadVersion() {
  try {
    const res = await api.get("/ping");
    const v = res.data?.version;
    serverVersion.value = v ? (v === "dev" ? "dev" : `v${v}`) : t("common.unknown");
    gitCommit.value = res.data?.commit || t("common.unknown");
  } catch {
    serverVersion.value = t("common.unknown");
    gitCommit.value = t("common.unknown");
  }
}

// ---------- 网络代理 ----------
const proxyEnabled = ref(false);
const proxyUrl = ref("");
const proxySaving = ref(false);
const proxyTesting = ref(false);

async function loadProxy() {
  try {
    const res = await api.get("/rest/api/v1/proxy");
    proxyEnabled.value = !!res.data.enabled;
    proxyUrl.value = res.data.url || "";
  } catch { /* 静默 */ }
}

// 开关切换**即时落盘**：后端 setSetting 写库即刷新缓存，无需等「保存」按钮。
// 关闭时同样立即生效（此前 v-model 无 @change + 保存按钮被 v-if 一起藏掉 → 关不掉）。
async function onProxyToggle(val: string | number | boolean) {
  const next = Boolean(val);
  const prev = !next;
  proxySaving.value = true;
  try {
    const res = await api.put("/rest/api/v1/proxy", { enabled: next, url: proxyUrl.value });
    // 以服务端返回为准回写（enabled 且 url 非法时后端 400，不会走到这里）。
    if (res.data && typeof res.data.enabled === "boolean") proxyEnabled.value = res.data.enabled;
    if (typeof res.data?.url === "string") proxyUrl.value = res.data.url;
    ElMessage.success(t("settings.proxySaved"));
  } catch (e: any) {
    proxyEnabled.value = prev; // 失败回滚，避免界面与后端状态不一致
    ElMessage.error(apiErrorText(e, t("settings.saveFailed")));
  } finally {
    proxySaving.value = false;
  }
}

async function saveProxy() {
  proxySaving.value = true;
  try {
    await api.put("/rest/api/v1/proxy", { enabled: proxyEnabled.value, url: proxyUrl.value });
    ElMessage.success(t("settings.proxySaved"));
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("settings.saveFailed")));
  } finally {
    proxySaving.value = false;
  }
}

// 测试连接：先保存当前输入（让后端用最新配置测），再验证代理通道能否出网。
async function testProxy() {
  proxyTesting.value = true;
  try {
    await api.put("/rest/api/v1/proxy", { enabled: proxyEnabled.value, url: proxyUrl.value });
    const res = await api.post("/rest/api/v1/proxy/test", {});
    if (res.data?.success) ElMessage.success(res.data?.message || t("settings.proxyOk"));
    else ElMessage.error(res.data?.message || res.data?.error || t("settings.proxyBad"));
  } catch (e: any) {
    ElMessage.error(e.response?.data?.message || e.response?.data?.error || t("settings.testFailed"));
  } finally {
    proxyTesting.value = false;
  }
}

// ---------- 后台任务限速档位 ----------
const batchPace = ref<"slow" | "standard" | "full">("standard");
const batchPaceHint = ref("");
const PACE_HINT_KEYS: Record<string, string> = {
  slow: "settings.batchPace.hintSlow",
  standard: "settings.batchPace.hintStandard",
  full: "settings.batchPace.hintFull",
};

async function loadBatchPace() {
  try {
    const res = await api.get("/rest/api/v1/batch-pace");
    const p = res.data?.pace;
    if (p === "slow" || p === "standard" || p === "full") {
      batchPace.value = p;
      batchPaceHint.value = t(PACE_HINT_KEYS[p]);
    }
  } catch { /* 静默 */ }
}

async function saveBatchPace(pace: string) {
  try {
    const res = await api.put("/rest/api/v1/batch-pace", { pace });
    if (res.data?.success) {
      batchPaceHint.value = PACE_HINT_KEYS[pace] ? t(PACE_HINT_KEYS[pace]) : "";
      ElMessage.success(t("settings.batchPace.saved"));
    } else {
      ElMessage.error(res.data?.error || t("settings.saveFailed"));
    }
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("settings.saveFailed")));
  }
}

// ---------- 定时任务(每日同步时刻,HH:MM 可配) ----------
const dailyEnabled = ref(true);
const dailyTime = ref("03:00");
let dailySaving = false; // 去抖:enabled/time 连续改动只发一次

async function loadDailyConfig() {
  try {
    const res = await api.get("/rest/api/v1/daily-recommend");
    dailyEnabled.value = !!res.data?.enabled;
    if (typeof res.data?.time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(res.data.time)) {
      dailyTime.value = res.data.time;
    }
  } catch { /* 静默 */ }
}

async function saveDailyConfig() {
  if (dailySaving) return;
  dailySaving = true;
  try {
    await api.put("/rest/api/v1/daily-recommend/config", {
      enabled: dailyEnabled.value,
      time: dailyTime.value || "03:00",
    });
    ElMessage.success(t("settings.dailyTime.saved"));
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("settings.saveFailed")));
  } finally {
    setTimeout(() => { dailySaving = false; }, 300);
  }
}

// ---------- 空闲内存自动回收 ----------
const memoryAutoReclaim = ref(true);
const memoryIdleMinutes = ref(5);
const reclaiming = ref(false);

async function loadMemorySettings() {
  try {
    const res = await api.get("/rest/api/v1/admin/memory-settings");
    memoryAutoReclaim.value = !!res.data?.enabled;
    if (Number.isFinite(res.data?.idleMinutes)) memoryIdleMinutes.value = res.data.idleMinutes;
  } catch { /* 静默 */ }
}
async function saveMemorySettings() {
  try {
    await api.put("/rest/api/v1/admin/memory-settings", {
      enabled: memoryAutoReclaim.value,
      idleMinutes: memoryIdleMinutes.value,
    });
    ElMessage.success(t("settings.memoryReclaim.saved"));
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("settings.saveFailed")));
  }
}
async function reclaimNow() {
  reclaiming.value = true;
  try {
    const res = await api.post("/rest/api/v1/admin/memory/reclaim", {});
    const r = res.data || {};
    const n = (r.caches || []).length;
    const parts = [r.gc ? "reclaimedGc" : "", r.checkpoint ? "reclaimedWal" : ""].filter(Boolean);
    let key = "settings.memoryReclaim.reclaimedFull";
    if (parts.length === 0) key = "settings.memoryReclaim.reclaimed";
    else if (parts.length === 1) key = `settings.memoryReclaim.${parts[0]}`;
    ElMessage.success(t(key, { count: n }));
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("settings.memoryReclaim.reclaimFailed")));
  } finally {
    reclaiming.value = false;
  }
}

// ---------- 日志等级(运行时可调,排障用) ----------
// 后端默认只出 info;排障时在这里切到 debug,整条播放链路(拖动/seek/投递/解码/推流)
// 的明细会立即写进容器日志(docker logs musicflow),**无需重启容器**;用完切回 info。
// 注意:若容器带了 LOG_LEVEL 环境变量且设置项为空,生效值来自 env(下方提示会说明)。
type LogLevelValue = "debug" | "info" | "warn" | "error";
const logLevel = ref<LogLevelValue>("info");
const logLevels = ref<LogLevelValue[]>(["debug", "info", "warn", "error"]);
const logLevelSource = ref<"setting" | "env" | "default">("default");
const logLevelHint = computed(() => {
  switch (logLevelSource.value) {
    case "env": return t("settings.logLevel.sourceEnv");
    case "setting": return t("settings.logLevel.sourceSetting");
    default: return t("settings.logLevel.sourceDefault");
  }
});

async function loadLogLevel() {
  try {
    const res = await api.get("/rest/api/v1/admin/log-settings");
    const lv = res.data?.level;
    if (typeof lv === "string") logLevel.value = lv as LogLevelValue;
    const levels = res.data?.levels;
    if (Array.isArray(levels) && levels.length > 0) logLevels.value = levels as LogLevelValue[];
    if (typeof res.data?.source === "string") logLevelSource.value = res.data.source;
  } catch { /* 静默 */ }
}

async function saveLogLevel(lv: LogLevelValue) {
  try {
    const res = await api.put("/rest/api/v1/admin/log-settings", { level: lv });
    const s = res.data || {};
    if (typeof s.level === "string") logLevel.value = s.level as LogLevelValue;
    if (typeof s.source === "string") logLevelSource.value = s.source;
    ElMessage.success(t("settings.logLevel.saved"));
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("settings.saveFailed")));
  }
}

// ---------- 外观 / 通用 ----------
function clearCache() {
  localStorage.clear();
  ElMessage.success(t('settings.clearCache.done'));
  setTimeout(() => location.reload(), 800);
}

// ---------- 服务配置(跨域白名单 / 播放记录保留天数) ----------
// 这两项原先只能写在 docker-compose 的 environment 里,改一次得重建容器;
// 现在落设置表,保存即生效(CORS 按请求读、保留天数每次清理现读)。
const corsOriginsText = ref("");
const serviceSaving = ref(false);

async function loadServiceConfig() {
  try {
    const res = await api.get("/rest/api/v1/admin/app-settings");
    corsOriginsText.value = Array.isArray(res.data?.corsOrigins) ? res.data.corsOrigins.join("\n") : "";
  } catch { /* 静默 */ }
}

async function saveServiceConfig() {
  serviceSaving.value = true;
  try {
    const res = await api.put("/rest/api/v1/admin/app-settings", {
      corsOrigins: corsOriginsText.value,
    });
    corsOriginsText.value = Array.isArray(res.data?.corsOrigins) ? res.data.corsOrigins.join("\n") : "";
    ElMessage.success(t("settings.service.saved"));
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("settings.saveFailed")));
  } finally {
    serviceSaving.value = false;
  }
}

// ---------- 智能随机播放(配置归 core-smart-shuffle 插件;普通用户只读生效窗口) ----------
const smartSettings = ref<any>(null);
const smartDefaultDays = ref(7);
const smartRetentionDays = ref(7);
const smartCanEdit = ref(false);
const smartSaving = ref(false);
const smartOverrideDraft = reactive<Record<string, number>>({});
const smartWindows = computed<any[]>(() => smartSettings.value?.windows || []);

function applySmartSettings(data: any) {
  if (!data || typeof data !== "object") return;
  smartSettings.value = data;
  if (Number.isFinite(data.defaultDays)) smartDefaultDays.value = data.defaultDays;
  if (Number.isFinite(data.retentionDays)) smartRetentionDays.value = data.retentionDays;
  smartCanEdit.value = !!data.canEdit;
  for (const k of Object.keys(smartOverrideDraft)) delete smartOverrideDraft[k];
}

async function loadSmartShuffle() {
  try {
    const res = await api.get("/rest/api/v1/smart-shuffle/settings");
    applySmartSettings(res.data);
  } catch { /* 静默 */ }
}

async function putSmartWithConfirm(url: string, payload: Record<string, any>) {
  try {
    return await api.put(url, payload);
  } catch (e: any) {
    const data = e?.response?.data;
    if (isRetentionDecreaseConfirmError(e)) {
      await ElMessageBox.confirm(
        t("settings.smartShuffle.confirmDecrease", { oldDays: data.oldRetentionDays, newDays: data.newRetentionDays }),
        t("settings.smartShuffle.confirmTitle"),
        { type: "warning", confirmButtonText: t("common.confirm"), cancelButtonText: t("common.cancel") },
      );
      return await api.put(url, { ...payload, confirm: true });
    }
    throw e;
  }
}

async function saveSmartDefaultDays() {
  smartSaving.value = true;
  try {
    const res = await putSmartWithConfirm("/rest/api/v1/smart-shuffle/default-days", { defaultDays: smartDefaultDays.value });
    applySmartSettings(res.data);
    ElMessage.success(t("settings.smartShuffle.saved"));
  } catch (e: any) {
    if (e !== "cancel" && e !== "close") ElMessage.error(apiErrorText(e, t("settings.saveFailed")));
  } finally {
    smartSaving.value = false;
  }
}

async function saveSmartOverride(playlistId: string, days: number) {
  smartSaving.value = true;
  try {
    const res = await putSmartWithConfirm("/rest/api/v1/smart-shuffle/overrides", { playlistId, days });
    applySmartSettings(res.data);
    ElMessage.success(t("settings.smartShuffle.saved"));
  } catch (e: any) {
    if (e !== "cancel" && e !== "close") ElMessage.error(apiErrorText(e, t("settings.saveFailed")));
  } finally {
    smartSaving.value = false;
  }
}

async function clearSmartOverride(playlistId: string) {
  smartSaving.value = true;
  try {
    const res = await putSmartWithConfirm("/rest/api/v1/smart-shuffle/overrides", { playlistId, days: null });
    applySmartSettings(res.data);
    ElMessage.success(t("settings.smartShuffle.saved"));
  } catch (e: any) {
    if (e !== "cancel" && e !== "close") ElMessage.error(apiErrorText(e, t("settings.saveFailed")));
  } finally {
    smartSaving.value = false;
  }
}

// ---- 打开速度:配置卡「进视口才拉」(2026-10-14) ----
// 原先一进页面并发 6 个 GET(版本 / 代理 / 档位 / 内存 / 定时 + 管理员日志等级)。
// 这些卡纵向排列,屏幕外的卡没必要在首屏就请求 → 按卡片进视口(rootMargin 200px)才拉,
// 每张卡只自动拉一次;不支持 IntersectionObserver 时兜底全量立即拉(功能不回退)。
const pageEl = ref<HTMLElement | null>(null);
const settingCardLoaders: Record<string, () => void> = {
  version: () => { void loadVersion(); },
  proxy: () => { void loadProxy(); },
  batchPace: () => { void loadBatchPace(); },
  daily: () => { void loadDailyConfig(); },
  memory: () => { void loadMemorySettings(); },
  service: () => { void loadServiceConfig(); },
  smartShuffle: () => { void loadSmartShuffle(); },
  // 日志等级卡只在管理员可见(模板里 v-if="authStore.isAdmin"):非管理员没有这张卡,
  // 也就没有元素被观察 → 天然不发请求(与原先 if (authStore.isAdmin) 等效)。
  logLevel: () => { void loadLogLevel(); },
};
let settingsObserver: IntersectionObserver | null = null;

onMounted(() => {
  const root = pageEl.value;
  const load = (key?: string) => {
    const fn = key ? settingCardLoaders[key] : undefined;
    if (!fn) return;
    delete settingCardLoaders[key as string]; // 每张卡只自动拉一次
    fn();
  };
  if (!root || typeof IntersectionObserver === "undefined") {
    Object.keys(settingCardLoaders).forEach((k) => load(k));
    return;
  }
  settingsObserver = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        settingsObserver?.unobserve(e.target);
        load((e.target as HTMLElement).dataset.settingsLoad);
      }
    },
    { rootMargin: "200px 0px" },
  );
  root.querySelectorAll<HTMLElement>("[data-settings-load]").forEach((el) => settingsObserver?.observe(el));
});

onUnmounted(() => { settingsObserver?.disconnect(); settingsObserver = null; });
</script>

<style lang="scss" scoped>
.settings-page { padding: 24px 32px 130px; max-width: 900px; margin: 0 auto; }
.page-header { margin-bottom: 24px; h2 { font-size: 28px; font-weight: 700; margin: 0; } }
.mt-card { margin-top: 18px; }
:deep(.el-card) {
  background: var(--mf-surface-1) !important;
  border: 1px solid var(--mf-border-1) !important;
  border-radius: var(--fnos-radius-lg) !important;
  box-shadow: var(--mf-shadow-card) !important;
}
:deep(.el-descriptions__body) { background: transparent !important; }
:deep(.el-descriptions__label) { background: var(--mf-fill-1) !important; color: var(--fnos-text-secondary) !important; }
:deep(.el-descriptions__content) { background: transparent !important; color: var(--fnos-text-primary) !important; }
h3 { font-size: 15px; font-weight: 600; margin: 0 0 2px; color: var(--fnos-text-primary); }
.setting-item { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; padding: 14px 0; border-bottom: 1px solid var(--mf-border-1);
  &:last-child { border-bottom: none; }
  .setting-label { .title { font-weight: 600; color: var(--fnos-text-primary); } .desc { font-size: 12px; color: var(--fnos-text-tertiary); margin-top: 4px; } }
  .setting-value { flex-shrink: 0; }
}
.gh-link { color: var(--mf-red-text); text-decoration: none; &:hover { text-decoration: underline; } }
.proxy-actions { display: flex; gap: 8px; align-items: center; }
.proxy-input { width: 300px; }
.service-input { width: 320px; }
.batch-pace-actions { display: flex; gap: 10px; align-items: center; }
.memory-actions { display: flex; gap: 10px; align-items: center; }
.log-level-actions { display: flex; gap: 10px; align-items: center; }
.pace-hint { font-size: 12px; color: var(--fnos-text-tertiary); }

/* ===== 外观皮肤选择（2×2 卡片，纯 CSS 迷你预览） ===== */
.theme-desc { margin: 6px 0 0; font-size: 12px; line-height: 1.6; color: var(--fnos-text-tertiary); }
.theme-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  margin-top: 16px;
}
.theme-card {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px 12px;
  text-align: left;
  border-radius: 14px;
  border: 1px solid var(--mf-border-2);
  background: var(--mf-fill-1);
  color: var(--fnos-text-primary);
  font-family: inherit;
  cursor: pointer;
  transition: transform 0.16s ease, box-shadow 0.2s ease, border-color 0.2s ease, background 0.2s ease;
  &:hover {
    transform: translateY(-2px);
    border-color: var(--mf-border-3);
    background: var(--mf-fill-2);
    box-shadow: var(--fnos-shadow-medium);
  }
  &:active { transform: translateY(0) scale(0.99); }
  &:focus-visible { outline: 2px solid var(--fnos-red-ring); outline-offset: 2px; }
  &.active {
    border-color: var(--fnos-red);
    background: var(--fnos-red-soft);
    box-shadow: 0 0 0 1px var(--fnos-red-soft), var(--fnos-shadow-medium);
  }
}
.theme-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 4px; }
.theme-name { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 600; }
.theme-default {
  font-style: normal;
  font-size: 10px;
  font-weight: 500;
  line-height: 16px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--mf-fill-3);
  color: var(--fnos-text-secondary);
}
.theme-mode { font-size: 11px; color: var(--fnos-text-tertiary); white-space: nowrap; }
.theme-tip { font-size: 11px; line-height: 1.45; color: var(--fnos-text-tertiary); }

/* 迷你界面预览：不做真实页面，只画侧栏 + 卡片 + 播放药丸，
   让四套皮肤在设置页里「所见即所得」。纯 CSS 渐变/色块，无图片。 */
.theme-preview {
  position: relative;
  display: block;
  height: 92px;
  border-radius: 10px;
  overflow: hidden;
  border: 1px solid var(--mf-border-1);
}
.tp-side { position: absolute; left: 0; top: 0; bottom: 0; width: 26%; }
.tp-body { position: absolute; left: 26%; right: 0; top: 0; bottom: 0; padding: 10px 10px 0; display: flex; flex-direction: column; gap: 8px; }
.tp-row { display: flex; align-items: center; gap: 7px; }
.tp-cover { width: 22px; height: 22px; border-radius: 6px; background: linear-gradient(135deg, #f62c55, #fc5e25); flex-shrink: 0; }
.tp-lines { display: flex; flex-direction: column; gap: 4px; flex: 1; }
.tp-lines i { display: block; height: 4px; border-radius: 2px; }
.tp-lines i:nth-child(1) { width: 72%; }
.tp-lines i:nth-child(2) { width: 44%; }
.tp-row-2 { gap: 6px; }
.tp-tile { flex: 1; height: 28px; border-radius: 6px; }
.tp-bar { position: absolute; left: 31%; right: 8%; bottom: 7px; height: 12px; border-radius: 999px; }
.tp-check {
  position: absolute;
  top: 8px;
  right: 8px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--fnos-red);
  color: #fff;
  display: none;
  align-items: center;
  justify-content: center;
  box-shadow: 0 2px 8px rgba(246, 44, 85, 0.45);
}
.theme-card.active .tp-check { display: inline-flex; }

/* —— 暗色玻璃预览 —— */
.theme-card.is-dark-glass .theme-preview {
  background:
    radial-gradient(60% 70% at 22% 18%, rgba(126, 96, 220, 0.45), transparent 62%),
    radial-gradient(55% 55% at 86% 78%, rgba(246, 44, 85, 0.30), transparent 60%),
    linear-gradient(140deg, #241f38 0%, #17141f 55%, #131019 100%);
}
.theme-card.is-dark-glass .tp-side { background: rgba(24, 22, 34, 0.42); border-right: 1px solid rgba(255, 255, 255, 0.07); -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px); }
.theme-card.is-dark-glass .tp-lines i { background: rgba(255, 255, 255, 0.55); }
.theme-card.is-dark-glass .tp-lines i:nth-child(2) { background: rgba(255, 255, 255, 0.28); }
.theme-card.is-dark-glass .tp-tile { background: rgba(255, 255, 255, 0.08); border: 1px solid rgba(255, 255, 255, 0.06); }
.theme-card.is-dark-glass .tp-bar { background: rgba(15, 14, 22, 0.46); border: 1px solid rgba(255, 255, 255, 0.10); -webkit-backdrop-filter: blur(8px); backdrop-filter: blur(8px); }

/* —— 简洁暗黑预览 —— */
.theme-card.is-dark-clean .theme-preview { background: linear-gradient(180deg, #16181d 0%, #101114 100%); }
.theme-card.is-dark-clean .tp-side { background: #181a1f; border-right: 1px solid rgba(255, 255, 255, 0.06); }
.theme-card.is-dark-clean .tp-lines i { background: rgba(242, 243, 245, 0.55); }
.theme-card.is-dark-clean .tp-lines i:nth-child(2) { background: rgba(242, 243, 245, 0.30); }
.theme-card.is-dark-clean .tp-tile { background: #1d2025; border: 1px solid rgba(255, 255, 255, 0.06); }
.theme-card.is-dark-clean .tp-bar { background: #181a1f; border: 1px solid rgba(255, 255, 255, 0.09); }

/* —— 简洁浅白预览 —— */
.theme-card.is-light-clean .theme-preview { background: linear-gradient(180deg, #f8f9fb 0%, #eef0f4 100%); }
.theme-card.is-light-clean .tp-side { background: #ffffff; border-right: 1px solid rgba(15, 23, 42, 0.08); }
.theme-card.is-light-clean .tp-lines i { background: #c3c9d4; }
.theme-card.is-light-clean .tp-lines i:nth-child(2) { background: #dfe3ea; }
.theme-card.is-light-clean .tp-tile { background: #ffffff; border: 1px solid rgba(15, 23, 42, 0.08); }
.theme-card.is-light-clean .tp-bar { background: #ffffff; border: 1px solid rgba(15, 23, 42, 0.10); box-shadow: 0 4px 10px rgba(15, 23, 42, 0.10); }

/* —— 浅色玻璃预览 —— */
.theme-card.is-light-glass .theme-preview {
  background:
    radial-gradient(55% 65% at 20% 15%, rgba(150, 180, 255, 0.55), transparent 62%),
    radial-gradient(50% 55% at 88% 82%, rgba(255, 150, 180, 0.42), transparent 60%),
    linear-gradient(140deg, #eef2fc 0%, #f7eefb 55%, #eef6fb 100%);
}
.theme-card.is-light-glass .tp-side { background: rgba(255, 255, 255, 0.42); border-right: 1px solid rgba(255, 255, 255, 0.85); -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px); }
.theme-card.is-light-glass .tp-lines i { background: #aab0c0; }
.theme-card.is-light-glass .tp-lines i:nth-child(2) { background: #c9cedb; }
.theme-card.is-light-glass .tp-tile { background: rgba(255, 255, 255, 0.44); border: 1px solid rgba(255, 255, 255, 0.85); box-shadow: 0 2px 8px rgba(80, 60, 120, 0.08); }
.theme-card.is-light-glass .tp-bar { background: rgba(255, 255, 255, 0.52); border: 1px solid rgba(255, 255, 255, 0.9); box-shadow: 0 4px 12px rgba(80, 60, 120, 0.14); -webkit-backdrop-filter: blur(8px); backdrop-filter: blur(8px); }

@media (prefers-reduced-motion: reduce) {
  .theme-card, .theme-card:hover { transition: none !important; transform: none !important; }
}

@media (max-width: 768px) {
  .settings-page { padding: 20px 16px; }
  .page-header h2 { font-size: 24px; }
  .setting-item { flex-direction: column; gap: 10px; }
  .proxy-input { width: 100%; }
  .proxy-actions { flex-wrap: wrap; }
  .theme-grid { gap: 10px; }
  .theme-preview { height: 80px; }
}
@media (max-width: 420px) {
  .theme-grid { grid-template-columns: 1fr; }
}
</style>