<template>
  <div class="playlist-detail" v-loading="loading">
    <div class="playlist-header" v-if="playlist">
      <div class="playlist-cover">
        <img v-if="playlist.coverArt" :src="coverUrl(playlist.coverArt, 300)" loading="lazy" decoding="async" fetchpriority="low" />
        <div v-else class="cover-placeholder"><MfIcon name="List" :size="64"  /></div>
      </div>
      <div class="playlist-meta">
        <div class="label">{{ t('playlists.label') }}<el-tag v-if="playlist.sourcePlatform" size="small" style="margin-left: 8px">{{ platformLabel(playlist.sourcePlatform) }}</el-tag><el-tag v-if="playlist.isImported" size="small" type="warning" style="margin-left: 4px">{{ t('playlists.badgeImported') }}</el-tag><el-tag v-else-if="playlist.pluginSynced" size="small" type="info" style="margin-left: 4px">{{ t('playlists.badgePluginSynced') }}</el-tag></div>
        <h1>{{ playlist.name }}</h1>
        <div class="info">{{ t('playlists.songsCount', { count: playlist.songCount }) }} · {{ formatTotalDuration(playlist.duration) }}</div>
        <div class="info" v-if="playlist.isImported && playlist.matched !== undefined">
          <span class="matched-count">{{ t('playlists.matchedCount', { matched: playlist.matched, total: playlist.songCount }) }}</span>
        </div>
        <div class="info" v-if="playlist.isImported && playlist.created">{{ t('playlists.importedAt', { date: formatCreated(playlist.created) }) }}</div>
        <div class="actions">
          <el-button type="primary" @click="playAll">{{ t('playlists.playAll') }}</el-button>
          <el-button v-if="hasOnlineSource" :loading="matchingAll" @click="matchAllPlaylist"><MfIcon name="Search" />{{ t('playlists.matchUnmatchedBtn') }}</el-button>
          <el-button @click="exportPlaylist"><MfIcon name="Download" />{{ t('playlists.export') }}</el-button>
          <el-button @click="showRenameDialog = true"><MfIcon name="Pencil" />{{ t('playlists.rename') }}</el-button>
          <el-button v-if="playlist.isImported" :loading="syncing" @click="syncPlaylist"><MfIcon name="RefreshCw" />{{ t('playlists.sync') }}</el-button>
          <el-button v-else-if="playlist.pluginSynced" :loading="gmdlRefreshing" @click="refreshGmdlPlugin"><MfIcon name="RefreshCw" />{{ t('playlists.refresh') }}</el-button>
          <el-button v-if="playlist.isDaily" @click="convertToLocal"><MfIcon name="Pin" />{{ t('playlists.convertLocal') }}</el-button>
          <el-button v-if="isPluginCopy" :loading="savingAs" @click="saveAsCopy"><MfIcon name="Copy" />{{ t('playlists.saveAsMine') }}</el-button>
          <el-button @click="togglePool"><MfIcon name="Wand2" />{{ inPool ? t('playlists.removeFromPool') : t('playlists.addToPool') }}</el-button>
          <el-button type="danger" plain @click="deletePlaylist"><MfIcon name="Trash2" />{{ t('playlists.deletePlaylist') }}</el-button>
        </div>
        <div class="settings" v-if="playlist.isImported">
          <el-switch v-model="playlist.syncEnabled" @change="toggleSyncEnabled" />
          <span class="setting-label">{{ t('playlists.autoSyncLabel') }}</span>
          <el-switch v-model="playlist.public" @change="togglePublic" style="margin-left: 24px" />
          <span class="setting-label">{{ t('playlists.publicPlaylistLabel') }}</span>
        </div>
      </div>
    </div>
    <SongTable
      :songs="list"
      :selectable="!isMobile"
      :loading="loading"
      show-source
      allow-unmatched-play
      :extra-actions="playlistRowActions"
      :on-window="onWindow"
      @play="playSong"
      @select="onSelectionChange"
    >
      <template #row-actions="{ row }">
        <button class="row-btn" @click.stop="removeSong(row)" :title="t('playlists.removeSong')">
          <MfIcon name="Trash2" :size="16" />
        </button>
      </template>
    </SongTable>
    <div class="batch-bar" v-if="selectedSongs.length > 0">
      <span>{{ t('playlists.selectedCount', { count: selectedSongs.length }) }}</span>
      <el-button size="small" type="danger" plain :loading="removingSelected" @click="removeSelected">{{ t('playlists.batchRemove') }}</el-button>
      <el-button size="small" @click="playSelected">{{ t('playlists.playSelected') }}</el-button>
    </div>

    <el-dialog v-model="showRenameDialog" :title="t('playlists.renameDialogTitle')" width="400px" :append-to-body="true">
      <el-input v-model="newName" :placeholder="t('playlists.newNamePlaceholder')" @keyup.enter="renamePlaylist" />
      <template #footer>
        <el-button @click="showRenameDialog = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" @click="renamePlaylist">{{ t('common.save') }}</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="showMatchDialog" :title="t('playlists.matchDialogTitle')" width="480px" :close-on-click-modal="false" :append-to-body="true">
      <div v-if="matchRunning" class="match-progress">
        <el-progress :percentage="matchPercent" />
        <p class="match-hint">{{ t('playlists.matchProgressA', { name: playlist?.name, total: matchTotal }) }}<br>{{ t('playlists.matchProgressB', { done: matchDone, total: matchTotal }) }}</p>
      </div>
      <div v-else-if="matchResult">
        <p class="match-result">{{ t('playlists.matchResultMsg', { matched: matchResult.matched, noMatch: matchResult.noMatch, error: matchResult.error }) }}</p>
      </div>
      <p v-else class="match-hint">{{ t('playlists.matchHintIntro') }}</p>
      <template #footer>
        <el-button @click="showMatchDialog = false" :disabled="matchRunning">{{ t('playlists.close') }}</el-button>
        <el-button v-if="matchResult" type="primary" @click="closeMatchAndReload">{{ t('playlists.done') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed, watch } from "vue";
import { useI18n } from "vue-i18n";
import { useRoute, useRouter } from "vue-router";
import { usePlayerStore } from "@/stores/player";
import { ElMessage, ElMessageBox } from "element-plus";
import { isPluginCopyPlaylist } from "../../utils/smartShuffleUi";
import api from "@/api";
import { waitAsyncTask, runBatched } from "@/utils/asyncTask";
import { useIsMobile } from "@/composables/useIsMobile";
import SongTable from "@/components/SongTable.vue";
import { useInfiniteList } from "@/composables/useInfiniteList";
import { usePlayContent, isAutoMatchThrottled, markAutoMatch } from "@/composables/usePlayContent";
import { isCastTarget } from "@/utils/playerTargetMeta";
import { parseManifest, parseConfig } from "@/utils/plugin";
import { Trash2 } from "lucide-vue-next";
import { coverUrl } from "@/utils/cover";

const route = useRoute();
const router = useRouter();
const playerStore = usePlayerStore();
const { fetchPlaylistTracks, playWholeContent } = usePlayContent();
const { t } = useI18n();
const playlist = ref<any>(null);
// Whether this playlist is in the daily-recommend pool.
const inPool = ref(false);
const isMobile = useIsMobile();
const syncing = ref(false);
const showRenameDialog = ref(false);
const newName = ref("");
const selectedSongs = ref<any[]>([]);
// 批量移除进行中:按钮 loading + 防重复点击(原实现无任何进行态反馈)。
const removingSelected = ref(false);
const onlineSourceId = ref("");
const matchingAll = ref(false);
const showMatchDialog = ref(false);
const matchRunning = ref(false);
const matchTotal = ref(0);
const matchDone = ref(0);
const matchResult = ref<any>(null);
const hasOnlineSource = computed(() => !!onlineSourceId.value);
// 插件托管副本(类合/固定推荐/漫游/随机歌曲):每日重建会覆盖,提供「另存为我的歌单」。
const isPluginCopy = computed(() => isPluginCopyPlaylist(playlist.value));
const savingAs = ref(false);
async function saveAsCopy() {
  const p: any = playlist.value;
  if (!p?.id) return;
  try {
    await ElMessageBox.confirm(
      t("playlists.saveAsHint"),
      t("playlists.saveAsMine"),
      { type: "info", confirmButtonText: t("common.confirm"), cancelButtonText: t("common.cancel") },
    );
  } catch { return; }
  savingAs.value = true;
  try {
    const res = await api.post(`/rest/api/v1/playlists/${encodeURIComponent(p.id)}/save-as`, {});
    const name = res.data?.name || t("playlists.saveAsMine");
    ElMessage.success(t("playlists.saveAsDone", { name }));
    const newId = res.data?.playlistId;
    if (newId) void router.push(`/playlists/${encodeURIComponent(newId)}`);
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.error || t("playlists.saveAsFailed"));
  } finally {
    savingAs.value = false;
  }
}

// 窗口化分块加载(与 HA 卡片同构):全曲目稀疏数组 + 视口窗口预取 + 越界剪枝。
// 分块 fetch 的同时把歌单头信息吸附到 playlist(首块响应即带 total/playlist 元数据)。
const { list, loading, total, init: reloadTracks, onWindow } = useInfiniteList<any>(
  async (offset, size) => {
    const page = Math.floor(offset / size) + 1;
    const res = await api.get(`/rest/api/v1/playlists/${route.params.id}/tracks`, {
      params: { page, pageSize: size },
    });
    if (res.data?.playlist) {
      playlist.value = res.data.playlist;
      loadPoolStatus();
      loadOnlineSource();
    }
    return { items: res.data.items || [], total: res.data.total || 0 };
  },
  // chunk 需与后端 pageSize 上限(200)对齐。prefetchBlocks/concurrency 调大:
  // 预取跑道更长、并发更高,滚动更丝滑不卡骨架。
  { chunk: 200, keepRows: 300, prefetchBlocks: 2, concurrency: 3 }
);

function playlistRowActions(row: any) {
  return [
    {
      label: t("playlists.removeSong"),
      icon: Trash2,
      danger: true,
      onClick: () => removeSong(row),
    },
  ];
}
function platformLabel(p: string): string {
  return p === "qq" ? t("playlists.platform.qq") :
    p === "netease" ? t("playlists.platform.netease") :
    p === "kugou" ? t("playlists.platform.kugou") :
    p === "kuwo" ? t("playlists.platform.kuwo") :
    p === "soda" ? t("playlists.platform.soda") : "";
}
function formatTotalDuration(sec: number) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return m > 0 ? t("playlists.duration.hm", { h, m }) : t("playlists.duration.h", { h });
  return t("playlists.duration.m", { m });
}
function formatCreated(t: string): string {
  if (!t) return "";
  const d = new Date(t);
  if (isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
async function playSong(song: any) {
  if (song.isMatched !== false) { playerStore.playSong(song); return; }
  await matchAndPlay(song);
}
// 「播放全部」。数据源必须是**分页拉全量 tracks**，不能再用 `list.value`
// （useInfiniteList 的窗口化稀疏数组：初始只装首屏 ~1000 行，滚过的旧块还会被
//  nullSlots() 置空，filter 静默跳过 → 大歌单尾部漏播）。
//
// 流程：
//   ① 全量拉取（position 序）→ 拆可播 / 未匹配；
//   ② 可播部分**立即起播**（零等待，投屏时经 contentOrigin 走主通道）；
//   ③ 有未匹配 → 后台跑整单匹配 job（复用进度对话框），不阻塞已在播的队列；
//   ④ 匹配完成后重拉一次，把**新增的可播行** enqueue 到队尾；core-pre-probe
//      会自动预探测这些新入队曲目 → 切到它们时零等待。
//
// 注意：匹配回来的歌排在队尾而非原位（与旧实现 [...playable, ...matched] 一致）。
// 投屏起播用 songId 身份定位，两侧顺序不一致也不会播错歌，故无需插回原位。
/**
 * 「播放全部」= **先起播，再静默补齐**。
 *
 * 1. 立刻用当前可播曲目建队（零等待 —— 匹配要跑几十秒，绝不能挡在这前面）；
 * 2. 后台静默跑一次歌单批量匹配（silent：不弹进度对话框，只 toast 结果）；
 * 3. 新匹配的曲目追加到队尾，然后刷新列表。
 *
 * 注意**不要把新曲目插回它在歌单里的原位置**：它的 position 在歌单中间，而本机队列
 * 一旦追加过就与歌单序不一致；投屏时服务端按 songId 定位，插位置反而没有追加稳。
 */
// 「服务端 cast 目标」判定：/v1/play 对这类 peerId 走 QueueController —— 会写入
// contentContext、并在后台把新匹配的曲目补到队尾。
// 口径只认服务端 meta(§20.6.1):非本机实例且可遥控即算;不再写协议前缀。
// 注意「另一台本机实例」local:<other> **不算**：服务端对它走 localPlayFrom，既不写
// contentContext 也不补齐，那种场景仍必须由前端自己补齐。
function isServerCastTarget(pid: string): boolean {
  const p = playerStore.peers.find((x: any) => x.peerId === pid);
  return p ? isCastTarget(p) : !pid.startsWith("local:");
}

async function playAll() {
  const id = String(route.params.id);
  const { playable } = await fetchPlaylistTracks(id);
  // 起播前先留一份「已在播的曲目」名单，补齐时据此剔除重复。
  const before = new Set(playable.map((s: any) => s.id));

  // ② 先起播能播的（队列空则不调，避免用空队列覆盖当前播放）
  if (playable.length > 0) playWholeContent("playlist", id, playable);

  // ③ 投屏目标且确实起播了 ⇒ /v1/play 已在服务端 fire-and-forget 跑同一套
  //    「歌单自动匹配 + 队列补齐」，前端**不再**自己发一轮 match-playlist。
  //    必须掐掉的原因：两套 24h 节流 Map 一个在浏览器一个在 Node 进程，互不知晓，
  //    同时放行 = 同一歌单被在线搜两遍（连点极易 429），且两边都往同一个投屏队列
  //    队尾追加 ⇒ 重复入队。补齐结果改由 WS `playlist_appended` 回传（见下方 watch）。
  //    例外：整单一首都播不了时 /v1/play 根本没发出去，服务端无从触发，前端照旧自己跑。
  if (playable.length > 0 && isServerCastTarget(playerStore.currentPeerId)) return;

  // ③ 自动匹配：**所有歌单都试一次**，不再只看「当前有没有未匹配行」——
  //    历史被门禁拦下的曲目，可能后来在线源又有了，这里就是自愈入口。
  //    首块响应可能还没把 onlineSourceId 填上，故显式等一次。
  await loadOnlineSource();
  if (!onlineSourceId.value) {
    if (playable.length === 0) ElMessage.warning(t("playlists.noOnlineSourceTrack"));
    return;
  }
  // 24h 节流：同一歌单半天内只自动匹配一轮（防连点把在线源打成 429）。
  if (isAutoMatchThrottled(id)) {
    if (playable.length === 0) ElMessage.warning(t("playlists.noPlayableTrack"));
    return;
  }
  markAutoMatch(id);
  await runMatchJob({ silent: true });
  // 页面已卸载（轮询被 onUnmounted 中止）→ 不再补队，避免污染队列
  if (matchPollCancelled) return;

  // ④ 补齐：只追加本次新出现的曲目（避免重复入队已在播的那些）
  const after = await fetchPlaylistTracks(id);
  const added = after.playable.filter((s: any) => !before.has(s.id));
  if (added.length > 0) {
    if (playable.length === 0) {
      // 整单一首都没预先可播：匹配结果就是全部队列，直接起播
      playWholeContent("playlist", id, added);
    } else {
      for (const s of added) playerStore.addToQueue(s);
    }
    ElMessage.success(t("playlists.matchedAppended", { count: added.length }));
  }
  await reloadTracks();
}
async function playSelected() {
  const playable = selectedSongs.value.filter(s => s.isMatched !== false);
  const unmatched = selectedSongs.value.filter(s => s.isMatched === false);
  if (unmatched.length > 0) {
    const matched = await matchBeforePlay(unmatched);
    if (matched.length > 0) playerStore.playQueue([...playable, ...matched]);
    else if (playable.length > 0) playerStore.playQueue(playable);
    return;
  }
  if (playable.length > 0) playerStore.playQueue(playable);
}

// Auto-match an unmatched track via the online source, then play it.
async function matchAndPlay(song: any) {
  const pid = onlineSourceId.value;
  if (!pid || !song.entryId) { ElMessage.warning(t("playlists.noOnlineSourceTrack")); return; }
  matchingAll.value = true;
  try {
    const res = await api.post(`/rest/api/v1/online/${pid}/match-track`, { entryId: song.entryId });
    if (res.data?.success && res.data.songId) {
      ElMessage.success(t("playlists.matchedTrack", { title: song.title }));
      await reloadTracks();
      const updated = list.value.find(s => s && s.id === res.data.songId);
      if (updated) playerStore.playSong(updated);
    } else {
      ElMessage.warning(t("playlists.unmatchedTrack", { title: song.title, message: res.data?.message || t("playlists.noReliableResult") }));
    }
  } catch (e: any) {
    ElMessage.error(e.response?.data?.error || t("playlists.matchTrackFailed"));
  } finally { matchingAll.value = false; }
}

// Auto-match a batch of unmatched tracks before queueing them for playback.
// 逐首 match-track 原为串行(每首一个 RTT)→ 改分批并发(每批 6 个),按下标回填
// 以保留「未匹配曲目原顺序」不变(结果集与串行版逐字一致)。
async function matchBeforePlay(unmatched: any[]) {
  const pid = onlineSourceId.value;
  if (!pid) return [];
  const slots: (any | null)[] = new Array(unmatched.length).fill(null);
  await runBatched(unmatched, async (song, idx) => {
    if (!song.entryId) return;
    try {
      const res = await api.post(`/rest/api/v1/online/${pid}/match-track`, { entryId: song.entryId });
      if (res.data?.success && res.data.songId) {
        slots[idx] = list.value.find(s => s && s.id === res.data.songId) || { ...song, id: res.data.songId, playable: true, isMatched: true };
      }
    } catch {}
  });
  const ok = slots.filter(Boolean) as any[];
  if (ok.length > 0) await reloadTracks();
  return ok;
}

// 跑一次「整单在线匹配」后台 job，期间用进度对话框展示，返回终态结果。
// 两个调用方共用：① 手动点「在线匹配未匹配」；② playAll 起播后补齐。
/**
 * 跑一次歌单批量匹配 job。
 *
 * `silent = true` 用于**播放触发的自动匹配**：用户只想听歌，不想被进度对话框挡住，
 * 结果只在真补齐了曲目时用 toast 说一声。手动「批量匹配」按钮走 `silent = false`,
 * 保留完整进度对话框。
 */
async function runMatchJob(opts: { silent?: boolean } = {}): Promise<any> {
  const pid = onlineSourceId.value;
  if (!pid) return null;
  const silent = !!opts.silent;
  if (!silent) showMatchDialog.value = true;
  matchRunning.value = true;
  matchResult.value = null;
  matchDone.value = 0;
  matchingAll.value = true;
  matchPollCancelled = false;
  let result: any = null;
  try {
    const res = await api.post(`/rest/api/v1/online/${pid}/match-playlist`, { playlistId: route.params.id });
    if (res.data?.success) {
      if (res.data.jobId) {
        matchTotal.value = res.data.progress?.total || 0;
        // 轮询到终态（completed / failed）后 resolve 结果。
        result = await new Promise<any>((resolve) => {
          const poll = async () => {
            if (matchPollCancelled) { resolve(null); return; }
            try {
              const s = await api.get(`/rest/api/v1/online/${pid}/match-playlist/status`, { params: { jobId: res.data.jobId } });
              if (matchPollCancelled) { resolve(null); return; }
              if (!silent && s.data?.progress) matchDone.value = s.data.progress.done || 0;
              if (s.data?.status === "completed" || s.data?.status === "failed") {
                matchRunning.value = false;
                if (!silent) matchResult.value = s.data.result || { matched: 0, noMatch: 0, error: 0 };
                if (!silent && s.data.error) ElMessage.warning(s.data.error);
                resolve(matchResult.value);
                return;
              }
            } catch { /* keep polling */ }
            if (matchPollCancelled) { resolve(null); return; }
            setTimeout(poll, 2000);
          };
          poll();
        });
      } else {
        // 兼容同步返回（无 jobId）的旧响应
        if (!silent) {
          matchTotal.value = res.data.total || 0;
          matchDone.value = matchTotal.value;
          matchResult.value = res.data;
        }
        matchRunning.value = false;
        result = res.data;
      }
    } else {
      matchRunning.value = false;
      if (!silent) ElMessage.warning(res.data?.error || t("playlists.onlineSourceUnavailable"));
    }
  } catch (e: any) {
    matchRunning.value = false;
    if (!silent) ElMessage.error(e.response?.data?.error || t("playlists.matchStartFailed"));
  } finally { matchingAll.value = false; }
  return result;
}

// Batch-match all unmatched tracks of this playlist as a background job, with progress.
async function matchAllPlaylist() {
  if (!onlineSourceId.value) await loadOnlineSource();
  if (!onlineSourceId.value) return;
  await runMatchJob();
}
const matchPercent = computed(() => (matchTotal.value > 0 ? Math.min(100, Math.round((matchDone.value / matchTotal.value) * 100)) : 0));
async function closeMatchAndReload() {
  showMatchDialog.value = false;
  await loadPlaylist();
  ElMessage.success(t("playlists.matchDoneReload"));
}
function onSelectionChange(rows: any[]) { selectedSongs.value = rows; }
async function exportPlaylist() {
  if (!playlist.value?.id) return;
  try {
    const res = await api.get(`/rest/api/v1/playlists/${playlist.value.id}/export`, { responseType: "blob" });
    const blob = new Blob([res.data], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const cd = (res.headers["content-disposition"] as string) || "";
    const m = cd.match(/filename\*=UTF-8''([^;]+)/);
    const a = document.createElement("a");
    a.href = url;
    a.download = m ? decodeURIComponent(m[1]) : `${playlist.value.name}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (e: any) {
    ElMessage.error(e.response?.data?.message || t("playlists.exportFailed"));
  }
}

async function loadOnlineSource() {
  if (onlineSourceId.value) return;
  try {
    const res = await api.get("/rest/api/v1/plugins");
    // /v1/plugins 返回的 manifest / config 是 JSON 字符串,须解析后再判断。
    // (此前直接 p.manifest?.type === "source" → 字符串取属性恒 undefined,
    //  导致永远找不到在线源 → 播放外部条目提示「未配置在线源」)
    const source = (res.data || []).find((p: any) => {
      const cfg = parseConfig(p);
      const mf = parseManifest(p);
      return p.enabled && cfg.baseUrl && mf.type === "source";
    });
    if (source) onlineSourceId.value = source.id;
  } catch { onlineSourceId.value = ""; }
}

function loadPlaylist() { return reloadTracks(); }

async function loadPoolStatus() {
  if (!playlist.value?.id) return;
  try {
    const res = await api.get(`/rest/api/v1/recommend-pool/playlist/${playlist.value.id}/status`);
    inPool.value = !!res.data.inPool;
  } catch { inPool.value = false; }
}

async function togglePool() {
  if (!playlist.value?.id) return;
  try {
    if (inPool.value) {
      await api.delete(`/rest/api/v1/recommend-pool/playlist/${playlist.value.id}`);
      inPool.value = false;
      ElMessage.success(t("playlists.removedFromPool", { name: playlist.value.name }));
    } else {
      const res = await api.post(`/rest/api/v1/recommend-pool/playlist/${playlist.value.id}`);
      inPool.value = true;
      ElMessage.success(res.data.message || t("playlists.addedToPool", { name: playlist.value.name }));
    }
  } catch (e: any) {
    ElMessage.error(e.response?.data?.error || t("common.operationFailed"));
  }
}

async function syncPlaylist() {
  syncing.value = true;
  try {
    const res = await api.post(`/rest/api/v1/playlists/${route.params.id}/sync`);
    if (res.data?.alreadyRunning) {
      ElMessage.warning(t("playlists.syncingPlaylist"));
    } else if (res.data.success && res.data.taskId) {
      // 异步任务:轮询直到完成(手动同步已异步化,触发即返回 taskId)
      const r = await waitAsyncTask(res.data.taskId, { intervalMs: 800 });
      if (r?.total !== undefined) {
        ElMessage.success(t("playlists.syncComplete", { total: r.total, matched: r.matched, unmatched: r.unmatched }));
      } else {
        ElMessage.success(t("playlists.synced"));
      }
      loadPlaylist();
    } else {
      ElMessage.error(res.data.error || t("playlists.syncFailed"));
    }
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.error || e?.message || t("playlists.syncFailed"));
  } finally {
    syncing.value = false;
  }
}

// 插件同步歌单「刷新」:按歌单归属插件(sourcePluginId)精确刷新;旧数据回退 go-music-dl。
let gmdlPollCancelled = false;
let gmdlPollTimer: ReturnType<typeof setTimeout> | null = null;
const gmdlRefreshing = ref(false);
async function refreshGmdlPlugin() {
  if (gmdlRefreshing.value) return;
  const pluginId = playlist.value?.sourcePluginId || "go-music-dl";
  gmdlRefreshing.value = true;
  try {
    const res = await api.post("/rest/api/v1/recommend/refresh", { pluginId });
    if (res.data?.success) {
      ElMessage.success(res.data.alreadyRunning ? t("playlists.refreshRunning") : t("playlists.refreshStarted"));
      pollGmdlJob(pluginId);
    } else {
      ElMessage.error(res.data?.error || t("playlists.refreshStartFailed"));
      gmdlRefreshing.value = false;
    }
  } catch (e: any) {
    ElMessage.error(e?.response?.data?.error || t("playlists.refreshStartFailed"));
    gmdlRefreshing.value = false;
  }
}
function pollGmdlJob(pluginId: string) {
  const tick = async () => {
    if (gmdlPollCancelled) return;
    try {
      const res = await api.get(`/rest/api/v1/plugins/${pluginId}/job`);
      if (gmdlPollCancelled) return;
      if (res.data?.running) { gmdlPollTimer = setTimeout(tick, 2000); return; }
      const job = res.data?.job;
      gmdlRefreshing.value = false;
      if (job?.status === "ok") {
        const s = job.summary;
        ElMessage.success(typeof s === "string" && s ? s : t("playlists.refreshed"));
      } else if (job?.status === "error") {
        ElMessage.error(job.error || t("playlists.refreshFailed"));
      } else {
        ElMessage.info(t("playlists.refreshEnded"));
      }
      loadPlaylist();
    } catch {
      gmdlPollTimer = setTimeout(tick, 2000);
    }
  };
  tick();
}

// Convert a daily-recommend imported playlist into a permanent local playlist.
async function convertToLocal() {
  await ElMessageBox.confirm(
    t("playlists.convertConfirmTitle", { name: playlist.value?.name }),
    t("playlists.convertTitle"),
    { type: "warning", confirmButtonText: t("playlists.convertAction"), cancelButtonText: t("common.cancel") },
  );
  try {
    const res = await api.post(`/rest/api/v1/playlists/${route.params.id}/convert-to-local`);
    if (res.data.success) {
      ElMessage.success(t("playlists.converted", { name: playlist.value?.name }));
      loadPlaylist();
    } else {
      ElMessage.error(res.data.error || t("playlists.convertFailed"));
    }
  } catch (e: any) {
    ElMessage.error(e.response?.data?.error || t("playlists.convertFailed"));
  }
}

async function toggleSyncEnabled(val: string | number | boolean) {
  const v = Boolean(val);
  try {
    await api.put(`/rest/api/v1/playlists/${route.params.id}`, { syncEnabled: v });
    ElMessage.success(v ? t("playlists.autoSyncOn") : t("playlists.autoSyncOff"));
  } catch (e: any) { ElMessage.error(e.response?.data?.error || t("common.operationFailed")); }
}

async function togglePublic(val: string | number | boolean) {
  const v = Boolean(val);
  try {
    await api.put(`/rest/api/v1/playlists/${route.params.id}`, { isPublic: v });
    ElMessage.success(v ? t("playlists.publicSet") : t("playlists.privateSet"));
  } catch (e: any) { ElMessage.error(e.response?.data?.error || t("common.operationFailed")); }
}

async function removeSong(row: any) {
  await ElMessageBox.confirm(t("playlists.removeConfirmTitle", { name: row.title }), t("playlists.confirmRemove"), { type: "warning" });
  try {
    await api.post("/rest/updatePlaylist", { playlistId: route.params.id, songIdToRemove: row.id });
    ElMessage.success(t("playlists.removed"));
    loadPlaylist();
  } catch (e: any) { ElMessage.error(e.response?.data?.error || t("playlists.removeFailed")); }
}

async function removeSelected() {
  if (removingSelected.value || selectedSongs.value.length === 0) return;
  removingSelected.value = true;
  try {
    // 逐首 updatePlaylist 原为串行 → 改分批并发(每批 6 个),批量移除不再等 N 个 RTT。
    await runBatched(selectedSongs.value, (s) =>
      api.post("/rest/updatePlaylist", { playlistId: route.params.id, songIdToRemove: s.id }),
    );
    ElMessage.success(t("playlists.removedCount", { count: selectedSongs.value.length }));
    loadPlaylist();
  } catch (e: any) { ElMessage.error(e.response?.data?.error || t("playlists.removeFailed")); }
  finally { removingSelected.value = false; }
}

async function renamePlaylist() {
  if (!newName.value) { ElMessage.warning(t("playlists.enterName")); return; }
  try {
    await api.post("/rest/updatePlaylist", { playlistId: route.params.id, name: newName.value });
    showRenameDialog.value = false;
    ElMessage.success(t("playlists.renamed"));
    loadPlaylist();
  } catch (e: any) { ElMessage.error(e.response?.data?.error || t("playlists.renameFailed")); }
}

async function deletePlaylist() {
  await ElMessageBox.confirm(t("playlists.deleteConfirmTitle", { name: playlist.value?.name }), t("playlists.confirmDelete"), { type: "warning" });
  try {
    await api.post("/rest/deletePlaylist", { id: route.params.id });
    ElMessage.success(t("playlists.deleted"));
    router.push("/playlists");
  } catch (e: any) { ElMessage.error(e.response?.data?.error || t("playlists.deleteFailed")); }
}

onMounted(() => {
  loadPlaylist();
  // 右键「从音乐库删除」成功后刷新歌单(删除的 web 歌曲会级联清出本歌单)
  window.addEventListener("mf:song-deleted", loadPlaylist);
});

// Cancel any in-flight match-progress poll when the page is left. Without this,
// the recursive setTimeout keeps issuing /match-playlist/status requests after
// the component has been unmounted.
// 服务端补齐回执：投屏路径下由后台完成「匹配 + 追加到设备队列」后广播此事件。
// 这里把它还原成原本前端自建队补齐的可见反馈 —— 刷新列表 + 「已补齐 N 首」提示，
// 保证换路径不换观感（count=0 表示绑到了但队列里本就有，只刷新不提示）。
watch(
  () => playerStore.playlistAppended,
  (evt) => {
    if (!evt || evt.playlistId !== String(route.params.id)) return;
    if (evt.count > 0) ElMessage.success(t("playlists.matchedAppended", { count: evt.count }));
    void reloadTracks();
  },
);

let matchPollCancelled = false;
onUnmounted(() => {
  matchPollCancelled = true;
  gmdlPollCancelled = true;
  if (gmdlPollTimer) clearTimeout(gmdlPollTimer);
  window.removeEventListener("mf:song-deleted", loadPlaylist);
});
</script>

<style lang="scss" scoped>
.playlist-detail { padding: 24px 32px 130px; max-width: 1400px; margin: 0 auto; }
.playlist-header { display: flex; gap: 24px; margin-bottom: 24px;
  .playlist-cover { width: 200px; height: 200px; border-radius: var(--fnos-radius-lg); overflow: hidden; flex-shrink: 0; box-shadow: 0 10px 30px rgba(0,0,0,0.4);
    img { width: 100%; height: 100%; object-fit: cover; }
    .cover-placeholder { width: 100%; height: 100%; background: var(--mf-fill-2); display: flex; align-items: center; justify-content: center; color: var(--fnos-text-muted); }
  }
  .playlist-meta { display: flex; flex-direction: column; justify-content: center;
    .label { font-size: 12px; color: var(--fnos-text-tertiary); text-transform: uppercase; display: flex; align-items: center; letter-spacing: 0.06em; }
    h1 { font-size: 28px; font-weight: 700; margin: 8px 0; color: var(--fnos-text-primary); }
    .info { color: var(--fnos-text-tertiary); font-size: 14px; }
    .actions { margin-top: 16px; display: flex; gap: 8px; flex-wrap: wrap; }
    .settings { margin-top: 14px; display: flex; align-items: center; gap: 6px;
      .setting-label { font-size: 12px; color: var(--fnos-text-tertiary); margin-right: 4px; }
    }
  }
}
.song-cover { width: 40px; height: 40px; border-radius: 4px; object-fit: cover; }
.cover-placeholder { width: 40px; height: 40px; border-radius: 4px; background: var(--mf-fill-2); display: flex; align-items: center; justify-content: center; color: var(--fnos-text-muted); font-size: 18px; }
.unmatched-icon { color: var(--fnos-yellow); margin-left: 6px; vertical-align: middle; }
.matched-count { color: var(--fnos-green); font-weight: 500; }
.batch-bar { margin-top: 12px; display: flex; align-items: center; gap: 12px; font-size: 13px; color: var(--fnos-text-secondary); }
.match-progress { padding: 8px 0; }
.match-hint { color: var(--fnos-text-secondary); font-size: 13px; line-height: 1.8; }
.match-result { color: var(--fnos-green); font-size: 14px; line-height: 1.8; }

@media (max-width: 768px) {
  .playlist-detail { padding: 20px 16px; }
  .playlist-header { flex-direction: column; align-items: center; text-align: center; gap: 16px; }
  .playlist-header .playlist-cover { width: 160px; height: 160px; }
  .playlist-header .playlist-meta .actions { justify-content: center; }
}
</style>