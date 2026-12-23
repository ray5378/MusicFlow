// ==================== Online source routes ====================
//
// Backing endpoints for the built-in "go-music-dl" source plugin:
//   POST /v1/online/:providerId/test   — connectivity check (admin)
//   POST /v1/online/:providerId/search — aggregated online search
//   POST /v1/online/:providerId/import — persist search results as online DB songs
//
// All routes are under /rest/api (mounted in api/index.ts), so they inherit
// the /rest/api/* auth middleware; admin-only ones add adminMiddleware.

import { Hono } from "hono";
import { adminMiddleware } from "../../middleware/auth.js";
import { permMiddleware } from "../../middleware/auth.js";
import { PERM } from "../../services/access.js";
import { db, sqlite } from "../../db/index.js";
import { playlistSongs, playlists } from "../../db/schema.js";
import { eq } from "drizzle-orm";
import { getConfiguredProvider, getOnlineProvider, getSourcePluginConfig, OnlineSongResult } from "../../services/source/online/index.js";
import { importOnlineSongs } from "../../services/source/online/service.js";
import { matchUnmatchedPlaylistEntries, matchToOnlineSong, crossVerifySongs } from "../../services/source/online/match.js";
import { buildMatchCandidates } from "../../services/plugin/shared.js";
import { importRecommendPlaylist, isDailyRecommendPlaylist, findRecommendPlaylist } from "../../services/source/online/recommendImport.js";
import { touch } from "../../services/memory/reclaim.js";
import { runSearchWithFallback } from "../../services/source/online/searchFallback.js";
import { isStreamSourceAllowed, resolveAllowedStreamSourceId } from "../../services/source/online/streamSourcePriority.js";
import { getPluginManifest, getEnabledByCapability } from "../../plugins/registry.js";
import { runPluginJob } from "../../services/plugin/jobRunner.js";
import { runBatchJob } from "../../batch/runner.js";
import { translate } from "../../i18n.js";
import { apiError, apiErrorStatus, BusinessErrorCode } from "./shared.js";
import { createLogger } from "../../utils/logger.js";
import { resolvePlaylistForActor } from "../../services/smartShuffle/userPlaylists.js";
import { enqueueAutoMatchJob } from "../../services/smartShuffle/autoMatchQueue.js";

const decodeOnlinePlaylistId = (raw: string): string => {
  try {
    return decodeURIComponent(String(raw || ""));
  } catch {
    return String(raw || "");
  }
};

const log = createLogger("ONLINE");

export const onlineRoutes = new Hono();

// 批量在线适配任务(一键适配所有含未匹配条目的歌单)。后台串行逐个歌单,
// 每个歌单内部沿用 MATCH_CONCURRENCY 并发控制;状态存内存,TTL 同 matchJobs。
const batchMatchJobs = new Map<string, { status: string; startedAt: string; finishedAt?: string; total: number; done: number; current: string; results: any[]; error: string | null }>();

// 「同步所有平台」聚合任务状态(路径 A 推荐歌单重导;插件任务状态在 jobRunner)。
const syncAllState = new Map<string, { running: boolean; startedAt: string; finishedAt?: string; result: any; error: string | null }>();

// Background match jobs (large playlists). In-memory like scanJobs in api/index.ts.
const matchJobs = new Map<string, { status: string; playlistId: string; startedAt: string; finishedAt?: string; progress: { done: number; total: number }; result: any; error: string | null }>();
const INLINE_MATCH_LIMIT = 30;

// 完成/失败后的 job 保留 30 min 供前端轮询取结果,超时后清理防 Map 慢增长
// (参照 services/lyrics.ts 的 lrcCacheSweep 模式;running 中的 job 不清理)。
// batchMatchJobs(results 数组按歌单累积)与 syncAllState 同用这套 TTL 清扫。
const MATCH_JOB_TTL_MS = 30 * 60 * 1000;
const matchJobsSweep = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of matchJobs) {
    if (!v.finishedAt) continue;
    if (now - Date.parse(v.finishedAt) >= MATCH_JOB_TTL_MS) matchJobs.delete(k);
  }
  for (const [k, v] of batchMatchJobs) {
    if (!v.finishedAt) continue;
    if (now - Date.parse(v.finishedAt) >= MATCH_JOB_TTL_MS) batchMatchJobs.delete(k);
  }
  for (const [k, v] of syncAllState) {
    if (!v.finishedAt) continue;
    if (now - Date.parse(v.finishedAt) >= MATCH_JOB_TTL_MS) syncAllState.delete(k);
  }
}, 5 * 60 * 1000);
(matchJobsSweep as any).unref?.();

// Connectivity test for an admin-configured provider instance.
onlineRoutes.post("/v1/online/:providerId/test", adminMiddleware, async (c) => {
  const providerId = c.req.param("providerId");
  if (!providerId) return c.json({ ...apiError(BusinessErrorCode.INVALID_PARAM, "errors.online.providerIdRequired") }, apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  const provider = getOnlineProvider(providerId);
  if (!provider) return c.json({ ...apiError(BusinessErrorCode.NOT_FOUND, "errors.online.unknownProvider", { providerId }) }, apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  const config = getSourcePluginConfig(providerId);
  if (!config) return c.json({ ...apiError(BusinessErrorCode.CONFLICT, "errors.online.notConfigured") }, apiErrorStatus(BusinessErrorCode.CONFLICT));
  const result = await provider.test(config);
  return c.json({ success: result.success, message: result.message });
});

// Aggregate online search across the configured go-music-dl instance.
// Body: { q: string, sources?: string[] } -> { songs: OnlineSongResult[] }
onlineRoutes.post("/v1/online/:providerId/search", permMiddleware(PERM.LIBRARY_SEARCH), async (c) => {
  const providerId = c.req.param("providerId");
  if (!providerId) return c.json({ ...apiError(BusinessErrorCode.INVALID_PARAM, "errors.online.providerIdRequired") }, apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  const configured = getConfiguredProvider(providerId);
  if (!configured) return c.json({ ...apiError(BusinessErrorCode.CONFLICT, "errors.online.notConfigured") }, apiErrorStatus(BusinessErrorCode.CONFLICT));
  const body = await c.req.json().catch(() => ({}));
  const q = String(body.q || "").trim();
  if (!q) return c.json({ ...apiError(BusinessErrorCode.INVALID_PARAM, "errors.search.queryRequired") }, apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  const sources = Array.isArray(body.sources) ? body.sources.map(String) : undefined;
  try {
    // 搜索兜底(core-search-fallback):主插件空/报错时自动改用其它已启用源插件再试,
    // 命中时带 fallbackFrom(结果来自哪个插件)与 trace(逐插件回退轨迹)一并返回。
    const outcome = await runSearchWithFallback(providerId, { query: q, sources });
    // 契约(坑 3 裁决):只有**兜底真捞回结果**才返 200。主插件抛错、兜底也没捞回来时,
    // 上游错误不许被吞成「无结果」—— 仍回 502/UPSTREAM_ERROR(与 catch 分支同形,只走业务码,
    // 不透传上游原文)。主插件空结果(非抛错)且兜底耗尽是「真的没有」,走下面 200 + message。
    if (outcome.upstreamError) {
      log.error(`[ONLINE] search 兜底未捞回,上游错误: ${outcome.upstreamError}`);
      return c.json(
        { ...apiError(BusinessErrorCode.UPSTREAM_ERROR, "errors.search.failed") },
        apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR),
      );
    }
    // 平台 → 展示名 映射由插件 manifest 声明(platformLabels),核心不写死平台词典。
    // 兜底命中时改用平台映射取自**结果来自的**那个插件(与 songs 同插件才对得上)。
    const fromPlugin = outcome.fallbackFrom || providerId;
    // streamUrl 直链预取必须用「实际产出结果的」那个插件:主插件没答上、由兜底插件
    // 捞回时(fallbackFrom 非空),结果与 configured(URL 里的主插件)根本不是同一家,
    // 拿主插件的 streamUrl 既取错源,也会在检索型插件(如 apple-music,只声明 search
    // 没声明 streamUrl)上直接 TypeError → 整个搜索 502(240 真机实测的根因)。
    const fromConfigured = fromPlugin === providerId ? configured : getConfiguredProvider(fromPlugin) || configured;
    const platformLabels = getPluginManifest(fromPlugin)?.platformLabels || {};
    // 插件可能软失败(如 lx-source 全部音源回退后返回 {empty:true,message,trace} 而无 songs),
    // 这里防御: songs 非数组按 0 结果返回, 插件的 message(失败原因/回退轨迹)透传给前端。
    const rawSongs = Array.isArray(outcome.songs) ? outcome.songs : [];
    const songs = rawSongs.map((s: any) => ({
      ...s,
      platformLabel: platformLabels[s.source] || s.source,
      // 检索型插件可以不声明 streamUrl(留空 → 播放层走核心换源兜底),与
      // service.ts 导入落库处的防御写法同一口径,绝不能让映射行炸掉整个搜索。
      streamUrl:
        typeof fromConfigured.provider.streamUrl === "function"
          ? fromConfigured.provider.streamUrl(fromConfigured.config, s)
          : "",
    }));
    const msg = outcome.message || (outcome.raw && typeof outcome.raw.message === "string" ? outcome.raw.message : undefined);
    return c.json({
      success: true,
      total: songs.length,
      songs,
      message: msg,
      // 兜底可观测:fallbackFrom = 结果实际来自的插件(空串 = 主插件自己答的),
      // trace = 逐插件回退轨迹(形如 ["netease(空结果)", "lx-source(403)"])。
      fallbackFrom: outcome.fallbackFrom,
      trace: outcome.trace,
      transient: outcome.transient,
    });
  } catch (e: any) {
    log.error(`[ONLINE] search 失败: ${e?.message || e}`);
    return c.json({ ...apiError(BusinessErrorCode.UPSTREAM_ERROR, "errors.search.failed") }, apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR));
  }
});

// Auto-match a playlist's "曲库中未找到" tracks through the online source.
// For each unmatched entry: search go-music-dl, import best hit as an online
// DB song, and link it back so the track becomes playable.
// Body: { playlistId: string }
//
// For large playlists this runs as a background job:
//   POST  .../match-playlist -> { success, started, jobId, total, running }
//   GET   .../match-playlist/status?jobId=  -> { status, progress, result?, error? }
onlineRoutes.post("/v1/online/:providerId/match-playlist", permMiddleware(PERM.PLAYLIST_IMPORT), async (c) => {
  let providerId = c.req.param("providerId");
  if (!providerId) return c.json({ ...apiError(BusinessErrorCode.INVALID_PARAM, "errors.online.providerIdRequired") }, apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  if (!isStreamSourceAllowed(providerId)) {
    const fallbackId = resolveAllowedStreamSourceId(providerId, getEnabledByCapability("search").map((p) => p.manifest.id));
    if (!fallbackId) return c.json({ ...apiError(BusinessErrorCode.CONFLICT, "errors.online.notConfigured") }, apiErrorStatus(BusinessErrorCode.CONFLICT));
    providerId = fallbackId;
  }
  const configured = getConfiguredProvider(providerId);
  if (!configured) return c.json({ ...apiError(BusinessErrorCode.CONFLICT, "errors.online.notConfigured") }, apiErrorStatus(BusinessErrorCode.CONFLICT));

  const user = c.get("user");
  const body = await c.req.json().catch(() => ({}));
  const rawId = typeof body.playlistId === "string" ? decodeOnlinePlaylistId(body.playlistId) : null;
  if (!rawId) return c.json({ ...apiError(BusinessErrorCode.INVALID_PARAM, "errors.playlist.idRequired") }, apiErrorStatus(BusinessErrorCode.INVALID_PARAM));

  // 统一 resolver:逻辑 id 按 actor 确保本人副本;普通歌单/物理 id 校验可见性。
  const resolved = await resolvePlaylistForActor(rawId, user?.id ?? null, { allowAdminRead: !!user?.isAdmin });
  const pl = resolved.ok ? resolved.row : null;
  if (!pl) return c.json({ ...apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound") }, apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  if (!pl.isPublic && pl.ownerId !== user?.id && !user?.isAdmin && !pl.sourceUrl) {
    return c.json({ ...apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound") }, apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  }
  const playlistId = pl.id as string;
  const outId = (pl.pluginLogicalId as string) || playlistId;

  // 2026-12-22: 只做 COUNT(*)，不再把整张歌单条目拉进主进程过滤。
  const entryCount = Number((sqlite.prepare(`
    SELECT COUNT(*) AS n FROM playlist_songs
    WHERE playlist_id = ? AND playable = 0 AND song_id IS NULL
      AND external_title IS NOT NULL AND trim(external_title) != ''
  `).get(playlistId) as { n?: number } | undefined)?.n) || 0;
  if (entryCount === 0) return c.json({ success: true, total: 0, matched: 0, noMatch: 0, error: 0, results: [], alreadyMatched: true });

  // 插件托管副本不直接走在线匹配/批量子进程:写待匹配队列,由主进程 worker 按物理 id 消费。
  if (pl.pluginLogicalId) {
    enqueueAutoMatchJob(playlistId, { priority: 10, matchProvider: providerId });
    return c.json({ success: true, started: true, queued: true, total: entryCount, matched: 0, noMatch: 0, error: 0, playlistId: outId });
  }

  // Small playlists match inline; large ones run in the background for the UI.
  if (entryCount <= INLINE_MATCH_LIMIT) {
    try {
      const result = await matchUnmatchedPlaylistEntries(providerId, configured.config, configured.provider, playlistId);
      return c.json({ success: true, jobId: null, ...result });
    } catch (e: any) {
      log.error(`[ONLINE] match-playlist 内联匹配失败: ${e?.message || e}`);
      return c.json({ ...apiError(BusinessErrorCode.UPSTREAM_ERROR, "errors.online.matchFailed") }, apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR));
    }
  }

  const jobId = `match-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  matchJobs.set(jobId, { status: "running", playlistId, startedAt: new Date().toISOString(), progress: { done: 0, total: entryCount }, result: null, error: null });
  (async () => {
    // 匹配在一次性批量子进程里执行(方案3);进度经 IPC 转发,全局批量闸由
    // runBatchJob 持有(FIFO 排队),这里不再重复取锁。
    try {
      const { result } = await runBatchJob("match-playlist", { providerId, playlistId }, {
        onProgress: (p) => { const j = matchJobs.get(jobId); if (j && p) j.progress = { done: p.done, total: p.total }; },
      });
      matchJobs.set(jobId, { status: "completed", playlistId, startedAt: matchJobs.get(jobId)!.startedAt, finishedAt: new Date().toISOString(), progress: { done: entryCount, total: entryCount }, result, error: null });
    } catch (e: any) {
      log.error(`[ONLINE] match-playlist 后台任务失败 ${jobId}: ${e?.message || e}`);
      matchJobs.set(jobId, { status: "failed", playlistId, startedAt: matchJobs.get(jobId)!.startedAt, finishedAt: new Date().toISOString(), progress: matchJobs.get(jobId)!.progress, result: null, error: translate("errors.online.matchFailed") });
    }
  })();
  return c.json({ success: true, jobId, running: true, playlistId: outId, progress: { done: 0, total: entryCount } });
});

// Poll status of a background match job.
onlineRoutes.get("/v1/online/:providerId/match-playlist/status", permMiddleware(PERM.PLAYLIST_IMPORT), (c) => {
  const jobId = c.req.query("jobId");
  if (!jobId) return c.json({ ...apiError(BusinessErrorCode.INVALID_PARAM, "errors.task.jobIdRequired") }, apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  const job = matchJobs.get(jobId);
  if (!job) return c.json({ ...apiError(BusinessErrorCode.NOT_FOUND, "errors.task.notFound") }, apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  return c.json({ success: true, status: job.status, startedAt: job.startedAt, finishedAt: job.finishedAt, progress: job.progress, result: job.result, error: job.error });
});

// 批量在线适配:对「所有含未匹配(外部占位)条目的歌单」启动后台串行匹配。
// 只处理有占位条目的歌单(不空转);每个歌单内部沿用 MATCH_CONCURRENCY 并发控制。
//   POST /v1/online/:providerId/match-playlists -> { success, started, batchId, total, alreadyMatched }
//   GET  /v1/online/:providerId/match-playlists/status?batchId= -> { status, total, done, current, results, error }
onlineRoutes.post("/v1/online/:providerId/match-playlists", permMiddleware(PERM.PLAYLIST_IMPORT), async (c) => {
  let providerId = c.req.param("providerId");
  if (!providerId) return c.json({ ...apiError(BusinessErrorCode.INVALID_PARAM, "errors.online.providerIdRequired") }, apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  if (!isStreamSourceAllowed(providerId)) {
    const fallbackId = resolveAllowedStreamSourceId(providerId, getEnabledByCapability("search").map((p) => p.manifest.id));
    if (!fallbackId) return c.json({ ...apiError(BusinessErrorCode.CONFLICT, "errors.online.notConfigured") }, apiErrorStatus(BusinessErrorCode.CONFLICT));
    providerId = fallbackId;
  }
  const configured = getConfiguredProvider(providerId);
  if (!configured) return c.json({ ...apiError(BusinessErrorCode.CONFLICT, "errors.online.notConfigured") }, apiErrorStatus(BusinessErrorCode.CONFLICT));

  // 收集当前用户可见、非插件副本、且含未匹配条目的歌单(entryCount > 0)。
  // 插件托管副本一律走 plugin_auto_match_jobs(不在此批量直打在线源)。
  // 单条 GROUP BY 聚合替代「每歌单全量扫描」的 N+1 查询。
  const user = c.get("user");
  // 2026-12-22: 只投影筛选需要的列，不把歌单完整行（含封面等字段）全部加载进内存。
  const all = db.select({
    id: playlists.id,
    name: playlists.name,
    ownerId: playlists.ownerId,
    isPublic: playlists.isPublic,
    pluginLogicalId: playlists.pluginLogicalId,
    sourceUrl: playlists.sourceUrl,
  }).from(playlists).all().filter((p) =>
    !p.pluginLogicalId &&
    (p.isPublic || p.ownerId === user?.id || user?.isAdmin || !!p.sourceUrl),
  );
  const allById = new Map(all.map((p) => [p.id, p]));
  const targets: { id: string; name: string; count: number }[] = [];
  const counts = sqlite.prepare(`
    SELECT playlist_id AS id, COUNT(*) AS count
    FROM playlist_songs
    WHERE playable = 0 AND song_id IS NULL
      AND external_title IS NOT NULL AND trim(external_title) != ''
    GROUP BY playlist_id
  `).all() as { id: string; count: number }[];
  for (const r of counts) {
    const pl = allById.get(r.id);
    if (!pl) continue;
    targets.push({ id: pl.id, name: pl.name || pl.id, count: Number(r.count) });
  }
  if (targets.length === 0) return c.json({ success: true, started: false, total: 0, alreadyMatched: true });

  const batchId = `batch-match-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const job = { status: "running", startedAt: new Date().toISOString(), finishedAt: undefined as string | undefined, total: targets.length, done: 0, current: "", results: [] as any[], error: null as string | null };
  batchMatchJobs.set(batchId, job);
  (async () => {
    // 批量匹配在一次性批量子进程里执行(方案3);进度经 IPC 转发,全局批量闸由
    // runBatchJob 持有(整个批量适配作为一个批量任务参与全局互斥)。
    try {
      const { result } = await runBatchJob("match-playlists", { providerId, playlistIds: targets.map((t) => t.id) }, {
        onProgress: (p) => { if (p) Object.assign(job, { done: p.done, total: p.total, current: p.current || "" }); },
      });
      job.results = Array.isArray(result?.results) ? result.results : [];
      Object.assign(job, { status: "completed", done: result?.done ?? job.total, finishedAt: new Date().toISOString() });
    } catch (e: any) {
      log.error(`[ONLINE] match-playlists 批量任务失败: ${e?.message || e}`);
      job.error = translate("errors.online.matchFailed");
      Object.assign(job, { status: "failed", finishedAt: new Date().toISOString() });
    }
  })();
  return c.json({ success: true, started: true, batchId, total: targets.length });
});

onlineRoutes.get("/v1/online/:providerId/match-playlists/status", permMiddleware(PERM.PLAYLIST_IMPORT), (c) => {
  const batchId = c.req.query("batchId");
  if (!batchId) return c.json({ ...apiError(BusinessErrorCode.INVALID_PARAM, "errors.task.batchIdRequired") }, apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  const job = batchMatchJobs.get(batchId);
  if (!job) return c.json({ ...apiError(BusinessErrorCode.NOT_FOUND, "errors.task.notFound") }, apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  return c.json({ success: true, status: job.status, startedAt: job.startedAt, finishedAt: job.finishedAt, total: job.total, done: job.done, current: job.current, results: job.results, error: job.error });
});

// Auto-match a single unmatched playlist entry before playing it.
// Body: { entryId }
onlineRoutes.post("/v1/online/:providerId/match-track", permMiddleware(PERM.PLAYLIST_IMPORT), async (c) => {
  let providerId = c.req.param("providerId");
  if (!providerId) return c.json({ ...apiError(BusinessErrorCode.INVALID_PARAM, "errors.online.providerIdRequired") }, apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  if (!isStreamSourceAllowed(providerId)) {
    const fallbackId = resolveAllowedStreamSourceId(providerId, getEnabledByCapability("search").map((p) => p.manifest.id));
    if (!fallbackId) return c.json({ ...apiError(BusinessErrorCode.CONFLICT, "errors.online.notConfigured") }, apiErrorStatus(BusinessErrorCode.CONFLICT));
    providerId = fallbackId;
  }
  const configured = getConfiguredProvider(providerId);
  if (!configured) return c.json({ ...apiError(BusinessErrorCode.CONFLICT, "errors.online.notConfigured") }, apiErrorStatus(BusinessErrorCode.CONFLICT));

  const body = await c.req.json().catch(() => ({}));
  const entryId = Number(body.entryId);
  if (!Number.isInteger(entryId) || entryId <= 0) return c.json({ ...apiError(BusinessErrorCode.INVALID_PARAM, "errors.online.entryIdRequired") }, apiErrorStatus(BusinessErrorCode.INVALID_PARAM));

  const entry = db.select().from(playlistSongs).where(eq(playlistSongs.id, entryId)).get();
  if (!entry) return c.json({ ...apiError(BusinessErrorCode.NOT_FOUND, "errors.online.entryNotFound") }, apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  if (entry.playable && entry.songId) return c.json({ success: true, alreadyPlayable: true });

  try {
    const candidates = await buildMatchCandidates(providerId, configured.config, configured.provider);
    if (candidates.length > 1) log.info(`[ONLINE] match-track: ${entryId} 匹配候选链 ${candidates.map((c) => c.providerId).join(" -> ")}`);
    const result = await matchToOnlineSong(providerId, configured.config, configured.provider, entry.playlistId, {
      entryId,
      title: entry.externalTitle || "",
      artist: entry.externalArtist || "",
      album: entry.externalAlbum || undefined,
      duration: entry.externalDuration || undefined,
    }, candidates);
    return c.json({ success: result.status === "matched", ...result });
  } catch (e: any) {
    log.error(`[ONLINE] match-track 失败: ${e?.message || e}`);
    return c.json({ ...apiError(BusinessErrorCode.UPSTREAM_ERROR, "errors.online.matchFailed") }, apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR));
  }
});

// Convenience count of unmatched entries in a playlist.
// GET /v1/online/:providerId/unmatched?playlistId=
onlineRoutes.get("/v1/online/:providerId/unmatched", permMiddleware(PERM.PLAYLIST_IMPORT), async (c) => {
  const providerId = c.req.param("providerId");
  const rawPlaylistId = c.req.query("playlistId");
  if (!providerId || !rawPlaylistId) return c.json({ ...apiError(BusinessErrorCode.INVALID_PARAM, "errors.common.paramsRequired") }, apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  const user = c.get("user");
  const resolved = await resolvePlaylistForActor(decodeOnlinePlaylistId(rawPlaylistId), user?.id ?? null, { allowAdminRead: !!user?.isAdmin });
  const pl = resolved.ok ? resolved.row : null;
  if (!pl) return c.json({ ...apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound") }, apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  if (!pl.isPublic && pl.ownerId !== user?.id && !user?.isAdmin && !pl.sourceUrl) {
    return c.json({ ...apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound") }, apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  }
  // 插件托管副本不暴露未匹配条目:副本匹配走 plugin_auto_match_jobs,不走 online 旁路。
  if (pl.pluginLogicalId) {
    return c.json({ ...apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound") }, apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  }
  const playlistId = pl.id as string;
  try {
    // 2026-12-22: SQL 直接过滤 + 只投影需要的列；count 走 COUNT(*)，避免整歌单加载。
    const total = Number((sqlite.prepare(`
      SELECT COUNT(*) AS n FROM playlist_songs
      WHERE playlist_id = ? AND playable = 0 AND song_id IS NULL
        AND external_title IS NOT NULL AND trim(external_title) != ''
    `).get(playlistId) as { n?: number } | undefined)?.n) || 0;
    // 兼容旧调用：默认返回全部未匹配条目；可选 limit/offset 分页（limit 上限 5000）。
    const rawLimit = parseInt(c.req.query("limit") || "", 10);
    const rawOffset = parseInt(c.req.query("offset") || "", 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(5000, rawLimit) : 0;
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0;
    const entries = limit > 0
      ? sqlite.prepare(`
          SELECT id, external_title AS title, external_artist AS artist, external_album AS album, external_duration AS duration
          FROM playlist_songs
          WHERE playlist_id = ? AND playable = 0 AND song_id IS NULL
            AND external_title IS NOT NULL AND trim(external_title) != ''
          ORDER BY rowid LIMIT ? OFFSET ?
        `).all(playlistId, limit, offset)
      : sqlite.prepare(`
          SELECT id, external_title AS title, external_artist AS artist, external_album AS album, external_duration AS duration
          FROM playlist_songs
          WHERE playlist_id = ? AND playable = 0 AND song_id IS NULL
            AND external_title IS NOT NULL AND trim(external_title) != ''
          ORDER BY rowid
        `).all(playlistId);
    return c.json({ success: true, count: total, entries });
  } catch (e: any) {
    log.error(`[ONLINE] unmatched 查询失败: ${e?.message || e}`);
    return c.json({ ...apiError(BusinessErrorCode.UPSTREAM_ERROR, "errors.search.queryFailed") }, apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR));
  }
});
// Body: { songs: OnlineSongResult[], playlistId?: string, verified?: boolean }
// Returns per-song DB ids (deduped rows are reported too).
// 导入命中门禁: songs 若来自用户亲选的搜索结果(verified=true)直接入库;
// 否则(上游歌单条目等)逐首搜索交叉比对,全命中才导,拒导的不落库。
onlineRoutes.post("/v1/online/:providerId/import", permMiddleware(PERM.PLAYLIST_IMPORT), async (c) => {
  const providerId = c.req.param("providerId");
  if (!providerId) return c.json({ ...apiError(BusinessErrorCode.INVALID_PARAM, "errors.online.providerIdRequired") }, apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  if (!getSourcePluginConfig(providerId)) return c.json({ ...apiError(BusinessErrorCode.CONFLICT, "errors.online.notConfigured") }, apiErrorStatus(BusinessErrorCode.CONFLICT));
  const user = c.get("user");
  const body = await c.req.json().catch(() => ({}));
  const songList: OnlineSongResult[] = Array.isArray(body.songs) ? body.songs : null;
  if (!songList || songList.length === 0) return c.json({ ...apiError(BusinessErrorCode.INVALID_PARAM, "errors.import.noSongs") }, apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  const playlistId = typeof body.playlistId === "string" ? body.playlistId : undefined;
  try {
    let toImport = songList;
    let rejected = 0;
    // 库内已有的条目经 crossVerifySongs 短路(不搜索/不重导),直接复用旧行并回报。
    const localSongs: { id: string; title: string; fingerprint: string }[] = [];
    if (body.verified !== true) {
      const configured = getConfiguredProvider(providerId);
      if (!configured) return c.json({ ...apiError(BusinessErrorCode.CONFLICT, "errors.online.notConfigured") }, apiErrorStatus(BusinessErrorCode.CONFLICT));
      const r = await crossVerifySongs(providerId, configured.config, configured.provider, songList);
      toImport = r.verified;
      rejected = r.rejected;
      if (Array.isArray(r.libraryHits)) {
        r.libraryHits.forEach((sid, i) => {
          if (!sid) return;
          const s: any = songList[i];
          localSongs.push({ id: sid, title: String(s?.name || s?.title || ""), fingerprint: `${providerId}:${s?.source}:${s?.id}` });
        });
      }
      if (!toImport.length && !localSongs.length) {
        return c.json({ ...apiError(BusinessErrorCode.INVALID_PARAM, "errors.import.allRejected", { count: rejected }), rejected }, apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
      }
    }
    // verified=true 是用户亲选的搜索结果(SPEC 明文契约豁免)→ 显式 skip;
    // 否则上方已跑 crossVerifySongs → verified,避免入库时二次网络核实。
    const result = toImport.length
      ? await importOnlineSongs(providerId, toImport, { playlistId, userId: user?.id, gate: body.verified === true ? "skip" : "verified" })
      : { added: 0, deduped: 0, failed: 0, songs: [] as { id: string; title: string; fingerprint: string }[] };
    if (localSongs.length) {
      result.songs = [...result.songs, ...localSongs];
      result.deduped = (result.deduped || 0) + localSongs.length;
    }
    return c.json({ success: true, rejected, ...result });
  } catch (e: any) {
    log.error(`[ONLINE] import 失败: ${e?.message || e}`);
    return c.json({ ...apiError(BusinessErrorCode.INTERNAL, "errors.import.failed") }, apiErrorStatus(BusinessErrorCode.INTERNAL));
  }
});

// ==================== Daily-recommend playlists (按渠道查看各平台推荐) ====================

// Fetch go-music-dl's /music/recommend, grouped by channel (netease/qq/kugou/kuwo).
// GET /v1/online/:providerId/recommend
onlineRoutes.get("/v1/online/:providerId/recommend", permMiddleware(PERM.RECOMMEND_VIEW), async (c) => {
  const providerId = c.req.param("providerId");
  if (!providerId) return c.json({ ...apiError(BusinessErrorCode.INVALID_PARAM, "errors.online.providerIdRequired") }, apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  const configured = getConfiguredProvider(providerId);
  if (!configured || !configured.provider.recommend) return c.json({ ...apiError(BusinessErrorCode.INVALID_PARAM, "errors.online.noRecommend") }, apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  try {
    const result = await configured.provider.recommend(configured.config);
    // Annotate each playlist with whether it's already imported locally.
    for (const ch of result.channels) {
      for (const pl of ch.playlists) {
        pl["imported"] = !!findRecommendPlaylist(pl.id);
      }
    }
    return c.json({ success: true, ...result });
  } catch (e: any) {
    log.error(`[ONLINE] recommend 获取失败: ${e?.message || e}`);
    return c.json({ ...apiError(BusinessErrorCode.UPSTREAM_ERROR, "errors.online.fetchRecommendFailed") }, apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR));
  }
});

// List local daily-recommend playlists that were imported from the provider.
// GET /v1/online/:providerId/recommend/local
onlineRoutes.get("/v1/online/:providerId/recommend/local", permMiddleware(PERM.RECOMMEND_VIEW), (c) => {
  const all = db.select().from(playlists).all();
  const list = all.filter((p) => isDailyRecommendPlaylist(p)).map((p) => ({
    id: p.id, name: p.name, source: p.sourcePlatform || "", imported: true, coverArt: p.coverArt ? `pl-${p.id}` : null, songCount: p.songCount || 0,
    _remoteId: p.externalId || "",
  }));
  return c.json({ success: true, playlists: list });
});

// Import (or full-replace) one recommended playlist into a local playlist.
// POST /v1/online/:providerId/recommend/import { source, id, name, cover, creator, trackCount }
onlineRoutes.post("/v1/online/:providerId/recommend/import", permMiddleware(PERM.RECOMMEND_VIEW), async (c) => {
  const providerId = c.req.param("providerId");
  if (!providerId) return c.json({ ...apiError(BusinessErrorCode.INVALID_PARAM, "errors.online.providerIdRequired") }, apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  const configured = getConfiguredProvider(providerId);
  if (!configured?.provider.playlistSongs) return c.json({ ...apiError(BusinessErrorCode.CONFLICT, "errors.online.notConfigured") }, apiErrorStatus(BusinessErrorCode.CONFLICT));
  const user = c.get("user");
  const body = await c.req.json().catch(() => ({}));
  if (!body.source || !body.id) return c.json({ ...apiError(BusinessErrorCode.INVALID_PARAM, "errors.online.recommendRefRequired") }, apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  const info = { id: String(body.id), source: String(body.source), name: String(body.name || ""), creator: String(body.creator || ""), cover: String(body.cover || ""), trackCount: String(body.trackCount || ""), link: String(body.link || "") };
  try {
    const result = await importRecommendPlaylist(providerId, info, { userId: user?.id });
    return c.json(result);
  } catch (e: any) {
    // 沙箱限制错误透传 sandboxCode/hint,前端可展示「错误码 + 说明 + 修复提示」;
    // 内部异常原文只进日志(脱敏),响应回落稳定文案 + 业务错误码 + 正确 HTTP 状态码。
    log.error(`[ONLINE] recommend/import 失败: ${e?.message || e}`);
    return c.json({
      ...apiError(BusinessErrorCode.UPSTREAM_ERROR, "errors.online.importRecommendFailed"),
      sandboxCode: e?.sandboxCode,
      hint: e?.hint,
    }, apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR));
  }
});

// Re-import all locally-imported daily-recommend playlists (full-replace each).
// 聚合「同步所有平台」:
//   ① 路径 A 公开推荐歌单全量重导(后台执行,状态可查);
//   ② 所有 recommendPlaylist 能力插件(go-music-dl 私人歌单 / listenbrainz 推荐)
//      经 jobRunner 异步 runDailyJob(force)——per-plugin 串行锁自动防撞车。
// 立即返回(不阻塞 HTTP),前端轮询各任务状态:
//   GET /v1/online/:providerId/recommend/sync-all/status(路径 A)
//   GET /v1/plugins/:id/job(各插件)
// POST /v1/online/:providerId/recommend/sync-all
onlineRoutes.post("/v1/online/:providerId/recommend/sync-all", permMiddleware(PERM.RECOMMEND_VIEW), async (c) => {
  touch(); // 标记活动:聚合同步所有平台
  const providerId = c.req.param("providerId");
  if (!providerId) return c.json({ ...apiError(BusinessErrorCode.INVALID_PARAM, "errors.online.providerIdRequired") }, apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  const configured = getConfiguredProvider(providerId);
  if (!configured) return c.json({ ...apiError(BusinessErrorCode.CONFLICT, "errors.online.notConfigured") }, apiErrorStatus(BusinessErrorCode.CONFLICT));

  // ① 路径 A 推荐歌单重导(后台,状态存 syncAllState)。
  const existing = syncAllState.get(providerId);
  if (existing?.running) return c.json({ ...apiError(BusinessErrorCode.BUSY, "errors.online.syncBusy") }, apiErrorStatus(BusinessErrorCode.BUSY));
  const state = { running: true, startedAt: new Date().toISOString(), finishedAt: undefined as string | undefined, result: null as any, error: null as string | null };
  syncAllState.set(providerId, state);
  (async () => {
    // 路径 A 在一次性批量子进程里执行(方案3),全局批量闸由 runBatchJob 持有。
    try {
      const { result } = await runBatchJob("recommend-sync-all", { providerId, userId: c.get("user")?.id });
      Object.assign(state, { running: false, result, finishedAt: new Date().toISOString() });
    } catch (e: any) {
      log.error(`[ONLINE] recommend/sync-all 失败: ${e?.message || e}`);
      Object.assign(state, { running: false, error: translate("errors.online.syncAllFailed"), finishedAt: new Date().toISOString() });
    }
  })();

  // ② 所有 recommendPlaylist 插件 runDailyJob(force)(仅外置:内置 daily/local 是
  //    dailyPlaylist/localPlaylist 能力,不在此集合,不会误触发)。
  const tasks: { pluginId: string; started: boolean; alreadyRunning: boolean }[] = [];
  for (const { manifest } of getEnabledByCapability("recommendPlaylist")) {
    if (!manifest || !manifest.id) continue;
    const r = runPluginJob(manifest.id, "runDailyJob", { force: true });
    tasks.push({ pluginId: manifest.id, started: r.started, alreadyRunning: r.alreadyRunning });
  }

  return c.json({ success: true, started: true, pathA: { running: true }, tasks });
});

// 路径 A(公开推荐歌单重导)任务状态查询。
// GET /v1/online/:providerId/recommend/sync-all/status
onlineRoutes.get("/v1/online/:providerId/recommend/sync-all/status", permMiddleware(PERM.RECOMMEND_VIEW), (c) => {
  const providerId = c.req.param("providerId");
  const st = syncAllState.get(providerId || "");
  if (!st) return c.json({ ...apiError(BusinessErrorCode.NOT_FOUND, "errors.online.noSyncRecord") }, apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  return c.json({ success: true, running: st.running, startedAt: st.startedAt, finishedAt: st.finishedAt, result: st.result, error: st.error });
});

// Manually purge expired unreferenced web songs for a provider (admin).
// Honors the plugin's webSongsMode/webSongsRetentionDays config.
// POST /v1/online/:providerId/purge-web-songs
onlineRoutes.post("/v1/online/:providerId/purge-web-songs", adminMiddleware, async (c) => {
  const providerId = c.req.param("providerId");
  if (!providerId) return c.json({ ...apiError(BusinessErrorCode.INVALID_PARAM, "errors.online.providerIdRequired") }, apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  if (!getConfiguredProvider(providerId)) return c.json({ ...apiError(BusinessErrorCode.CONFLICT, "errors.online.notConfigured") }, apiErrorStatus(BusinessErrorCode.CONFLICT));
  try {
    // 清理在一次性批量子进程里执行(方案3);结果经 IPC 回传。
    const { result } = await runBatchJob("purge-web-songs", { providerId });
    return c.json({ success: true, ...result });
  } catch (e: any) {
    log.error(`[ONLINE] purge-web-songs 失败: ${e?.message || e}`);
    return c.json({ ...apiError(BusinessErrorCode.INTERNAL, "errors.online.purgeFailed") }, apiErrorStatus(BusinessErrorCode.INTERNAL));
  }
});
