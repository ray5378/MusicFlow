<template>
  <div class="songs-page">
    <!-- ===== 页头 ===== -->
    <div class="page-header">
      <div class="page-title">
        <h2>{{ recentMode ? t("music.recentAdded") : t("music.title") }}</h2>
        <span class="song-count">{{ t("music.trackCount", { count: total }) }}</span>
      </div>
      <div class="header-actions">
        <span class="search-label">{{ t("music.search") }}</span>
        <el-dropdown trigger="click" @command="onSearchSourceCommand">
          <el-button>
            {{ currentSourceLabel }}
            <el-icon class="el-icon--right"><MfIcon name="ChevronDown" /></el-icon>
          </el-button>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item command="aggregate">{{ t("music.aggregate") }}</el-dropdown-item>
              <el-dropdown-item command="local" :divided="true">{{ t("music.local") }}</el-dropdown-item>
              <el-dropdown-item v-for="(p, i) in searchProviders" :key="p.id" :command="p.id">{{ p.name }}</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
        <el-input
          v-model="searchQuery"
          :placeholder="searchPlaceholder"
          prefix-icon="Search"
          clearable
          class="search-input"
          @input="onSearchInput"
          @clear="onSearchClear"
        />
        <el-dropdown trigger="click" @command="onSortCommand">
          <el-button>{{ sortLabel }}<el-icon class="el-icon--right"><MfIcon name="ChevronDown" /></el-icon></el-button>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item command="name">{{ t("music.sort.name") }}</el-dropdown-item>
              <el-dropdown-item command="duration">{{ t("music.sort.duration") }}</el-dropdown-item>
              <el-dropdown-item command="addedAt">{{ t("music.sort.addedAt") }}</el-dropdown-item>
              <el-dropdown-item command="artist">{{ t("music.sort.artist") }}</el-dropdown-item>
              <el-dropdown-item command="album">{{ t("music.sort.album") }}</el-dropdown-item>
              <el-dropdown-item command="playCount">{{ t("music.sort.playCount") }}</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
        <el-button class="sort-order-btn" @click="toggleSortOrder" :disabled="recentMode">
          {{ sortOrder === "desc" ? t("music.desc") + " ↓" : t("music.asc") + " ↑" }}
        </el-button>
        <el-button type="primary" class="play-all-btn" @click="playAll" :disabled="songs.length === 0"><MfIcon name="Play" />
          {{ t("music.playAll") }}
        </el-button>
      </div>
    </div>

    <!-- ===== 彩色磁贴（飞牛首页风格） ===== -->
    <div class="hero-tiles">
      <div class="tile tile-added" @click="goRecent">
        <div class="tile-glow"></div>
        <MfIcon name="Plus" class="tile-icon" :size="34"  />
        <span class="tile-label">{{ t("music.recentAdded") }}</span>
      </div>
      <div class="tile tile-recent" @click="$router.push('/history')">
        <div class="tile-glow"></div>
        <MfIcon name="Clock" class="tile-icon" :size="34"  />
        <span class="tile-label">{{ t("music.recentPlayed") }}</span>
      </div>
      <div class="tile tile-fav" @click="$router.push('/favorites')">
        <div class="tile-glow"></div>
        <MfIcon name="Heart" :filled="true" class="tile-icon" :size="34" />
        <span class="tile-label">{{ t("music.favorites") }}</span>
      </div>
      <div class="tile tile-mix" @click="$router.push('/genres')">
        <div class="tile-glow"></div>
        <MfIcon name="Library" class="tile-icon" :size="34"  />
        <span class="tile-label">{{ t("music.genres") }}</span>
      </div>
    </div>

    <!-- ===== 歌曲列表(本地模式,聚合模式下同样展示) ===== -->
    <SongTable
      v-if="isLocalMode"
      :songs="songs"
      :loading="loading"
      show-source
      :selectable="!isMobile"
      :on-window="onWindow"
      @play="playSong"
      @select="onSelectionChange"
    />
    <!-- ===== 多选批量操作条 ===== -->
    <div class="batch-bar" v-if="!isMobile && selectedSongs.length > 0">
      <span class="batch-count">{{ t("music.selectedCount", { count: selectedSongs.length }) }}</span>
      <el-button size="small" @click="playSelected"><MfIcon name="Play" />{{ t("music.playSelected") }}</el-button>
      <el-button size="small" @click="batchAddToPlaylist"><MfIcon name="Plus" />{{ t("music.addToPlaylist") }}</el-button>
      <el-button size="small" type="danger" plain :disabled="selectedWebSongs.length === 0" @click="batchDelete" :loading="deleting">
        <MfIcon name="Trash2" />{{ t("music.deleteFromLibrary") }}
      </el-button>
    </div>

    <!-- ===== 聚合搜索结果(默认模式):本地在上,全网并用分节标题放在下 ===== -->
    <div v-if="isAggregateMode" class="remote-results agg" v-loading="aggregateSearching">
      <div v-if="aggregateItems.length === 0 && !aggregateSearching" class="remote-empty">
        <MfIcon name="Search" :size="40" />
        <p>{{ searchQuery.trim() ? t("music.noAggregateResult") : t("music.aggregateEmpty") }}</p>
      </div>
      <template v-else>
        <div class="agg-head">
          <span class="agg-title"><MfIcon name="Globe" />{{ t("music.aggregateTitle") }}</span>
          <span class="agg-meta">{{ t("music.aggregateMeta") }}</span>
        </div>
        <SongTable :songs="aggregateSongs" remote :loading="aggregateSearching" :empty-text="t('music.noResult')" @play="playSong">
          <template #row-actions="{ row }">
            <el-button size="small" type="primary" plain :loading="importingId === 'all'" @click.stop="importSongs([row._item], row._item.providerId)">{{ t("music.addToLibrary") }}</el-button>
          </template>
        </SongTable>
      </template>
    </div>

    <!-- ===== 远程搜索结果(插件模式):由启用的 songSearch 插件(如 go-music-dl)提供 =====
         复用 SongTable(本地同款交互:悬浮播放/点击播放/右键菜单),歌曲未入库也能播
         (streamUrl → /rest/stream-remote 代理流),另保留「加入库」能力 -->
    <div v-if="isRemoteMode" class="remote-results">
      <div v-if="remoteItems.length === 0 && !remoteSearching" class="remote-empty">
        <MfIcon name="Search" :size="40" />
        <p>{{ searchQuery.trim() ? t("music.noResult") : t("music.searchProvider", { provider: currentProviderName }) }}</p>
      </div>
      <template v-else>
        <div class="remote-toolbar">
          <el-button size="small" type="primary" :loading="importingId === 'all'" @click="importSongs(remoteItems)">
            <MfIcon name="Download" />{{ t("music.importAll") }}
          </el-button>
        </div>
        <SongTable :songs="remoteSongs" remote :loading="remoteSearching" :empty-text="t('music.noResult')" @play="playSong">
          <template #row-actions="{ row }">
            <el-button size="small" type="primary" plain :loading="importingId === 'all'" @click.stop="importSongs([row._item])">{{ t("music.addToLibrary") }}</el-button>
          </template>
        </SongTable>
      </template>
    </div>

  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onBeforeUnmount } from "vue";
import { useI18n } from "vue-i18n";
import { useRoute, useRouter } from "vue-router";
import { ElMessage, ElMessageBox } from "element-plus";
import { usePlayerStore, Song } from "@/stores/player";
import { useItemActions } from "@/composables/useItemActions";
import { useIsMobile } from "@/composables/useIsMobile";
import { useEntitySearch, remoteItemToSong } from "@/composables/useEntitySearch";
import api from "@/api";
import SongTable from "@/components/SongTable.vue";
import { useInfiniteList } from "@/composables/useInfiniteList";

const { t } = useI18n();
const playerStore = usePlayerStore();
const route = useRoute();
const router = useRouter();
const isMobile = useIsMobile();
const { menuGuard, openAddToPlaylist } = useItemActions();
const searchQuery = ref("");

// 本地歌曲列表:窗口化分块加载(与 HA 卡片同构)。整页展示 + 滚动懒加载:
// 数据按块 fetch,仅视口窗口渲染,越界剪枝,内存不随浏览条目数增长;取代原分页。
const { list: songs, loading, total, reload: loadSongs, onWindow } = useInfiniteList<any>(
  async (offset, size) => {
    const page = Math.floor(offset / size) + 1;
    const res = await api.get(`/rest/api/v1/songs`, {
      params: {
        page,
        pageSize: size,
        query: searchQuery.value,
        // 最近添加模式走后端 sort=recentAdded(入库时间倒序,封顶 500);否则走通用排序
        ...(recentMode.value ? { sort: "recentAdded" } : {}),
        sortField: recentMode.value ? undefined : sortField.value,
        order: recentMode.value ? undefined : sortOrder.value,
      },
    });
    return { items: res.data.items || [], total: res.data.total || 0 };
  },
  // chunk 与后端 /v1/songs 的 pageSize 上限(200)对齐:若 chunk 超过后端上限
  // (如旧值 250),后端只回 200 条,块内剩余 50 个槽位永远 undefined → 滚动后空白。
  // 首屏只需「视口块」+ 一块跑道:keepRows/prefetchBlocks 调小后首屏只拉 page=1..2,
  // 而不是原来的 page=1..4(每页 200 行);260 行 ≈ 10 屏的保留/预取余量,滚动不卡骨架。
  { chunk: 200, keepRows: 60, prefetchBlocks: 1, concurrency: 3 }
);

// 远程搜索共享逻辑(本地/插件搜索来源下拉):插件没声明 songSearch 就不出现在下拉里
const {
  searchMode, searchProviders, remoteItems, remoteSearching, aggregateItems, aggregateSearching,
  importingId, isLocalMode, isRemoteMode, isAggregateMode, currentProviderName, currentSourceLabel,
  loadSearchProviders, onSearchSourceCommand, doRemoteSearch, doAggregateSearch, importSongs,
  setLocalLoader, setAfterRemoteImport,
} = useEntitySearch("song");
const searchPlaceholder = computed(() => {
  if (isAggregateMode.value) return t("music.searchLocalAll");
  return isRemoteMode.value ? t("music.searchProviderAll", { provider: currentProviderName }) : t("music.searchPlaceholder");
});
// 远程搜索结果 → 可播放 Song(带 streamUrl,未入库直接播;原始 item 挂 _item 供加入库)
const remoteSongs = computed(() => remoteItems.value.map((it) => remoteItemToSong(it, searchMode.value)));
// 聚合结果:每条挂自己的 providerId → 各自归位到对应插件(可播/可入库)
const aggregateSongs = computed(() => aggregateItems.value.map((it) => remoteItemToSong(it, it.providerId)));

// 最近添加模式：/songs?recent=1 → 展示最新入库的 500 首（后端 sort=recentAdded）
const recentMode = computed(() => route.query.recent === "1");

// ==================== 排序（名称/时长/入库时间/艺术家/专辑/播放次数）====================
const SORT_LABELS: Record<string, string> = {
  name: "music.sort.name", duration: "music.sort.duration", addedAt: "music.sort.addedAt", artist: "music.sort.artist", album: "music.sort.album", playCount: "music.sort.playCount",
};
const sortField = ref<string>("name");
const sortOrder = ref<"asc" | "desc">("asc");
// 最近添加模式固定「入库时间 降序」,下拉/按钮按此展示
const sortLabel = computed(() => {
  if (recentMode.value) return t("music.sort.addedAt");
  return t(SORT_LABELS[sortField.value] || "music.sort.name");
});
async function applySort() {
  // 最近添加模式:退出后由 route watch 触发重新加载,避免重复请求
  if (recentMode.value) {
    router.replace({ path: "/songs", query: {} });
    return;
  }
  loadSongs();
}
async function onSortCommand(field: string) {
  if (recentMode.value) {
    sortField.value = field;
    sortOrder.value = "asc";
  } else if (sortField.value === field) {
    // 再次点击同维度:升序/降序循环
    sortOrder.value = sortOrder.value === "asc" ? "desc" : "asc";
  } else {
    sortField.value = field;
    sortOrder.value = "asc";
  }
  applySort();
}
async function toggleSortOrder() {
  sortOrder.value = sortOrder.value === "asc" ? "desc" : "asc";
  applySort();
}

// ==================== 多选批量管理（批量播放/添加到歌单/从音乐库删除）====================
const selectedSongs = ref<any[]>([]);
const deleting = ref(false);
function onSelectionChange(rows: any[]) {
  selectedSongs.value = rows;
}
// 「从音乐库删除」仅对 web 歌曲生效(本地歌删除会被媒体源重扫恢复,不参与)
const selectedWebSongs = computed(() => selectedSongs.value.filter((s) => s && s.isWeb));
function playSelected() {
  const list = selectedSongs.value.filter((s) => s && s.isMatched !== false);
  if (list.length > 0) playerStore.playQueue(list);
}
function batchAddToPlaylist() {
  if (selectedSongs.value.length === 0) return;
  openAddToPlaylist(selectedSongs.value);
}
async function batchDelete() {
  const web = selectedWebSongs.value.map((s) => s.id);
  if (web.length === 0) {
    ElMessage.warning(t("music.localOnlyDelete"));
    return;
  }
  const localCount = selectedSongs.value.length - web.length;
  let tip = t("music.deleteConfirm", { count: web.length });
  if (localCount > 0) tip += t("music.deleteLocalNote", { count: localCount });
  try {
    await ElMessageBox.confirm(tip, t("music.deleteFromLibrary"), {
      type: "warning", confirmButtonText: t("music.delete"), cancelButtonText: t("common.cancel"), confirmButtonClass: "el-button--danger",
    });
  } catch { return; }
  deleting.value = true;
  try {
    await api.post("/rest/api/v1/songs/delete", { ids: web });
    ElMessage.success(t("music.deleted", { count: web.length }));
    window.dispatchEvent(new CustomEvent("mf:song-deleted"));
    loadSongs();
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.error || t("music.deleteFailed"));
  } finally {
    deleting.value = false;
  }
}

let searchTimer: ReturnType<typeof setTimeout> | null = null;

function goRecent() {
  if (recentMode.value) return;
  searchQuery.value = "";
  router.push({ path: "/songs", query: { recent: "1" } });
}

// recent 模式切换（进入/退出）时重置并重新加载
watch(() => route.query.recent, () => {
  searchQuery.value = "";
  loadSongs();
});

function onSearchInput() {
  // 聚合(默认)模式:同时刷新本地 + 聚合全网
  if (isAggregateMode.value) {
    if (recentMode.value) router.replace({ path: "/songs", query: {} });
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      loadSongs();
      doAggregateSearch(searchQuery.value);
    }, 300);
    return;
  }
  // 远程(插件)模式:直接搜插件
  if (isRemoteMode.value) {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { doRemoteSearch(searchQuery.value); }, 300);
    return;
  }
  // 本地模式:搜索时退出最近添加模式，回到全部音乐
  if (recentMode.value) { router.replace({ path: "/songs", query: {} }); return; }
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { loadSongs(); }, 300);
}

function onSearchClear() {
  if (isAggregateMode.value) { loadSongs(); doAggregateSearch(searchQuery.value); return; }
  if (isRemoteMode.value) { doRemoteSearch(searchQuery.value); return; }
  loadSongs();
}

function playSong(song: Song) {
  if (menuGuard()) return;
  playerStore.playSong(song);
}
function playAll() { const all = songs.value.filter(Boolean); if (all.length > 0) playerStore.playQueue(all); }

// 切换搜索来源:插件模式立即搜插件;聚合模式刷新本地+聚合全网;切回本地由 composable 触发 localLoader
watch(() => searchMode.value, () => {
  if (!searchQuery.value.trim()) return;
  if (isRemoteMode.value) doRemoteSearch(searchQuery.value);
  else if (isAggregateMode.value) { loadSongs(); doAggregateSearch(searchQuery.value); }
});

onMounted(() => {
  setLocalLoader(loadSongs);          // 切回「本地」/本地搜索时刷新
  setAfterRemoteImport(loadSongs);    // 「加入库」成功后刷新本地列表
  loadSearchProviders();
  loadSongs();
  window.addEventListener("mf:song-deleted", onSongDeleted);
});
// 右键「从音乐库删除」成功后刷新本地列表(删除的 web 歌曲级联清收藏/历史/歌单条目)
function onSongDeleted() { loadSongs(); }
onBeforeUnmount(() => window.removeEventListener("mf:song-deleted", onSongDeleted));
</script>

<style lang="scss" scoped>
.songs-page {
  padding: 32px 36px 130px;   /* 底部 130px 为悬浮播放条让位，避免分页被遮挡 */
  max-width: 1400px;
  margin: 0 auto;
}

/* ===== Hero tiles (FnOS home dashboard) ===== */
.hero-tiles {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 16px;
  margin-bottom: 36px;
}
/* theme-exempt-start: 首页功能磁贴为品牌彩色插画，四主题保持同一配色 */
.tile {
  position: relative;
  height: 160px;
  border-radius: 16px;
  overflow: hidden;
  cursor: pointer;
  display: flex; flex-direction: column; justify-content: space-between;
  padding: 18px;
  color: #fff;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35), inset 0 1px 0 var(--mf-fill-4);
  transition: transform 0.25s ease, box-shadow 0.25s ease;
  isolation: isolate;
}
.tile:hover {
  transform: translateY(-4px);
  box-shadow: 0 16px 36px rgba(0, 0, 0, 0.45), inset 0 1px 0 var(--mf-fill-5);
}
.tile:active { transform: translateY(-1px) scale(0.98); }
.tile .tile-glow {
  position: absolute;
  inset: -40%;
  pointer-events: none;
  /* 去掉 filter:blur(40px) 与 transform 无限动画 —— 两者都会把元素永久提升为
     合成层；华为等旧 Chromium 浏览器对嵌套 stacking context 的合成顺序有 bug，
     会把这些合成层提升到 fixed 弹窗(z=3000)之上，造成卡片穿透弹窗的"闪烁"。
     柔光效果用大半径 radial-gradient 的透明过渡近似，视觉几乎无差。 */
  opacity: 0.55;
  z-index: -1;
}
.tile .tile-icon {
  align-self: flex-start;
  color: rgba(255, 255, 255, 0.92);
  /* backdrop-filter 同样提升合成层，改略不透明的纯色圆底即可（视觉几乎无差） */
  background: var(--mf-fill-5);
  border-radius: 50%;
  padding: 8px;
  width: 50px; height: 50px;
  display: inline-flex; align-items: center; justify-content: center;
}
.tile .tile-label {
  font-size: 16px;
  font-weight: 600;
  letter-spacing: 0.5px;
  text-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
}
/* 混音：紫橙渐变 + 黑胶质感 */
.tile-mix {
  background:
    radial-gradient(ellipse at 70% 50%, #1a1a1a 0%, #0a0a0a 40%, transparent 70%),
    linear-gradient(135deg, #ff7a3d 0%, #c934e1 60%, #5b2bbf 100%);
}
.tile-mix .tile-glow {
  background: radial-gradient(circle, rgba(255, 122, 61, 0.6), transparent 60%);
}
/* 收藏：橙红 + 心形 */
.tile-fav {
  background: linear-gradient(135deg, #ffb347 0%, #ff6b3d 35%, #f62c55 75%, #d11d4a 100%);
}
.tile-fav .tile-glow {
  background: radial-gradient(circle, rgba(255, 107, 61, 0.7), transparent 60%);
}
/* 最近播放：绿 */
.tile-recent {
  background: linear-gradient(135deg, #6bab45 0%, #16a34a 45%, #0d8a6e 100%);
}
.tile-recent .tile-glow {
  background: radial-gradient(circle, rgba(107, 171, 69, 0.7), transparent 60%);
}
/* 最近添加：白灰 */
.tile-added {
  background: linear-gradient(135deg, #f5f5f5 0%, #d8d8d8 45%, #a8a8a8 100%);
  color: #2a2a2a;
}
.tile-added .tile-icon { color: #2a2a2a; background: rgba(0, 0, 0, 0.08); }
.tile-added .tile-label { color: #2a2a2a; text-shadow: none; }
.tile-added .tile-glow {
  background: radial-gradient(circle, var(--mf-fill-6), transparent 60%);
}
/* theme-exempt-end */

@media (max-width: 1100px) {
  .hero-tiles { grid-template-columns: repeat(2, 1fr); }
  .tile { height: 140px; }
}
@media (max-width: 768px) {
  .hero-tiles { grid-template-columns: repeat(2, 1fr); gap: 12px; }
  .tile { height: 120px; padding: 14px; }
  .tile .tile-icon { width: 42px; height: 42px; padding: 6px; }
  .tile .tile-label { font-size: 14px; }
}

/* ===== Page header ===== */
.page-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-end;
  margin-bottom: 28px;
  gap: 16px;
  flex-wrap: wrap;
  .page-title {
    display: flex;
    align-items: baseline;
    gap: 14px;
    h2 {
      font-size: 32px;
      font-weight: 700;
      margin: 0;
      letter-spacing: -0.4px;
      color: var(--fnos-text-primary);
    }
    .song-count {
      font-size: 14px;
      color: var(--fnos-text-tertiary);
      font-weight: 500;
    }
  }
  .header-actions {
    display: flex;
    gap: 12px;
    align-items: center;
    .search-input {
      width: 320px;
    }
    .play-all-btn {
      padding: 0 20px;
      height: 38px;
      font-weight: 600;
      letter-spacing: 0.3px;
    }
  }
}

/* ===== Song list (SongTable component) ===== */

/* ===== 远程搜索结果(插件模式) ===== */
.search-label { font-size: 14px; color: var(--fnos-text-secondary); margin-right: 2px; white-space: nowrap; }
.remote-results {
  .remote-empty { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 60px 0; color: var(--fnos-text-tertiary); font-size: 13px; }
  .remote-toolbar { display: flex; justify-content: flex-end; margin-bottom: 12px; }
}
/* 聚合模式分节标题栏(与本页「全网结果」分节共用) */
.remote-results.agg {
  margin-top: 24px; padding-top: 20px;
  border-top: 1px solid var(--mf-border-2);
  .agg-head { display: flex; align-items: baseline; gap: 10px; margin-bottom: 14px;
    .agg-title { font-size: 15px; font-weight: 700; display: inline-flex; align-items: center; gap: 6px; color: var(--fnos-text-primary); }
    .agg-meta { font-size: 12px; color: var(--fnos-text-tertiary); }
  }
}

.pagination-bar {
  margin-top: 24px;
  display: flex;
  justify-content: center;
}

/* ===== 排序按钮 ===== */
.sort-order-btn { display: inline-flex; align-items: center; gap: 4px; }

/* ===== 多选批量操作条 ===== */
.batch-bar {
  position: sticky;
  bottom: 120px;               /* 悬浮播放条之上 */
  z-index: 20;
  display: flex;
  align-items: center;
  gap: 12px;
  width: fit-content;
  margin: 16px auto 0;
  padding: 10px 16px;
  border-radius: 12px;
  background: var(--mf-popover-bg);
  backdrop-filter: blur(10px);
  border: 1px solid var(--mf-border-2);
  box-shadow: var(--mf-shadow-float);
  .batch-count { font-size: 13px; color: var(--fnos-text-secondary); white-space: nowrap; }
}

@media (max-width: 768px) {
  .songs-page { padding: 20px 16px; }
  .page-header {
    flex-direction: column; align-items: flex-start; gap: 12px;
    .page-title h2 { font-size: 24px; }
    /* 手机端:搜索「来源 + 输入框」独占一行,「播放全部」换行到下一整行。
       否则来源下拉 + 输入框 + 按钮挤在同一行,输入框被压缩到几乎看不清文字。 */
    .header-actions { width: 100%; flex-wrap: wrap; gap: 10px 12px; }
    .header-actions .search-input { flex: 1 1 auto; width: auto; min-width: 0; }
    .header-actions .play-all-btn { flex-basis: 100%; flex-grow: 1; flex-shrink: 0; }
  }
}
</style>