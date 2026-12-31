import { Hono } from "hono";
import { createHash } from "node:crypto";
import { db, sqlite } from "../../db/index.js";
import { users, songs, albums, artists, playlists, playlistSongs, userFavoriteSongs, userFavoriteAlbums, userFavoriteArtists, playlistFavorites, playHistory, mediaSources, userRatings, userPlayQueues } from "../../db/schema.js";
import { eq, like, sql, or, and, isNotNull, inArray, asc, desc, gt, ne } from "drizzle-orm";
import fs from "fs";
import path from "node:path";
import os from "node:os";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { getLyricsForSongId, getLyricsForSong, lrcToStructured } from "../../services/lyrics.js";
import { notifyScrobble, dedupeScrobbleDispatch, dedupePlayDispatch } from "../../plugins/scrobblers.js";
import { getPlaylistCover, cacheRemoteCover, clearPlaylistCoverCache, resolveCoverFile } from "../../services/playlistCover.js";
import { deletePlaylistCascade } from "../../services/playlistDelete.js";
import { recordPlay } from "../../services/playHistory.js";
import { notifyUserPlaylistRead, resolvePlaylistForActor } from "../../services/smartShuffle/userPlaylists.js";
import { fetchCoverForSong, prefetchCoverForSong } from "../../services/covers.js";
import { isImportedPlaylist, isPluginSyncPlaylist } from "../../utils/playlist.js";
import { songSourceInfo, attachGroupSources, resolveSongCover } from "../../utils/songSource.js";
import { getSetting } from "../../services/settings.js";
import { withAtempo, contentToStreamSec } from "../../services/player/playbackSpeed.js";
import { setFlowProgress, clearFlowProgress } from "../../services/player/flowProgress.js";
import { isFixedRecommendPlaylist } from "../../services/plugin/fixedRecommend.js";
import { getRandomSongsConfig } from "../../services/plugin/randomSongs.js";
import { readCoverFile } from "../../services/coverCache.js";
import { loadAndRenderCover, getCoverPressure, buildCoverPressureHeaders } from "../../services/coverImage.js";
import { dailyRecommendTag } from "../../services/pluginAccess.js";
import { refreshPlaylistCounts } from "../../services/plugin/shared.js";
import { runPlaylistAutoMatch } from "../../services/playlist/autoMatch.js";
import { getArtistListVersion } from "../../utils/artistListCache.js";
// A3：cast 会话表在 services/castSession.ts，回环取流在 services/source/loopbackStream.ts
// （两者都是协议无关的基础设施，随 native DLNA 子系统搬出）。
import { resolveCastToken, resolveCastSession } from "../../services/castSession.js";
import { resolveRawStreamToken, loopbackBase, loopbackRawStreamUrl } from "../../services/source/loopbackStream.js";
import { isBlockedCoverProxyUrl } from "../../utils/ssrf.js";
import { findFallbackStream, resolveRemotePlayableStream, markPlayContentVerified, isPlayContentVerified, markUnplayable, clearDeadPersistedUrl, markUrlDead, getCachedPlayability } from "../../services/source/online/streamFallback.js";
import { resolvePreferredSong } from "../../services/source/preferredSource.js";
// 出流与后台预取**共用同一份**源解析推导(见 services/source/networkInput.ts 文件头)。
import { resolveLocalFilePath, resolveNetworkInput, getWebDAVUrl, isWebDAVSourceSong } from "../../services/source/networkInput.js";
import { getPrefetchGraceMs } from "../../services/source/streamBufferConfig.js";
import { isStreamSourceAllowed } from "../../services/source/online/streamSourcePriority.js";
import { parseSongPath } from "../../utils/localSourceProbe.js";
// 方案A(2026-12-11)：渐进填充容器。这里**静态**导入两个同步入口 —— 路由必须在
// 发出响应的同一 tick 决定「复用已有填充 / 新开一条 / 并发已满(502)」，动态 import
// 会把这段判定推到微任务之后，且失败态判定必须是同步的。
// bufferedFetch 不 import 本层(分层单向)，静态导入无环。
import {
  abortMemFill,
  appendMemFill,
  bufferedInFlightBytes,
  claimFillDriver,
  finishMemFill,
  getMemFill,
  getMemFillByToken,
  resolveFillTokenAlias,
  startMemFill,
  streamBufferBudgetBytes,
} from "../../services/source/bufferedFetch.js";
import type { MemFill } from "../../services/source/bufferedFetch.js";
import {
  bindLoopbackBase,
  prefetchHit,
} from "../../services/source/prefetchCache.js";
import { judgeBuffer } from "../../services/contentJudge/judge.js";
import { rememberRealTags } from "../../services/contentJudge/anchor.js";
import { isOnlineJudgeSong } from "../../services/contentJudge/scope.js";
import { getConfiguredProvider } from "../../services/source/online/index.js";
import { permMiddleware } from "../../middleware/auth.js";
import { PERM, hasPerm } from "../../services/access.js";
import { decideTranscode, spawnTranscoder, TRANSCODE_MIME } from "../../services/transcode.js";
// 类型专用导入（编译期擦除，不引入运行时依赖；实现体一律动态 import，见各出流函数）。
import type { ChannelCodec } from "../../services/audio/pipeline.js";
import type { FadeConfig } from "../../services/audio/fades.js";
import type { FlowItem, FlowItemResolved } from "../../services/audio/flow.js";
import type { PipelineChannel } from "../../services/audio/pipelineSwitches.js";
import { createLogger } from "../../utils/logger.js";
import { songsSearchPrefilterCondition } from "../../utils/searchFts.js";
import { sendToUser } from "../../services/ws/index.js";
import { getPlaybackSpeed } from "../../services/player/playbackSpeed.js";

const log = createLogger("REST-STREAM");

// 后台预取把整曲放进 membuf 后要拼回环 URL;把它用的 loopbackBase 交给预取模块,
// 保证预取登记的 URL 与这里出流用的**同源**(端口/协议不会两套)。
bindLoopbackBase(loopbackBase);

// [A3 2026-12-10] 出流「活着」登记（notePeerActivity / peerActiveWithin）随 native
// DLNA 发现一起删除：设备在线态由 MA 的 player 表给出（ma/dlnaDeviceView.ts 的台账
// + `players/all` 同步），不再需要「出流字节豁免 SSDP 离线判定」这层补丁 ——
// 本进程已经不做 SSDP，也没有「漏报即被剪掉」的判定链。
// 因此原先的 noteActivityStream 包装一并删除（唯一调用点在 /rest/dlna/stream 的
// cast 分支，直接返回 serveCastStream 的结果）。

// ==================== ffmpeg 出流看门狗(B 项:兜底回收僵死进程) ====================
//
// serveFfmpegPipe 起的 ffmpeg 在「正常结束 / 客户端 abort / stdout close」三条路径上
// 都有 kill 联动;但当上游 HTTP 源卡住(既不产字节、也不退出、也不 abort)时,进程会
// 一直活着:stdout 无字节 → 无 close → 无 abort → 无人 kill。它占着并发槽(再播别的
// 就报「并发已满」)且常驻内存(每进程 +2.6MB 级)。这里用「模块级注册表 + 周期对账器」
// 兜底(同 peer.reconcile / pruneOrphans 模式,不依赖空闲):
//   ① spawn 时登记,exit/error 时注销;
//   ② stdout 每有字节即刷新 lastDataAt(卡死只看「字节有没有在走」);
//   ③ 对账器周期扫描,命中「连续 FFMPEG_IDLE_KILL_MS 无 stdout 字节」或
//      「存活超过 FFMPEG_HARD_MAX_MS」即 SIGKILL 并注销;
//   ④ 响应流被取消(客户端停读)时也 kill(见 killOnCancel)。
// serveFfmpegPipe 只服务「单曲出流」,进程寿命上界 = 单曲时长,故硬性总时长取 6h(纯兜底)。
// 不做启动对账:重启后旧进程已随容器消失,无残留可清。
/** 连续无 stdout 字节多久判定为卡死(毫秒)。90s:远长于正常首字节间隔(拉流 + 首帧解码
 *  通常 <10s),又远短于一首歌,能在占住并发槽后尽快回收。 */
export const FFMPEG_IDLE_KILL_MS = 90_000;
/** 单条出流硬性总时长上限(毫秒)。serveFfmpegPipe 只服务单曲,6h 纯兜底;
 *  健康流不触发(只要持续有字节,lastDataAt 一直刷新)。 */
export const FFMPEG_HARD_MAX_MS = 6 * 60 * 60 * 1000;
/** 对账周期(毫秒)。30s 一轮,兼顾及时性与常驻开销(每轮只遍历在途进程)。 */
const FFMPEG_RECONCILE_INTERVAL_MS = 30_000;

interface FfmpegPipeEntry {
  child: ChildProcess;
  songId?: string;
  source: string;
  startedAt: number;
  lastDataAt: number;
}

const ffmpegPipes = new Map<number, FfmpegPipeEntry>();
let ffmpegPipeSeq = 0;

/** 登记一条在途 ffmpeg 出流(①②);exit/error 自动注销。返回注册表 key。 */
export function registerFfmpegPipe(child: ChildProcess, info: { songId?: string; source: string }): number {
  const key = ++ffmpegPipeSeq;
  const entry: FfmpegPipeEntry = { child, songId: info.songId, source: info.source, startedAt: Date.now(), lastDataAt: Date.now() };
  ffmpegPipes.set(key, entry);
  try { child.stdout?.on("data", () => { entry.lastDataAt = Date.now(); }); } catch { /* stdout 不可用则退化为只看硬性总时长 */ }
  child.once("exit", () => { ffmpegPipes.delete(key); });
  child.once("error", () => { ffmpegPipes.delete(key); });
  return key;
}

/** 执行一轮对账(③):命中卡死/超时即 SIGKILL + 注销。返回本轮强杀数。
 *  now 可注入(测试用假时刻驱动,避免真实等待)。 */
export function reconcileFfmpegPipes(now: number = Date.now()): number {
  let killed = 0;
  for (const [key, e] of ffmpegPipes) {
    const idleMs = now - e.lastDataAt;
    const aliveMs = now - e.startedAt;
    const idleDead = idleMs >= FFMPEG_IDLE_KILL_MS;
    const hardDead = aliveMs >= FFMPEG_HARD_MAX_MS;
    if (!idleDead && !hardDead) continue;
    log.warn("ffmpeg 出流看门狗强杀", { songId: e.songId, source: e.source, idleMs, aliveMs, reason: hardDead ? "hard-max" : "idle" });
    try { e.child.kill("SIGKILL"); } catch { /* 可能已退出 */ }
    ffmpegPipes.delete(key);
    killed++;
  }
  return killed;
}

let ffmpegReconcilerTimer: ReturnType<typeof setInterval> | null = null;

/** 启动周期对账器(幂等,③)。不做启动对账。 */
export function startFfmpegReconciler(): void {
  if (ffmpegReconcilerTimer) return;
  ffmpegReconcilerTimer = setInterval(() => {
    try { reconcileFfmpegPipes(); } catch (e: any) { log.error("ffmpeg 看门狗对账出错", { err: e?.message || e }); }
  }, FFMPEG_RECONCILE_INTERVAL_MS);
  ffmpegReconcilerTimer.unref();
}

/** ④ 响应流被取消(客户端停止读取 / 连接半关)时回调 onCancel。
 *  toWeb 的 cancel 只 destroy(child.stdout),ffmpeg 未必因 EPIPE 立即退出;残留进程
 *  仍占并发槽,故这里显式 kill。字节透传,不改内容。 */
function killOnCancel(stream: any, onCancel: () => void): any {
  let reader: any;
  try { reader = stream.getReader(); } catch { return stream; }
  return new ReadableStream({
    async pull(controller: any) {
      try {
        const { done, value } = await reader.read();
        if (done) { try { controller.close(); } catch { /* ignore */ } return; }
        controller.enqueue(value);
      } catch (e) { try { controller.error(e); } catch { /* ignore */ } }
    },
    cancel(reason: any) {
      try { onCancel(); } catch { /* ignore */ }
      return reader.cancel(reason).catch(() => {});
    },
  });
}

// ---------- 测试钩子 ----------
/** 清空注册表(并强杀其子进程),供测试隔离。 */
export function _resetFfmpegPipesForTest(): void {
  for (const e of ffmpegPipes.values()) { try { e.child.kill("SIGKILL"); } catch { /* ignore */ } }
  ffmpegPipes.clear();
}
/** 当前在途出流条数,供测试断言「已注销」。 */
export function _ffmpegPipeCountForTest(): number { return ffmpegPipes.size; }

export const restRoutes = new Hono();

// OpenSubsonic clients (libopensonic/MA) POST form-encoded params with .view suffixes.
// Parse the form body once and merge into query params via c.set(), mirroring
// Navidrome's postFormToQueryParams middleware. getParam() reads merged values.
const paramKey = "mergedParams" as const;
restRoutes.use("*", async (c, next) => {
  try {
    const merged: Record<string, any> = {};
    for (const [k, v] of new URL(c.req.url).searchParams.entries()) {
      if (k in merged) {
        if (Array.isArray(merged[k])) merged[k].push(v);
        else merged[k] = [merged[k], v];
      } else {
        merged[k] = v;
      }
    }
    const method = c.req.method;
    if (method === "POST" || method === "PUT" || method === "DELETE") {
      const ct = c.req.header("content-type") || "";
      if (ct.includes("application/x-www-form-urlencoded") || ct.includes("multipart/form-data") || ct === "") {
        const body = await c.req.parseBody().catch(() => ({})) as Record<string, any>;
        for (const [k, v] of Object.entries(body)) {
          if (k in merged) {
            if (Array.isArray(merged[k])) merged[k].push(v);
            else merged[k] = [merged[k], v];
          } else {
            merged[k] = v;
          }
        }
      }
    }
    c.set(paramKey, merged);
  } catch { c.set(paramKey, {}); }
  return next();
});

// Read a param from merged query+form params (Navidrome-style)
function getParam(c: any, name: string): string | undefined {
  const merged = c.get(paramKey) || {};
  const v = merged[name];
  if (Array.isArray(v)) return v[v.length - 1] as string;
  if (v !== undefined && v !== null) return String(v);
  return undefined;
}

/**
 * 解析 `timeOffset` 查询参数(秒,拖动 seek 用):
 * 接受小数(ffmpeg `-ss` 前置定位支持小数,0.1s 粒度;整秒时代的 floor 误差 <1s
 * 是「进度定位恒偏小」的来源之一)。非法/负值归 0,上限由调用方按时长钳制。
 */
function parseTimeOffset(c: any): number {
  const raw = parseFloat(getParam(c, "timeOffset") || "0");
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.round(raw * 10) / 10;
}

function getParams(c: any, name: string): string[] {
  const merged = c.get(paramKey) || {};
  const v = merged[name];
  if (Array.isArray(v)) return v.map(String);
  if (v !== undefined && v !== null) return [String(v)];
  return [];
}

const API_VERSION = "1.16.1";
const SERVER_VERSION = process.env.APP_VERSION || "1.0.0";
const MIME_MAP: Record<string, string> = {
  mp3: "audio/mpeg", flac: "audio/flac", wav: "audio/wav", aac: "audio/aac",
  ogg: "audio/ogg", m4a: "audio/mp4", wma: "audio/x-ms-wma", ape: "audio/ape",
  aiff: "audio/aiff", opus: "audio/opus",
};

// ==================== Helpers ====================

function ok(data: any = {}) {
  return { "subsonic-response": { status: "ok", version: API_VERSION, serverVersion: SERVER_VERSION, type: "MusicFlow", openSubsonic: true, ...data } };
}

function err(code: number, message: string) {
  return (c: any) => c.json({ "subsonic-response": { status: "failed", version: API_VERSION, serverVersion: SERVER_VERSION, type: "MusicFlow", openSubsonic: true, error: { code, message } } });
}

// Response body for a failed request. Subsonic clients inspect the body's
// status field, so a failed lookup MUST return status:"failed" — not
// ok({error}) which masks the failure behind a success envelope.
function fail(code: number, message: string) {
  return { "subsonic-response": { status: "failed", version: API_VERSION, serverVersion: SERVER_VERSION, type: "MusicFlow", openSubsonic: true, error: { code, message } } };
}

// /rest/stream 在回响应头前的显式失败一律 HTTP 404 + Subsonic failed 信封。
// 不能只回 HTTP 200 + JSON：Windows(media_kit/libmpv) 把 200 当音源托管后，拿到
// 非音频 JSON 会停在 idle 且 setUrl Future 永不终态 → 音频引擎死锁（歌名在走、
// 位置恒 0、不再发起新的 /rest/stream）。404 让 libmpv 明确报错、走客户端既有
// setUrl reject → 自动跳歌链，同时保留 Subsonic 客户端可读的 failed body。
function streamFail(c: any, code: number, message: string, status = 404) {
  return c.json(fail(code, message), status);
}

const ERR_NOT_FOUND = (what: string) => err(70, `${what} not found`);

function getStarredSet(userId?: string): Set<string> {
  if (!userId) return new Set();
  const favs = db.select().from(userFavoriteSongs).where(eq(userFavoriteSongs.userId, userId)).all();
  return new Set(favs.map(f => f.songId));
}

// OpenSubsonic setRating 的读取端:单条查询,用于单实体端点(getSong/getAlbum/getArtist)
// 回填 userRating。列表端点保持 0(客户端普遍忽略),避免逐条 N+1。
function getRatingValue(userId: string | undefined, itemType: string, itemId: string): number {
  if (!userId) return 0;
  return db.select({ rating: userRatings.rating }).from(userRatings)
    .where(and(eq(userRatings.userId, userId), eq(userRatings.itemType, itemType), eq(userRatings.itemId, itemId)))
    .get()?.rating ?? 0;
}

/**
 * 曲目封面的回退链终点:专辑封面 ref。
 *
 * 只要专辑行存在就返回 `al-<albumId>`,**不在曲目侧判断专辑有没有封面** ——
 * 最终图片一律由 getCoverArt 的 `al-` 分支解析:专辑自带封面用专辑封面,否则
 * 回退到同专辑首支带封面曲目的封面(与专辑详情页头部 albumCoverRef() 完全同源)。
 *
 * 此前这里只认专辑自带封面(album.cover_art 非空才返回),而专辑头部走的是带
 * 二级回退的 albumCoverRef(),于是出现「专辑头部有封面、下方曲目行却空白」的
 * 不一致——头部那张图正是二级回退借来的。
 *
 * 统一由 getCoverArt 单点解析还有两个好处:曲目列表不需要为每首歌再查一次
 * 「同专辑兄弟曲目」(避免 N+1);任何一处回退策略调整只改一处即可全链路生效。
 */
function resolveAlbumCover(albumId: string | null): string | undefined {
  if (!albumId) return undefined;
  const album = db.select({ id: albums.id }).from(albums).where(eq(albums.id, albumId)).get();
  return album ? `al-${album.id}` : undefined;
}

// Web/online-imported albums (go-music-dl etc.) cache their artwork on the
// song rows (songs.cover_art), not on the album row. Find the first song of an
// album that carries a cover so album pages can inherit that artwork.
function firstSongWithCover(albumId: string): string | undefined {
  const song = db.select({ id: songs.id }).from(songs)
    // 必须同时排除空串:cover_art = '' 的行会被 isNotNull 选中,但解析时拿不到文件。
    .where(and(eq(songs.albumId, albumId), isNotNull(songs.coverArt), ne(songs.coverArt, "")))
    .limit(1).get();
  return song?.id;
}

// Resolve the displayable cover ref for an album: its own cover (al-<id>), or
// the first song-with-cover's ref (so-<id>) so imported albums aren't blank.
function albumCoverRef(a: any): string | undefined {
  if (a?.coverArt) return `al-${a.id}`;
  const songId = firstSongWithCover(a?.id);
  return songId ? `so-${songId}` : undefined;
}

// OpenSubsonic Child for a song
function songToChild(s: any, starredSet?: Set<string>, rating?: number): any {
  const starred = starredSet?.has(s.id);
  const src = songSourceInfo(s);
  return {
    id: s.id,
    parent: s.albumId || undefined,
    isDir: false,
    title: s.title,
    album: s.album || "",
    artist: s.artist || "",
    track: s.track || 0,
    // 扫描/回填落库的发行年份(此前硬编码 0 → 客户端永远看不到年份)
    year: s.year || 0,
    genre: s.genre || "",
    // Web/online songs cache their cover on the song row (songs.cover_art);
    // local songs rely on the album cover. Prefer the song's own cover so
    // imported platform songs always show artwork.
    // web/webdav 即使当前无封面也返回 so-<id>：让客户端请求 getCoverArt 触发按需补封面；
    // local/SMB 仍走专辑封面 ref，避免无谓的在线搜索。
    coverArt: (s.coverArt || s.type === "web" || s.type === "webdav") ? `so-${s.id}` : resolveAlbumCover(s.albumId),
    size: s.size || 0,
    contentType: s.contentType || "audio/mpeg",
    suffix: s.suffix || "mp3",
    duration: s.duration || 0,
    bitRate: s.bitRate || 0,
    path: s.path || "",
    playCount: s.playCount || 0,
    discNumber: s.discNumber || 1,
    created: s.createdAt || undefined,
    albumId: s.albumId || undefined,
    artistId: s.artistId || undefined,
    type: "music",
    starred: starred ? new Date().toISOString() : undefined,
    userRating: rating ?? 0,
    isVideo: false,
    mediaType: "song",
    // 来源:web 歌曲输出插件 id + 平台 id(前端「来源」列渲染徽标)
    sourcePlatform: src.sourcePlatform,
    sourcePluginId: src.sourcePluginId,
    isWeb: src.isWeb,
    // OpenSubsonic 扩展字段:专辑艺术家 / 作曲家(扫描/回填从文件标签落库)。
    // 空值不输出(undefined 会被 JSON.stringify 丢弃),避免客户端拿到大量空串。
    displayAlbumArtist: s.albumArtist || undefined,
    displayComposer: s.composer || undefined,
    // 同曲多源归组:行类型 + 组号(前端合并展示/播放优选;sources 仅在收藏页附加)
    rowType: s.type || "local",
    groupId: s.groupId || undefined,
  };
}

// OpenSubsonic AlbumID3
function albumToID3(a: any, starredSet?: Set<string>, rating?: number): any {
  const starred = starredSet?.has(a.id);
  return {
    id: a.id,
    name: a.name,
    artist: a.artist || "",
    artistId: a.artistId || undefined,
    coverArt: albumCoverRef(a),
    songCount: a.songCount || 0,
    duration: a.duration || 0,
    playCount: a.playCount || 0,
    created: a.createdAt || new Date().toISOString(),
    starred: starred ? new Date().toISOString() : undefined,
    year: a.year || 0,
    genre: a.genre || "",
    userRating: rating ?? 0,
    mediaType: "album",
  };
}

// OpenSubsonic ArtistID3
function artistToID3(a: any, starredSet?: Set<string>, rating?: number): any {
  const starred = starredSet?.has(a.id);
  return {
    id: a.id,
    name: a.name,
    coverArt: a.coverArt ? `ar-${a.id}` : undefined,
    artistImageUrl: a.coverArt ? `/rest/getCoverArt?id=ar-${a.id}&size=600` : undefined,
    albumCount: a.albumCount || 0,
    starred: starred ? new Date().toISOString() : undefined,
    userRating: rating ?? 0,
    mediaType: "artist",
  };
}

// OpenSubsonic Child for an album (getMusicDirectory / getAlbumList)
function albumToChild(a: any, starredSet?: Set<string>): any {
  const starred = starredSet?.has(a.id);
  return {
    id: a.id,
    parent: a.artistId || undefined,
    isDir: true,
    title: a.name,
    album: a.name,
    artist: a.artist || "",
    year: a.year || 0,
    genre: a.genre || "",
    coverArt: albumCoverRef(a),
    duration: a.duration || 0,
    songCount: a.songCount || 0,
    playCount: a.playCount || 0,
    created: a.createdAt || undefined,
    artistId: a.artistId || undefined,
    type: "album",
    starred: starred ? new Date().toISOString() : undefined,
    mediaType: "album",
  };
}

function getAlbumStarredSet(userId?: string): Set<string> {
  if (!userId) return new Set();
  return new Set(db.select({ albumId: userFavoriteAlbums.albumId }).from(userFavoriteAlbums).where(eq(userFavoriteAlbums.userId, userId)).all().map(r => r.albumId));
}

function selectSongsByIds(ids: string[]): Map<string, any> {
  const map = new Map<string, any>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    if (!chunk.length) continue;
    const rows = db.select().from(songs)
      .where(and(inArray(songs.id, chunk), eq(songs.kind, "music"))).all();
    for (const r of rows) map.set(r.id, r);
  }
  return map;
}

function selectAlbumsByIds(ids: string[]): Map<string, any> {
  const map = new Map<string, any>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    if (!chunk.length) continue;
    const rows = db.select().from(albums).where(inArray(albums.id, chunk)).all();
    for (const r of rows) map.set(r.id, r);
  }
  return map;
}

function selectArtistsByIds(ids: string[]): Map<string, any> {
  const map = new Map<string, any>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    if (!chunk.length) continue;
    const rows = db.select().from(artists).where(inArray(artists.id, chunk)).all();
    for (const r of rows) map.set(r.id, r);
  }
  return map;
}

function getArtistStarredSet(userId?: string): Set<string> {
  if (!userId) return new Set();
  return new Set(db.select({ artistId: userFavoriteArtists.artistId }).from(userFavoriteArtists).where(eq(userFavoriteArtists.userId, userId)).all().map(r => r.artistId));
}

function paginate<T>(list: T[], offset: number, size: number): T[] {
  return list.slice(offset, offset + size);
}

// ==================== System ====================

restRoutes.get("/ping", (c) => c.json(ok()));
restRoutes.get("/ping.view", (c) => c.json(ok()));
restRoutes.get("/getLicense", (c) => c.json(ok({ license: { valid: true } })));
restRoutes.get("/getOpenSubsonicExtensions", (c) => c.json(ok({
  openSubsonicExtensions: [
    { name: "transcodeOffset", versions: [1] },
    { name: "transcoding", versions: [1] },
    { name: "formPost", versions: [1] },
    { name: "songLyrics", versions: [1, 2] },
    { name: "indexBasedQueue", versions: [1] },
    { name: "playbackReport", versions: [1] },
    { name: "topSongsByArtistId", versions: [1] },
  ],
})));
restRoutes.get("/getScanStatus", (c) => c.json(ok({ scanStatus: { scanning: false, count: 0 } })));
restRoutes.all("/startScan", (c) => c.json(ok({ scanStatus: { scanning: false, count: 0 } })));
restRoutes.get("/getBookmarks", (c) => c.json(ok({ bookmarks: { bookmark: [] } })));
restRoutes.all("/createBookmark", (c) => c.json(ok()));
restRoutes.all("/deleteBookmark", (c) => c.json(ok()));
restRoutes.get("/getPlayQueue", (c) => {
  const user = c.get("user");
  const empty = { entry: [], username: user?.username || "", changed: new Date().toISOString(), changedBy: "MusicFlow" };
  if (!user) return c.json(ok({ playQueue: empty }));
  const row = db.select().from(userPlayQueues).where(eq(userPlayQueues.userId, user.id)).get();
  if (!row) return c.json(ok({ playQueue: empty }));
  const ids = JSON.parse(row.entryIdsJson || "[]") as string[];
  const starredSet = getStarredSet(user.id);
  const songMap = ids.length
    ? new Map(db.select().from(songs).where(inArray(songs.id, ids)).all().map(s => [s.id, s]))
    : new Map<string, any>();
  const entry = ids.map(id => songMap.get(id)).filter(Boolean).map(s => songToChild(s, starredSet));
  return c.json(ok({ playQueue: {
    entry,
    current: row.currentId || undefined,
    position: row.position || 0,
    username: user.username,
    changed: row.changedAt || new Date().toISOString(),
    changedBy: "MusicFlow",
  } }));
});

restRoutes.all("/savePlayQueue", async (c) => {
  const user = c.get("user");
  if (!user) return c.json(fail(40, "Unauthorized"));
  const body = await parseBody(c);
  const ids = toIdArray(body.id);
  const current = String(body.current || "");
  const position = parseInt(String(body.position ?? "0"), 10) || 0;
  const now = new Date().toISOString();
  db.insert(userPlayQueues).values({ userId: user.id, entryIdsJson: JSON.stringify(ids), currentId: current || null, position, changedAt: now, changedBy: "MusicFlow" })
    .onConflictDoUpdate({ target: userPlayQueues.userId, set: { entryIdsJson: JSON.stringify(ids), currentId: current || null, position, changedAt: now, changedBy: "MusicFlow" } }).run();
  return c.json(ok());
});
restRoutes.get("/getInternetRadioStations", (c) => c.json(ok({ internetRadioStations: { internetRadioStation: [] } })));
restRoutes.get("/getPodcasts", (c) => c.json(ok({ podcasts: { channel: [] } })));
restRoutes.get("/getNewestPodcasts", (c) => c.json(ok({ newestPodcasts: { episode: [] } })));
restRoutes.get("/getCaptions", (c) => c.json(ok()));

// ==================== Users ====================

restRoutes.get("/getUser", (c) => {
  const caller = c.get("user");
  const username = getParam(c, "username") || caller?.username;
  const user = db.select().from(users).where(eq(users.username, username || "")).get();
  if (!user) return c.json(fail(70, "User not found"));
  // 2027-01-01 安全加固:非管理员只能查自己(防用户/角色枚举)。
  if (!caller?.isAdmin && user.id !== caller?.id) return c.json(fail(50, "Admin required"));
  const isAdmin = !!user.isAdmin;
  const roles = (b: boolean) => b;
  const can = (key: string) => hasPerm(user.id, isAdmin, key);
  return c.json(ok({ user: {
    username: user.username,
    email: user.email || "",
    scrobblingEnabled: true,
    adminRole: roles(isAdmin),
    settingsRole: roles(can(PERM.SETTINGS_MANAGE)),
    downloadRole: roles(can(PERM.LIBRARY_STREAM)),
    uploadRole: false,
    playlistRole: roles(can(PERM.PLAYLIST_MANAGE)),
    coverArtRole: roles(can(PERM.COVER_VIEW)),
    commentRole: false,
    podcastRole: false,
    streamRole: roles(can(PERM.LIBRARY_STREAM)),
    jukeboxRole: false,
    shareRole: false,
    videoConversionRole: false,
    folder: [0],
  } }));
});

restRoutes.get("/getUsers", (c) => {
  // 2027-01-01 安全加固:用户/角色清单仅管理员可见(原实现任何登录用户可枚举全部账号与权限)。
  if (!c.get("user")?.isAdmin) return c.json(fail(50, "Admin required"));
  const all = db.select().from(users).all();
  return c.json(ok({ users: { user: all.map(u => { const isAdmin = !!u.isAdmin; const can = (key: string) => hasPerm(u.id, isAdmin, key); return {
    username: u.username,
    email: u.email || "",
    scrobblingEnabled: true,
    adminRole: isAdmin,
    settingsRole: can(PERM.SETTINGS_MANAGE),
    downloadRole: can(PERM.LIBRARY_STREAM),
    uploadRole: false,
    playlistRole: can(PERM.PLAYLIST_MANAGE),
    coverArtRole: can(PERM.COVER_VIEW),
    commentRole: false,
    podcastRole: false,
    streamRole: can(PERM.LIBRARY_STREAM),
    jukeboxRole: false,
    shareRole: false,
    videoConversionRole: false,
    folder: [0],
  }; }) } }));
});

// MusicFlow 不存用户头像:对存在的用户返回品牌占位图(与 coverArt 占位同风格),
// 避免客户端(如 MA 设置页)因 404 报错;未知用户返回标准 70 失败体。
restRoutes.get("/getAvatar", (c) => {
  const username = getParam(c, "username") || c.get("user")?.username || "";
  const user = username ? db.select().from(users).where(eq(users.username, username)).get() : undefined;
  if (!user) return c.json(fail(70, "User not found"));
  const initial = (user.username || "?").slice(0, 1).toUpperCase().replace(/[<>&'"]/g, "");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300" viewBox="0 0 300 300"><rect fill="#1a1a2e" width="300" height="300"/><circle cx="150" cy="115" r="48" fill="#16213e"/><rect x="95" y="180" width="110" height="80" rx="40" fill="#16213e"/><text x="150" y="130" text-anchor="middle" font-family="sans-serif" font-size="46" fill="#e94560">${initial}</text></svg>`;
  return new Response(svg, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" } });
});

// ==================== Browsing ====================

restRoutes.get("/getMusicFolders", (c) => {
  // 第三方客户端只看音乐源的文件夹;学习源完全不对 OpenSubsonic 暴露。
  const sources = db.select().from(mediaSources)
    .where(and(eq(mediaSources.enabled, 1), eq(mediaSources.kind, "music")))
    .all();
  return c.json(ok({ musicFolders: { musicFolder: [{ id: 0, name: "Music" }, ...sources.map(s => ({ id: s.id as any, name: s.name }))] } }));
});

// ==================== Artists index 计算缓存（2026-12-16） ====================
// /rest/getIndexes 与 /rest/getArtists 每次请求都会把 artists 表 3 万+ 行投影出来
// 并按首字母分组（7~8.4MB 响应，240 实测 130~270ms/次）。数据只随扫描/刮削变化，
// 故按「artistListCache 失效版本 + 当前连接写版本(total_changes) + 60s TTL」缓存投影
// 结果，命中时不再查库、不再重建分组。ETag 仍按响应体语义生成（/getArtists 归一化
// starred 时间戳），未命中条件 GET 时可直接 304，不需要重建大响应。
interface RestArtistRow {
  id: string;
  name: string | null;
  coverArt: string | null;
  albumCount: number | null;
}
let artistIndexSnap: {
  version: number;
  changes: number;
  at: number;
  rows: RestArtistRow[];
  lastModified: number;
} | null = null;
let restChangesStmt: { get(): unknown } | null = null;
function restDbChanges(): number {
  try {
    if (!restChangesStmt) restChangesStmt = sqlite.prepare("SELECT total_changes() AS n") as unknown as { get(): unknown };
    return Number((restChangesStmt.get() as { n?: number } | undefined)?.n) || 0;
  } catch {
    return -1;
  }
}
const REST_ARTIST_SNAP_TTL_MS = 60_000;
function getRestArtistRows(): { rows: RestArtistRow[]; lastModified: number } {
  const version = getArtistListVersion();
  const changes = restDbChanges();
  const now = Date.now();
  if (
    artistIndexSnap &&
    artistIndexSnap.version === version &&
    artistIndexSnap.changes === changes &&
    now - artistIndexSnap.at < REST_ARTIST_SNAP_TTL_MS
  ) {
    return { rows: artistIndexSnap.rows, lastModified: artistIndexSnap.lastModified };
  }
  const rows = db.select({ id: artists.id, name: artists.name, coverArt: artists.coverArt, albumCount: artists.albumCount }).from(artists).all() as RestArtistRow[];
  artistIndexSnap = { version, changes, at: now, rows, lastModified: now };
  return { rows, lastModified: now };
}

const REST_IGNORED_ARTICLES = "The An A Die Das Ein Eine Les Le La";
// 2026-12-22: getIndexes/getArtists 改为流式输出。原先先建完整 indexMap 再
// JSON.stringify 整包（7~8MB），峰值会叠加一份完整响应字符串；现在按首字母分组后
// 逐个艺术家写出 JSON 片段，Readable.from 背压保证慢客户端下内存不随艺术家数量增长。
function streamRestArtistIndex(opts: {
  rows: RestArtistRow[];
  rootKey: "indexes" | "artists";
  rootExtra: string;
  toArtist: (a: RestArtistRow) => any;
  etag: string;
}): Response {
  const groups = new Map<string, RestArtistRow[]>();
  for (const a of opts.rows) {
    const ch = (a.name || "#")[0]?.toUpperCase() || "#";
    const key = /[A-Z]/.test(ch) ? ch : "#";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(a);
  }
  async function* generate(): AsyncGenerator<Buffer, void, void> {
    yield Buffer.from(
      `{"subsonic-response":{"status":"ok","version":${JSON.stringify(API_VERSION)},"serverVersion":${JSON.stringify(SERVER_VERSION)},"type":"MusicFlow","openSubsonic":true,${JSON.stringify(opts.rootKey)}:{${opts.rootExtra}"ignoredArticles":${JSON.stringify(REST_IGNORED_ARTICLES)},"index":[`,
      "utf8",
    );
    let firstGroup = true;
    for (const [name, group] of groups) {
      yield Buffer.from(`${firstGroup ? "" : ","}{"name":${JSON.stringify(name)},"artist":[`, "utf8");
      firstGroup = false;
      let firstArtist = true;
      for (const a of group) {
        const json = JSON.stringify(opts.toArtist(a));
        yield Buffer.from(firstArtist ? json : `,${json}`, "utf8");
        firstArtist = false;
      }
      yield Buffer.from("]}", "utf8");
    }
    yield Buffer.from("]}}}", "utf8");
  }
  const nodeStream = Readable.from(generate(), { objectMode: false });
  return new Response(Readable.toWeb(nodeStream) as any, {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", ETag: opts.etag },
  });
}

restRoutes.get("/getIndexes", permMiddleware(PERM.LIBRARY_BROWSE), (c) => {
  // 只投影下面真正用到的列:artists.bio 可能是大文本,整列捞回会白占带宽与 GC。
  // 2026-12-16: 数据投影走版本缓存 + 条件 GET（命中 304 不构建 7.3MB 响应）。
  const version = getArtistListVersion();
  const { rows: allArtists, lastModified } = getRestArtistRows();
  const etag = `W/"${createHash("sha1").update(`indexes:${version}:${restDbChanges()}:${lastModified}`).digest("base64url")}"`;
  const inm = (c.req.header("if-none-match") || "").split(",").map(s => s.trim());
  if (inm.includes(etag)) return c.body(null, 304, { ETag: etag });
  return streamRestArtistIndex({
    rows: allArtists,
    rootKey: "indexes",
    rootExtra: `"lastModified":${lastModified},`,
    toArtist: (a) => ({ id: a.id, name: a.name, coverArt: a.coverArt ? `ar-${a.id}` : undefined, artistImageUrl: a.coverArt ? `/rest/getCoverArt?id=ar-${a.id}&size=600` : undefined, albumCount: a.albumCount || 0 }),
    etag,
  });
});

restRoutes.get("/getArtists", permMiddleware(PERM.LIBRARY_BROWSE), (c) => {
  const user = c.get("user");
  const starredSet = getArtistStarredSet(user?.id);
  // 只投影 artistToID3 用到的列(同 getIndexes:bio 等大文本列不捞回)。
  // 投影结果来自数据版本缓存（见 getRestArtistRows）。
  const { rows: allArtists, lastModified } = getRestArtistRows();
  // 8.4MB 大包(15.3 万曲库 240 实测 271ms):支持条件 GET —— 命中 If-None-Match
  // 返回 304,重复拉取不再传输整包。响应内容与 c.json 完全一致。
  // 2026-12-16: ETag 改为在序列化大响应之前用「数据版本 + 当前用户收藏集合」快速生成，
  // 命中 304 时无需构建 indexMap/JSON（原来每次都要先 build 8.4MB body 再算哈希）。
  const version = getArtistListVersion();
  const etagKey = `${version}:${restDbChanges()}:${lastModified}:${user?.id || ""}|${[...starredSet].sort().join(",")}`;
  const etag = `W/"${createHash("sha1").update(etagKey).digest("base64url")}"`;
  const inm = (c.req.header("if-none-match") || "").split(",").map(s => s.trim());
  if (inm.includes(etag)) return c.body(null, 304, { ETag: etag });
  return streamRestArtistIndex({
    rows: allArtists,
    rootKey: "artists",
    rootExtra: "",
    toArtist: (a) => artistToID3(a, starredSet),
    etag,
  });
});

restRoutes.get("/getArtist", permMiddleware(PERM.LIBRARY_BROWSE), (c) => {
  const id = getParam(c, "id") || "";
  const user = c.get("user");
  const artist = db.select().from(artists).where(eq(artists.id, id)).get();
  if (!artist) return c.json(fail(70, "Artist not found"));
  const artistAlbums = db.select().from(albums).where(eq(albums.artistId, id)).all();
  const starredSet = getAlbumStarredSet(user?.id);
  return c.json(ok({ artist: { ...artistToID3(artist, getArtistStarredSet(user?.id), getRatingValue(user?.id, "artist", id)), album: artistAlbums.map(al => albumToID3(al, starredSet)) } }));
});

restRoutes.get("/getArtistInfo", (c) => {
  const id = getParam(c, "id");
  const artist = db.select().from(artists).where(eq(artists.id, id || "")).get();
  if (!artist) return c.json(fail(70, "Artist not found"));
  return c.json(ok({ artistInfo: { biography: artist.bio || "", musicBrainzId: "", lastFmUrl: "", smallImageUrl: artist.coverArt ? `/rest/getCoverArt?id=ar-${artist.id}&size=200` : "", mediumImageUrl: artist.coverArt ? `/rest/getCoverArt?id=ar-${artist.id}&size=500` : "", largeImageUrl: artist.coverArt ? `/rest/getCoverArt?id=ar-${artist.id}&size=1200` : "", similarArtist: [] } }));
});

restRoutes.get("/getArtistInfo2", (c) => {
  const id = getParam(c, "id");
  const artist = db.select().from(artists).where(eq(artists.id, id || "")).get();
  if (!artist) return c.json(fail(70, "Artist not found"));
  return c.json(ok({ artistInfo2: { biography: artist.bio || "", musicBrainzId: "", lastFmUrl: "", smallImageUrl: artist.coverArt ? `/rest/getCoverArt?id=ar-${artist.id}&size=200` : "", mediumImageUrl: artist.coverArt ? `/rest/getCoverArt?id=ar-${artist.id}&size=500` : "", largeImageUrl: artist.coverArt ? `/rest/getCoverArt?id=ar-${artist.id}&size=1200` : "", similarArtist: [] } }));
});

restRoutes.get("/getAlbum", permMiddleware(PERM.LIBRARY_BROWSE), (c) => {
  const id = getParam(c, "id") || "";
  const user = c.get("user");
  const album = db.select().from(albums).where(eq(albums.id, id)).get();
  if (!album) return c.json(fail(70, "Album not found"));
  // Server-side paging: only the requested page is pulled from SQL (was: load the
  // whole album into memory then slice). A huge compilation album never spikes memory.
  const whereAlbum = and(eq(songs.albumId, id), eq(songs.kind, "music"));
  const offset = Math.max(0, parseInt(getParam(c, "offset") || "0", 10) || 0);
  const size = parseInt(getParam(c, "size") || "0", 10) || 0;
  const songTotal = db.select({ n: sql<number>`count(*)` }).from(songs).where(whereAlbum).get()?.n ?? 0;
  const pageSongs = size > 0
    ? db.select().from(songs).where(whereAlbum).orderBy(sql`rowid`).limit(size).offset(offset).all()
    : db.select().from(songs).where(whereAlbum).orderBy(sql`rowid`).all();
  // Duration aggregated in SQL (SUM), not by iterating every album row in JS.
  const totalDuration = db.select({ s: sql<number>`COALESCE(SUM(${songs.duration}), 0)` }).from(songs).where(whereAlbum).get()?.s ?? 0;
  const starredSet = getStarredSet(user?.id);
  const songsArr = pageSongs.map(s => songToChild(s, starredSet));
  return c.json(ok({ album: { ...albumToID3(album, getAlbumStarredSet(user?.id), getRatingValue(user?.id, "album", id)), songCount: songsArr.length, songTotal, duration: totalDuration, song: songsArr } }));
});

restRoutes.get("/getAlbumInfo", (c) => {
  const id = getParam(c, "id");
  const album = db.select().from(albums).where(eq(albums.id, id || "")).get();
  if (!album) return c.json(fail(70, "Album not found"));
  const coverRef = albumCoverRef(album);
  return c.json(ok({ albumInfo: { notes: "", musicBrainzId: "", lastFmUrl: "", smallImageUrl: coverRef ? `/rest/getCoverArt?id=${coverRef}&size=200` : "", mediumImageUrl: coverRef ? `/rest/getCoverArt?id=${coverRef}&size=500` : "", largeImageUrl: coverRef ? `/rest/getCoverArt?id=${coverRef}&size=1200` : "" } }));
});

restRoutes.get("/getAlbumInfo2", (c) => {
  const id = getParam(c, "id");
  const album = db.select().from(albums).where(eq(albums.id, id || "")).get();
  if (!album) return c.json(fail(70, "Album not found"));
  const coverRef = albumCoverRef(album);
  return c.json(ok({ albumInfo: { notes: "", musicBrainzId: "", lastFmUrl: "", smallImageUrl: coverRef ? `/rest/getCoverArt?id=${coverRef}&size=200` : "", mediumImageUrl: coverRef ? `/rest/getCoverArt?id=${coverRef}&size=500` : "", largeImageUrl: coverRef ? `/rest/getCoverArt?id=${coverRef}&size=1200` : "" } }));
});

restRoutes.get("/getSong", permMiddleware(PERM.LIBRARY_BROWSE), (c) => {
  const id = getParam(c, "id") || "";
  const user = c.get("user");
  // 学习内容不对第三方开放:即便手握 id 也按不存在处理。
  const song = db.select().from(songs).where(and(eq(songs.id, id), eq(songs.kind, "music"))).get();
  if (!song) return c.json(fail(70, "Song not found"));
  return c.json(ok({ song: songToChild(song, getStarredSet(user?.id), getRatingValue(user?.id, "song", id)) }));
});

restRoutes.get("/getMusicDirectory", permMiddleware(PERM.LIBRARY_BROWSE), (c) => {
  const id = getParam(c, "id") || "";
  const user = c.get("user");
  const starredSet = getStarredSet(user?.id);
  const artist = db.select().from(artists).where(eq(artists.id, id)).get();
  if (artist) {
    const artistAlbums = db.select().from(albums).where(eq(albums.artistId, id)).all();
    return c.json(ok({ directory: { id: artist.id, name: artist.name, child: artistAlbums.map(al => albumToChild(al, getAlbumStarredSet(user?.id))) } }));
  }
  const album = db.select().from(albums).where(eq(albums.id, id)).get();
  if (album) {
    const albumSongs = db.select().from(songs).where(and(eq(songs.albumId, id), eq(songs.kind, "music"))).all();
    return c.json(ok({ directory: { id: album.id, name: album.name, child: albumSongs.map(s => songToChild(s, starredSet)) } }));
  }
  return c.json(ok({ directory: { id, name: "", child: [] } }));
});

// ==================== Album lists ====================

function getAlbumListData(c: any) {
  const type = getParam(c, "type") || "newest";
  const size = Math.min(500, parseInt(getParam(c, "size") || "10") || 10);
  const offset = parseInt(getParam(c, "offset") || "0") || 0;
  const genre = getParam(c, "genre");
  const fromYear = parseInt(getParam(c, "fromYear") || "0") || 0;
  const toYear = parseInt(getParam(c, "toYear") || "0") || 0;
  const user = c.get("user");

  // ==================== SQL 下推(排序/过滤/分页全在库内) ====================
  // 原实现把整张 albums 捞回 JS 再排序/过滤/切片:6 万专辑一次调用 230-290ms,
  // size=10 也要付全表加载+整表排序的代价。下推 SQL 后配合 idx_albums_created_at /
  // idx_albums_year / idx_albums_genre / idx_albums_play_count,单次调用从整表 O(N log N)
  // 降为索引序读取 LIMIT 行。排序语义逐一核对:
  //   newest/recent      — created_at 是 ISO-8601 文本,SQLite 字典序 == 原 JS 对它的比较序;
  //   frequent/highest   — playCount 数值列降序,等价;
  //   random             — 原 JS 洗牌,现改为「id 列随机取样再回表取整行」:sorter 只携带
  //                        短 id,不把整行(含大文本列)拖进排序堆;offset 分页语义保持;
  //   byGenre/byYear/starred — 精确过滤下推,结果集语义不变;
  //   alphabeticalByName/ByArtist — localeCompare(拼音/区域规则)与 SQLite BINARY
  //                        排序规则不同,为不改变返回顺序,这两类保持原 JS 路径。
  switch (type) {
    case "random": {
      const ids = db.select({ id: albums.id }).from(albums)
        .orderBy(sql`random()`).limit(size).offset(offset).all().map(r => r.id);
      if (ids.length === 0) return { paged: [], user };
      const rows = db.select().from(albums).where(inArray(albums.id, ids)).all();
      const byId = new Map(rows.map(r => [r.id, r]));
      // IN 不保序,按取样顺序还原返回顺序
      return { paged: ids.map(id => byId.get(id)).filter(Boolean), user };
    }
    case "newest":
    case "recent":
      return { paged: db.select().from(albums).orderBy(desc(albums.createdAt)).limit(size).offset(offset).all(), user };
    case "frequent":
    case "highest":
      return { paged: db.select().from(albums).orderBy(desc(albums.playCount)).limit(size).offset(offset).all(), user };
    case "byGenre":
      if (genre) return { paged: db.select().from(albums).where(eq(albums.genre, genre)).limit(size).offset(offset).all(), user };
      break;
    case "byYear":
      return {
        paged: db.select().from(albums)
          .where(sql`${albums.year} >= ${fromYear} and ${albums.year} <= ${toYear}`)
          .limit(size).offset(offset).all(),
        user,
      };
    case "starred": {
      // 专辑收藏独立读表(不再从歌曲收藏推导)。与原实现一致:未登录 = 全部用户收藏并集。
      const sub = user?.id
        ? sql`select album_id from user_favorite_albums where user_id = ${user.id}`
        : sql`select album_id from user_favorite_albums`;
      return { paged: db.select().from(albums).where(sql`${albums.id} in (${sub})`).limit(size).offset(offset).all(), user };
    }
  }

  // alphabetical* 与未知 type:保持原 JS 全量路径(排序规则需与原 localeCompare 语义一致)。
  // 字母序两条分支改为走 idx_albums_name 索引排序 + limit/offset。
  // 未识别的 type 也按名称有序返回(原实现是整表捞回 + JS localeCompare,
  // 与上面 search 分支同一类问题)。
  if (type === "alphabeticalByArtist") {
    return { paged: db.select().from(albums)
      .orderBy(asc(albums.artist), asc(albums.name), asc(albums.id))
      .limit(size).offset(offset).all(), user };
  }
  return { paged: db.select().from(albums)
    .orderBy(asc(albums.name), asc(albums.id))
    .limit(size).offset(offset).all(), user };
}

restRoutes.get("/getAlbumList", permMiddleware(PERM.LIBRARY_BROWSE), (c) => {
  const { paged, user } = getAlbumListData(c);
  const starredSet = getAlbumStarredSet(user?.id);
  return c.json(ok({ albumList: { album: paged.map(al => albumToChild(al, starredSet)) } }));
});

restRoutes.get("/getAlbumList2", permMiddleware(PERM.LIBRARY_BROWSE), (c) => {
  const { paged, user } = getAlbumListData(c);
  const starredSet = getAlbumStarredSet(user?.id);
  return c.json(ok({ albumList2: { album: paged.map(al => albumToID3(al, starredSet)) } }));
});

// ==================== Searching ====================

const searchHandler = (c: any) => {
  const query = getParam(c, "query") || "";
  const songCount = Math.min(500, parseInt(getParam(c, "songCount") || "20") || 20);
  const albumCount = Math.min(500, parseInt(getParam(c, "albumCount") || "20") || 20);
  const artistCount = Math.min(500, parseInt(getParam(c, "artistCount") || "20") || 20);
  const songOffset = parseInt(getParam(c, "songOffset") || "0") || 0;
  const albumOffset = parseInt(getParam(c, "albumOffset") || "0") || 0;
  const artistOffset = parseInt(getParam(c, "artistOffset") || "0") || 0;
  const user = c.get("user");
  const starredSet = getStarredSet(user?.id);

  const q = `%${query}%`;
  const isId = /^[0-9a-fA-F-]{36}$/.test(query.trim());

  let foundSongs: any[];
  let foundAlbums: any[];
  let foundArtists: any[];
  // true 表示三个结果集已在 SQL 层完成排序 + limit/offset,返回时不能再切片。
  let pagedInSql = false;

  if (query === "" || query === '""') {
    // Empty query: return everything (used by clients to page through the whole library).
    // 消费者排查(b43srv,2026-10):hass-musicflow-card 的 backend-client.js getSongs()
    // 显式发 '/search3?query=&songCount=60&songOffset=N' 借本分支翻全库(其注释明确
    // 「复用 search3 空查询」);hass-musicflow 集成 async_search_media → search3 的
    // query 来自 HA 搜索栏,空词不能静态排除。故本分支不可删除。
    // 只投影 songToChild 实际用到的列,避开 source_data/stream_headers/cache_path
    // 等大文本列 —— 整库翻页不会再把整张 songs 表的文本载荷都拉进内存(排序/分页
    // 语义不变:标题按 localeCompare 排)。
    // 排序与分页下推 SQL:走 idx_songs_kind_title(kind,title) 索引有序扫描,深 offset
    // 也只按索引步进。此处刻意放弃 localeCompare 的拼音序 —— 本接口的消费者是程序
    // (HA 卡片/集成按 songOffset 翻页),只要求顺序稳定不重不漏;且 Web 歌曲页
    // (buildSongsPage)本来就是 SQL ORDER BY title,两处保持一致比各自拼音序更重要。
    // 15 万行整表反序列化 + JS 排序实测会让单次搜索占满事件循环,是本轮卡死的同类根因。
    foundSongs = db.select({
      id: songs.id,
      albumId: songs.albumId,
      title: songs.title,
      album: songs.album,
      artist: songs.artist,
      track: songs.track,
      genre: songs.genre,
      coverArt: songs.coverArt,
      size: songs.size,
      contentType: songs.contentType,
      suffix: songs.suffix,
      duration: songs.duration,
      bitRate: songs.bitRate,
      path: songs.path,
      playCount: songs.playCount,
      discNumber: songs.discNumber,
      // 新落库的标签列必须同步进投影,否则 songToChild 拿不到 → search 结果里
      // year/displayAlbumArtist/displayComposer 恒为空(与实际数据不一致)。
      year: songs.year,
      albumArtist: songs.albumArtist,
      composer: songs.composer,
      createdAt: songs.createdAt,
    }).from(songs).where(eq(songs.kind, "music"))
      .orderBy(asc(songs.title), asc(songs.id))
      .limit(songCount).offset(songOffset).all();
    foundAlbums = db.select().from(albums)
      .orderBy(asc(albums.name), asc(albums.id))
      .limit(albumCount).offset(albumOffset).all();
    foundArtists = db.select().from(artists)
      .orderBy(asc(artists.name), asc(artists.id))
      .limit(artistCount).offset(artistOffset).all();
    pagedInSql = true;
  } else if (isId) {
    foundSongs = db.select().from(songs).where(and(eq(songs.id, query.trim()), eq(songs.kind, "music"))).all();
    foundAlbums = db.select().from(albums).where(eq(albums.id, query.trim())).all();
    foundArtists = db.select().from(artists).where(eq(artists.id, query.trim())).all();
  } else {
    // LIKE 本身走不了前缀索引(两侧通配),但至少把 limit/offset 下推,
    // 不再把整个命中集捞进内存再切一页。
    // 2026-12-15:3 字及以上非通配查询先过 FTS5 trigram 预筛(命中集从 15 万行降到
    // 几百/几千行);LIKE 条件继续保留做最终校验,结果与旧实现一致。
    const songConds: any[] = [
      eq(songs.kind, "music"),
      or(like(songs.title, q), like(songs.artist, q), like(songs.album, q)),
    ];
    const prefilterCond = songsSearchPrefilterCondition(query);
    if (prefilterCond) songConds.push(prefilterCond);
    foundSongs = db.select().from(songs)
      .where(and(...songConds))
      .orderBy(asc(songs.title), asc(songs.id))
      .limit(songCount).offset(songOffset).all();
    foundAlbums = db.select().from(albums)
      .where(or(like(albums.name, q), like(albums.artist, q)))
      .orderBy(asc(albums.name), asc(albums.id))
      .limit(albumCount).offset(albumOffset).all();
    foundArtists = db.select().from(artists)
      .where(like(artists.name, q))
      .orderBy(asc(artists.name), asc(artists.id))
      .limit(artistCount).offset(artistOffset).all();
    pagedInSql = true;
  }

  const songSlice = pagedInSql ? foundSongs : paginate(foundSongs, songOffset, songCount);
  const albumSlice = pagedInSql ? foundAlbums : paginate(foundAlbums, albumOffset, albumCount);
  const artistSlice = pagedInSql ? foundArtists : paginate(foundArtists, artistOffset, artistCount);
  return {
    song: songSlice.map(s => songToChild(s, starredSet)),
    album: albumSlice.map(a => albumToID3(a, getAlbumStarredSet(user?.id))),
    artist: artistSlice.map(a => artistToID3(a, getArtistStarredSet(user?.id))),
  };
};

restRoutes.get("/search2", permMiddleware(PERM.LIBRARY_SEARCH), (c) => c.json(ok({ searchResult2: searchHandler(c) })));
restRoutes.get("/search3", permMiddleware(PERM.LIBRARY_SEARCH), (c) => c.json(ok({ searchResult3: searchHandler(c) })));

restRoutes.get("/getSongsByGenre", permMiddleware(PERM.LIBRARY_BROWSE), (c) => {
  const genre = getParam(c, "genre") || "";
  const count = parseInt(getParam(c, "count") || "10") || 10;
  const offset = parseInt(getParam(c, "offset") || "0") || 0;
  const user = c.get("user");
  // 按流派取歌:sort 下推 + 分页下推(原来整表捞回再 paginate)。
  const pageSongs = db.select().from(songs)
    .where(and(eq(songs.genre, genre), eq(songs.kind, "music")))
    .orderBy(asc(songs.title), asc(songs.id))
    .limit(Math.min(500, count)).offset(offset).all();
  return c.json(ok({ songsByGenre: { song: pageSongs.map(s => songToChild(s, getStarredSet(user?.id))) } }));
});

restRoutes.get("/getRandomSongs", permMiddleware(PERM.LIBRARY_BROWSE), (c) => {
  const size = Math.min(100, parseInt(getParam(c, "size") || "10") || 10);
  const user = c.get("user");

  // 过滤维度合并规则:客户端显式传参(Subsonic 标准 genre/fromYear/toYear)优先,
  // 未传时回落「随机歌曲」插件的预设过滤(getRandomSongsConfig)。这样客户端获取的
  // 随机歌曲默认就落在用户在该插件里预设的范围内,零客户端改动。
  const cfg = getRandomSongsConfig();
  const clientGenre = getParam(c, "genre");
  const effGenre = clientGenre || cfg.genre || null;
  const ri = parseInt(getParam(c, "fromYear") || "", 10);
  const toi = parseInt(getParam(c, "toYear") || "", 10);
  const effFrom = Number.isFinite(ri) ? ri : cfg.fromYear ?? null;
  const effTo = Number.isFinite(toi) ? toi : cfg.toYear ?? null;

  const conds: any[] = [eq(songs.kind, "music")];
  if (effGenre) {
    // 客户端显式 genre 按 Subsonic 语义精确匹配;插件预设按部分匹配(与插件文档一致)。
    if (clientGenre) conds.push(eq(songs.genre, clientGenre));
    else conds.push(like(songs.genre, `%${cfg.genre}%`));
  }
  // 2026-12-16: 年份过滤原实现把 albums 整体 LEFT JOIN 进来再筛 albums.year。
  // 240 实测(随机歌曲插件默认 fromYear=1995)单次 getRandomSongs 450ms，SQLite 计划是
  // scan songs → 对每首歌回表查 albums；改为「先按年份取专辑 id 子查询，再 IN 下推」
  // (EXPLAIN: SEARCH songs USING idx_songs_album + LIST SUBQUERY idx_albums_year)，
  // 同一数据快照 450ms → 73ms，结果集语义一致（year=NULL 的专辑同样被排除）。
  const albumConds: any[] = [];
  if (effFrom != null) albumConds.push(sql`${albums.year} >= ${effFrom}`);
  if (effTo != null) albumConds.push(sql`${albums.year} <= ${effTo}`);
  if (albumConds.length > 0) {
    conds.push(inArray(songs.albumId, db.select({ id: albums.id }).from(albums).where(and(...albumConds))));
  }

  // SQL 随机取样:先只对 id 列 ORDER BY random() 取样(sorter 只携带 13 万个短 id,
  // 不把含大文本列的整行拖进排序堆),再按取样 id 回表取整行、按取样顺序返回。
  // 无年份过滤时不再 join albums（单表取样）。
  const idRows = db.select({ id: songs.id }).from(songs)
    .where(and(...(conds as any[])))
    .orderBy(sql`random()`).limit(size).all();
  const ids = idRows.map(r => r.id);
  const sampled = ids.length ? (() => {
    const fetched = db.select().from(songs).where(inArray(songs.id, ids)).all();
    const byId = new Map(fetched.map(s => [s.id, s]));
    // IN 不保序,按取样顺序还原
    return ids.map(id => byId.get(id)).filter(Boolean);
  })() : [];
  return c.json(ok({ randomSongs: { song: sampled.map((s) => songToChild(s, getStarredSet(user?.id))) } }));
});

restRoutes.get("/getGenres", permMiddleware(PERM.LIBRARY_BROWSE), (c) => {
  const genreMap = new Map<string, { songCount: number; albumCount: number }>();
  // SQL GROUP BY 聚合,替代整表加载后在 JS 里逐行计数(大曲库下避免两张大表
  // 的瞬态内存尖峰)。语义与原实现一致:跳过空串 genre(NULL/'' 排除,'' 保留)。
  const songRows = db.select({ genre: songs.genre, count: sql<number>`count(*)` })
    .from(songs)
    .where(and(sql`${songs.genre} is not null and ${songs.genre} != ''`, eq(songs.kind, "music")))
    .groupBy(songs.genre).all();
  for (const r of songRows) {
    genreMap.set(r.genre!, { songCount: r.count, albumCount: 0 });
  }
  const albumRows = db.select({ genre: albums.genre, count: sql<number>`count(*)` })
    .from(albums)
    .where(sql`${albums.genre} is not null and ${albums.genre} != ''`)
    .groupBy(albums.genre).all();
  for (const r of albumRows) {
    const entry = genreMap.get(r.genre!);
    if (entry) entry.albumCount = r.count;
  }
  return c.json(ok({ genres: { genre: Array.from(genreMap.entries()).map(([name, counts]) => ({ value: name, songCount: counts.songCount, albumCount: counts.albumCount })) } }));
});

restRoutes.get("/getTopSongs", permMiddleware(PERM.LIBRARY_SEARCH), (c) => {
  const artistId = getParam(c, "artistId");
  let artistName = getParam(c, "artist") || "";
  if (!artistName && artistId) {
    // OpenSubsonic topSongsByArtistId 扩展:按 artistId 解析歌手名
    const a = db.select().from(artists).where(eq(artists.id, artistId)).get();
    artistName = a?.name || "";
  }
  const count = parseInt(getParam(c, "count") || "50") || 50;
  const user = c.get("user");
  // 2026-12-16: 原实现全列拉该歌手全部歌曲再 JS slice；改为 SQL LIMIT 下推。
  const allSongs = db.select().from(songs)
    .where(and(eq(songs.artist, artistName), eq(songs.kind, "music")))
    .limit(Math.min(500, Math.max(1, count))).all();
  return c.json(ok({ topSongs: { song: allSongs.map(s => songToChild(s, getStarredSet(user?.id))) } }));
});

restRoutes.get("/getSimilarSongs", permMiddleware(PERM.LIBRARY_BROWSE), (c) => c.json(ok({ similarSongs: { song: [] } })));
restRoutes.get("/getSimilarSongs2", permMiddleware(PERM.LIBRARY_BROWSE), (c) => c.json(ok({ similarSongs2: { song: [] } })));

// ==================== Playlists ====================

restRoutes.get("/getPlaylists", permMiddleware(PERM.PLAYLIST_VIEW), (c) => {
  const user = c.get("user");
  // Visibility: admin sees all; others see their own + public + 导入/插件歌单
  // (sourceUrl 非空,音乐库内容对所有用户开放)。Pushed to SQL,
  // and the daily-recommend-first ordering is expressed as a CASE + recency.
  const where = user?.isAdmin
    ? and(
        eq(playlists.kind, "music"),
        // 管理员列表仅自己副本 + 全部非副本歌单(不暴露他人插件副本)。
        sql`(COALESCE(${playlists.pluginLogicalId}, '') = '' OR ${playlists.ownerId} = ${user?.id ?? ""})`,
      )
    : and(
        eq(playlists.kind, "music"),
        or(
          eq(playlists.isPublic, 1),
          eq(playlists.ownerId, user?.id ?? ""),
          isNotNull(playlists.sourceUrl),
        ),
      );
  // 当前用户收藏的歌单 id 集合:每项 favorite 状态按它判断(收藏已按用户隔离)。
  const favIds = new Set(db.select({ pid: playlistFavorites.playlistId })
    .from(playlistFavorites).where(eq(playlistFavorites.userId, user?.id ?? ""))
    .all().map(r => r.pid));
  const dailyTag = dailyRecommendTag() || "每日推荐";
  const dailyOrder = sql`CASE WHEN ${playlists.comment} LIKE ${`%${dailyTag}%`} AND ${playlists.name} = '今日推荐' THEN 0 ELSE 1 END`;
  const recency = sql`COALESCE(${playlists.updatedAt}, ${playlists.createdAt})`;
  // Server-side paging + name search: cards scroll the whole library, so the
  // response carries a total and only the requested page (offset/size).
  const q = (getParam(c, "query") || "").trim();
  const nameWhere = q ? like(playlists.name, `%${q}%`) : undefined;
  const whereAll = where && nameWhere ? and(where, nameWhere) : (where || nameWhere);
  const total = db.select({ n: sql<number>`count(*)` }).from(playlists).where(whereAll).get()?.n ?? 0;
  const offset = Math.max(0, parseInt(getParam(c, "offset") || "0", 10) || 0);
  const size = parseInt(getParam(c, "size") || "0", 10) || 0;
  const base = db.select().from(playlists).where(whereAll).orderBy(dailyOrder, desc(recency));
  const page = size > 0 ? base.limit(size).offset(offset).all() : base.all();
  return c.json(ok({ playlists: { total, playlist: page.map(p => { const outId = p.pluginLogicalId || p.id; return { id: outId, name: p.name, owner: p.ownerId, public: !!p.isPublic, created: p.createdAt || new Date().toISOString(), changed: p.updatedAt || new Date().toISOString(), songCount: p.songCount || 0, duration: p.duration || 0, coverArt: `pl-${outId}`, comment: p.comment || "", isImported: !!p.sourceUrl, syncEnabled: !!p.syncEnabled, favorite: favIds.has(p.id), sourcePlatform: p.sourcePlatform || "" }; }) } }));
});

restRoutes.get("/getPlaylist", permMiddleware(PERM.PLAYLIST_VIEW), async (c) => {
  const id = getParam(c, "id") || "";
  const user = c.get("user");
  // 统一解析:插件托管逻辑 id(类合/固定推荐/漫游)按 actor 确保并取本人副本;普通歌单/物理 id 原样。
  const resolved = await resolvePlaylistForActor(id, (user as any)?.id ?? null, { allowAdminRead: !!(user as any)?.isAdmin });
  if (!resolved.ok || !resolved.row) return c.json(fail(70, "Playlist not found"));
  const playlist = resolved.row;
  // 学习歌单不对第三方客户端开放(与音乐歌单严格分开)。
  if (playlist.kind === "study") return c.json(fail(70, "Playlist not found"));
  const physicalId = playlist.id as string;
  const outId = (playlist.pluginLogicalId as string) || physicalId;
  // 用户级歌单读取时的通用懒刷新(核心不写死插件;仅启用插件钩子生效)。
  if (resolved.logicalId) notifyUserPlaylistRead(resolved.logicalId, (user as any)?.id ?? null);
  // Private playlists are only visible to the owner (admins can view all).
  // 导入/插件歌单(sourceUrl 非空)属于音乐库内容,对所有登录用户开放。
  if (!playlist.isPublic && playlist.ownerId !== user?.id && !user?.isAdmin && !playlist.sourceUrl) {
    return c.json(fail(50, "Playlist is private"));
  }
  // 详情/读取路径即时异步触发本人副本高优先级匹配(有 stub 时;不阻塞响应)。
  if ((user as any)?.id && playlist.ownerId === (user as any).id) {
    const stubCount = (db.select({ n: sql<number>`count(*)` }).from(playlistSongs).where(and(
      eq(playlistSongs.playlistId, physicalId),
      eq(playlistSongs.playable, 0),
      isNotNull(playlistSongs.externalTitle),
      sql`${playlistSongs.externalTitle} != ''`,
    )).get()?.n) ?? 0;
    if (stubCount > 0) {
      void runPlaylistAutoMatch(outId, { actorUserId: (user as any).id, priority: 10 }).catch(() => {});
    }
  }
  // Server-side paging: only the requested page of playable entries is pulled
  // from SQL (was: read the whole playlist into memory, slice, then O(N) scan).
  // OpenSubsonic clients can only play library-matched tracks. Unmatched remote
  // stubs are NOT exposed to third-party clients (they cannot be streamed);
  // the web UI uses /rest/api/v1/playlists/:id/tracks to see the full list.
  const playableWhere = and(
    eq(playlistSongs.playlistId, physicalId),
    eq(playlistSongs.playable, 1),
    isNotNull(playlistSongs.songId),
  );
  const songTotal = db.select({ n: sql<number>`count(*)` }).from(playlistSongs).where(playableWhere).get()?.n ?? 0;
  const offset = Math.max(0, parseInt(getParam(c, "offset") || "0", 10) || 0);
  const size = parseInt(getParam(c, "size") || "0", 10) || 0;
  const pageEntries = size > 0
    ? db.select().from(playlistSongs).where(playableWhere).orderBy(playlistSongs.id).limit(size).offset(offset).all()
    : db.select().from(playlistSongs).where(playableWhere).orderBy(playlistSongs.id).all();
  const starredSet = getStarredSet(user?.id);
  // Batch song lookups ONCE (was N+1: a songs query per entry, plus a second
  // pass inside the duration reducer). Map keeps id -> row for both passes.
  const songIds = pageEntries.map(e => e.songId!).filter(Boolean);
  const songMap = songIds.length
    ? new Map(db.select().from(songs).where(inArray(songs.id, songIds)).all().map(s => [s.id, s]))
    : new Map<string, any>();
  const entryChildren = pageEntries.map(e => {
    const song = e.songId ? songMap.get(e.songId) : null;
    return song ? { ...songToChild(song, starredSet), playable: true } : null;
  }).filter(Boolean);
  // Duration over the returned page only (bounded by LIMIT, no full-list scan).
  let duration = 0;
  for (const e of pageEntries) {
    const song = e.songId ? songMap.get(e.songId) : null;
    duration += song?.duration || 0;
  }
  return c.json(ok({ playlist: {
    id: outId, name: playlist.name, owner: playlist.ownerId, public: !!playlist.isPublic,
    created: playlist.createdAt || new Date().toISOString(), changed: playlist.updatedAt || new Date().toISOString(),
    songCount: entryChildren.length, songTotal, duration,
    coverArt: `pl-${outId}`, comment: playlist.comment || "",
    sourcePlatform: playlist.sourcePlatform || "",
    isImported: isImportedPlaylist(playlist),
    pluginSynced: isPluginSyncPlaylist(playlist),
    syncEnabled: !!playlist.syncEnabled,
    entry: entryChildren,
  } }));
});

// Parse JSON body with form-encoded fallback (OpenSubsonic clients use form params, our frontend uses JSON)
// Repeated query params (e.g. songIdToAdd=a&songIdToAdd=b) are collected into arrays
async function parseBody(c: any): Promise<Record<string, any>> {
  try {
    const ct = c.req.header("content-type") || "";
    if (ct.includes("application/json")) return await c.req.json();
  } catch {}
  const result: Record<string, any> = {};
  const url = new URL(c.req.url);
  for (const [k, v] of url.searchParams.entries()) {
    if (k in result) {
      if (Array.isArray(result[k])) result[k].push(v);
      else result[k] = [result[k], v];
    } else {
      result[k] = v;
    }
  }
  const form = await c.req.parseBody().catch(() => ({}));
  for (const [k, v] of Object.entries(form)) {
    if (k in result) {
      if (Array.isArray(result[k])) result[k].push(v);
      else result[k] = [result[k], v];
    } else {
      result[k] = v;
    }
  }
  return result;
}

function toIdArray(v: any): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (v === undefined || v === null) return [];
  return String(v).split(",").filter(Boolean);
}

restRoutes.all("/createPlaylist", permMiddleware(PERM.PLAYLIST_MANAGE), async (c) => {
  const user = c.get("user");
  const body = await parseBody(c);
  const id = `pl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const name = (body.name as string) || "New Playlist";
  db.insert(playlists).values({ id, name, ownerId: user?.id || "" }).run();
  const songIds = [...toIdArray(body.songId), ...toIdArray(body.songIds)];
  songIds.forEach((sid, i) => { db.insert(playlistSongs).values({ playlistId: id, songId: sid, position: i, playable: 1 }).run(); });
  refreshPlaylistCounts(id);
  return c.json(ok({ playlist: { id, name, songCount: songIds.length, duration: 0, created: new Date().toISOString(), changed: new Date().toISOString(), owner: user?.id || "", public: false } }));
});

restRoutes.all("/updatePlaylist", permMiddleware(PERM.PLAYLIST_MANAGE), async (c) => {
  const user = c.get("user");
  const body = await parseBody(c);
  const rawPlaylistId = (body.playlistId as string) || (body.id as string) || "";
  if (!rawPlaylistId) return c.json(fail(10, "Missing playlistId"));
  const resolved = await resolvePlaylistForActor(rawPlaylistId, (user as any)?.id ?? null);
  if (!resolved.ok || !resolved.row) return c.json(fail(70, "Playlist not found"));
  const playlist = resolved.row;
  const playlistId = playlist.id as string;
  // Only owner (or admin) can modify a playlist; others' public playlists are read-only
  if (playlist.ownerId !== user?.id && !user?.isAdmin) {
    return c.json(fail(50, "Not authorized to modify this playlist"));
  }
  // 插件托管副本:禁止改 name / comment / public / syncEnabled(仅允许曲目增删)。
  if (playlist.pluginLogicalId) {
    if (body.name !== undefined || body.comment !== undefined || body.public !== undefined || body.syncEnabled !== undefined) {
      return c.json(fail(50, "插件托管的推荐歌单不可修改名称/备注/公开/同步,仅可增删曲目"));
    }
  }
  const isImported = !!playlist.sourceUrl;
  // Imported playlists are read-only for tracks: track list follows the platform, sync via /sync
  const wantsTrackEdit = toIdArray(body.songIdToAdd).length > 0 || toIdArray(body.songIdToRemove).length > 0 || toIdArray(body.songIndexToRemove).length > 0;
  if (isImported && wantsTrackEdit) {
    return c.json(fail(50, "导入歌单的曲目只读,请在原平台修改后同步"));
  }
  if (!playlist.pluginLogicalId) {
    if (body.name) db.update(playlists).set({ name: body.name as string, updatedAt: new Date().toISOString() }).where(eq(playlists.id, playlistId)).run();
    if (body.comment !== undefined) db.update(playlists).set({ comment: String(body.comment), updatedAt: new Date().toISOString() }).where(eq(playlists.id, playlistId)).run();
    if (body.public !== undefined) db.update(playlists).set({ isPublic: body.public ? 1 : 0, updatedAt: new Date().toISOString() }).where(eq(playlists.id, playlistId)).run();
    if (body.syncEnabled !== undefined) db.update(playlists).set({ syncEnabled: body.syncEnabled ? 1 : 0, updatedAt: new Date().toISOString() }).where(eq(playlists.id, playlistId)).run();
  }

  // Remove by song index (OpenSubsonic: songIndexToRemove, zero-based positions)
  const indicesToRemove: number[] = toIdArray(body.songIndexToRemove).map(x => parseInt(x)).filter(n => !isNaN(n));
  // Remove by song id (legacy)
  const idsToRemove = toIdArray(body.songIdToRemove);
  const allEntries = db.select().from(playlistSongs).where(eq(playlistSongs.playlistId, playlistId)).all();
  if (indicesToRemove.length > 0) {
    for (const idx of indicesToRemove) {
      const entry = allEntries[idx];
      if (entry) db.delete(playlistSongs).where(eq(playlistSongs.id, entry.id)).run();
    }
  }
  if (idsToRemove.length > 0) {
    for (const sid of idsToRemove) {
      db.delete(playlistSongs).where(and(eq(playlistSongs.playlistId, playlistId), eq(playlistSongs.songId, sid))).run();
    }
  }

  // Add songs (OpenSubsonic: songIdToAdd, can be repeated / comma-separated)
  const idsToAdd = toIdArray(body.songIdToAdd);
  if (idsToAdd.length > 0) {
    const count = db.select().from(playlistSongs).where(eq(playlistSongs.playlistId, playlistId)).all().length;
    idsToAdd.forEach((sid, i) => {
      const exists = db.select().from(playlistSongs).where(and(eq(playlistSongs.playlistId, playlistId), eq(playlistSongs.songId, sid))).get();
      if (!exists) db.insert(playlistSongs).values({ playlistId, songId: sid, position: count + i, playable: 1 }).run();
    });
  }
  // Track list changed -> the self-built cover (first song's album cover) may need refresh
  if (idsToAdd.length > 0 || indicesToRemove.length > 0 || idsToRemove.length > 0) {
    clearPlaylistCoverCache(playlistId);
  }
  refreshPlaylistCounts(playlistId);
  return c.json(ok());
});

restRoutes.all("/deletePlaylist", permMiddleware(PERM.PLAYLIST_MANAGE), async (c) => {
  const user = c.get("user");
  const body = await parseBody(c);
  const id = (body.id as string) || (body.playlistId as string) || "";
  if (!id) return c.json(fail(10, "Missing id"));
  if (isFixedRecommendPlaylist(id)) return c.json(fail(10, "固定推荐歌单(今日/本地/漫游)由插件每日重建,不可删除"));
  const playlist = db.select().from(playlists).where(eq(playlists.id, id)).get();
  if (!playlist) return c.json(fail(70, "Playlist not found"));
  if (playlist.pluginLogicalId) return c.json(fail(10, "插件托管的推荐歌单由插件每日重建,不可删除"));
  // Only owner (or admin) can delete; others' public playlists are read-only
  if (playlist.ownerId !== user?.id && !user?.isAdmin) {
    return c.json(fail(50, "Not authorized to delete this playlist"));
  }
  deletePlaylistCascade(id);
  return c.json(ok());
});

// ==================== Starring ====================

function parseStarIds(raw: string | undefined): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(String);
  return String(raw).split(",").filter(Boolean);
}

/**
 * 收藏变动 → 推给**同一用户**的所有 WS 连接(`song_starred`)。
 *
 * 为什么需要:收藏是用户私有状态,但各家客户端只在本地做乐观更新 —— 在 Web 端点红心,
 * 被遥控的 Windows/安卓客户端那颗红心不会动(它的 `Song.starred` 是入队时的快照,
 * 队列项本身不带 starred)。用户 2026-09-15 实测反馈即此。
 *
 * 只推给同账号连接:收藏是 per-user 的,推给别人既泄漏又不正确。
 */
function notifyStarredChanged(
  userId: string,
  songIds: string[],
  starred: boolean,
  albumIds: string[] = [],
  artistIds: string[] = [],
): void {
  if (songIds.length === 0 && albumIds.length === 0 && artistIds.length === 0) return;
  try {
    sendToUser(userId, {
      type: "song_starred",
      songIds,
      starred,
      albumIds,
      artistIds,
    });
  } catch { /* WS 不可用时静默:客户端下次全量拉取自会一致 */ }
}

restRoutes.get("/star", permMiddleware(PERM.FAVORITES_MANAGE), (c) => {
  const user = c.get("user");
  if (!user) return c.json(fail(40, "Unauthorized"));
  const ids = parseStarIds(getParam(c, "id"));
  const albumIds = parseStarIds(getParam(c, "albumId"));
  const artistIds = parseStarIds(getParam(c, "artistId"));
  // 三类收藏相互独立:id=歌曲, albumId=专辑, artistId=艺人,互不连坐。
  for (const id of ids) {
    const existing = db.select().from(userFavoriteSongs).where(and(eq(userFavoriteSongs.userId, user.id), eq(userFavoriteSongs.songId, id))).get();
    if (!existing) db.insert(userFavoriteSongs).values({ userId: user.id, songId: id }).run();
  }
  for (const aid of albumIds) {
    const existing = db.select().from(userFavoriteAlbums).where(and(eq(userFavoriteAlbums.userId, user.id), eq(userFavoriteAlbums.albumId, aid))).get();
    if (!existing) db.insert(userFavoriteAlbums).values({ userId: user.id, albumId: aid }).run();
  }
  for (const arid of artistIds) {
    const existing = db.select().from(userFavoriteArtists).where(and(eq(userFavoriteArtists.userId, user.id), eq(userFavoriteArtists.artistId, arid))).get();
    if (!existing) db.insert(userFavoriteArtists).values({ userId: user.id, artistId: arid }).run();
  }
  notifyStarredChanged(user.id, ids, true, albumIds, artistIds);
  return c.json(ok());
});

restRoutes.get("/unstar", permMiddleware(PERM.FAVORITES_MANAGE), (c) => {
  const user = c.get("user");
  if (!user) return c.json(fail(40, "Unauthorized"));
  const ids = parseStarIds(getParam(c, "id"));
  const albumIds = parseStarIds(getParam(c, "albumId"));
  const artistIds = parseStarIds(getParam(c, "artistId"));
  // 只取消对应类型的收藏,不动其他类型(取消专辑收藏不会取消其下歌曲收藏)。
  for (const id of ids) db.delete(userFavoriteSongs).where(and(eq(userFavoriteSongs.userId, user.id), eq(userFavoriteSongs.songId, id))).run();
  for (const aid of albumIds) db.delete(userFavoriteAlbums).where(and(eq(userFavoriteAlbums.userId, user.id), eq(userFavoriteAlbums.albumId, aid))).run();
  for (const arid of artistIds) db.delete(userFavoriteArtists).where(and(eq(userFavoriteArtists.userId, user.id), eq(userFavoriteArtists.artistId, arid))).run();
  notifyStarredChanged(user.id, ids, false, albumIds, artistIds);
  return c.json(ok());
});

// OpenSubsonic setRating:id 支持歌曲/专辑/歌手(均为 uuid,无前缀),rating 0–5;
// rating=0 等价删除评分。GET/POST/.view 由底部兼容垫片统一补全。
restRoutes.all("/setRating", permMiddleware(PERM.FAVORITES_MANAGE), async (c) => {
  const user = c.get("user");
  if (!user) return c.json(fail(40, "Unauthorized"));
  const body = await parseBody(c);
  const id = String(body.id || getParam(c, "id") || "");
  const rating = Math.max(0, Math.min(5, parseInt(String(body.rating ?? getParam(c, "rating") ?? "0"), 10) || 0));
  if (!id) return c.json(fail(10, "Missing id"));
  let itemType: string | null = null;
  if (db.select({ id: songs.id }).from(songs).where(and(eq(songs.id, id), eq(songs.kind, "music"))).get()) itemType = "song";
  else if (db.select({ id: albums.id }).from(albums).where(eq(albums.id, id)).get()) itemType = "album";
  else if (db.select({ id: artists.id }).from(artists).where(eq(artists.id, id)).get()) itemType = "artist";
  if (!itemType) return c.json(fail(70, "Item not found"));
  const now = new Date().toISOString();
  if (rating === 0) {
    db.delete(userRatings).where(and(eq(userRatings.userId, user.id), eq(userRatings.itemType, itemType), eq(userRatings.itemId, id))).run();
  } else {
    db.insert(userRatings).values({ userId: user.id, itemType, itemId: id, rating, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({ target: [userRatings.userId, userRatings.itemType, userRatings.itemId], set: { rating, updatedAt: now } }).run();
  }
  return c.json(ok());
});

restRoutes.get("/getStarred", permMiddleware(PERM.FAVORITES_MANAGE), (c) => {
  const user = c.get("user");
  if (!user) return c.json(ok({ starred: { song: [], album: [], artist: [] } }));
  const favs = db.select().from(userFavoriteSongs).where(eq(userFavoriteSongs.userId, user.id)).all();
  const starredSet = new Set(favs.map(f => f.songId));
  // 2026-12-15:原实现逐条收藏各发一次 SELECT(N+1);改为按收藏 id 分批 inArray
  // 一次取回再按收藏顺序回填(500 个一批,避开 SQLite 变量数上限)。
  const songMap = selectSongsByIds(favs.map(f => f.songId));
  const favSongs = favs
    .map(f => songMap.get(f.songId))
    .filter((s): s is NonNullable<typeof s> => Boolean(s))
    .map(s => songToChild(s, starredSet));
  // 专辑/艺人收藏各自独立读表(不再从歌曲收藏推导)。
  const albumSet = getAlbumStarredSet(user.id);
  const albumFavs = db.select().from(userFavoriteAlbums).where(eq(userFavoriteAlbums.userId, user.id)).all();
  const albumMap = selectAlbumsByIds(albumFavs.map(f => f.albumId));
  const favAlbums = albumFavs
    .map(f => albumMap.get(f.albumId))
    .filter((a): a is NonNullable<typeof a> => Boolean(a))
    .map(a => albumToID3(a, albumSet));
  const artistSet = getArtistStarredSet(user.id);
  const artistFavs = db.select().from(userFavoriteArtists).where(eq(userFavoriteArtists.userId, user.id)).all();
  const artistMap = selectArtistsByIds(artistFavs.map(f => f.artistId));
  const favArtists = artistFavs
    .map(f => artistMap.get(f.artistId))
    .filter((a): a is NonNullable<typeof a> => Boolean(a))
    .map(a => artistToID3(a, artistSet));
  return c.json(ok({ starred: { song: favSongs, album: favAlbums, artist: favArtists } }));
});

// 收藏状态轻量端点(2026-11-09):歌曲行/首页只需要知道「哪些 id 已收藏」,不需要完整
// 对象。标准 getStarred2 会逐条查歌曲/专辑/艺人并序列化完整 ID3 对象(800+ 收藏实测
// ~187KB、~280ms,且与首页其它请求争用事件循环),这里只回三类 id 数组。
// 标准 getStarred2 保持不变 —— 第三方 Subsonic 客户端与收藏页仍走原接口。
restRoutes.get("/api/v1/favorites/ids", permMiddleware(PERM.FAVORITES_MANAGE), (c) => {
  const user = c.get("user");
  if (!user) return c.json(ok({ favoriteIds: { song: [], album: [], artist: [] } }));
  const songIds = db.select({ id: userFavoriteSongs.songId }).from(userFavoriteSongs)
    .where(eq(userFavoriteSongs.userId, user.id)).all().map(r => r.id);
  const albumIds = db.select({ id: userFavoriteAlbums.albumId }).from(userFavoriteAlbums)
    .where(eq(userFavoriteAlbums.userId, user.id)).all().map(r => r.id);
  const artistIds = db.select({ id: userFavoriteArtists.artistId }).from(userFavoriteArtists)
    .where(eq(userFavoriteArtists.userId, user.id)).all().map(r => r.id);
  return c.json(ok({ favoriteIds: { song: songIds, album: albumIds, artist: artistIds } }));
});

restRoutes.get("/getStarred2", permMiddleware(PERM.FAVORITES_MANAGE), (c) => {
  const user = c.get("user");
  if (!user) return c.json(ok({ starred2: { song: [], album: [], artist: [], songTotal: 0, albumTotal: 0, artistTotal: 0 } }));
  const favs = db.select().from(userFavoriteSongs).where(eq(userFavoriteSongs.userId, user.id)).all();
  const favIds = favs.map(f => f.songId);
  const q = (getParam(c, "query") || "").trim().toLowerCase();
  const offset = Math.max(0, parseInt(getParam(c, "offset") || "0", 10) || 0);
  const size = parseInt(getParam(c, "size") || "0", 10) || 0;
  // 搜索:在整份最爱 ID 集上做 SQL 过滤(title/artist/album),再分页,保证 total 正确。
  let matched: Set<string> | null = null;
  if (q && favIds.length) {
    const rows = db.select({ id: songs.id }).from(songs)
      .where(and(inArray(songs.id, favIds),
        or(like(songs.title, `%${q}%`), like(songs.artist, `%${q}%`), like(songs.album, `%${q}%`)))).all();
    matched = new Set(rows.map(r => r.id));
  }
  const ordered = matched ? favs.filter(f => matched!.has(f.songId)) : favs;
  const songTotal = ordered.length;
  const starredSet = new Set(favIds);
  const slice = size > 0 ? ordered.slice(offset, offset + size) : ordered;
  // Only fetch the songs on the requested page (not the whole favorite list),
  // so a library with thousands of starred tracks doesn't pull them all at once.
  // [2026-12-08 治本] 保留本页原始行以便收集 groupKey(已建索引列):下方组成员行查询
  // 若按 group_id 过滤会走 SCAN songs 全表扫(240 实测 15 万行 595ms),改用
  // group_key 索引筛选 + group_id 精确过滤后 5.8ms,且 240 全库验证分组等价。
  const sliceSongMap = selectSongsByIds(slice.map(f => f.songId));
  const resolvedSongs = slice
    .map(f => sliceSongMap.get(f.songId))
    .filter((s): s is NonNullable<typeof s> => Boolean(s));
  const favSongs = resolvedSongs.map(s => songToChild(s, starredSet));
  // 组内多源:一次查询收藏页内所有 group_id 的成员行,按组合并附加
  // (前端收藏页据此合并展示同一首歌的本地/WebDAV/平台多源)
  const favGroupIds = [...new Set(resolvedSongs.map(s => (s as any).groupId as string | null).filter(Boolean))] as string[];
  const favGroupKeys = [...new Set(resolvedSongs.map(s => (s as any).groupKey as string | null).filter(Boolean))] as string[];
  if (favGroupIds.length) {
    try {
      // [2026-12-08 治本] group_id 无索引 → 15 万行全表扫(240 实测 595ms,三个并发
      // 收藏页请求叠加 + 写库竞争放大到 4~6s,撞窗时把切歌 cast 起点一并拖住)。
      // group_key 有 idx_songs_group_key 索引:先按 key 走索引缩小候选,再用 group_id
      // 精确过滤保证语义不变 —— group_key 与 group_id 并非一一对应(240 全库 1541
      // 个 key 跨多个 id),只按 key 查会多带 5 行污染组内多源,故两条件必须同时用。
      // 实测 595ms → 5.8ms,成员行 284 条零漏零多。
      const memberRows = favGroupKeys.length
        ? db.select().from(songs).where(and(inArray(songs.groupKey, favGroupKeys), inArray(songs.groupId, favGroupIds))).all()
        : db.select().from(songs).where(inArray(songs.groupId, favGroupIds)).all();
      attachGroupSources(favSongs as any, memberRows, resolveSongCover);
    } catch (e) {
      log.error("收藏页组内多源查询失败", { err: (e as Error)?.message || e });
    }
  }

  // 专辑收藏:独立读 user_favorite_albums,支持按名称/艺人搜索与分页。
  const albumFavs = db.select().from(userFavoriteAlbums).where(eq(userFavoriteAlbums.userId, user.id)).all();
  const albumIds = albumFavs.map(f => f.albumId);
  const albumRows = albumIds.length ? db.select().from(albums).where(inArray(albums.id, albumIds)).all() : [];
  const albumById = new Map(albumRows.map(a => [a.id, a]));
  const orderedAlbums = albumFavs.map(f => albumById.get(f.albumId)).filter((a): a is NonNullable<typeof a> => Boolean(a));
  const albumMatched = q ? orderedAlbums.filter(a => (a.name || "").toLowerCase().includes(q) || (a.artist || "").toLowerCase().includes(q)) : orderedAlbums;
  const albumTotal = albumMatched.length;
  const albumSlice = size > 0 ? albumMatched.slice(offset, offset + size) : albumMatched;
  const starredAlbumSet = new Set(albumIds);
  const favAlbums = albumSlice.map(a => albumToID3(a, starredAlbumSet));

  // 艺人收藏:独立读 user_favorite_artists,支持按名称搜索与分页。
  const artistFavs = db.select().from(userFavoriteArtists).where(eq(userFavoriteArtists.userId, user.id)).all();
  const artistIds = artistFavs.map(f => f.artistId);
  const artistRows = artistIds.length ? db.select().from(artists).where(inArray(artists.id, artistIds)).all() : [];
  const artistById = new Map(artistRows.map(a => [a.id, a]));
  const orderedArtists = artistFavs.map(f => artistById.get(f.artistId)).filter((a): a is NonNullable<typeof a> => Boolean(a));
  const artistMatched = q ? orderedArtists.filter(a => (a.name || "").toLowerCase().includes(q)) : orderedArtists;
  const artistTotal = artistMatched.length;
  const artistSlice = size > 0 ? artistMatched.slice(offset, offset + size) : artistMatched;
  const starredArtistSet = new Set(artistIds);
  const favArtists = artistSlice.map(a => artistToID3(a, starredArtistSet));

  return c.json(ok({ starred2: { song: favSongs, album: favAlbums, artist: favArtists, songTotal, albumTotal, artistTotal } }));
});

// ==================== Scrobble ====================

// 播放历史写入与去重统一在 services/playHistory.recordPlay(10min 窗口只刷新
// played_at,playCount 仅新插入 +1),设备/投屏结算与 /rest/scrobble 共用同一口径。

// 播放记录上报。Subsonic/OpenSubsonic 规范是 **GET**;客户端实现里则两种都有
// (Web 前端与多数第三方客户端用 GET,MusicFlow-client ≤v5.0.1 用 POST)。
// 这里同时接受 GET 与 POST:只听 GET 会让那些客户端一直 404、播放记录静默丢失
// (2026-09-15 实测日志:`POST /rest/scrobble` → 404,历史里查不到播放)。
// 参数仍从 query 读(`getParam`),POST + queryParameters 的调用方式天然兼容。
restRoutes.on(["GET", "POST"], "/scrobble", permMiddleware(PERM.HISTORY_MANAGE), (c) => {
  const user = c.get("user");
  const id = getParam(c, "id");
  const nowIso = new Date().toISOString();
  if (!user || !id) return c.json(ok());
  const songRow: any = db.select().from(songs).where(eq(songs.id, id)).get();
  // 学习音频不写音乐历史/播放次数,也不外发 scrobble(学习进度走 /v1/study/progress)。
  if (!songRow || songRow.kind === "study") return c.json(ok());
  const submission = (getParam(c, "submission") || "true") !== "false";
  if (submission) {
    // 统一走 recordPlay:同用户同曲 10 分钟窗口只刷新 played_at,playCount 仅新插入 +1
    // (修正旧实现窗口内重复也 +1 的问题);学习音频由 recordPlay 内部跳过。
    recordPlay(user.id, id, { trigger: "scrobble" });
  }
  // Dispatch to enabled scrobbler plugins (Last.fm / ListenBrainz / ...).
  // Fire-and-forget: a scrobbler failure must never break the request, and the
  // plugin layer already isolates each scrobbler's errors.
  // 派发去重:客户端(尤其 OpenSubsonic)会对同一首歌连发多个 /scrobble——
  // now-playing 常连发多次、submission 偶发重复。playHistory 的去重只挡 DB
  // 写入、挡不住插件派发,这里按「用户+歌曲+窗口」只放行一次,否则每次调用
  // 都会真实地向 Last.fm / ListenBrainz 提交一条重复收听记录。
  try {
    const event = {
      songId: id,
      title: songRow?.title || "",
      artist: songRow?.artist || "",
      album: songRow?.album || undefined,
      duration: songRow?.duration || undefined,
      playedAt: nowIso,
    };
    const allowDispatch = submission ? dedupeScrobbleDispatch(user.id, id) : dedupePlayDispatch(user.id, id);
    if (allowDispatch) notifyScrobble(submission ? "scrobble" : "play", event).catch(() => {});
  } catch { /* never block the scrobble response */ }
  return c.json(ok());
});

restRoutes.get("/getNowPlaying", (c) => c.json(ok({ nowPlaying: { entry: [] } })));

// ==================== Lyrics ====================

restRoutes.get("/getLyrics", permMiddleware(PERM.LYRICS_VIEW), async (c) => {
  const artist = getParam(c, "artist") || "";
  const title = getParam(c, "title") || "";
  let song: any = null;
  if (title) {
    song = db.select().from(songs).where(and(eq(songs.title, title), eq(songs.artist, artist || ""))).get()
      || db.select().from(songs).where(eq(songs.title, title)).get();
  }
  if (!song) return c.json(ok({ lyrics: { artist, title, value: "" } }));
  const lines = await getLyricsForSongId(song.id);
  // 歌词取完后再触发封面预取：避免封面搜索与歌词搜索并发抢占 tag-provider 的 QQ 串行队列，
  // 且封面搜索可复用歌词刚写入的搜索 memo（不再重复打上游）。
  prefetchCoverForSong(song as any);
  const value = lines ? lines.map(l => `[${fmtLrcTime(l.time)}]${l.text}`).join("\n") : "";
  return c.json(ok({ lyrics: { artist, title, value } }));
});

restRoutes.get("/getLyricsBySongId", permMiddleware(PERM.LYRICS_VIEW), async (c) => {
  const id = getParam(c, "id") || "";
  const song = db.select().from(songs).where(eq(songs.id, id)).get();
  let lines = null;
  if (song) {
    lines = await getLyricsForSong(song as any);
    // 歌词取完后再触发封面预取：避免封面搜索与歌词搜索并发抢占 tag-provider 的 QQ 串行队列，
    // 且封面搜索可复用歌词刚写入的搜索 memo（不再重复打上游）。
    prefetchCoverForSong(song as any);
  } else if (id.startsWith("remote:")) {
    // 远程未入库歌曲(web 端 remote:<provider>:<source>:<rid> 直放,无 DB 行):用请求
    // 里的曲目字段现场构造虚拟 web 歌曲,复用同一条在线歌词管线(lyricProvider 搜索 /
    // legacy lyricUrl)。title/artist/album/duration/cover 由前端在查询串中携带。
    const parts = id.split(":");
    const providerId = parts[1] || "";
    const source = parts[2] || "";
    const rid = parts.slice(3).join(":");
    const cfg = getConfiguredProvider(providerId);
    if (cfg && source && rid) {
      const title = getParam(c, "title") || "";
      const artist = getParam(c, "artist") || "";
      const album = getParam(c, "album") || "";
      const duration = Number(getParam(c, "duration") || 0) || 0;
      const virtualSong = {
        id: rid,
        title,
        artist,
        album,
        duration,
        type: "web",
        pluginEntry: providerId,
        url: cfg.provider.streamUrl(cfg.config, {
          source,
          id: rid,
          name: title || "Unknown",
          artist: artist || "Unknown",
          album,
          duration,
          cover: getParam(c, "cover") || "",
        }),
        sourceData: JSON.stringify({ source, extra: null }),
      };
      lines = await getLyricsForSong(virtualSong);
    }
  }
  if (!lines) return c.json(ok({ lyricsList: { structuredLyrics: [] } }));
  return c.json(ok({ lyricsList: { structuredLyrics: [lrcToStructured(lines, "und")] } }));
});

function fmtLrcTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const ms = Math.floor((sec - Math.floor(sec)) * 1000);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}

// ==================== Media retrieval ====================

// parseSongPath / getWebDAVUrl 已从本文件移除:parseSongPath 复用 utils/localSourceProbe.ts,
// getWebDAVUrl 随源解析一起抽到 services/source/networkInput.ts —— 出流与后台预取必须共用
// 同一份推导(两套副本必然漂移,漂移的后果是「预取成功但播不到」,日志上看不出来)。

// ==================== 转码拉流（OpenSubsonic /rest/stream 语义） ====================
// 需要转码时用系统 ffmpeg 把音源实时转成目标格式输出为分块流：
//   - 转码流不可按字节 Range 断点续传 → 不返回 Content-Length / Accept-Ranges，
//     客户端（shouldUseServerTimeOffsetSeek）改用 timeOffset 重新拉流 seek；
//   - 客户端断开立即 kill ffmpeg 并释放并发槽，避免孤儿进程持续烧 CPU。
async function serveTranscodedSong(
  c: any,
  input: { source: string; headers?: Record<string, string> },
  opts: { format: "mp3" | "aac"; bitrateKbps: number; timeOffset?: number; af?: string[]; songId?: string; prefetch?: boolean },
) {
  // ffmpeg 输入硬契约:回环 token URL 或本地路径(见 services/castSession.ts 注释 / SPEC §1.8)。
  if (/^https?:\/\//i.test(input.source) && !input.source.startsWith(loopbackBase())) {
    log.warn("ffmpeg 输入应为回环 token URL,外部直链会踩 DNS / 302+Auth 坑", { source: input.source.slice(0, 120) });
  }
  const { transcodeArgs } = await import("../../services/transcode.js");
  const args = transcodeArgs({
    source: input.source,
    headers: input.headers,
    format: opts.format,
    bitrateKbps: opts.bitrateKbps,
    timeOffsetSec: opts.timeOffset,
    ...(opts.af && opts.af.length > 0 ? { af: opts.af } : {}),
  });
  // debug:转码 seek 的最终落点 —— ffmpeg 参数里的 -ss 才是「真正从第几秒开始解码」。
  // 进度条「定位恒偏小 / 拖动后跳回」时,用它和 [stream] 那行的 timeOffset 对照,
  // 就能区分「参数没传下来」和「传下来了但 ffmpeg 没照做」。
  if (opts.timeOffset && opts.timeOffset > 0) {
    log.debug(`[transcode] ${opts.songId ?? "-"} ${opts.format} ${opts.bitrateKbps}kbps timeOffset=${opts.timeOffset}s args=${args.join(" ").slice(0, 200)}`);
  }
  // 用 Readable.toWeb 把 Node 可读流显式转成 Web ReadableStream。
  // 直接把 child.stdout(Node Readable) 丢进 new Response() 时,undici 在流结束处
  // 会对 ReadableByteStreamController 调用两次 close()(child_process 的 stdout
  // 既发 'end' 又发 'close'),在 Node 22 上抛
  // "ReadableStream is already closed"(ERR_INVALID_STATE),导致 DLNA 音箱拉到的
  // 转码流(ogg→mp3)直接 500、无声。toWeb 单源 close 在 serveFfmpegPipe 内处理。
  // (出流公用逻辑见 serveFfmpegPipe:并发槽/abort 联动/stderr 排空/P0-4 上报。)
  return serveFfmpegPipe(c, {
    songId: opts.songId,
    mime: TRANSCODE_MIME[opts.format],
    sourceLabel: input.source.slice(0, 120),
    args,
    // P2-5:这里进「音质转码」池 —— 走到本函数的前提就是客户端显式要了
    // format / maxBitRate(decideTranscode 判定),不能被默认管道挤占。
    slot: "quality",
    ...(opts.prefetch ? { prefetch: true } : {}),
  });
}

/**
 * 本次出流的 -af 链(P2-1):D2 默认实时 loudnorm(有测量走静态)＋限制器。
 * 开关(P5-1/P5-2):`channel` 决定用哪个通道的开关判定 ——
 * `"http"`(缺省,`/rest/stream` 与 `/stream-remote`)/ `"dlna"`;传 `null` 表示
 * **调用方已判定本次不带滤镜链**(该设备的 DLNA 单设备回退) ⇒ 直接空链。
 * 关掉只等于空链(仍走管道,不是绕过管道 —— D9)。
 * song 为空(stream-remote 未入库行)时按无测量处理。
 *
 * 第 2 个入参(P4-2)是**该播放器的 DSP 配置**(`dlna:<id>` / `local:<clientId>` …);
 * 命中时插在**响度之后、限制器之前**(② → ③ → ⑤,plan §3.1)。传空串 = 无 per-player
 * 音色(HTTP 调用方没自报 peerId —— 与"没配置"同义,不是错误)。
 * 导出仅为 P2-6 契约测试能直接验证「开关关闭 = 空链」这条 D9 语义。
 */
export async function resolveRequestAf(
  song: { id?: string; path?: string | null; type?: string | null } | null,
  peerId?: string,
  channel: PipelineChannel | null = "http",
): Promise<string[]> {
  if (channel === null) return [];
  const { isChannelEnabled } = await import("../../services/audio/pipelineSwitches.js");
  if (!isChannelEnabled(channel)) return [];
  const { resolveLoudnessAf } = await import("../../services/audio/pipeline.js");
  const { playerDspFilters } = await import("../../services/playerDsp.js");
  const extraFilters = playerDspFilters(peerId, {});
  const af = resolveLoudnessAf({
    ...(song?.id ? { rowId: song.id } : {}),
    ...(extraFilters.length > 0 ? { extraFilters } : {}),
  });
  // loudnorm 滤波器内部恒上采样到 192kHz(ffmpeg 实现),而本通道输出无 -ar 输出选项、
  // flac/mp3/aac 编码器又都接受 192k → 图协商不会自动降采样 → 高采样率流直喂设备,
  // 部分 renderer(gmediarender 实锤)变速变调播放 + 媒体钟错乱(240 GGMM 案:位置
  // 0.5x 前进/overrun advance/声音异常,重播有测量走静态 volume 即正常)。
  // v4.2.3 补了这条回落但**写死 48k**,等于把真支持 96K/192K 的设备一并降级。
  // batch48 起改读**该播放器的目标采样率**(手动设置 > 设备 hello 自动宣告 > 缺省 48000;
  // 成组取成员最低值,见 services/playerRate.ts)—— 缺省值与 v4.2.3 逐字节一致,
  // 存量设备行为不变。
  // swr 必须显式声明(链中有 loudnorm,ffmpeg ticket 11323,与 ⑥ 段 outputFilters 同口径);
  // 位置:紧随 loudnorm 之后(与 DSP 链首 aresample 同位),限制器仍在链尾(契约锁 af[last])。
  // ⚠️ 目标率恒为设备的**原生率**(而不是 min(源率, 设备率)):DLNA/flow 是长连接流,
  // 同一个流里逐曲变速会让设备重新锁相(听感是曲间爆音/顿挫),统一锚到设备原生率
  // 才是一次协商、全程稳定。源率低于目标率时的那点升采样代价远小于变速的风险。
  // 目标采样率/位深(batch48/49)不能只在「链里有 loudnorm」时插:
  // 有测量值的曲子走 fixed_gain(链是 `volume=xdB` + 限制器),链里没有 loudnorm,
  // 旧逻辑直接跳过重采样 ⇒ 面板设了 96k 仍出 44.1k(2026-12-10 240 实测确证)。
  // 语义收敛为:**只要本次带滤镜链(af 非空)就锚到目标格式**;空链(= 效果关)不干预,
  // 保持 D9「关掉 = 全直出不偷偷改格式」。
  if (af.length > 0) {
    const { resolveTargetSampleRate, resolveTargetBits } = await import("../../services/playerRate.js");
    const targetRate = resolveTargetSampleRate(peerId);
    const lnIdx = af.findIndex((f) => f.includes("loudnorm"));
    let opts = `resampler=swr:osr=${targetRate}`;
    // 位深(batch49)只在 loudnorm 之后才有意义:是它把格式冲成 f32
    // (不给 osf 时 FLAC 恒落 24bit,230 实测 16bit 源也出 s32)。链里没有 loudnorm
    // 时格式本就是源位深,**不凭空插 osf** —— 契约见 tests/services/playerOutputBits.test.ts。
    // 目标档 null = 自动 = 跟随源位深;探不到源位深一律不干预。
    if (lnIdx >= 0) {
      const manualBits = resolveTargetBits(peerId);
      let autoBits: number | null = null;
      if (manualBits === null) {
        const { probeSourceBits } = await import("../../services/source/audioInfo.js");
        autoBits = await probeSourceBits(song);
      }
      const bits = manualBits ?? autoBits;
      // 降位深必须带 dither(triangular_hp)—— f32→s16 直接截断会引入相关失真。
      if (bits === 16) opts += ":osf=s16:dither_method=triangular_hp";
      else if (bits === 24) opts += ":osf=s32";
    }
    const resample = `aresample=${opts}`;
    if (lnIdx >= 0) {
      // loudnorm 内部恒上采样 192kHz(ffmpeg 实现),重采样紧跟其后,别白跑一遍。
      af.splice(lnIdx + 1, 0, resample);
    } else {
      // 无 loudnorm(静态增益 / ②段关):采样率照样要锚 —— 旧逻辑只认 loudnorm,
      // 造成「面板设 96k 仍出 44.1k」(2026-12-10 240 实测)。
      // 位置:限制器**之前** —— 契约锁 `af[last]` 恒为限制器。
      const tail = af[af.length - 1] || "";
      af.splice(tail.includes("alimiter") ? af.length - 1 : af.length, 0, resample);
    }
  }
  return af;
}

/**
 * 通用 ffmpeg 管道出流(转码/管道出流共用):并发槽＋abort 联动＋stderr 排空＋
 * P0-4(自然播完上报边播边测)＋toWeb 单源 close。调用方只负责组装 args 与 MIME。
 * slot(P2-5):申请哪个并发池 —— 「客户端显式要了档位」传 quality,默认实时管道传
 * pipeline;两池独立,互不抢槽(见 services/transcode.ts 并发限制段)。必填,
 * 免得默认值把音质转码误记成管道而悄悄失去保护。
 * extraHeaders:调用方附加头(DLNA 的 contentFeatures/forced-length/icy-metaint)。
 * icyMetaint>0 时把 stdout 按 ICY 间隔装帧(每 N 音频字节插 1 字节 0x00 空元数据):
 * 宣告了 icy-metaint 的设备会按间隔解析,不装帧会把音频字节误读成元数据长度。
 */
async function serveFfmpegPipe(
  c: any,
  opts: { songId?: string; mime: string; sourceLabel: string; args: string[]; slot: "quality" | "pipeline"; extraHeaders?: Record<string, string>; icyMetaint?: number; prefetch?: boolean },
) {
  const { spawnTranscoderWithArgs, acquireTranscodeSlot, tryAcquirePrefetchSlot } =
    await import("../../services/transcode.js");
  // 租约式占用:释放必然落到申请时那个池(分池后 release 传错池会静默吃额度)。
  //
  // Prefetch=1(客户端「下一首预取」)是**低优先级**流量:不排队、不占留给真实播放
  // 的最后一格。池里没有空位就立刻 429,让客户端静默放弃 —— 预取迟一点无所谓,
  // 绝不能因为预取先占槽而让用户点歌后等转码。正常播放仍走排队(等得到槽)。
  const releaseSlot = opts.prefetch
    ? tryAcquirePrefetchSlot(opts.slot)
    : await acquireTranscodeSlot(opts.slot);
  if (!releaseSlot) {
    return c.json(fail(0, "prefetch skipped: transcode busy"), 429);
  }
  if (c.req.raw.signal.aborted) {
    releaseSlot();
    return new Response(null, { status: 499 });
  }
  const child = spawnTranscoderWithArgs(opts.args);
  const signal = c.req.raw.signal;
  let releasedSlot = false;
  const killChild = () => { try { child.kill("SIGKILL"); } catch {} };
  const release = () => {
    if (releasedSlot) return;
    releasedSlot = true;
    signal.removeEventListener("abort", killChild);
    releaseSlot();
  };
  signal.addEventListener("abort", killChild, { once: true });
  child.once("exit", release);
  child.once("error", release);
  child.stdout.on("close", () => { killChild(); release(); });

  // B 项:登记进模块级出流注册表(②stdout 每有字节即刷新 lastDataAt,供看门狗兜底)。
  registerFfmpegPipe(child, { songId: opts.songId, source: opts.sourceLabel });

  // 排空 stderr 防止管道写满阻塞 ffmpeg,保留末尾(供 P0-4 解析 loudnorm JSON)。
  let errBuf = "";
  child.stderr.on("data", (d: Buffer) => { errBuf = (errBuf + d.toString()).slice(-8192); });
  // 诊断(行为中性,仅 debug 级):出流进程的真实退出形态。
  // 2026-10-20 AirPlay 现网「半路静默结束 → idle_early 切歌」排查需要区分三种形态:
  //   ① 自然放完(exit 0 且客户端仍在读);
  //   ② 客户端断开(signal.aborted ⇒ 被 kill);
  //   ③ 上游/下游异常退出(非 0 码或信号)。
  // 之前只有 ③ 会留痕,①② 完全静默 —— 出问题时无法判断是谁先动的手。
  const pipeStartedAt = Date.now();
  child.on("exit", (code, sig) => {
    log.debug("ffmpeg 出流结束", {
      songId: opts.songId ?? "-",
      code,
      signal: sig,
      ms: Date.now() - pipeStartedAt,
      clientAborted: signal.aborted,
      source: opts.sourceLabel.slice(0, 80),
    });
  });
  child.on("exit", (code) => {
    if (code !== 0 && code !== null) {
      log.error("ffmpeg 出流退出异常", { code, stderr: errBuf.slice(0, 800), source: opts.sourceLabel });
    }
    // P0-4 HTTP 落点:自然播完(exit 0 且客户端没断开)上报边播边测。
    // 预取流不是「用户播放」,不进边播边测/播放统计。
    if (code === 0 && !signal.aborted && opts.songId && !opts.prefetch) {
      void (async () => {
        try {
          const { reportPlaybackLoudness } = await import("../../services/audio/analysisStore.js");
          reportPlaybackLoudness(opts.songId as string, errBuf);
        } catch { /* 入库失败不影响已完成的响应 */ }
      })();
    }
  });

  // 用 Readable.toWeb 把 Node 可读流显式转成 Web ReadableStream(规避 undici
  // 重复 close 竞态,见 serveTranscodedSong 处注释)。
  // batch44(僵尸流修复):stdout 先经 PassThrough 中转。stdout「提前 close」
  // (ffmpeg 被看门狗强杀 / 上游断或错导致带错退出)且客户端未断开时,带错 destroy
  // ⇒ toWeb 流 error ⇒ killOnCancel 透传 error ⇒ @hono/node-server 拆掉底层 socket
  // ⇒ 客户端收到**连接错误**,走既有跳歌/重试。旧行为:toWeb 对 stdout close 一律
  // 干净收尾 ⇒ 客户端把「中途夭折」当「整曲播完」;而「上游挂死不 close」则是响应
  // 永不结束 = 僵尸流(进度条照常走,内容已死)。两类形态都在这里收口。
  const { Readable: NodeReadable, PassThrough } = await import("node:stream");
  const sink = new PassThrough();
  // batch44 v2:end:false —— stdout 的 EOF('end' 恒先于 child 'close')不得提前把
  // sink 收成干净 EOF,否则「启动裁决通过后中段死亡」(直通中上游断/错/看门狗强杀)
  // 会被客户端误读为「整曲播完」(C3 契约:未完成缓冲模式下上游死亡 ⇒ 下游显式终止)。
  // 收尾去向统一由下方 child 'close' 按退出码决定。
  child.stdout.pipe(sink, { end: false });
  // 拆下游:中途中断(看门狗强杀/客户端 abort/上游断导致 stdout close 未 end)时
  // 带错 destroy;outgoing.destroy(err) 同步拆 socket(fetch 原生运行时 ⇒ 连接错误)。
  const abortDownstream = (err: Error) => {
    // ⚠️ outgoing.destroy() 无参是优雅 FIN;带 err 才是 RST。
    sink.destroy(err);
    try { (c as any)?.env?.outgoing?.destroy?.(err); } catch { /* 非 node runtime */ }
  };
  // ---- 启动裁决(b44 僵尸流修复):回话前先等「首字节 / 带错退出 / 超时」----
  // node-server 对「首字节前出错的流体」会把错误吞成干净空 200(eager read done ⇒
  // writeHead+end;实测 ffmpeg 零输出带错退出 ⇒ 客户端拿 0 字节 200,destroy(err)
  // 也抢不过 stdout 'end' 竞态)。回话前裁决:首字节 ⇒ 正常出流;启动失败 ⇒ throw
  // ⇒ 调用方回显式 fail;首字节超时(上游挂死)⇒ kill + throw。绝不发不产字节的 200。
  const FIRST_BYTE_TIMEOUT_MS = Number(process.env.FFMPEG_FIRST_BYTE_TIMEOUT_MS) || 15_000;
  const startFail = await new Promise<Error | null>((resolveFail) => {
    let settled = false;
    const done = (e: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout.off("data", onData);
      child.off("exit", onExit);
      resolveFail(e);
    };
    const onData = () => done(null);
    const onExit = (code: number | null) => {
      if (signal.aborted) return;
      // code!=0 ⇒ 启动失败(含零输出);code===0 且零输出 ⇒ 交给正常路径(首个 pull 即
      // done,干净空结束,与旧行为一致 —— 我们的输入不存在这种常态)。
      done(code !== 0 ? new Error(`ffmpeg 启动失败 code=${code} songId=${opts.songId ?? "-"}`) : null);
    };
    const timer = setTimeout(() => done(new Error(`ffmpeg 首字节超时(${FIRST_BYTE_TIMEOUT_MS}ms,上游挂死?) songId=${opts.songId ?? "-"}`)), FIRST_BYTE_TIMEOUT_MS);
    child.stdout.once("data", onData);
    child.once("exit", onExit);
  });
  if (startFail) {
    killChild();
    release();
    // 显式失败:直接回 Subsonic failed envelope(与 404 死链路径同形态)。
    // (实测 `throw` 会被 Hono onError 兜成 500 "Internal Server Error" 空 text,
  //   客户端拿不到结构化失败;直接 return 响应则确定可达。)
    return c.json(fail(0, startFail.message));
  }
  // batch44 v2:收尾决策挂在 child 'close'(带退出码)而非 stdout 'close' ——
  //   code===0            → sink.end() 干净收尾(自然播完,P0-4 语义不变);
  //   客户端 abort        → 静默 destroy;
  //   其余(带错退出/强杀) → abortDownstream:toWeb 流 error + outgoing RST
  //                         ⇒ 客户端一定看到连接错误,走既有跳歌/重试(C3)。
  child.once("close", (code: number | null, sig: string | null) => {
    if (sink.destroyed) return;
    if (signal.aborted) {
      sink.destroy();
      try { (c as any)?.env?.outgoing?.destroy?.(); } catch { /* ignore */ }
      return;
    }
    if (code === 0 && sig === null) {
      if (!sink.writableEnded) sink.end();
      return;
    }
    abortDownstream(new Error(`ffmpeg 异常终止(code=${code} sig=${sig ?? "-"},上游断/错或看门狗强杀) songId=${opts.songId ?? "-"}`));
  });
  let webStream = NodeReadable.toWeb(sink as any) as any;
  const metaint = opts.icyMetaint ?? 0;
  if (metaint > 0) webStream = icyFrameStream(webStream, metaint);
  // ④ 响应流被取消(客户端停止读取)时也 kill —— abort 信号未必覆盖所有停读场景。
  const guardedStream = killOnCancel(webStream, killChild);
  return new Response(guardedStream, {
    status: 200,
    headers: {
      "Content-Type": opts.mime,
      "Cache-Control": "no-cache",
      "X-MusicFlow-Transcoded": "1",
      ...(opts.icyMetaint && opts.icyMetaint > 0 ? { "icy-metaint": String(opts.icyMetaint), "icy-name": "MusicFlow" } : {}),
      ...(opts.extraHeaders || {}),
    },
  });
}

/**
 * ICY 间隔装帧(P2-2):每 metaint 音频字节后插元数据块。
 *
 * `metadataFor` 缺省 = 插 1 字节 0x00(长度 0 = 无更新),逐字节与 P2-2 行为一致;
 * flow 会话(P3-5)传一个"当前曲目"的取值函数 → 每次间隔发出真实
 * `StreamTitle='…';` 块,**连续流里的曲目边界就靠它告诉设备**
 * (否则设备从流里分不出换歌,屏显永远是第一首)。
 * 取值函数每次间隔现读一次,所以曲目边界一到,下一个间隔就切到新标题。
 */
function icyFrameStream(source: any, metaint: number, metadataFor?: () => Buffer | null | undefined): any {
  let pending = 0;
  return source.pipeThrough(new TransformStream({
    transform(chunk: any, controller: any) {
      let buf = Buffer.from(chunk as any);
      while (buf.length > 0) {
        const take = Math.min(buf.length, metaint - pending);
        controller.enqueue(buf.subarray(0, take));
        buf = buf.subarray(take);
        pending += take;
        if (pending >= metaint) {
          controller.enqueue(metadataFor?.() ?? EMPTY_ICY_METADATA);
          pending = 0;
        }
      }
    },
  }));
}

/** 长度 0 的 ICY 元数据块（无更新）—— 单例复用，避免每 16 KB 分配一次。 */
const EMPTY_ICY_METADATA = new Uint8Array([0]);

/**
 * 管道出流(P2-1):解码→af→按源族编码,单 ffmpeg 进程直出 HTTP。
 * 与原样拉流的区别:无 Content-Length/Range(实时流),带 X-MusicFlow-Transcoded 头。
 * Range 请求一律按全流 200 返回(字节 Range 在实时流上无意义,客户端改走 timeOffset,P2-3)。
 * codecOverride(P2-2):DLNA 等通道覆盖输出编码(如 ogg 系回退 mp3),mime 同步取覆盖值。
 */
async function servePipelinedSong(
  c: any,
  song: any,
  input: { source: string; headers?: Record<string, string> },
  opts: { timeOffset?: number; af: string[]; codecOverride?: { codec: "flac" | "mp3" | "aac" | "opus"; bitrateKbps?: number; mime: string }; extraHeaders?: Record<string, string>; icyMetaint?: number; prefetch?: boolean },
) {
  const { resolveChannelCodec, buildPipelineCommand, resolvePipelineInput } =
    await import("../../services/audio/pipeline.js");
  const ch = opts.codecOverride ?? resolveChannelCodec(song?.suffix);
  const compliant = await resolvePipelineInput({ input: input.source, headers: input.headers });
  const args = buildPipelineCommand({
    input: compliant.input,
    headers: compliant.headers,
    timeOffsetSec: opts.timeOffset,
    ...(opts.af.length > 0 ? { af: opts.af } : {}),
    codec: ch.codec,
    bitrateKbps: ch.bitrateKbps,
  });
  return serveFfmpegPipe(c, {
    songId: song?.id,
    mime: ch.mime,
    sourceLabel: compliant.input.slice(0, 120),
    args,
    // P2-5:默认实时管道进「归一化管道」池(与用户显式要的音质档位分开算)。
    slot: "pipeline",
    ...(opts.prefetch ? { prefetch: true } : {}),
    ...(opts.extraHeaders ? { extraHeaders: opts.extraHeaders } : {}),
    ...(opts.icyMetaint ? { icyMetaint: opts.icyMetaint } : {}),
  });
}

/**
 * OpenSubsonic `format=raw` 的原样直出:把源字节**不经 ffmpeg**交给调用方。
 *
 * 为什么要单独一条路:MA 开 `request_raw_file` 后取流必带 `format=raw`,语义就是
 * 「原文件、不转码」。而 `decideTranscode` 把 raw 归为「白名单外 ⇒ 默认管道」,
 * 落进 `servePipelinedSong` 会解码→af→重编码 FLAC:既违背 raw 本义,又每首白占一个
 * 转码槽(曲库规模下等于每次播放都起一个 ffmpeg)。raw 的定义就是不处理,因此这里
 * 不做响度/DSP/重编码,只搬字节。
 *
 * 三种源:
 *   · 本地文件  → fs 直读,支持 Range/206(MA 自己的 ffmpeg seek 靠它,不必整曲回读);
 *   · 回环/在线 → membuf、smbstream、loopback raw 都是 URL,透传 Range 与鉴权头,
 *                 状态码与 Content-Length/Content-Range 按上游回传;
 *   · timeOffset 对 raw 无意义(raw 没有按秒切片的能力),调用方忽略并留 debug 日志。
 *
 * 不注册 ffmpeg 管道 ⇒ 不进转码池、不进看门狗(信任模型与 `/smbstream` 一致)。
 */
async function serveRawSong(
  c: any,
  song: any,
  input: { source: string; headers?: Record<string, string> },
): Promise<Response> {
  const mime = MIME_MAP[String(song?.suffix || "").toLowerCase()] || "application/octet-stream";
  const base: Record<string, string> = {
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-cache",
    "Content-Type": mime,
    "X-MusicFlow-Raw": "1",
  };
  const isHttp = /^https?:\/\//i.test(input.source);

  if (!isHttp) {
    const fs = await import("node:fs");
    const fsp = await import("node:fs/promises");
    let total = 0;
    try {
      total = (await fsp.stat(input.source)).size;
    } catch {
      return c.json(fail(70, "File not found"));
    }
    if (c.req.method === "HEAD") {
      return new Response(null, { status: 200, headers: { ...base, "Content-Length": String(total) } });
    }
    const { parseRangeHeader } = await import("../../services/source/rawStreamCache.js");
    const range = parseRangeHeader(c.req.header("range"));
    let start = 0;
    let end = total - 1;
    let status = 200;
    if (range) {
      // suffix 形态 bytes=-N:取末尾 N 字节(与 /smbstream 同口径)。
      start = range.start < 0 ? Math.max(0, total + range.start) : range.start;
      end = range.end === null || range.end === undefined ? total - 1 : Math.min(range.end, total - 1);
      if (start >= total || start > end) {
        return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${total}` } });
      }
      status = 206;
    }
    const headers: Record<string, string> = { ...base, "Content-Length": String(end - start + 1) };
    if (status === 206) headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
    const stream = fs.createReadStream(input.source, { start, end });
    // 客户端中途断开时 fs 流会 emit error(EPIPE / ERR_STREAM_PREMATURE_CLOSE),
    // 不挂监听会冒成进程级 unhandled error;body 已交给 Web 流,吞掉即可。
    stream.on("error", () => { /* 见上 */ });
    return new Response(Readable.toWeb(stream) as any, { status, headers });
  }

  // 回环(membuf / smbstream / loopback raw)或在线直链。
  //
  // [2026-12-12 根因] 这里原来是**纯 fetch 透传**:上游一抖,MA 的 Queue Flow 立刻
  // 收到 EOF,它把「流结束」当成「本曲播完」,直接重开一条新流 ⇒ 听感
  // 「播了十来秒又从 0 开始」。240 实测 14:54:06 全屋队列《开不了口》起流后 11s
  // 重来,期间 MF 零 cast、MA 零 `requested playback`,断点只可能在字节层。
  //
  // 改成与下方 `/dlna/stream` 的 raw 分支**同一套**:
  //   ① 预取内存命中 ⇒ 整曲字节已在内存,零上游直出(Range 也在内存里切);
  //   ② 否则走 `proxyRawRange`:响应头仍在上游响应头到达时**立刻**发出(TTFB 不退化,
  //      见 rawStreamCache.ts 顶部「首响应不允许等数据」红线),但后续喂字节带
  //      stall guard / 块镜像 —— 上游中途断,不会把半截 body 当 EOF 交给下游;
  //      MA 重开时的 `Range: bytes=0-` 还能直接命中已缓存的前缀块。
  // 两条分支都不改 `X-MusicFlow-Raw` 语义(下面统一补头)。
  const rawSid = song?.id ? String(song.id) : "";
  if (rawSid) {
    try {
      const { prefetchToken } = await import("../../services/source/prefetchCache.js");
      const { resolveMemStream } = await import("../../services/source/bufferedFetch.js");
      const mbToken = prefetchToken(rawSid);
      const memEntry = mbToken ? resolveMemStream(mbToken) : null;
      if (memEntry && "buf" in memEntry && (memEntry as any).buf?.length) {
        log.debug(`[raw] 预取命中 song=${rawSid} bytes=${(memEntry as any).buf.length} → 内存直出`);
        return withRawHeaders(await serveMemStreamResponse(c, memEntry as any));
      }
    } catch {
      /* 命中查询失败不致命:落回有界回源代理 */
    }
  }
  const { proxyRawRange } = await import("../../services/source/rawStreamCache.js");
  return withRawHeaders(await proxyRawRange({
    url: input.source,
    headers: input.headers || {},
    rangeHeader: c.req.header("range"),
    signal: c.req.raw.signal,
  }));
}

/** 给 raw 直出的响应补统一的头。
 *
 *  `proxyRawRange` / `serveMemStreamResponse` 各自只设自己关心的头,`X-MusicFlow-Raw`
 *  与 `Cache-Control` 是 raw 语义的一部分(客户端与排查都靠它区分「直出」和「转码」),
 *  所以在出口统一补,而不是散落在两个分支里。
 *  Headers 在不可变响应(如 304/重定向构造)上会抛,此时重建一个。
 */
function withRawHeaders(res: Response): Response {
  const extra: Record<string, string> = {
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-cache",
    "X-MusicFlow-Raw": "1",
  };
  try {
    for (const [k, v] of Object.entries(extra)) res.headers.set(k, v);
    return res;
  } catch {
    const merged: Record<string, string> = { ...extra };
    res.headers.forEach((v, k) => { merged[k] = v; });
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: merged });
  }
}

/**
 * flow 会话里**每曲**的 -af 链：与 `resolveRequestAf` 同源，但**不含量限器**。
 * 原因：两路信号在混合后才可能超 0 dBFS，限幅必须落在混合之后（⑤ 在 ④ 之后，plan §3.1）；
 * 每曲各加一次等于对同一信号限幅两次（白烧 CPU，第二次还是空转）。
 * 通道开关（`pipeline.http`）关闭 → 空链，与逐首路径语义一致（D9：只是链为空，不绕管道）。
 *
 * per-player DSP（P4-2）走 `{ flow: true }`：flow 解码段已 `-ar 48000 -ac 2`（见
 * `playerDspFilters`），不再补 resample/aformat —— 补了就是白过一遍滤镜。
 *
 * `channel` 语义与 `resolveRequestAf` 一致（P5-1/P5-2）；flow 的通道开关判定还与
 * `resolveFlowSettings({ effectsOn })` 呼应 —— 关掉时连流都不拼。
 */
async function resolveFlowAf(
  song: { id?: string } | null,
  peerId?: string,
  channel: PipelineChannel | null = "http",
): Promise<string[]> {
  if (channel === null) return [];
  const { isChannelEnabled } = await import("../../services/audio/pipelineSwitches.js");
  if (!isChannelEnabled(channel)) return [];
  const { resolveLoudnessAf } = await import("../../services/audio/pipeline.js");
  const { playerDspFilters } = await import("../../services/playerDsp.js");
  const extraFilters = playerDspFilters(peerId, { flow: true });
  return resolveLoudnessAf({
    ...(song?.id ? { rowId: song.id } : {}),
    includeLimiter: false,
    ...(extraFilters.length > 0 ? { extraFilters } : {}),
  });
}

/**
 * flow 出流（P3-1 · D7 的 L0 落地）：把队列从 `songId` 起**连续拼成一条不间断流**，
 * 会话内部两路解码并存、按片加权混合（④），限制器落在混合之后（⑤）。
 * 与 `servePipelinedSong` 的区别：那是**一首歌一条流**，这里是一**条流多首歌**。
 *
 * 返回 `null` = 本次不适合走 flow（没有队列 / 队列里找不到这首歌 / playMode 不是顺序播放 /
 * 只有一首 / 首曲解析不出输入），调用方**必须**回退 `servePipelinedSong`。
 * 回退不是"绕过管道"：逐首仍是完整六段（D9），只是没有重叠窗口。
 */
/** 每台设备只保留一个 flow 会话:新会话(设备重新拉流)到达时先中止旧的。
 *
 *  与 killOnCancel 是两道保险:后者依赖 HTTP 层真的发出 cancel;部分固件切换
 *  SetAVTransportURI 后旧连接迟迟不关闭(或半开),只靠 cancel 会让旧会话一直占着
 *  flow 槽 —— 设备同一时刻只能播一条流,所以「新替旧」在语义上永远成立。
 *  2026-10-21 240 现场:快速切歌后 20+ 个旧会话留在转码队列,flow 池 8 槽被占满,
 *  后续出流首字节 200s+,DLNA 设备等不到数据 → 反复 TRANSITIONING/卡死切歌。 */
const activeFlowAborts = new Map<string, () => void>();

async function serveFlowQueue(
  c: any,
  opts: {
    deviceId: string;
    songId: string;
    codec: ChannelCodec;
    fade: FadeConfig;
    icyMetaint?: number;
    extraHeaders?: Record<string, string>;
    maxItems?: number;
    /** per-player DSP 的查键（P4-2）。DLNA 传 `dlna:<deviceId>`，HTTP 直接传 peerId。 */
    dspPeerId?: string;
    /** 本会话的管道通道（P5-1/P5-2）：每曲 af 链的开关判定用它，`null` = 不带滤镜链。 */
    flowChannel?: PipelineChannel | null;
    /** 倍速（2026-11-14）：逐曲 af 追加 atempo，并把节流口径按倍速换算（见 flow.ts）。 */
    speed?: number;
  },
): Promise<Response | null> {
  const { getQueueManager } = await import("../../services/queueCompat.js");
  const { selectFlowCandidates, icyMetadataBlock } = await import("../../services/audio/flowSource.js");
  const qm = getQueueManager();
  const speed = opts.speed && opts.speed > 0 ? opts.speed : 1;
  const snapshot = qm.snapshot(opts.deviceId);
  const candidates = selectFlowCandidates(snapshot, opts.songId, opts.maxItems);
  if (candidates.length < 2) return null; // 只此一首 → 会话无意义，交回单曲管道

  // 逐首解析输入 + af。af **一次算定**（P3-4 的 pin）：会话内部只读不重算，
  // 过渡途中不会因重解析（loudnorm 容量重选 / 换源行）而改增益 —— 那正是
  // "过渡瞬间音量跳变"的来源，且只在换歌时出现、极难复现。
  // ⚠️ 不能写 `opts.flowChannel ?? "http"`：`null` 是有意义的值（=不带滤镜链），
  // 只有「没传」(undefined) 才回落到缺省的 http 通道。
  const flowChannel: PipelineChannel | null = opts.flowChannel === undefined ? "http" : opts.flowChannel;
  // ★ 2026-10-21：**只同步解析第一首**，其余曲目交给 flow.ts 在上一首播放期间懒解析。
  //   此前在这里 for 循环解析全部候选（默认上限 200 首），每首都要
  //   resolvePreferredSong（WebDAV HEAD 探测 / 组内换源）+ resolveTranscodeInput
  //   （插件换链），240 实测把 /rest/dlna/stream 的首字节推迟 12~400s：
  //   设备 25s 等不到 PLAYING 就重投 → 新会话又从第一首解析 → 越堆越慢、事件循环被拖垮。
  //   懒解析后起播只等第一首，队列推进时逐首后台解析。
  const resolveFlowItem = (cand: { songId: string }) => async (): Promise<FlowItemResolved | null> => {
    const row = db.select().from(songs).where(eq(songs.id, cand.songId)).get();
    if (!row) return null;
    const resolved = await resolvePreferredSong(row);
    const input = await resolveTranscodeInput(c, resolved, { buffering: false });
    if (!input) return null;
    return {
      input: input.source,
      ...(input.headers ? { headers: input.headers } : {}),
      af: withAtempo(await resolveFlowAf(resolved, opts.dspPeerId, flowChannel), speed),
      key: resolved.id,
    };
  };
  const items: FlowItem[] = candidates.map((cand) => ({
    key: cand.songId,
    input: "",
    ...(cand.title ? { title: cand.title } : {}),
    ...(cand.artist ? { artist: cand.artist } : {}),
    ...(typeof cand.duration === "number" && cand.duration > 0 ? { durationSec: cand.duration } : {}),
    resolve: resolveFlowItem(cand),
  }));
  // 首曲必须**现在就**解析成功（否则整条会话无意义，交回单曲管道走它既有的 404/换源）。
  const first = items[0] ? await items[0].resolve!() : null;
  if (!first || first.key !== opts.songId) return null;
  items[0] = {
    ...items[0],
    input: first.input,
    ...(first.headers ? { headers: first.headers } : {}),
    af: first.af ?? [],
    key: first.key,
  };
  log.info(`[flow] ${opts.songId} 首曲解析完成 → 起流（队列候选 ${items.length} 首，其余懒解析）`);

  const startIndex = snapshot.items.findIndex((it) => it.songId === opts.songId);
  // ICY 当前标题：由 onItemStart 改写，装帧器每个间隔现读一次（见 icyFrameStream）。
  let metadata: Buffer | null = null;
  // batch48：会话采样率 = 该播放器的目标采样率（成组取成员最低，见 services/playerRate.ts）。
  // flow 是**连续流**：一个会话内绝不允许变速（设备端时钟按流内真实率锁定，中途改率
  // = 爆音/失步），所以解码段 `-ar`（这里的 sampleRate）与每曲 af 链的 DSP 锚定率
  // （`resolveFlowAf` → `playerDspFilters(..., {flow:true})` → `resolveTargetSampleRate`）
  // 必须取**同一个键**算出的同一个值。
  const { resolveTargetSampleRate, resolveTargetBits } = await import("../../services/playerRate.js");
  const flowRateKey = opts.dspPeerId || (opts.deviceId ? `dlna:${opts.deviceId}` : "");
  const flowSampleRate = resolveTargetSampleRate(flowRateKey);
  // batch49 位深:flow 是**多曲混合**的连续流,没有单一「源」可跟随 ⇒ 自动档
  // 落 16bit(与 batch49 之前的 flow 行为一致,`flowEncodeArgs` 原先就写死 16);
  // 只有显式设了 24 才升到 24。
  const flowTargetBits = resolveTargetBits(flowRateKey) === 24 ? 24 : 16;
  const { startFlowSession, pickItemIndexAtSec, createAudibleClock } = await import("../../services/audio/flow.js");
  const session = await startFlowSession(items, {
    codec: opts.codec,
    sampleRate: flowSampleRate,
    targetBits: flowTargetBits,
    crossfade: true,
    fade: opts.fade,
    speed,
    onItemStart: (_i, item) => {
      // ICY 传输流里的曲目边界必须与**音频写入**同步（流内消费者会自动准时），
      // 所以元数据仍留在这里；队列/UI 的 currentIndex 不能跟它 —— 见下面的可听时钟。
      metadata = icyMetadataBlock(item.title, item.artist);
    },
    onItemEnd: (_i, item, stderr, ok) => {
      // P0-4 在 flow 模式下的唯一落点：每首歌有自己的解码 stderr，可逐首上报边播边测。
      if (!ok) return;
      void (async () => {
        try {
          const { reportPlaybackLoudness } = await import("../../services/audio/analysisStore.js");
          reportPlaybackLoudness(item.key, stderr);
        } catch { /* 入库失败不影响已发出的流 */ }
      })();
    },
  });

  const signal = c.req.raw.signal;
  qm.setFlowOwned(opts.deviceId, true);
  const onAbort = () => session.abort();
  if (signal.aborted) {
    session.abort();
    qm.setFlowOwned(opts.deviceId, false);
    return new Response(null, { status: 499 });
  }
  // ---------- 可听时钟推进队列（替换原先 onItemStart 里的 flowAdvance）----------
  // 病根：onItemStart 在「下一首开始编码」时就触发，而此刻它的音频还没写进流
  // （交叉淡入窗口 = 上一首尾巴，默认 8s），再叠加播放端解码/输出延迟 1~2.5s，
  // Web/HA/客户端看到的就是提前 5~10s 的"正在播放下一首"。
  // 现在 flow 在**上一首最后一个样本播出**时记录 itemStartSec；这里的定时器按播放端
  // 真实进度选 index（DLNA RelTime = 连续流已播出的内容秒数），跨过边界才推进。
  // 没有播放端进度（设备不报 RelTime / HTTP 直连）时退回「编码器已出流位置」，
  // 与旧行为一致（不回归）。
  const flowStartedAt = Date.now();
  const audibleClock = createAudibleClock(flowStartedAt, () => session.streamSec());
  let flowDbgTick = 0;
  const advanceByAudibleClock = () => {
    try {
      // [A3] 设备侧报位（getLastReportedPlaybackSec）随 native 轮询删除：MA-Only 下
      // 没有本进程的设备轮询写入者 ⇒ 恒空。可听时钟只用编码器已出流位置与 flow 起点。
      // 设备不报进度/尚未采到 ⇒ 回退「编码器已出流位置」（与旧行为一致）。
      const sec = audibleClock.sec() ?? session.streamSec();
      const starts = session.itemStartSec();
      const idx = pickItemIndexAtSec(starts, sec);
      // 对外登记可听边界(2026-11-14):DLNA pollState 用它把连续流的累计位置
      // 换算成「相对当前曲」的内容秒;倍速下必须带上 speed 才能换回内容轴。
      setFlowProgress(opts.deviceId, { starts: starts.slice(), startIndex, speed });
      qm.flowAdvance(opts.deviceId, startIndex + Math.min(idx, items.length - 1));
      if (flowDbgTick++ % 25 === 0) {
        // 1s 一条:实测时可直接看到「设备流秒 / 各曲边界 / 队列下标」三者关系。
        log.debug(`[flow][advance] dev=${opts.deviceId} sec=${sec.toFixed(2)} starts=${JSON.stringify(starts.map((v) => (typeof v === "number" ? +v.toFixed(2) : v)))} -> idx=${idx} reported=none`);
      }
    } catch { /* 队列已被改 / 会话已收敛，忽略 */ }
  };
  const audibleClockTimer = setInterval(advanceByAudibleClock, 200);
  audibleClockTimer.unref();
  signal.addEventListener("abort", onAbort, { once: true });
  // 同一台设备的新会话接管:旧会话先中止(释放它占的 flow 槽),再挂新钩子。
  const prevAbort = activeFlowAborts.get(opts.deviceId);
  if (prevAbort && prevAbort !== onAbort) {
    try { prevAbort(); } catch { /* 旧会话已收敛 */ }
  }
  activeFlowAborts.set(opts.deviceId, onAbort);
  // 会话结束（自然放完 / 中止）→ 摘掉 flow 所有权，否则该设备的切歌决策被永久吞掉。
  void session.done.then(() => {
    clearInterval(audibleClockTimer);
    signal.removeEventListener("abort", onAbort);
    qm.setFlowOwned(opts.deviceId, false);
    clearFlowProgress(opts.deviceId);
    if (activeFlowAborts.get(opts.deviceId) === onAbort) activeFlowAborts.delete(opts.deviceId);
  });

  const { Readable: NodeReadable } = await import("node:stream");
  // ★ 客户端断开(设备切 URI / 停读)必须传导成 abort:
  //   toWeb 的 cancel 只会 destroy(enc.stdout),而 flow 槽位挂在**解码器**上,
  //   encoder 退出不会释放它们;只依赖 c.req.raw.signal 时,Node 侧连接关闭并不
  //   总会置 aborted(240 实测:一次快速切歌后 20+ 个会话留在转码队列,首字节 200s+)。
  //   与单曲管道同款:killOnCancel 把「下游取消」直接接到 session.abort()。
  let webStream: any = killOnCancel(NodeReadable.toWeb(session.stream as any), () => session.abort());
  const metaint = opts.icyMetaint ?? 0;
  if (metaint > 0) webStream = icyFrameStream(webStream, metaint, () => metadata);

  return new Response(webStream, {
    status: 200,
    headers: {
      "Content-Type": opts.codec.mime,
      "Cache-Control": "no-cache",
      "X-MusicFlow-Transcoded": "1",
      "X-MusicFlow-Flow": "1",
      ...(metaint > 0 ? { "icy-metaint": String(metaint), "icy-name": "MusicFlow" } : {}),
      ...(opts.extraHeaders || {}),
    },
  });
}

// 解析转码输入：本地文件路径 / 内存缓冲回环 URL / WebDAV URL(+Basic) / 在线 URL(+headers，优先本地缓存)。
// batch44(整曲内存缓冲):网络源(web 插件行 / WebDAV 行)默认先**整曲取进内存**
// (fetchWholeSongBuffered:瞬时错误有限重试 + 停摆/总时长硬顶 + 大小/并发预算保护),
// 成功经 /rest/membuf/:token 回环喂 ffmpeg —— 起播后上游再断网也不影响本首
// (240 僵尸流的根治层;插件临时外链整曲一次取完也最稳)。失败分两类:
//   - too-big / budget / timeout ⇒ 回退 loopbackRawStreamUrl 直通(旧行为,rawStreamCache 照常);
//   - dead / stalled / error ⇒ 返回 null ⇒ 调用方显式失败(客户端走既有跳歌/重试,不发僵尸 200)。
// opts.buffering === false 跳过缓冲:seek 重拉(timeOffset>0)走 rawStreamCache 缓存路径更省;
// flow 连续流逐曲解析,串行整曲下载会拖垮过渡延迟 —— 均由调用方显式传入。
// 2026-12-23 用户拍板:删除 DLNA「大文件直通」例外,所有链路(含 DLNA 投屏)
// 网络源统一走内存先缓存路径,不再按大小跳过整曲缓冲/完整性判官。
export async function resolveTranscodeInput(
  c: any,
  song: any,
  opts?: { buffering?: boolean; prefetch?: boolean },
): Promise<{ source: string; headers?: Record<string, string> } | null> {
  // ① 后台预取命中 ⇒ 直接内存回环供流(零上游)。
  //    放在**最前面**:命中时连源解析(DB 读 media_sources / 空直链的兜底解析,后者可能带
  //    插件网络调用)都不必做 —— 命中路径比旧行为更短。
  //    这是本次预缓冲改造在**正在播放路径上唯一的改动**:一次同步 Map 查找 + 早返回。
  //    未命中只多一次 Map miss(纳秒级),不可能拖慢现有流。
  const hit = prefetchHit(song?.id);
  if (hit) {
    log.info(`[membuf] ${song?.id} 预取命中 → 内存回环供流`);
    return { source: hit };
  }
  // ② 本地直读(本地磁盘行 / web 行已缓存到本地的文件)—— 不经内存缓冲层。
  const localPath = await resolveLocalFilePath(song);
  if (localPath) {
    // 本地文件确实存在 = 可播的硬证据:失效预取/探针留下的负缓存,避免队列误判跳歌。
    void import("../../services/source/online/streamFallback.js")
      .then((m) => m.evictStreamFallbackCache(song.id))
      .catch(() => { /* 缓存失效失败不影响出流 */ });
    return { source: localPath };
  }
  // ③ 网络源(web 插件直链 / WebDAV)—— 与后台预取共用同一份推导(networkInput.ts)。
  // 同步首字节链路与后台共用 15s 换源预算（8s 会截断 lx-source 8~9s 全链）；
  // 跨端看门狗已按 15s+8s 缓冲+15s ffmpeg = 38s 最坏链对齐（Web 45s / 客户端 25s/45s）。
  const net = await resolveNetworkInput(song);
  if (!net) return null; // 无可用源 ⇒ 调用方显式失败
  // D(一次下载+字节复用)：空直链/换源在本步解析出 URL 时，换源闸门已验证并登记了内存 buffer
  //（registerVerifiedMemBuffer 按 song.id 建索引）。此处再查一次命中即直接内存回环供流，
  // 不再用 net.url 二次整曲下载。
  const hitAfterNet = prefetchHit(song?.id);
  if (hitAfterNet) {
    log.info(`[membuf] ${song?.id} 换源闸门已验证登记字节 → 内存回环供流(网络源不复二次下载)`);
    return { source: hitAfterNet };
  }
  if (opts?.buffering !== false) {
    const buffered = await bufferNetworkSource(
      song.id,
      net.url,
      net.headers,
      c,
      song.duration,
      { title: song.title, artist: song.artist, album: song.album },
      isWebDAVSourceSong(song),
      opts?.prefetch === true,
      isOnlineJudgeSong(song),
    );
    if (buffered === null) return null; // 显式失败 ⇒ 调用方 fail,客户端走既有跳歌/重试
    if (buffered) return buffered;      // membuf 回环 URL(整曲或渐进填充)
    // 仅 buffering===false(seek/flow 主动跳过)才会落到下面的 raw 直通。
  } else if (isOnlineJudgeSong(song) && !isPlayContentVerified(song?.id, net.url)) {
    // seek(timeOffset>0)/flow 主动跳过整曲缓冲时，未通过判官的在线 web 网络源不得 raw 直通：
    // 先走一次整曲缓冲 + judgeBuffer(play)（prefetch=true 等整曲判完才返回），
    // 通过后由缓存标记放行后续 seek/flow；本地/SMB/WebDAV 不判官，直接走下面的 raw 直通。
    log.info(`[membuf] ${song?.id} seek/flow 未验证网络源 ⇒ 先过内容判官`);
    const buffered = await bufferNetworkSource(
      song.id,
      net.url,
      net.headers,
      c,
      song.duration,
      { title: song.title, artist: song.artist, album: song.album },
      isWebDAVSourceSong(song),
      true,
      true,
    );
    if (buffered === null) return null;
    if (buffered) return buffered;
  }
  return { source: loopbackRawStreamUrl(net.url, net.headers) };
}

/**
 * batch44-R(首字节优先):整曲缓冲的**有界等待**上限(ms),2026-10-13 起分两档:
 *   - 总大小已知(上游 Content-Length 有值)⇒ **8000**:慢源(在线源实测
 *     0.85~2.3MB/s)也能多攒 2s 冗余再直通,起播缓冲更厚(用户拍板「要有足够的
 *     冗余,不是所有网盘都这么快」);
 *   - 总大小未知(chunked,拿不到 Content-Length)⇒ **6000**:没有投影依据,
 *     不随已知档一起放大(维持 batch44-R 原值)。
 * 等待过程中进度上报一拿到 Content-Length,上界即从「未知档」单调放宽到「已知档」
 * (见 boundedBufferWait)。env `STREAM_BUFFER_HEAD_WAIT_MS` 可覆盖,钳 ≤ 8000
 * —— 无论怎么配都不得逼近反向代理首字节超时(~10s,见上文 batch44-R 502 事故);
 * 非法/非正值回退对应档位默认。
 *
 * 跨仓契约(与客户端看门狗对齐,ADR-4 相邻项):两档都必须**严格小于**客户端
 * 「平台未接管音源(idle)」一档的判死上界(客户端默认 10s,权威定义见
 * MusicFlow-client/lib/providers/player/player_watchdog_policy.dart 的
 * kStreamLoadIdleCeilingMs),并留 >=1.5s 余量(kStreamLoadHeadWaitAlignmentMarginMs);
 * 否则服务端仍在合法缓冲窗口内、客户端已抢先判死 -> 无谓 reload/跳歌
 * (还会拆掉在途请求、让服务端重开重试窗口)。同时两档须低于反向代理首字节
 * 超时(10s),避免 502(见上文 batch44-R)。两侧各有一处守卫用例。
 */
export const STREAM_BUFFER_HEAD_WAIT_MS = 8000;
/** 总大小未知(chunked)时的有界等待上限(ms)。无投影依据,不随已知档放大。 */
export const STREAM_BUFFER_HEAD_WAIT_UNKNOWN_MS = 6000;
/** env 覆写硬钳(ms):超过即按本值 —— 反代 ~10s 超时线前的服务端安全余量。 */
const STREAM_BUFFER_HEAD_WAIT_ENV_MAX_MS = 8000;

/**
 * 本次等待的生效上界(ms)。`sizeKnown` = 是否已从上游拿到 Content-Length
 * (进度上报里带)。env 设置时两档统一按 env(钳 ≤ 8000);未设置时按档位取默认。
 * 导出供契约守卫测试断言两档与钳位。
 */
export function headWaitCeilingMs(sizeKnown: boolean): number {
  const n = parseInt(process.env.STREAM_BUFFER_HEAD_WAIT_MS || "", 10);
  if (Number.isFinite(n) && n > 0) return Math.min(n, STREAM_BUFFER_HEAD_WAIT_ENV_MAX_MS);
  return sizeKnown ? STREAM_BUFFER_HEAD_WAIT_MS : STREAM_BUFFER_HEAD_WAIT_UNKNOWN_MS;
}

const MB_BYTES = 1024 * 1024;

/**
 * 整曲内存缓冲(网络源共用入口,WEBDAV / SMB 与插件在线源同享;所有链路统一先缓存)。
 * batch44(D):取流失败不走「快速失败」,而是**挂起本请求**进入长窗口自动重试
 * (前 1 分钟每 10s → 之后每 60s → 总窗口 30min,常量化可配;同曲并发请求
 * single-flight 共享同一循环;窗口内恢复 ⇒ 立即整曲缓冲正常供流,耗尽 ⇒ 显式失败)。
 * batch44(R · 首字节优先):本请求对上述循环只做**有界等待**(head-wait,分档见
 * `STREAM_BUFFER_HEAD_WAIT_MS` 注释):超时回退 undefined 直通(既有通道,不新造
 * 回退),循环继续后台跑,缓冲落地后下一个请求 join 在途循环即可命中。
 * 2026-10-13(投影早退 + 冷播放搭车)两条增强都在「有界等待」内部,对外语义不变:
 *   a. **投影早退**:等待期间读 single-flight 循环的取流进度(bufferedFetch 的
 *      progress sink),按 100ms tick 推算「照此速率整曲还要多久」—— 超上界立即
 *      回退直通,慢源(在线源 0.85~2.3MB/s)不必傻等到上界(白等 + 逼近反代 10s);
 *   b. **冷播放搭车**:同一首(解析后 id)有预取正在飞时,不起第二份下载,等这一份
 *      落地(有界)—— 带宽是共享资源,双跑只会两边都变慢,还双倍占 membuf。
 *   - 成功  → { source: membuf 回环 URL };
 *   - 明确失败(dead/stalled/error/判官判死)→ null ⇒ 调用方显式失败;
 *   - 普通播放:8s/6s 有界等待到期/投影早退 ⇒ 返回同一份填充的渐进地址(不直通);
 *   - 预取链路(`prefetch=1`):宽限等待整曲+判官通过才返回内存地址,不切渐进,到期/失败显式失败。
 */
async function bufferNetworkSource(
  songId: string,
  url: string,
  headers: Record<string, string>,
  c: any,
  expectedSec?: number,
  want?: { title?: string | null; artist?: string | null; album?: string | null },
  webdav: boolean = false,
  prefetch: boolean = false,
  online: boolean = false,
): Promise<{ source: string } | null | undefined> {
  // D：换源闸门验证通过时已登记内存 buffer（含按 song.id 索引）⇒ 直接复用，不再二次下载。
  const preHit = prefetchHit(songId);
  if (preHit) {
    log.info(`[membuf] ${songId} 换源闸门已验证登记字节 → 复用内存回环(未起第二份下载)`);
    return { source: preHit };
  }

  // ---- 冷路径(2026-12-23 P2):单曲单次上游读取 + 渐进内存流,永不直通 ----
  // 统一到 MemFill 填充表:
  //   · 同一首歌(解析后 songId)在填充表里只有一条,预取 / 冷路径 / `/rest/membuf`
  //     稳定地址填充共享这一份上游读取(不再出现「直通拉一份 + 后台再拉一份」);
  //   · 等待上界(已知 8s / 未知 6s)只决定「优先拿整曲」还是「立即切渐进」:
  //     上界内整曲落地且判官通过 ⇒ 返回完整内存条目;投影早退 / 上界到期 ⇒ 立即返回
  //     该填充条目的 `/rest/membuf/<fillToken>`,由同一份在填字节边到边出首字节;
  //   · 预算满 / 并发满 ⇒ **拒绝新填充**(显式失败),绝不驱逐在用条目、也不回退直通;
  //   · 填充驱动器与请求生命周期解耦(不传客户端 abort signal):客户端断开后继续填。
  let fill: MemFill | null | undefined = getMemFill(songId);
  if (!fill) {
    const budget = streamBufferBudgetBytes();
    if (bufferedInFlightBytes() >= budget) {
      log.warn(
        `[membuf] ${songId} 全局缓冲预算已满(inFlight=${Math.round(bufferedInFlightBytes() / MB_BYTES)}MB` +
          `/budget=${Math.round(budget / MB_BYTES)}MB) ⇒ 拒绝新填充(显式失败,不驱逐在用条目)`,
      );
      return null;
    }
    fill = startMemFill(songId);
    if (!fill) {
      log.warn(`[membuf] ${songId} 并发填充已满 ⇒ 拒绝新填充(显式失败)`);
      return null;
    }
    if (prefetch) fill.prefetched = true;
    driveFillOnce(fill, { url, headers, webdav, expectedSec, want, prefetch, online });
  } else if (claimFillDriver(fill)) {
    // 已有条目但没有驱动器(极端兜底):补一个驱动器,仍复用同一份填充。
    void driveSongMemFill(fill, { url, headers, webdav, expectedSec, want, prefetch, online }).catch(() => {});
  }

  if (fill.error) {
    log.warn(`[membuf] ${songId} 填充已失败 reason=${fill.error} ⇒ 显式失败(不回退直通)`);
    return null;
  }
  if (fill.ended) {
    const tok = fill.readyToken || fill.token;
    log.info(`[membuf] ${songId} 整曲已在内存(${fill.received}B) → 内存回环供流`);
    return { source: `${loopbackBase()}/rest/membuf/${tok}` };
  }

  // 预取链路(`prefetch=1`):宽限等待整曲+判官通过,不切渐进;到期/失败显式失败。
  if (prefetch) {
    const pOutcome = await waitFillForPrefetch(fill);
    if (pOutcome === "error" || fill.error) {
      log.warn(`[membuf] ${songId} 预取填充失败 reason=${fill.error} ⇒ 显式失败(不切渐进/不回退直通)`);
      return null;
    }
    if (pOutcome === "ended" || fill.ended) {
      const tok = fill.readyToken || fill.token;
      log.info(`[membuf] ${songId} 预取整曲完成 ${fill.received}B → 内存回环供流(${online ? "判官已通过" : "自有音源免判官"})`);
      return { source: `${loopbackBase()}/rest/membuf/${tok}` };
    }
    log.info(
      `[membuf] ${songId} 预取宽限等待到期(已收 ${fill.received}B${fill.total ? `/${fill.total}` : ""})` +
        ` ⇒ 显式失败(不切渐进/不回退直通)`,
    );
    return null;
  }

  // 有界等待:优先整曲(已知 8s / 未知 6s),投影早退立即切渐进。
  const outcome = await waitFillBounded(fill, Date.now());
  if (outcome === "error") {
    log.warn(`[membuf] ${songId} 填充失败 reason=${fill.error} ⇒ 显式失败(不回退直通)`);
    return null;
  }
  if (fill.error) {
    log.warn(`[membuf] ${songId} 填充失败 reason=${fill.error} ⇒ 显式失败(不回退直通)`);
    return null;
  }
  if (fill.ended) {
    const tok = fill.readyToken || fill.token;
    log.info(`[membuf] ${songId} 整曲缓冲 ${fill.received}B → 内存回环供流(${online ? "判官已通过" : "自有音源免判官"})`);
    return { source: `${loopbackBase()}/rest/membuf/${tok}` };
  }
  // 投影早退 / 有界等待到期:立即切渐进内存流(同一份填充,不再起第二份上游)。
  log.info(
    `[membuf] ${songId} ${outcome === "projection" ? "投影早退" : "有界等待到期"}` +
      `(已收 ${fill.received}B${fill.total ? `/${fill.total}` : ""}) ⇒ 立即切渐进内存流(不直通/不二次下载)`,
  );
  return { source: `${loopbackBase()}/rest/membuf/${fill.token}` };
}

/**
 * 预取链路的宽限等待:等同一份 MemFill 整曲完成并过判官(fill.ended)或失败(fill.error)。
 * 不使用 8s/6s 有界等待、不做投影早退、不返回渐进地址;宽限从 fill.startedAt 起算,
 * 到期返回 timeout(调用方显式失败,不切渐进)。不取消共享填充(其他请求可能仍在用)。
 */
async function waitFillForPrefetch(fill: MemFill): Promise<"ended" | "error" | "timeout"> {
  const graceMs = getPrefetchGraceMs();
  const deadline = fill.startedAt + graceMs;
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: "ended" | "error" | "timeout") => {
      if (done) return;
      done = true;
      clearInterval(tick);
      resolve(v);
    };
    const check = () => {
      if (fill.error) return finish("error");
      if (fill.ended) return finish("ended");
      if (Date.now() >= deadline) return finish("timeout");
    };
    const tick = setInterval(check, 100);
    (tick as any).unref?.();
    check();
  });
}

/**
 * 冷路径的**填充感知有界等待**(2026-12-23 P2):
 *   - ended   : 整曲已在内存(判官通过并登记)⇒ 调用方返回完整内存条目;
 *   - error   : 填充失败(取流/判官/清扫标死)⇒ 显式失败,不回退直通;
 *   - projection : 投影早退(观测 ≥1.2s 且 ≥256KB,推算整曲超上界)⇒ 立即切渐进;
 *   - timeout : 固定上界到期(已知 8s / 未知 6s,env 可钳 ≤8000)⇒ 切渐进。
 * 等待期间只观察同一份 MemFill 的进度(收到的字节/总大小),不取消、不重启填充:
 * 即使本请求切渐进或客户端断开,填充仍在后台继续(驱动器未绑定请求 signal)。
 */
async function waitFillBounded(
  fill: MemFill,
  startedAt: number,
): Promise<"ended" | "error" | "projection" | "timeout"> {
  const { shouldBailEarly, PROJECTION_TICK_MS } = await import("../../services/source/bufferedFetch.js");
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: "ended" | "error" | "projection" | "timeout") => {
      if (done) return;
      done = true;
      clearInterval(tick);
      resolve(v);
    };
    const check = () => {
      if (fill.error) return finish("error");
      if (fill.ended) return finish("ended");
      const size = fill.total ?? null;
      const ceiling = headWaitCeilingMs(!!size);
      if (Date.now() - startedAt >= ceiling) return finish("timeout");
      const elapsedMs = Math.max(1, Date.now() - fill.startedAt);
      if (shouldBailEarly({ downloaded: fill.received, elapsedMs, sizeBytes: size }, ceiling)) {
        log.info(
          `[membuf] ${fill.songId} 投影早退:已下 ${fill.received}B/${elapsedMs}ms(size=${size})` +
            ` 推算整曲超 ${ceiling}ms ⇒ 立即切渐进内存流`,
        );
        return finish("projection");
      }
    };
    const tick = setInterval(check, PROJECTION_TICK_MS);
    (tick as any).unref?.();
    check(); // 立即检查一次(已结束/已失败不等 100ms)
  });
}

// 播放优选 + 回退(web 行切组内 local/webdav;local/webdav 不可用回 web)已抽到
// services/source/preferredSource.ts,供出流端点与流可播性探测共用,保证探测
// 结论与实际出流一致(否则可播的歌会被判死、客户端白跳)。受「播放优选」插件
// 开关控制:插件总开关关闭 = 完全恢复插件化前行为(按原源播放)。
type SongRow = typeof songs.$inferSelect;

// P2-2 / D1 备注:旧「DLNA web 源格式兜底」(上游嗅探 + ogg→192k mp3)已删除 ——
// DLNA 全通道走管道后输出格式只由 resolveDlnaOutput 定(2026-10-20 D1 起与
// resolveChannelCodec 完全一致,默认一律 FLAC),
// 不再依赖上游实际格式探测;上游错标(suffix 与实际不符)由 ffmpeg 解码器自适应。

restRoutes.get("/stream", permMiddleware(PERM.LIBRARY_STREAM), async (c) => {
  const id = getParam(c, "id") || "";
  let song = db.select().from(songs).where(eq(songs.id, id)).get();
  if (!song) return streamFail(c, 70, "Song not found");
  song = await resolvePreferredSong(song);

  // P2-1:Range 在实时管道流上无意义(无字节总量可供续传),一律忽略走全流 200;
  // 客户端改走 timeOffset 重拉(P2-3),Web 端见 P2-4。
  const timeOffset = parseTimeOffset(c);
  const requestedFormat = getParam(c, "format");
  const maxBitRate = parseInt(getParam(c, "maxBitRate") || "0") || null;
  // P4-2:per-player DSP 的查键。HTTP 客户端必须自报(Web 用 `local:<uuid>`),
  // 不自报就没有 per-device 音色 —— 服务端无从知道"这是哪台设备在播"。
  const dspPeerId = getParam(c, "peerId") || "";
  // Prefetch=1(客户端「下一首整曲预取」):低优先级 —— 转码池没有空位立即 429,
  // 客户端静默放弃并回退在线流;不排队、不拼 flow 队列、不写边播边测/播放统计。
  const prefetch = getParam(c, "prefetch") === "1";

  // 播放历史由服务端出流记录(用户 2026-12-21 纠偏:不采信设备侧进度上报)。
  // web / 客户端 / MA 三类认证拉流都走本端点(MA 每播一首都带 format=raw 请求这里),
  // 出流那一刻服务端就知道「出了哪首歌给哪个用户」→ 直接记。prefetch 预取不算播放;
  // seek 重拉 / Range 多次请求 / 同一首被重复出流由 recordPlay 的 10min 窗口吸收。
  // 只在确认有可出流源(input 就绪)后调用,文件缺失/无源等失败不改历史。
  const noteStreamPlay = () => {
    if (prefetch) return;
    const streamUser = c.get("user");
    if (streamUser?.id) recordPlay(streamUser.id, song.id, { trigger: "stream" });
  };

  // 出流显式失败（identity/内容判死/换源穷尽）⇒ 若本机客户端队列正停在这首歌上，
  // 立刻指挥跳过该队列位置，不等客户端自身 60s+ 超时（内部只认 definitive unplayable）。
  const notifyStreamFailure = () => {
    void import("../../services/player/deadPositionSkip.js")
      .then((m) => m.notifyDeadSong(song.id, "stream-explicit-failure", dspPeerId))
      .catch(() => {});
  };

  // debug:seek 重拉流的服务端入口。客户端(Web / 安卓 / Windows)拖动进度条后
  // 不是改播放位置,而是带 timeOffset 重新拉一次流 —— 想确认「拖动到底有没有
  // 传到服务端」「传的是多少秒」,只有这一行能看到。timeOffset=0 是常规起播,不打。
  if (timeOffset > 0) {
    log.debug(`[stream] ${song.id} timeOffset=${timeOffset}s(拖动重拉)peerId=${dspPeerId || "-"} format=${requestedFormat || "-"} maxBitRate=${maxBitRate ?? "-"}`);
  }

  // OpenSubsonic `format=raw` → 原样直出,**必须排在 decideTranscode 之前**。
  // 原因:decideTranscode 把 raw 归为「白名单外 ⇒ 默认管道(FLAC)」,那是转码而不是
  // raw;MA(`request_raw_file=true`)每播一首都带这个参数,放后面就等于每首白起一个
  // ffmpeg 进程(还占转码槽)。raw 的语义是「原文件」,所以直接搬字节。
  const wantsRaw = String(requestedFormat || "").toLowerCase() === "raw";
  if (wantsRaw) {
    // raw 没有按秒切片的能力:MA 的 seek 由它自己 ffmpeg 发 Range 请求完成,不会带
    // timeOffset。真带了也只记日志,不能按管道那套 timeOffset 语义处理。
    if (timeOffset > 0) {
      log.debug(`[stream] raw 直出忽略 timeOffset=${timeOffset}s song=${song.id}`);
    }
    try {
      // buffering 保持默认开:在线源先落 membuf 再出(抗上游抖动),本地源走直读分支。
      const input = await resolveTranscodeInput(c, song, { buffering: true, prefetch });
      if (!input) {
        notifyStreamFailure();
        return streamFail(c, 0, "No playable stream");
      }
      noteStreamPlay();
      return await serveRawSong(c, song, input);
    } catch (e: any) {
      return streamFail(c, 0, e.message || "Stream failed");
    }
  }

  // OpenSubsonic 转码语义：客户端要求 format=mp3/aac，或 maxBitRate 低于源码率 → 服务端实时转码。
  // 转码流不可按字节 seek，客户端会用 timeOffset 重新拉流（对应已宣告的 transcodeOffset 扩展）。
  const transcode = decideTranscode({
    requestedFormat,
    maxBitRate,
    sourceFormat: song.suffix,
    sourceBitRate: song.bitRate,
  });
  if (transcode.should && transcode.format) {
    const input = await resolveTranscodeInput(c, song, { buffering: timeOffset === 0, prefetch });
    if (input) {
      noteStreamPlay();
      return serveTranscodedSong(c, input, {
        format: transcode.format,
        bitrateKbps: transcode.bitrateKbps,
        timeOffset,
        af: await resolveRequestAf(song, dspPeerId),
        songId: song.id,
        prefetch,
      });
    }
  }

  // P2-1:默认走服务端实时管道(解码→af→按源族编码),删除原样直出分支(D9)。
  // Range 在实时流上无意义:一律全流 200(客户端改走 timeOffset,P2-3)。
  // 本地缺文件仍 404(与旧行为一致,避免 ffmpeg 空跑后才断流)。
  try {
    const input = await resolveTranscodeInput(c, song, { buffering: timeOffset === 0, prefetch });
    if (!input) {
      notifyStreamFailure();
      return streamFail(c, 0, "No playable stream");
    }
    if ((song.type || "local") !== "web") {
      const parsedLocal = parseSongPath(song.path);
      if (!parsedLocal) return streamFail(c, 0, "Invalid song path");
      // 只有本地 l: 行才做 fs 探测；WebDAV(w:)/SMB(s:) 是网络源，本地文件系统
      // 上当然不存在，误判会导致 SMB 行直接 404。
      if (parsedLocal.type === "l") {
        const fs = await import("fs");
        if (!fs.existsSync(parsedLocal.filePath)) return streamFail(c, 70, "File not found");
      }
    }
    noteStreamPlay();

    // P3-1(HTTP 侧):调用方显式 opt-in(`flow=1` + `peerId=`)且开关打开时出队列连续流。
    // **为什么 HTTP 必须显式 opt-in,而 DLNA 可以默认接管**:HTTP 客户端的"下一首"是
    // 客户端自己在推进(Web 用 Howler / Flutter 用自己的队列),服务端替它拼流会让两边
    // 各推进一次 → 跳歌。DLNA 的队列本就由服务端持有(QueueController),所以能默认接管。
    // 关闭 / 不适用 → 落回下面的单曲管道(逐首仍是完整六段,D9)。
    if (!prefetch && timeOffset === 0 && getParam(c, "flow") === "1") {
      const peerId = dspPeerId;
      if (peerId) {
        const { resolveFlowSettings } = await import("../../services/audio/flowSource.js");
        const { isChannelEnabled } = await import("../../services/audio/pipelineSwitches.js");
        // P5-1:管道开关关掉时**不拼连续流**（plan §7「回退」：全局关 = 滤镜链为空 + 无交叉淡入）。
        const flowCfg = resolveFlowSettings((k, d) => getSetting(k, d), { effectsOn: isChannelEnabled("http") });
        if (flowCfg.enabled && flowCfg.crossfade) {
          const { resolveChannelCodec } = await import("../../services/audio/pipeline.js");
          const flowResp = await serveFlowQueue(c, {
            deviceId: peerId,
            songId: song.id,
            codec: resolveChannelCodec(song.suffix),
            fade: flowCfg.fade,
            dspPeerId: peerId,
            ...((c.req.header("icy-metadata") || "") === "1" ? { icyMetaint: 16384 } : {}),
          });
          if (flowResp) return flowResp;
        }
      }
    }
    return servePipelinedSong(c, song, input, {
      timeOffset,
      af: await resolveRequestAf(song, dspPeerId),
      prefetch,
    });
  } catch (e: any) {
    return streamFail(c, 0, e.message || "Stream failed");
  }
});

// ==================== Remote stream proxy (未入库远程歌曲直播) ====================
// 搜索结果的远程歌曲(尚未「加入库」,无 DB 行)直接播放:按 provider/source/id 现场
// 调用插件的 streamUrl() 拿到真实流地址,**再走与 /rest/stream 同一条服务端实时管道**
// (P2-7/D9 —— 此前是「原样代理上游字节」,搜索即播永远绕过响度标准化)。
// 主项目前端与 HA 卡片「搜索即播」都走这里,播放不要求先入库。
// 参数: provider, source, id, title, artist, album, duration, cover, timeOffset(可选)
restRoutes.get("/stream-remote", permMiddleware(PERM.LIBRARY_STREAM), async (c) => {
  const providerId = getParam(c, "provider") || "";
  const source = getParam(c, "source") || "";
  const id = getParam(c, "id") || "";
  if (!providerId || !source || !id) return c.json(fail(0, "Missing provider/source/id"));
  if (!isStreamSourceAllowed(providerId)) return c.json(fail(0, "在线源不在播放来源优先级列表"));
  const cfg = getConfiguredProvider(providerId);
  if (!cfg) return c.json(fail(0, "在线源未启用或未配置"));
  const song = {
    id,
    source,
    name: getParam(c, "title") || "",
    artist: getParam(c, "artist") || "",
    album: getParam(c, "album") || "",
    duration: parseInt(getParam(c, "duration") || "0") || 0,
    cover: getParam(c, "cover") || "",
  };
  // P4-2:与 /rest/stream 一致支持 per-player DSP(调用方自报 peerId 才生效)。
  const dspPeerId = getParam(c, "peerId") || "";
  try {
    // streamUrl 是可选能力:纯核实源(huawei-chart 等)无该方法,按元数据多源兜底
    // 解析可播地址(不落库,仅本次代理;findFallbackStream 内部会回退到有 stream
    // 能力的源插件,并按导入门禁过滤候选)。
    const remoteKey = `remote:${providerId}:${source}:${id}`;
    const streamHeaders: Record<string, string> = {};
    if (source === "bilibili") streamHeaders["Referer"] = "https://www.bilibili.com/";

    let streamUrl: string | null = null;
    let preGated = false;
    if (typeof cfg.provider.streamUrl === "function") {
      streamUrl = cfg.provider.streamUrl(cfg.config, song);
    } else {
      // 无 streamUrl 能力的源：findFallbackStream 内部每个候选都已过 gateCandidateContent。
      const fb = await findFallbackStream(
        remoteKey, song.name, song.artist, song.album,
        Number(song.duration || 0), providerId, source,
      );
      streamUrl = fb?.url || null;
      preGated = true;
    }
    if (!streamUrl) return c.json(fail(0, "No stream url"));

    // 内容确定性判官：gmdl 同步 streamUrl 直链也必须整曲下载过 judgeBuffer(play)；
    // 判死/不可播再走多源换源；通过则登记 membuf，转码与直管共用同一来源避免二次下载。
    const play = await resolveRemotePlayableStream(
      streamUrl,
      {
        cacheKey: remoteKey,
        title: song.name,
        artist: song.artist,
        album: song.album,
        duration: song.duration,
        provider: providerId,
        source,
      },
      20_000,
      { preGated },
    );
    if (!play) return c.text("No playable stream", 404);
    const playSource = play.fromMembuf ? play.url : loopbackRawStreamUrl(play.url, streamHeaders);

    // 与 /rest/stream 一致：format/maxBitRate/timeOffset 触发服务端实时转码（在线源默认按 mp3 判定）。
    const transcode = decideTranscode({
      requestedFormat: getParam(c, "format"),
      maxBitRate: parseInt(getParam(c, "maxBitRate") || "0") || null,
      sourceFormat: getParam(c, "suffix") || "mp3",
      sourceBitRate: parseInt(getParam(c, "bitRate") || "0") || null,
    });
    if (transcode.should && transcode.format) {
      return serveTranscodedSong(c, { source: playSource }, {
        format: transcode.format,
        bitrateKbps: transcode.bitrateKbps,
        timeOffset: parseTimeOffset(c),
        af: await resolveRequestAf(null, dspPeerId),
      });
    }

    // P2-7:与 /rest/stream 一致走服务端实时管道(解码 → af 链 → 编码),删除原样直出。
    // 输出格式**固定 mp3 320**:该路由的"源格式"只由插件的 `suffix` 提示给出(可缺省、
    // 且现无内置插件给出),不可靠;而前端 Howler 必须在起播前就知道 format,固定值让
    // 两侧无需格式协商(前端见 stores/player.ts 的 isRemoteSong 分支,勿再改成探测)。
    return servePipelinedSong(
      c,
      { suffix: "mp3" },
      { source: playSource },
      { timeOffset: parseTimeOffset(c), af: await resolveRequestAf(null, dspPeerId) },
    );
  } catch (e: any) {
    return c.json(fail(0, e.message || "Remote stream failed"));
  }
});

// ==================== DLNA stream (token-auth-free) ====================
// DLNA renderers pull bytes via a plain HTTP GET and cannot send auth headers.
// This endpoint resolves a cast token (created by castToDevice) to a songId,
// then streams the file exactly like /rest/stream. Registered without auth.
// ==================== 投屏出流核心(DLNA / AirPlay 共用) ====================
// 两条链此前共用 `/rest/dlna/stream/:token` **一条**路由 —— AirPlay 因此被迫带上
// DLNA 音箱兼容头、滤镜通道键恒为 `dlna`、连 timeOffset 语义都要跟着 DLNA 走
// (「播放通道不能复用」要根治的点)。现在路由 / token / 通道各自独立,出流逻辑仍是
// 这一份,只按 `kind` 取不同的参数 —— 不复制这 100 行,避免两条链各自漂移。
async function serveCastStream(
  c: any,
  ctx: { kind: "dlna" | "airplay"; songId: string; deviceId: string },
): Promise<any> {
  const song = db.select().from(songs).where(eq(songs.id, ctx.songId)).get();
  if (!song) return c.text("Song not found", 404);

  // 拉流同样走播放优选 + 回退(与 /rest/stream 一致):cast token 绑定的是
  // 用户点的 web 行,实际出流切组内 local/webdav 无损源;local 不可用回 web。
  // 队列/状态仍按原行上报,只影响音箱实际拉到的流。
  const resolvedSong = await resolvePreferredSong(song);

  // 倍速(2026-11-14):同一条管道对 DLNA / AirPlay 都按该设备的倍速生成音频
  // （af 末尾 atempo）。**timeOffset 是内容秒**（设备/解码器按内容时间 seek），
  // 而 ffmpeg 的 -ss 吃的是输出流秒 ⇒ 必须除以倍速；否则 1.5x 拖到 60s 会
  // 从内容 90s 起播（表现为「拖过头/直接结束」）。
  // 倍速(2026-11-14):取本次 cast 实际下发的倍速(组内成员由组倍速覆盖),
  // 与 castToDevice 的记账同源,避免「进度按 A 倍速换算、音频按 B 倍速生成」。
  const playbackSpeed = getPlaybackSpeed(ctx.deviceId);
  const timeOffsetContent = parseTimeOffset(c);
  const timeOffset = contentToStreamSec(timeOffsetContent, playbackSpeed);
  const requestedFormat = getParam(c, "format");
  const maxBitRate = parseInt(getParam(c, "maxBitRate") || "0") || null;
  // P4-2:per-player DSP 用 `<通道>:<deviceId>` 作查键 —— 播放端自己不会自报,
  // 但 cast token 里带着 deviceId(= 它由哪台设备投屏而来),所以天然知道"是谁在播"。
  const dspPeerId = ctx.deviceId ? `${ctx.kind}:${ctx.deviceId}` : "";
  // P5-1/P5-2 + 通道独立(L4):DLNA 是「通道开关 **且** 该设备未被单独回退」;
  // AirPlay 只看自己的通道开关(它没有单设备回退键)。`null` = 本次不带滤镜链
  // (仍是完整管道,只是空 af:D9)。
  const { isDeviceEffectsEnabled, isChannelEnabled } = await import("../../services/audio/pipelineSwitches.js");
  const channel: PipelineChannel | null =
    ctx.kind === "dlna"
      ? (isDeviceEffectsEnabled("dlna", ctx.deviceId) ? "dlna" : null)
      : (isChannelEnabled("airplay") ? "airplay" : null);

  // 与 /rest/stream 一致支持 format/maxBitRate/timeOffset 服务端实时转码;
  // 音箱默认不带这些参数 → 走下面的实时管道(不是原样拉流)。
  const transcode = decideTranscode({
    requestedFormat,
    maxBitRate,
    sourceFormat: resolvedSong.suffix,
    sourceBitRate: resolvedSong.bitRate,
  });
  // AirPlay 的 seek 重拉走本路由(回环流 + timeOffset)。web 源(插件直链)上游
  // 不支持 Range,服务端 -ss 必须落在**可定位的 membuf** 上 —— 否则 ffmpeg 在
  // 非可寻址的 raw 流上定位失败(240 实测 netease: timeOffset=60 直接 0 字节、
  // Invalid data)。所以 AirPlay + web + timeOffset>0 也要先整曲缓冲;
  // DLNA 保持旧口径(seek 直通更快,失败由设备侧重拉兜底)。
  const airplaySeekNeedsBuffer =
    ctx.kind === "airplay" && timeOffset > 0 && (resolvedSong.type || "local") === "web";
  if (transcode.should && transcode.format) {
    const input = await resolveTranscodeInput(c, resolvedSong, {
      buffering: timeOffset === 0 || airplaySeekNeedsBuffer,
    });
    if (input) {
      return serveTranscodedSong(c, input, {
        format: transcode.format,
        bitrateKbps: transcode.bitrateKbps,
        timeOffset,
        af: withAtempo(await resolveRequestAf(resolvedSong, dspPeerId, channel), playbackSpeed),
        songId: resolvedSong.id,
      });
    }
  }

  // P2-2:投屏不再有直传旁路(D9)。web/webdav/本地统一走服务端实时管道:
  // cast 时 DIDL mime 与出流 Content-Type 共用它(天然同步);Range 在实时流上
  // 无意义一律忽略走全流 200(客户端改走 timeOffset)。
  try {
    const { resolveDlnaOutput } = await import("../../services/audio/pipeline.js");
    const castCodec = resolveDlnaOutput(resolvedSong.suffix);
    const input = await resolveTranscodeInput(c, resolvedSong, {
      buffering: timeOffset === 0 || airplaySeekNeedsBuffer,
    });
    if (!input) return c.text("No playable stream", 404);
    if ((resolvedSong.type || "local") !== "web") {
      const parsedLocal = parseSongPath(resolvedSong.path);
      if (!parsedLocal) return c.text("Invalid song path", 400);
      // 同上：WebDAV/SMB 是网络源，不做本地 fs 探测。
      if (parsedLocal.type === "l") {
        const fs = await import("fs");
        if (!fs.existsSync(parsedLocal.filePath)) return c.text("File not found", 404);
      }
    }
    // 音箱兼容头 **仅 DLNA 语义**(http_profile 等价):contentFeatures 宣告
    // OP/CI/FLAGS,forced_content_length 给 12h 假总量(部分老固件无 Content-Length
    // 拒播),ICY 仅当设备请求 Icy-MetaData:1 时给。AirPlay 是本机 ffmpeg 拉流,
    // 这些头对它无意义且会误导(尤其那个假的 12h Content-Length)。
    const extraHeaders: Record<string, string> = {};
    let icyRequested = false;
    if (ctx.kind === "dlna") {
      const flacEstimateKbps = 1411;
      const rateKbps = castCodec.codec === "flac" ? flacEstimateKbps : (castCodec.bitrateKbps ?? 320);
      extraHeaders["contentFeatures.dlna.org"] =
        "DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000";
      extraHeaders["Content-Length"] = String(Math.ceil(rateKbps * 1000 / 8 * 12 * 3600));
      icyRequested = (c.req.header("icy-metadata") || "") === "1";
    }

    // P3-5:D7 的 L0 落地 —— 开关打开时(缺省**关**,见 flowSource.resolveFlowSettings)
    // 出「队列连续流」:cast token 里带着 deviceId,能直接取到该设备的**权威队列**,
    // 从当前首往后接着拼,曲目边界靠 ICY StreamTitle 告诉设备(连续流里设备分不出换歌)。
    // timeOffset>0(在流内 seek 重拉)一律不走 flow:连续流没有"第 N 秒"这个稳定语义,
    // 交回单曲管道(P2-4 的 timeOffset 路径)。flow 是 DLNA 队列语义,AirPlay 不走。
    if (ctx.kind === "dlna" && timeOffset === 0 && ctx.deviceId) {
      const { resolveFlowSettings } = await import("../../services/audio/flowSource.js");
      const flowCfg = resolveFlowSettings((k, d) => getSetting(k, d), { effectsOn: channel !== null });
      if (flowCfg.enabled && flowCfg.crossfade) {
        const flowResp = await serveFlowQueue(c, {
          deviceId: ctx.deviceId,
          songId: resolvedSong.id,
          codec: castCodec,
          fade: flowCfg.fade,
          extraHeaders,
          dspPeerId,
          flowChannel: channel,
          speed: playbackSpeed,
          ...(icyRequested ? { icyMetaint: 16384 } : {}),
        });
        if (flowResp) return flowResp;
      }
    }

    return servePipelinedSong(c, resolvedSong, input, {
      timeOffset,
      af: withAtempo(await resolveRequestAf(resolvedSong, dspPeerId, channel), playbackSpeed),
      codecOverride: castCodec,
      extraHeaders,
      ...(icyRequested ? { icyMetaint: 16384 } : {}),
    });
  } catch (e: any) {
    return c.text(e.message || "Stream failed", 500);
  }
}

// ==================== DLNA stream (token-auth-free) ====================
// DLNA renderers pull bytes via a plain HTTP GET and cannot send auth headers.
// This endpoint resolves a cast token (created by castToDevice) to a songId,
// then streams the file exactly like /rest/stream. Registered without auth.
restRoutes.get("/dlna/stream/:token", async (c) => {
  const token = c.req.param("token");
  // raw=1 回环取流走下面的 raw-stream 注册表分支(plugins/ffmpeg 内部用);
  // cast token 绑定的歌曲一律走管道出流,不再有直传旁路(P2-2/D9)。
  const rawEntry = resolveRawStreamToken(token);
  if (rawEntry) {
    // ★ 预取命中优先(2026-11-18):泵跑在 fork 子进程,看不到主进程的 prefetchCache,
    //   过去一律回源 ⇒ 网盘 FLAC 切歌实测 6.4s 空窗(桥补 1.555s 静音,再被 pacing
    //   rebase 把落后永久固化)。这里按 `sid` 现查主进程 membuf:命中则整曲字节已在
    //   内存,ffmpeg 零回源;未传 / 未命中 / 条目已回收 ⇒ 原样落回 proxyRawRange。
    const sid = c.req.query("sid");
    if (sid) {
      const { prefetchToken } = await import("../../services/source/prefetchCache.js");
      const { resolveMemStream } = await import("../../services/source/bufferedFetch.js");
      const mbToken = prefetchToken(sid);
      const memEntry = mbToken ? resolveMemStream(mbToken) : null;
      if (memEntry) {
        log.info(`[raw-stream] 预取命中 song=${sid} bytes=${memEntry.buf.length} → 内存回环直出`);
        return serveMemStreamResponse(c, memEntry);
      }
    }
    // PERF-B(2026-09-23):回环 raw 流不再纯透传 —— 改走「有界回源 + 256KB 稀疏块缓存」
    // 代理,让 ffmpeg 对无 SEEKTABLE 的网盘 FLAC 做输入定位(-ss)时的多次回溯 Range
    // 命中本地缓存。`docs/PLAYBACK_SEEK_OPTIMIZATION.md` §6;开关 RAW_STREAM_CACHE=0 回旧行为。
    const { proxyRawRange } = await import("../../services/source/rawStreamCache.js");
    return proxyRawRange({
      url: rawEntry.url,
      headers: rawEntry.headers || {},
      rangeHeader: c.req.header("range"),
      signal: c.req.raw.signal,
    });
  }
  // 会话表是进程内存:MF 重启后表空,而 MA 队列项里存的 URL 不变 ⇒ 旧的随机 token
  // 恒 403(240 事故正解)。退回无状态签名 token,同一 (歌, 设备) 永久可解。
  let castSession = resolveCastSession(token);
  if (!castSession) {
    const { resolveStableStreamToken } = await import("../../services/source/stableStreamToken.js");
    const stable = resolveStableStreamToken(token, "cast");
    if (stable?.deviceId) castSession = { songId: stable.songId, deviceId: stable.deviceId };
  }
  if (!castSession) return c.text("Invalid or expired cast token", 403);
  // 出流在走 = 这台设备活着 → 登记给发现侧，避免它因 SSDP 漏报被从三端列表剪掉。
  return serveCastStream(c, { kind: "dlna", songId: castSession.songId, deviceId: castSession.deviceId });
});

restRoutes.get("/download", permMiddleware(PERM.LIBRARY_STREAM), async (c) => {
  const id = getParam(c, "id") || "";
  const song = db.select().from(songs).where(eq(songs.id, id)).get();
  if (!song) return c.json(fail(70, "Song not found"));
  const parsed = parseSongPath(song.path);
  if (!parsed) return c.json(fail(0, "Invalid song path"));
  try {
    if (parsed.type === "w") {
      const source = db.select().from(mediaSources).where(eq(mediaSources.id, parsed.sourceId)).get();
      if (!source) return c.json(fail(0, "Source not found"));
      const config = JSON.parse(source.config || "{}");
      const downloadUrl = getWebDAVUrl(config, parsed.filePath);
      const headers: Record<string, string> = {};
      if (config.username && config.password) {
        headers["Authorization"] = "Basic " + Buffer.from(`${config.username}:${config.password}`).toString("base64");
      }
      const upstream = await fetch(downloadUrl, { headers });
      const respHeaders: Record<string, string> = {
        "Content-Type": MIME_MAP[song.suffix || ""] || "application/octet-stream",
        "Content-Disposition": `attachment; filename="${encodeURIComponent(song.title)}.${song.suffix || "mp3"}"`,
      };
      return c.body(upstream.body as any, upstream.status as any, respHeaders);
    }
    return c.json(fail(0, "Not supported"));
  } catch (e: any) {
    return c.json(fail(0, e.message || "Download failed"));
  }
});

// ==================== 整曲内存缓冲回环出流(batch44) ====================
// ffmpeg 的「内存缓冲输入端」:resolveTranscodeInput 把网络源整曲取进内存后在此注册,
// (位置注意:本路由必须留在 P2-6 结构锁各文本切片覆盖范围之外 —— Accept-Ranges 是锁内的禁用字样。)
// ffmpeg 经回环 token URL 取字节(支持 Range —— 输入侧定位零上游往返)。无鉴权,
// 两种 token 都在 handler 内自校验:①进程内随机 token(预取/缓冲出来的回环地址);
// ②无状态签名 token(MA 队列项专用 —— 必须跨重启恒定,否则 MA 重启后恒 403,
//   见 services/source/stableStreamToken.ts 与文档 §7.1-G)。

/** 填充流的第一块字节等待窗口(方案A 2026-12-11)。
 *  填充是**边下边发**：响应头必须在第一块字节到达后才发(否则等于先发 200 再挂空响应，
 *  客户端只能看到「连着但没数据」)。窗口内拿不到首字节 ⇒ 直接 502，让 MA 尽早重试/跳过。
 *  取值口径：源 resolve(本地/网盘 probe) 实测 1.2~1.4s，留 5 倍余量；env 可覆盖，钳 ≤ 15000ms。 */
const MEM_FILL_HEAD_WAIT_MS = (() => {
  const v = Number(process.env.MEMBUF_FILL_HEAD_WAIT_MS);
  return v > 0 ? Math.min(v, 15_000) : 8_000;
})();

/** 源是否已**终态不可得**（unplayable 负缓存，TTL 2h，只在「所有平台都没有可播候选」时写）。
 *  B1 2026-12-11：240 实测一首已判死的歌被 membuf 请求了 4 次，每次都是
 *  `miss → 800ms 等待 → 源侧直出 → resolve all-failed`，共空转 5.8s，而且每次都打
 *  「⇒ 源侧流式直出」的 WARN —— 那条 WARN 的意思是「有源但慢」，对死源是假信号，
 *  排障时会被带偏。判死是明确终态，直接 502 让 MA 尽早跳过，不占 resolve 并发。
 *  导出仅供测试直调（路由内联调用）。 */
export function memStreamSourceDead(songId: string): boolean {
  try {
    return getCachedPlayability(songId) === "unplayable";
  } catch {
    return false; // 负缓存读失败一律按「可播」处理，不能因此把歌判死
  }
}

restRoutes.get("/membuf/:token", async (c) => {
  const token = c.req.param("token");
  const { resolveMemStream } = await import("../../services/source/bufferedFetch.js");
  const entry = resolveMemStream(token);
  if (entry) return serveMemStreamResponse(c, entry);
  // 冷路径未整曲落地时返回的渐进填充地址(2026-12-23 P2):直接服务同一份在填字节。
  const fillByToken = getMemFillByToken(token);
  if (fillByToken) return serveMemStreamResponse(c, { fill: fillByToken });
  // 渐进填充已完成并登记 ⇒ 旧填充地址经别名命中整曲内存(Range 重连不失效)。
  const aliasToken = resolveFillTokenAlias(token);
  if (aliasToken) {
    const aliased = resolveMemStream(aliasToken);
    if (aliased) return serveMemStreamResponse(c, aliased);
  }
  // 无状态签名 token(2026-12-08):mint 时不再下载字节、也不再依赖进程内表项,
  // 因此 MF 重启后 MA 队列里那条 URL 依旧有效 —— miss 分支就在这里现取。
  const { resolveStableStreamToken } = await import("../../services/source/stableStreamToken.js");
  const stable = resolveStableStreamToken(token, "mem");
  if (!stable) return c.text("Invalid or expired membuf token", 403);
  // [B1 2026-12-11] 源已终态不可得 ⇒ 立即 502，**不要**先挂等待窗口再去试源。
  // 位置必须在 ensureSongMemStream 之前（结构锁 tests/rest/membufDeadSource.test.ts）。
  if (memStreamSourceDead(stable.songId)) {
    log.info(`[membuf] 稳定地址 miss 但源已判死(unplayable) song=${stable.songId} ⇒ 502 不复源`);
    return c.text("Source unavailable", 502);
  }
  // [方案A 2026-12-11] **单一出流链路**：完整条目 → 内存字节；否则开始(或加入)渐进填充，
  // 由同一个 `serveMemStreamResponse` 按「已到达字节」出流。
  //   · 首字节 = 源首字节，**不**等整曲(那是静音放大器)；
  //   · 源只读一次(过去直出 + 后台整曲回源是两遍)；
  //   · 填充完成自动登记，后续 Range/seek 命中同一份内存字节。
  const ready = await ensureSongMemStream(stable.songId);
  if (ready) return serveMemStreamResponse(c, ready);
  const fill = startSongMemFill(stable.songId);
  if (!fill) {
    log.warn(`[membuf] 并发填充已满 song=${stable.songId} ⇒ 502(让 MA 重试)`);
    return c.text("Source busy", 502);
  }
  return serveMemStreamResponse(c, { fill });
});

/** 等填充流的第一块字节(响应头必须在拿到字节之后才发，见 MEM_FILL_HEAD_WAIT_MS)。 */
async function waitFillHead(
  fill: MemFill,
  ms: number,
): Promise<"data" | "error" | "timeout"> {
  if (fill.error) return "error";
  if (fill.received > 0 || fill.ended) return "data";
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r: "data" | "error" | "timeout") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fill.waiters.delete(wake);
      resolve(r);
    };
    const wake = () => finish(fill.error ? "error" : "data");
    const timer = setTimeout(
      () => finish(fill.received > 0 ? "data" : fill.error ? "error" : "timeout"),
      ms,
    );
    (timer as { unref?: () => void }).unref?.();
    fill.waiters.add(wake);
  });
}

/** 填充条目的 Web 流 body：把 `readMemFill` 接到响应上(边到边发)。
 *  数据未到时生成器等待新字节；源失败/等待超时 ⇒ 流以 error 收尾(客户端判截断，
 *  而不是「连着一动不动」)。这条流**不再**回源 —— 源只被填充器读一次。 */
async function fillBody(
  fill: MemFill,
  start: number,
  endExclusive: number,
): Promise<ReadableStream> {
  const { readMemFill } = await import("../../services/source/bufferedFetch.js");
  const { Readable } = await import("node:stream");
  return Readable.toWeb(Readable.from(readMemFill(fill, start, endExclusive))) as unknown as ReadableStream;
}

/** 内存缓冲条目的 HTTP 出流(Range 支持)。**单一真源**,两条消费路径共用:
 *    ① `/rest/membuf/:token`  —— HTTP 出流侧 prefetchHit 命中的回环地址;
 *    ② `/rest/dlna/stream/:token?raw=1&sid=` —— sendspin/airplay 的 ffmpeg 回环取源
 *       (2026-11-18 新增,见该分支注释)。
 *  ⚠️ 定义必须留在 membuf 路由**之后**:P2-6 结构锁扫 /stream 与 /dlna/stream 段,
 *  `Accept-Ranges` 属锁内禁用字样(见 tests/rest/pipelineContract.test.ts)。
 *  @param c Hono context(只读 range 头)
 *  @param source 完整条目(整曲字节 + mime) 或 填充中条目(边到边发的同一份字节)
 */
async function serveMemStreamResponse(
  c: any,
  source: { buf: Buffer; mime?: string } | { fill: MemFill },
): Promise<Response> {
  const { parseRangeHeader } = await import("../../services/source/rawStreamCache.js");
  const isFill = "fill" in source;
  const fill = isFill ? source.fill : undefined;
  // 填充流：先等第一块字节再发头(见 MEM_FILL_HEAD_WAIT_MS 的口径)。
  if (fill) {
    const head = await waitFillHead(fill, MEM_FILL_HEAD_WAIT_MS);
    if (head === "error") {
      log.warn(`[membuf] 填充在首字节前失败 song=${fill.songId} reason=${fill.error} ⇒ 502`);
      return new Response("Source unavailable", { status: 502 });
    }
    if (head === "timeout") {
      const { abortMemFill } = await import("../../services/source/bufferedFetch.js");
      abortMemFill(fill, "head-timeout");
      log.warn(`[membuf] 填充 ${MEM_FILL_HEAD_WAIT_MS}ms 内无首字节 song=${fill.songId} ⇒ 502`);
      return new Response("Source unavailable", { status: 502 });
    }
    log.info(
      `[membuf] 渐进填充出流 song=${fill.songId} 首字节就绪 bytes=${fill.received}` +
        `${fill.total !== undefined ? `/${fill.total}` : "(总长未知)"}`,
    );
  }
  const mime = isFill ? fill!.mime : source.mime;
  // 填充中总长可能未知(上游 chunked)：此时 total 记 undefined，不发 Content-Length /
  // Content-Range（HTTP 走分块），也不做 206 —— 非法头比「整段 200」更糟。
  const total = isFill ? (fill!.ended ? fill!.received : fill!.total) : source.buf.length;
  const base: Record<string, string> = {
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-cache",
    "X-MusicFlow-MemBuf": "1",
    ...(mime ? { "Content-Type": mime } : {}),
  };
  const range = parseRangeHeader(c.req.header("range"));
  if (range && range.start >= 0 && total !== undefined) {
    const end = range.end === null || range.end === undefined ? total - 1 : Math.min(range.end, total - 1);
    if (range.start >= total || range.start > end) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${total}` } });
    }
    const body = isFill
      ? await fillBody(fill!, range.start, end + 1)
      : new Uint8Array(source.buf.subarray(range.start, end + 1));
    return new Response(body as any, {
      status: 206,
      headers: {
        ...base,
        "Content-Length": String(end - range.start + 1),
        "Content-Range": `bytes ${range.start}-${end}/${total}`,
      },
    });
  }
  const body = isFill
    ? await fillBody(fill!, 0, total === undefined ? Number.MAX_SAFE_INTEGER : total)
    : new Uint8Array(source.buf);
  const headers: Record<string, string> = { ...base };
  if (total !== undefined) headers["Content-Length"] = String(total);
  return new Response(body as any, { status: 200, headers });
}

// ==================== 稳定地址取字节(2026-12-08) ====================
// `/rest/membuf/<签名 token>` 的 miss 分支:URL 只带 songId,字节在这里现取。
// 方案A(2026-12-11)后只有**一条**出流链路:
//   ① 完成态命中(预取 / 之前填充登记) → 内存整曲直出;
//   ② 未命中 → 开/加入渐进填充(按条目实例单飞),边到边发,填充完自动登记。
// 过去②走的是「源侧流式直出」+ 后台整曲回源 = 同一首歌读两遍;现在源只读一次。
// ⚠️ 必须单飞:MA 拉不到流时每 10s 重试一次,并发多份填充会把上游打满。
// 每个填充条目**实例**最多一个驱动器(claimFillDriver,定义在 bufferedFetch)。
// 按 songId 记账会漏一种(单测与 240 同款):条目被清扫摘除后同一首歌的请求会新建
// 条目,而旧 promise 尚未 settle ⇒ 新条目永远没人驱动,首字节窗口耗尽后变成假 502。
// 回源登记的随机 token 按 songId 记住(2026-12-10)。
// 只靠「按曲目单飞」挡不住这一种:MA 的 Queue Flow 会对同一条 URL 连着发多次
// Range(240 实测 500ms 内 3 次),前一次的填充可能已经完成并从填充表摘除 —— 后到的
// 请求既 inflight miss、`prefetchToken(songId)` 也 miss(这条路径不在预取缓存里),
// 于是整曲 15MB 被反复回源。这里把登记出来的 token 记下来,后续请求直接命中内存表。
// 条目被回收时 resolveMemStream 返回 null,这里顺手清掉那条映射(见下)。
const songMemTokens = new Map<string, string>();
const SONG_MEM_TOKEN_MAX = 64;

/** 完成态查询(**不触发任何下载**):预取命中 / 之前填充登记出来的条目。 */
async function ensureSongMemStream(songId: string): Promise<{ buf: Buffer; mime?: string } | null> {
  const [{ prefetchToken }, { resolveMemStream }] = await Promise.all([
    import("../../services/source/prefetchCache.js"),
    import("../../services/source/bufferedFetch.js"),
  ]);
  const hitToken = prefetchToken(songId);
  const hit = hitToken ? resolveMemStream(hitToken) : null;
  if (hit) {
    log.info(`[membuf] 稳定地址命中预取 song=${songId} bytes=${hit.buf.length}`);
    return hit;
  }
  const knownToken = songMemTokens.get(songId);
  if (knownToken) {
    const known = resolveMemStream(knownToken);
    if (known) return known;
    songMemTokens.delete(songId);
  }
  return null;
}

/** 开/加入该曲的渐进填充。返回 null = 并发到上限(调用方 502，让 MA 重试)。
 *  失败态条目也原样返回：由 serveMemStreamResponse 依 `fill.error` 直接 502，
 *  **不**再对同一个死源重试(与 B1 的 unplayable 负缓存互补，覆盖「非终态但暂时取不到」)。
 *  导出仅供测试直调(生产只有 membuf 路由一个调用方)。 */
export function startSongMemFill(songId: string): MemFill | null {
  const exist = getMemFill(songId);
  if (exist) {
    // 已有条目(在填/已填/失败)都不再开第二份源流；但必须确认它**有驱动器**：
    // 条目被清扫摘除后重建、或登记完成而 sweep 尚未摘除时，直接 return 会让这条
    // 请求干等到首字节窗口耗尽 ⇒ 假 502（stableStreamRoute 单测可稳定复现）。
    driveFillOnce(exist);
    return exist;
  }
  // 预算满 ⇒ 拒绝新填充(2026-12-23 用户拍板):绝不驱逐在用条目、也不回退直通。
  const budget = streamBufferBudgetBytes();
  if (bufferedInFlightBytes() >= budget) {
    log.warn(
      `[membuf] 预算已满(inFlight=${Math.round(bufferedInFlightBytes() / MB_BYTES)}MB` +
        `/budget=${Math.round(budget / MB_BYTES)}MB) song=${songId} ⇒ 拒绝新填充`,
    );
    return null;
  }
  const fill = startMemFill(songId);
  if (!fill) return null;
  driveFillOnce(fill);
  return fill;
}

/** 每个填充条目**实例**最多一个驱动器(claimFillDriver 按对象身份记账)。 */
function driveFillOnce(fill: MemFill, opts?: FillSourceOpts): void {
  if (!claimFillDriver(fill)) return;
  void driveSongMemFill(fill, opts).catch(() => { /* 失败已写进 fill.error，不向调用栈抛 */ });
}

/** 冷路径已知的源信息(有则不再 resolvePlayableRow / 重新推导 URL)。 */
interface FillSourceOpts {
  url?: string;
  headers?: Record<string, string>;
  webdav?: boolean;
  expectedSec?: number;
  want?: { title?: string | null; artist?: string | null; album?: string | null };
  /** 预取链路(`prefetch=1`)填充:在线源用「预取候选」超时档;普通播放用播放档。 */
  prefetch?: boolean;
  /** 是否在线平台音源（仅 web 走判官；本地/SMB/WebDAV 不判官）。 */
  online?: boolean;
}

/** 记住 songId → 登记 token：填充完成后的 Range 重连直接命中内存表。 */
function rememberSongMemToken(fill: MemFill): void {
  if (!fill.readyToken) return;
  songMemTokens.delete(fill.songId);
  songMemTokens.set(fill.songId, fill.readyToken);
  if (songMemTokens.size > SONG_MEM_TOKEN_MAX) {
    const oldest = songMemTokens.keys().next().value;
    if (oldest) songMemTokens.delete(oldest);
  }
}

/**
 * 统一填充器(2026-12-23 P2)：源**只读一次**，每块追加进 fill(读者立刻可取)。
 * 冷路径 / `/rest/membuf` 稳定地址 / 预取(预取自行驱动同款 fill)共享同一份填充。
 *   - 网络源走 `fetchSongWithRetryWindow(singleFlight:false)`(单次超时/停摆/重试窗口/
 *     进度 sink 全复用),不再像旧实现那样裸 fetch 没有超时/重试/判官;
 *   - 在线 web 判官通过才 finishMemFill 登记进 memStreams;判死/失败 abortMemFill(读者收尾);
 *     本地/SMB/WebDAV 自有音源不判官,抓完直接登记;
 *   - 不绑定请求 signal:客户端断开后填充继续(断开后继续填充)。
 */
async function driveSongMemFill(fill: MemFill, opts?: FillSourceOpts): Promise<void> {
  const bf = await import("../../services/source/bufferedFetch.js");
  try {
    let url = opts?.url;
    let headers = opts?.headers || {};
    let webdav = opts?.webdav === true;
    let expectedSec = opts?.expectedSec ?? 0;
    let want = opts?.want;
    let mime = fill.mime;
    let online = opts?.online === true;

    if (!url) {
      const { resolvePlayableRow, resolveRowInput } = await import("../../services/source/resolveAudio.js");
      const resolved = await resolvePlayableRow(fill.songId);
      if (!resolved.row) {
        log.warn(`[membuf] 填充回源失败 song=${fill.songId} reason=${resolved.reason}`);
        bf.abortMemFill(fill, `resolve:${resolved.reason || "null"}`);
        return;
      }
      const row = resolved.row;
      const inp = resolveRowInput(row);
      if (!inp) {
        bf.abortMemFill(fill, "no-input");
        return;
      }
      mime = MIME_MAP[row.suffix || ""] || "audio/flac";
      fill.mime = mime;
      online = isOnlineJudgeSong(row);
      if (!/^https?:\/\//i.test(inp.input)) {
        // 本地文件：磁盘直读进填充(不走网络取流层),边读边发。
        const fs = await import("node:fs");
        const st = await fs.promises.stat(inp.input);
        fill.total = st.size;
        const rs = fs.createReadStream(inp.input, { highWaterMark: 256 * 1024 });
        for await (const chunk of rs) bf.appendMemFill(fill, chunk as Buffer);
        if (fill.received === 0) {
          bf.abortMemFill(fill, "empty");
          return;
        }
        bf.finishMemFill(fill);
        rememberSongMemToken(fill);
        log.info(
          `[membuf] 渐进填充完成 song=${fill.songId} bytes=${fill.received} mime=${fill.mime} 登记=${fill.readyToken ? "ok" : "无空位(留在填充表供读)"}`,
        );
        return;
      }
      url = inp.input;
      headers = inp.headers || {};
      webdav = isWebDAVSourceSong(row);
      expectedSec = typeof row.duration === "number" && row.duration > 0 ? row.duration : 0;
      want = { title: row.title, artist: row.artist, album: row.album };
    }

    // 独立 abort 通道:清扫/放弃填充时 abortMemFill 会中止本次上游读取。
    const ctrl = new AbortController();
    fill.abort = ctrl;
    const r = await bf.fetchSongWithRetryWindow(`song:${fill.songId}`, url, headers, {
      // 填充表按 songId 单飞;这里 singleFlight:false 直跑重试循环,让 abort 能真正中止。
      singleFlight: false,
      signal: ctrl.signal,
      sink: {
        onHeaders: (len) => { if (len && len > 0) fill.total = len; },
        onChunk: (chunk) => bf.appendMemFill(fill, chunk),
        emittedBytes: () => fill.received,
      },
      // WebDAV 固定 30s/120s;在线源普通播放读「播放整曲缓冲」(15s/25s),
      // 预取链路(`prefetch=1`)读「预取候选」设置(10s/25s)。
      ...(webdav
        ? { webdav: true }
        : { profile: (opts?.prefetch ? "prefetch" : "playback") as "prefetch" | "playback" }),
    });
    if (!r.ok) {
      log.warn(
        `[membuf] 填充取流失败 song=${fill.songId} kind=${r.kind}` +
          `${r.err ? ` err=${r.err}` : ""} attempts=${r.attempts} ms=${r.ms} ⇒ 显式失败`,
      );
      bf.abortMemFill(fill, `fetch:${r.kind}`);
      return;
    }

    // ---- 内容确定性判官（仅在线平台音源；本地/SMB/WebDAV 自有音源不判官）----
    // 唯一例外「无标签允许播放」：默认打开时，无标签在线音频仍必须通过音频头/最小体积/
    // 硬地板/时长或码率推算/（有标签时的）身份等全部其余限制，才允许本次内存播放；
    // 因为缺少内嵌标题/歌手标签，无法保证播放内容与曲目 100% 一致，所以这里只放行
    // 「不落盘」的播放：不写锚点、不写库、不缓存 URL；下载/洗版永远不认这个例外。
    if (online) {
      const verdict = await judgeBuffer(r.buf, expectedSec > 0 ? expectedSec : 0, want, undefined, "play");
      if (verdict.dead) {
        const actual = verdict.actualSec !== undefined ? ` 实际${Math.round(verdict.actualSec)}s` : "";
        const expected = verdict.expectedSec !== undefined ? ` 期望${Math.round(verdict.expectedSec)}s` : "";
        // 非例外死因（身份矛盾/试听片段/过小/无法核实/关闭开关后的无标签等）一律普通硬拒绝：
        // 写不可播负缓存、清库内持久化直链、登记 URL 冷却，客户端跳下一首。
        markUnplayable(fill.songId);
        clearDeadPersistedUrl(fill.songId, url);
        markUrlDead(url);
        log.warn(
          `[membuf] ${fill.songId} 整曲缓冲完整性判死 reason=${verdict.reason}${actual}${expected}` +
            `${verdict.detail ? ` (${verdict.detail})` : ""} ⇒ 记无源负缓存 + 显式失败(客户端跳下一首)`,
        );
        bf.abortMemFill(fill, `judge:${verdict.reason}`);
        return;
      }
      if (verdict.taglessPlayback) {
        // 无标签播放例外：不写真实标签锚点（在线歌词/封面/回写链路仍要求完全确定），
        // 不落盘、不写库；仅允许本次内存出流与内存内 seek 复用。
        log.warn(
          `[membuf] ${fill.songId} 无标签播放例外：已过音频头/体积/时长/码率/身份等其余限制，` +
            `缺少内嵌标签无法保证完全一致 ⇒ 仅内存播放，不落盘/不写锚点`,
        );
      } else if (verdict.realTags) {
        // 完全确定性通过：登记真实标签锚点（在线歌词/封面判定用）。
        try { rememberRealTags(fill.songId, verdict.realTags, "play"); } catch { /* 锚点登记失败不影响出流 */ }
      }
      markPlayContentVerified(fill.songId, url);
    }

    if (fill.received === 0) {
      bf.abortMemFill(fill, "empty");
      return;
    }
    bf.finishMemFill(fill);
    rememberSongMemToken(fill);
    // 整曲字节完整拿到 = 这首歌确实可播的硬证据:失效预取/探针留下的负缓存,
    // 避免 QueueController 依过期「无源」判定继续跳歌。
    void import("../../services/source/online/streamFallback.js")
      .then((m) => m.evictStreamFallbackCache(fill.songId))
      .catch(() => { /* 缓存失效失败不影响出流 */ });
    log.info(
      `[membuf] 渐进填充完成 song=${fill.songId} bytes=${fill.received} mime=${fill.mime} 登记=${fill.readyToken ? "ok" : "无空位(留在填充表供读)"}`,
    );
  } catch (e) {
    const reason = (e as Error)?.message || String(e);
    bf.abortMemFill(fill, `read:${reason}`);
    log.warn(`[membuf] 渐进填充读取失败 song=${fill.songId} reason=${reason}`);
  } finally {
    fill.abort = undefined;
  }
}

// ==================== SMB 回环出流 ====================
// SMB 不是 HTTP，ffmpeg/预取/DLNA 代理都读不了；这里把「源 + 文件路径」兑换成
// 一次性随机 token，用本机回环 HTTP 出字节（支持 Range）——下游按普通网络源处理。
// 无鉴权：token 32 位随机串，信任模型与 membuf / dlna raw 分支一致（仅本机回环消费）。
restRoutes.get("/smbstream/:token", async (c) => {
  const { resolveSmbStream } = await import("../../services/source/smbStream.js");
  const { smbStat, smbOpenStream } = await import("../../services/source/smbClient.js");
  const { parseRangeHeader } = await import("../../services/source/rawStreamCache.js");
  const entry = resolveSmbStream(c.req.param("token"));
  if (!entry) return c.text("Invalid or expired SMB token", 403);

  let total = 0;
  try {
    total = (await smbStat(entry.sourceId, entry.config, entry.filePath)).size;
  } catch {
    return c.text("SMB file unavailable", 404);
  }
  const base: Record<string, string> = {
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-cache",
    "X-MusicFlow-SMB": "1",
    "Content-Type": "application/octet-stream",
  };
  if (c.req.method === "HEAD") {
    return new Response(null, { status: 200, headers: { ...base, "Content-Length": String(total) } });
  }

  const range = parseRangeHeader(c.req.header("range"));
  let start = 0;
  let end = total - 1;
  let status = 200;
  if (range) {
    if (range.start < 0) {
      // suffix 形态 bytes=-N：取末尾 N 字节
      start = Math.max(0, total + range.start);
    } else {
      start = range.start;
    }
    end = range.end === null || range.end === undefined ? total - 1 : Math.min(range.end, total - 1);
    if (start >= total || start > end) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${total}` } });
    }
    status = 206;
  }

  try {
    const { stream } = await smbOpenStream(entry.sourceId, entry.config, entry.filePath, { start, end });
    const { Readable } = await import("node:stream");
    const headers: Record<string, string> = { ...base, "Content-Length": String(end - start + 1) };
    if (status === 206) headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
    return new Response(Readable.toWeb(stream) as any, { status, headers });
  } catch (e: any) {
    return c.text(`SMB read failed: ${e?.message || String(e)}`, 502);
  }
});

restRoutes.get("/getCoverArt", permMiddleware(PERM.COVER_VIEW), async (c) => {
  // 封面 <img> 经 URL ?token= 鉴权(前端 coverUrl 自动附加,与 /rest/stream 一致),
  // OpenSubsonic 规范要求 getCoverArt 鉴权,故保留 COVER_VIEW 门禁:撤销后 403。
  const id = getParam(c, "id") || "";
  // 兼容裸 song UUID：前端播放条在 coverArt 为空时会回退成裸 songId 请求封面，
  // 按 so-<id> 同一路径解析并触发按需补封面。
  const rawSongId = !id.startsWith("so-") && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id : null;
  const size = Number(getParam(c, "size") || "300") || 300;
  const accept = c.req.header("Accept") || "";
  const wantWebp = accept.toLowerCase().includes("image/webp");
  // 封面缓存策略(2026-11-09 首页提速;2026-12-28 再次放宽):
  // pl- 歌单封面最早是 no-cache(每次首页都要 10+ 个 304 revalidate),后来改为
  // 5 分钟强缓存;实测 5 分钟后重开首页,约 200 张歌单封面又要全部重新请求。歌单
  // 封面不是高频变更,现与专辑/艺术家封面统一为 1 天强缓存 + 7 天
  // stale-while-revalidate:过期先回旧图再后台刷新,重复进首页的图片请求几乎归零。
  // 私有部署一律 private,避免共享缓存把 A 用户的封面给 B。
  const coverCacheControl = "private, max-age=86400, stale-while-revalidate=604800";

  // Resolve a cover ref to an on-disk file, trying the same extension
  // fallbacks the old handler used (jpg<->png, plus a webp variant).
  const resolveCandidates = (ref: string | null): string | null => {
    if (!ref) return null;
    const candidates = [
      ref,
      ref.replace(/\.jpg$/i, ".png"),
      ref.replace(/\.png$/i, ".jpg"),
      ref.replace(/\.(?:jpg|png|gif)$/i, ".webp"),
    ];
    for (const cand of candidates) {
      const fp = resolveCoverFile(cand);
      if (fp) return fp;
    }
    return null;
  };

  let filePath: string | null = null;
  if (id.startsWith("al-")) {
    const album = db.select().from(albums).where(eq(albums.id, id.slice(3))).get();
    let coverRef = album?.coverArt || null;
    let fallbackSongId: string | null = null;
    if (!coverRef && album) {
      // Web/online albums store artwork on their songs; fall back to the first
      // song-with-cover so direct al-<id> requests aren't blank.
      // 这里是全链路封面的**唯一解析终点**:所有只给出 al-<id> 的调用方(专辑详情
      // 头部、曲目行、歌单曲目、播放历史)最终都在此取图,因此任何回退策略只需改
      // 这一处即可全站生效。空串 cover_art 必须排除,否则会选中拿不到文件的行。
      const song = db.select({ id: songs.id, coverArt: songs.coverArt }).from(songs)
        .where(and(eq(songs.albumId, album.id), isNotNull(songs.coverArt), ne(songs.coverArt, "")))
        .limit(1).get();
      coverRef = song?.coverArt || null;
      fallbackSongId = song?.id || null;
    }
    filePath = resolveCandidates(coverRef);
    // 2026-12-27:回退引用的封面文件已失效(DB 有值但磁盘不存在)时视为缺失,
    // 按需补封面并覆盖写回,避免 al- 请求永久停在占位图。
    if (!filePath && album && coverRef) {
      const candidate = (fallbackSongId
        ? db.select().from(songs).where(eq(songs.id, fallbackSongId)).get()
        : db.select().from(songs).where(eq(songs.albumId, album.id)).limit(1).get());
      if (candidate) {
        try {
          const ref = await fetchCoverForSong(candidate as any, false);
          if (ref) filePath = resolveCandidates(ref);
        } catch { /* ignore */ }
      }
    }
  } else if (id.startsWith("so-") || rawSongId) {
    const song = db.select().from(songs).where(eq(songs.id, id.startsWith("so-") ? id.slice(3) : rawSongId!)).get();
    let coverRef: string | null = null;
    if (song?.albumId) {
      // Prefer album cover; fall back to the song's own cover (web/online songs
      // cache their cover on the song row, not on the album).
      const album = db.select().from(albums).where(eq(albums.id, song.albumId)).get();
      coverRef = album?.coverArt || song.coverArt || null;
    } else coverRef = song?.coverArt || null;
    filePath = resolveCandidates(coverRef);
    // 按需补封面(A):so- 直接请求歌曲封面、本地无文件时(含 cover_art 非空但
    // 文件已失效的脏引用),经 coverProvider 插件拉取(独立选源 cover.providerId)。
    // 防风暴在 fetchCoverForSong 内(每首歌失败后短 TTL 不再自动重试)。
    if (!filePath && song) {
      try {
        const ref = await fetchCoverForSong(song as any, false);
        if (ref) filePath = resolveCandidates(ref);
      } catch { /* ignore */ }
    }
  } else if (id.startsWith("ar-")) {
    const artist = db.select().from(artists).where(eq(artists.id, id.slice(3))).get();
    if (artist) {
      // Prefer the scraped artist avatar (ar-<id>.jpg); fall back to the artist's first album cover
      let coverRef = artist.coverArt || null;
      if (!coverRef) {
        const firstAlbum = db.select().from(albums).where(eq(albums.artistId, artist.id)).get();
        coverRef = firstAlbum?.coverArt || null;
      }
      filePath = resolveCandidates(coverRef);
    }
  } else if (id.startsWith("pl-")) {
    // Playlist cover: logical id resolves to actor copy (sync ensure); physical copy id
    // requires owner (admin read-only audit allowed).
    const rawPlId = decodeURIComponent(id.slice(3));
    try {
      const u = c.get("user") as any;
      const isAdmin = !!(u?.isAdmin ?? u?.is_admin);
      const { isDeclaredLogicalPlaylist } = await import("../../services/smartShuffle/identity.js");
      const { parsePhysicalPlaylistId, ensureUserPlaylist, resolveUserPlaylistRead } = await import("../../services/smartShuffle/userPlaylists.js");
      const phys = parsePhysicalPlaylistId(rawPlId);
      if (phys) {
        if (u?.id && (phys.userId === u.id || isAdmin)) {
          const r = resolveUserPlaylistRead(rawPlId, phys.userId);
          if (r.ok && r.physicalId) {
            const cover = getPlaylistCover(r.physicalId);
            if (cover) filePath = resolveCoverFile(cover.file);
          }
        }
      } else if (isDeclaredLogicalPlaylist(rawPlId)) {
        if (u?.id) {
          const r = await ensureUserPlaylist(rawPlId, u.id, { requirePlayable: false });
          if (r.ok && r.physicalId) {
            const cover = getPlaylistCover(r.physicalId);
            if (cover) filePath = resolveCoverFile(cover.file);
          }
          if (!filePath) {
            // 生成中/停用缺失:回退快照封面(若有)。
            try {
              const { readSnapshot, coverRefFromItems } = await import("../../services/smartShuffle/snapshots.js");
              const snap = readSnapshot(rawPlId);
              const ref = snap ? coverRefFromItems(snap.items, null) : null;
              filePath = resolveCandidates(ref);
            } catch {
              /* ignore */
            }
          }
        }
      } else {
        const cover = getPlaylistCover(rawPlId);
        if (cover) filePath = resolveCoverFile(cover.file);
      }
    } catch {
      /* 解析失败走占位图 */
    }
  } else if (/^https?:\/\//i.test(id)) {
    // 远程封面直链(远程歌曲 / 远程歌单、专辑搜索结果的完整 http URL)在队列、播放器、
    // 详情页会经 getCoverArt 代理。浏览器直连会被部分平台防盗链拦截,后端代理取图稳定,
    // 且与本地封面走同一 <img> 渲染路径。失败静默回落到占位图。
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      // SSRF 防护:仅放行公网 http(s) 目标(回环/私网/链路本地/保留地址默认拦截,可经
      // COVER_PROXY_ALLOW_HOSTS / COVER_PROXY_ALLOW_PRIVATE 放行内网封面)。拦截与
      // 代理失败走同一占位图路径,不向调用方暴露内网目标的可达性。
      if (await isBlockedCoverProxyUrl(id)) {
        throw new Error("blocked cover proxy (SSRF guard)");
      }
      const up = await fetch(id, { signal: controller.signal, headers: { "User-Agent": "Mozilla/5.0" } });
      clearTimeout(timer);
      if (up.ok) {
        const ct = (up.headers.get("content-type") || "image/jpeg").split(";")[0].trim();
        const buf = Buffer.from(await up.arrayBuffer());
        if (buf.length > 100 && /^image\//i.test(ct)) {
          return new Response(new Uint8Array(buf), {
            headers: {
              "Content-Type": ct,
              "Cache-Control": "private, max-age=86400, stale-while-revalidate=604800",
            },
          });
        }
      }
    } catch { /* 代理失败 → 占位图 */ } finally { clearTimeout(timer); }
  } else {
    filePath = resolveCandidates(id);
  }

  if (filePath) {
    const out = await loadAndRenderCover(filePath, size, wantWebp);
    if (out) {
      const inm = c.req.header("If-None-Match");
      const headers: Record<string, string> = {
        "Content-Type": out.contentType,
        "Cache-Control": coverCacheControl,
        "ETag": out.etag,
        "Vary": "Accept",
      };
      // 端到端背压(ADR-4):回传渲染并发上限,饱和时附 Retry-After 退避提示,
      // 供具备请求头能力的调用方(Web XHR/fetch)对齐自身封面并发。
      Object.assign(headers, buildCoverPressureHeaders(getCoverPressure()));
      if (inm && inm === out.etag) {
        return new Response(null, { status: 304, headers });
      }
      return new Response(out.data as unknown as BodyInit, { headers });
    }
  }

  // Placeholder: no cache so the cover updates as soon as a real one is available
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300" viewBox="0 0 300 300"><rect fill="#1a1a2e" width="300" height="300"/><circle cx="150" cy="130" r="50" fill="#16213e"/><circle cx="150" cy="130" r="20" fill="#0f3460"/><rect x="135" y="160" width="30" height="60" rx="4" fill="#e94560" opacity="0.8"/></svg>`;
  return new Response(svg, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" } });
});

// ==================== Home 首页分区清单 ====================
// 数据驱动解耦:客户端首页不再写死分区,而是先拉本清单(有序 + visible)再逐区渲染。
// 各分区具体内容仍由对应接口独立提供(随机歌曲 / 最近更新 / 推荐 / 插件推荐 /
// 平台推荐),分区数据为空时客户端按内容自行隐藏,清单里的 visible 由服务端决定
// 是否开放该分区 —— 客户端与服务端完全解耦,增删分区、调整排序只在服务端发生。
// 客户端另有用户本地布局(手动排序 + 显隐)覆盖本清单顺序/可见性;客户端不显示
// 的分区不会拉取对应数据接口。客户端渲染层对推荐两模块做定序归一:固定
// 「平台推荐」(local-recommend,本地库随机歌单)在「插件推荐」(platform-recommend,
// 插件提供方)之前 —— 本清单 sortOrder 与该归一保持一致。
// 可见性判定以本模块可直接查询的库状态为依据:
//  - 随机歌曲/平台推荐(本地随机)/为你推荐/最近更新:依赖本地音库存在歌单(或歌曲);
//  - 插件推荐:依赖已从平台导入的歌单(sourceUrl 非空)。
restRoutes.get("/api/v1/home/sections", permMiddleware(PERM.LIBRARY_BROWSE), (c) => {
  const songCount = db.select({ n: sql<number>`count(*)` }).from(songs).where(eq(songs.kind, "music")).get()?.n ?? 0;
  // 首页分区统计排除插件托管用户副本(避免把每用户副本计入公共统计/泄漏规模)。
  const playlistCount = db.select({ n: sql<number>`count(*)` }).from(playlists)
    .where(sql`COALESCE(${playlists.pluginLogicalId}, '') = ''`).get()?.n ?? 0;
  const importedCount = db.select({ n: sql<number>`count(*)` }).from(playlists)
    .where(and(
      isNotNull(playlists.sourceUrl),
      sql`COALESCE(${playlists.pluginLogicalId}, '') = ''`,
    )).get()?.n ?? 0;
  // sortOrder 升序(数值越小越靠前),由服务端决定首页展示顺序。
  // 推荐模块新定位:「平台推荐」= local-recommend(本地库),"插件推荐" =
  // platform-recommend(插件提供方,原「平台推荐」),前者在前。
  const sections = [
    { key: "random-songs", title: "随机歌曲", sortOrder: 1, visible: songCount > 0 },
    { key: "recent-playlists", title: "最近更新的歌单", sortOrder: 2, visible: playlistCount > 0 },
    { key: "home-recommend", title: "为你推荐", sortOrder: 3, visible: playlistCount > 0 },
    { key: "local-recommend", title: "平台推荐", sortOrder: 4, visible: playlistCount > 0 },
    { key: "platform-recommend", title: "插件推荐", sortOrder: 5, visible: importedCount > 0 },
  ].sort((a, b) => a.sortOrder - b.sortOrder);
  return c.json(ok({ homeSections: { sections } }));
});

// libopensonic/MA uses use_views=True by default, appending .view to every endpoint.
// Register .view aliases for all routes so they respond identically.
// libopensonic/MA uses use_views=True, appending .view to endpoints, and POSTs form data.
// Register .view aliases AND POST variants for every GET route so MA/libopensonic can connect.
//
// **必须在 app.route("/rest", restRoutes) 之前跑**(见 src/index.ts 的调用点):
// Hono 的 route() 是把子路由**快照复制**进父路由表,复制之后子应用新增的路由父应用
// 看不到。这个函数原先只在模块末尾自我调用一次,装配顺序一变(或循环 import 让父模块
// 先跑到 route())时,别名就没进父表 —— 线上表现是 `/rest/getAlbumList2.view` 404,
// 而隔离装配(测试)里同样的路由是通的。改成导出的幂等函数,由装配方在挂载前显式调用,
// 顺序就不再依赖模块求值时点。重复注册同一 method+path 在 Hono 里是覆盖,无副作用。
export function registerRestViewAliases(): void {
  const seen = new Set<string>();
  for (const route of (restRoutes as any).routes) {
    if (!route.path || route.path === "/*" || route.path.includes(":")) continue;
    const key = `${route.method} ${route.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (route.path.endsWith(".view")) continue;
    const method = route.method as string;
    const handler = route.handler;
    const variants: string[] = [route.path];
    if (!route.path.endsWith(".view")) variants.push(route.path + ".view");
    for (const p of variants) {
      if (method === "ALL") {
        restRoutes.all(p, handler);
      } else {
        const m = method.toLowerCase();
        restRoutes.on(m as any, p, handler);
        if (m === "get") restRoutes.post(p, handler);
      }
    }
  }
}

// 兼容只 import restRoutes 的装配(测试/独立挂载):无人显式调用时仍自动生效。
registerRestViewAliases();
