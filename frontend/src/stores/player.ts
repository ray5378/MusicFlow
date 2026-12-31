import { defineStore } from "pinia";
import { ref, computed, reactive } from "vue";
import { Howl } from "howler";
import { ElMessage } from "element-plus";
import api from "@/api";
import { useAuthStore } from "@/stores/auth";
import { useFavoritesStore } from "@/stores/favorites";
import { useIsMobile } from "@/composables/useIsMobile";
import { coverUrl } from "@/utils/cover";
import { waitAsyncTask } from "@/utils/asyncTask";
import { getClientId } from "@/utils/clientId";
import { getDeviceCard } from "@/utils/deviceCard";
import { progressPercent, seekTargetFromLogical, toLogicalPosition, withTimeOffset } from "@/utils/transcodedSeek";
import { prefetchEnabled, prefetchNext, resetPrefetch, takePrefetched } from "@/utils/nextPrefetch";
import { alignSeekSeconds } from "@/utils/seekGranularity";
import { adoptPolledPosition } from "@/utils/pollPosition";
import { newStallState, tickStallWatchdog } from "@/utils/stallWatchdog";
import { peerTargetMeta, isVisibleInSwitcher } from "@/utils/playerTargetMeta";
import { queueEntryKeys } from "@/utils/smartShuffleUi";
import { gt } from "@/locales";

/**
 * 用户**显式**选择过的输出端。空值 = 无历史偏好，此时必须默认「本机」，
 * 不能因为某个投影设备残留了 isActive 队列就在新会话把 UI 抢过去。
 * 只在 switchPeer / 投屏起播 / 停止投屏时写入。
 */
const PREFERRED_PEER_KEY = "playerPreferredPeerId";

/**
 * 服务端可播性四态判定(2026-09-11,/rest/api/v1/stream/probe 的 verdict)。
 * 与后端 `getCachedPlayability` 同一套判据 —— 只有 "unplayable" 才允许预跳,
 * "transient"(网络抖动) 与 "unknown"(未探过) 必须照常播放。
 */
export type ProbeVerdict = "playable" | "unplayable" | "transient" | "unknown";

export interface Song {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  coverArt?: string;
  artistId?: string;
  albumId?: string;
  suffix?: string;
  bitRate?: number;
  playCount?: number;
  /** 远程(未入库)歌曲:直接指向后端代理流的相对 URL(如 /rest/stream-remote?...)。
   *  有值时代替 /rest/stream?id= 作为播放源,播放不要求先入库。 */
  streamUrl?: string;
  /** 未入库的远程搜索结果行(区别于库内 type=web 的插件歌曲)。 */
  isRemote?: boolean;
  /** 来源信息(库内 web 行由后端序列化返回;远程行由前端映射填入)。 */
  sourcePlatform?: string;
  sourcePluginId?: string;
  /** 内容类型:study = 学习音频(不写音乐历史、启用学习进度与倍速),缺省 music。 */
  kind?: string;
  sourceId?: string;
  relDir?: string;
  /** 播放来源是学习歌单时存在:额外上报「整单续播」位置。 */
  playlistId?: string;
  playlistName?: string;
}

export interface LyricLine {
  time: number; // seconds
  text: string;
}

// Convert a frontend Song to the QueueItem shape the backend expects.
// Kept in sync with backend's songsToQueueItems().
// 队列项 <-> 音频格式互转表。服务端 QueueItem 契约只持久化 `mime`,**不存 suffix**;
// 恢复队列时若不把 mime 还原成 suffix,Howler 会拿到 format=[](空)→ html5 音频直接
// 加载失败 → 整条恢复队列都被「播放失败」兜底无限跳过(用户表现为「所有的歌都报错」)。
const SUFFIX_MIME: Record<string, string> = {
  mp3: "audio/mpeg", flac: "audio/flac", wav: "audio/wav", aac: "audio/aac",
  ogg: "audio/ogg", m4a: "audio/mp4", opus: "audio/opus",
  wma: "audio/x-ms-wma", ape: "audio/ape",
};
const MIME_SUFFIX: Record<string, string> = Object.fromEntries(
  Object.entries(SUFFIX_MIME).map(([suffix, mime]) => [mime, suffix]),
);

function songToQueueItem(song: Song): any {
  return {
    songId: song.id,
    title: song.title || gt("common.unknown"),
    artist: song.artist || undefined,
    album: song.album || undefined,
    albumId: song.albumId || undefined,
    mime: SUFFIX_MIME[(song.suffix || "").toLowerCase()] || "audio/mpeg",
    coverArt: song.coverArt || (song.albumId ? `al-${song.albumId}` : undefined),
    duration: song.duration || undefined,
    // 学习音频标记必须随队列项持久化:刷新/换端恢复队列后仍要写 study_progress。
    kind: song.kind || undefined,
  };
}

// ==================== 远程歌(未入库,带 streamUrl)播放辅助 ====================
// 主项目播放插件搜索结果(远程歌)的两条路:
//   - 本机:Howl 直接播 streamUrl(/rest/stream-remote 代理流),不要求先入库;
//   - DLNA/群组 peer:后端 peer 队列按真实 DB songId 取曲,必须先「导入拿 songId」再入队
//     (与 HA 卡片 _remotePlaySong 同思路),否则 remote:... 伪 id 后端查不到歌曲。
/** 远程(未入库)歌曲:带 streamUrl 即视为远程歌。 */
function isRemoteSong(song: Song): boolean { return !!song.streamUrl; }

/** 从远程歌 streamUrl 解析 provider/source/id(与 useEntitySearch.remoteItemToSong 生成的 URL 对齐)。 */
function remoteParams(song: Song): { provider: string; source: string; id: string } {
  try {
    const u = new URL(song.streamUrl!, window.location.origin);
    return {
      provider: u.searchParams.get("provider") || "",
      source: u.searchParams.get("source") || "",
      id: u.searchParams.get("id") || "",
    };
  } catch {
    return { provider: "", source: "", id: "" };
  }
}

/** 远程歌 → 导入 payload(与搜索 item 同形状;优先原始 item,兜底用 Song 字段)。 */
function remoteSongPayload(song: Song): any {
  const it = (song as any)._item;
  if (it && typeof it === "object" && (it.source || it.id)) return it;
  const p = remoteParams(song);
  return {
    source: p.source, id: p.id,
    name: song.title || "", artist: song.artist || "",
    album: song.album || "", duration: song.duration || 0,
    cover: song.coverArt || "",
  };
}

/** 远程歌拿到真实 DB songId 后构造的可播放 Song(去掉 streamUrl,DLNA peer 可播)。 */
function remoteToDbSong(remote: Song, dbId: string): Song {
  return {
    id: dbId, title: remote.title || gt("common.unknown"), artist: remote.artist || "",
    album: remote.album || "", duration: remote.duration || 0,
    coverArt: remote.coverArt, suffix: "mp3",
  };
}

// DLNA/群组播远程歌:按 provider 分组批量导入,用 fingerprint 精确映射(导入并发执行、
// 失败项被过滤,按序对应会错位)。返回 Map<远程歌 id, DB Song>;无 provider/导入失败的
// 远程歌不进 Map。整批失败抛错由调用方提示。
let castImportRunning = false;
async function importRemoteForCast(songs: Song[]): Promise<Map<string, Song>> {
  const map = new Map<string, Song>();
  const byProvider = new Map<string, Song[]>();
  for (const s of songs) {
    if (!isRemoteSong(s)) continue;
    const { provider } = remoteParams(s);
    if (!provider) continue;
    if (!byProvider.has(provider)) byProvider.set(provider, []);
    byProvider.get(provider)!.push(s);
  }
  for (const [provider, group] of byProvider) {
    const res = await api
      .post(`/rest/api/v1/song-search/${encodeURIComponent(provider)}/import`, {
        songs: group.map(remoteSongPayload),
      })
      .catch((e: any) => { throw new Error(e?.message || gt("player.remoteImportFailed")); });
    if (!res.data?.success || !res.data.taskId) throw new Error(res.data?.error || gt("player.remoteImportFailed"));
    const r = await waitAsyncTask(res.data.taskId, { intervalMs: 800 });
    const imported = Array.isArray(r?.imported) ? r.imported : [];
    const ids = Array.isArray(r?.ids) ? r.ids : [];
    for (const s of group) {
      const { source, id } = remoteParams(s);
      const fp = `${provider}:${source}:${id}`;
      let dbId = "";
      const hit = imported.find((x: any) => x.fingerprint === fp);
      if (hit?.id) dbId = hit.id;
      else if (ids.length === 1) dbId = ids[0]; // 单首场景兼容旧后端(无 imported 字段)
      if (dbId) map.set(s.id, remoteToDbSong(s, dbId));
    }
  }
  return map;
}

// Convert a backend QueueItem back to the frontend Song shape for display.
function queueItemToSong(it: any): Song {
  const s: Song = {
    id: it.songId,
    title: it.title || gt("common.unknown"),
    artist: it.artist || "",
    album: it.album || "",
    albumId: it.albumId,
    duration: it.duration || 0,
    coverArt: it.coverArt || (it.albumId ? `al-${it.albumId}` : undefined),
    // 服务端队列项只有 mime → 还原成 suffix,保证 Howler 能定出 format(见上方注释)。
    suffix: MIME_SUFFIX[(it.mime || "").toLowerCase()],
    // 恢复的队列项也可能带学习标记(后端 QueueItem 透传),用于继续写学习进度。
    kind: it.kind || undefined,
  };
  // 恢复的远程歌(id 为 remote:provider:source:rid)没有 streamUrl(同步到后端时只存了
  // songId),按 id 重新拼出 /rest/stream-remote 代理流,保证恢复队列里的远程歌可播。
  if (typeof it.songId === "string" && it.songId.startsWith("remote:")) {
    const parts = it.songId.split(":");
    const provider = parts[1] || "";
    const source = parts[2] || "";
    const rid = parts.slice(3).join(":");
    if (provider && source && rid) {
      const qs = new URLSearchParams({ provider, source, id: rid });
      if (s.title) qs.set("title", s.title);
      if (s.artist) qs.set("artist", s.artist);
      if (s.album) qs.set("album", s.album);
      if (s.duration) qs.set("duration", String(s.duration));
      if (s.coverArt) qs.set("cover", s.coverArt);
      s.streamUrl = `/rest/stream-remote?${qs.toString()}`;
      s.suffix = "mp3";
    }
  }
  return s;
}

export const usePlayerStore = defineStore("player", () => {
  type PlayMode = "order" | "one" | "all" | "shuffle";

  // ==================== Shared UI state ====================
  const volume = ref(parseFloat(localStorage.getItem("volume") || "0.8"));
  const showLyrics = ref(false);
  const showPlaylist = ref(false);
  const playModeVisible = ref(false); // fullscreen play mode overlay

  // Desktop: automatically open the queue panel when playback starts, or when
  // switching to a player that is already playing. Mobile has its own bottom
  // sheet, so this only applies to ≥769px viewports.
  const isMobile = useIsMobile();
  function autoshowQueue() { if (!isMobile.value) showPlaylist.value = true; }

  // ==================== Local (本机) state machine ====================
  // Completely independent from DLNA. Howl's onend only calls localNext,
  // never touching the DLNA state machine. The user can switch the UI to
  // control a DLNA device while本机 keeps playing on its own.
  const localQueue = ref<Song[]>([]);
  const localIndex = ref(-1);
  const localIsPlaying = ref(false);
  const localCurrentTime = ref(0);
  const localDuration = ref(0);
  const localPlayMode = ref<PlayMode>((localStorage.getItem("playMode") as PlayMode) || "shuffle");
  // 播放倍速:对音乐与学习音频都生效;沿用旧键 studyRate 做一次兼容读取。
  const playbackRate = ref(
    Number(localStorage.getItem("playback_rate") || localStorage.getItem("studyRate") || "1") || 1,
  );
  const studyRate = playbackRate;
  const localLyrics = ref<LyricLine[]>([]);
  const localCurrentLyricLine = ref("");
  const localCurrentLyricIndex = ref(-1);
  // 本机链路的服务端预探测状态位(2026-09-11):随 local 队列快照 / WS 透传。
  // 与投屏远端共用同一份右上角轻提示(activePreProbe 在非远端时回落到它)。
  const localPreProbe = ref<{ ready: number; scanned: number; misses: number; exhausted: boolean; cooldownUntil: number | null; at: number } | null>(null);
  // P2-4：当前本机实时流的起始偏移（秒）。后端 P2-1 起 /rest/stream 全通道走实时
  // 管道（无字节 Range）→ 拖动进度只能带 timeOffset 重拉；而重拉后的流内位置从 0
  // 起算，需加回该偏移才是逻辑位置（进度显示 / 歌词 / 时长）。换歌 / 正常起播时归 0。
  const localStreamOffset = ref(0);
  let howl: Howl | null = null;
  /**
   * 把倍速写进 Howler 内部状态与原生 audio 节点,立即生效。
   * - howl._rate / sound._rate:Howler 的 html5 play()(playHtml5)每次都会用
   *   sound._rate 重置 node.playbackRate,只写节点的话「暂停→恢复」「重复 play()」
   *   就丢倍速(用户看到的现象就是倍速失效);
   * - node.playbackRate:当前正在播的节点立即生效。
   * 刻意不调用 howl.rate():它会用 duration 重挂结束定时器(实时管道流 duration
   * 常为 Infinity/NaN),导致播完不触发 onend、下一首不开始。
   */
  function applyPlaybackRate(): void {
    const h = howl as any;
    if (!h) return;
    const r = playbackRate.value;
    h._rate = r;
    const sounds: any[] = h._sounds || [];
    for (const s of sounds) {
      s._rate = r;
      const node = s?._node;
      if (node && typeof node.playbackRate === "number") node.playbackRate = r;
    }
  }
  // 当前 Howl 对应的歌曲:换歌瞬间 localIndex 已前进,但旧流还没 unload ——
  // 上报学习进度必须按「流对应的歌」写,不能按队列当前项写(否则会把上一首的
  // 进度写成下一首的,直接把下一首标记成已学完)。
  let localHowlSong: Song | null = null;
  // 下一首预取的 blob URL：切歌时消费，旧的在 howl.unload() 之后才释放
  //（播放中 revoke 会让正在读的流立刻断掉）。
  let localPrefetchBlobUrl: string | null = null;
  // 拖动 seek 的 trailing debounce：el-slider @input 每帧触发，不防抖会让一次拖拽
  // 起几十个 ffmpeg 转码（与 setVolume / castSeek 同款 250ms）。
  let localSeekTimer: ReturnType<typeof setTimeout> | null = null;

  // ==================== Unified peer system (core refs, declared early) ====================
  // currentPeerId drives which state machine the UI shows/controls.
  //   local:<userId>  → 本机 state machine (Howl audio + backend-stored queue)
  //   dlna:<deviceId> → that device's RemoteState (backend-owned queue + auto-advance)
  //   airplay:<deviceId> → that AirPlay device's RemoteState (same backend machinery)
  //   sendspin:<clientId> → that Sendspin client's RemoteState (server-push audio)
  //   group:<groupId> → that player group's RemoteState (MA SyncGroup 同款:队列/状态归组,
  //                     播放时后端并发向在线成员 cast)
  // Declared here (before the remote state machine) because activeRemotePeerId
  // derives from it.
  const currentPeerId = ref<string>("");
  const localPeerId = computed(() => `local:${useAuthStore().userId}`);
  const isRemotePeer = computed(() => {
    const pid = currentPeerId.value;
    if (!pid) return false;
    // 服务端 meta 是唯一判据:非本机且可遥控即远端(新协议插件自动纳入)。
    const p = peers.value.find((x: any) => x.peerId === pid);
    if (p) return p.kind === "local" ? pid !== localPeerId.value : peerTargetMeta(p).remote;
    // 列表尚未加载(冷启动)时的兜底:除自己那条本机外一律按远端处理。
    return pid !== localPeerId.value;
  });

  // ==================== Remote (DLNA cast + player group) state machine ====================
  // Multi-target: each remote peer (dlna:<deviceId> or group:<groupId>) gets its
  // own RemoteState, so multiple devices/groups can play independently and the
  // UI can switch between them without losing any target's mirrored state. The
  // backend device_queues / group_queues tables are the single source of truth
  // per peer; the frontend only mirrors state via per-peer polling + REST.
  interface RemoteState {
    peerId: string; // "dlna:<deviceId>" | "group:<groupId>" | "airplay:<deviceId>" | "sendspin:<clientId>"
    kind: "dlna" | "group" | "airplay" | "sendspin" | "local";
    name: string;
    queue: Song[];
    index: number;
    isPlaying: boolean;
    currentTime: number;
    duration: number;
    /** 服务端当前出流倍速(0.75~2,缺省 1)。设备型目标由 /peers/:id/speed 下发;
     *  local:* 目标不支持(它自己就是播放端,自带倍速)。 */
    speed: number;
    playMode: PlayMode;
    lyrics: LyricLine[];
    currentLyricLine: string;
    currentLyricIndex: number;
    pollTimer: ReturnType<typeof setInterval> | null;
    // Liveness flag for the chained setTimeout poll loop: true while the peer
    // is being tracked, false after stopCastPoll. (pollTimer alone can't tell
    // "never started yet" from "stopped" — both are null — so the first
    // schedulePoll() call must not be mistaken for a stopped loop.)
    polling: boolean;
    // Smooth-progress interpolation timer: ticks every 250ms and advances
    // currentTime locally so the progress bar moves smoothly between the
    // slower 2s backend polls (which then correct any drift).
    tickTimer: ReturnType<typeof setInterval> | null;
    lastCastState: string;
    lastScrobbledSongId: string;
    // 上一次「队列已同步」时正在播的歌 id。旧后端没有 queueRevision 时,
    // 轮询退回用它判断是否换歌(换歌才拉队列)。
    lastQueueSyncSongId: string;
    // 上一次同步时的服务端队列版本号(/status 的 queueRevision)。
    // 轮询只在它变化时拉一次窗口 —— 覆盖「没换歌但队列变了」(远端插歌/删歌/排序)。
    lastQueueRevision: number | null;
    // 服务端 /status 暴露的能力位(阶段 5.2):空 = 未知,按全支持处理(与旧后端一致)。
    capabilities: string[];
    // 服务端预探测状态位(2026-09-11):随 queue 快照/WS 透传,仅右上角轻提示消费。
    preProbe: { ready: number; scanned: number; misses: number; exhausted: boolean; cooldownUntil: number | null; at: number } | null;
    // 当前队列的「服务端内容来源」。非 null 时起播走主通道
    // `POST /rest/api/v1/play {peerId, type, id, songId}`（几百字节），
    // 由服务端自己 resolveContentSongs 解析队列 —— 客户端不搬运整队。
    //
    // 只有 playlist / album / artist「整份内容一次点播」才写它；首页随机、
    // 搜索结果快照、本地任意队列这些服务端无从解析的队列保持 null → 走兜底通道。
    // 队列里出现远程歌（未入库）时也会清空，因为服务端解析不出它们。
    //
    // ⚠️ 单曲点播也必须清空：服务端按 type/id 解析出的是**整份内容**，
    // 传 songId 只能定位到该内容里已有的那首；单曲队列与内容队列不是一回事。
    contentOrigin: { type: "playlist" | "album" | "artist"; id: string; playMode?: PlayMode } | null;
  }
  // reactive Map so Vue tracks deep changes to each peer's state.
  const remoteStates = reactive(new Map<string, RemoteState>());

  function getRemoteState(peerId: string): RemoteState | undefined {
    return remoteStates.get(peerId);
  }
  function ensureRemoteState(peerId: string, name: string = ""): RemoteState {
    let st = remoteStates.get(peerId);
    if (!st) {
      // local:<...> —— 另一台本机实例(安卓 / Windows 客户端 / 别的浏览器标签页)。
      // 它同样是一个**独立播放端**:本端用遥控方式驱动它(REST 指令),绝不碰本机 Howl。
      const kind: RemoteState["kind"] = peerId.startsWith("local:") ? "local"
        : peerId.startsWith("group:") ? "group"
        : peerId.startsWith("airplay:") ? "airplay"
        : peerId.startsWith("sendspin:") ? "sendspin" : "dlna";
      const raw: RemoteState = {
        peerId,
        kind,
        name: name || (kind === "group" ? gt("player.device.group")
          : kind === "airplay" ? gt("player.device.airplay") : gt("player.device.player")),
        queue: [],
        index: -1,
        isPlaying: false,
        currentTime: 0,
        duration: 0,
        speed: 1,
        playMode: "shuffle" as PlayMode,
        lyrics: [],
        currentLyricLine: "",
        currentLyricIndex: -1,
        pollTimer: null,
        polling: false,
        tickTimer: null,
        lastCastState: "STOPPED",
        lastScrobbledSongId: "",
        lastQueueSyncSongId: "",
        lastQueueRevision: null,
        contentOrigin: null,
        preProbe: null,
        capabilities: [],
      };
      remoteStates.set(peerId, raw);
      // IMPORTANT: reactive Map wraps the value in a proxy on set, so the
      // original `raw` object is NOT the reactive one. Re-fetch the proxy
      // so all subsequent mutations (st.currentTime = ..., st.isPlaying =
      // ...) go through reactivity and the UI actually updates.
      st = remoteStates.get(peerId)!;
    } else if (name && name !== st.name) {
      st.name = name;
    }
    return st;
  }
  function removeRemoteState(peerId: string): void {
    const st = remoteStates.get(peerId);
    if (st?.pollTimer) { clearTimeout(st.pollTimer); st.pollTimer = null; }
    if (st?.tickTimer) { clearInterval(st.tickTimer); st.tickTimer = null; }
    remoteStates.delete(peerId);
  }

  // The currently-active remote peer (the one the UI is bound to, if any).
  // Derived from currentPeerId so there's a single source of truth.
  const activeRemotePeerId = computed(() => (isRemotePeer.value ? currentPeerId.value : ""));
  const activeRemote = computed(() => {
    const id = activeRemotePeerId.value;
    return id ? remoteStates.get(id) : undefined;
  });

  // ==================== 倍速:本机 / 远端统一入口 ====================
  // 出流在 cast 时按倍速一次性编码(atempo),运行中改不了 —— 服务端收到
  // /peers/:id/speed 后会以「当前内容位置 + 新倍速」重投当前曲,进度连续。
  // 本机实例(local:*)由它自己解码,服务端会 400,故 canSetPlaybackRate 关掉控件。
  const canSetPlaybackRate = computed(
    () => !isRemotePeer.value || !currentPeerId.value.startsWith("local:"),
  );

  // ==================== 能力位:按设备声明渲染控件(阶段 5.2c) ====================
  // 语义:能力位缺失 = 未知 → 全支持(保证旧后端/旧插件行为不变);只有服务端
  // 明确声明「没有某能力」时才隐藏/禁用对应控件。绝不按协议名分支。
  const FULL_PLAYER_CAPABILITIES = [
    "play",
    "pause",
    "seek",
    "volume",
    "mute",
    "next_previous",
    "set_members",
    "accurate_time",
    "gapless",
  ];
  const activeCapabilities = computed<string[]>(() => {
    const st = activeRemote.value;
    if (!st || !st.capabilities.length) return FULL_PLAYER_CAPABILITIES;
    return st.capabilities;
  });
  const canSeekRemote = computed(() => activeCapabilities.value.includes("seek"));
  const canVolumeRemote = computed(() => activeCapabilities.value.includes("volume"));
  const canPauseRemote = computed(() => activeCapabilities.value.includes("pause"));
  const canNextPrevRemote = computed(() => activeCapabilities.value.includes("next_previous"));
  /** UI 显示用的倍速:远端态显示远端档位(轮询同步),本机态显示本地档位。 */
  const uiPlaybackRate = computed(() =>
    isRemotePeer.value ? (activeRemote.value?.speed ?? 1) : playbackRate.value,
  );
  function setRemotePlaybackRate(rate: number) {
    const st = activeRemote.value;
    if (!st || st.peerId.startsWith("local:")) return;
    const next = Math.min(2, Math.max(0.75, Number(rate) || 1));
    st.speed = next; // 乐观回写:轮询回来前按钮/下拉先显示新档位
    speedIssuedAt.set(st.peerId, Date.now());
    api.post(peerApi(st.peerId, "/speed"), { speed: next }).catch(() => {});
  }
  /** 统一倍速入口:当前绑定的播放端决定落点(本机解码器 / 远端设备)。 */
  function setPlaybackRate(rate: number) {
    if (isRemotePeer.value) setRemotePlaybackRate(rate);
    else setStudyRate(rate);
  }
  // 歌单自动补齐回执(服务端 /v1/play 后台匹配并把新曲目追加到设备队列后广播)。
  // WEB 端过去是自己 补队列才有 perceptible feedback;投屏路径改由服务端补齐后,
  // 靠这条事件把「补了几首」交还给 UI(见 Playlists/Detail.vue 里的 watch)。
  const playlistAppended = ref<{ playlistId: string; count: number; matched: number; peerId: string; at: number } | null>(null);

  // castActive means "at least one DLNA device is being tracked" (group peers
  // don't count — the 投屏 button/dialog is DLNA-only).
  const castActive = computed(() => {
    for (const pid of remoteStates.keys()) {
      if (pid.startsWith("dlna:")) return true;
    }
    return false;
  });
  const castDeviceName = computed(() => {
    const st = activeRemote.value;
    // local(另一台本机实例)与 dlna 都有可显示的设备名;airplay/group/sendspin 走别的兜底。
    return st && (st.kind === "dlna" || st.kind === "local") ? st.name : "";
  });

  // 预探测状态(当前活跃 peer)。投屏远端读其 RemoteState,本机播放读 localPreProbe
  // —— 服务端现在同样为本机队列跑预探测,提示(含大面积无源)在本机也生效。
  const activePreProbe = computed(() => isRemotePeer.value ? (activeRemote.value?.preProbe ?? null) : localPreProbe.value);
  const activePreProbePeerName = computed(() =>
    isRemotePeer.value ? (activeRemote.value?.name ?? "")
      : (activePreProbe.value ? gt("player.localPeer") : ""));

  // ==================== Unified peer system (rest) ====================
  const peers = ref<any[]>([]);
  // 「按用户级隐藏」集合:该用户不显示在播放器切换弹窗的 peerId(dlna/airplay/group)。
  // 单一数据源——REST /v1/peers、WS peer_snapshot、peer_available 都据此过滤,保证
  // 隐藏后无论哪种来源刷新都不重现(后端 WS 广播是全局未过滤的,必须前端再过滤一次)。
  const hiddenPeers = ref<Set<string>>(new Set());
  // 「按用户级」显示名覆盖:peerId → 该用户自己起的显示名(仅影响本人界面/切换器)。
  const nameOverrides = ref<Record<string, string>>({});
  const currentPeer = computed(() => peers.value.find(p => p.peerId === currentPeerId.value));
  const currentPeerName = computed(() => {
    const p = currentPeer.value;
    if (!p) return isRemotePeer.value ? castDeviceName.value : gt("player.localPeer");
    // 本机实例统一走 peerDisplayName:只有 peerId 与本端一致那台算「本机」,
    // 别的实例显示自己的名字(改名 / 设备名片 / 上报名)。此前这里一律返回「本机」,
    // 于是在 Web 上选中另一台客户端后,控制栏仍显示「本机」——设备身份被谎报。
    if (p.kind === "local") return peerDisplayName(p);
    const suffix = p.kind === "airplay" ? " AirPlay" : p.kind === "group" ? gt("player.groupSuffix") : p.kind === "sendspin" ? " Sendspin" : " DLNA";
    return `${p.name}${suffix}`;
  });
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let peerWs: WebSocket | null = null;
  // peer WS 健壮化在途状态:心跳(保活 + 提供存活证据)、半开看门狗、指数退避重连。
  // 半开连接(TCP 被中间设备丢弃、本端收不到 FIN)不触发 onclose,只靠事件发现不了
  // —— 必须用「多久没收到帧」判死并主动重连,否则遥控会「看着在线、按不动」。
  const PEER_WS_RECONNECT_MIN = 3000;
  const PEER_WS_RECONNECT_MAX = 30000;
  const PEER_WS_PING_INTERVAL_MS = 25_000;
  const PEER_WS_LIVENESS_TIMEOUT_MS = 75_000;
  let peerWsPingTimer: ReturnType<typeof setInterval> | null = null;
  let peerWsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let peerWsLastMsgAt = 0;
  let peerWsReconnectDelay = PEER_WS_RECONNECT_MIN;

  // ==================== UI-routed computed properties ====================
  // These pick the active state machine based on currentPeerId. For remote
  // peers (dlna / group), they read from the active peer's RemoteState. The
  // UI (MainLayout) binds to these, so it automatically shows/controls the
  // right target when the user switches peers.
  const queue = computed(() => isRemotePeer.value ? (activeRemote.value?.queue ?? []) : localQueue.value);
  const currentIndex = computed(() => isRemotePeer.value ? (activeRemote.value?.index ?? -1) : localIndex.value);
  const isPlaying = computed(() => isRemotePeer.value ? (activeRemote.value?.isPlaying ?? false) : localIsPlaying.value);
  const currentTime = computed(() => isRemotePeer.value ? (activeRemote.value?.currentTime ?? 0) : localCurrentTime.value);
  const duration = computed(() => isRemotePeer.value ? (activeRemote.value?.duration ?? 0) : localDuration.value);
  const playMode = computed(() => isRemotePeer.value ? (activeRemote.value?.playMode ?? "shuffle") : localPlayMode.value);
  const lyrics = computed(() => isRemotePeer.value ? (activeRemote.value?.lyrics ?? []) : localLyrics.value);
  const currentLyricLine = computed(() => isRemotePeer.value ? (activeRemote.value?.currentLyricLine ?? "") : localCurrentLyricLine.value);
  const currentLyricIndex = computed(() => isRemotePeer.value ? (activeRemote.value?.currentLyricIndex ?? -1) : localCurrentLyricIndex.value);

  const currentSong = computed(() => {
    const q = queue.value;
    const idx = currentIndex.value;
    if (idx >= 0 && idx < q.length) return q[idx];
    return null;
  });
  // 钳位 0..100：换歌瞬间旧位置/新时长的比值可能 >100，直接喂给 el-slider 会被它钳成
  // 100 并回吐 input 事件 → 触发 seekPercent(100) → 从曲尾重拉（见 progressPercent 注释）。
  const progress = computed(() => progressPercent(currentTime.value, duration.value));

  // 播放源 URL:远程歌(带 streamUrl)直接用它(需补 token),否则走后端 /rest/stream?id=。
  // timeOffsetSec > 0 时追加 `timeOffset`(0.1s 粒度)让服务端 ffmpeg 从该位置起出流(P2-4)。
  function getStreamUrl(song: Song, timeOffsetSec = 0): string {
    // 2026-12-10（B 方案收窄）：本机流必须**自报身份**。服务端 `resolveRequestAf`
    // 拿 peerId 才能查到「本机输出采样率」与 per-player 配置；URL 里不带就等于让
    // 面板配置永远落缺省值（收窄到 local 之后，这里是那条配置唯一的生效入口）。
    // 鉴权:2027-01-01 起会话凭据是 HttpOnly cookie(<audio> 同源请求自动携带),
    // URL 不再拼接 ?token=。
    const peer = encodeURIComponent(localPeerId.value);
    const base = song.streamUrl
      ? `${song.streamUrl}${song.streamUrl.includes("?") ? "&" : "?"}peerId=${peer}`
      : `/rest/stream?id=${song.id}&peerId=${peer}`;
    return withTimeOffset(base, timeOffsetSec);
  }
  function getCoverUrl(id: string | undefined) { return coverUrl(id, 300); }

  // Build a backend peer API path for a remote peer (dlna:<id> or group:<id>).
  // The backend routes both kinds through the same unified queue controller
  // and transport layer, so one path shape serves both.
  function peerApi(peerId: string, suffix: string): string {
    return `/rest/api/v1/peers/${encodeURIComponent(peerId)}${suffix}`;
  }

  // ==================== Local playback (本机) ====================

  function localEntryKeysOf(items: Song[]): string[] {
    return queueEntryKeys((items || []).map((s: any) => ({ ...s, songId: s.songId ?? s.id })));
  }

  /** 显式增量队列接口(阶段 5):按 entryKey 做 add/remove/reorder/jump;失败返回 null 由调用方回退整队同步。 */
  async function incrementalLocalQueueOp(op: "add" | "remove" | "reorder" | "jump", payload: Record<string, any>): Promise<any | null> {
    const pid = localPeerId.value;
    if (!pid || !useAuthStore().userId) return null;
    try {
      const res = await api.post(`/rest/api/v1/peers/${encodeURIComponent(pid)}/queue/incremental`, { op, ...payload });
      const d: any = res?.data ?? res;
      if (!d?.success) return null;
      if (Array.isArray(d.shuffleOrder)) {
        const order = d.shuffleOrder.filter((x: any) => Number.isInteger(x)) as number[];
        shuffleOrder = order.slice();
        shufflePos = Number.isInteger(d.shufflePos) ? d.shufflePos : -1;
        shuffleLen = order.length;
        srvShuffleOrder = order.slice();
        srvShufflePos = shufflePos;
      }
      if (Array.isArray(d.entryKeys)) {
        d.entryKeys.forEach((k: string, i: number) => { if (localQueue.value[i]) (localQueue.value[i] as any).entryKey = k; });
      }
      return d;
    } catch {
      return null;
    }
  }

  function localPlaySong(song: Song) {
    const idx = localQueue.value.findIndex(s => s.id === song.id);
    if (idx >= 0) {
      // 用传入的最新对象覆盖队列条目:恢复队列里同 id 的远程歌可能缺 streamUrl(后端
      // 只存 songId),点播放时必须以当前对象为准,否则 Howl 无 format 直接播放失败。
      localQueue.value[idx] = song;
      localIndex.value = idx;
    } else {
      localQueue.value.push(song);
      localIndex.value = localQueue.value.length - 1;
    }
    startLocalPlayback();
    // 随机模式下跳播改走增量接口(只定位游标,不重洗剩余序列);旧服务端/失败回退本地锚点重建。
    if (localPlayMode.value === "shuffle") {
      const key = localEntryKeysOf(localQueue.value)[localIndex.value];
      void incrementalLocalQueueOp("jump", { entryKey: key }).then((d) => {
        if (!d) {
          rebuildShuffle({ keepCurrent: true });
          syncLocalQueueToBackend();
        }
      });
    }
  }

  function localAddToQueue(song: Song) {
    if (localQueue.value.findIndex(s => s.id === song.id) >= 0) return;
    localQueue.value.push(song);
    void incrementalLocalQueueOp("add", { items: [songToQueueItem(song)] }).then((d) => {
      if (!d) syncLocalQueueToBackend();
    });
  }

  function localPlayQueue(songs: Song[], index: number = 0) {
    localQueue.value = [...songs];
    // 取消客户端预洗/随机起点:顺序由服务端队列权威给出;若当前处于 shuffle,
    // 后续由 playShuffledPlaylist(服务端 head)或回退路径(锚点重建)接管。
    localIndex.value = Math.max(0, Math.min(index, Math.max(0, songs.length - 1)));
    if (localPlayMode.value === "shuffle" && songs.length > 1) rebuildShuffle({ keepCurrent: true });
    startLocalPlayback();
    syncLocalQueueToBackend();
  }

  /** 歌单洗牌起播(阶段 6):不预洗,交服务端按逻辑 playlistId + 窗口生成权威序列;
   *  入队后等待/采用服务端序列头曲;投屏走 /v1/play 主通道,旧服务端回退本地双路径。 */
  async function playShuffledPlaylist(id: string, songs: Song[]): Promise<number> {
    if (!songs.length) return 0;
    if (isRemotePeer.value && activeRemote.value) {
      setContentOrigin("playlist", id, { playMode: "shuffle" });
      castPlayQueue(activeRemote.value, songs, 0);
      return songs.length;
    }
    const pid = localPeerId.value;
    const uid = useAuthStore().userId;
    localQueue.value = [...songs];
    localIndex.value = 0;
    localPlayMode.value = "shuffle";
    if (pid && uid) {
      try {
        // songId 留空(不序列化):整列随机由服务端 buildOrder 选 head 起播,不锚定首曲。
        const res: any = await api.post("/rest/api/v1/play", { peerId: pid, type: "playlist", id: id, songId: undefined, playMode: "shuffle" });
        const data: any = res?.data ?? res;
        if (data?.success && Array.isArray(data?.shuffleOrder) && data.shuffleOrder.length === songs.length) {
          // 拉取服务端快照对齐 entryKey/当前曲(权威条目序与 tracks 一致)。
          let snap: any = null;
          try {
            const sres: any = await api.get(`/rest/api/v1/peers/${encodeURIComponent(pid)}/queue`);
            snap = sres?.data ?? sres;
          } catch { snap = null; }
          if (snap && Array.isArray(snap.items) && snap.items.length === songs.length) {
            snap.items.forEach((it: any, i: number) => { if (it?.entryKey && localQueue.value[i]) (localQueue.value[i] as any).entryKey = it.entryKey; });
          }
          const order = data.shuffleOrder.filter((x: any) => Number.isInteger(x)) as number[];
          const curIdx = Number.isInteger(snap?.currentIndex) ? snap.currentIndex : 0;
          localIndex.value = curIdx >= 0 && curIdx < songs.length ? curIdx : 0;
          shuffleOrder = order.slice();
          shufflePos = Number.isInteger(data.shufflePos) ? data.shufflePos : 0;
          shuffleLen = songs.length;
          srvShuffleOrder = order.slice();
          srvShufflePos = shufflePos;
          startLocalPlayback();
          scheduleNextPrefetch();
          return songs.length;
        }
      } catch { /* 旧服务端/失败 → 回退双路径 */ }
    }
    // 回退:旧服务端(全局默认窗口/无服务端序列)按当前曲锚点钉头,本地重建序列。
    localQueue.value = [...songs];
    localIndex.value = 0;
    rebuildShuffle({ keepCurrent: true });
    startLocalPlayback();
    syncLocalQueueToBackend();
    return songs.length;
  }

  // Push the current local queue + index + play mode to the backend's
  // local_queues store (peerId = local:<userId>). Called after every queue
  // mutation so reopening the tab restores the exact state. Best-effort.
  function syncLocalQueueToBackend(): void {
    const pid = localPeerId.value;
    if (!pid || !useAuthStore().userId) return;
    const items = localQueue.value.map(songToQueueItem);
    // 整队替换 → 服务端会重建洗牌序列(当前曲钉在序列头),本地镜像作废。
    invalidateServerShuffle();
    api.post(`/rest/api/v1/peers/${encodeURIComponent(pid)}/queue/play`, {
      items,
      startIndex: localIndex.value >= 0 ? localIndex.value : 0,
    }).catch(() => {});
    api.post(`/rest/api/v1/peers/${encodeURIComponent(pid)}/play-mode`, {
      mode: localPlayMode.value,
    }).catch(() => {});
    scheduleNextPrefetch();
  }

  async function startLocalPlayback(opts?: { timeOffsetSec?: number; autoplay?: boolean }) {
    // P2-4：拖动 seek 带 timeOffset 重拉；换歌 / 正常起播为 0。offset>0 表示这是
    // 「同一首的 seek 重建」，据此避免重复 scrobble（详见 onplay 内注释）。
    const offset = Math.max(0, Math.round((opts?.timeOffsetSec ?? 0) * 10) / 10);
    const autoplay = opts?.autoplay !== false;
    // 换歌 / 拖动重建前,先把上一首学习音频的进度落库(seek 重建进度仍按新流位置计算)。
    reportStudyProgress(true);
    studyReportAt = 0;
    if (localSeekTimer) { clearTimeout(localSeekTimer); localSeekTimer = null; }
    localSeekActive = false; // 重建开始：手指值已落地，后续由 timer 按新流位置推进
    localStreamOffset.value = offset;
    // 换歌/重建即把显示位置复位到新流起点（offset）：否则 localCurrentTime 仍保留上一首的
    // 旧位置，配合下面播种的新曲时长会让 progress >100 → el-slider 回吐 input(100) →
    // seekPercent(100) → 从曲尾重拉、播 0.5s 就跳下一首（2026-12-17 240 实测）。
    localCurrentTime.value = offset;
    if (howl) { howl.unload(); howl = null; }
    // 换歌/重建：复位无进展看门狗，避免上一首的停滞计时串到新流。
    Object.assign(webStall, newStallState());
    if (localPrefetchBlobUrl) { try { URL.revokeObjectURL(localPrefetchBlobUrl); } catch {} localPrefetchBlobUrl = null; }
    const song = localQueue.value[localIndex.value];
    if (!song) { localHowlSong = null; reportLocalStatusNow(); return; }
    localHowlSong = song;
    loadLocalLyrics(song);
    // 时长播种（S5）：管道流无 Content-Length，howl.duration() 在首包前是
    // NaN/0/Infinity —— 先用库内时长（秒）播种，进度条分母/拖动映射从第一帧就是对的；
    // 库内无时长（<=0）才允许 howl 回写（见 syncDuration）。
    if (song.duration > 0) localDuration.value = song.duration;
    // 远程歌(/rest/stream-remote)格式恒为 mp3:该路由固定按 mp3 320 出流(P2-7)。
    // 曾经这里发一次 `Range: bytes=0-0` 探测上游 Content-Type —— 出流改管道后那条
    // GET 会拉起一个 ffmpeg 转码槽而 body 被丢着不读(常驻烧槽),且输出格式已由
    // 服务端定死,探测不再有任何信息量,故整段删除(frontend 侧契约见后端路由注释)。
    const fmt = isRemoteSong(song) ? "mp3" : (song.suffix || "").toLowerCase();
    // seek 重拉后 howl.duration() 返回「剩余时长」，加回 offset 才是全曲时长（P2-4）。
    // 管道流首包前 duration 可能是 NaN/0/Infinity（S5）：非有限正数一律不覆盖；
    // 库内已有时长（播种）时也不覆盖 —— howl 的值在实时流上不可靠，只做无时长兜底。
    const syncDuration = () => {
      const raw = howl?.duration() || 0;
      if (!Number.isFinite(raw) || raw <= 0) return;
      if (song.duration > 0) return;
      localDuration.value = toLogicalPosition(raw, offset);
    };
    // 下一首预取完成 → 直接用 blob 起播（瞬时开始，不再走网络）。seek 重建(offset>0)
    // 不吃预取：那份 blob 是从头开始的整曲，留着只占内存，释放后交给下面的重新预取。
    let playSrc = getStreamUrl(song, offset);
    if (offset === 0) {
      const pre = takePrefetched(song.id);
      if (pre) { localPrefetchBlobUrl = pre; playSrc = pre; }
    } else {
      resetPrefetch();
    }
    howl = new Howl({
      src: [playSrc],
      format: fmt ? [fmt] : [],
      volume: volume.value,
      html5: true,
      onplay: () => {
        localIsPlaying.value = true;
        syncDuration();
        startLocalProgressTimer();
        reportLocalStatusNow();
        // 远程歌(未入库)不 scrobble:后端按 songId 写播放记录,remote: 伪 id 会外键报错。
        // 学习音频也不写音乐历史(进度走 study_progress),避免污染「播放历史」与推荐。
        // offset>0 是 seek 重建（同一首），不重复上报（换歌时 offset=0 照常上报）。
        if (!song.streamUrl && song.kind !== "study" && offset === 0) api.get(`/rest/scrobble?id=${song.id}`).catch(() => {});
      },
      onpause: () => { localIsPlaying.value = false; stopLocalProgressTimer(); reportStudyProgress(true); reportLocalStatusNow(); },
      onend: () => { localNext(); },
      onload: syncDuration,
      onloaderror: () => { localHandlePlaybackError(song.id); },
      onplayerror: () => { localHandlePlaybackError(song.id); },
    });
    // 倍速:统一走 applyPlaybackRate(Howler 内部 rate + 原生节点),不要用 howl.rate()。
    // 见 applyPlaybackRate 注释:howl.rate() 会破坏管道流的 ended,只写节点又会被
    // Howler 的 play() 重置回 1。
    applyPlaybackRate();
    // playHtml5 在每次 play() 时会先按 sound._rate 写节点,再 emit play ——
    // 这里再补一次兜底(节点重建 / 暂停恢复都覆盖到)。
    howl.on("play", applyPlaybackRate);
    if (!autoplay) {
      // 暂停态下拖动：只重建流、不自动播（管道有背压，不会空跑），保持暂停外观。
      localIsPlaying.value = false;
      localCurrentTime.value = toLogicalPosition(0, offset);
      reportLocalStatusNow();
      return;
    }
    howl.play();
    // 乐观置位:点击播放后立即让按钮显示"暂停",不再单纯依赖浏览器 onplay 事件。
    // html5 自动播放策略下 onplay 偶发迟到/丢失,会导致"在播但按钮仍是播放"的偶发 bug;
    // 后续由 onplay/onpause 与进度轮询(howl.playing())共同校正状态。
    localIsPlaying.value = true;
    startLocalProgressTimer();
    autoshowQueue();
    // 播放不阻塞:预探测接下来可能播放的外部音源,提前确认可用/换源/跳过。
    probeUpcoming();
    // 当前曲已在播 → 立刻开始把下一首整曲拉到本地，切歌时 0 等待。
    scheduleNextPrefetch();
    reportLocalStatusNow();
  }

  // Auto-skip when a song can't be fetched/played (e.g. no stream available on
  // any source). No stop threshold: unplayable songs skip infinitely — each retry
  // re-attempts for real (server-side source switch heals stale links), and an
  // ordered queue naturally drains to the end.
  function localHandlePlaybackError(songId: string) {
    try { howl?.unload(); } catch {}
    howl = null;
    localHowlSong = null;
    console.warn(`[player] Playback failed songId=${songId}, auto-skipping`);
    localNext();
  }

  async function loadLocalLyrics(song: Song) {
    localLyrics.value = [];
    localCurrentLyricLine.value = "";
    localCurrentLyricIndex.value = -1;
    try {
      // 远程歌(未入库,id 为 remote:<provider>:<source>:<rid>)后端无 DB 行,歌词由
      // 后端按流地址走在线 lyricProvider 拉取,需把曲目字段一并带上;本地歌曲忽略多余参数。
      const params: Record<string, string> = { id: song.id, f: "json" };
      if (isRemoteSong(song)) {
        if (song.title) params.title = song.title;
        if (song.artist) params.artist = song.artist;
        if (song.album) params.album = song.album;
        if (song.duration) params.duration = String(song.duration);
        if (song.coverArt) params.cover = song.coverArt;
      }
      const res = await api.get(`/rest/getLyricsBySongId`, { params });
      const structured = res.data["subsonic-response"]?.lyricsList?.structuredLyrics || [];
      const first = structured.find((l: any) => l.synced) || structured[0];
      if (!first || !first.line) return;
      localLyrics.value = first.line
        .filter((l: any) => l.start !== undefined && l.start !== null)
        .map((l: any) => ({ time: Number(l.start) / 1000, text: l.value }))
        .sort((a: LyricLine, b: LyricLine) => a.time - b.time);
      // 新歌词:游标重置到首行,避免旧游标残留导致越界/错误行。
      lyricCursor = 0;
    } catch { localLyrics.value = []; }
  }

  let lyricCursor = 0; // 歌词行游标(正常播放单调前进,seek 回退时回扫),避免每帧从头线性扫描
  function updateLocalLyric() {
    if (localLyrics.value.length === 0) { lyricCursor = 0; localCurrentLyricLine.value = ""; localCurrentLyricIndex.value = -1; return; }
    const t = localCurrentTime.value;
    const n = localLyrics.value.length;
    let idx = lyricCursor;
    // 前进:从游标向后找最后 time<=t 的行(时间单调,游标不回头 → 摊销 O(1))
    while (idx + 1 < n && localLyrics.value[idx + 1].time <= t) idx++;
    // 后退:seek/拖动回退时回到正确行
    while (idx > 0 && localLyrics.value[idx].time > t) idx--;
    lyricCursor = idx;
    if (idx !== localCurrentLyricIndex.value) {
      localCurrentLyricIndex.value = idx;
      localCurrentLyricLine.value = idx >= 0 ? localLyrics.value[idx].text : "";
    }
  }

  function localTogglePlay() {
    if (!howl) {
      // 刷新/重开标签页后队列会从服务端恢复,但恢复流程刻意不建 Howl(不自动续播)。
      // 旧实现在这里直接 return → 恢复队列后播放键点不动。有当前曲就按「起播」处理。
      if (localQueue.value.length > 0 && localIndex.value >= 0) startLocalPlayback();
      return;
    }
    if (localIsPlaying.value) {
      howl.pause();
      localIsPlaying.value = false;
      // 加载中(Howler 尚未 canplaythrough)时 pause() 只是入队、不会立刻发 pause 事件，
      // 这里主动停表并复位看门狗，避免用户已暂停却还在计时并误跳下一首。
      stopLocalProgressTimer();
      Object.assign(webStall, newStallState());
      // 暂停时释放客户端预取 Blob/在途请求；恢复播放时再按服务端准备状态重排。
      resetPrefetch();
      reportLocalStatusNow();
    } else {
      howl.play();
      localIsPlaying.value = true; // 乐观置位,避免 onplay 丢失导致按钮不切换
      Object.assign(webStall, newStallState());
      startLocalProgressTimer();
      probeUpcoming();
      scheduleNextPrefetch();
      reportLocalStatusNow();
    }
  }

  // ===== 播放前外部音源预探测(服务端裁决)=====
  //
  // 前端无法预知哪些歌是外部音源(Song 无 url 字段),故把「接下来可能播放的 3 首」
  // 的 songId 上报服务端取判定。服务端对本地歌曲零开销直返 playable,对 web 歌曲
  // 走 `ensurePlayableStream`(Range 探测 + 自动换源写回 DB),返回**四态判定**:
  //   playable / unplayable / transient / unknown
  //
  // 判定即「服务端预探测」的成果(与投屏链路共用同一份缓存与判据)。本机播放的
  // 跳过决策按服务端判定执行:**只在 unplayable 时预跳**;transient(网络抖动)与
  // unknown(未探过)一律照常播放,由播放失败兜底无限跳。
  const probeCache = new Map<string, ProbeVerdict>(); // songId -> 服务端判定(session 内)
  let probing = false;
  const PROBE_WINDOW = 3;

  /** 服务端已明确判定「不可播」→ 允许预跳。transient/unknown 绝不预跳。 */
  function isKnownUnplayableIdx(idx: number): boolean {
    const s = localQueue.value[idx];
    return !!s && probeCache.get(s.id) === "unplayable";
  }

  async function probeUpcoming() {
    if (probing || localQueue.value.length === 0) return;
    const n = localQueue.value.length;
    const cands: string[] = [];
    // 候选选择：实际下一首（第一候选）即便已判过 playable 也要带上 —— 服务端 prepare 按
    // 候选顺序只预取前 lookahead 首，若把它跳过就会把预取额度浪费在更后面的歌上。
    // 已判 unplayable 的跳过（推进时会预跳它，不该占预取额度）。
    // 远程歌(带 streamUrl)跳过预探测:后端 probe 按 DB songId 判可用性,远程歌
    // 无 DB 行会被误判不可播;其可用性由播放时的失败兜底(跳过/换源)处理。
    const pickCandidate = (idx: number, first: boolean): boolean => {
      const s = localQueue.value[idx];
      if (!s || s.streamUrl || idx === localIndex.value) return false;
      const v = probeCache.get(s.id);
      if (v === "unplayable") return false;
      if (v && !first) return false;
      if (cands.includes(s.id)) return false;
      cands.push(s.id);
      return true;
    };
    if (localPlayMode.value === "shuffle") {
      // 随机模式:优先沿**服务端权威序列**取接下来 3 首(精确命中实际播放顺序)。
      // 序列不可用时先拉一次(这里是异步路径,不阻塞播放),再回退本地洗牌序。
      if (!serverShuffleUsable()) await refreshServerShuffle();
      let used = 0;
      const order = serverShuffleUsable() ? (srvShuffleOrder as number[]) : null;
      if (order) {
        let pos = srvShufflePos;
        if (pos < 0 || pos >= order.length || order[pos] !== localIndex.value) {
          pos = order.indexOf(localIndex.value);
        }
        if (pos >= 0) {
          for (let i = pos + 1; i < order.length && used < PROBE_WINDOW; i++) {
            if (pickCandidate(order[i], used === 0)) used++;
          }
        }
      } else {
        ensureShuffleReady();
        for (let i = shufflePos + 1; i < shuffleOrder.length && used < PROBE_WINDOW; i++) {
          if (pickCandidate(shuffleOrder[i], used === 0)) used++;
        }
      }
      // 序列剩余不足 3 首:为下一轮洗牌补随机未探测候选(渐进预热)。
      for (let tries = 0; tries < n && used < PROBE_WINDOW; tries++) {
        const idx = Math.floor(Math.random() * n);
        const s = localQueue.value[idx];
        if (s && !s.streamUrl && !probeCache.has(s.id) && idx !== localIndex.value && !cands.includes(s.id)) {
          cands.push(s.id);
          used++;
        }
      }
    } else {
      let used = 0;
      for (let i = 1; i <= PROBE_WINDOW; i++) {
        const idx = localIndex.value + i;
        if (idx < n) {
          if (pickCandidate(idx, used === 0)) used++;
        } else if (localPlayMode.value === "all") {
          const wrap = idx % n;
          if (wrap !== localIndex.value && pickCandidate(wrap, used === 0)) used++;
        }
      }
    }
    if (!cands.length) return;
    probing = true;
    try {
      // 全局 axios 超时 6s 小于探测本身(probe 12s + 换源预算 15s)：不放大会在换源时
      // 被前端掐断，探测结论永远拿不到（probeCache 一直是空，预跳/换源缓存失效）。
      const res = await api.post("/rest/api/v1/stream/probe", {
        songIds: cands,
        peerId: localPeerId.value || undefined,
        prepare: true,
      }, { timeout: 30000 });
      const results = res.data?.results || [];
      for (const r of results) {
        const verdict: ProbeVerdict = (r.verdict as ProbeVerdict) || (r.ok ? "playable" : "unknown");
        // 只固化「确定」的两态;transient/unknown 不写缓存 → 下次推进仍会重问,
        // 网络恢复后自动复活(与后端 TTL 语义一致)。
        if (verdict === "playable" || verdict === "unplayable") probeCache.set(r.songId, verdict);
        if (verdict === "unplayable") {
          console.warn(`[player] Pre-probe unplayable → skip: ${r.songId} (${r.reason || "no available source"})`);
        }
      }
    } catch {
      // 探测失败不阻塞播放:交给播放时的失败兜底(换源/跳过)。
    } finally {
      probing = false;
    }
  }

  // ===== 洗牌序(随机播放 = 一轮内不重复的洗牌序列) =====
  // 主流播放器标准随机语义:开始播放时把队列打乱成固定顺序(shuffleOrder,存队列
  // index),「下一首」= 序列中下一首,播完一轮重新洗牌。相比「每次切歌即时随机」,
  // 洗牌序让预探测窗口精确命中真正要播的歌,且不会「刚播完的又马上回来」。
  // 队列增删(长度变化)时惰性重建。
  let shuffleOrder: number[] = [];
  let shufflePos = -1;
  let shuffleLen = -1;

  function rebuildShuffle(opts?: { keepCurrent?: boolean }) {
    const n = localQueue.value.length;
    const idxs: number[] = [];
    for (let i = 0; i < n; i++) {
      const s = localQueue.value[i];
      if (!s) continue;
      if (opts?.keepCurrent && i === localIndex.value) { idxs.unshift(i); continue; } // 当前曲固定序列头
      idxs.push(i);
    }
    // Fisher-Yates(不动头部当前曲)
    for (let i = 1; i < idxs.length; i++) {
      const j = 1 + Math.floor(Math.random() * i);
      [idxs[i], idxs[j]] = [idxs[j], idxs[i]];
    }
    shuffleOrder = idxs;
    // keepCurrent:当前曲在新序列头(pos=0),"上一首"可沿序列回退;
    // 否则下一首从序列头开始。
    shufflePos = opts?.keepCurrent && localIndex.value >= 0 ? 0 : -1;
    shuffleLen = n;
  }

  // 队列增删后序列失效:长度与生成时不符 → 重建(保留当前曲)。
  function ensureShuffleReady() {
    if (shuffleLen !== localQueue.value.length) rebuildShuffle({ keepCurrent: true });
  }

  /** 顺序/all 推进时越过「服务端已判定不可播」的歌,返回实际落点下标。
   *  绕一圈仍全是死源 → 原地返回(不静默空转,交播放失败兜底)。 */
  function skipKnownUnplayableOrder(from: number): number {
    const n = localQueue.value.length;
    if (n === 0 || from < 0 || from >= n) return from;
    const wrap = localPlayMode.value === "all";
    let idx = from;
    for (let steps = 0; steps < n; steps++) {
      if (!isKnownUnplayableIdx(idx)) return idx;
      idx++;
      if (idx >= n) {
        if (!wrap) return from; // 不绕回:到头即止
        idx = 0;
      }
    }
    return from; // 一圈全死 → 保持原样
  }

  // ===== 服务端权威洗牌序列(2026-09-12 补齐 SPEC) =====
  // 洗牌序列唯一权威在服务端(与投屏/客户端同一套):本机随机也读
  // /v1/peers/:id/queue/shuffle 并沿序列推进,这样服务端预探测窗口才能精确
  // 覆盖「接下来真正会播的歌」。拿不到(离线/未注册)→ 回退本地洗牌,语义不变。
  let srvShuffleOrder: number[] | null = null;
  let srvShufflePos = -1;
  let srvShuffleFetching = false;

  /** 缓存的服务端序列是否可直接使用(长度须与当前本机队列一致)。 */
  function serverShuffleUsable(): boolean {
    return !!srvShuffleOrder && srvShuffleOrder.length === localQueue.value.length;
  }

  /** 队列整体替换后旧序列作废(服务端也会重建),下一次推进重新拉取。 */
  function invalidateServerShuffle(): void {
    srvShuffleOrder = null;
    srvShufflePos = -1;
  }

  async function refreshServerShuffle(opts?: { reshuffle?: boolean }): Promise<boolean> {
    const pid = localPeerId.value;
    if (!pid || !useAuthStore().userId) return false;
    if (srvShuffleFetching) return serverShuffleUsable();
    srvShuffleFetching = true;
    try {
      const base = `/rest/api/v1/peers/${encodeURIComponent(pid)}/queue`;
      const res: any = opts?.reshuffle
        ? await api.post(`${base}/reshuffle`)
        : await api.get(`${base}/shuffle`);
      const data: any = res?.data ?? res;
      const raw = data?.shuffleOrder;
      const order = Array.isArray(raw)
        ? raw.filter((x: any) => Number.isInteger(x)).map((x: any) => x as number)
        : null;
      if (!order || order.length === 0) { invalidateServerShuffle(); return false; }
      srvShuffleOrder = order;
      const p = Number(data?.shufflePos);
      srvShufflePos = Number.isInteger(p) ? p : -1;
      return true;
    } catch {
      // 离线/未注册:清缓存,回退本地洗牌。
      invalidateServerShuffle();
      return false;
    } finally {
      srvShuffleFetching = false;
    }
  }

  /** 沿服务端序列取下一首(越过已知死链)。拿不到/序列走到尾 → null(调用方回退本地)。 */
  function pickServerShuffleNext(): number | null {
    if (!serverShuffleUsable()) { void refreshServerShuffle(); return null; }
    const order = srvShuffleOrder as number[];
    const n = localQueue.value.length;
    let pos = srvShufflePos;
    if (pos < 0 || pos >= order.length || order[pos] !== localIndex.value) {
      pos = order.indexOf(localIndex.value);
    }
    if (pos < 0) return null;
    let p = pos + 1;
    if (p >= order.length) {
      // 序列尾:异步重洗,本次先回退本地洗牌(下次推进即吃到新序列)。
      void refreshServerShuffle({ reshuffle: true });
      return null;
    }
    let guard = 0;
    while (p < order.length && isKnownUnplayableIdx(order[p]) && guard++ < order.length) p++;
    if (p >= order.length) { void refreshServerShuffle({ reshuffle: true }); return null; }
    srvShufflePos = p;
    const idx = order[p];
    return idx >= 0 && idx < n ? idx : null;
  }

  // ===== 下一首预取（详见 utils/nextPrefetch.ts 顶部说明）=====
  //
  // 只读地算「下一首」：与 localNext 同序，但不改任何指针、不触发重洗/刷新服务端序列。
  // 序列尾（shuffle/order 到底）返回 null —— 此时下一首取决于「重洗/停止」，
  // 提前拉没有意义（重洗序列由 localNext 当场决定）。
  function peekNextIndex(): number | null {
    const n = localQueue.value.length;
    if (n === 0 || localIndex.value < 0) return null;
    if (localPlayMode.value === "one") return localIndex.value;
    if (localPlayMode.value === "shuffle") {
      if (serverShuffleUsable()) {
        const order = srvShuffleOrder as number[];
        let pos = srvShufflePos;
        if (pos < 0 || pos >= order.length || order[pos] !== localIndex.value) {
          pos = order.indexOf(localIndex.value);
        }
        if (pos < 0) return null;
        for (let p = pos + 1; p < order.length; p++) {
          if (!isKnownUnplayableIdx(order[p])) return order[p];
        }
        return null;
      }
      ensureShuffleReady();
      for (let p = shufflePos + 1; p < shuffleOrder.length; p++) {
        if (!isKnownUnplayableIdx(shuffleOrder[p])) return shuffleOrder[p];
      }
      return null;
    }
    const nextIdx = localIndex.value < n - 1 ? localIndex.value + 1
      : localPlayMode.value === "all" ? 0 : -1;
    return nextIdx >= 0 ? nextIdx : null;
  }

  // 安排「下一首」预取：只在本机播放中、且没有切到其它播放端（流转/投屏）时做。
  // 远程歌（带 streamUrl）与已判 unplayable 的歌直接跳过，省带宽也省服务端转码槽。
  function scheduleNextPrefetch(): void {
    if (!prefetchEnabled() || isRemotePeer.value || !localIsPlaying.value) return;
    const idx = peekNextIndex();
    if (idx === null || idx === localIndex.value) return; // one 模式重播当前曲：不预取
    const song = localQueue.value[idx];
    if (!song || song.streamUrl) return;
    if (probeCache.get(song.id) === "unplayable") return;
    const nav = typeof navigator !== "undefined" ? (navigator as any) : null;
    if (nav?.connection?.saveData) return; // 省流量模式：不提前拉
    const url = getStreamUrl(song, 0);
    // 必须带 prefetch=1：服务端据此跳过播放历史记录、走预取槽，避免被当成正常播放。
    const prefetchUrl = url.includes("prefetch=1") ? url : `${url}${url.includes("?") ? "&" : "?"}prefetch=1`;
    prefetchNext(song.id, prefetchUrl);
  }

  function localNext() {
    if (localQueue.value.length === 0) return;
    if (localPlayMode.value === "one") { startLocalPlayback(); syncLocalIndex(); return; }
    if (localPlayMode.value === "shuffle") {
      // 服务端权威序列优先;拿不到(离线/未注册/序列换版中)才回退本地洗牌。
      const srvIdx = pickServerShuffleNext();
      if (srvIdx !== null) {
        localIndex.value = srvIdx;
        startLocalPlayback();
        syncLocalIndex();
        return;
      }
      ensureShuffleReady();
      if (shufflePos + 1 >= shuffleOrder.length) {
        // 一轮播完(或序列为空):重新洗牌(当前曲入新序列头),从其后继续
        rebuildShuffle({ keepCurrent: true });
        if (shuffleOrder.length === 0) return;
        shufflePos = 0;
        if (shuffleOrder.length > 1) shufflePos++; // 第 2 位,避开当前曲(不立刻重播)
      } else {
        shufflePos++;
      }
      // 服务端判定不可播 → 沿序列继续前进(不改序列语义,只移动指针);
      // 一轮到底仍不可播则停在下一首,交播放失败兜底。
      for (let guard = 0; guard < shuffleOrder.length && isKnownUnplayableIdx(shuffleOrder[shufflePos]); guard++) {
        if (shufflePos + 1 >= shuffleOrder.length) break;
        shufflePos++;
      }
      localIndex.value = shuffleOrder[shufflePos];
      startLocalPlayback();
      syncLocalIndex();
      return;
    }
    const nextIdx = localIndex.value < localQueue.value.length - 1 ? localIndex.value + 1
      : localPlayMode.value === "all" ? 0 : -1;
    if (nextIdx < 0) { localIsPlaying.value = false; syncLocalIndex(); reportLocalStatusNow(); return; }
    // 服务端裁决:排在后面且判定不可播的,推进时直接越过(仍有失败兜底)。
    localIndex.value = skipKnownUnplayableOrder(nextIdx);
    startLocalPlayback();
    syncLocalIndex();
  }

  function localPrev() {
    if (localQueue.value.length === 0) return;
    // 上一首始终切歌:不做「进度>3s 先回到当前曲开头」的常规播放器行为——用户
    // 要求点上一首就是跳转,不重播当前曲。
    if (localPlayMode.value === "shuffle") {
      // 随机模式优先沿服务端权威序列回退（与 localNext 同一套），避免只推进了
      // srvShufflePos 而本地 shufflePos 停在旧位置导致「上一首」原地不动。
      if (serverShuffleUsable()) {
        const order = srvShuffleOrder as number[];
        let pos = srvShufflePos;
        if (pos < 0 || pos >= order.length || order[pos] !== localIndex.value) {
          pos = order.indexOf(localIndex.value);
        }
        if (pos > 0) {
          srvShufflePos = pos - 1;
          localIndex.value = order[srvShufflePos];
          shuffleOrder = order.slice();
          shufflePos = srvShufflePos;
          shuffleLen = order.length;
        }
        startLocalPlayback();
        syncLocalIndex();
        return;
      }
      ensureShuffleReady();
      if (shufflePos > 0) {
        shufflePos--;
        localIndex.value = shuffleOrder[shufflePos];
      }
      // 已在序列头部:不绕回,保持当前曲
      startLocalPlayback();
      syncLocalIndex();
      return;
    }
    if (localIndex.value > 0) localIndex.value--;
    else if (localPlayMode.value === "all") localIndex.value = localQueue.value.length - 1;
    startLocalPlayback();
    syncLocalIndex();
  }

  function syncLocalIndex(): void {
    const pid = localPeerId.value;
    if (!pid || !useAuthStore().userId) return;
    api.post(`/rest/api/v1/peers/${encodeURIComponent(pid)}/queue/index`, {
      index: localIndex.value,
    }).catch(() => {});
  }

  // P2-4：本机流自 P2-1 起是全通道实时管道（无字节 Range），`howl.seek(t)` 无法定位；
  // 改为带 `timeOffset` 重拉（服务端 ffmpeg `-ss` 前置定位）。el-slider @input 每帧
  // 触发 → 250ms trailing debounce，只在拖拽停止后重建一次（与 setVolume/castSeek 同款，
  // 否则一次拖拽会起几十个 ffmpeg 转码）。
  // 播放/暂停状态在**拖动开始时**取（第一次 localSeek 且无 pending 重建时快照）：
  // 起播慢（转码槽排队/回环拉源）时 onplay 未到，触发时刻 h.playing() 恒 false，
  // 按触发时刻采样会把「播着拖」误判成暂停拖 → 重建后不播（S7「拖动后无法播放」）。
  // 拖动中途用户切暂停是小概率事件，以开始意图为准（暂停态起拖快照即 false，不受影响）。
  let pendingSeekAutoplay = true;
  // 拖动进行中标志：@input 每帧乐观写 localCurrentTime，250ms 进度 timer 若同时
  // 用 howl 位置覆盖会把手指的值顶回去（S1 滑块跟手抖）。置位期间 timer 只自愈
  // 播放按钮，不碰 currentTime；防抖触发（重建开始）即清零。
  let localSeekActive = false;
  function localSeek(time: number) {
    if (!howl) return;
    // 越界钳位：timeOffset ≥ 时长会让 ffmpeg 瞬退/空流 → onplayerror → 跳下一首
    //（S9「拖到尾就跳歌」）。留 0.5s 余量；时长未知（<=0）时不截。
    const dur = localDuration.value;
    const clamped = Number.isFinite(time) ? time : 0;
    const safeTime = dur > 1 ? Math.min(Math.max(0, clamped), dur - 0.5) : Math.max(0, clamped);
    const target = seekTargetFromLogical(safeTime);
    localCurrentTime.value = target.logicalPosition; // UI 立即跟手；重拉在防抖后发生
    if (localSeekTimer) clearTimeout(localSeekTimer);
    else pendingSeekAutoplay = howl.playing(); // 本次拖动手势的第一帧：快照播放意图
    localSeekActive = true;
    const wantAutoplay = pendingSeekAutoplay;
    localSeekTimer = setTimeout(() => {
      localSeekTimer = null;
      localSeekActive = false;
      const h = howl; // 收窄到局部常量：闭包内 howl 可能已被换歌清空
      if (!h) return;
      // 与当前流起点同一位置（小数相等）：不重建，省一次转码；把显示拉回实际位置。
      if (target.serverOffset === localStreamOffset.value) {
        localCurrentTime.value = toLogicalPosition(h.seek() as number || 0, localStreamOffset.value, localDuration.value);
        return;
      }
      startLocalPlayback({ timeOffsetSec: target.serverOffset, autoplay: wantAutoplay });
    }, 250);
  }

  function localRemoveFromQueue(index: number) {
    const key = localEntryKeysOf(localQueue.value)[index];
    localQueue.value.splice(index, 1);
    if (index < localIndex.value) localIndex.value--;
    else if (index === localIndex.value) startLocalPlayback();
    void incrementalLocalQueueOp("remove", { entryKeys: key ? [key] : [] }).then((d) => {
      if (!d) syncLocalQueueToBackend();
    });
  }

  function localClearQueue() {
    reportStudyProgress(true);
    if (localSeekTimer) { clearTimeout(localSeekTimer); localSeekTimer = null; }
    localSeekActive = false;
    localStreamOffset.value = 0;
    if (howl) { howl.unload(); howl = null; }
    localHowlSong = null;
    if (localPrefetchBlobUrl) { try { URL.revokeObjectURL(localPrefetchBlobUrl); } catch {} localPrefetchBlobUrl = null; }
    resetPrefetch();
    stopLocalProgressTimer();
    localQueue.value = []; localIndex.value = -1; localIsPlaying.value = false;
    localCurrentTime.value = 0; localDuration.value = 0;
    localLyrics.value = []; localCurrentLyricLine.value = ""; localCurrentLyricIndex.value = -1;
    shuffleOrder = []; shufflePos = -1; shuffleLen = -1;
    const pid = localPeerId.value;
    if (pid && useAuthStore().userId) {
      api.delete(`/rest/api/v1/peers/${encodeURIComponent(pid)}/queue`).catch(() => {});
    }
    reportLocalStatusNow();
  }

  function localCyclePlayMode() {
    const modes: PlayMode[] = ["order", "one", "all", "shuffle"];
    localPlayMode.value = modes[(modes.indexOf(localPlayMode.value) + 1) % modes.length];
    if (localPlayMode.value === "shuffle") {
      // 进入随机播放:生成洗牌序列(保留当前曲,后续走序列)
      rebuildShuffle({ keepCurrent: true });
    }
    localStorage.setItem("playMode", localPlayMode.value);
    const pid = localPeerId.value;
    if (pid && useAuthStore().userId) {
      api.post(`/rest/api/v1/peers/${encodeURIComponent(pid)}/play-mode`, { mode: localPlayMode.value }).catch(() => {});
    }
  }

  // Web 本地播放「无进展看门狗」(2026-12-17)：Howler 2.2.4 的 html5 模式只监听 <audio>.error，
  // 不监听 stalled/waiting。换源/首字节等待/缓冲挂起时既不 ended 也不 error → UI 永久停住、
  // 无法下一首。这里在 250ms 进度轮询里检测「想播但位置零前进」，命中即走与原 loaderror
  // 相同的 localHandlePlaybackError（静默自动跳下一首，与确定不可播一致，不弹提示）。
  // 判定逻辑与阈值在 @/utils/stallWatchdog（纯函数、可单测）。
  const webStall = newStallState();

  let localProgressTimer: ReturnType<typeof setInterval> | null = null;
  function startLocalProgressTimer() {
    stopLocalProgressTimer();
    localProgressTimer = setInterval(() => {
      if (!howl) return;
      const node = (howl as any)?._sounds?.[0]?._node as HTMLAudioElement | undefined;
      const hasSource = !!node && node.readyState >= 2;
      // Howler html5 在 canplaythrough 之前 sound._paused 仍为 true ⇒ howl.playing() 恒 false。
      // 加载期不能用它自愈按钮（否则按钮会在等首字节时翻成暂停态，看起来像停住），
      // 也不能因此跳过看门狗（2026-12-17 停住根因）。
      const howlLoading = (howl as any)._state === "loading" || (howl as any)._playLock === true;
      const playing = howl.playing();
      // 自愈校正:仅在非加载期以 howl.playing()(源自 <audio>.paused,权威)修正按钮状态,
      // 避免"在播却显示播放"或"已暂停却仍显示暂停"的偶发不同步。
      if (!howlLoading && playing !== localIsPlaying.value) localIsPlaying.value = playing;
      // 拖动手势进行中（S1）：显示以手指为准，timer 不覆盖 currentTime，只做按钮自愈。
      if (localSeekActive) return;
      const rawPos = (howl.seek() as number) || 0;
      if (playing) {
        localCurrentTime.value = toLogicalPosition(rawPos, localStreamOffset.value, localDuration.value);
        updateLocalLyric();
        // 学习音频每 10 秒心跳一次进度(内部按 studyReportAt 节流,非学习音频直接返回)。
        reportStudyProgress();
      }
      // 无进展看门狗：position 有前进即复位；想播却卡在起点分 idle/loading 两档计时。
      // 必须独立于 howl.playing()：首字节/缓冲等待期 playing() 为 false，旧实现包在
      // if (playing) 内导致这一档完全不设防，流挂起时 UI 永久停住。
      if (tickStallWatchdog(webStall, rawPos, hasSource, Date.now())) {
        const stalledSongId = localHowlSong?.id || localQueue.value[localIndex.value]?.id || "";
        const hitLevel = webStall.level === "idle" ? "idle(no-source/first-byte)" : "loading(no-progress)";
        console.warn(`[player] Stall watchdog hit ${hitLevel}, auto-skip: ${stalledSongId}`);
        localHandlePlaybackError(stalledSongId);
        return;
      }
    }, 250);
  }
  function stopLocalProgressTimer() { if (localProgressTimer) { clearInterval(localProgressTimer); localProgressTimer = null; } }

  // ==================== 学习模块(进度 / 倍速 / 15 秒跳转) ====================
  // 学习音频的进度写在 study_progress,不进音乐播放历史;每 10 秒心跳一次,
  // 暂停 / 换歌 / 清空队列时立即补报一次,保证刷新后能续播。
  let studyReportAt = 0;
  function currentStudySong(): Song | null {
    const s = localQueue.value[localIndex.value];
    return s && s.kind === "study" && s.id ? s : null;
  }
  function reportStudyProgress(force = false): void {
    const song = localHowlSong;
    if (!song || song.kind !== "study" || !song.id) return;
    const now = Date.now();
    if (!force && now - studyReportAt < 10_000) return;
    const durationSec = Math.round(localDuration.value || song.duration || 0);
    const positionSec = Math.round(localCurrentTime.value || 0);
    if (!force && positionSec <= 0) return;
    studyReportAt = now;
    api.put("/rest/api/v1/study/progress", { songId: song.id, positionSec, durationSec }).catch(() => {});
    // 来自学习歌单的播放:同时记录整单续播位置(继续学习页可整单续播)。
    if (song.playlistId) {
      api.put(`/rest/api/v1/study/playlists/${encodeURIComponent(song.playlistId)}/progress`, {
        songId: song.id, positionSec, durationSec,
      }).catch(() => {});
    }
  }
  /** 当前是否在学习音频上(供学习页控制条显示)。 */
  const isStudyPlaying = computed(() => !!currentStudySong());
  /** 播放倍速:音乐/学习音频统一生效;写入 localStorage 记住用户上次选择。 */
  function setStudyRate(rate: number): void {
    const r = Math.min(2, Math.max(0.5, Number(rate) || 1));
    if (r === playbackRate.value) return;
    playbackRate.value = r;
    localStorage.setItem("playback_rate", String(r));
    // 直接改内部 rate + 原生节点,立即生效:不重建流(不打断播放/不重新缓冲),
    // 也不走 howl.rate()(会把结束定时器改成基于 duration 的 setTimeout → 切歌失效)。
    applyPlaybackRate();
  }
  /** 快进/快退(学习页的 ±15 秒)。走统一 seek:本机带 timeOffset 重拉,投屏走 castSeek。 */
  function skipBy(seconds: number): void {
    const dur = duration.value || localDuration.value || 0;
    const target = Math.max(0, Math.min(currentTime.value + seconds, dur > 0.5 ? dur - 0.5 : currentTime.value + seconds));
    if (Math.abs(target - currentTime.value) < 0.2) return;
    seek(target);
  }

  // ==================== Remote (DLNA cast + group) playback ====================
  // All functions operate on a specific peer's RemoteState. The UI-routed
  // wrappers below pass the active peer's state.

  function castPlaySong(st: RemoteState, song: Song) {
    const idx = st.queue.findIndex(s => s.id === song.id);
    if (idx >= 0) { st.index = idx; } else { st.queue.push(song); st.index = st.queue.length - 1; }
    startCastPlayback(st);
  }

  function castAddToQueue(st: RemoteState, song: Song) {
    if (st.queue.findIndex(s => s.id === song.id) >= 0) return;
    st.queue.push(song);
    api.post(peerApi(st.peerId, "/queue/enqueue"), {
      items: [songToQueueItem(song)],
    }).catch(() => {});
  }

  function castPlayQueue(st: RemoteState, songs: Song[], index: number = 0) {
    st.queue = [...songs];
    if (st.playMode === "shuffle" && songs.length > 1) {
      st.index = Math.floor(Math.random() * songs.length);
    } else {
      st.index = index;
    }
    startCastPlayback(st);
  }

  // Push a peer's queue to the backend as the authoritative queue and
  // start playing from the current index (dlna: casts to the device;
  // group: fans out to all online members).
  //
  // 兜底通道：payload 是整队 items（几千首 ≈ MB 级）。只在「服务端无从解析的队列」
  // 场景使用（首页随机 / 搜索结果快照 / 本地任意队列），以及主通道失败时回落。
  // 起播一律优先走 `playContentOnPeer`（主通道，几百字节）。
  async function pushCastQueueToBackend(st: RemoteState, startIndex: number, mode: PlayMode = st.playMode): Promise<void> {
    const items = st.queue.map(songToQueueItem);
    try {
      await api.post(peerApi(st.peerId, "/queue/play"), {
        items,
        startIndex,
      });
      await api.post(peerApi(st.peerId, "/play-mode"), {
        mode,
      }).catch(() => {});
    } catch (e: any) {
      console.error("pushCastQueueToBackend failed:", e?.message || e);
    }
  }

  function startCastPlayback(st: RemoteState) {
    void startCastPlaybackMainChannelFirst(st, st.index >= 0 ? st.index : 0);
    // 乐观置位:点击播放后立刻让按钮显示"暂停",不依赖后端轮询/事件。
    // 否则在「清空→重选设备→重新播放」场景下,GENA 事件缓存的 state 可能停在 STOPPED,
    // 导致轮询读到的 state 一直非 PLAYING 而按钮卡在"未播放"(进度条却仍在走)。
    st.isPlaying = true;
    autoshowQueue();
  }

  // 主通道优先起播。命中 contentOrigin（歌单/专辑/艺人整份内容点播）时只发
  // {peerId, type, id, songId} —— 几百字节，服务端 resolveContentSongs 自己解析队列。
  //
  // 为什么必须主通道优先（不是「优化」而是「可用性」）：
  // 公网入口经 Lucky WAF，WAF 对 /queue/play 的大 JSON 数组有体积闸门
  // （≈90KB ≈ 300 首即 403，响应体是 `<title>403 - Lucky WAF</title>`，
  // 反代拒绝、不是本服务端拒绝）。整队推送在大歌单上直接 403 → 起播失败。
  // 闸门可被运维临时关闭；所以「测通了」不代表不存在，判据必须是响应体。
  //
  // 单曲/远程歌/随机/搜索快照 → contentOrigin 为 null → 兜底通道整队推送。
  async function startCastPlaybackMainChannelFirst(st: RemoteState, startIndex: number): Promise<void> {
    const origin = st.contentOrigin;
    // 来源级强制播放模式(如关键词漫游 playMode='shuffle'):优先于设备当前模式
    const originMode: PlayMode = origin?.playMode || st.playMode;
    if (origin && st.queue.length > 0) {
      const start = Math.min(Math.max(startIndex, 0), st.queue.length - 1);
      const startSongId = st.queue[start]?.id;
      // songId 是**身份**：服务端在自己解析出的队列里 findIndex 定位，与两侧排序无关。
      // 绝不能只传 startIndex（行号）—— 两侧排序不同源会静默播错歌
      // （后端已改为越界不再静默归 0，未命中返 404）。
      if (startSongId) {
        try {
          await api.post("/rest/api/v1/play", {
            peerId: st.peerId,
            type: origin.type,
            id: origin.id,
            songId: startSongId,
            playMode: originMode,
          });
          await api.post(peerApi(st.peerId, "/play-mode"), { mode: originMode }).catch(() => {});
          return;
        } catch (e: any) {
          console.warn(
            `[player] main channel play failed (${origin.type}:${origin.id}), falling back to full-queue push:`,
            e?.response?.status || e?.message || e,
          );
        }
      }
    }
    await pushCastQueueToBackend(st, startIndex, originMode);
  }

  async function loadCastLyrics(st: RemoteState, songId: string) {
    st.lyrics = [];
    st.currentLyricLine = "";
    st.currentLyricIndex = -1;
    try {
      const res = await api.get(`/rest/getLyricsBySongId?id=${songId}&f=json`);
      const structured = res.data["subsonic-response"]?.lyricsList?.structuredLyrics || [];
      const first = structured.find((l: any) => l.synced) || structured[0];
      if (!first || !first.line) return;
      st.lyrics = first.line
        .filter((l: any) => l.start !== undefined && l.start !== null)
        .map((l: any) => ({ time: Number(l.start) / 1000, text: l.value }))
        .sort((a: LyricLine, b: LyricLine) => a.time - b.time);
    } catch { st.lyrics = []; }
  }

  function updateCastLyric(st: RemoteState) {
    if (st.lyrics.length === 0) { st.currentLyricLine = ""; st.currentLyricIndex = -1; return; }
    const t = st.currentTime;
    let idx = -1;
    for (let i = 0; i < st.lyrics.length; i++) {
      if (st.lyrics[i].time <= t) idx = i;
      else break;
    }
    if (idx !== st.currentLyricIndex) {
      st.currentLyricIndex = idx;
      st.currentLyricLine = idx >= 0 ? st.lyrics[idx].text : "";
    }
  }

  function castTogglePlay(st: RemoteState) {
    transportIssuedAt = Date.now(); // 播放态也是周期上报的,别被滞后值顶回去
    if (st.isPlaying) {
      api.post(peerApi(st.peerId, "/pause")).catch(() => {});
      st.isPlaying = false;
      // 暂停瞬间把学习进度立即落库(与本地播放 onpause 行为一致)。
      reportCastStudyProgress(st, true);
    } else {
      api.post(peerApi(st.peerId, "/play")).catch(() => {});
      st.isPlaying = true;
    }
  }

  function castNext(st: RemoteState) {
    if (st.queue.length === 0) return;
    api.post(peerApi(st.peerId, "/next")).catch(() => {});
  }

  function castPrev(st: RemoteState) {
    if (st.queue.length === 0) return;
    // 上一首始终切歌(与 localPrev 一致,不做 3s 重播当前曲)。
    api.post(peerApi(st.peerId, "/prev")).catch(() => {});
  }

  // Per-peer trailing debounce: el-slider emits @input on every drag tick, and
  // on AirPlay a seek swaps the decoder — issuing one per tick would restart
  // ffmpeg dozens of times per drag. Only the last position within 250ms fires.
  const seekTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // 拖拽进行中的 peer:@input 每帧乐观写 currentTime,tick 若同时 +0.25 会把
  // 手指的值顶回去(滑块跟手抖)。置位期间 tick 只跳过不推进;防抖触发即清除。
  const seekDragging = new Set<string>();
  function castSeek(st: RemoteState, time: number) {
    // 分母未知时不发 seek(否则点哪都是 seek 0 回开头)。
    if (!(st.duration > 0) || !Number.isFinite(time)) return;
    // 尾部钳位:拖到 100% 越界会被渲染器拒收/跳开头(留 0.5s 余量)。
    const clamped = Math.min(Math.max(0, time), st.duration - 0.5 > 0 ? st.duration - 0.5 : st.duration);
    // ★ 精度守卫(最小粒度 1 秒):服务端 sendspin 流式引擎按 25ms 帧栅格取帧,而窗口
    //   基准是毫秒换算 —— 非 25ms 整数倍的目标会错位,导致子进程纯微任务自旋、事件
    //   循环饿死、心跳超时被 65s 看门狗 SIGKILL(现场=「拖完进度条后播放静默死掉」)。
    //   整秒必然是 25ms 的整数倍(1000 / 25 = 40),且与客户端 Duration.inSeconds 同语义。
    //   乐观值 st.currentTime 必须与下发值同源:tick/轮询只按秒级比较,不同源会被拽回。
    const t = alignSeekSeconds(clamped);
    st.currentTime = t; updateCastLyric(st);
    // 学习音频拖动后立即落一次进度,避免拖完就停/切端导致续播位置丢失。
    reportCastStudyProgress(st, true);
    seekDragging.add(st.peerId);
    const timer = seekTimers.get(st.peerId);
    if (timer) clearTimeout(timer);
    // console.debug (Verbose level in devtools): el-slider @input fires on every drag
    // tick, so this shows how many ticks one drag produced and how many POSTs actually
    // went out after the 250ms debounce -- i.e. whether the front end itself is
    // fanning out a re-cast storm. Backend logs carry the matching "seek" lines.
    console.debug(`[castSeek] ${st.peerId} ui=${clamped.toFixed(2)}s→${t}s (trailing debounce 250ms)`);
    seekTimers.set(st.peerId, setTimeout(() => {
      seekTimers.delete(st.peerId);
      seekDragging.delete(st.peerId);
      console.debug(`[castSeek] ${st.peerId} POST /seek seconds=${t.toFixed(2)}`);
      // 置护栏必须在 POST **之前**:请求在途期间就可能有一次轮询返回旧位置。
      seekIssued.set(st.peerId, { at: Date.now(), target: t });
      api.post(peerApi(st.peerId, "/seek"), { seconds: t }).catch(() => {});
    }, 250));
  }

  function castRemoveFromQueue(st: RemoteState, index: number) {
    api.delete(peerApi(st.peerId, `/queue/${index}`)).catch(() => {});
  }

  function castClearQueue(st: RemoteState) {
    api.delete(peerApi(st.peerId, "/queue")).catch(() => {});
    stopCastPoll(st);
    removeRemoteState(st.peerId);
    // If the cleared peer was the active one, fall back to本机.
    if (activeRemotePeerId.value === st.peerId) {
      currentPeerId.value = localPeerId.value;
      // 清队即放弃该端,历史偏好一并清除,下次会话默认回本机。
      localStorage.removeItem(PREFERRED_PEER_KEY);
      resyncVolumeForPeer(localPeerId.value);
    }
  }

  function castCyclePlayMode(st: RemoteState) {
    const modes: PlayMode[] = ["order", "one", "all", "shuffle"];
    st.playMode = modes[(modes.indexOf(st.playMode) + 1) % modes.length];
    api.post(peerApi(st.peerId, "/play-mode"), { mode: st.playMode }).catch(() => {});
  }

  // ==================== 命令影子(滞后上报保护) ====================
  // 客户端实例(local)的音量 / 静音 / 播放态与 position 一样,都是**周期性上报**
  // 的采样(实测约 4s 一次)。本端下发命令后,在下一个上报到达前,轮询读到的仍是
  // 旧值,直接采纳会把用户刚设的值**顶回去** —— 典型表现:音量从 20 拖到 50、
  // 再拖到 30,结果跳回 50(上报回来的还是上一拍的 50);点了暂停也会自己又播起来。
  //
  // 判据与 seek / 进度外推同款:采样时刻(`reportedAt`)早于命令下发时刻,且仍在
  // 保护窗口内。无 `reportedAt` 的设备型 peer(走实时查询)→ 恒 false,
  // **设备链路行为完全不变**。
  const COMMAND_SHADOW_WINDOW_MS = 8000;
  /** 设备型 peer(无 reportedAt)在命令下发后的**短保护窗**:窗口内轮询一律视为
   *  陈旧采样。覆盖 250ms 音量防抖 + 请求 RTT,防止「拖 20 → 立刻拖 30」时
   *  2s 轮询把服务端仍停在的 20 顶回 UI(实测回退)。窗后恢复同步,
   *  设备端自己的改动(外按键/旋钮)仍能及时镜像。 */
  const DEVICE_ECHO_GUARD_MS = 1500;
  function isStaleSample(s: any, commandAt: number): boolean {
    if (!commandAt) return false;
    const elapsed = Date.now() - commandAt;
    if (elapsed > COMMAND_SHADOW_WINDOW_MS) return false;
    const at = s?.reportedAt;
    if (typeof at === "number") return at < commandAt;
    // 无 reportedAt 的设备型 peer(sendspin / DLNA):无法判采样新旧,
    // 短窗内保守按陈旧处理。
    return elapsed < DEVICE_ECHO_GUARD_MS;
  }
  /**
   * 把服务端采样 position 外推到「此刻」:local 实例用 reportedAt,DLNA/AirPlay/
   * sendspin/群组没有 reportedAt,用 status.updatedAt。否则每 2s 轮询会把最多 2s 前
   * 的位置当成现在,歌词稳定滞后并周期性回跳。
   */
  function projectPeerPosition(s: any, pos: number, playing: boolean): number {
    if (!playing) return pos;
    const reportedAt = typeof s.reportedAt === "number" && Number.isFinite(s.reportedAt) ? s.reportedAt : null;
    const updatedAt = typeof s.updatedAt === "number" && Number.isFinite(s.updatedAt) ? s.updatedAt : null;
    const at = reportedAt ?? updatedAt;
    if (at === null) return pos;
    const ageSec = (Date.now() - at) / 1000;
    if (!(ageSec > 0) || ageSec > 30) return pos;
    const dur = typeof s.duration === "number" ? s.duration : 0;
    const projected = pos + ageSec;
    return dur > 0 ? Math.min(projected, dur) : projected;
  }
  const volumeIssuedAt = new Map<string, number>(); // 每设备最近一次下发音量的时刻(ms)
  // 每 peer 最近一次下发倍速的时刻(ms):与 volumeIssuedAt 同款陈旧保护 ——
  // 1x→1.5x 时轮询可能先带回「命令之前采样」的 1x,不挡会把刚选的档位顶回去。
  const speedIssuedAt = new Map<string, number>();
  let transportIssuedAt = 0; // 最近一次下发播放/暂停命令的时刻(ms)
  /**
   * 每设备最近一次下发 seek 的「时刻 + 目标秒」。**Web 端此前唯独缺这一段护栏**
   * (卡片有 `_seekIssuedAt`、客户端有 `_seekIssuedAtMs`、HA 集成有 `seek_guard_until`,
   * 只有 Web 的 castPoll 无条件采纳上报),于是轮询读到的"设备尚未生效的旧位置"
   * 会直接把进度条拽回拖动前 —— 这就是 Web 上「拖完又跳回原位」的直接原因。
   *
   * 判据与服务端 `dlna/control.ts` 的 seekGuards 完全同构:预期位置 = 目标 + 已过时间,
   * 偏离超过容差即视为陈旧采样、不采纳。服务端已做权威过滤,这里保留一层是为了
   * 覆盖「请求在途 / 服务端尚未处理」的往返窗口,两侧共用同一组容差语义。
   */
  const seekIssued = new Map<string, { at: number; target: number }>();
  const SEEK_UI_GUARD_MS = 6000;
  const SEEK_UI_TOLERANCE_SEC = 2.5;
  /** 投屏/群组播放学习音频时,按 peer 节流上报进度(10s),保证「继续学习」跨端一致。 */
  const castStudyReportAt = new Map<string, number>();
  /** 每 peer 上一帧 tick 的墙钟时刻:按真实经过时间推进,替代固定 +0.25。 */
  const castTickAt = new Map<string, number>();

  /** 把当前投屏/群组播放的学习音频进度写进 study_progress(force=暂停/拖动 seek 时立即落库)。 */
  function reportCastStudyProgress(st: RemoteState, force = false) {
    const song = st.queue[st.index];
    if (!song || song.kind !== "study" || !song.id) return;
    if (!force && !st.isPlaying) return;
    const now = Date.now();
    if (!force && now - (castStudyReportAt.get(st.peerId) || 0) < 10_000) return;
    const position = Math.round(st.currentTime || 0);
    if (!force && position <= 0) return;
    castStudyReportAt.set(st.peerId, now);
    const durationSec = Math.round(st.duration || song.duration || 0);
    api.put("/rest/api/v1/study/progress", {
      songId: song.id,
      positionSec: position,
      durationSec,
    }).catch(() => {});
    if (song.playlistId) {
      api.put(`/rest/api/v1/study/playlists/${encodeURIComponent(song.playlistId)}/progress`, {
        songId: song.id, positionSec: position, durationSec,
      }).catch(() => {});
    }
  }

  // Per-peer poll: mirrors backend transport state + queue into the peer's
  // RemoteState. Each peer has its own timer, so multiple targets are tracked
  // simultaneously without interfering with each other. For groups the status
  // is derived from the leader by the backend (MA 同款)。
  function startCastPoll(st: RemoteState) {
    stopCastPoll(st);
    // 进度自愈:记录上次轮询到的真实 position,用于判断"是否真的在前进"。
    let lastPos = -1;
    // 自适应轮询(P2):链式 setTimeout + 失败退避——后端繁忙(批量导入/匹配)时
    // 接口慢/超时,固定 2s setInterval 会持续叠加请求雪上加霜;改为失败加倍间隔
    // (上限 15s)、成功回落到 2s,兼顾实时性与对后端的友好。
    let pollInterval = 2000;
    // 修复:首调用时 pollTimer 还是 null(刚被 stopCastPoll 清掉),旧守卫
    // `!st.pollTimer` 把「从未启动」误判为「已停止」,导致 DLNA/群组的状态轮询
    // 永不启动——Web 端投屏后进度只能靠 250ms tickTimer 本地模拟,与设备真实
    // 状态脱节(HA 卡片独立拉后端状态,所以正常)。改用独立 polling 标志判活:
    // startCastPoll 置 true,stopCastPoll 置 false。
    st.polling = true;
    const schedulePoll = () => {
      if (!st || !st.polling) return; // 已停止(stopCastPoll 置 polling=false)
      st.pollTimer = setTimeout(async () => {
        // 后台标签页不轮询:一次 tick 会同时拉 status + 队列快照(~37KB),隐藏时每 2s 一次纯属浪费,
        // 且会和同源的业务请求抢连接。回到前台后下一拍立刻补上,进度条不会停在旧值。
        if (document.hidden) { schedulePoll(); return; }
        try {
          const res = await api.get(peerApi(st.peerId, "/status"), { timeout: 10000 });
          const s = res.data || {};
          st.lastCastState = s.state || "STOPPED";
          // console.debug: the single most useful line when the progress bar "jumps
          // back" after a drag. Compare the position the device reports (s.position)
          // with what the UI currently shows (st.currentTime): if the poll value is
          // older than a seek we just issued, the revert is an echo of a stale sample.
          console.debug(`[castPoll] ${st.peerId} state=${st.lastCastState} dev=${s.position} ui=${st.currentTime.toFixed(2)} dur=${s.duration}`);
          if (typeof s.position === "number") {
            // seek 后不采纳「与预期位置不符」的读数(详见 seekIssued 注释)。
            const g = seekIssued.get(st.peerId);
            let adopt = true;
            if (g && Date.now() - g.at <= SEEK_UI_GUARD_MS) {
              const elapsed = (Date.now() - g.at) / 1000;
              const playing = s.state === "PLAYING" || s.state === "playing" || s.state === "STARTED";
              const expected = g.target + (playing ? elapsed : 0);
              adopt = Math.abs(s.position - expected) <= SEEK_UI_TOLERANCE_SEC;
              if (!adopt) {
                console.debug(`[castPoll] ${st.peerId} dropping post-seek off-target reading dev=${s.position} expected=${expected.toFixed(1)} target=${g.target} (${Date.now() - g.at}ms since seek)`);
              }
            } else if (g) {
              seekIssued.delete(st.peerId); // 窗到期,恢复正常采纳
            }
            if (adopt) {
              // 外推到此刻再写入:设备型 peer 的 position 是 2s 前采的样,直接当现在
              // 会让歌词稳定滞后并在每次轮询时回跳。
              const stPlaying = st.isPlaying || s.state === "PLAYING" || s.state === "playing" || s.state === "STARTED";
              const projected = projectPeerPosition(s, s.position, stPlaying);
              // 单向防抖:吞掉「同曲内被 0.1s 上报精度往回拽一小格」的假回退。
              // 同曲判据用 status 上报的 songId 与本地队列当前曲比对;换歌那一拍
              // 一律采纳新曲起点。seek 由上方 seekIssued 守卫在前挡住,不走这里。
              const incomingSongId = s.media && s.media.songId;
              const localSongId = st.queue[st.index]?.id;
              const sameSong = !incomingSongId || !localSongId || incomingSongId === localSongId;
              st.currentTime = adoptPolledPosition(projected, st.currentTime, sameSong);
              castTickAt.set(st.peerId, Date.now());
            }
          }
          if (typeof s.duration === "number" && s.duration > 0) st.duration = s.duration;
          // 播放状态判定(自愈):
          // 1) 后端 state 明确为 PLAYING/playing/STARTED → 在播;
          // 2) 关键自愈:部分 DLNA 设备经「清空→重选→重新播放」后,GENA 事件缓存的
          //    state 停留在旧值(如 STOPPED)并覆盖 SOAP 实时 PLAYING,轮询读到
          //    state=STOPPED 却 position 仍在前进(进度条在走)。此时以"position 真实前进"
          //    作为在播的权威证据,强制 isPlaying=true,避免按钮卡在"未播放"。
          const statePlaying = s.state === "PLAYING" || s.state === "playing" || s.state === "STARTED";
          // 传输类命令刚下发时,陈旧上报的 position 仍在前进,若照常做
          // 「position 前进 → 判在播」自愈,会把刚点的**暂停**改回播放中 → 窗口内停用。
          const transportStale = isStaleSample(s, transportIssuedAt);
          const advancing = !transportStale && st.duration > 0 && st.currentTime > lastPos && st.currentTime < st.duration;
          st.isPlaying = transportStale ? st.isPlaying : (statePlaying || advancing);
          if (typeof s.position === "number") lastPos = s.position;
          // 同步设备真实音量(含 外部 webhook / 其它端 改的)。仅当当前正控制该 peer。
          // 但刚下发过音量命令时,要忽略「命令之前采样」的上报 —— 连续拖动
          // (20→50→30)时回传的可能还是上一拍的 50,会把手上的 30 顶掉。
          // 按设备各自记录下发时刻:切换播放端后旧设备的保护窗不会误伤新设备。
          const volumeStale = isStaleSample(s, volumeIssuedAt.get(st.peerId) || 0);
          if (typeof s.volume === "number" && currentPeerId.value === st.peerId && !volumeStale) {
            volume.value = Math.max(0, Math.min(100, s.volume)) / 100;
          }
          // 同步设备真实倍速(服务端 4.13.0 起 /status 回传 speed)。
          const speedStale = isStaleSample(s, speedIssuedAt.get(st.peerId) || 0);
          if (typeof s.speed === "number" && !speedStale) {
            st.speed = s.speed;
          }
          // 能力位(阶段 5.2):只按设备声明渲染控件,不再按协议名猜。
          // 旧后端无该字段 → 空数组 → computed 回落全支持(行为不变)。
          st.capabilities = Array.isArray(s.capabilities) ? s.capabilities.map(String) : [];

          const media = s.media;
          // 当前曲在本地队列里的条目(用于识别 kind=study;窗口合并保证当前曲在队列中)。
          const mediaSong = media?.songId
            ? (st.queue[st.index]?.id === media.songId
                ? st.queue[st.index]
                : st.queue.find((x) => x.id === media.songId))
            : undefined;
          if (media && media.songId && media.songId !== st.lastScrobbledSongId) {
            st.lastScrobbledSongId = media.songId;
            // 换歌:旧 seek 目标作废,否则新歌 0s 会被误判"未落位"冻结 6s。
            seekIssued.delete(st.peerId);
            seekDragging.delete(st.peerId);
            // 学习音频不写音乐播放历史(与本地播放一致),进度单独走 study_progress。
            if (mediaSong?.kind !== "study") api.get(`/rest/scrobble?id=${media.songId}`).catch(() => {});
            loadCastLyrics(st, media.songId);
          }
          // 投屏/群组上的学习音频同样落学习进度:「继续学习」才能跨端续播。
          reportCastStudyProgress(st);
          updateCastLyric(st);
          // 队列同步收敛:只在「服务端队列真的变了」时拉一次当前曲附近的窗口。
          // 判据优先用 /status 的 queueRevision(覆盖换歌 + 远端插歌/删歌/排序/改播放模式);
          // 旧后端没有该字段时退回「当前曲 songId 变了」。
          // 此前这里每 2s 无条件整包重拉(4216 首的群组队列单次 404,654 B),
          // 任意页面首屏 7s 内就拉 3 次 ≈ 1.2 MB,每次还要解析并映射整份 JSON。
          const rev = typeof s.queueRevision === "number" ? s.queueRevision : null;
          const curSongId = media?.songId || "";
          const queueChanged = rev !== null
            ? rev !== st.lastQueueRevision
            : !!curSongId && curSongId !== st.lastQueueSyncSongId;
          if (queueChanged) {
            st.lastQueueRevision = rev; // 先置位:失败也不在同一拍重复打
            if (curSongId) st.lastQueueSyncSongId = curSongId;
            void syncCastQueueFromBackend(st, false);
          }
          pollInterval = 2000; // 成功:回落基准间隔
        } catch {
          // 失败/超时:退避(上限 15s),避免后端繁忙时请求叠加雪上加霜。
          pollInterval = Math.min(pollInterval * 2, 15000);
        } finally {
          schedulePoll();
        }
      }, pollInterval);
    };
    schedulePoll();
    // Smooth interpolation (250ms): advance currentTime locally while
    // playing so the progress bar moves smoothly between the 2s polls. The
    // next poll overwrites with the backend ground truth, correcting drift.
    st.tickTimer = setInterval(() => {
      // 拖拽中手指值优先(见 castSeek seekDragging),tick 不推进。
      if (seekDragging.has(st.peerId)) return;
      // 按真实经过时间推进:后台标签页/休眠唤醒时定时器会被节流或延后,固定 +0.25
      // 会让投屏歌词时钟越走越慢。单帧最多补 2s(轮询周期),下一次轮询会再校准。
      const now = Date.now();
      const last = castTickAt.get(st.peerId) || 0;
      castTickAt.set(st.peerId, now);
      if (st.isPlaying && st.duration > 0 && st.currentTime < st.duration) {
        const dt = last ? Math.min(2, Math.max(0, (now - last) / 1000)) : 0.25;
        st.currentTime = Math.min(st.duration, st.currentTime + dt);
        updateCastLyric(st);
      }
    }, 250);
  }
  function stopCastPoll(st: RemoteState) {
    st.polling = false;
    if (st.pollTimer) { clearTimeout(st.pollTimer); st.pollTimer = null; }
    if (st.tickTimer) { clearInterval(st.tickTimer); st.tickTimer = null; }
    castTickAt.delete(st.peerId);
    const timer = seekTimers.get(st.peerId);
    if (timer) { clearTimeout(timer); seekTimers.delete(st.peerId); }
    seekDragging.delete(st.peerId);
  }

  // 队列轮询窗口:只同步「当前曲之前 20 首 + 之后 40 首」,共 60 首。
  // 4216 首的群组队列整包是 404,654 B,而轮询真正需要的只有当前曲附近;
  // 远端向后端请求本身支持 offset/size,这里把它用起来。
  const CAST_QUEUE_WINDOW_BEFORE = 20;
  const CAST_QUEUE_WINDOW_SIZE = 60;

  // Pull the backend's authoritative queue snapshot into a peer's state.
  // full=true:整包拉取(启动恢复 / 切换播放端 / 队列结构变化时)。
  // full=false:只拉当前曲附近窗口并「就地合并」进已有整包数组(轮询用),
  //            长度或下标对不上时自动退回整包,保证 index 与数组语义始终一致。
  async function syncCastQueueFromBackend(st: RemoteState, full = true): Promise<void> {
    // 拉一次「以 aroundIdx 为中心」的窗口。aroundIdx 是本地下标,调用方保证 >= 0。
    async function fetchWindow(aroundIdx: number) {
      const offset = Math.max(0, aroundIdx - CAST_QUEUE_WINDOW_BEFORE);
      const r = await api.get(peerApi(st.peerId, `/queue?offset=${offset}&size=${CAST_QUEUE_WINDOW_SIZE}`));
      const snap = r.data || {};
      return { offset, snap, items: (Array.isArray(snap.items) ? snap.items : []) as any[] };
    }
    try {
      if (!full && st.queue.length > CAST_QUEUE_WINDOW_SIZE && st.index >= 0) {
        let w = await fetchWindow(st.index);
        const total = typeof w.snap.total === "number" ? w.snap.total : st.queue.length;
        // 远端增删过歌曲(总长变了)→ 下标与内容都可能整体错位,退回整包。
        if (total !== st.queue.length) {
          await syncCastQueueFromBackend(st, true);
          return;
        }
        let idx = typeof w.snap.currentIndex === "number" ? w.snap.currentIndex : st.index;
        if (idx < w.offset || idx >= w.offset + w.items.length) {
          // 下标被甩出了本次窗口(点了队列里任意一首跳播):按服务端新下标再拉一次窗口,
          // 不必为此整包重拉(4216 首 379 KB → 15 KB)。
          if (idx < 0 || idx >= total) {
            await syncCastQueueFromBackend(st, true);
            return;
          }
          w = await fetchWindow(idx);
          idx = typeof w.snap.currentIndex === "number" ? w.snap.currentIndex : idx;
          const t2 = typeof w.snap.total === "number" ? w.snap.total : total;
          if (t2 !== total || idx < w.offset || idx >= w.offset + w.items.length || !w.items.length) {
            await syncCastQueueFromBackend(st, true);
            return;
          }
        }
        if (!w.items.length) {
          await syncCastQueueFromBackend(st, true);
          return;
        }
        if (typeof w.snap.playMode === "string") st.playMode = w.snap.playMode as PlayMode;
        st.preProbe = w.snap.preProbe ?? null;
        st.index = idx;
        st.queue.splice(w.offset, w.items.length, ...w.items.map(queueItemToSong));
        st.lastQueueSyncSongId = st.queue[st.index]?.id || "";
        // 采纳快照自带的版本号:拉取期间若又变了一版,下次 status 会再触发一次。
        if (typeof w.snap.revision === "number") st.lastQueueRevision = w.snap.revision;
        return;
      }
      const res = await api.get(peerApi(st.peerId, "/queue"));
      const snap = res.data || {};
      if (Array.isArray(snap.items)) {
        st.queue = snap.items.map(queueItemToSong);
      }
      if (typeof snap.currentIndex === "number") st.index = snap.currentIndex;
      if (typeof snap.playMode === "string") st.playMode = snap.playMode as PlayMode;
      // 预探测状态位(枯竭告警/缓冲水位)随快照透传。
      st.preProbe = snap.preProbe ?? null;
      st.lastQueueSyncSongId = st.queue[st.index]?.id || "";
      if (typeof snap.revision === "number") st.lastQueueRevision = snap.revision;
    } catch {}
  }

  // Enter cast mode for a device: push the queue to the backend and start
  // polling. This is the "投屏" operation — it pushes the current本机 queue
  // to the DLNA device and switches the UI to control that device. 本机 Howl
  // is paused because投屏 means "play on the remote device instead of here".
  // (Distinct from switchPeer, which only changes the UI view.)
  async function startCast(deviceId: string, deviceName: string) {
    if (howl) { howl.pause(); }
    // 投屏接管：本机不再需要下一首，立刻停掉预取（不占带宽，也不与流转争转码槽）。
    resetPrefetch();
    stopLocalProgressTimer();
    const st = ensureRemoteState(`dlna:${deviceId}`, deviceName);

    if (localQueue.value.length > 0) {
      st.queue = [...localQueue.value];
      st.index = localIndex.value >= 0 ? localIndex.value : 0;
      st.playMode = localPlayMode.value;
      await pushCastQueueToBackend(st, st.index);
    } else {
      await syncCastQueueFromBackend(st);
    }

    const song = st.queue[st.index];
    if (song) {
      // 学习音频不写音乐播放历史(进度由学习模块单独记录)。
      if (song.kind !== "study") api.get(`/rest/scrobble?id=${song.id}`).catch(() => {});
      loadCastLyrics(st, song.id);
    }

    st.isPlaying = true;
    st.lastCastState = "PLAYING";
    st.lastScrobbledSongId = song?.id || "";
    // 队列刚由本端推上去/整包拉取,首拍轮询不需要再同步一次。
    // (queueRevision 此刻还不知道,首拍会多拉一次窗口 ≈6KB 用来对齐版本号,可接受。)
    st.lastQueueSyncSongId = song?.id || "";
    currentPeerId.value = `dlna:${deviceId}`;
    // 投屏是显式选择:记下偏好,下次会话才允许恢复该端。
    localStorage.setItem(PREFERRED_PEER_KEY, `dlna:${deviceId}`);
    // 投屏接管:滑条立即对齐设备真实音量,不带本机/旧端的单例值过去。
    resyncVolumeForPeer(`dlna:${deviceId}`);
    startCastPoll(st);
  }

  // Exit cast mode for the active device: tell the backend to mark its queue
  // inactive (preserved in DB for later restore) and stop its transport.
  // Peer-agnostic: works for dlna / airplay (group stop is a plain queue stop,
  // handled by the same peers transport controller).
  async function stopCast() {
    const st = activeRemote.value;
    if (!st) return;
    try {
      await api.post(peerApi(st.peerId, "/stop"));
      await api.post(peerApi(st.peerId, "/queue/deactivate"));
    } catch {}
    stopCastPoll(st);
    removeRemoteState(st.peerId);
    currentPeerId.value = localPeerId.value;
    // 停止投屏视为放弃远端,清偏好,下次会话默认本机。
    localStorage.removeItem(PREFERRED_PEER_KEY);
    resyncVolumeForPeer(localPeerId.value);
  }

  // On Web tab reopen: restore every peer whose queue is still active (dlna /
  // airplay / group) from the backend so the user can see/control whatever is
  // still playing. **Only an explicitly chosen peer may become the current
  // target** —— 新会话(本机无历史偏好)必须停在「本机」,不能被某台设备的残留
  // isActive 队列抢走(实测:AirPlay 上报 PLAYING 但 position 卡在 0.599s)。
  //
  // The unified /v1/peers list is the single source of truth here: it already
  // carries the kind-correct peerId + queue snapshot (with isActive) for ALL
  // remote kinds. A per-protocol active-device pass would mislabel AirPlay
  // devices and player groups as "dlna:" peers (QueueController's shared queue
  // map holds all three kinds), so its /status poll dies and progress/lyrics
  // never show — hence the unified restore below.
  async function restoreCast(): Promise<void> {
    try {
      const remotePeers = (await fetchPeerList())
        .filter((p: any) => p.kind !== "local" && p.queue && p.queue.isActive);
      const preferred = localStorage.getItem(PREFERRED_PEER_KEY) || "";
      // 幂等:若已有远端当前目标(上次调用已恢复/用户已手动选择),不再抢占。
      let firstRestored = activeRemotePeerId.value !== "";
      for (const p of remotePeers) {
        if (remoteStates.has(p.peerId)) continue; // already tracked
        // 禁用设备后端 reconcile 已移出 peers 列表,这里不出现。
        const name = p.name || (p.kind === "airplay" ? gt("player.device.airplay")
          : p.kind === "group" ? gt("player.device.group") : gt("player.device.player"));
        const st = ensureRemoteState(p.peerId, name);
        await syncCastQueueFromBackend(st);
        const song = st.queue[st.index];
        if (song) loadCastLyrics(st, song.id);
        st.lastScrobbledSongId = song?.id || "";
        startCastPoll(st);
        if (!firstRestored && preferred && p.peerId === preferred) {
          currentPeerId.value = p.peerId;
          // 重开标签页恢复控制:滑条对齐该端真实音量,不用 localStorage 残留值。
          resyncVolumeForPeer(p.peerId);
          firstRestored = true;
        }
      }
      ensureCurrentPeerVisible();
    } catch {}
  }

  // ==================== UI-routed control functions ====================
  // These route to the active state machine based on currentPeerId. For
  // remote peers (dlna / group / airplay / sendspin), they pass the active peer's RemoteState.
  // The UI calls these, so a single button works for whichever target is
  // selected.

  // 「整份内容一次点播」入口（usePlayContent.playPlaylist/Album/Artist）声明来源，
  // 使投屏起播走主通道。必须在 playQueue **之前**调用（RemoteState 由它创建）。
  //
  // 其余所有起播入口（playSong / 搜索快照 / 首页随机 / 本地任意队列 / 远程歌导入）
  // 都会清空来源 —— 服务端无法按 (type,id) 解析出那些队列，只能走兜底整队推送。
  function setContentOrigin(type: "playlist" | "album" | "artist", id: string, opts?: { playMode?: PlayMode }) {
    if (!id) return;
    const st = activeRemote.value;
    if (isRemotePeer.value && st) {
      st.contentOrigin = { type, id, ...(opts?.playMode ? { playMode: opts.playMode } : {}) };
    }
  }

  function playSong(song: Song) {
    if (isRemotePeer.value && activeRemote.value) {
      // 单曲 ≠ 整份内容：服务端按 (type,id) 解析出的是整份内容，传 songId 只会在
      // 那份内容里定位。单曲队列必须清空来源走兜底通道。
      activeRemote.value.contentOrigin = null;
      if (isRemoteSong(song)) { void playRemoteOnPeer(activeRemote.value, [song], 0); return; }
      castPlaySong(activeRemote.value, song);
    }
    else localPlaySong(song);
  }
  function addToQueue(song: Song) {
    if (isRemotePeer.value && activeRemote.value) {
      if (isRemoteSong(song)) { void addRemoteToPeerQueue(activeRemote.value, song); return; }
      castAddToQueue(activeRemote.value, song);
    }
    else localAddToQueue(song);
  }
  function playQueue(songs: Song[], index: number = 0) {
    if (isRemotePeer.value && activeRemote.value) {
      // 队列里混入未入库的远程歌 → 服务端解析不出，清空来源走兜底通道。
      if (songs.some(isRemoteSong)) {
        activeRemote.value.contentOrigin = null;
        void playRemoteOnPeer(activeRemote.value, songs, index);
        return;
      }
      castPlayQueue(activeRemote.value, songs, index);
    }
    else localPlayQueue(songs, index);
  }

  // ==================== 远程歌 → DLNA/群组播放(先导入拿 DB songId) ====================
  // 与 HA 卡片 _remotePlaySong 同思路:后端 peer 队列按真实 songId 取曲,远程歌必须先
  // 导入为可播在线歌曲,拿到 DB songId 后才能入队播放。单首走 castPlaySong(追加播放),
  // 多首走 castPlayQueue(整队播放);导入失败的远程歌跳过并提示。
  async function playRemoteOnPeer(st: RemoteState, songs: Song[], index: number) {
    if (castImportRunning) { ElMessage.warning(gt("player.importingRemote")); return; }
    castImportRunning = true;
    try {
      const map = await importRemoteForCast(songs);
      const missing = songs.filter((s) => isRemoteSong(s) && !map.has(s.id));
      if (songs.length === 1) {
        const db = map.get(songs[0].id);
        if (db) castPlaySong(st, db);
        else ElMessage.error(gt("player.remoteImportDeviceFailed"));
      } else {
        const resolved = songs.map((s) => (isRemoteSong(s) ? (map.get(s.id) || s) : s));
        castPlayQueue(st, resolved, index);
        if (missing.length) ElMessage.warning(gt("player.remoteImportSkipped", { count: missing.length }));
      }
    } catch (e: any) {
      ElMessage.error(e?.message || gt("player.remoteImportPlayFailed"));
    } finally {
      castImportRunning = false;
    }
  }

  async function addRemoteToPeerQueue(st: RemoteState, song: Song) {
    if (castImportRunning) { ElMessage.warning(gt("player.importingRemote")); return; }
    castImportRunning = true;
    try {
      const map = await importRemoteForCast([song]);
      const db = map.get(song.id);
      if (!db) { ElMessage.error(gt("player.remoteImportQueueFailed")); return; }
      castAddToQueue(st, db);
    } catch (e: any) {
      ElMessage.error(e?.message || gt("player.remoteImportQueueFailed"));
    } finally {
      castImportRunning = false;
    }
  }
  function togglePlay() {
    if (isRemotePeer.value && activeRemote.value) castTogglePlay(activeRemote.value);
    else localTogglePlay();
  }
  function next() {
    if (isRemotePeer.value && activeRemote.value) castNext(activeRemote.value);
    else localNext();
  }
  function prev() {
    if (isRemotePeer.value && activeRemote.value) castPrev(activeRemote.value);
    else localPrev();
  }
  function seek(time: number) {
    if (isRemotePeer.value && activeRemote.value) castSeek(activeRemote.value, time);
    else localSeek(time);
  }
  function seekPercent(percent: number) {
    if (!Number.isFinite(percent) || duration.value <= 0) return;
    // 防御性钳位：进度条事件即使越界也只按 0~100 处理，绝不让越界值变成「跳到曲尾」。
    const p = Math.min(100, Math.max(0, percent));
    seek((p / 100) * duration.value);
  }
  // 音量拖拽防抖:el-slider @input 每拖拽一帧触发一次 setVolume,若每帧都发远程
  // /volume,配合后端 setDeviceVolume 的「10s 确认窗口 + 持续重发」,会并发堆积成
  // SOAP 请求轰炸(实测一次拖拽 30 帧 → 设备被发 450+ 次 SOAP),导致设备音量异常。
  // 与 castSeek 一致,用 250ms trailing debounce:本地 UI/Howler 即时响应,
  // 远程请求只发拖拽停止后的最后一次。
  const volumeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // 音量单例的跨端隔离:volume.value 是跨播放端共享的单例,DLNA 轮询会把设备
  // 音量写进来;若流转/切换受控目标后不复位,用户一碰音量滑条就会把旧端的音量
  // POST 给新目标端(v4.9.2 缺陷:DLNA≈98 流转到群组后,群组音量被顶成 98)。
  // 所有「受控目标切换」点(switchPeer/startCast/stopCast/restoreCast/
  // castClearQueue/dropCurrentIfStaleLocal/设备离线回退)统一走这里重新拉取:
  //   - 远端目标:立即 GET /status 采纳目标端真实音量(群组=群组音量,设备=设备
  //     音量),与 startCastPoll 共用同一套 volumeIssuedAt 陈旧保护——窗口内用户
  //     刚拖过的读数不回顶;只 GET,绝不主动 POST,流转动作本身不碰目标端音量;
  //   - 回本机:恢复本机 Howl 的真实音量(Howl 是本机音量真相;localStorage 只
  //     记本机音量,见 setVolume)。
  function resyncVolumeForPeer(peerId: string): void {
    if (peerId === localPeerId.value) {
      volume.value = howl ? howl.volume() : parseFloat(localStorage.getItem("volume") || "0.8");
      return;
    }
    void api.get(peerApi(peerId, "/status"), { timeout: 5000 }).then((res: any) => {
      if (currentPeerId.value !== peerId) return; // 已切走:不写单例
      const s = res.data || {};
      if (typeof s.volume !== "number") return;
      // 与轮询同一套陈旧判定:命令窗口内的采样不采纳,避免顶掉用户的即时拖拽。
      if (isStaleSample(s, volumeIssuedAt.get(peerId) || 0)) return;
      volume.value = Math.max(0, Math.min(100, s.volume)) / 100;
    }).catch(() => { /* 拉取失败不阻塞切换,现值暂留,轮询会随后纠正 */ });
  }
  function setVolume(v: number) {
    // localStorage 只记「本机音量」:远端拖拽若也写入,回本机时会把设备音量
    // 当成本机音量恢复(单例污染的另一半)。远端音量以后端 /status 为准。
    volume.value = v;
    if (isRemotePeer.value && activeRemote.value) {
      const peerId = activeRemote.value.peerId;
      const timer = volumeTimers.get(peerId);
      if (timer) clearTimeout(timer);
      volumeTimers.set(peerId, setTimeout(() => {
        volumeTimers.delete(peerId);
        // 窗口从真正下发的时刻算起;按设备记录,轮询陈旧保护按设备各自生效。
        volumeIssuedAt.set(peerId, Date.now());
        api.post(peerApi(peerId, "/volume"), { volume: Math.round(v * 100) }).catch(() => {});
      }, 250));
      return;
    }
    localStorage.setItem("volume", String(v));
    if (howl) howl.volume(v);
  }
  function cyclePlayMode() {
    if (isRemotePeer.value && activeRemote.value) castCyclePlayMode(activeRemote.value);
    else localCyclePlayMode();
  }
  function removeFromQueue(index: number) {
    if (isRemotePeer.value && activeRemote.value) castRemoveFromQueue(activeRemote.value, index);
    else localRemoveFromQueue(index);
  }
  function clearQueue() {
    // 记住被清空的 peer,便于同步播放器切换器列表的队列状态。
    const clearedPeerId = isRemotePeer.value && activeRemote.value
      ? activeRemote.value.peerId
      : localPeerId.value;
    if (isRemotePeer.value && activeRemote.value) castClearQueue(activeRemote.value);
    else localClearQueue();
    if (clearedPeerId) markPeerQueueEmpty(clearedPeerId);
    showPlaylist.value = false;
    playModeVisible.value = false;
  }

  // 立即清空 peers 列表中对应播放器的队列显示(切换器无需手动刷新)。
  function markPeerQueueEmpty(peerId: string): void {
    const idx = peers.value.findIndex(p => p.peerId === peerId);
    if (idx < 0) return;
    peers.value[idx] = {
      ...peers.value[idx],
      queue: { items: [], currentIndex: -1, playMode: "shuffle", isActive: false },
    };
  }

  function toggleLyrics() { showLyrics.value = !showLyrics.value; }
  function togglePlaylistPanel() { showPlaylist.value = !showPlaylist.value; }
  function togglePlayMode() { playModeVisible.value = !playModeVisible.value; }
  function loadLyrics(songId: string, song?: Song) {
    if (isRemotePeer.value && activeRemote.value) loadCastLyrics(activeRemote.value, songId);
    else loadLocalLyrics(song || currentSong.value || ({ id: songId } as Song));
  }
  function updateCurrentLyric() {
    if (isRemotePeer.value && activeRemote.value) updateCastLyric(activeRemote.value);
    else updateLocalLyric();
  }

  // ==================== Peer management ====================

  // 服务端对同账号的每个本机实例各返回一行,「自己那条」带 self:true(peerId 形如
  // local:<userId>:<instanceKey>)。前端内部一律用规范形式 `local:<userId>` 表示
  // 「我这条本机播放器」(发指令时带 X-MF-Client-Id 头,服务端会换算回真实实例行),
  // 因此这里把 self 那行的 peerId 归一化回来;其余实例保留各自的实例键 id。
  //
  // 顺带保证「自己那条」优先入列:同 id 的重复行(如旧格式 local:<userId> 的遗留行)
  // 会被丢弃,不会出现两行「本机」。
  // 服务端给「自己那条」本机实例分配的对外 id(local:<userId>:<instanceKey>)。
  // WS 事件里带的 peer_id 是服务端形态,这里记下来做归一化比对(见 normPeerId)。
  let ownServerPeerId = "";

  function normSelfPeer(p: any): any {
    if (!p?.self) return p;
    ownServerPeerId = p.peerId;
    return { ...p, peerId: localPeerId.value };
  }

  /** WS 事件里的 peer_id → 前端内部 id(「自己那条」换算回 local:<userId>)。 */
  function normPeerId(id: string): string {
    if (!id) return id;
    if (ownServerPeerId && id === ownServerPeerId) return localPeerId.value;
    return id;
  }

  function normalizeOwnLocalPeer(list: any[]): any[] {
    const arr = list || [];
    const out: any[] = [];
    const seen = new Set<string>();
    for (const p of arr) {
      if (!p?.self) continue;
      const mapped = normSelfPeer(p);
      seen.add(mapped.peerId);
      out.push(mapped);
    }
    for (const p of arr) {
      if (p?.self) continue;
      if (seen.has(p.peerId)) continue;
      seen.add(p.peerId);
      out.push(p);
    }
    return out;
  }

  // ==================== 客户端实例(local)的自动轮询 ====================
  //
  // 为什么 Web 必须自己轮询客户端(而不是等推送):
  //   1) WS 推的 `peer_queue_changed` 是**摘要态** —— 大队列(>200)items 被置空
  //      (见 services/ws 的 summarizeQueue),而流转播放的歌名取自
  //      `queue.items[currentIndex].title` → 那行永远没有歌名;
  //   2) `player_state_changed` / `media_changed` 是**设备型**事件(canSeeDevice 只放行
  //      dlna/airplay/sendspin),客户端实例根本没有这类推送。
  //   于是此前只有点「重新扫描播放器」(全量拉一次 /v1/peers,带 items)才显示真实状态
  //   —— 用户实测反馈:「能显示但必须手动扫描才显示」。
  //
  // 现在按固定间隔整体刷新一次 peers(与手动扫描同一条调用),并顺带做客户端专属判定:
  //   · 队列/在播/歌名 → 自动跟上,无需手动扫描;
  //   · 客户端**已退出** → 用 lastActiveAt(客户端每 30s 心跳)判活:超过
  //     LOCAL_PEER_STALE_MS 没心跳即视为离线,标 available=false → 选择列表自动踢出。
  //     服务端自身的 idle 判定是 10min(PEER_IDLE_TIMEOUT_MS),对"关掉 App 后弹窗里
  //     还挂着这台客户端"太慢,故这里用同一字段、更短的阈值,只对 local 生效。
  //
  // 边界:只对 `kind === "local"` 生效 —— 其它 kind 的 peer 行一个字段都不改,
  // 可用性仍由服务端 WS 事件(dlna/airplay/sendspin/group 的 peer_unavailable)驱动。
  const LOCAL_PEER_STALE_MS = 90_000;   // 3 次心跳(30s)未到即判离线
  const LOCAL_PEERS_POLL_MS = 20_000;
  let localPeersTimer: ReturnType<typeof setInterval> | null = null;
  let localPeersRefreshing = false;

  /** 客户端实例是否已"失联"(仅 local;非 local 恒 false,不动它们的可用性)。 */
  function isStaleLocalPeer(p: any): boolean {
    if (p?.kind !== "local" || isSelfPeer(p)) return false;
    const at = typeof p?.lastActiveAt === "number" ? p.lastActiveAt : 0;
    return at > 0 && Date.now() - at > LOCAL_PEER_STALE_MS;
  }

  /** 把失联的客户端实例标为离线(下一帧选择列表即把它踢出;服务端行仍在,不删)。 */
  function markStaleLocalPeersOffline(list: any[]): any[] {
    return list.map((p) => (isStaleLocalPeer(p) && p.available !== false ? { ...p, available: false } : p));
  }

  /** 正在遥控的目标是不是「已失联的客户端实例」→ 停轮询 + 回本机。
   *
   *  与 WS peer_unavailable 对设备型 peer 的处理同款(见 connectPeerWs 里的
   *  removeRemoteState):不清理的话,那台客户端残留的 2s status 轮询 + 250ms
   * 插值 tick 会一直空转,UI 也停在一个已经下线的目标上。
   *  客户端实例不能像 DLNA 那样直接删行(「自己那条」必须恒在),故这里只负责
   *  「控制目标」与「轮询」两侧的收尾,不走删行。
   *  注:refreshPeers() 末尾的 ensureCurrentPeerVisible() 已按同一口径兜底
   *  (切下一台在线目标,无则回本机);这里保留为兜底,防止列表拉取异常时漏处理。 */
  function dropCurrentIfStaleLocal(): void {
    const cur = peers.value.find((p: any) => p.peerId === currentPeerId.value);
    if (!cur || !isStaleLocalPeer(cur)) return;
    removeRemoteState(cur.peerId);
    currentPeerId.value = localPeerId.value;
    // 目标已失联、自动回本机:偏好一并清掉,避免下次会话又被这个已离线的目标抢走。
    localStorage.removeItem(PREFERRED_PEER_KEY);
    resyncVolumeForPeer(localPeerId.value);
  }

  async function refreshLocalPeersOnce(): Promise<void> {
    await refreshPeers();
    dropCurrentIfStaleLocal();
  }

  function startLocalPeersPoll(): void {
    if (localPeersTimer) return;
    localPeersTimer = setInterval(() => {
      // 后台标签页不轮询(省流量);回到前台由下一次 tick 补上。
      // 正在投屏时也跳过:那一刻 startCastPoll 已在 2s 拉目标状态,别叠加请求。
      if (document.hidden || remoteStates.size > 0 || localPeersRefreshing) return;
      localPeersRefreshing = true;
      void refreshLocalPeersOnce().catch(() => {}).finally(() => { localPeersRefreshing = false; });
    }, LOCAL_PEERS_POLL_MS);
  }
  function stopLocalPeersPoll(): void {
    if (localPeersTimer) { clearInterval(localPeersTimer); localPeersTimer = null; }
  }
  /** 打开「流转播放」时立刻刷一次(不等下一个 tick)。 */
  async function refreshPeersNow(): Promise<void> {
    if (localPeersRefreshing) return;
    localPeersRefreshing = true;
    try { await refreshLocalPeersOnce(); } catch { /* 网络失败保持上次列表 */ }
    finally { localPeersRefreshing = false; }
  }

  // 离线 DLNA 设备 / 成员全离线的群组 / 断开的 sendspin 客户端**同样保留**(带「离线」
  // 标记),不再剪掉;local(本机)恒显示。
  // 设备重新上线时后端发 peer_available/peer_registered 会把它加回列表。
  // 额外剔除该用户「按用户级隐藏」的设备/群组(不影响 disabled 与授权),并应用
  // 该用户的「按用户级改名」(REST 与 WS 推送统一在此应用,保证改名不被 WS 覆盖)。
  function filterVisiblePeers(list: any[]): any[] {
    const hidden = hiddenPeers.value;
    const overrides = nameOverrides.value;
    // 组是「容器」不是「内容物」:成员全离线 / 空组也必须显示(否则空组没法拖设备进去),
    // 只在行上标注状态;**离线设备同样全量保留**(不再按 available 剪裁),
    // 由 UI 自己决定是否打「离线」标记 —— 数据层不再替 UI 决定「看不见」。
    return markStaleLocalPeersOffline(list || [])
      .filter((p) => !hidden.has(p.peerId))
      .map((p) => (overrides[p.peerId] ? { ...p, name: overrides[p.peerId] } : p));
  }

  // ==================== 切换器视图:只列在线目标 + 按 meta.order 排序 + 本机置顶 ====================
  // 排序唯一来源是服务端 `meta.order`(本机 0 / 群组 10 / 设备 20+),不再写协议判断。
  // 「自己那条」仍强制置顶(与「本机」角标一起构成视角标识);sort 稳定,
  // 同 order 的多台设备保持后端顺序。
  //
  // 与 HA 卡片的流转播放同口径:只展示**在线**(available !== false)的目标,
  // 离线设备 / 离线客户端一律不出现在选择器里(数据层 peers 仍保留离线行,管理页照常
  // 显示「离线」标记)。例外两处恒保留:①「自己那条」本机(Web 播放器 UI 的落点);
  // ② 群组(容器,成员全离线/空组也要能点进去管理成员)。判定收口在 isVisibleInSwitcher。
  const peersForSwitcher = computed(() => {
    const own = localPeerId.value;
    const list = [...(peers.value || [])].filter((p: any) => isVisibleInSwitcher(p, own));
    list.sort((a: any, b: any) => peerTargetMeta(a).order - peerTargetMeta(b).order);
    const i = list.findIndex((p: any) => p.peerId === own);
    if (i <= 0) return list;
    return [list[i], ...list.slice(0, i), ...list.slice(i + 1)];
  });

  /** 当前受控目标已离线(不在切换器可见列表)时的保底:自动切到下一台在线目标,
   *  没有则回本机并清掉偏好。refreshPeers / peer_snapshot / peer_unavailable 共用。 */
  function ensureCurrentPeerVisible(): void {
    const cur = currentPeerId.value;
    if (!cur || cur === localPeerId.value) return;
    const visible = peersForSwitcher.value;
    if (visible.some((p: any) => p.peerId === cur)) return;
    removeRemoteState(cur);
    const next = visible.find((p: any) => p.available !== false && p.peerId !== localPeerId.value);
    if (next) { void switchPeer(next.peerId).catch(() => {}); return; }
    currentPeerId.value = localPeerId.value;
    localStorage.removeItem(PREFERRED_PEER_KEY);
    resyncVolumeForPeer(localPeerId.value);
  }

  /** 切换器一行的显示名(优先级:**用户改名 > 设备名片 > 上报名 > 兜底**):
   *  - 非本机 peer → 设备名(name,已套用用户改名);
   *  - 自己的本机实例(peerId 与本端一致)→ 用户改的名,没改过则「本机」;
   *  - 别的本机实例 → 同上,改过名就用改的名(名片退居副标题,不覆盖用户意图)。
   *  取名时优先按 instancePeerId 查:本机实例的改名/隐藏一律按「实例」存,
   *  而自己那条的 peerId 是账号级的 local:<uid>(专用于渲染与「自己那条」判定)。
   *  ⚠️ 末尾兜底绝不能是「本机」:「本机」是**只有 peerId 与本端一致时**才能用的
   *  身份词,别条实例兜底成它等于谎报设备;退回「客户端」由类别标签再补模块名。 */
  function peerDisplayName(p: any): string {
    if (p?.kind !== "local") return p?.name || "";
    const renamed = (p?.instancePeerId ? nameOverrides.value[p.instancePeerId] : "") || nameOverrides.value[p.peerId] || "";
    if (p.peerId === localPeerId.value) return renamed || gt("player.localPeer");
    return renamed || p?.model || p?.name || gt("layout.clientPeer");
  }

  /** 该行是否是「调用方自己那条」本机实例(用于渲染「本机」角标)。 */
  function isSelfPeer(p: any): boolean {
    return p?.kind === "local" && p?.peerId === localPeerId.value;
  }

  // ==================== 按用户级隐藏偏好 ====================
  // 仅影响本人播放器切换弹窗;不禁用设备,独立于权限。单一数据源即 hiddenPeers。
  async function loadHiddenPrefs(): Promise<void> {
    try {
      const res = await api.get("/rest/api/v1/player-prefs/hidden");
      hiddenPeers.value = new Set(res.data?.peerIds || []);
    } catch { hiddenPeers.value = new Set(); }
  }
  function isPeerHidden(peerId: string): boolean {
    return hiddenPeers.value.has(peerId);
  }
  // 乐观更新隐藏状态并持久化;失败回滚并重新拉取。
  async function setPeerHidden(peerId: string, hidden: boolean): Promise<boolean> {
    const next = new Set(hiddenPeers.value);
    if (hidden) next.add(peerId); else next.delete(peerId);
    hiddenPeers.value = next;
    // 立即对当前 peers 重新过滤:隐藏的立刻从切换列表消失,显示的立刻回来。
    peers.value = filterVisiblePeers(peers.value);
    try {
      await api.put("/rest/api/v1/player-prefs/hidden", { peerId, hidden });
      return true;
    } catch {
      await loadHiddenPrefs();
      return false;
    }
  }

  // 启动期 restoreCast() 与 refreshPeers() 会接连各拉一次全量 /v1/peers
  // (单次数百 KB)。二者间隔通常 <200ms,这里做 1.2s 内的响应共享,把首屏
  // 的设备列表请求从 2 次降到 1 次;WS 的 peer_snapshot 随后会再校正一次。
  const PEERS_SHARE_MS = 1200;
  let peersListInflight: Promise<any[]> | null = null;
  let peersListAt = 0;
  let peersListCache: any[] | null = null;
  function fetchPeerList(): Promise<any[]> {
    if (peersListCache && Date.now() - peersListAt < PEERS_SHARE_MS) {
      return Promise.resolve(peersListCache);
    }
    if (peersListInflight) return peersListInflight;
    // 启动期只要「是否在播 / 共几首 / 当前曲」,队列详情按块另取;完整响应在设备在播时
    // 可达 1.4MB(见后端 slimQueueForStartup)。
    peersListInflight = api.get("/rest/api/v1/peers?slim=1")
      .then((res) => {
        const list = res.data?.peers || [];
        peersListCache = list;
        peersListAt = Date.now();
        return list;
      })
      .finally(() => { peersListInflight = null; });
    return peersListInflight;
  }

  async function refreshPeers(): Promise<void> {
    try {
      const list = await fetchPeerList();
      peers.value = filterVisiblePeers(normalizeOwnLocalPeer(list));
      if (!peers.value.find(p => p.peerId === localPeerId.value)) {
        peers.value.unshift({
          peerId: localPeerId.value,
          kind: "local",
          name: gt("player.localPeer"),
          available: true,
          lastActiveAt: Date.now(),
        });
      }
      ensureCurrentPeerVisible();
    } catch {}
  }

  async function registerLocalPeer(): Promise<void> {
    const authStore = useAuthStore();
    if (!authStore.userId) return;
    try {
      // 连同「设备名片」一起上报:服务端据此把本机实例识别为「客户端」类别
      // (网页端只能给「浏览器 · 系统」,见 utils/deviceCard)。
      const card = getDeviceCard();
      await api.post("/rest/api/v1/peers/register", {
        name: authStore.username || gt("player.localPeer"),
        platform: card.platform,
        model: card.model,
      });
    } catch {}
    startHeartbeat();
  }

  // ==================== 按用户级改名 ====================
  // 每个用户给自己视角下的设备/群组起显示名,只影响本人界面与切换器;他人各自
  // 改名互不影响,设备原始名(alias/name)保持不变。需 renderer.use(播放器使用权限)。
  async function loadNamePrefs(): Promise<void> {
    try {
      const res = await api.get("/rest/api/v1/player-prefs/names");
      nameOverrides.value = res.data?.names || {};
    } catch { nameOverrides.value = {}; }
  }
  function getPeerName(peerId: string): string {
    return nameOverrides.value[peerId] || "";
  }
  function isPeerNameOverridden(peerId: string): boolean {
    return !!nameOverrides.value[peerId];
  }
  // 设置/清除我对某 peer 的显示名(name 空串=清除覆盖)。乐观更新,失败回滚。
  async function setPeerName(peerId: string, name: string): Promise<boolean> {
    const nameTrim = (name || "").trim();
    const prev = nameOverrides.value[peerId] || "";
    const next = { ...nameOverrides.value };
    if (nameTrim) next[peerId] = nameTrim; else delete next[peerId];
    nameOverrides.value = next;
    // 同步刷新切换器列表,让改名立即生效。
    refreshPeers();
    try {
      await api.put("/rest/api/v1/player-prefs/names", { peerId, name: nameTrim });
      return true;
    } catch {
      // 回滚 + 重新拉取。
      const rollback = { ...nameOverrides.value };
      if (prev) rollback[peerId] = prev; else delete rollback[peerId];
      nameOverrides.value = rollback;
      loadNamePrefs();
      return false;
    }
  }

  // ==================== 本机播放状态上报 (/local-status) ====================
  // 服务端曲末预热、跨端进度镜像都依赖这份上报（与 Flutter 客户端同口径）：
  // 播放/暂停/切歌/清空时立即报一次，在线期间每 4s 补报，保证 30s TTL 内有效。
  let localStatusTimer: ReturnType<typeof setInterval> | null = null;

  function localStatusPayload(): Record<string, unknown> {
    const song = localQueue.value[localIndex.value] || null;
    const vol = Math.round(Math.max(0, Math.min(1, volume.value)) * 100);
    if (!song) return { state: "STOPPED", position: 0, duration: 0, volume: vol };
    return {
      state: localIsPlaying.value ? "PLAYING" : "PAUSED_PLAYBACK",
      position: Math.max(0, Number(localCurrentTime.value) || 0),
      duration: Math.max(0, Number(localDuration.value || song.duration) || 0),
      volume: vol,
      // 远程歌(remote: 伪 id)无 DB 行，不上报 songId，避免服务端按 songId 对齐错位。
      ...(!song.streamUrl && song.id ? { songId: song.id } : {}),
    };
  }

  function reportLocalStatusNow(): void {
    const pid = localPeerId.value;
    if (!pid || !useAuthStore().userId) return;
    api.post(`/rest/api/v1/peers/${encodeURIComponent(pid)}/local-status`, localStatusPayload()).catch(() => {});
  }

  function startLocalStatusReporting(): void {
    stopLocalStatusReporting();
    if (!localPeerId.value || !useAuthStore().userId) return;
    reportLocalStatusNow();
    localStatusTimer = setInterval(reportLocalStatusNow, 4_000);
  }
  function stopLocalStatusReporting(): void {
    if (localStatusTimer) { clearInterval(localStatusTimer); localStatusTimer = null; }
  }

  function startHeartbeat(): void {
    stopHeartbeat();
    const pid = localPeerId.value;
    if (!pid || !useAuthStore().userId) return;
    api.post(`/rest/api/v1/peers/${encodeURIComponent(pid)}/heartbeat`).catch(() => {});
    heartbeatTimer = setInterval(() => {
      api.post(`/rest/api/v1/peers/${encodeURIComponent(pid)}/heartbeat`).catch(() => {});
    }, 30_000);
    startLocalStatusReporting();
  }
  function stopHeartbeat(): void {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    stopLocalStatusReporting();
  }

  /**
   * 主动告别:关标签页 / 页面卸载时告诉服务端「这个实例没人听了」。
   *
   * 为什么用 `fetch(..., { keepalive: true })` 而不是 `navigator.sendBeacon`:
   * sendBeacon **发不了自定义请求头**,而本接口要带 `Authorization: Bearer` 和
   * `x-mf-client-id`(后端靠后者定位是哪条实例)。keepalive fetch 是专门给
   * 「需要比页面活得更久、还要带头的请求」设计的,sendBeacon 的现代替代。
   *
   * 失败一律静默:这只是个优化通知,WS close 与 2 分钟心跳兜底仍会接管。
   */
  function reportOffline(): void {
    const pid = localPeerId.value;
    if (!pid || !useAuthStore().isLoggedIn) return;
    try {
      void fetch(`/rest/api/v1/peers/${encodeURIComponent(pid)}/offline`, {
        method: "POST",
        keepalive: true,
        headers: {
          "Content-Type": "application/json",
          // 2027-01-01:会话凭据改由 HttpOnly cookie 自动携带;自定义头用于过 CSRF 门槛。
          "X-MF-Requested-With": "web",
          "x-mf-client-id": getClientId(),
        },
        body: "{}",
      }).catch(() => {});
    } catch {
      /* 页面正在卸载,发不出去就算了 */
    }
  }

  // Switch the player bar + queue panel to a different peer.
  // This is a PURE UI operation: it only changes currentPeerId. Neither
  // state machine is touched — 本机 keeps playing, every DLNA device and
  // player group keeps playing. The UI computed properties
  // (queue/isPlaying/currentTime/...) automatically re-route to the newly
  // selected peer's state machine.
  async function switchPeer(peerId: string): Promise<void> {
    if (peerId === currentPeerId.value) return;
    // 「另一台本机实例」(安卓 / Windows / 别的浏览器标签页)与 DLNA 等一样是独立播放端,
    // 走同一条遥控路径;只有「自己那条」才留在本机分支。
    const isOtherLocal = peerId.startsWith("local:") && peerId !== localPeerId.value;
    // 是否远端只认 meta.remote(非本机);列表未加载时按「非自己那条本机」兜底。
    const known = peers.value.find((x: any) => x.peerId === peerId);
    const isRemoteTarget = known
      ? (known.kind === "local" ? isOtherLocal : peerTargetMeta(known).remote)
      : isOtherLocal || !peerId.startsWith("local:");
    if (isRemoteTarget) {
      // Switching UI to control a remote peer (DLNA device, player group,
      // AirPlay device, Sendspin client or another local instance). If we don't yet have a RemoteState for it (e.g. it's a
      // device HA started playing on, or a group that was playing), create one
      // and pull its queue so the UI mirrors what's playing, and start polling
      // it. 本机 Howl and all other peers are NOT touched.
      let st = remoteStates.get(peerId);
      if (!st) {
        let name = peerId.startsWith("group:") ? gt("player.device.group")
          : peerId.startsWith("airplay:") ? gt("player.device.airplay") : gt("player.device.player");
        try {
          const p = peers.value.find(x => x.peerId === peerId);
          // 统一取显示名:本机实例(改名 > 设备名片 > 上报名)/ 其它设备(name)。
          if (p) name = peerDisplayName(p);
        } catch {}
        st = ensureRemoteState(peerId, name);
        await syncCastQueueFromBackend(st);
        const song = st.queue[st.index];
        if (song) loadCastLyrics(st, song.id);
        st.lastScrobbledSongId = song?.id || "";
        startCastPoll(st);
      }
      currentPeerId.value = peerId;
      // 切到别的播放端：本机预取作废（对端有自己的出流链路）。
      resetPrefetch();
      // 显式切到远端:记录偏好,后续会话才恢复该端。
      localStorage.setItem(PREFERRED_PEER_KEY, peerId);
      // 流转/切换受控目标:立即从新目标端重新拉取音量,消除跨端单例污染。
      resyncVolumeForPeer(peerId);
      // If the player we switched to is already playing, mirror the queue panel.
      if (isRemotePeer.value && activeRemote.value?.isPlaying) autoshowQueue();
    } else {
      // Switching UI back to本机. Every remote peer keeps playing on its
      // own. 本机 state is already intact (Howl kept playing if it was
      // playing). Just flip the UI pointer — the computed properties will
      // show本机 state again.
      currentPeerId.value = peerId;
      // 显式回到本机:清偏好,下次会话不会被残留远端队列抢走。
      localStorage.removeItem(PREFERRED_PEER_KEY);
      // 回本机:恢复本机音量(控制远端期间单例被远端读数占用过)。
      resyncVolumeForPeer(localPeerId.value);
      // 切回本机且仍在播：恢复下一首预取（切换期间被 resetPrefetch 停掉了）。
      scheduleNextPrefetch();
      if (localIsPlaying.value) autoshowQueue();
    }
  }

  // Restore the local queue + index + play mode from the backend's
  // local_queues store. Called on tab reopen. Does NOT auto-resume playback.
  async function restoreLocalPeer(): Promise<void> {
    const pid = localPeerId.value;
    if (!pid || !useAuthStore().userId) return;
    try {
      const res = await api.get(`/rest/api/v1/peers/${encodeURIComponent(pid)}/queue`);
      const snap = res.data || {};
      if (Array.isArray(snap.items) && snap.items.length > 0) {
        localQueue.value = snap.items.map(queueItemToSong);
        if (typeof snap.currentIndex === "number") localIndex.value = snap.currentIndex;
        if (typeof snap.playMode === "string") {
          localPlayMode.value = snap.playMode as PlayMode;
          localStorage.setItem("playMode", localPlayMode.value);
        }
        localPreProbe.value = snap.preProbe ?? null;
        const song = localQueue.value[localIndex.value];
        if (song) loadLocalLyrics(song);
      }
    } catch {}
  }

  // One-shot init for the local peer: register, restore queue, connect WS,
  // fetch the peer list. Called once from MainLayout onMounted after login.
  async function initLocalPeer(): Promise<void> {
    const authStore = useAuthStore();
    if (!authStore.userId) return;
    if (remoteStates.size === 0) currentPeerId.value = localPeerId.value;
    await registerLocalPeer();
    await restoreLocalPeer();
    await loadHiddenPrefs();
    await refreshPeers();
    connectPeerWs();
    // 客户端实例的状态靠轮询自动跟上(WS 推的是摘要,取不到当前曲),并负责把
    // 已退出的客户端从选择列表踢出(见 refreshLocalPeersOnce)。
    startLocalPeersPoll();
  }

  function connectPeerWs(): void {
    disconnectPeerWs();
    const authStore = useAuthStore();
    if (!authStore.isLoggedIn) return;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    try {
      // clientId = 本标签页的临时端 ID,WS 侧据此只推「本实例自己的」本机播放器事件
      // (同账号其它标签页/客户端的队列变动不会串到这里)。会话凭据由同源 HttpOnly
      // cookie 随 upgrade 请求自动携带(2027-01-01),URL 不再带 token。
      peerWs = new WebSocket(`${proto}//${location.host}/ws?clientId=${encodeURIComponent(getClientId())}`);
    } catch { return; }
    peerWs.onmessage = (ev) => {
      peerWsLastMsgAt = Date.now();
      let msg: any;
      try { msg = JSON.parse(ev.data); } catch { return; }
      switch (msg.type) {
        case "peer_snapshot":
          peers.value = filterVisiblePeers(normalizeOwnLocalPeer(msg.peers || []));
          if (!peers.value.find(p => p.peerId === localPeerId.value)) {
            peers.value.unshift({ peerId: localPeerId.value, kind: "local", name: gt("player.localPeer"), available: true, lastActiveAt: Date.now() });
          }
          // 启动 5s 内 peer 注册晚于前端恢复窗口:后端把队列恢复到内存后,
          // WS 一推 peer_snapshot 就再补一次恢复,幂等(remoteStates 已跟踪的
          // 跳过,currentPeerId 已设则不抢)。
          if (currentPeerId.value === localPeerId.value
            && (msg.peers || []).some((p: any) => p.kind !== "local" && p.queue?.isActive && !remoteStates.has(p.peerId))) {
            void restoreCast().catch(() => {});
          }
          ensureCurrentPeerVisible();
          break;
        case "playlist_appended":
          playlistAppended.value = {
            playlistId: String(msg.playlistId || ""),
            count: Number(msg.count || 0),
            matched: Number(msg.matched || 0),
            peerId: String(msg.peerId || ""),
            at: Date.now(), // 同一歌单连补两次也要能触发第二次 watch
          };
          break;
        case "peer_registered":
        case "peer_available": {
          const p = msg.peer ? normSelfPeer(msg.peer) : null;
          if (!p) break;
          const idx = peers.value.findIndex(x => x.peerId === p.peerId);
          if (idx >= 0) peers.value[idx] = { ...peers.value[idx], ...p, ...(nameOverrides.value[p.peerId] ? { name: nameOverrides.value[p.peerId] } : {}) };
          else if (!hiddenPeers.value.has(p.peerId)) peers.value.push({ ...p, ...(nameOverrides.value[p.peerId] ? { name: nameOverrides.value[p.peerId] } : {}) });
          break;
        }
        case "peer_unavailable": {
          const p = msg.peer;
          if (!p) break;
          if (p.kind === "local") {
            // 本机实例(客户端 / 网页):**不删行**,只标离线。
            // 「自己那条」必须恒在(删了播放器 UI 会失去落点);管理页的
            // 「客户端」模块仍列出该行并打「离线」标签(与 DLNA 区块一致),
            // 「流转播放」的选择器(peersForSwitcher)只列在线目标(自己那条与群组除外)。
            // 重新心跳/注册时由 peer_available 把状态置回。
            const pid = normPeerId(p.peerId || "");
            const i = peers.value.findIndex(x => x.peerId === pid);
            if (i >= 0) peers.value[i] = { ...peers.value[i], available: false };
            ensureCurrentPeerVisible();
            break;
          }
          // 离线设备**不再删行**:与上面的 local 分支一致,只把该 peer 标成
          // available=false 留在列表里(管理页照常显示,由 UI 打「离线」标记);
          // 重新上线由 peer_available / peer_registered 把状态置回。
          {
            const i = peers.value.findIndex(x => x.peerId === p.peerId);
            if (i >= 0) peers.value[i] = { ...peers.value[i], available: false };
          }
          // 当前播放设备离线 → 自动切换到下一个**在线**设备;无在线则回本机。
          ensureCurrentPeerVisible();
          // 回收离线设备残留的 RemoteState(pollTimer 2s + tickTimer 250ms),
          // 与 castClearQueue/stopCast 同款清理,避免定时器永久空转与状态泄漏。
          // 设备重新上线/再次投屏时 ensureRemoteState 自动重建,无需保留。
          removeRemoteState(p.peerId);
          break;
        }
        case "peer_queue_changed": {
          const pid = normPeerId(msg.peer_id);
          const idx = peers.value.findIndex(x => x.peerId === pid);
          if (idx >= 0) peers.value[idx].queue = msg.queue;
          // 预探测状态位透传 → 右上角轻提示实时跟随(含枯竭/恢复)。
          const pst = remoteStates.get(pid);
          if (pst) pst.preProbe = msg.queue?.preProbe ?? null;
          // 本机 peer:状态位存 localPreProbe(本机链路也吃服务端预探测)。
          if (pid === localPeerId.value) {
            localPreProbe.value = msg.queue?.preProbe ?? null;
          }
          break;
        }
        case "peer_queue_cleared": {
          const pid = normPeerId(msg.peer_id);
          const idx = peers.value.findIndex(x => x.peerId === pid);
          if (idx >= 0) peers.value[idx].queue = { items: [], currentIndex: -1, playMode: "shuffle", isActive: false };
          break;
        }
        // sendspin 设备音量/静音变化(别的端/HA/客户端改了音量):同步 peer 缓存里的
        // 音量条,无需等下一次 /status。**当前受控设备不动** —— 它的音量由 status 轮询
        // ＋ volumeIssuedAt 防抖统一管(见 startCastPoll),这里再写会与拖拽下发窗口打架。
        case "peer_volume_changed": {
          const pid = normPeerId(msg.peer_id);
          const idx = peers.value.findIndex(x => x.peerId === pid);
          if (idx >= 0 && pid !== currentPeerId.value) {
            peers.value[idx] = {
              ...peers.value[idx],
              ...(typeof msg.volume === "number" ? { volume: msg.volume } : {}),
              ...(typeof msg.muted === "boolean" ? { muted: msg.muted } : {}),
            };
          }
          break;
        }
        case "queue_changed": {
          // DLNA 设备 / 播放器群组 / AirPlay 设备 / Sendspin 客户端的队列变更(src 发裸 device_id=裸 id):
          // 同步播放器切换器列表中的队列显示,无需手动刷新。
          const devId = msg.device_id;
          const idx = peers.value.findIndex(x =>
            (x.peerId === `dlna:${devId}` || x.peerId === `group:${devId}` || x.peerId === `airplay:${devId}` || x.peerId === `sendspin:${devId}`));
          if (idx >= 0) peers.value[idx].queue = msg.queue;
          const qst = idx >= 0 ? remoteStates.get(peers.value[idx].peerId) : undefined;
          if (qst) qst.preProbe = msg.queue?.preProbe ?? null;
          break;
        }
        // Group events (播放器群组页 + 播放器切换器):refresh on create/rename/
        // member change,remove on delete. Bumps groupVersion so the Groups page
        // can reload without polling.
        case "group_changed":
        case "group_deleted":
          groupVersion.value++;
          refreshPeers();
          break;
        // 收藏(我喜欢)是 per-user 状态:同账号的 Windows / 安卓客户端、
        // 其它标签页点了红心,服务端用 sendToUser 定向推到这里,本端 Set 跟着变,
        // 红心实时亮/灭,无需轮询 getStarred2。
        case "song_starred": {
          useFavoritesStore().applyExternalStarred(
            Array.isArray(msg.songIds) ? msg.songIds : [],
            !!msg.starred,
            Array.isArray(msg.albumIds) ? msg.albumIds : [],
            Array.isArray(msg.artistIds) ? msg.artistIds : [],
          );
          break;
        }
      }
    };
    peerWs.onopen = () => {
      // 连接成功复位退避,并开始心跳/看门狗。
      peerWsReconnectDelay = PEER_WS_RECONNECT_MIN;
      peerWsLastMsgAt = Date.now();
      startPeerWsPing();
    };
    peerWs.onclose = () => {
      stopPeerWsPing();
      if (peerWsReconnectTimer) clearTimeout(peerWsReconnectTimer);
      const delay = peerWsReconnectDelay;
      peerWsReconnectDelay = Math.min(peerWsReconnectDelay * 2, PEER_WS_RECONNECT_MAX);
      peerWsReconnectTimer = setTimeout(() => {
        peerWsReconnectTimer = null;
        if (currentPeerId.value) connectPeerWs();
      }, delay);
    };
    peerWs.onerror = () => { try { peerWs?.close(); } catch {} };
  }
  // 心跳:空闲时也保持「有来有回」;看门狗:超阈值无帧即判半开,主动关闭触发重连。
  function startPeerWsPing(): void {
    stopPeerWsPing();
    peerWsPingTimer = setInterval(() => {
      const ws = peerWs;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - peerWsLastMsgAt > PEER_WS_LIVENESS_TIMEOUT_MS) {
        console.warn("[player] peer WS liveness timeout → force reconnect");
        try { ws.close(); } catch {}
        return;
      }
      try { ws.send(JSON.stringify({ type: "ping" })); } catch {}
    }, PEER_WS_PING_INTERVAL_MS);
  }
  function stopPeerWsPing(): void {
    if (peerWsPingTimer) { clearInterval(peerWsPingTimer); peerWsPingTimer = null; }
  }
  function disconnectPeerWs(): void {
    stopPeerWsPing();
    if (peerWsReconnectTimer) { clearTimeout(peerWsReconnectTimer); peerWsReconnectTimer = null; }
    if (peerWs) {
      peerWs.onclose = null;
      try { peerWs.close(); } catch {}
      peerWs = null;
    }
  }

  function teardownPeer(): void {
    stopHeartbeat();
    // Stop polling every tracked remote peer.
    remoteStates.forEach(st => stopCastPoll(st));
    stopLocalPeersPoll();
    disconnectPeerWs();
  }

  // Bumped by the WS handler on group_changed / group_deleted so the
  // 播放器群组 page can reactively reload.
  const groupVersion = ref(0);

  return {
    // UI-routed computed (auto-switch based on currentPeerId)
    queue, currentIndex, isPlaying, currentTime, duration, playMode,
    lyrics, currentLyricLine, currentLyricIndex,
    currentSong, progress,
    // shared UI state
    volume, showLyrics, showPlaylist, playModeVisible,
    // cast indicators
    castActive, castDeviceName,
    // 歌单自动补齐回执
    playlistAppended,
    // 预探测状态位(右上角轻提示)
    activePreProbe, activePreProbePeerName,
    // peer system
    currentPeerId, peers, localPeerId, currentPeer, currentPeerName,
    peersForSwitcher, peerDisplayName, isSelfPeer,
    switchPeer, refreshPeers, refreshPeersNow, initLocalPeer, restoreLocalPeer, teardownPeer,
    reportOffline,
    // 按用户级隐藏
    hiddenPeers, loadHiddenPrefs, isPeerHidden, setPeerHidden,
    // 按用户级改名
    loadNamePrefs, getPeerName, isPeerNameOverridden, setPeerName,
    // group events (播放器群组页刷新信号)
    groupVersion,
    // UI-routed controls
    playSong, addToQueue, playQueue, playShuffledPlaylist, setContentOrigin, togglePlay, next, prev,
    seek, seekPercent, setVolume, cyclePlayMode,
    // 学习模块控制(倍速 / ±15 秒 / 进度上报)
    studyRate, setStudyRate, skipBy, isStudyPlaying, reportStudyProgress,
    // 倍速:远端(投屏播放器/群组)与本地共用同一控件,落点由当前播放端决定
    uiPlaybackRate, setPlaybackRate, canSetPlaybackRate,
    // 能力位(阶段 5.2c):控件按设备声明渲染;缺失 = 全支持
    activeCapabilities, canSeekRemote, canVolumeRemote, canPauseRemote, canNextPrevRemote,
    removeFromQueue, clearQueue, getCoverUrl, loadLyrics, updateCurrentLyric,
    toggleLyrics, togglePlaylistPanel, togglePlayMode,
    // cast lifecycle (投屏)
    startCast, stopCast, restoreCast,
  };
});
