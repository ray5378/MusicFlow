<template>
  <div class="albums-page">
    <div class="page-header">
      <h2>{{ t('albums.title') }}<span class="song-count">{{ t('albums.count', { count: total }) }}</span></h2>
      <div class="header-actions">
        <span class="search-label">{{ t('albums.search') }}</span>
        <el-dropdown trigger="click" @command="onSearchSourceCommand">
          <el-button>
            {{ currentSourceLabel }}
            <el-icon class="el-icon--right"><MfIcon name="ChevronDown" /></el-icon>
          </el-button>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item command="aggregate">{{ t('albums.aggregate') }}</el-dropdown-item>
              <el-dropdown-item command="local" :divided="true">{{ t('albums.local') }}</el-dropdown-item>
              <el-dropdown-item v-for="(p, i) in searchProviders" :key="p.id" :command="p.id">{{ p.name }}</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
        <el-input v-model="searchQuery" :placeholder="searchPlaceholder" prefix-icon="Search" clearable style="width: 300px" @input="onSearchInput" @clear="onSearchClear" />
      </div>
    </div>
    <div class="album-grid virt-grid" v-if="isLocalMode" ref="gridEl" v-loading="loading" :style="{ height: frameHeight }">
      <template v-for="g in gridViews" :key="g.item ? g.item.id : 'ph-' + g.idx">
      <PlaylistCard
        v-if="g.item"
        class="album-card"
        :style="cardStyle(g.idx)"
        :cover-src="g.item.coverArt ? coverUrl(g.item.coverArt) : ''"
        :title="g.item.name"
        :subtitle="albumMeta(g.item)"
        ph-icon="Disc3"
        lazy-cover
        :play-action="() => playAl(g.item)"
        :play-label="t('albums.play', { name: g.item.name })"
        @open="open(g.item)"
        @contextmenu="openContextMenu($event, albumActions(g.item), g.item.name, albumMeta(g.item))"
        v-longpress="() => openActionSheet(albumActions(g.item), g.item.name, albumMeta(g.item))"
      >
        <template #cover-overlay>
          <button
            class="card-fav-btn"
            :class="{ active: fav.isAlbumFavorite(g.item.id) }"
            :title="fav.isAlbumFavorite(g.item.id) ? t('albums.unfavorite') : t('albums.favorite')"
            @click.stop="toggleAlbumFav(g.item)"
          >
            <MfIcon name="Heart" :filled="fav.isAlbumFavorite(g.item.id)" :size="16" />
          </button>
        </template>
      </PlaylistCard>
      <PlaylistCard v-else class="album-card" placeholder ph-icon="Disc3" :style="cardStyle(g.idx)" />
      </template>
    </div>

    <!-- ===== 聚合搜索结果(默认模式):本地在上,全网并用分节标题放在下 ===== -->
    <div v-if="isAggregateMode" class="remote-results agg" v-loading="aggregateSearching">
      <div v-if="aggregateItems.length === 0 && !aggregateSearching" class="remote-empty">
        <MfIcon name="Disc3" :size="40" />
        <p>{{ searchQuery.trim() ? t('albums.aggNoResult') : t('albums.aggHint') }}</p>
      </div>
      <template v-else>
        <div class="agg-head">
          <span class="agg-title"><MfIcon name="Globe" />{{ t('albums.webResult') }}</span>
          <span class="agg-meta">{{ t('albums.aggMeta') }}</span>
        </div>
        <div class="album-grid" v-loading="aggregateSearching">
          <PlaylistCard
            v-for="(item, i) in aggregateItems"
            :key="item.providerId + ':' + item.source + ':' + item.id"
            class="album-card"
            :cover-src="item.cover || ''"
            :title="item.name"
            :subtitle="remoteAlbumMeta(item)"
            ph-icon="Disc3"
            :play-action="() => playRemoteAl(item)"
            :play-label="t('albums.play', { name: item.name })"
            @open="openRemote(item)"
          >
            <template #cover-start>
              <span class="remote-source-tag">{{ item.providerName ? item.providerName + "·" : "" }}{{ item.platformLabel }}</span>
            </template>
            <template #corner>
              <el-button
                class="remote-import-btn"
                size="small"
                type="primary"
                :loading="importingId === item.source + ':' + item.id"
                :disabled="item._imported"
                @click.stop="importAlbum(item, item.providerId)"
              >{{ item._imported ? t('albums.inLibrary') : t('albums.addLibrary') }}</el-button>
            </template>
          </PlaylistCard>
        </div>
      </template>

      <!-- 聚合远程专辑详情:点击卡片 → 预览该专辑歌曲(未入库也可播放/加入库) -->
      <RemoteDetailDialog
        v-model="remoteDetailVisible"
        kind="album"
        :provider-id="remoteDetailProviderId"
        :item="remoteDetailItem"
        @imported="loadAlbums"
      />
    </div>

    <!-- 远程搜索结果(插件模式):由启用的 albumSearch 插件(如 go-music-dl)提供,可「加入库」为专辑歌单 -->
    <div v-if="isRemoteMode" class="remote-results" v-loading="remoteSearching">
      <div v-if="remoteItems.length === 0 && !remoteSearching" class="remote-empty">
        <MfIcon name="Disc3" :size="40" />
        <p>{{ searchQuery.trim() ? t('albums.noResult') : t('albums.remoteHint', { provider: currentProviderName }) }}</p>
      </div>
      <div v-else class="album-grid">
        <PlaylistCard
          v-for="(item, i) in remoteItems"
          :key="i"
          class="album-card"
          :cover-src="item.cover || ''"
          :title="item.name"
          :subtitle="remoteAlbumMeta(item)"
          ph-icon="Disc3"
          :play-action="() => playRemoteAl(item)"
          :play-label="t('albums.play', { name: item.name })"
          @open="openRemote(item)"
        >
          <template #cover-start>
            <span class="remote-source-tag">{{ item.platformLabel }}</span>
          </template>
          <template #corner>
            <el-button
              class="remote-import-btn"
              size="small"
              type="primary"
              :loading="importingId === item.source + ':' + item.id"
              :disabled="item._imported"
              @click.stop="importAlbum(item)"
            >{{ item._imported ? t('albums.inLibrary') : t('albums.addLibrary') }}</el-button>
          </template>
        </PlaylistCard>
      </div>

      <!-- 远程专辑详情:点击卡片 → 预览专辑歌曲(未入库也可播放/加入库) -->
      <RemoteDetailDialog
        v-model="remoteDetailVisible"
        kind="album"
        :provider-id="remoteDetailProviderId"
        :item="remoteDetailItem"
        @imported="loadAlbums"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted } from "vue";
import { useRouter } from "vue-router";
import { useI18n } from "vue-i18n";
import { ElMessage } from "element-plus";
import PlaylistCard from "@/components/PlaylistCard.vue";
import RemoteDetailDialog from "@/components/RemoteDetailDialog.vue";
import { useItemActions } from "@/composables/useItemActions";
import { usePlayContent } from "@/composables/usePlayContent";
import { useEntitySearch, playRemoteCollection } from "@/composables/useEntitySearch";
import { useCardGrid } from "@/composables/useCardGrid";
import { useFavoritesStore } from "@/stores/favorites";
import api from "@/api";
import { coverUrl } from "@/utils/cover";

const router = useRouter();
const { t } = useI18n();
const { openContextMenu, openActionSheet, menuGuard, albumActions } = useItemActions();
const play = usePlayContent();
const fav = useFavoritesStore();

// 远程搜索共享逻辑(本地/插件搜索来源下拉):插件没声明 albumSearch 就不出现在下拉里
const {
  searchMode, searchProviders, remoteItems, remoteSearching, aggregateItems, aggregateSearching,
  importingId, isLocalMode, isRemoteMode, isAggregateMode, currentProviderName, currentSourceLabel,
  loadSearchProviders, onSearchSourceCommand, doRemoteSearch, doAggregateSearch, importAlbum,
  setLocalLoader, setAfterRemoteImport,
} = useEntitySearch("album");
const searchPlaceholder = computed(() => {
  if (isAggregateMode.value) return t('albums.searchAggAll');
  return isRemoteMode.value ? t('albums.searchRemote', { provider: currentProviderName }) : t('albums.searchPlaceholder');
});

function open(album: any) {
  if (menuGuard()) return;
  router.push(`/albums/${album.id}`);
}
function albumMeta(album: any) {
  return [album.artist, album.year, album.songCount ? t('albums.songCount', { count: album.songCount }) : ""]
    .filter(Boolean)
    .join(" · ");
}
function remoteAlbumMeta(item: any) {
  return [item.artist, item.year, item.trackCount ? t('albums.songCount', { count: item.trackCount }) : ""]
    .filter(Boolean)
    .join(" · ");
}
async function playAl(album: any) {
  if (menuGuard()) return;
  const n = await play.playAlbum(album.id);
  if (n) ElMessage.success(t('albums.playing', { name: album.name }));
  else ElMessage.warning(t('albums.noPlayable'));
}
async function toggleAlbumFav(album: any) {
  if (menuGuard()) return;
  try {
    const on = await fav.toggleAlbumFavorite(album.id);
    ElMessage.success(on ? t('albums.favorited') : t('albums.unfavorited'));
  } catch {
    ElMessage.error(t('common.operationFailed'));
  }
}

// ===== 远程专辑:悬浮播放(未入库直接播) + 点击卡片看详情 =====
// 聚合结果每条挂自己的 providerId → 详情/播放/入库归位到对应插件(单插件结果无 providerId,回退当前来源)
const remoteDetailVisible = ref(false);
const remoteDetailItem = ref<any>(null);
const remoteDetailProviderId = ref("");
function openRemote(item: any) {
  if (menuGuard()) return;
  remoteDetailItem.value = item;
  remoteDetailProviderId.value = item.providerId || searchMode.value;
  remoteDetailVisible.value = true;
}
async function playRemoteAl(item: any) {
  if (menuGuard()) return;
  const n = await playRemoteCollection("album", item.providerId || searchMode.value, item);
  if (n) ElMessage.success(t('albums.playing', { name: item.name }));
  else ElMessage.warning(t('albums.noPlayable'));
}
// 本地专辑网格:窗口化分块加载(与 HA 卡片同构),整页展示 + 滚动懒加载 + 越界剪枝。
const cardGrid = useCardGrid<any>(
  async (offset, size) => {
    const page = Math.floor(offset / size) + 1;
    const res = await api.get("/rest/api/v1/albums", {
      params: { page, pageSize: size, query: searchQuery.value },
    });
    return { items: res.data.items || [], total: res.data.total || 0 };
  },
  { chunk: 60, keepRows: 120, prefetchBlocks: 2, concurrency: 3, minTileWidth: 180, gap: 20, coverRatio: 1, rowFooter: 80 }
);
const gridEl = cardGrid.gridEl;
const loading = cardGrid.loading;
const total = cardGrid.total;
const frameHeight = cardGrid.frameHeight;
const cardStyle = cardGrid.cardStyle;
const gridViews = computed(() => {
  const start = cardGrid.startIndex.value;
  const end = cardGrid.endIndex.value;
  const arr: { idx: number; item: any }[] = [];
  for (let i = Math.max(0, start); i < end; i++) arr.push({ idx: i, item: cardGrid.list.value[i] });
  return arr;
});
const searchQuery = ref("");
let searchTimer: ReturnType<typeof setTimeout> | null = null;

// 重新拉取本地专辑(窗口化)。
async function loadAlbums() { cardGrid.reload(); }

function onSearchInput() {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    if (isAggregateMode.value) { loadAlbums(); doAggregateSearch(searchQuery.value); return; }
    if (isRemoteMode.value) doRemoteSearch(searchQuery.value);
    else loadAlbums();
  }, 300);
}

function onSearchClear() {
  if (isAggregateMode.value) { loadAlbums(); doAggregateSearch(searchQuery.value); return; }
  if (isRemoteMode.value) { doRemoteSearch(searchQuery.value); return; }
  loadAlbums();
}

// 切换搜索来源:聚合刷新本地+聚合全网;插件立即搜;切回本地由 composable 触发 localLoader
watch(() => searchMode.value, () => {
  if (!searchQuery.value.trim()) return;
  if (isAggregateMode.value) { loadAlbums(); doAggregateSearch(searchQuery.value); }
  else if (isRemoteMode.value) doRemoteSearch(searchQuery.value);
});

onMounted(() => {
  setLocalLoader(loadAlbums);
  setAfterRemoteImport(loadAlbums); // 「加入库」成功后刷新本地列表
  loadSearchProviders();
  loadAlbums();
  nextTick(() => cardGrid.bindGrid());
});

// 首块拉到总数后重算一次可见窗口;之后由滚动驱动。
watch(cardGrid.total, (t) => { if (t > 0) cardGrid.recomputeGrid(); });
</script>

<style lang="scss" scoped>
.albums-page { padding: 24px 32px 130px; max-width: 1400px; margin: 0 auto; }
.page-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 24px; flex-wrap: wrap; gap: 12px; h2 { font-size: 28px; font-weight: 700; margin: 0; display: flex; align-items: baseline; gap: 14px; .song-count { font-size: 14px; color: var(--fnos-text-tertiary); font-weight: 500; } } .header-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; } }
.search-label { font-size: 14px; color: var(--fnos-text-secondary); margin-right: 2px; white-space: nowrap; }
.remote-results {
  .remote-empty { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 60px 0; color: var(--fnos-text-tertiary); font-size: 13px; }
  .remote-source-tag {
    position: absolute; top: 8px; left: 8px; z-index: 2;
    padding: 2px 8px; border-radius: 6px; font-size: 11px;
    background: var(--mf-scrim); color: var(--mf-on-media); backdrop-filter: blur(4px);
  }
  .remote-import-btn { position: absolute; right: 8px; bottom: 8px; z-index: 2; }
}
/* 聚合模式分节标题栏 */
.remote-results.agg {
  margin-top: 24px; padding-top: 20px;
  border-top: 1px solid var(--mf-border-2);
  .agg-head { display: flex; align-items: baseline; gap: 10px; margin-bottom: 14px;
    .agg-title { font-size: 15px; font-weight: 700; display: inline-flex; align-items: center; gap: 6px; color: var(--fnos-text-primary); }
    .agg-meta { font-size: 12px; color: var(--fnos-text-tertiary); }
  }
}
.album-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 20px; }
// 本地网格窗口化:固定高度 spacer + 绝对定位虚拟卡片;`.album-grid`(远程结果)仍走自动 grid。
.album-grid.virt-grid { display: block; position: relative; width: 100%; }
.album-grid.virt-grid .album-card { box-sizing: border-box; }

@media (max-width: 768px) {
  .albums-page { padding: 20px 16px; }
  .page-header { flex-direction: column; align-items: flex-start; }
  .page-header .el-input { width: 100% !important; flex: 1; }
  .album-grid { grid-template-columns: repeat(2, 1fr); gap: 14px; }
}
</style>