// 自动生成 —— 由 index.ts 物理拆分而来（playlists 域，15 条路由；含阶段 4B 另存为）。
import type { Hono } from "hono";
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  BusinessErrorCode,
  NATIVE_APP,
  PERM,

  albums,
  and,
  apiError,
  apiErrorStatus,
  asc,
  attachGroupSources,
  clearPlaylistCoverCache,
  count,
  dailyRecommendTag,
  db,
  desc,
  eq,
  inArray,
  isDailyRecommendPlaylist,
  isFixedRecommendPlaylist,
  isImportedPlaylist,
  isNotNull,
  isNull,
  isPluginSyncPlaylist,
  like,
  log,

  or,
  permMiddleware,
  playlistFavorites,
  playlistSongs,
  playlists,
  resolveSongCover,
  resolvePlaylistFailure,
  runBatchJob,
  runPlaylistAutoMatch,
  serializeSongRow,
  songs,
  sql,
  startAsyncTask,
  syncApi,
  touch,
} from "./shared.js";
import { sqlite } from "../../db/index.js";
import { getDataDir } from "../../utils/env.js";
import { createLogger } from "../../utils/logger.js";
import { deletePlaylistCascade } from "../../services/playlistDelete.js";
import { notifyUserPlaylistRead, resolvePlaylistForActor } from "../../services/smartShuffle/userPlaylists.js";
import { isDeclaredLogicalPlaylist } from "../../services/smartShuffle/identity.js";

const playlistLog = createLogger("PLAYLIST");
const matchLog = createLogger("AUTO-MATCH");

// 原生歌单导入上传限制：原始文件流式落盘上限 1GB（防磁盘写满）；
// 旧 JSON 包装体（{native: object}）需在主进程解析，限制 8MB，避免主进程堆随文件增长。
const NATIVE_UPLOAD_MAX_BYTES = 1024 * 1024 * 1024;
const LEGACY_NATIVE_JSON_MAX_BYTES = 8 * 1024 * 1024;
const NATIVE_UPLOAD_FILE_RE = /^native-\d+-[a-z0-9]+\.json$/;

function nativeUploadDir(): string {
  return path.join(getDataDir(), "tmp", "playlist-imports");
}

function makeNativeUploadPath(): string {
  return path.join(nativeUploadDir(), `native-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
}

/** 清掉超过 24h 的遗留上传临时文件（子进程被强杀/进程重启时可能留下）。 */
function cleanupStaleNativeUploads(): void {
  try {
    const dir = nativeUploadDir();
    if (!fs.existsSync(dir)) return;
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const name of fs.readdirSync(dir)) {
      if (!NATIVE_UPLOAD_FILE_RE.test(name)) continue;
      const p = path.join(dir, name);
      try {
        if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
      } catch { /* 单个文件清理失败忽略 */ }
    }
  } catch { /* 目录不存在/不可读忽略 */ }
}

/** 把请求体流式写入临时文件，不经过主进程整包 JSON.parse。 */
async function saveRequestStreamToFile(body: any, filePath: string, maxBytes: number): Promise<void> {
  if (!body) throw new Error("缺少歌单文件内容");
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  let bytes = 0;
  const limiter = new Transform({
    transform(chunk: any, _enc: any, cb: any) {
      const len = typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
      bytes += len;
      if (bytes > maxBytes) {
        cb(new Error("FILE_TOO_LARGE"));
        return;
      }
      cb(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(body as any), limiter, fs.createWriteStream(filePath));
  } catch (e) {
    try { await fs.promises.unlink(filePath); } catch { /* ignore */ }
    throw e;
  }
}

/** 读取 JSON 请求体文本并强制上限（旧包装体路径用）。 */
async function readBodyTextWithLimit(body: any, maxBytes: number): Promise<{ text: string; tooLarge: boolean }> {
  if (!body) return { text: "", tooLarge: false };
  const chunks: Buffer[] = [];
  let bytes = 0;
  if (typeof body.getReader === "function") {
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        bytes += buf.length;
        if (bytes > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          return { text: "", tooLarge: true };
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock?.(); } catch { /* ignore */ }
    }
  } else {
    for await (const value of body) {
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
      bytes += buf.length;
      if (bytes > maxBytes) return { text: "", tooLarge: true };
      chunks.push(buf);
    }
  }
  return { text: Buffer.concat(chunks).toString("utf8"), tooLarge: false };
}

/** 启动批量子进程流式导入临时文件；失败时清掉临时文件。 */
function startNativeImport(filePath: string, userId: string) {
  let started: ReturnType<typeof startAsyncTask>;
  try {
    started = startAsyncTask("playlist-import", `native:${userId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`, {
      kind: "playlist-import",
      args: { nativeFile: filePath, userId },
    });
  } catch (e) {
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
    throw e;
  }
  if (!started.started) {
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
  }
  return started;
}
// Hono 路径参数可能保留 %3A 等编码(物理副本 id 形如 pl-kw-xxx:u1),路由查库前统一安全解码。
function decodeRouteId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

// ==================== 歌单列表查询的可复用实现 ====================
// 抽出为「入参即原始 query 字符串 + 当前用户」的纯函数,供路由直接调用 ——
// 不复制 SQL,也不重写过滤/排序逻辑。
export function buildPlaylistsPage(qp: {
  page?: string; pageSize?: string; query?: string; platform?: string;
  local?: string; favorite?: string; sort?: string;
}, user: { id?: string; isAdmin?: boolean } | undefined): { total: number; page: number; pageSize: number; items: any[] } {
  const page = Math.max(1, parseInt(qp.page || "1") || 1);
  // 单页上限 500:歌单选择器场景要一次性拿到全量(前端循环分页),100 太紧
  // (实测 761 个歌单时选择器只能看到前 100 个)。查询本身是 SQL LIMIT/OFFSET
  // + COUNT,放宽上限不增加额外开销。
  const pageSize = Math.min(500, Math.max(1, parseInt(qp.pageSize || "20") || 20));
  const query = (qp.query || "").trim();
  const platform = (qp.platform || "").trim();
  const localOnly = (qp.local || "").trim() === "1";
  const favOnly = (qp.favorite || "").trim() === "1";
  const sort = (qp.sort || "").trim();
  // 当前用户已收藏的歌单 id 集合:收藏过滤与每项 favorite 状态都按它判断。
  const favIds = new Set(db.select({ pid: playlistFavorites.playlistId })
    .from(playlistFavorites).where(eq(playlistFavorites.userId, user?.id ?? ""))
    .all().map(r => r.pid));
  // Push the ownership/visibility filter + name search + platform/local/favorite
  // filters to SQL. and() skips undefined conditions, so any subset works.
  // 音乐库对所有用户开放:任何登录用户都能看到「自己 + 公开 + 导入/插件歌单
  // (sourceUrl 非空,如 go-music-dl 等导入的曲库内容)」;私人普通歌单仍仅属主可见。
  const where = and(
    // 分区隔离:音乐歌单列表不含学习歌单(学习歌单走 /v1/study/playlists)。
    eq(playlists.kind, "music"),
    user?.isAdmin
      ? or(
          // 管理员列表仅自己副本 + 全部非副本歌单(不暴露他人插件副本)。
          sql`COALESCE(${playlists.pluginLogicalId}, '') = ''`,
          eq(playlists.ownerId, user?.id ?? ""),
        )
      : or(
          eq(playlists.ownerId, user?.id ?? ""),
          eq(playlists.isPublic, 1),
          isNotNull(playlists.sourceUrl),
        ),
    query ? like(playlists.name, `%${query}%`) : undefined,
    platform ? eq(playlists.sourcePlatform, platform) : undefined,
    localOnly ? isNull(playlists.sourceUrl) : undefined,
    // 收藏过滤改为按当前用户:只显示「我收藏的」歌单(不再是全局 favorite 标记)。
    favOnly ? inArray(playlists.id, [...favIds]) : undefined,
  );
  // Ordering. An explicit sort (by creation time / name) fully overrides the
  // default daily-recommend-first + recency ranking; unknown values fall back
  // to that default. Pushed to SQL with LIMIT/OFFSET so we never load the
  // whole table into JS just to slice it.
  let orderByExpr: any;
  switch (sort) {
    case "created_asc":  orderByExpr = [asc(playlists.createdAt)]; break;
    case "created_desc": orderByExpr = [desc(playlists.createdAt)]; break;
    case "name_asc":     orderByExpr = [asc(playlists.name)]; break;
    case "name_desc":    orderByExpr = [desc(playlists.name)]; break;
    default: {
      // 搜索相关度(2026-12-02):带 query 时,名称完全等于 → 以关键词开头 → 其余,
      // 同档再走「每日推荐优先 + 最近更新」。旧行为只有每日推荐优先 + 时间倒序,
      // 搜「泪海」时名字就叫《泪海》的歌单可能被一堆名字里带泪海的新歌单压到后面。
      const relevance = query
        ? sql`CASE
            WHEN lower(trim(${playlists.name})) = lower(${query}) THEN 0
            WHEN ${playlists.name} LIKE ${query + "%"} THEN 1
            ELSE 2 END`
        : null;
      const dailyOrder = sql`CASE WHEN ${playlists.comment} LIKE ${`%${dailyRecommendTag() || "每日推荐"}%`} AND ${playlists.name} = ${dailyRecommendTag() || "每日推荐"} THEN 0 ELSE 1 END`;
      const recency = sql`COALESCE(${playlists.updatedAt}, ${playlists.createdAt})`;
      orderByExpr = relevance
        ? [relevance, dailyOrder, desc(recency)]
        : [dailyOrder, desc(recency)];
    }
  }
  const rows = (where
    ? db.select().from(playlists).where(where)
    : db.select().from(playlists))
    .orderBy(...orderByExpr)
    .limit(pageSize)
    .offset((page - 1) * pageSize)
    .all();
  const total = (where
    ? db.select({ c: count() }).from(playlists).where(where)
    : db.select({ c: count() }).from(playlists))
    .get()?.c ?? 0;
  const items = rows.map(p => {
    // 对外统一逻辑 id:插件托管副本返回 plugin_logical_id,物理 id 仅内部使用。
    const outId = p.pluginLogicalId || p.id;
    return {
      id: outId, name: p.name, owner: p.ownerId, public: !!p.isPublic,
      songCount: p.songCount || 0, duration: p.duration || 0,
      // Always expose a cover ref; getCoverArt falls back to a 4-grid collage for self-built playlists
      coverArt: `pl-${outId}`, sourcePlatform: p.sourcePlatform || "",
      isImported: isImportedPlaylist(p), pluginSynced: isPluginSyncPlaylist(p), sourcePluginId: p.sourcePlugin || "", syncEnabled: !!p.syncEnabled,
      // favorite 按物理 id 落库(playlist_favorites),对外 id 回逻辑 id。
      favorite: favIds.has(p.id),
      isDaily: isDailyRecommendPlaylist(p),
      pluginLogicalId: p.pluginLogicalId || null,
      isPluginCopy: !!p.pluginLogicalId,
      created: p.createdAt, changed: p.updatedAt,
    };
  });
  return { total, page, pageSize, items };
}

// ==================== 常驻歌单索引(首页并排随机池,2026-10-20) ====================
// 背景:首页「并排随机」需要从全部歌单里随机抽。此前前端调 /v1/playlists?pageSize=200
// 拉「全量」——而服务端单页上限 500、生产库已有 873 个歌单,于是随机池实际只覆盖
// 最新约 200 个,其余 673 个永不出现(真实缺陷)。改由本模块常驻一份「最瘦索引」:
// 每条只留 id + name + songCount(封面由 id 派生 pl-<id>,交给客户端懒加载),
// 一次返回全量池,前端不再分页、不再截断。
//
// 常驻策略:进程内缓存 + 短 TTL 懒刷新,**不挂歌单变更钩子**——歌单增删后最迟 TTL 内
// 生效,首页随机池对「迟到几十秒」不敏感,省掉每条歌单写路径都来通知索引的复杂度。
// 启动后预热一轮,让首个首页请求不必自己付全表扫描的钱(实测 873 行投影 5 列 <2ms)。
//
// 可见性:索引额外存 owner/pub 两列(**不进响应体**),读出时按与 buildPlaylistsPage
// 相同的口径过滤——管理员全见;普通用户仅见「自己 + 公开 + 导入(sourceUrl 非空)」,
// 否则会向普通用户泄漏他人私密歌单。
export const PLAYLIST_POOL_TTL_MS = 60 * 1000;
/** 启动后多久做第一次索引预热(与 recommend 预热器同档,避开启动瞬间的资源争用)。 */
export const PLAYLIST_POOL_WARMER_INITIAL_MS = 4 * 1000;

type PlaylistPoolEntry = {
  id: string;
  name: string;
  songCount: number;
  owner: string;
  pub: boolean;
  /** 歌单最后更新时间(库里是 text,生产实测全部为标准 ISO 8601 UTC,形如
   *  `2026-11-15T12:36:43.461Z`)。首页「最近更新」分区按它倒序,直接比字符串即可。 */
  updatedAt: string;
};

let playlistPoolCache: { ts: number; entries: PlaylistPoolEntry[] } | null = null;
let playlistPoolTimer: ReturnType<typeof setTimeout> | null = null;

/** 读常驻索引(超过 TTL 则同步重建)。单次全表 SELECT 只投影 7 列,重建成本远低于
 *  一次 HTTP 往返,故不为它引入后台刷新/单飞那套复杂度。
 *  force=true 时跳过 TTL 缓存强制重建(供「重新生成漫游」这类显式刷新拿到最新歌单)。 */
function readPlaylistPoolEntries(force = false): PlaylistPoolEntry[] {
  if (!force && playlistPoolCache && Date.now() - playlistPoolCache.ts < PLAYLIST_POOL_TTL_MS) {
    return playlistPoolCache.entries;
  }
  const rows = db
    .select({
      id: playlists.id,
      name: playlists.name,
      songCount: playlists.songCount,
      owner: playlists.ownerId,
      isPublic: playlists.isPublic,
      sourceUrl: playlists.sourceUrl,
      updatedAt: playlists.updatedAt,
    })
    .from(playlists)
    .where(and(
      eq(playlists.kind, "music"),
      // 首页随机歌单池排除全部插件托管用户副本(通用规则:plugin_logical_id 非空)。
      sql`COALESCE(${playlists.pluginLogicalId}, '') = ''`,
    ))
    .all();
  const entries = rows.map((r) => ({
    id: r.id,
    name: r.name,
    songCount: r.songCount || 0,
    owner: r.owner || "",
    // pub 的口径必须与 buildPlaylistsPage 的 SQL 逐字对齐(`eq(isPublic, 1)` + `isNotNull(sourceUrl)`):
    // 放宽成 `!!r.isPublic`(非 0 即真)一旦 isPublic 出现非 0/1 的脏值,就会向普通用户多放歌单。
    pub: r.isPublic === 1 || r.sourceUrl != null,
    updatedAt: r.updatedAt || "",
  }));
  playlistPoolCache = { ts: Date.now(), entries };
  return entries;
}

/** 按当前用户可见性过滤后返回全量最小投影池({id,name,songCount,changed})——供首页一次性拿到全量。
 *  opts.force=true 跳过索引 TTL 缓存强制重建(见 readPlaylistPoolEntries)。
 *  changed(= updated_at)是 2026-11-15 为「最近更新」分区补的:纯增字段,老客户端忽略即可。 */
export function buildPlaylistPool(
  user: { id?: string; isAdmin?: boolean } | undefined,
  opts?: { force?: boolean },
): { total: number; items: { id: string; name: string; songCount: number; changed: string }[] } {
  const all = readPlaylistPoolEntries(opts?.force === true);
  const visible = user?.isAdmin
    ? all
    : all.filter((e) => e.owner === (user?.id ?? "") || e.pub);
  const items = visible.map((e) => ({ id: e.id, name: e.name, songCount: e.songCount, changed: e.updatedAt }));
  return { total: items.length, items };
}

/** 预热一轮索引(供启动预热器与单测复用)。 */
export function warmPlaylistPoolOnce(): void {
  readPlaylistPoolEntries();
}

/** 测试钩子:清空索引缓存与定时器,让各用例互不干扰地覆盖 TTL 懒刷新口径。 */
export function __resetPlaylistPoolForTest(): void {
  playlistPoolCache = null;
  if (playlistPoolTimer) {
    clearTimeout(playlistPoolTimer as any);
    playlistPoolTimer = null;
  }
}

// 启动预热:只在启动后预热一轮(单发定时器 + unref,不阻进程退出),**不做周期 re-arm**——
// 索引重建实测 <2ms(873 行只投影 6 列),过期后的首个首页请求自付这点成本即可;常驻周期
// 定时器既无收益,又会在每个 import 本模块的测试进程里留下永远待触发的定时器(噪声)。
export function startPlaylistPoolWarmer(): void {
  if (playlistPoolTimer) return;
  playlistPoolTimer = setTimeout(() => {
    playlistPoolTimer = null; // 单发:触发后清句柄,便于测试钩子与幂等判断。
    try {
      warmPlaylistPoolOnce();
    } catch (e: any) {
      playlistLog.warn("歌单索引预热失败", { err: e?.message || e });
    }
  }, PLAYLIST_POOL_WARMER_INITIAL_MS);
  playlistPoolTimer?.unref?.();
}

startPlaylistPoolWarmer();

export function registerPlaylists(app: Hono): void {
cleanupStaleNativeUploads();
app.use("/v1/playlist-search", permMiddleware(PERM.LIBRARY_SEARCH));

app.post("/v1/playlists/import", permMiddleware(PERM.PLAYLIST_IMPORT), async (c) => {
  const user = c.get("user");
  const userId = user?.id || "";

  // 原始文件流式上传：前端直接 POST 文件字节（?native=1 或请求头标记），
  // 主进程只把请求流写临时文件，不在主进程 JSON.parse；解析/重建在批量子进程流式完成。
  const rawNative = c.req.query("native") === "1" || c.req.header("x-musicflow-native-import") === "1";
  if (rawNative) {
    if (!syncApi()) return c.json(apiError(BusinessErrorCode.UNAVAILABLE, "errors.playlist.syncNotEnabled"), apiErrorStatus(BusinessErrorCode.UNAVAILABLE));
    const len = Number(c.req.header("content-length") || 0);
    if (Number.isFinite(len) && len > NATIVE_UPLOAD_MAX_BYTES) {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.playlist.fileTooLarge"), apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
    }
    const filePath = makeNativeUploadPath();
    try {
      await saveRequestStreamToFile(c.req.raw.body, filePath, NATIVE_UPLOAD_MAX_BYTES);
    } catch (e: any) {
      if (String(e?.message || "") === "FILE_TOO_LARGE") {
        return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.playlist.fileTooLarge"), apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
      }
      playlistLog.warn("原生歌单文件上传失败", { err: String(e?.message || e) });
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.playlist.uploadFailed"), apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
    }
    const started = startNativeImport(filePath, userId);
    if (!started.started) return c.json({ success: false, alreadyRunning: true, taskId: started.taskId });
    return c.json({ success: true, taskId: started.taskId });
  }

  // JSON 包装体：URL 导入，或旧客户端把原生导出对象放在 {native} 里。
  // 读取时强制 8MB 上限，避免旧包装体把主进程堆拉高；超限提示走文件流式上传。
  const raw = await readBodyTextWithLimit(c.req.raw.body, LEGACY_NATIVE_JSON_MAX_BYTES);
  if (raw.tooLarge) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.playlist.fileTooLarge"), apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  }
  let body: any = {};
  if (raw.text.trim()) {
    try { body = JSON.parse(raw.text); } catch { body = {}; }
  }
  const url = (body.url || "").trim();
  const native = body.native; // MusicFlow-exported JSON (object) for native files (legacy wrapper)
  if (!url && !native) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.playlist.linkOrFileRequired"), apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  if (native) {
    if (!syncApi()) return c.json(apiError(BusinessErrorCode.UNAVAILABLE, "errors.playlist.syncNotEnabled"), apiErrorStatus(BusinessErrorCode.UNAVAILABLE));
    const filePath = makeNativeUploadPath();
    try {
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      await fs.promises.writeFile(filePath, JSON.stringify(native), "utf8");
    } catch (e: any) {
      try { await fs.promises.unlink(filePath); } catch { /* ignore */ }
      playlistLog.warn("原生歌单临时文件写入失败", { err: String(e?.message || e) });
      return c.json(apiError(BusinessErrorCode.INTERNAL, "errors.playlist.uploadFailed"), apiErrorStatus(BusinessErrorCode.INTERNAL));
    }
    // 旧客户端包装体：同样交给批量子进程流式解析/重建，不在主进程循环重建。
    const started = startNativeImport(filePath, userId);
    if (!started.started) return c.json({ success: false, alreadyRunning: true, taskId: started.taskId });
    return c.json({ success: true, taskId: started.taskId });
  }
  if (syncApi()?.checkImportCooldown(userId, url) ?? false) {
    return c.json(apiError(BusinessErrorCode.CONFLICT, "errors.playlist.importDup"), apiErrorStatus(BusinessErrorCode.CONFLICT));
  }
  if (!syncApi()) return c.json(apiError(BusinessErrorCode.UNAVAILABLE, "errors.playlist.syncNotEnabled"), apiErrorStatus(BusinessErrorCode.UNAVAILABLE));
  const ownerKey = `${url}:${userId}`;
  // URL 导入跑在一次性批量子进程里(方案3):子进程内 importPlaylistFromUrl +
  // 增量重建,进度/结果经 IPC 回传;clearLibraryIndex/touch 由 runBatchJob 收尾。
  const started = startAsyncTask("playlist-import", `url:${ownerKey}`, {
    kind: "playlist-import",
    args: { url, userId: user?.id, name: typeof body.name === "string" ? body.name : undefined, autoSync: !!body.autoSync },
  });
  if (!started.started) return c.json({ success: false, alreadyRunning: true, taskId: started.taskId });
  return c.json({ success: true, taskId: started.taskId });
});

// Export a playlist as a MusicFlow-native JSON file that round-trips back
// through the import endpoint.

app.get("/v1/playlists/:id/export", permMiddleware(PERM.PLAYLIST_IMPORT), (c) => {
  const user = c.get("user");
  const id = c.req.param("id")!;
  const playlist = db.select().from(playlists).where(eq(playlists.id, id)).get();
  if (!playlist) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound"), apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  if (playlist.ownerId !== user?.id && !user?.isAdmin) return c.json(apiError(BusinessErrorCode.FORBIDDEN, "errors.user.exportForbidden"), 403);
  // export-all 已统一排除插件托管用户副本;单歌单 export 同样拦截,保持口径一致。
  // 副本内容受插件托管,次日/下次刷新覆盖,导出无持久意义且与 export-all 行为不一致。
  if (playlist.pluginLogicalId) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.playlist.notFound"), apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  }
  const exported = syncApi()?.exportPlaylistEntries(id);
  if (!exported) return c.json(apiError(BusinessErrorCode.UNAVAILABLE, "errors.playlist.syncNotEnabled"), apiErrorStatus(BusinessErrorCode.UNAVAILABLE));
  const { name, tracks } = exported;
  const exportedAt = new Date().toISOString();
  const filename = `${(name || "歌单").replace(/[\\/:*?"<>|]/g, "_")}.json`;
  // 2026-12-22: 单歌单导出也改为逐曲目流式写出，不再构造完整 payload 字符串。
  async function* generate(): AsyncGenerator<Buffer, void, void> {
    yield Buffer.from(
      `{"app":${JSON.stringify(NATIVE_APP)},"version":1,"exportedAt":${JSON.stringify(exportedAt)},"name":${JSON.stringify(name ?? "")},"tracks":[`,
      "utf8",
    );
    let first = true;
    for (const track of tracks) {
      const json = JSON.stringify(track);
      yield Buffer.from(first ? json : `,${json}`, "utf8");
      first = false;
    }
    yield Buffer.from("]}", "utf8");
  }
  const nodeStream = Readable.from(generate(), { objectMode: false });
  return new Response(Readable.toWeb(nodeStream) as any, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "Cache-Control": "no-store",
    },
  });
});

// Export ALL of the current user's playlists into a single MusicFlow-native
// file (raw.playlists array). Re-imports through the same /import endpoint,
// which recreates each playlist.
//
// 2026-12-22: 改为「分歌单流式输出」。旧实现把全部歌单条目一次性加载进 JS 数组
// 再整体 JSON.stringify，实测 2088 歌单/34 万条时隔离进程 heap 峰值 246MB（256MB
// 上限几乎触顶）。现在按 rowid 分批取歌单 id（每批 200，仅 id），逐个歌单调用
// 导出提供方并立刻写出 JSON 片段；Readable.from 的背压保证慢客户端下也只缓存
// 当前/相邻歌单，内存与歌单总数无关。

app.get("/v1/playlists/export-all", permMiddleware(PERM.PLAYLIST_IMPORT), (c) => {
  const user = c.get("user");
  const ownerId = user?.id || "";
  const api = syncApi();
  const exportedAt = new Date().toISOString();
  const filename = `MusicFlow全部歌单_${exportedAt.slice(0, 10)}.json`;
  // keyset 分页：按 rowid 顺序逐批取 id，避免一次性加载全部歌单行，也保持既有插入顺序。
  const pageStmt = sqlite.prepare(
    `SELECT rowid AS rid, id AS id
       FROM playlists
      WHERE owner_id = ? AND COALESCE(plugin_logical_id, '') = '' AND rowid > ?
      ORDER BY rowid
      LIMIT 200`,
  );
  async function* generate(): AsyncGenerator<Buffer, void, void> {
    yield Buffer.from(
      `{"app":${JSON.stringify(NATIVE_APP)},"version":1,"exportedAt":${JSON.stringify(exportedAt)},"exportAll":true,"playlists":[`,
      "utf8",
    );
    let first = true;
    let lastRid = 0;
    for (;;) {
      const rows = pageStmt.all(ownerId, lastRid) as Array<{ rid: number; id: string }>;
      if (rows.length === 0) break;
      for (const row of rows) {
        lastRid = row.rid;
        const exp = api?.exportPlaylistEntries
          ? api.exportPlaylistEntries(row.id)
          : api?.exportPlaylistsEntries
            ? api.exportPlaylistsEntries([row.id])[0]
            : undefined;
        const payload = { name: exp?.name ?? "", tracks: exp?.tracks ?? [] };
        yield Buffer.from((first ? "" : ",") + JSON.stringify(payload), "utf8");
        first = false;
      }
    }
    yield Buffer.from("]}", "utf8");
  }
  const nodeStream = Readable.from(generate(), { objectMode: false });
  return new Response(Readable.toWeb(nodeStream) as any, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "Cache-Control": "no-store",
    },
  });
});

// ==================== Playlist sync ====================
// 手动同步走异步任务(触发即返回 taskId,前端轮询):大歌单同步可能耗时,避免 HTTP 长时间挂起。

app.post("/v1/playlists/:id/sync", permMiddleware(PERM.PLAYLIST_IMPORT), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id")!;
  const playlist = db.select().from(playlists).where(eq(playlists.id, id)).get();
  if (!playlist) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound"), apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  // Only owner (or admin) can sync
  if (playlist.ownerId !== user?.id && !user?.isAdmin) return c.json(apiError(BusinessErrorCode.FORBIDDEN, "errors.playlist.syncForbidden"), apiErrorStatus(BusinessErrorCode.FORBIDDEN));
  if (!syncApi()) return c.json(apiError(BusinessErrorCode.UNAVAILABLE, "errors.playlist.syncNotEnabled"), apiErrorStatus(BusinessErrorCode.UNAVAILABLE));
  const started = startAsyncTask("playlist-sync", `pl:${id}`, {
    kind: "playlist-sync",
    args: { playlistId: id, userId: user?.id },
  });
  if (!started.started) return c.json({ success: false, alreadyRunning: true, taskId: started.taskId });
  return c.json({ success: true, taskId: started.taskId });
});

// 异步任务状态查询(前端轮询):GET /v1/tasks/:taskId

app.put("/v1/playlists/:id", permMiddleware(PERM.PLAYLIST_MANAGE), async (c) => {
  const user = c.get("user");
  const id = decodeRouteId(c.req.param("id")!);
  const body = await c.req.json().catch(() => ({}));
  // 插件托管逻辑 id(如 pl-kw-xxx/pl-daily-*)无物理行,同样按固定推荐保护拒绝改名类修改。
  if (isDeclaredLogicalPlaylist(id)) {
    if (body.name !== undefined || body.isPublic !== undefined || body.syncEnabled !== undefined || body.comment !== undefined) {
      return c.json(
        apiError(BusinessErrorCode.INVALID_PARAM, "插件托管的推荐歌单不可修改名称/公开/同步/备注,仅可增删曲目"),
        apiErrorStatus(BusinessErrorCode.INVALID_PARAM),
      );
    }
    return c.json({ success: true });
  }
  const playlist = db.select().from(playlists).where(eq(playlists.id, id)).get();
  if (!playlist) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound"), apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  if (playlist.ownerId !== user?.id && !user?.isAdmin) return c.json(apiError(BusinessErrorCode.FORBIDDEN, "errors.playlist.modifyForbidden"), apiErrorStatus(BusinessErrorCode.FORBIDDEN));
  // 插件托管副本(plugin_logical_id 非空):禁止改 name / is_public / sync_enabled / comment,仅允许曲目增删。
  if (playlist.pluginLogicalId) {
    if (body.name !== undefined || body.isPublic !== undefined || body.syncEnabled !== undefined || body.comment !== undefined) {
      return c.json(
        apiError(BusinessErrorCode.INVALID_PARAM, "插件托管的推荐歌单不可修改名称/公开/同步/备注,仅可增删曲目"),
        apiErrorStatus(BusinessErrorCode.INVALID_PARAM),
      );
    }
    return c.json({ success: true });
  }
  const update: any = { updatedAt: new Date().toISOString() };
  if (body.name !== undefined) update.name = String(body.name).trim() || playlist.name;
  if (body.isPublic !== undefined) update.isPublic = body.isPublic ? 1 : 0;
  if (body.syncEnabled !== undefined) update.syncEnabled = body.syncEnabled ? 1 : 0;
  db.update(playlists).set(update).where(eq(playlists.id, id)).run();
  return c.json({ success: true });
});

// Convert a platform-imported playlist (go-music-dl daily-recommend etc.) into a
// permanent local playlist: detach its source link so the daily rotation neither
// replaces its contents nor deletes it. Entries/cover/name are kept as-is.

app.post("/v1/playlists/:id/convert-to-local", permMiddleware(PERM.PLAYLIST_MANAGE), async (c) => {
  const user = c.get("user");
  const id = c.req.param("id")!;
  const playlist = db.select().from(playlists).where(eq(playlists.id, id)).get();
  if (!playlist) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound"), apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  if (playlist.ownerId !== user?.id && !user?.isAdmin) return c.json(apiError(BusinessErrorCode.FORBIDDEN, "errors.playlist.modifyForbidden"), apiErrorStatus(BusinessErrorCode.FORBIDDEN));
  if (!playlist.sourceUrl) return c.json(apiError(BusinessErrorCode.CONFLICT, "errors.playlist.alreadyLocal"), apiErrorStatus(BusinessErrorCode.CONFLICT));
  const update: any = {
    sourceUrl: null,
    externalId: null,
    sourcePlatform: "",
    syncEnabled: 0,
    updatedAt: new Date().toISOString(),
  };
  // Daily-recommend imports carry a "每日推荐歌单·<source>" comment — clear it so
  // the converted playlist isn't mistaken for a rotating daily-recommend playlist.
  if (playlist.comment && playlist.comment.startsWith("每日推荐歌单·")) {
    update.comment = "";
  }
  db.update(playlists).set(update).where(eq(playlists.id, id)).run();
  return c.json({ success: true });
});

// 收藏 / 取消收藏歌单。Body: { favorite: boolean }。
// 收藏平台歌单(sourceUrl 非空):保留来源信息供每天自动同步,置 favorite + syncEnabled=1
// 收藏歌单按用户隔离:任意登录用户都能收藏/取消(不再限 owner/admin),
// 写入 playlist_favorites(user_id × playlist_id)。收藏后的副作用与原先一致:
// 平台歌单收藏后转本地并开启每天自动同步(每天同步默认打开),并脱离每日推荐轮换。
// 取消收藏平台歌单:仅移除当前用户的收藏标记,恢复每日推荐轮换身份(syncAll 重新管理)。

app.post("/v1/playlists/:id/favorite", permMiddleware(PERM.FAVORITES_MANAGE), async (c) => {
  const user = c.get("user");
  const id = decodeRouteId(c.req.param("id")!);
  const body = await c.req.json().catch(() => ({}));
  const favorite = body.favorite === true;
  // 逻辑 id(如 pl-kw-<kw>/pl-daily-*)按当前 actor 解析并确保本人副本;普通歌单/物理 id 原样。
  const resolved = await resolvePlaylistForActor(id, user?.id);
  if (!resolved.ok || !resolved.row) {
    return resolvePlaylistFailure(c, resolved);
  }
  const playlist = resolved.row;
  const physicalId = playlist.id as string;
  // 可见性校验:私有歌单仅 owner/管理员/导入歌单可收藏。
  if (!playlist.isPublic && playlist.ownerId !== user?.id && !user?.isAdmin && !playlist.sourceUrl) {
    return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound"), apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  }

  const now = new Date().toISOString();
  if (favorite) {
    // 收藏:按物理 id 落库(playlist_favorites),对外回逻辑 id。
    try {
      db.insert(playlistFavorites).values({ userId: user.id, playlistId: physicalId, createdAt: now }).run();
    } catch {
      // 已收藏过(唯一键冲突)则忽略,幂等。
    }
    const isPlatform = !!playlist.sourceUrl;
    const isCopy = !!playlist.pluginLogicalId;
    if (!isCopy) {
      db.update(playlists).set({
        // 兼容旧全局字段:仍置 1(有用户收藏),供每日推荐轮换保护等旧逻辑判断。
        favorite: 1,
        // 平台歌单收藏后每天自动同步(默认打开);本地歌单保持原 syncEnabled 不变。
        syncEnabled: isPlatform ? 1 : playlist.syncEnabled || 0,
        updatedAt: now,
      }).where(eq(playlists.id, physicalId)).run();
    }
  } else {
    // 取消收藏:仅移除当前用户的收藏记录。
    db.delete(playlistFavorites).where(and(
      eq(playlistFavorites.userId, user.id),
      eq(playlistFavorites.playlistId, physicalId),
    )).run();
    // 若无任何用户收藏该歌单,清除全局收藏标记(恢复可被每日推荐轮换的资格)。
    const others = db.select({ c: count() }).from(playlistFavorites).where(eq(playlistFavorites.playlistId, physicalId)).get()?.c ?? 0;
    if (others === 0 && !playlist.pluginLogicalId) {
      db.update(playlists).set({ favorite: 0, updatedAt: now }).where(eq(playlists.id, physicalId)).run();
    }
  }
  return c.json({ success: true, favorite });
});

// ==================== Playlists (paginated) ====================

app.get("/v1/playlists", permMiddleware(PERM.PLAYLIST_VIEW), (c) => {
  return c.json(buildPlaylistsPage({
    page: c.req.query("page"),
    pageSize: c.req.query("pageSize"),
    query: c.req.query("query"),
    platform: c.req.query("platform"),
    local: c.req.query("local"),
    favorite: c.req.query("favorite"),
    sort: c.req.query("sort"),
  }, c.get("user")));
});

// ==================== Navidrome compatible ====================

app.get("/playlist", (c) => {
  const user = c.get("user");
  const all = db.select().from(playlists).all()
    .filter(p => p.kind !== "study"
      && (p.ownerId === user?.id || p.isPublic || p.sourceUrl))
    // 对外统一逻辑 id(副本行返回 plugin_logical_id)。
    .map(p => (p.pluginLogicalId ? { ...p, id: p.pluginLogicalId, physicalId: p.id } : p as any));
  const dailyRank = (p: any) => {
    const c = p.comment || "";
    const tag = dailyRecommendTag() || "每日推荐";
    if (c.includes(tag) && p.name === tag) return 0;
    return 1;
  };
  return c.json(all.sort((a, b) => {
    const ra = dailyRank(a), rb = dailyRank(b);
    if (ra !== rb) return ra - rb;
    return (b.updatedAt || b.createdAt || "").localeCompare(a.updatedAt || a.createdAt || "");
  }));
});

app.get("/playlist/:id/tracks", async (c) => {
  const user = c.get("user") as any;
  const id = decodeRouteId(c.req.param("id")!);
  const resolved = await resolvePlaylistForActor(id, user?.id, { allowAdminRead: !!user?.isAdmin });
  if (!resolved.ok || !resolved.row) return resolvePlaylistFailure(c, resolved);
  const row = resolved.row;
  if (row.kind === "study") return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound"), apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  if (!row.isPublic && row.ownerId !== user?.id && !user?.isAdmin && !row.sourceUrl) {
    return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound"), apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  }
  if (resolved.logicalId) notifyUserPlaylistRead(resolved.logicalId, user?.id);
  return c.json(db.select().from(playlistSongs).where(eq(playlistSongs.playlistId, row.id)).all().filter(e => e.playable && e.songId));
});

app.delete("/playlist/:id", async (c) => {
  const user = c.get("user");
  const id = decodeRouteId(c.req.param("id")!);
  // 逻辑 id(含停用插件)与插件托管副本一律禁止删除(固定保护);普通歌单按 owner/admin 校验。
  if (isFixedRecommendPlaylist(id) || isDeclaredLogicalPlaylist(id)) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.playlist.fixedNotDeleteable"), 400);
  }
  const resolved = await resolvePlaylistForActor(id, user?.id ?? null, { allowAdminRead: !!user?.isAdmin });
  const pl = resolved.ok ? resolved.row : null;
  if (!pl) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound"), apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  if (pl.pluginLogicalId) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.playlist.fixedNotDeleteable"), 400);
  if (pl.ownerId !== user?.id && !user?.isAdmin) return c.json(apiError(BusinessErrorCode.FORBIDDEN, "errors.user.deleteForbidden"), 403);
  deletePlaylistCascade(pl.id as string);
  return c.json({ success: true });
});

// ==================== Playlist tracks (paginated) ====================

app.get("/v1/playlists/:id/tracks", permMiddleware(PERM.PLAYLIST_VIEW), async (c) => {
  const user = c.get("user") as any;
  const id = decodeRouteId(c.req.param("id")!);
  const page = Math.max(1, parseInt(c.req.query("page") || "1") || 1);
  const pageSize = Math.min(200, Math.max(1, parseInt(c.req.query("pageSize") || "50") || 50));
  // 统一解析:插件用户级逻辑 id(类合/固定推荐/漫游)按当前 actor 确保本人副本;
  // 普通歌单/物理副本原样读取(物理副本要求 owner/admin 可见性)。
  const resolved = await resolvePlaylistForActor(id, user?.id, { allowAdminRead: !!user?.isAdmin });
  if (!resolved.ok || !resolved.row) return resolvePlaylistFailure(c, resolved);
  const playlist = resolved.row;
  if (playlist.kind === "study") return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound"), apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  if (!playlist.isPublic && playlist.ownerId !== user?.id && !user?.isAdmin && !playlist.sourceUrl) {
    return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound"), apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  }
  const physicalId = playlist.id as string;
  const outId = (playlist.pluginLogicalId as string) || physicalId;
  // 用户级歌单读取时的通用懒刷新(核心不写死插件;仅启用插件钩子生效)。
  if (resolved.logicalId) notifyUserPlaylistRead(resolved.logicalId, user?.id);
  // Push total / matched counts + the page slice to SQL instead of pulling
  // every entry and slicing in JS. orderBy(position, id) keeps pagination
  // stable and follows the playlist's intended track order.
  const baseWhere = eq(playlistSongs.playlistId, physicalId);
  const total = (db.select({ c: count() }).from(playlistSongs).where(baseWhere).get()?.c) ?? 0;
  const matchedWhere = and(
    baseWhere,
    eq(playlistSongs.playable, 1),
    sql`${playlistSongs.songId} IS NOT NULL AND ${playlistSongs.songId} != ''`,
  );
  const matched = (db.select({ c: count() }).from(playlistSongs).where(matchedWhere).get()?.c) ?? 0;
  const pageEntries = db.select().from(playlistSongs)
    .where(baseWhere)
    .orderBy(playlistSongs.position, playlistSongs.id)
    .limit(pageSize)
    .offset((page - 1) * pageSize)
    .all();
  // Batch song + album lookups (was N+1: one songs query + one albums query
  // per track). Order is preserved by mapping back through pageEntries.
  const songIds = pageEntries.filter((e) => e.playable && e.songId).map((e) => e.songId as string);
  const songMap = songIds.length
    ? new Map(db.select().from(songs).where(and(inArray(songs.id, songIds), eq(songs.kind, "music"))).all().map((s) => [s.id, s]))
    : new Map<string, any>();
  const albumIds: string[] = [];
  for (const s of songMap.values()) if (s.albumId) albumIds.push(s.albumId as string);
  const albumMap = albumIds.length
    ? new Map(db.select().from(albums).where(inArray(albums.id, albumIds)).all().map((a) => [a.id, a]))
    : new Map<string, any>();
  const items = pageEntries.map((e) => {
    if (e.playable && e.songId) {
      const song = songMap.get(e.songId);
      if (song) {
        const album = song.albumId ? albumMap.get(song.albumId) : undefined;
        return {
          ...serializeSongRow(
            song,
            // 歌曲自带封面优先;否则回退专辑封面。只要专辑行存在就给 al-<id>,
            // 最终图片由 getCoverArt 的 al- 分支解析(专辑自带 → 同专辑首支带封面
            // 曲目),与专辑详情页头部同源。此前要求专辑自带封面才给 al-,于是专辑
            // 头部有图(二级回退)而歌单曲目行空白。
            song.coverArt ? `so-${song.id}` : (album ? `al-${album.id}` : undefined),
          ),
          playable: true, isMatched: true,
        };
      }
    }
    return {
      id: e.externalSongId || `ext-${e.id}`, entryId: e.id, title: e.externalTitle || "", artist: e.externalArtist || "",
      album: e.externalAlbum || "", duration: Math.round((e.externalDuration || 0) / 1000),
      playable: false, isMatched: false, unavailableReason: e.unavailableReason || "曲库中未找到",
    };
  });
  // 组内多源:一次查询页内成员行,按组合并附加(前端按此合并展示/展开)
  // 从 songMap 原始行取 groupKey(serializeSongRow 不透出 groupKey)。
  // group_id 无索引会走 SCAN(15 万行实测 2.4s+),改用 group_key 索引筛选 +
  // group_id 精确过滤;理由同 routes/api/library.ts buildSongsPage。
  const trackSongs = [...songMap.values()] as any[];
  const trackGroupIds = [...new Set(trackSongs.filter((s) => s.groupId).map((s) => s.groupId as string))];
  const trackGroupKeys = [...new Set(trackSongs.filter((s) => s.groupId && s.groupKey).map((s) => s.groupKey as string))];
  if (trackGroupIds.length) {
    try {
      const memberRows = trackGroupKeys.length
        ? db.select().from(songs).where(and(inArray(songs.groupKey, trackGroupKeys), inArray(songs.groupId, trackGroupIds))).all()
        : db.select().from(songs).where(inArray(songs.groupId, trackGroupIds)).all();
      attachGroupSources(items as any, memberRows, resolveSongCover);
    } catch (e) {
      log.error("歌单曲目组内多源查询失败", { err: (e as Error)?.message || e });
    }
  }
  // 待匹配(未命中 stub)数:前端详情页/曲目页据此折叠显示「匹配中 N 首」,
  // 固定卡 songCount 以 matched(可播数)为准,避免把 stub 当成可播曲目。
  const matchingCount = Math.max(0, total - matched);
  // 详情路径即时异步触发本人副本匹配(高优先级,先于每日批量);仅本人歌单且确有 stub 时触发,
  // 不阻塞响应、不在此处等待匹配结果。
  if (matchingCount > 0 && user?.id && playlist.ownerId === user.id) {
    void runPlaylistAutoMatch(outId, { actorUserId: user.id, priority: 10 }).catch(() => {});
  }
  // 有 stub 时 songCount 以可播数为准(固定卡/详情页准确标注);无 stub 的普通歌单保持库值不变。
  const displaySongCount = matchingCount > 0 ? matched : (playlist.songCount || 0);
  return c.json({ total, matched, matchingCount, page, pageSize, items, playlist: { id: outId, name: playlist.name, songCount: displaySongCount, matched, matchingCount, duration: playlist.duration || 0, coverArt: `pl-${outId}`, sourcePlatform: playlist.sourcePlatform || "", isImported: isImportedPlaylist(playlist), pluginSynced: isPluginSyncPlaylist(playlist), sourcePluginId: playlist.sourcePlugin || "", syncEnabled: !!playlist.syncEnabled, public: !!playlist.isPublic, owner: playlist.ownerId, isDaily: isDailyRecommendPlaylist(playlist), pluginLogicalId: playlist.pluginLogicalId || null, isPluginCopy: !!playlist.pluginLogicalId } });
});

// ==================== 另存为我的歌单(阶段 4B) ====================
// 把当前歌单(含插件托管副本/逻辑 id)的条目复制为一张**普通歌单**,归当前用户所有。
// 副本字段全部归零(plugin_logical_id/source_*/sync_enabled 等),不再被插件每日覆盖。
app.post("/v1/playlists/:id/save-as", permMiddleware(PERM.PLAYLIST_MANAGE), async (c) => {
  const user = c.get("user");
  const rawId = decodeRouteId(c.req.param("id")!);
  const body = await c.req.json().catch(() => ({} as any));
  // 按当前 actor 解析:逻辑 id 确保本人副本,物理副本校验 owner/可见性。
  const resolved = await resolvePlaylistForActor(rawId, user?.id ?? null);
  if (!resolved.ok || !resolved.row) {
    return resolvePlaylistFailure(c, resolved);
  }
  const src = resolved.row as any;
  if (src.kind === "study") {
    return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound"), apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  }
  if (!src.isPublic && src.ownerId !== user?.id && !user?.isAdmin && !src.sourceUrl) {
    return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound"), apiErrorStatus(BusinessErrorCode.NOT_FOUND));
  }
  const wantedName = typeof body?.name === "string" && body.name.trim() ? body.name.trim() : "";
  const newId = `pl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();
  const name = wantedName || `${src.name || "歌单"} (副本)`;
  const srcEntries = db.select().from(playlistSongs)
    .where(eq(playlistSongs.playlistId, src.id as string))
    .orderBy(playlistSongs.position, playlistSongs.id)
    .all();
  // 只复制可播条目(stub 不入普通歌单),保留 songId/position/外部元数据与 entry 顺序。
  const playable = srcEntries.filter((e) => e.playable && e.songId);
  let duration = 0;
  for (const e of playable) {
    const sec = (e as any).externalDuration ? Number((e as any).externalDuration) / 1000 : 0;
    if (Number.isFinite(sec) && sec > 0) duration += sec;
    else {
      const songRow = db.select({ duration: songs.duration }).from(songs).where(eq(songs.id, e.songId as string)).get();
      if (songRow?.duration) duration += Number(songRow.duration);
    }
  }
  db.transaction((tx) => {
    tx.insert(playlists).values({
      id: newId,
      name,
      ownerId: user?.id || "",
      isPublic: 0,
      comment: "",
      coverArt: src.coverArt || null,
      songCount: playable.length,
      duration: Math.round(duration),
      syncEnabled: 0,
      favorite: 0,
      sourceUrl: null,
      sourcePlatform: "",
      sourcePlugin: null,
      pluginLogicalId: null,
      externalId: null,
      kind: "music",
      folder: "",
      createdAt: now,
      updatedAt: now,
    }).run();
    playable.forEach((e, i) => {
      tx.insert(playlistSongs).values({
        playlistId: newId,
        songId: e.songId,
        position: i,
        playable: 1,
        externalSongId: e.externalSongId,
        externalTitle: e.externalTitle,
        externalArtist: e.externalArtist,
        externalAlbum: e.externalAlbum,
        externalDuration: e.externalDuration,
      }).run();
    });
  });
  touch();
  return c.json({ success: true, playlistId: newId, name, songCount: playable.length, skippedStubs: srcEntries.length - playable.length });
});

// ==================== Play history (paginated) ====================

app.post("/v1/playlist/:id/auto-match", permMiddleware(PERM.PLAYLIST_IMPORT), async (c) => {
  const user = c.get("user");
  const id = decodeRouteId(c.req.param("id")!);
  // 统一 resolver:逻辑 id 按 actor 确保本人物理副本;物理 id 校验 owner/管理员。
  const resolved = await resolvePlaylistForActor(id, user?.id ?? null, { allowAdminRead: !!user?.isAdmin });
  const playlist = resolved.ok ? resolved.row : null;
  if (!playlist) return resolvePlaylistFailure(c, resolved);
  if (playlist.ownerId !== user?.id) {
    // 管理员对他人插件副本只读审计:不允许触发会改写副本的自动匹配。
    if (playlist.pluginLogicalId || !user?.isAdmin) {
      return c.json(apiError(BusinessErrorCode.FORBIDDEN, "errors.playlist.modifyForbidden"), apiErrorStatus(BusinessErrorCode.FORBIDDEN));
    }
  }
  const outId = (playlist.pluginLogicalId as string) || (playlist.id as string);
  // fire-and-forget:拿全局批量闸可能要排队,绝不能把触发方挂住。
  //
  // 走 runPlaylistAutoMatch 而非直接 matchPlaylistInBackground,目的只有一个:
  // 与 /v1/play 那条快路径**共用同一份 24h 节流**,避免客户端每次本机起播歌单都真打
  // 一轮在线源(连点即 429,正是节流要防的场景)。不传 playerId/contentContext =>
  // 只做匹配、不做服务端补齐,队列由调用方本机自行 diff 追加队尾,语义不变。
  void runPlaylistAutoMatch(outId, { actorUserId: user?.id ?? null, priority: 10 }).then((r) => {
    matchLog.info(
      `歌单 ${outId} 自动匹配完成 total=${r.total} matched=${r.matched}` +
      ` appended=${r.appended} skipped=${r.skipped || "-"}${r.lockTimeout ? " lockTimeout" : ""}`,
    );
  });
  return c.json({ success: true, started: true, playlistId: outId });
});

// ==================== 音流(MusicFlow) ====================
// 每条音流 = 目标设备/组(多选) + 等上线 + 音量 + 播放模式 + 播歌单,
// 通过唯一 token 的公开 webhook 链接(/api/v1/webhooks/flows/:token)异步触发。
}
