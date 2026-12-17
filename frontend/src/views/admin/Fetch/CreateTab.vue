<template>
  <div class="tab-panel create-tab">
    <!-- ===== 按歌曲创建下载任务 ===== -->
    <section class="section-card">
      <div class="section-head">
        <h3 class="section-title">{{ t("admin.fetch.create.sectionTitle") }}</h3>
      </div>
      <p class="section-desc">{{ t("admin.fetch.create.inputHint") }}</p>
      <el-input
        v-model="targetsText"
        type="textarea"
        :rows="8"
        :placeholder="t('admin.fetch.create.placeholder')"
      />
      <div class="section-actions">
        <span class="hint">{{ t("admin.fetch.create.parsedCount", { count: parsedCount }) }}</span>
        <el-button type="primary" :loading="startLoading" @click="doStart">
          <MfIcon name="Download" />{{ t("admin.fetch.create.start") }}
        </el-button>
      </div>
    </section>

    <!-- ===== 全库平台音乐下载 ===== -->
    <section v-loading="libraryLoading" class="section-card">
      <div class="section-head">
        <h3 class="section-title">{{ t("admin.fetch.library.title") }}</h3>
        <div class="stat-chips">
          <el-tag type="warning">{{ t("admin.fetch.library.pending", { count: libraryPlan?.pending ?? 0 }) }}</el-tag>
          <el-tag type="info">{{ t("admin.fetch.library.attempted", { count: libraryPlan?.attempted ?? 0 }) }}</el-tag>
          <span v-if="libraryPlan" class="hint">{{ t("admin.fetch.library.total", { count: libraryPlan.total }) }}</span>
        </div>
      </div>
      <p class="section-desc">{{ t("admin.fetch.library.hint") }}</p>
      <div class="section-actions">
        <span class="hint">{{ t("admin.fetch.library.batchSize") }}</span>
        <el-input-number v-model="libraryBatchSize" :min="1" :max="500" controls-position="right" />
        <el-button type="primary" :loading="libraryStarting" @click="doStartLibrary">
          <MfIcon name="Download" />{{ t("admin.fetch.library.start") }}
        </el-button>
        <el-button :loading="libraryResetting" @click="doResetLibrary">{{ t("admin.fetch.library.reset") }}</el-button>
        <el-button :loading="libraryLoading" @click="loadLibraryPlan">
          <MfIcon name="RefreshCw" />{{ t("admin.fetch.library.reload") }}
        </el-button>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ElMessage, ElMessageBox } from "element-plus";
import { apiErrorText } from "@/utils/apiError";
import {
  createFetchTask,
  getLibraryPlan,
  resetLibraryAttempts,
  startLibraryTask,
  type FetchTargetInput,
  type LibraryPlan,
} from "@/api/fetch";

import { shortId } from "./jobFormat";

const props = defineProps<{ active: boolean }>();
const emit = defineEmits<{ (e: "navigate", tab: "jobs"): void }>();

const { t } = useI18n();

// ---------- 新建下载任务 ----------
const targetsText = ref("");
const startLoading = ref(false);

/** 每行一首：支持「歌名 - 歌手」或「歌名」。 */
function parseTargets(text: string): FetchTargetInput[] {
  const out: FetchTargetInput[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const idx = line.lastIndexOf(" - ");
    if (idx > 0) {
      const title = line.slice(0, idx).trim();
      const artist = line.slice(idx + 3).trim();
      if (title) out.push(artist ? { title, artist } : { title });
    } else {
      out.push({ title: line });
    }
  }
  return out;
}

const parsedCount = computed(() => parseTargets(targetsText.value).length);

async function doStart(): Promise<void> {
  const targets = parseTargets(targetsText.value);
  if (!targets.length) {
    ElMessage.warning(t("admin.fetch.create.emptyInput"));
    return;
  }
  startLoading.value = true;
  try {
    const jobId = await createFetchTask(targets);
    ElMessage.success(t("admin.fetch.create.started", { id: shortId(jobId) }));
    emit("navigate", "jobs");
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("admin.fetch.create.startFailed")));
  } finally {
    startLoading.value = false;
  }
}

// ---------- 全库下载 ----------
const libraryPlan = ref<LibraryPlan | null>(null);
const libraryLoading = ref(false);
const libraryStarting = ref(false);
const libraryResetting = ref(false);
const libraryBatchSize = ref(500);

async function loadLibraryPlan(): Promise<void> {
  libraryLoading.value = true;
  try {
    libraryPlan.value = await getLibraryPlan(0);
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("admin.fetch.library.loadFailed")));
  } finally {
    libraryLoading.value = false;
  }
}

async function doStartLibrary(): Promise<void> {
  libraryStarting.value = true;
  try {
    const res = await startLibraryTask(libraryBatchSize.value);
    ElMessage.success(t("admin.fetch.library.started", { enqueued: res.enqueued, remaining: res.remaining }));
    await loadLibraryPlan();
    emit("navigate", "jobs");
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("admin.fetch.library.startFailed")));
  } finally {
    libraryStarting.value = false;
  }
}

async function doResetLibrary(): Promise<void> {
  try {
    await ElMessageBox.confirm(t("admin.fetch.library.resetConfirm"), t("admin.fetch.library.reset"), {
      type: "warning",
    });
  } catch {
    return;
  }
  libraryResetting.value = true;
  try {
    const cleared = await resetLibraryAttempts();
    ElMessage.success(t("admin.fetch.library.resetDone", { count: cleared }));
    await loadLibraryPlan();
  } catch (e: any) {
    ElMessage.error(apiErrorText(e, t("admin.fetch.library.resetFailed")));
  } finally {
    libraryResetting.value = false;
  }
}

function onActivate(): void {
  void loadLibraryPlan();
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

defineExpose({ refresh: loadLibraryPlan });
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

@media (max-width: 768px) {
  .section-card { padding: 14px; }
  .section-actions { gap: 8px; }
}
</style>
