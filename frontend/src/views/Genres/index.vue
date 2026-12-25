<template>
  <div class="genres-page">
    <div class="page-header">
      <h2>{{ t('genres.title') }}</h2>
      <div class="header-actions" v-if="activeTab === 'tags' && currentGenre">
        <el-button type="primary" @click="playAll" :disabled="songs.length === 0"><MfIcon name="Play" />{{ t('genres.playAll') }}</el-button>
        <el-button :disabled="selectedSongs.length === 0" @click="openAddToPlaylistDialog"><MfIcon name="Plus" />{{ t('genres.addToPlaylist', { count: selectedSongs.length }) }}</el-button>
        <el-button @click="clearGenre"><MfIcon name="X" />{{ t('genres.back') }}</el-button>
      </div>
    </div>

    <!-- 子标题切换:类合歌单 | 音乐标签(默认展示类合歌单) -->
    <div class="sub-tabs" role="tablist">
      <button
        type="button"
        role="tab"
        class="sub-tab"
        :class="{ active: activeTab === 'keywords' }"
        :aria-selected="activeTab === 'keywords'"
        @click="switchTab('keywords')"
      >
        {{ t('genres.keywordsTitle') }}
      </button>
      <button
        type="button"
        role="tab"
        class="sub-tab"
        :class="{ active: activeTab === 'tags' }"
        :aria-selected="activeTab === 'tags'"
        @click="switchTab('tags')"
      >
        {{ t('genres.genresTitle') }}
      </button>
    </div>

    <!-- 类合歌单:全部类合歌单卡片网格(卡片点播放=随机漫游,点卡片进详情) -->
    <template v-if="activeTab === 'keywords'">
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
        <div v-if="!keywordsLoading && !keywordsError && keywords.length === 0" class="genre-empty">{{ t('keywords.empty') }}</div>
      </div>
    </template>

    <!-- 音乐标签:流派 chips + 选中流派后的歌曲列表 -->
    <template v-else>
      <div v-if="genresError" class="load-error">
        <span>{{ t('common.loadFailed') }}</span>
        <el-button size="small" @click="loadGenres">{{ t('genres.retry') }}</el-button>
      </div>
      <div class="genre-list" v-loading="genresLoading">
        <div
          class="genre-chip"
          :class="{ active: currentGenre === g.name }"
          v-for="g in genres"
          :key="g.name"
          @click="selectGenre(g)"
        >
          <span class="genre-name">{{ g.name }}</span>
          <span class="genre-count">{{ t('genres.songsCount', { count: g.songCount }) }}</span>
        </div>
        <div v-if="genres.length === 0 && !genresLoading && !genresError" class="genre-empty">{{ t('genres.empty') }}</div>
      </div>

      <template v-if="currentGenre">
        <SongTable
          :songs="songs"
          :offset="(currentPage - 1) * pageSize"
          :selectable="!isMobile"
          :loading="loading"
          @play="playSong"
          @select="onSelectionChange"
        />
        <div class="pagination-bar">
          <PagePagination :total="total" :page="currentPage" :page-size="pageSize" storage-key="genresPageSize" @change="onPageChange" />
        </div>
      </template>
    </template>

    <!-- Add to playlist dialog -->
    <el-dialog v-model="showPlaylistDialog" :title="t('genres.addToPlaylistTitle')" width="420px" :append-to-body="true">
      <div class="playlist-dialog-song">{{ t('genres.addToPlaylistHint', { count: selectedSongs.length }) }}</div>
      <div class="playlist-search">
        <el-input v-model="plPicker.keyword" :placeholder="t('playlistPicker.searchPlaceholder')" prefix-icon="Search" clearable />
        <div class="playlist-count">{{ t('playlistPicker.countInfo', { loaded: plPicker.items.length, total: plPicker.total }) }}</div>
      </div>
      <div class="playlist-list" v-loading="plPicker.loading" @scroll="onPlaylistScroll">
        <div v-for="pl in plPicker.items" :key="pl.id" class="playlist-item" :class="{ active: addingPlaylistId === pl.id }" @click="addToPlaylist(pl)">
          <MfIcon name="List" class="pl-icon"  />
          <div class="pl-info">
            <div class="pl-name">{{ pl.name }}</div>
            <div class="pl-meta">{{ t('genres.songsCount', { count: pl.songCount }) }}</div>
          </div>
          <MfIcon name="Loader2" v-if="addingPlaylistId === pl.id" class="is-loading"  spin />
        </div>
        <div v-if="plPicker.items.length === 0 && !plPicker.loading" class="empty-tip">
          {{ plPicker.keyword.trim() ? t('playlistPicker.noMatch') : t('genres.noPlaylists') }}
        </div>
      </div>
      <div class="create-playlist-row">
        <el-input v-model="newPlaylistName" :placeholder="t('genres.newPlaylistPlaceholder')" clearable @keyup.enter="createAndAdd" />
        <el-button type="primary" @click="createAndAdd" :disabled="!newPlaylistName">{{ t('genres.createAndAdd') }}</el-button>
      </div>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted } from "vue";
import { useI18n } from "vue-i18n";
import { useRouter, useRoute } from "vue-router";
import { usePlayerStore, Song } from "@/stores/player";
import { ElMessage } from "element-plus";
import api from "@/api";
import PagePagination from "@/components/PagePagination.vue";
import PlaylistCard from "@/components/PlaylistCard.vue";
import { useIsMobile } from "@/composables/useIsMobile";
import { usePlayContent } from "@/composables/usePlayContent";
import { coverUrl } from "@/utils/cover";
import SongTable from "@/components/SongTable.vue";
import { usePagedPlaylists } from "@/composables/usePagedPlaylists";
import { runBatched } from "@/utils/asyncTask";
const playerStore = usePlayerStore();
const play = usePlayContent();
const router = useRouter();
const route = useRoute();
const { t } = useI18n();
const genres = ref<any[]>([]);
const genresLoading = ref(false);
const currentGenre = ref("");
const songs = ref<Song[]>([]);
const isMobile = useIsMobile();
const loading = ref(false);
const currentPage = ref(1);
const total = ref(0);
const pageSize = ref(parseInt(localStorage.getItem("genresPageSize") || "25"));
if (![15, 25, 50, 100].includes(pageSize.value)) pageSize.value = 25;

// 子标题:类合歌单(默认) / 音乐标签
type TabKey = "keywords" | "tags";
const activeTab = ref<TabKey>("keywords");

// 类合歌单/音乐标签聚合接口耗时可能随歌单量增长;单独放宽超时,避免默认 6s 被
// 中断后静默清空页面(失败时保留已有数据并显示重试)。
const KEYWORDS_TIMEOUT_MS = 30_000;
const GENRES_TIMEOUT_MS = 30_000;
const genresError = ref(false);
const keywordsError = ref(false);

// Keywords (keyword-roam plugin): 全部类合歌单卡片网格(与 /keywords 页同源)
const keywords = ref<any[]>([]);
const keywordsLoading = ref(false);
const roaming = ref(false);

function cover(id: string) {
  return coverUrl(id, 300);
}
function go(path: string) {
  router.push(path);
}
function cardSubtitle(k: any) {
  return `${t("genres.playlistsCount", { count: k.playlistCount })} · ${t("home.trackCount", { count: k.songCount })}`;
}

// Batch add to playlist
const showPlaylistDialog = ref(false);
const selectedSongs = ref<Song[]>([]);
// Playlist picker pagination + name search.
const plPicker = usePagedPlaylists();
const addingPlaylistId = ref("");
const newPlaylistName = ref("");

function switchTab(tab: TabKey) {
  activeTab.value = tab;
  if (tab === "tags" && genresError.value && genres.value.length === 0 && !genresLoading.value) loadGenres();
  if (tab === "keywords" && keywordsError.value && keywords.value.length === 0 && !keywordsLoading.value) loadKeywords();
}

function playSong(song: Song) { playerStore.playSong(song); }
function playAll() { if (songs.value.length > 0) playerStore.playQueue(songs.value); }
function onSelectionChange(rows: Song[]) { selectedSongs.value = rows; }

async function loadGenres() {
  genresLoading.value = true;
  genresError.value = false;
  try {
    const res = await api.get("/rest/api/v1/genres", { timeout: GENRES_TIMEOUT_MS });
    genres.value = res.data.items || [];
  } catch {
    // 保留已有列表;仅标记失败,由页面显示重试,避免超时被误判成“没有风格”。
    genresError.value = true;
  } finally { genresLoading.value = false; }
}

async function loadKeywords() {
  keywordsLoading.value = true;
  keywordsError.value = false;
  try {
    const res = await api.get("/rest/api/v1/keywords", { timeout: KEYWORDS_TIMEOUT_MS });
    keywords.value = res.data.disabled ? [] : (res.data.items || []);
  } catch {
    keywordsError.value = true;
  } finally { keywordsLoading.value = false; }
}

/** 类合歌单卡片点击:进独立类合歌单详情页(命中歌单网格)。 */
function openKeyword(k: any) {
  router.push({ path: "/keywords", query: { keyword: k.id } });
}

/** 类合歌单卡片点播放:随机漫游(动态歌单洗牌整单播放)。 */
async function playKeywordRoam(k?: any) {
  if (!k || roaming.value) return;
  const roamId = k.roamPlaylistId;
  if (!roamId) return;
  roaming.value = true;
  try {
    const n = await play.playShuffledPlaylist(roamId);
    if (n) ElMessage.success(t("genres.roaming", { name: k.name }));
    else ElMessage.warning(t("genres.roamEmpty"));
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.error || t("genres.createFailed"));
  } finally {
    roaming.value = false;
  }
}

function selectGenre(g: any) {
  if (currentGenre.value === g.name) {
    clearGenre();
    return;
  }
  currentGenre.value = g.name;
  currentPage.value = 1;
  loadSongs();
}

function clearGenre() {
  currentGenre.value = "";
  songs.value = [];
  total.value = 0;
}

async function loadSongs() {
  if (!currentGenre.value) return;
  loading.value = true;
  try {
    const res = await api.get("/rest/api/v1/songs", {
      params: { page: currentPage.value, pageSize: pageSize.value, genre: currentGenre.value },
    });
    songs.value = res.data.items || [];
    total.value = res.data.total || 0;
  } catch { songs.value = []; total.value = 0; }
  finally { loading.value = false; }
}

function onPageChange(page: number, size?: number) {
  currentPage.value = page;
  if (size) pageSize.value = size;
  loadSongs();
}

function openAddToPlaylistDialog() {
  showPlaylistDialog.value = true;
  newPlaylistName.value = "";
  plPicker.load(true);
}

function onPlaylistScroll(e: Event) {
  const el = e.target as HTMLElement;
  if (el.scrollHeight - el.scrollTop - el.clientHeight <= 24) plPicker.loadMore();
}

async function addToPlaylist(pl: any) {
  if (selectedSongs.value.length === 0 || addingPlaylistId.value) return;
  addingPlaylistId.value = pl.id;
  try {
    await runBatched(selectedSongs.value, (s) =>
      api.post("/rest/updatePlaylist", { playlistId: pl.id, songIdToAdd: s.id }),
    );
    ElMessage.success(t("genres.added", { count: selectedSongs.value.length, name: pl.name }));
    showPlaylistDialog.value = false;
  } catch (e: any) {
    ElMessage.error(e.response?.data?.error || t("genres.addFailed"));
  } finally {
    addingPlaylistId.value = "";
  }
}

async function createAndAdd() {
  if (!newPlaylistName.value || selectedSongs.value.length === 0) return;
  if (addingPlaylistId.value) return;
  addingPlaylistId.value = "new";
  try {
    const res = await api.post("/rest/createPlaylist", { name: newPlaylistName.value });
    const plId = res.data["subsonic-response"]?.playlist?.id;
    if (plId) {
      await runBatched(selectedSongs.value, (s) =>
        api.post("/rest/updatePlaylist", { playlistId: plId, songIdToAdd: s.id }),
      );
    }
    ElMessage.success(t("genres.createdAndAdded", { count: selectedSongs.value.length }));
    showPlaylistDialog.value = false;
  } catch (e: any) {
    ElMessage.error(e.response?.data?.error || t("genres.createFailed"));
  } finally {
    addingPlaylistId.value = "";
  }
}

onMounted(() => {
  // 旧链接 /genres?keyword=<id|roamId> 兼容:重定向到独立类合歌单页。
  const q = typeof route.query.keyword === "string" ? route.query.keyword : "";
  if (q) {
    router.replace({ path: "/keywords", query: { keyword: q } });
    return;
  }
  loadGenres();
  loadKeywords();
});
</script>

<style lang="scss" scoped>
.genres-page { padding: 24px 32px 130px; max-width: 1400px; margin: 0 auto; }
.page-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; flex-wrap: wrap; gap: 12px; h2 { font-size: 28px; font-weight: 700; } .header-actions { display: flex; gap: 8px; flex-wrap: wrap; } }
.sub-tabs { display: flex; align-items: center; gap: 24px; border-bottom: 1px solid var(--mf-border-2); margin-bottom: 20px; }
.sub-tab { position: relative; padding: 8px 2px 12px; background: none; border: none; cursor: pointer; font-size: 15px; font-weight: 500; color: var(--fnos-text-secondary); transition: color 0.2s;
  &::after { content: ""; position: absolute; left: 0; right: 0; bottom: -1px; height: 2px; border-radius: 2px; background: transparent; transition: background 0.2s; }
  &:hover { color: var(--fnos-text-primary); }
  &.active { color: var(--fnos-red); font-weight: 600; &::after { background: var(--fnos-red); } }
}
.genre-list { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 24px; min-height: 40px; }
.genre-chip { display: flex; align-items: center; gap: 8px; padding: 8px 14px; border-radius: 20px; background: var(--mf-fill-2); border: 1px solid var(--mf-border-2); cursor: pointer; transition: all 0.2s;
  &:hover { background: var(--mf-fill-3); border-color: var(--mf-border-3); }
  &:active { transform: scale(0.96); }
  &.active { background: var(--fnos-red); border-color: var(--fnos-red); color: var(--fnos-text-on-accent); box-shadow: var(--mf-red-glow-soft);
    .genre-count { color: var(--fnos-text-on-accent); opacity: 0.85; }
  }
  .genre-name { font-size: 13px; font-weight: 500; color: var(--fnos-text-primary); }
  .genre-count { font-size: 11px; color: var(--fnos-text-tertiary); }
}
.genre-empty { width: 100%; text-align: center; color: var(--fnos-text-muted); padding: 30px 0; font-size: 13px; }
.load-error { display: flex; align-items: center; gap: 10px; padding: 10px 14px; margin-bottom: 12px; border-radius: 8px; background: var(--fnos-red-soft); color: var(--fnos-red); font-size: 13px; }
.keyword-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 16px; min-height: 80px; }
.pagination-bar { margin-top: 20px; display: flex; justify-content: center; }
.playlist-dialog-song { font-size: 13px; color: var(--fnos-text-secondary); margin-bottom: 12px; }
.playlist-search { margin-bottom: 10px; }
.playlist-count { margin-top: 6px; font-size: 12px; color: var(--fnos-text-tertiary); }
.playlist-list { max-height: 320px; overflow-y: auto; }
.playlist-item { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-radius: 8px; cursor: pointer; transition: background 0.2s;
  &:hover { background: var(--mf-fill-2); }
  &.active { background: var(--fnos-red-soft); }
  .pl-icon { font-size: 18px; color: var(--fnos-text-tertiary); }
  .pl-info { flex: 1; .pl-name { font-size: 14px; font-weight: 500; color: var(--fnos-text-primary); } .pl-meta { font-size: 12px; color: var(--fnos-text-tertiary); } }
}
.create-playlist-row { display: flex; gap: 8px; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--mf-border-2); }
.empty-tip { text-align: center; color: var(--fnos-text-muted); font-size: 13px; padding: 20px 0; }

@media (max-width: 768px) {
  .genres-page { padding: 20px 16px; }
  .page-header { flex-direction: column; align-items: flex-start; }
  .header-actions { width: 100%; }
  .header-actions .el-button { flex: 1; }
  .sub-tabs { gap: 20px; margin-bottom: 16px; }
  .keyword-grid { grid-template-columns: repeat(auto-fill, minmax(130px, 1fr)); gap: 12px; }
}
</style>
