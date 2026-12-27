// 封面按需获取服务。
// 链路:歌曲无封面(cover_art 空)且 A(cover.onDemand,默认开)时,
//   经 coverProvider 插件(searchCover,独立选源 cover.providerId)拿到封面 URL,
//   用 cacheRemoteCover 下载缓存成本地文件,返回本地文件引用;
//   B(cover.persist,默认开)时把引用写回 songs.cover_art,一次落库永久命中。
// 防风暴(getCoverArt 是高频端点):每首歌在一次失败后,短 TTL 内不再重复触发;
//   批量补全(C)用 force 绕过该门控,但自身节流。
import { db, sqlite } from "../db/index.js";
import { songs, albums } from "../db/schema.js";
import { inArray, eq } from "drizzle-orm";
import { hasCoverProvider, searchCover } from "../plugins/providers.js";
import { cacheRemoteCover, resolveCoverFile } from "./playlistCover.js";
import { getSettingBool } from "./settings.js";
import { createLogger } from "../utils/logger.js";
import { judgeCoverAsset } from "./contentJudge/assetJudge.js";
import { clearPendingCover, getPendingCover, getRealTagsAnchor } from "./contentJudge/anchor.js";
import type { ContentJudgeRealTags } from "./contentJudge/types.js";

const log = createLogger("cover");

export interface CoverSongInput {
  id: string;
  title: string;
  artist?: string | null;
  album?: string | null;
  duration?: number | null;
  /** 歌曲播放地址：透传给封面源，供 go-music-dl 用 URL 里的 cover 参数走快速路径。 */
  url?: string | null;
  coverArt?: string | null;
  /** 歌曲来源类型(local / web …)。本地歌曲的"已有封面不覆盖"守卫据此判定。 */
  type?: string | null;
  /** 所属专辑 id。本地歌曲经专辑封面兜底时,据此判断它其实已有封面。 */
  albumId?: string | null;
}

const ATTEMPT_TTL = 10 * 60 * 1000; // 10 分钟内同一首歌失败后不再自动重试
const attempts = new Map<string, number>();

// 失败标记的 TTL 清扫:entries 只在成功时被删(clearCoverAttempt),失败的歌会
// 一直留在 map 里。周期扫掉过期项,避免随失败歌曲数量无界增长(歌词缓存同款)。
const attemptsSweep = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of attempts) {
    if (now - v >= ATTEMPT_TTL) attempts.delete(k);
  }
}, 5 * 60 * 1000);
(attemptsSweep as any).unref?.();

// 封面下载全局限流(≤2 并发):批量导入/回填时避免叠加造成网络洪峰
// (前台 stream/轮询请求被挤占)。全局信号量,所有封面下载共用。
const COVER_CONCURRENCY_LIMIT = 2;
let coverInflight = 0;
const coverWaiters: (() => void)[] = [];
/** 封面下载/封面补全全局信号量(≤2 并发),供导入与后台封面回填共用。 */
export async function withCoverLimit<T>(fn: () => Promise<T>): Promise<T> {
  if (coverInflight >= COVER_CONCURRENCY_LIMIT) {
    await new Promise<void>((resolve) => coverWaiters.push(resolve));
  }
  coverInflight++;
  try {
    return await fn();
  } finally {
    coverInflight--;
    coverWaiters.shift()?.();
  }
}

/** 记录一次"已尝试"：force(批量补全)不记,避免污染按需门控语义。 */
function markAttempt(songId: string, force: boolean) {
  if (!force) attempts.set(songId, Date.now());
}

/** 清除某首歌的尝试记录(供测试/重试)。 */
export function clearCoverAttempt(songId: string): void {
  attempts.delete(songId);
}

/** 清空全部封面失败/尝试缓存（保存/重置设置时调用）。 */
export function clearAllCoverAttempts(): void {
  attempts.clear();
}

/** 判官通过凭证校验（保留导出兼容内容确定性判官的独立能力测试）。 */
function coverWriteProofOk(proof: unknown): boolean {
  const p = proof as any;
  return (
    !!p &&
    p.ok === true &&
    !!p.anchor &&
    typeof p.anchor.title === "string" &&
    p.anchor.title.trim() !== "" &&
    typeof p.anchor.artist === "string" &&
    p.anchor.artist.trim() !== ""
  );
}

/** 受保护的封面写入（保留导出；歌词/封面按需与批量链路已不再经过判官）。 */
export async function cacheVerifiedSongCover(
  url: string,
  songId: string,
  proof: { ok: true; anchor: Pick<ContentJudgeRealTags, "title" | "artist"> } | null | undefined,
): Promise<string | null> {
  if (!coverWriteProofOk(proof)) return null;
  return cacheRemoteCover(url, songId);
}

/** 消费在线导入的待验证封面候选（保留导出；不再作为按需封面主链路）。 */
export async function consumePendingCover(songId: string): Promise<string | null> {
  if (!songId) return null;
  const pending = getPendingCover(songId);
  if (!pending) return null;
  const anchor = getRealTagsAnchor(songId);
  if (!anchor) return null;
  const verdict = judgeCoverAsset(anchor, pending.evidence);
  if (!verdict.ok) {
    log.warn(`[cover] 导入封面候选未通过判官(${verdict.reason})，已丢弃 song=${songId}`);
    clearPendingCover(songId);
    return null;
  }
  const ref = await cacheVerifiedSongCover(pending.url, songId, { ok: true, anchor });
  if (!ref) return null;
  clearPendingCover(songId);
  if (getSettingBool("cover.persist", true)) {
    try { sqlite.prepare("UPDATE songs SET cover_art = ? WHERE id = ?").run(ref, songId); } catch { /* ignore */ }
  }
  return ref;
}

/**
 * 按需获取一首歌的封面。返回可直接喂给 resolveCoverFile 的本地文件引用,
 * 或 null(无封面/未启用/获取失败)。
 * @param force 批量补全(C)传 true:绕过"已尝试"门控,但仍按 A/persist 开关执行。
 */
export async function fetchCoverForSong(song: CoverSongInput, force = false): Promise<string | null> {
  if (!song?.id || !song?.title) return null;

  // 已有封面(本地内嵌/之前落库)且文件真实存在 → 直接用。
  // 2026-12-27:DB 里有 cover_art 但对应文件已不存在(如缓存目录迁移后遗留的失效引用)
  // 视为无封面,继续走下面的按需补全并覆盖写回,不再无条件信任非空字符串。
  if (song.coverArt && resolveCoverFile(song.coverArt)) return song.coverArt;

  // 自持源(本地/WebDAV)歌曲守卫:本地歌的封面走「专辑封面兜底」(songs.cover_art
  // 恒为空,显示时由 getCoverArt 的 al-/so- 分支回落到专辑封面)。若专辑已有可用
  // 封面文件,则这首歌其实"已经有封面",**不得**再用在线搜来的图覆盖 —— 只补齐
  // 真正没有任何封面的自持源歌。
  // 必要性:批量补全(C)按 `cover_art IS NULL` 扫全库,本地歌全部命中;若无此守卫,
  // 数万首本地歌会被写入在线搜来的 song 级封面,既覆盖原有专辑封面兜底(在线匹配
  // 常命中翻唱/同名异版),又白白消耗大量外部搜索请求。
  // 注意:命中时只返回引用、不写库,保持本地歌数据原样。
  // 口径是 `!== "web"`(含 webdav):WebDAV 行与本地行一样以专辑封面为准。
  if ((song.type || "local") !== "web" && song.albumId) {
    const album = db.select({ coverArt: albums.coverArt }).from(albums)
      .where(eq(albums.id, song.albumId)).get();
    const albumRef = album?.coverArt || null;
    if (albumRef && resolveCoverFile(albumRef)) return albumRef;
  }

  // 防风暴:失败后 TTL 内不再自动重试
  const last = attempts.get(song.id);
  if (!force && last && Date.now() - last < ATTEMPT_TTL) return null;

  // A 开关 + 存在启用的 coverProvider
  if (!getSettingBool("cover.onDemand", true) || !hasCoverProvider()) return null;

  let url: string | null = null;
  // 说明（2026-11-23）：这里**不做归属闸门**。
  // 在线按需封面走的是「封面 provider 插件」（如 Netease/QQ 封面源），本质是外置插件、
  // 没有标题/歌手/专辑评分，只按关键词返回一张图 —— 以「是否内置来源」判可信度会把
  // 整个封面功能判死（实测 mediaFetch 四个用例全红）。
  // 归属闸门只作用于**写进文件**的路径（本地修复/云盘修复/下载洗版），那里有元数据可证；
  // 显示层错图属于可接受风险（换图成本低，且不影响曲库数据）。
  try {
    url = await searchCover({
      title: song.title,
      artist: song.artist || undefined,
      album: song.album || undefined,
      duration: song.duration ?? undefined,
      ...(song.url ? { url: song.url } : {}),
    });
  } catch {
    url = null;
  }

  if (!url) {
    markAttempt(song.id, force);
    return null;
  }

  // 下载缓存成本地文件(引用形如 <songId>.jpg,与 deleteSongCover 约定一致)
  const ref = await cacheRemoteCover(url, song.id);
  if (!ref) {
    markAttempt(song.id, force);
    return null;
  }

  // B 落库:写回 cover_art,一次下载永久命中
  if (getSettingBool("cover.persist", true)) {
    try { sqlite.prepare("UPDATE songs SET cover_art = ? WHERE id = ?").run(ref, song.id); } catch { /* ignore */ }
  }
  return ref;
}

const prefetchCoverInflight = new Set<string>();

/**
 * 播放触发时后台主动补封面：不阻塞起播/歌词响应，不依赖客户端是否请求 getCoverArt。
 * 仅处理 web/webdav 缺封面歌曲；失败沿用 fetchCoverForSong 的 10 分钟重试门控。
 */
export function prefetchCoverForSong(song: CoverSongInput): void {
  if (!song?.id) return;
  // 已有 cover_art 但文件失效时同样视为缺封面,重新走按需补全(见 fetchCoverForSong)。
  if (song.coverArt && resolveCoverFile(song.coverArt)) return;
  if (song.type !== "web" && song.type !== "webdav") return;
  if (prefetchCoverInflight.has(song.id) || attempts.has(song.id)) return;
  prefetchCoverInflight.add(song.id);
  void fetchCoverForSong(song, false)
    .then((ref) => {
      if (ref) log.info(`[cover] 播放时主动补封面成功 song=${song.id} ref=${ref}`);
    })
    .catch((e: any) => log.warn(`[cover] 播放时主动补封面失败 song=${song.id}: ${e?.message || e}`))
    .finally(() => prefetchCoverInflight.delete(song.id));
}

/** 按 songId 查库后触发主动补封面（供 QueueController 起播钩子使用）。 */
export function prefetchCoverForSongById(songId: string): void {
  if (!songId || prefetchCoverInflight.has(songId) || attempts.has(songId)) return;
  try {
    const row: any = db.select().from(songs).where(eq(songs.id, songId)).get();
    if (!row || row.kind === "study") return;
    prefetchCoverForSong(row as CoverSongInput);
  } catch (e: any) {
    log.warn(`[cover] 播放时查询歌曲失败 song=${songId}: ${e?.message || e}`);
  }
}

/**
 * 后台封面回填:导入/链接的歌曲若缺封面,经 coverProvider 插件按歌名搜索
 * 补齐并落库。全局限流(≤2 并发,与导入共用 withCoverLimit),不阻塞导入。
 * 无 coverProvider(如测试环境)或无可补歌曲时立即返回。
 * @returns { ok, fail } 命中并落库 / 未取到封面的数量。
 */
export async function runCoverBackfill(songIds: string[]): Promise<{ ok: number; fail: number }> {
  if (!hasCoverProvider() || songIds.length === 0) return { ok: 0, fail: 0 };
  const targets = db.select().from(songs).where(inArray(songs.id, songIds)).all()
    .filter((s: any) => !s.coverArt);
  if (targets.length === 0) return { ok: 0, fail: 0 };
  let next = 0;
  let ok = 0;
  let fail = 0;
  const worker = async () => {
    while (next < targets.length) {
      const s = targets[next++];
      try {
        const ref = await withCoverLimit(() => fetchCoverForSong(s, true));
        if (ref) ok++; else fail++;
      } catch {
        fail++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(2, targets.length) }, () => worker()));
  return { ok, fail };
}
