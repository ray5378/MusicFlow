<template>
  <div class="keywords-page">
    <div class="page-header">
      <h2>{{ t('keywords.title') }}</h2>
      <div class="header-actions" v-if="currentKeyword">
        <el-button type="primary" :loading="roaming" @click="playKeywordRoam()">
          <MfIcon name="Shuffle" />{{ t('genres.randomRoam') }}
        </el-button>
        <el-button @click="backToAll"><MfIcon name="X" />{{ t('genres.back') }}</el-button>
      </div>
    </div>

    <!-- 全部类合歌单:每个类合歌单一张卡(封面为当日封面,与首页分区同源) -->
    <template v-if="!currentKeyword">
      <div v-if="keywordsError" class="load-error">
        <span>{{ t('common.loadFailed') }}</span>
        <el-button size="small" @click="loadKeywords">{{ t('genres.retry') }}</el-button>
      </div>
      <div class="keyword-grid" v-loading="keywordsLoading">
        <PlaylistCard
          v-for="(k, idx) in keywords"
          :key="k.id"
          :cover-src="k.coverArt ? cover(k.coverArt) : ''"
          :title="k.name"
          :subtitle="cardSubtitle(k)"
          :play-action="k.playlistCount > 0 ? () => playKeywordRoam(k) : undefined"
          :play-label="t('home.play', { name: k.name })"
          :stagger="Math.min(idx + 1, 8)"
          lazy-cover
          @open="openKeyword(k)"
        />
        <div v-if="!keywordsLoading && !keywordsError && keywords.length === 0" class="keyword-empty">{{ t('keywords.empty') }}</div>
      </div>
    </template>

    <!-- 单个类合歌单详情:命中的歌单列表(只含歌单,不含歌曲) -->
    <template v-else>
      <div class="keyword-header">
        <h3>{{ currentKeyword.name }}</h3>
        <span class="keyword-meta">{{ t('genres.playlistsCount', { count: currentKeyword.playlistCount }) }}</span>
      </div>
      <div v-if="keywordDetailError" class="load-error">
        <span>{{ t('common.loadFailed') }}</span>
        <el-button size="small" @click="loadKeywordPlaylists">{{ t('genres.retry') }}</el-button>
      </div>
      <div class="keyword-grid" v-loading="keywordLoading">
        <PlaylistCard
          v-for="(pl, idx) in keywordPlaylists"
          :key="pl.id"
          :cover-src="pl.coverArt ? cover(pl.coverArt) : ''"
          :title="pl.name"
          :subtitle="pl.songCount ? t('home.trackCount', { count: pl.songCount }) : t('home.playlist')"
          :play-action="() => playKeywordPlaylist(pl)"
          :play-label="t('home.play', { name: pl.name })"
          :stagger="Math.min(idx + 1, 6)"
          lazy-cover
          @open="go('/playlists/' + pl.id)"
        />
        <div v-if="!keywordLoading && !keywordDetailError && keywordPlaylists.length === 0" class="keyword-empty">{{ t('genres.keywordEmpty') }}</div>
      </div>
      <div class="pagination-bar" v-if="keywordTotal > 0">
        <PagePagination
          :total="keywordTotal"
          :page="keywordPage"
          :page-size="keywordPageSize"
          storage-key="keywordsPageSize"
          @change="onKeywordPageChange"
        />
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted } from "vue";
import { useI18n } from "vue-i18n";
import { useRouter, useRoute } from "vue-router";
import { ElMessage } from "element-plus";
import api from "@/api";
import PagePagination from "@/components/PagePagination.vue";
import PlaylistCard from "@/components/PlaylistCard.vue";
import { usePlayContent } from "@/composables/usePlayContent";
import { coverUrl } from "@/utils/cover";

const { t } = useI18n();
const router = useRouter();
const route = useRoute();
const play = usePlayContent();

// 列表/详情接口耗时可能随歌单量增长;单独放宽超时,失败时保留已有数据并显示重试。
const KEYWORDS_TIMEOUT_MS = 30_000;
const keywordsError = ref(false);
const keywordDetailError = ref(false);

const keywords = ref<any[]>([]);
const keywordsLoading = ref(false);
const currentKeywordId = ref("");
const keywordPlaylists = ref<any[]>([]);
const keywordLoading = ref(false);
const keywordPage = ref(1);
const keywordTotal = ref(0);
const keywordPageSize = ref(parseInt(localStorage.getItem("keywordsPageSize") || "25"));
if (![15, 25, 50, 100].includes(keywordPageSize.value)) keywordPageSize.value = 25;
const roaming = ref(false);

const currentKeyword = computed<any | null>(() => {
  if (!currentKeywordId.value) return null;
  return keywords.value.find((k: any) => k.id === currentKeywordId.value) || null;
});

function cover(id: string) {
  return coverUrl(id, 300);
}
function go(path: string) {
  router.push(path);
}
function cardSubtitle(k: any) {
  return `${t("genres.playlistsCount", { count: k.playlistCount })} · ${t("home.trackCount", { count: k.songCount })}`;
}

async function loadKeywords() {
  keywordsLoading.value = true;
  keywordsError.value = false;
  try {
    const res = await api.get("/rest/api/v1/keywords", { timeout: KEYWORDS_TIMEOUT_MS });
    keywords.value = res.data.disabled ? [] : (res.data.items || []);
  } catch {
    keywordsError.value = true;
  } finally {
    keywordsLoading.value = false;
  }
}

/** 按路由 ?keyword=<keywordId|roamPlaylistId> 解析当前类合歌单(兼容首页卡片跳转)。 */
function syncFromRoute() {
  const q = typeof route.query.keyword === "string" ? route.query.keyword : "";
  if (!q) {
    currentKeywordId.value = "";
    keywordPlaylists.value = [];
    keywordTotal.value = 0;
    keywordPage.value = 1;
    return;
  }
  const hit = keywords.value.find((k: any) => k.id === q || k.roamPlaylistId === q);
  if (!hit) {
    currentKeywordId.value = "";
    keywordPlaylists.value = [];
    keywordTotal.value = 0;
    return;
  }
  const changed = currentKeywordId.value !== hit.id;
  currentKeywordId.value = hit.id;
  if (changed) {
    keywordPage.value = 1;
    keywordPlaylists.value = [];
    keywordTotal.value = 0;
    loadKeywordPlaylists();
  }
}

function openKeyword(k: any) {
  router.push({ path: "/keywords", query: { keyword: k.id } });
}

function backToAll() {
  router.push("/keywords");
}

async function loadKeywordPlaylists() {
  const kw = currentKeyword.value;
  if (!kw) return;
  keywordLoading.value = true;
  keywordDetailError.value = false;
  try {
    const res = await api.get(`/rest/api/v1/keywords/${kw.id}/playlists`, {
      params: { page: keywordPage.value, pageSize: keywordPageSize.value },
      timeout: KEYWORDS_TIMEOUT_MS,
    });
    keywordPlaylists.value = res.data.items || [];
    keywordTotal.value = res.data.total || 0;
  } catch {
    keywordDetailError.value = true;
  } finally {
    keywordLoading.value = false;
  }
}

function onKeywordPageChange(page: number, size?: number) {
  keywordPage.value = page;
  if (size) keywordPageSize.value = size;
  loadKeywordPlaylists();
}

async function playKeywordPlaylist(pl: any) {
  if (!pl) return;
  const n = await play.playPlaylist(pl.id);
  if (n) ElMessage.success(t("home.playingPlaylist", { name: pl.name }));
  else ElMessage.warning(t("home.playlistEmpty"));
}

async function playKeywordRoam(k?: any) {
  const target = k && k.roamPlaylistId ? k : currentKeyword.value;
  if (!target || roaming.value) return;
  const roamId = target.roamPlaylistId;
  if (!roamId) return;
  roaming.value = true;
  try {
    const n = await play.playShuffledPlaylist(roamId);
    if (n) ElMessage.success(t("genres.roaming", { name: target.name }));
    else ElMessage.warning(t("genres.roamEmpty"));
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.error || t("genres.createFailed"));
  } finally {
    roaming.value = false;
  }
}

watch(() => route.query.keyword, () => syncFromRoute());

onMounted(async () => {
  await loadKeywords();
  syncFromRoute();
});
</script>

<style lang="scss" scoped>
.keywords-page { padding: 24px 32px 130px; max-width: 1400px; margin: 0 auto; }
.page-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px; flex-wrap: wrap; gap: 12px; h2 { font-size: 28px; font-weight: 700; } .header-actions { display: flex; gap: 8px; flex-wrap: wrap; } }
.keyword-header { display: flex; align-items: baseline; gap: 10px; margin: 4px 0 16px; h3 { font-size: 20px; font-weight: 600; color: var(--fnos-text-primary); } .keyword-meta { font-size: 12px; color: var(--fnos-text-tertiary); } }
.keyword-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 16px; min-height: 80px; }
.keyword-empty { width: 100%; text-align: center; color: var(--fnos-text-muted); padding: 30px 0; font-size: 13px; }
.load-error { display: flex; align-items: center; gap: 10px; padding: 10px 14px; margin-bottom: 12px; border-radius: 8px; background: var(--fnos-red-soft); color: var(--fnos-red); font-size: 13px; }
.pagination-bar { margin-top: 20px; display: flex; justify-content: center; }

@media (max-width: 768px) {
  .keywords-page { padding: 20px 16px 110px; }
  .page-header { flex-direction: column; align-items: flex-start; }
  .header-actions { width: 100%; }
  .header-actions .el-button { flex: 1; }
  .keyword-grid { grid-template-columns: repeat(auto-fill, minmax(130px, 1fr)); gap: 12px; }
}
</style>
