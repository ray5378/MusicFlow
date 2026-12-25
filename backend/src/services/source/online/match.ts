// ==================== Auto-match unmatched playlist tracks via online source ====================
//
// For playlist entries that couldn't be matched to the local library
// (songId=null, playable=0, "曲库中未找到"), search the configured online source
// provider (go-music-dl), import the best hit as an online DB song (type="web"),
// then link it back to the playlist entry so it becomes playable.

import { db, sqlite } from "../../../db/index.js";
import { playlistSongs } from "../../../db/schema.js";
import { eq } from "drizzle-orm";
import { refreshPlaylistCounts, strictNormEquals, withinBudget, summarizeError } from "../../plugin/shared.js";
import { matchSongsToLibrary } from "../../plugin/libraryMatch.js";
import { batchConcurrency, sleep, sleepBetweenBatch } from "../../plugin/batchPacer.js";
import { isBackgroundTask } from "../../../utils/backgroundTaskContext.js";
import { withSqliteBusyRetry } from "../../../utils/sqliteBusy.js";
import { runCoverBackfill } from "../../covers.js";
import { OnlineSongResult } from "./types.js";
import { importOnlineSong, importOnlineSongs } from "./service.js";
import { passesImportGate } from "./importGate.js";
import { getSearchFallbackConfig, type SearchFallbackConfig } from "./searchFallback.js";
import { isSearchNegativeCached, markSearchNegative, clearSearchNegativeCache } from "./searchNegativeCache.js";
// 阶段 4B:跨用户副本/跨轮次共享的在线匹配结果缓存。scope 含候选链配置指纹,
// 音源/匹配插件配置变更即失效;只缓存 matched/no-match,error 不缓存。
import { matchCacheScope, sharedMatchKey, getSharedMatch, setSharedMatch } from "../../smartShuffle/matchSharedCache.js";

export interface MatchTarget {
  entryId: number;
  title: string;
  artist: string;
  album?: string;
  duration?: number; // ms
  // 注:曾有的 externalSongId(平台 id 直通)已废除——所有条目一律搜索+门禁交叉比对。
}

export interface MatchOutcome {
  entryId: number;
  title: string;
  status: "matched" | "no-match" | "error";
  songId?: string;
  matchedSource?: string;
  matchedName?: string;
  message?: string;
}

// Normalize artist into a set of tokens: go-music-dl returns combined artists
// ("周杰伦、温岚、吴宗宪") while the wanted track may be just "周杰伦".
function artistTokens(artist: string): string[] {
  return (artist || "")
    .split(/[/、&,；;，.&]|feat\.|ft\./i)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 已知平台 id 直通已废除(v2.3.0 导入命中门禁):
 * 上游歌单自带的 source:id 不再免搜索直接导入——元数据冒名的假源(合辑冒名
 * 翻唱等)正是经这条道混入库的(如 QQ 私人歌单里的《我们的歌》/K情歌 5)。
 * 现在所有条目一律经在线搜索 + 导入命中门禁(passesImportGate)交叉比对,
 * 搜不到全命中候选就保持未匹配占位,绝不落库。
 */

// Score a provider candidate against a wanted track. Higher is better.
function scoreCandidate(cand: OnlineSongResult, t: MatchTarget): number {
  let score = 0;

  // 歌名严格对齐:只保留中英文归一后的全串相等(后缀原样保留,有后缀只能配带相同
  // 后缀、无后缀只能配无后缀),仅大小写/符号/空白/全角半角放宽。
  // 假名/谚文/纯符号标题归一为空串,strictNormEquals 原文回退全等——否则任意
  // 两个非中英文标题会被判成相等(+20 分误匹配)。
  const titleStrict = strictNormEquals(cand.name, t.title || "");
  if (titleStrict) score += 20;

  const wantArtists = artistTokens(t.artist);
  const candArtists = artistTokens(cand.artist);
  if (wantArtists.length > 0) {
    const allMatch = wantArtists.every((a) =>
      candArtists.some((ca) => a === ca || a.includes(ca) || ca.includes(a)));
    if (allMatch) score += 8;
    else {
      const first = wantArtists[0];
      if (candArtists.some((ca) => first === ca || first.includes(ca) || ca.includes(first))) score += 4;
    }
  }

  // externalDuration is in ms; cand.duration is in seconds.
  if (t.duration && cand.duration) {
    const diff = Math.abs(cand.duration * 1000 - t.duration);
    if (diff < 5000) score += 10;
    else if (diff < 15000) score += 5;
  }

  // 专辑软加分(仅排序用;硬门禁在 passesImportGate):同歌名同歌手多版本时,
  // 专辑一致者优先——减少「K情歌合辑」类冒名候选排在前面挤掉正版的机会。
  if (t.album && cand.album) {
    if (strictNormEquals(cand.album, t.album)) score += 6;
  }

  return score;
}

/**
 * Link a previously-unmatched playlist entry to an online song and refresh that
 * playlist's display counts.
 */
function linkPlaylistEntry(playlistId: string, entryId: number, songId: string) {
  db.update(playlistSongs)
    .set({ songId, playable: 1, unavailableReason: null })
    .where(eq(playlistSongs.id, entryId))
    .run();
  // 共享宿主服务(playlistSync 导出的单聚合查询实现),与导入/插件歌单计数一致。
  refreshPlaylistCounts(playlistId);
}

/**
 * 搜索结果缓存条目(searchBestMatch 复用)。key 由 (title,artist) 归一化得出。
 * 同一歌单内的重复标题/歌手(同专辑多曲、不同 source id 的同一首歌)不必重复
 * 在线搜索——命中直接沿用 first 结果,省下网络往返与搜索打分 CPU。
 */
export interface MatchProviderCandidate {
  providerId: string; // 进 trace 与日志用(如 go-music-dl / lx-source)
  config: any;
  provider: any;
}

/** searchBestMatch 的返回形状(候选链复用时避免重复写字面量)。 */
type SearchBestResult = Awaited<ReturnType<typeof searchBestMatch>>;

export interface SearchMatchCache {
  status: "matched" | "no-match" | "error";
  best?: OnlineSongResult;
  score?: number;
  message?: string;
}

/**
 * 搜索 + 打分选 best(不落库)。供批量匹配(两阶段:先搜索收集,后批量导入)
 * 与单首实时匹配(match-track)复用——批量场景下避免逐首导入带来的
 * 每首独立计数刷新 + 独立去重查询(DB 阻塞放大)。
 *
 * @param cache 批内可选结果缓存(按 (title,artist) 归一化 key 记忆)。传入时,
 *              同一歌单内重复的标题重复搜索直接复用首次结果;未传则每次真实搜索
 *              (单首实况匹配路径,保持原行为)。缓存只记忆资源结果,不记忆 DB 产物。
 */
/**
 * 上一跳失败之后,开关是否允许继续换下一个插件。
 *
 *  空结果由 fallbackOnEmpty 管、抛错由 fallbackOnError 管(两个独立开关);
 *  关掉就必须**在发下一个请求之前**停手,而不是等请求发出去才判定。
 *  last 为 null(还没试过任何候选)时恒允许。
 */
function canContinueAfter(cfg: SearchFallbackConfig, last: SearchBestResult | null): boolean {
  if (!last) return true;
  return last.status === "no-match" ? !!cfg.fallbackOnEmpty : !!cfg.fallbackOnError;
}

/** 失败原因摘要(只留插件自己的 message,不吐上游原文)。 */
function failSegment(label: string, r: SearchBestResult | null, fallbackMsg: string): string {
  return `${label}(${r?.message || fallbackMsg})`;
}

/**
 * 「可用」判定:通过导入门禁并拿到最佳候选(与 searchBestMatch 的返回契约一致)。
 *
 *  刻意用普通 boolean 而不是类型谓词:声明类型就等于谓词类型时,谓词的 else 分支
 *  会被收窄成 never(TS 会认为「不可能是 SearchBestResult」),下游读 .message 直接
 *  编译不过 —— 这里取不到可用结果后还要拼兜底轨迹,必须能读到那一支的字段。
 */
function isUsableMatch(r: SearchBestResult | null | undefined): boolean {
  return !!r && r.status === "matched" && !!r.best;
}

/**
 * 带跨插件兜底的在线搜索:候选链按序试,首个「通过导入门禁的可用结果」即返回;
 * 全部耗尽回传最后一个候选的结果,并把兜底轨迹拼进 message。
 *
 *  为什么不用 shared.ts 的 runSourceFallback:那套 runner 的 onEmpty / onError 只能
 *  「记一笔轨迹」,表达不了「开关关掉就不要换候选」的两种粒度 —— fallbackOnEmpty 和
 *  fallbackOnError 是 core-search-fallback 里两个独立开关(分别管空结果与抛错),
 *  关掉其中一个必须就地停止,而不是照常往下试。这里沿用 runner 的同一套闸门语义
 *  (每候选预算 budgetMs + 最多试 maxCandidates 个),并直接复用它的 withinBudget /
 *  summarizeError,不重新实现超时与摘要。
 *
 *  三个刻意的行为边界:
 *  - **单候选零包装**:候选只有 1 个(绝大多数部署只装了一个搜索插件)时直接走
 *    searchBestMatch,不套预算、不换实现 —— 全量回归据此比对改动前后逐字段等价。
 *  - **首候选不吃预算**:预算的计时起点是「首候选跑完之后」(不是进函数那一刻),
 *    首选沿用原路径(其自身超时由插件自己管),避免「主插件慢但合法」被闸门误杀。
 *    线上 apple-music 单搜一次就 20s+,预算若从进函数开始计时,兜底请求还没发出
 *    预算就已经归零 → 跨插件兜底静默失效、直接 502 —— 这正是要修的缺陷。
 *  - **每个兜底候选各自拿满一个 budgetMs**:预算不再是一个「整条链的总时长上限」,
 *    而是单个兜底候选的超时上限(从该候选自己的起点计时);整体仍然有界
 *    (≤ maxCandidates × budgetMs),闸门顺序也保持在发请求之前。
 *
 *  与 /api 搜索路由那层(core-search-fallback)是同一套开关、同一份配置,两条链路
 *  行为一致;差别只在调用层(这里是逐条匹配,另一处是一次搜索)。
 */
export async function searchBestMatchWithFallback(
  candidates: MatchProviderCandidate[],
  want: MatchTarget,
  cache?: Map<string, SearchMatchCache>,
  cfgOverride?: Partial<SearchFallbackConfig>,
): Promise<SearchBestResult> {
  const list = Array.isArray(candidates)
    ? candidates.filter((c): c is MatchProviderCandidate => !!c && typeof c === "object")
    : [];
  if (list.length === 0) {
    return { entryId: want.entryId, title: want.title, status: "error", message: "无可用的在线匹配插件(候选为空)" };
  }
  const head = list[0]!;
  if (list.length === 1) return searchBestMatch(head.providerId, head.config, head.provider, want, cache);

  // 配置可注入:调用方(含单测)能覆盖 core-search-fallback 的三个开关,不必改库。
  const cfg = { ...(await getSearchFallbackConfig()), ...(cfgOverride ?? {}) };
  // 兜底预算的计时起点:首候选(主插件)跑完之后才起算(循环里 i>0 首次进入时赋值)。
  // 刻意不拿进函数那一刻计时 —— 首选慢/超时正是兜底要解决的问题,拿它扣兜底预算
  // 等于在兜底发请求之前把它掐死(见上方行为边界说明)。
  let fallbackAt: number | null = null;
  const remain = (): number => Math.max(0, cfg.budgetMs - (Date.now() - (fallbackAt ?? Date.now())));
  const rawLimit = Math.floor(Number(cfg.maxCandidates));
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, list.length) : list.length;
  const trace: string[] = [];

  /** 跑一个候选:抛错原地转成 error 结果(不往调用方冒),好让整条链统一处理。 */
  const attempt = async (c: MatchProviderCandidate): Promise<SearchBestResult> => {
    try {
      return await searchBestMatch(c.providerId, c.config, c.provider, want, cache);
    } catch (e) {
      return { entryId: want.entryId, title: want.title, status: "error", message: summarizeError(e) };
    }
  };

  /**
   * 跑一个**兜底**候选:受 cfg.budgetMs 约束(从该候选自己的起点计时,超时即放弃
   * 这一跳),超时/抛错都原地收敛成 error 结果 —— 预算超时是 withinBudget 投出的
   * 外层拒绝,attempt 的 try/catch 兜不到它,不在此收敛的话整条链会把异常冒给调用方,
   * 兜底就变成「超时即 502」而不是「这一跳失败、换下一跳」。
   */
  const attemptWithinBudget = async (c: MatchProviderCandidate): Promise<SearchBestResult> => {
    try {
      return await withinBudget(attempt(c), Number(cfg.budgetMs));
    } catch (e) {
      return { entryId: want.entryId, title: want.title, status: "error", message: summarizeError(e) };
    }
  };

  // 首候选也走同一条循环:开关把关只此一处(早先在首候选后另加了一份,
  // 结果循环里那条守卫永远轮不到 —— 死代码,变异测试也抓不到)。
  let last: SearchBestResult | null = null;
  for (let i = 0; i < limit; i++) {
    const c = list[i]!;
    if (i > 0) {
      // 兜底阶段才起表:预算从首候选之后开始计量,首选的耗时不占兜底预算
      if (fallbackAt === null) fallbackAt = Date.now();
      // 兜底阶段才有闸门:总开关 / 预算耗尽 / 上一跳的失败被开关否掉 —— 都在此拦下,
      // 且必须在发请求之前判定,否则多余请求已经打出去了。
      if (!cfg.enabled || remain() <= 0) break;
      if (!canContinueAfter(cfg, last)) break;
      // 该候选自己的预算(不是「整条链的剩余」):慢源拖不垮后面的兜底候选
      last = await attemptWithinBudget(c);
    } else {
      // 首候选不吃兜底预算(其超时由插件自己管),避免慢但合法的源被预算闸门误杀
      last = await attempt(c);
    }
    if (isUsableMatch(last)) return last;
    // 记轨迹:全耗尽时调用方要能看出首选是谁、为什么没成(不是一句笼统「搜索失败」)
    trace.push(failSegment(c.providerId, last, "空结果"));
  }
  if (last && trace.length > 0) {
    const suffix = ` + (兜底轨迹: ${trace.join(" → ")})`;
    return last.status === "matched" ? last : { ...last, message: `${last.message || ""}${suffix}` };
  }
  return last ?? { entryId: want.entryId, title: want.title, status: "error", message: "首选匹配插件失败且无兜底轨迹" };
}

export async function searchBestMatch(
  providerId: string,
  config: any,
  provider: any,
  want: MatchTarget,
  cache?: Map<string, SearchMatchCache>,
): Promise<{ entryId: number; title: string; status: "matched" | "no-match" | "error"; best?: OnlineSongResult; score?: number; message?: string }> {
  // P0 直通已在上层(onlineSongFromExternalId)拦截;到这里的都是需要服务端搜索的。
  // 缓存键用原文 trim+lowercase(不用 normalizeTitleStrict):假名/纯符号标题
  // 归一后全是空串,不同歌会共享同一缓存键导致跨歌错配;原文键永不碰撞。
  // key 带 providerId:批内缓存原本只按 (title,artist) 记,跨插件兜底时主候选把
  // no-match 写进同一个 key,兜底候选会被直接短路成 no-match —— 兜底就永远不生效。
  const cacheKey = cache
    ? `${String(providerId || "").trim()}|${String(want.title || "").trim().toLowerCase()}|${String(want.artist || "").trim().toLowerCase()}`
    : "";
  if (cache && cache.has(cacheKey)) {
    const hit = cache.get(cacheKey)!;
    return { entryId: want.entryId, title: want.title, status: hit.status, best: hit.best, score: hit.score, message: hit.message };
  }

  const query = [want.title, want.artist].filter(Boolean).join(" ").trim();
  if (!query) return { entryId: want.entryId, title: want.title, status: "no-match", message: "缺少歌曲标题" };
  if (!provider.search) return { entryId: want.entryId, title: want.title, status: "error", message: "provider 不支持搜索" };

  const search = await provider.search(config, { query });
  if (!search.songs.length) return { entryId: want.entryId, title: want.title, status: "no-match", message: "未搜索到结果" };

  const ranked = search.songs
    .map((s: OnlineSongResult) => ({ s, score: scoreCandidate(s, want) }))
    .sort((a: { score: number }, b: { score: number }) => b.score - a.score);

  const best = ranked[0]!;
  // 绑定门禁 = 导入命中门禁(passesImportGate):规范化标题 + 歌手(强制)+
  // 专辑一致(开关)+ 时长容差全命中才允许绑定/导入。此前只查标题全串相等 +
  // 首位歌手 + score≥15,专辑/时长无门禁,合辑冒名假源(标题/歌手/时长全对上)
  // 会被误绑——现统一收口到门禁,维度语义见 importGate.ts。
  const gate = passesImportGate(
    {
      title: want.title || "",
      artist: want.artist,
      album: want.album,
      duration: (want.duration || 0) / 1000, // ms → 秒
    },
    best.s,
  );
  if (!gate.ok) {
    const out = { entryId: want.entryId, title: want.title, status: "no-match" as const, message: `未通过导入门禁[${gate.reason}]:${gate.detail || ""}(最佳候选:${best.s.name})` };
    if (cache) cache.set(cacheKey, { status: "no-match", message: out.message });
    return out;
  }
  const out = { entryId: want.entryId, title: want.title, status: "matched" as const, best: best.s, score: best.score };
  if (cache) cache.set(cacheKey, { status: "matched", best: best.s, score: best.score });
  return out;
}

// Attempt to match a single unmatched track via the online provider, importing
// the best hit and linking it to that playlist entry.
export async function matchToOnlineSong(
  providerId: string,
  config: any,
  provider: any,
  playlistId: string,
  want: MatchTarget,
  candidates?: MatchProviderCandidate[],
): Promise<MatchOutcome> {
  try {
    // 平台 id 直通已废除:一律走搜索 + 门禁交叉比对(假源正是从直通混入的)。
    const m = await searchBestMatchWithFallback(
      candidates ?? [{ providerId, config, provider }],
      want,
    );
    if (m.status !== "matched" || !m.best) {
      return { entryId: want.entryId, title: want.title, status: m.status, message: m.message };
    }
    const res = await importOnlineSong(providerId, m.best, { gate: "verified" });
    if (!res.success || !res.songId) {
      return { entryId: want.entryId, title: want.title, status: "error", message: res.error || "导入失败" };
    }
    linkPlaylistEntry(playlistId, want.entryId, res.songId);
    void runCoverBackfill([res.songId]).catch(() => {});
    return {
      entryId: want.entryId, title: want.title, status: "matched", songId: res.songId,
      matchedSource: m.best.source, matchedName: m.best.name,
      message: res.deduped ? "已导入(去重)" : "已导入",
    };
  } catch (e: any) {
    return { entryId: want.entryId, title: want.title, status: "error", message: e.message || "匹配失败" };
  }
}

/**
 * Match all currently-unmatched entries of a playlist through the online provider.
 * Works for any playlist with loose (external) entries, imported or not.
 *
 * 两阶段(P0 优化,解决「导入时前台卡死」)+ 节流(P0/P1/P2 批量节拍器):
 *   阶段1 搜索+打分(不落库),每 10 首 sleepBetweenBatch()——主动睡眠让 CPU 真正
 *         空闲(区别于 setImmediate 只让事件循环插空),前台请求(播放器轮询/stream/
 *         歌单加载)有喘息;并发走 batchConcurrency()(档位 + ELD 自适应);
 *   阶段2 批量导入所有命中(importOnlineSongs:批量 dedup + 计数集合去重刷新一次)
 *         + 事务批量链接条目(每 TX_CHUNK 首一个事务,锁粒度更细)+ 歌单计数刷新
 *         一次——DB 阻塞从「每首 5-8 次」降到「整歌单一次」,封面下载走全局限流。
 *   全局闸(acquireBatchLock): 由调用方(jobRunner / auto-match)持有,保证全进程
 *         同时只跑 1 个批量任务,消除多任务叠加。
 */

export async function matchUnmatchedPlaylistEntries(
  providerId: string,
  config: any,
  provider: any,
  playlistId: string,
  onProgress?: (done: number, total: number, outcome: MatchOutcome) => void,
  candidates?: MatchProviderCandidate[],
  opts?: { bypassNegativeCache?: boolean },
): Promise<{ total: number; matched: number; noMatch: number; error: number; results: MatchOutcome[] }> {
  const entries = db.select().from(playlistSongs)
    .where(eq(playlistSongs.playlistId, playlistId))
    .all()
    .filter((e) => !e.playable && !e.songId && (e.externalTitle || "").trim());

  const results: MatchOutcome[] = new Array(entries.length);
  const matchedByEntry = new Map<number, { best: OnlineSongResult; fp: string; title: string }>();
  // 阶段0 库内短路命中(entryId -> songId);matched 由阶段0/阶段2 分别累加。
  const localById = new Map<number, string>();
  let matched = 0;
  let next = 0;
  let done = 0;
  let noMatch = 0, error = 0;

  // ---- 阶段0:库内优先短路(与插件榜单同步的 matchLocal 同阈值) ----
  // 曲库中已有「归一化标题精确相等 + 歌手互相包含」的行时直接绑定旧行:不消耗
  // 在线搜索、不过 importGate。在线门禁要求条目与在线候选的标题全串严格相等,
  // 带译名/版本后缀的条目(「... (炽日将烬)(feat. ...)」)永远差一个字符,导致
  // matched 恒为 0、补齐链路不可达;库内短路正是这条链路的兜底(与插件导入歌单
  // 时的 matchLocal 行为对齐)。
  // 代价:libraryMatch 只索引 group_key 非空的 songs 行,分组关闭的存量行短路
  // 不命中,自然回退到在线搜索;索引按 count+max(rowid) 探针失效,全量扫描只在
  // 首次调用发生(进程级缓存),可忽略。
  {
    const localHits = matchSongsToLibrary(
      entries.map((e) => ({
        title: e.externalTitle || "",
        artist: e.externalArtist || "",
        album: e.externalAlbum || undefined,
        // externalDuration 是毫秒,libraryMatch 的时长容差按秒。
        duration: e.externalDuration ? Math.round(e.externalDuration / 1000) : null,
      })),
    );
    for (let i = 0; i < entries.length; i++) {
      const sid = localHits[i];
      if (!sid) continue;
      localById.set(entries[i].id, sid);
      results[i] = {
        entryId: entries[i].id,
        title: entries[i].externalTitle || "",
        status: "matched",
        songId: sid,
        message: "库内已有,直接绑定(不进在线搜索)",
      };
    }
  }

  // ---- 阶段1:并发搜索 + 打分(不落库),每 10 首让行 ----
  // 后台自动匹配(shared.ts 以 auto-match 上下文包裹)降为单并发 + 逐首间隔,
  // 配合宿主 HTTP 的后台按 host 节流,避免后台匹配把上游打到 429。
  const bgMatch = isBackgroundTask();
  const BG_MATCH_DELAY_MS = (() => {
    const v = Number(process.env.MF_BG_MATCH_DELAY_MS);
    return Number.isFinite(v) && v >= 0 ? v : (process.env.NODE_ENV === "test" ? 0 : 150);
  })();
  // 批内结果缓存:同一歌单里重复 (title,artist)(同专辑多曲、多 source id 的同一首)
  // 只发一次真实在线搜索,后续命中直接沿用 first 结果(截断重复网络往返 + 打分 CPU)。
  // 注意:平台 id 直通已废除——所有条目(含带 source:id 的)一律搜索 + 门禁交叉比对。
  const searchCache = new Map<string, SearchMatchCache>();
  // 跨副本/跨轮次共享缓存 scope:候选链配置指纹,配置变更即失效(不复用旧结果)。
  const sharedScope = matchCacheScope(candidates ?? [{ providerId, config, provider }]);
  let searchedSinceSleep = 0;
  // 连续搜索异常熔断:同一轮里连续 N 条都抛错(上游宕机/超时/429)时,剩余条目直接
  // 标记 error 跳过,不再逐条等超时;不写负缓存,下一轮仍会重试。
  const SEARCH_ERROR_CIRCUIT_LIMIT = 5;
  let consecutiveSearchErrors = 0;
  const worker = async () => {
    while (next < entries.length) {
      const i = next++;
      const e = entries[i];
      const target: MatchTarget = {
        entryId: e.id,
        title: e.externalTitle || "",
        artist: e.externalArtist || "",
        album: e.externalAlbum || undefined,
        duration: e.externalDuration || undefined,
      };
      // 库内已有同名同歌手的行 -> 直接绑旧行,不再消耗在线搜索、不受 importGate 约束。
      const localSongId = localById.get(e.id);
      if (localSongId) {
        results[i] = { entryId: target.entryId, title: target.title, status: "matched", songId: localSongId, message: "库内已有,直接绑定" };
        matched++;
        done++;
        onProgress?.(done, entries.length, results[i]);
        continue;
      }

      // 负缓存:带 externalSongId 的占位条目近期在线搜索已失败 → 直接跳过搜索(阶段0 库内匹配仍优先)。
      const cands = candidates ?? [{ providerId, config, provider }];
      const ncScope = cands.map((c) => c.providerId).join(",");
      const ncBase = e.externalSongId ? `auto:${ncScope}:${String(e.externalSongId)}` : "";
      const ncKey = ncBase && !opts?.bypassNegativeCache ? ncBase : "";
      if (ncKey && isSearchNegativeCached(ncKey)) {
        results[i] = { entryId: target.entryId, title: target.title, status: "no-match", message: "负缓存命中(近期搜索无结果),跳过在线搜索" };
        noMatch++;
        done++;
        onProgress?.(done, entries.length, results[i]);
        continue;
      }

      if (consecutiveSearchErrors >= SEARCH_ERROR_CIRCUIT_LIMIT) {
        results[i] = { entryId: target.entryId, title: target.title, status: "error", message: "在线搜索连续失败,本轮已熔断跳过(未写负缓存)" };
        error++;
        done++;
        onProgress?.(done, entries.length, results[i]);
        continue;
      }

      // 跨副本/跨轮次共享缓存:先按曲目键查,命中直接复用(matched/no-match 均可),
      // 不再打在线源。force(bypassNegativeCache)时跳过,保证手动刷新真重搜。
      const sharedKey = sharedMatchKey(sharedScope, target);
      const sharedHit = opts?.bypassNegativeCache ? undefined : getSharedMatch(sharedScope, sharedKey);
      let m: SearchBestResult;
      if (sharedHit) {
        m = { entryId: target.entryId, title: target.title, status: sharedHit.status, best: sharedHit.best, score: sharedHit.score, message: sharedHit.message };
      } else {
        try {
          m = await searchBestMatchWithFallback(
            cands,
            target,
            searchCache,
          );
          // error 不写共享缓存(瞬时故障不放大);setSharedMatch 内部也会再挡一道。
          setSharedMatch(sharedScope, sharedKey, { status: m.status, best: m.best, score: m.score, message: m.message });
        } catch (e: any) {
          m = { entryId: target.entryId, title: target.title, status: "error", message: `在线搜索异常:${e?.message || e}` };
        }
      }
      if (m.status === "error") consecutiveSearchErrors++;
      else consecutiveSearchErrors = 0;
      if (m.status === "matched" && m.best) {
        if (ncBase) clearSearchNegativeCache(ncBase);
      } else if (m.status === "no-match" && ncBase) {
        markSearchNegative(ncBase);
      }
      // 节流:每 10 首主动睡眠(batchPacer:档位 + ELD 自适应),让 CPU 真正空闲,
      // 前台轮询/stream 有喘息;全速档 sleepMs=0 即退回旧行为。
      searchedSinceSleep++;
      if (bgMatch) {
        if (BG_MATCH_DELAY_MS > 0) await sleep(BG_MATCH_DELAY_MS);
      } else if (searchedSinceSleep % 10 === 0) {
        await sleepBetweenBatch();
      }
      if (m.status === "matched" && m.best) {
        matchedByEntry.set(e.id, { best: m.best, fp: `${providerId}:${m.best.source}:${m.best.id}`, title: target.title });
        results[i] = { entryId: target.entryId, title: target.title, status: "matched", matchedSource: m.best.source, matchedName: m.best.name, message: "搜索命中并通过导入门禁,待导入" };
      } else {
        results[i] = { entryId: target.entryId, title: target.title, status: m.status, message: m.message };
        if (m.status === "no-match") noMatch++;
        else error++;
      }
      done++;
      onProgress?.(done, entries.length, results[i]);
    }
  };

  const workers = Array.from({ length: Math.max(1, Math.min(bgMatch ? 1 : batchConcurrency(), entries.length)) }, () => worker());
  await Promise.all(workers);

  // ---- 阶段2:批量导入所有命中(批量 dedup + 计数去重刷新一次)+ 分块事务链接 ----
  const TX_CHUNK = 100;
  // 阶段2a:库内短路命中落库(不经 importOnlineSongs——旧行早已可用)。
  if (localById.size > 0) {
    const pairs = Array.from(localById.entries());
    for (let off = 0; off < pairs.length; off += TX_CHUNK) {
      const chunk = pairs.slice(off, off + TX_CHUNK);
      await withSqliteBusyRetry("auto-match 库内短路绑定", () => {
        sqlite.transaction(() => {
          const ids = chunk.map((c) => c[0]);
          const idPh = ids.map(() => "?").join(",");
          const songCases = chunk.map(() => "WHEN ? THEN ?").join(" ");
          const songArgs: any[] = [];
          for (const c of chunk) songArgs.push(c[0], c[1]);
          sqlite
            .prepare(`UPDATE playlist_songs SET song_id = CASE id ${songCases} END, playable = 1, unavailable_reason = NULL WHERE id IN (${idPh})`)
            .run(...songArgs, ...ids);
        })();
      });
      if (off + TX_CHUNK < pairs.length) await sleepBetweenBatch();
    }
  }

  if (matchedByEntry.size > 0) {
    const imp = await importOnlineSongs(providerId, Array.from(matchedByEntry.values()).map((v) => v.best), { gate: "verified" });
    const byFp = new Map<string, string>();
    for (const s of imp.songs) byFp.set(s.fingerprint, s.id);

    // 只保留真正链接成功的 (entryId → songId) 对(byFp 命中的)。
    const linkPairs = Array.from(matchedByEntry.entries())
      .map(([entryId, v]) => ({ entryId, songId: byFp.get(v.fp) }))
      .filter((x): x is { entryId: number; songId: string } => !!x.songId);
    matched += linkPairs.length;

    // 分块事务链接:每块用【单条 CASE UPDATE】替掉逐 entry 的 N 次 UPDATE(prepare+run
    // 每次),块提交避免超大歌单单事务持锁时间过长。块间主动睡眠节流。
    const LINK_TX_CHUNK = 100;
    for (let off = 0; off < linkPairs.length; off += LINK_TX_CHUNK) {
      const chunk = linkPairs.slice(off, off + LINK_TX_CHUNK);
      await withSqliteBusyRetry("auto-match 链接回写", () => {
        sqlite.transaction(() => {
          const ids = chunk.map((c) => c.entryId);
          const idPh = ids.map(() => "?").join(",");
          const songCases = chunk.map(() => "WHEN ? THEN ?").join(" ");
          const songArgs: any[] = [];
          for (const c of chunk) songArgs.push(c.entryId, c.songId);
          // CASE id WHEN entry THEN song END → 每行写回各自 song_id;WHERE id IN 限定本块,
          // 未命中分支的 id 不会出现在 IN 内,因此 ELSE 分支不会被走到(缺省为 NULL 也无妨)。
          sqlite
            .prepare(`UPDATE playlist_songs SET song_id = CASE id ${songCases} END, playable = 1, unavailable_reason = NULL WHERE id IN (${idPh})`)
            .run(...songArgs, ...ids);
        })();
      });
      if (off + LINK_TX_CHUNK < linkPairs.length) await sleepBetweenBatch();
    }
    // 歌单计数整单刷新一次(替代每首刷新)。
    refreshPlaylistCounts(playlistId);

    // 回填 results(按 entries 顺序,entryId 关联)。
    for (let i = 0; i < entries.length; i++) {
      const v = matchedByEntry.get(entries[i].id);
      if (!v) continue;
      const songId = byFp.get(v.fp);
      if (songId) {
        results[i] = { entryId: entries[i].id, title: v.title, status: "matched", songId, matchedSource: v.best.source, matchedName: v.best.name, message: "已导入" };
      } else {
        results[i] = { entryId: entries[i].id, title: v.title, status: "error", message: "批量导入失败" };
        error++;
      }
    }

    // 封面回填由 importOnlineSongs 内部统一触发(见 service.ts);此处不再重复。
  }

  // 全库内短路(无在线导入)时 matchedByEntry 为空,上面的计数刷新会被整块跳过,
  // 歌单的「可播放数」就停在旧值——无条件兜底一次。
  refreshPlaylistCounts(playlistId);

  return { total: results.length, matched, noMatch, error, results };
}

/**
 * 上游歌单/整单导入的批量交叉比对(导入命中门禁第 4 条道)。
 *
 * 每日推荐同步、歌单/专辑搜索「加入库」等路径拿到的歌曲自带上游平台 id 与
 * 元数据,旧逻辑直接 importOnlineSongs 落库——元数据冒名的假源(如 QQ 私人
 * 歌单里的《我们的歌》/K情歌 5 合辑翻唱)正是经这条道混入库的。现改为:
 * 每首先按「标题+歌手」在线搜索,候选须通过导入命中门禁(passesImportGate),
 * 命中的以【搜索验证过的候选】导入(替换原上游对象),搜不到全命中候选则拒导。
 *
 * 2026-12 批量优化:搜索前先批量 matchSongsToLibrary——曲库已有同名同歌手行
 * 直接短路(不消耗在线搜索),通过可选返回 `libraryHits`(与入参等长,index→songId)
 * 与 `verifiedAt`(verified 对应入参下标)告知调用方绑定旧行;rejected 只统计
 * 在线核实被拒的曲目(库内命中不计 rejected)。
 *
 * 性能:批内 (title,artist) 结果缓存(重复标题只搜一次)+ batchConcurrency 并发
 * + sleepBetweenBatch 节流,与 matchUnmatchedPlaylistEntries 同节奏。
 */
export interface CrossVerifyResult {
  verified: OnlineSongResult[];
  rejected: number;
  /** 与入参等长的库内命中映射:index → 已有 songId;无命中为 null。空入参时不返回该字段(保持旧形状)。 */
  libraryHits?: (string | null)[];
  /** 与 verified 等长:verified[j] 来自入参 songs[verifiedAt[j]](供调用方恢复原顺序/合并)。 */
  verifiedAt?: number[];
}

export async function crossVerifySongs(
  providerId: string,
  config: any,
  provider: any,
  songs: OnlineSongResult[],
  opts?: { interactive?: boolean },
  candidates?: MatchProviderCandidate[],
): Promise<CrossVerifyResult> {
  const verified: OnlineSongResult[] = [];
  let rejected = 0;
  if (!Array.isArray(songs) || songs.length === 0) return { verified, rejected };

  // 阶段 0:库内优先短路(与 matchUnmatchedPlaylistEntries / 榜单 matchLocal 同语义)
  let libraryHits: (string | null)[];
  try {
    libraryHits = matchSongsToLibrary(
      songs.map((s) => ({
        name: s.name || (s as any).title || "",
        artist: s.artist || "",
        album: s.album || null,
        duration: typeof s.duration === "number" ? s.duration : null,
      })),
    );
    if (!Array.isArray(libraryHits) || libraryHits.length !== songs.length) {
      libraryHits = songs.map(() => null);
    }
  } catch {
    libraryHits = songs.map(() => null);
  }

  const byIndex: (SearchBestResult | null)[] = new Array(songs.length).fill(null);
  const pending: number[] = [];
  for (let i = 0; i < songs.length; i++) if (!libraryHits[i]) pending.push(i);

  const cache = new Map<string, SearchMatchCache>();
  let next = 0;
  const SEARCH_ERROR_CIRCUIT_LIMIT = 5;
  let consecutiveSearchErrors = 0;
  const worker = async () => {
    while (next < pending.length) {
      const i = pending[next++];
      const s = songs[i]!;
      const title = s.name || "";
      if (consecutiveSearchErrors >= SEARCH_ERROR_CIRCUIT_LIMIT) {
        byIndex[i] = { entryId: i, title, status: "error", message: "在线搜索连续失败,本轮已熔断跳过(未写负缓存)" };
        continue;
      }
      let m: SearchBestResult;
      try {
        m = await searchBestMatchWithFallback(
          candidates ?? [{ providerId, config, provider }],
          {
            entryId: i,
            title,
            artist: s.artist || "",
            album: s.album || undefined,
            duration: s.duration ? Math.round(s.duration * 1000) : undefined, // 秒 → ms
          },
          cache,
        );
      } catch (e: any) {
        m = { entryId: i, title, status: "error", message: `在线搜索异常:${e?.message || e}` };
      }
      if (m.status === "error") consecutiveSearchErrors++;
      else consecutiveSearchErrors = 0;
      byIndex[i] = m;
      // 节流:后台批量(每日推荐等)与 auto-match 同节奏(sleepBetweenBatch:档位 +
      // ELD 自适应);交互式导入(搜索加入库)走全速,不 sleep。
      if (!opts?.interactive) await sleepBetweenBatch();
    }
  };
  const workers = Array.from({ length: Math.max(1, Math.min(batchConcurrency(), Math.max(pending.length, 1))) }, () => worker());
  await Promise.all(workers);

  // 按入参顺序整理 verified(并发完成顺序不影响调用方合并原顺序)
  const verifiedAt: number[] = [];
  for (let i = 0; i < songs.length; i++) {
    if (libraryHits[i]) continue;
    const m = byIndex[i];
    if (m && m.status === "matched" && m.best) {
      verifiedAt.push(i);
      verified.push(m.best);
    } else {
      rejected++;
    }
  }
  return { verified, rejected, libraryHits, verifiedAt };
}
