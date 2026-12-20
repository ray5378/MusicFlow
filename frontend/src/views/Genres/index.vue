<template>
  <div class="genres-page">
    <div class="page-header">
      <h2>{{ t('genres.title') }}</h2>
      <div class="header-actions" v-if="currentGenre">
        <el-button type="primary" @click="playAll" :disabled="songs.length === 0"><MfIcon name="Play" />{{ t('genres.playAll') }}</el-button>
        <el-button :disabled="selectedSongs.length === 0" @click="openAddToPlaylistDialog"><MfIcon name="Plus" />{{ t('genres.addToPlaylist', { count: selectedSongs.length }) }}</el-button>
        <el-button @click="clearGenre"><MfIcon name="X" />{{ t('genres.back') }}</el-button>
      </div>
      <div class="header-actions" v-else-if="currentKeyword">
        <el-button type="primary" :loading="roaming" @click="playKeywordRoam">
          <MfIcon name="Shuffle" />{{ t('genres.randomRoam') }}
        </el-button>
        <el-button @click="clearKeyword"><MfIcon name="X" />{{ t('genres.back') }}</el-button>
      </div>
    </div>

    <!-- 类合歌单 chips 放在流派标签之上(同一页面,插件停用/为空时整块隐藏) -->
    <div v-if="keywords.length > 0" class="keyword-section">
      <div class="section-label">{{ t('genres.keywordsTitle') }}</div>
      <div class="genre-list keyword-list" v-loading="keywordsLoading">
        <div
          class="genre-chip"
          :class="{ active: currentKeyword && currentKeyword.id === k.id }"
          v-for="k in keywords"
          :key="k.id"
          @click="selectKeyword(k)"
        >
          <span class="genre-name">{{ k.name }}</span>
          <span class="genre-count">{{ t('genres.playlistsCount', { count: k.playlistCount }) }}</span>
        </div>
      </div>
    </div>

    <!-- Genre filter chips -->
    <div class="section-label">{{ t('genres.genresTitle') }}</div>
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
      <div v-if="genres.length === 0 && !genresLoading" class="genre-empty">{{ t('genres.empty') }}</div>
    </div>

    <!-- Songs of selected genre -->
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

    <!-- Playlists of selected keyword (only playlists, no songs; cards open playlist detail) -->
    <template v-if="currentKeyword">
      <div class="keyword-header">
        <h3>{{ currentKeyword.name }}</h3>
        <span class="keyword-meta">{{ t('genres.playlistsCount', { count: currentKeyword.playlistCount }) }}</span>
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
        <div v-if="!keywordLoading && keywordPlaylists.length === 0" class="genre-empty">{{ t('genres.keywordEmpty') }}</div>
      </div>
      <div class="pagination-bar" v-if="keywordTotal > 0">
        <PagePagination
          :total="keywordTotal"
          :page="keywordPage"
          :page-size="keywordPageSize"
          storage-key="genresKeywordPageSize"
          @change="onKeywordPageChange"
        />
      </div>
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

// Keywords (keyword-roam plugin): chips + playlist-only detail view
const keywords = ref<any[]>([]);
const keywordsLoading = ref(false);
const currentKeyword = ref<any>(null);
const keywordPlaylists = ref<any[]>([]);
const keywordLoading = ref(false);
const keywordPage = ref(1);
const keywordTotal = ref(0);
const keywordPageSize = ref(parseInt(localStorage.getItem("genresKeywordPageSize") || "25"));
if (![15, 25, 50, 100].includes(keywordPageSize.value)) keywordPageSize.value = 25;
const roaming = ref(false);

function cover(id: string) {
  return coverUrl(id, 300);
}
function go(path: string) {
  router.push(path);
}

// Batch add to playlist
const showPlaylistDialog = ref(false);
const selectedSongs = ref<Song[]>([]);
// Playlist picker pagination + name search.
const plPicker = usePagedPlaylists();
const addingPlaylistId = ref("");
const newPlaylistName = ref("");

function playSong(song: Song) { playerStore.playSong(song); }
function playAll() { if (songs.value.length > 0) playerStore.playQueue(songs.value); }
function onSelectionChange(rows: Song[]) { selectedSongs.value = rows; }

async function loadGenres() {
  genresLoading.value = true;
  try {
    const res = await api.get("/rest/api/v1/genres");
    genres.value = res.data.items || [];
  } catch { genres.value = []; }
  finally { genresLoading.value = false; }
}

async function loadKeywords() {
  keywordsLoading.value = true;
  try {
    const res = await api.get("/rest/api/v1/keywords");
    keywords.value = res.data.disabled ? [] : (res.data.items || []);
  } catch { keywords.value = []; }
  finally { keywordsLoading.value = false; }
  // Home keyword card click: /genres?keyword=<keywordId|roamPlaylistId>
  const q = typeof route.query.keyword === "string" ? route.query.keyword : "";
  if (q) {
    const hit = keywords.value.find((k: any) => k.id === q || k.roamPlaylistId === q);
    if (hit) selectKeyword(hit);
  }
}

function selectGenre(g: any) {
  currentKeyword.value = null;
  keywordPlaylists.value = [];
  keywordTotal.value = 0;
  currentGenre.value = g.name;
  currentPage.value = 1;
  loadSongs();
}

function clearGenre() {
  currentGenre.value = "";
  songs.value = [];
  total.value = 0;
}

function selectKeyword(k: any) {
  currentGenre.value = "";
  songs.value = [];
  total.value = 0;
  currentKeyword.value = k;
  keywordPage.value = 1;
  loadKeywordPlaylists();
}

function clearKeyword() {
  currentKeyword.value = null;
  keywordPlaylists.value = [];
  keywordTotal.value = 0;
}

async function loadKeywordPlaylists() {
  const kw = currentKeyword.value;
  if (!kw) return;
  keywordLoading.value = true;
  try {
    const res = await api.get(`/rest/api/v1/keywords/${kw.id}/playlists`, {
      params: { page: keywordPage.value, pageSize: keywordPageSize.value },
    });
    keywordPlaylists.value = res.data.items || [];
    keywordTotal.value = res.data.total || 0;
    if (res.data.keyword) currentKeyword.value = res.data.keyword;
  } catch {
    keywordPlaylists.value = [];
    keywordTotal.value = 0;
  } finally { keywordLoading.value = false; }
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

async function playKeywordRoam() {
  const kw = currentKeyword.value;
  if (!kw || roaming.value) return;
  roaming.value = true;
  try {
    const n = await play.playShuffledPlaylist(kw.roamPlaylistId);
    if (n) ElMessage.success(t("genres.roaming", { name: kw.name }));
    else ElMessage.warning(t("genres.roamEmpty"));
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.error || t("genres.createFailed"));
  } finally { roaming.value = false; }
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
  loadGenres();
  loadKeywords();
});
</script>

<style lang="scss" scoped>
.genres-page { padding: 24px 32px 130px; max-width: 1400px; margin: 0 auto; }
.page-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px; flex-wrap: wrap; gap: 12px; h2 { font-size: 28px; font-weight: 700; } .header-actions { display: flex; gap: 8px; flex-wrap: wrap; } }
.genre-list { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 24px; min-height: 40px; }
.keyword-section { margin-bottom: 8px; }
.section-label { font-size: 13px; font-weight: 600; color: var(--fnos-text-secondary); margin-bottom: 10px; }
.keyword-list { margin-bottom: 20px; }
.genre-chip { display: flex; align-items: center; gap: 8px; padding: 8px 14px; border-radius: 20px; background: var(--mf-fill-2); border: 1px solid var(--mf-border-2); cursor: pointer; transition: all 0.2s;
  &:hover { background: var(--mf-fill-3); border-color: var(--mf-border-3); }
  &:active { transform: scale(0.96); }
  &.active { background: var(--fnos-red); border-color: var(--fnos-red); color: #fff; box-shadow: 0 4px 14px rgba(246,44,85,0.35);
    .genre-count { color: rgba(255,255,255,0.8); }
  }
  .genre-name { font-size: 13px; font-weight: 500; color: var(--fnos-text-primary); }
  .genre-count { font-size: 11px; color: var(--fnos-text-tertiary); }
}
.genre-empty { width: 100%; text-align: center; color: var(--fnos-text-muted); padding: 30px 0; font-size: 13px; }
.keyword-header { display: flex; align-items: baseline; gap: 10px; margin: 4px 0 16px; h3 { font-size: 20px; font-weight: 600; color: var(--fnos-text-primary); } .keyword-meta { font-size: 12px; color: var(--fnos-text-tertiary); } }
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
  .keyword-grid { grid-template-columns: repeat(auto-fill, minmax(130px, 1fr)); gap: 12px; }
}
</style>
