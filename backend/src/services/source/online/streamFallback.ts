// ==================== Stream fallback (multi-source replay) ====================
//
// go-music-dl's platform parsers fail for some songs (e.g. an original QQ/kugou
// version may resolve to 404 while the same song exists and streams fine on
// netease). When /rest/stream proxies a web song and the original upstream URL
// fails, we search the same provider for an alternative version on another
// platform and stream that instead — so the track still plays.
//
// Fallbacks are memoized per song id (in memory) to avoid re-searching on every
// Range / next-play request.
//
// 2026-09-11 修复「永久拉黑」：两个缓存此前都没有 TTL，负结果一旦写入就永久有效
// （只靠 FIFO 上限 / 进程重启 / 内存回收清），而 ensurePlayableStream 里负缓存判断
// 又排在 probe(song.url) 之前 → 命中负缓存连原链都不再探。投屏场景下该曲被摘出队列
// 后设备不会拉流，/rest/stream 的「上游失败即逐出」自愈路径也不触发 ⇒
// **一次网络抖动就能让一首歌在本进程内永久播不出**。现改为：
//   ① 每条缓存带时间戳；② 正/负结果都有 TTL；
//   ③ probe 区分「明确不存在(403/404/410)」与「网络异常/超时」—— 后者不写负缓存。

import { getConfiguredProvider } from "./index.js";
import { OnlineSongResult } from "./types.js";
import { db } from "../../../db/index.js";
import { songs } from "../../../db/schema.js";
import { eq } from "drizzle-orm";
import { getEnabledSourcePlugins, getPluginManifest, getPluginConfig } from "../../../plugins/registry.js";
import type { PluginManifest } from "../../../plugins/types.js";
import { passesImportGate, getImportGateConfig, type ImportGateConfig } from "./importGate.js";
import { STREAM_FALLBACK_PLUGIN_ID } from "../../plugin/core/streamFallbackPlugin.js";
import { resolvePreferredSong } from "../preferredSource.js";
import { getEffectiveBaseUrl } from "../../baseUrl.js";
// 【实时播放链路白名单】本文件所有 isStreamSourceAllowed / getStreamSourcePriority 调用
// 只服务实时播放(换源 / 播放优选 / 探测 / 自动匹配),读取「媒体获取」页的
// stream.sourcePriority;与【下载/洗版链路】的 fetch.config.sourcePriority 完全独立,
// 不要把这里的白名单逻辑套到 services/fetch/candidates.ts(下载/洗版允许配置 lx-source)。
import { getStreamSourcePriority, isStreamSourceAllowed } from "./streamSourcePriority.js";
import { createLogger } from "../../../utils/logger.js";
import { fetchWholeSongBuffered } from "../bufferedFetch.js";

const log = createLogger("StreamFallback");

/** 读取换源兜底配置(core-stream-fallback 内置插件):enabled 总开关 + 元数据时长容差覆写。 */
function getFallbackConfig(): { enabled: boolean; durationTolerance: number } {
  const cfg = (getPluginConfig(STREAM_FALLBACK_PLUGIN_ID) || {}) as Record<string, unknown>;
  const tol = Number(cfg.durationTolerance);
  return {
    enabled: cfg.enabled !== false,
    durationTolerance: Number.isFinite(tol) && tol > 0 ? tol : 0,
  };
}

// ==================== 候选内容闸门 + 一次下载字节复用(2026-12-21 D/A) ====================
//
// 换源候选 probe 通过后，用**与预取判官同一套**判据整曲验证(magic / too-small /
// 标签身份 / 时长绝对差 2s 或码率 10s；fail-closed：解析不出判 unverifiable 同样拒绝)：
//   - verified   ：判官通过 ⇒ 本次抓到的整曲字节直接登记 membuf 供后续出流命中
//                  (只下载一次)，允许写回 songs.url / extra.streamSource / 1h 正缓存；
//   - rejected   ：判官判死(含 too-small / unverifiable) ⇒ 记 URL 冷却 + 清库内同条坏链，
//                  丢弃字节换下一候选（2026-12-25 起不再弱放行 too-small）；
//   - unverified ：取流失败/超时/预算不足/判官关闭 ⇒ 本次放行出流，但**不落库、
//                  不写 1h 正缓存**，只留短时临时记录(默认 60s)，下次请求或预取判官再验。
export const CANDIDATE_PROVISIONAL_TTL_MS = 60 * 1000;
export type CandidateGateOutcome = "verified" | "rejected" | "unverified";
export interface CandidateGateResult { outcome: CandidateGateOutcome; reason?: string; detail?: string }

/** 判死 URL 的短期冷却(默认 10 分钟)：冷却期内换源候选跳过该 URL、updateSongUrl 拒绝写回。 */
export const URL_DEAD_COOLDOWN_MS = 10 * 60 * 1000;
const URL_DEAD_CACHE_MAX = 2000;
const urlDeadCooldown = new Map<string, number>();

/** 登记一条已判死 URL(供冷却期跳过候选/拒绝写回)。 */
export function markUrlDead(url: string): void {
  const u = String(url || "");
  if (!u) return;
  urlDeadCooldown.set(u, Date.now());
  if (urlDeadCooldown.size > URL_DEAD_CACHE_MAX) {
    const oldest = urlDeadCooldown.keys().next().value;
    if (oldest !== undefined) urlDeadCooldown.delete(oldest);
  }
}

/** 该 URL 是否仍在判死冷却期内(惰性过期)。 */
export function isUrlInCooldown(url: string): boolean {
  const u = String(url || "");
  if (!u) return false;
  const at = urlDeadCooldown.get(u);
  if (at === undefined) return false;
  if (Date.now() - at >= URL_DEAD_COOLDOWN_MS) {
    urlDeadCooldown.delete(u);
    return false;
  }
  return true;
}

// ==================== 播放内容已验标记(seek/flow 直通不得绕过判官) ====================
// 正常起播整曲缓冲、预取、换源闸门在 judgeBuffer 通过后登记 (songId,url)；
// seek(timeOffset>0)/flow 等 buffering=false 的直通路径只有命中本标记才允许免缓冲，
// 否则仍须走整曲缓冲 + 内容判官（gmdl 持久直链与 lx-source 换源链一视同仁）。
const PLAY_CONTENT_VERIFIED_TTL_MS = 30 * 60 * 1000;
const PLAY_CONTENT_VERIFIED_MAX = 5000;
const playContentVerified = new Map<string, number>();

function playVerifiedKey(songId: string, url: string): string {
  return `${songId}\n${url}`;
}

export function markPlayContentVerified(songId: string, url: string): void {
  if (!songId || !url) return;
  playContentVerified.set(playVerifiedKey(songId, url), Date.now());
  if (playContentVerified.size > PLAY_CONTENT_VERIFIED_MAX) {
    const oldest = playContentVerified.keys().next().value;
    if (oldest !== undefined) playContentVerified.delete(oldest);
  }
}

export function isPlayContentVerified(songId: string, url: string): boolean {
  if (!songId || !url) return false;
  const k = playVerifiedKey(songId, url);
  const at = playContentVerified.get(k);
  if (at === undefined) return false;
  if (Date.now() - at >= PLAY_CONTENT_VERIFIED_TTL_MS) {
    playContentVerified.delete(k);
    return false;
  }
  return true;
}

export function clearPlayContentVerified(): void {
  playContentVerified.clear();
}

/** 换源候选内容闸门(整曲下载 → 内容确定性判官 → verified 登记 membuf 字节复用)。 */
async function gateCandidateContent(
  url: string,
  want: { title: string; artist: string; album: string; durationSec: number },
  budgetMs: number,
  songId: string,
): Promise<CandidateGateResult> {
  const budget = Math.min(Math.max(budgetMs, 0), PROBE_TIMEOUT_DEFAULT_MS);
  if (budget <= 0) return { outcome: "unverified", reason: "no-budget" };
  // 内容确定性判官永久开启：不存在关闭分支，任何候选都必须整曲下载后过 judgeBuffer。
  let r: Awaited<ReturnType<typeof fetchWholeSongBuffered>>;
  try {
    r = await fetchWholeSongBuffered(url, {}, {
      retries: 0,
      deadlineMs: budget,
      stallMs: Math.min(2500, budget),
    });
  } catch {
    return { outcome: "unverified", reason: "fetch-error" };
  }
  if (!r.ok) {
    log.info(`换源候选内容未验证(取流失败 kind=${r.kind}) ⇒ 本次放行不落库 url=${url.slice(0, 96)}`);
    return { outcome: "unverified", reason: `fetch-${r.kind}` };
  }
  const pc = await import("../prefetchCache.js");
  const { judgeBuffer } = await import("../../contentJudge/judge.js");
  // 换源闸门与预取/下载/洗版共用同一套内容判据（身份/时长/假成功/过小等）；
  // 唯一例外「无标签允许播放」默认开：仍须过音频头/体积/时长/码率/身份等其余限制，
  // 但只放行不落盘的本次播放——不写锚点、不写库/URL、不持久化缓存，下载仍拒绝无标签。
  let verifiedVia = "metadata";
  let taglessPlayback = false;
  {
    const verdict = await judgeBuffer(
      r.buf,
      want.durationSec > 0 ? want.durationSec : 0,
      { title: want.title, artist: want.artist, album: want.album },
      undefined,
      "play",
    );
    if (verdict.dead) {
      // 非例外死因（身份矛盾/试听片段/过小/无法核实/关闭开关后的无标签等）统一硬拒绝：
      // URL 冷却 + 清掉库内同一条持久坏链（仅当 songs.url === 该 URL）。
      markUrlDead(url);
      if (songId && !songId.startsWith("remote:")) clearDeadPersistedUrl(songId, url);
      const detail = verdict.detail ? ` (${verdict.detail})` : "";
      log.info(`换源候选内容不符 ⇒ 拒绝 url=${url.slice(0, 96)} reason=${verdict.reason}${detail}`);
      return { outcome: "rejected", reason: verdict.reason, detail: verdict.detail };
    }
    verifiedVia = verdict.via || "metadata";
    taglessPlayback = verdict.taglessPlayback === true;
    // 完全确定性通过才登记真实标签锚点；无标签播放例外不写锚点（歌词/封面/回写仍要确定）。
    if (!taglessPlayback && verdict.realTags && songId && !songId.startsWith("remote:")) {
      try {
        const { rememberRealTags } = await import("../../contentJudge/anchor.js");
        rememberRealTags(songId, verdict.realTags, "fallback");
      } catch { /* 锚点登记失败不影响出流 */ }
    }
  }
  // 标记该 (songId,url) 内容已验，供 seek/flow 的 buffering=false 直通路径判定。
  markPlayContentVerified(songId, url);
  // verified：这次下载的整曲字节直接进内存索引，后续出流 prefetchHit 命中，不再二次下载。
  if (songId && !songId.startsWith("remote:")) {
    try {
      const registered = await pc.registerVerifiedMemBuffer(r.buf, r.bytes, { songId });
      if (registered) {
        log.info(
          `换源候选内容已验证 ⇒ 登记整曲字节供复用 song=${songId} url=${url.slice(0, 96)} bytes=${r.bytes}` +
            ` via=${verifiedVia}`,
        );
      } else {
        log.warn(`换源候选内容已验证但字节登记失败 ⇒ 出流回退常规整曲缓冲 song=${songId} url=${url.slice(0, 96)}`);
      }
    } catch (e) {
      // 登记失败不影响已验证结论(出流侧会回退常规整曲缓冲)，但必须留痕以便真机取证。
      log.warn(`换源候选字节登记异常 ⇒ 出流回退常规整曲缓冲 song=${songId} err=${String(e)}`);
    }
  }
  if (taglessPlayback) {
    // 无标签播放例外：返回 unverified ⇒ 调用方只做本次内存/临时放行（provisional），
    // 不写 1h 正缓存、不回写 songs.url（不落库/不落盘）；但字节已在内存可复用。
    log.warn(
      `换源候选无标签播放例外 ⇒ 仅本次内存播放不落库 song=${songId} url=${url.slice(0, 96)}` +
        ` via=${verifiedVia}（已过音频头/体积/时长/码率/身份等其余限制，缺少标签无法保证完全一致）`,
    );
    return { outcome: "unverified", reason: "tagless-allowed" };
  }
  return { outcome: "verified" };
}

/** 统一组装判官期望身份(候选换源共用)。 */
function gateWant(song: { title?: string | null; artist?: string | null; album?: string | null; duration?: number | null }) {
  return {
    title: song.title || "",
    artist: song.artist || "",
    album: song.album || "",
    durationSec: Number(song.duration || 0) > 0 ? Number(song.duration) : 0,
  };
}

// Bounded in-memory caches. Both grow with every web song played, so enforce a
// FIFO cap to keep memory usage bounded on long-running servers.
const FALLBACK_CACHE_MAX = 2000;
const PLAYABLE_CACHE_MAX = 5000;

// ==================== 缓存 TTL(2026-09-11)====================
//
// 三档有效期，负结果/退避可由 core-pre-probe 插件配置覆写(configureStreamFallbackCache):
//   - 正结果:确认可播 → **1 小时**(ray 2026-09-11 定)。
//     注意它**不刷新 URL**,只避免重复探测:平台直链(实测约 20 分钟)失效后,
//     首次拉流会失败一次,由 /rest/stream 的「上游失败即 evictStreamFallbackCache」
//     自愈并重新换源 —— 所以正 TTL 取长只会**减少上游探测次数**,代价是"直到有人播
//     才发现链过期"这一次失败。此前是裸 Set 永不失效(比 1 小时更差),现改为带 TTL。
//   - 负结果:所有平台都没有可播候选 → 默认 **2 小时**后重新探测,**源恢复即自动
//     复活**(2026-10-27 用户拍板统一:此前默认 45s,靠 core-pre-probe 插件配置
//     negativeTtlSeconds(默认 7200)拉长 —— 现在模块默认与插件默认对齐,两类负缓存
//     (探测型 + 内容型 markUnplayable)读同一份可配置 TTL;持久死链播到即跳过,
//     不再每次重试几十秒,VIP/版权恢复后 2 小时内自动复活)。
//   - 网络异常:只短期退避,**不判定不可播**(网络抖动 ≠ 这首歌没有源)。
const PLAYABLE_TTL_DEFAULT_MS = 60 * 60 * 1000;
const NEGATIVE_TTL_DEFAULT_MS = 2 * 60 * 60 * 1000;
const TRANSIENT_BACKOFF_DEFAULT_MS = 5 * 1000;

/** 单曲探测超时默认值(毫秒)。预探测路径可传更短的值(不阻塞播放)。 */
export const PROBE_TIMEOUT_DEFAULT_MS = 12 * 1000;

/** 单次换源链路的总预算(毫秒):覆盖 search + 全部候选 probe + 纯 stream 插件 resolveStream。
 *  2026-12-16(性能):此前每个候选/插件各享独立 timeout(12s),lx-source 全源回退实测阻塞
 *  8.2s、叠加本尊搜索/探测可到十几秒。预算耗尽视为「不可判定」(写 transient 短期退避),
 *  绝不写 definitive 负缓存。
 *  2026-12-17(用户拍板):预算 6s → 15s。实测换源搜索 + lx-source 全源回退合计 8~9s,
 *  旧 6s 预算先耗尽 ⇒ budgetHit=true ⇒ 即使所有源都明确付费/404 也只写 transient,
 *  宽容尾巴放行后真实出流 404 ⇒ 客户端自动跳歌。放宽到 15s 让换源链完整跑完,
 *  明确全败时落到 definitive(自动跳下一首,无提示)。
 *  同步首字节链路（/rest/stream、/rest/stream-remote、/rest/dlna/stream 与投屏预检
 *  /v1/dlna/stream-url）与后台路径（probe/prefetch/judge）**统一用这 15s**：
 *  8s 会截断 lx-source 全源回退实测 8~9s 的主体，把可播歌误判成不可播。
 *  跨端看门狗按「15s 换源 + 8s 整曲缓冲首字节等待 + 15s ffmpeg 首字节 = 38s」最坏链对齐：
 *    - Web stall idle 档 45s（frontend/src/utils/stallWatchdog.ts）；
 *    - 客户端 idle 档 25s / loading 档 45s（MusicFlow-client player_watchdog_policy.dart）。 */
const FALLBACK_TOTAL_BUDGET_DEFAULT_MS = 15 * 1000;
const BUDGET_EXHAUSTED = Symbol("budget-exhausted");

/** 剩余预算与单步超时的较小值(<=0 表示预算已耗尽)。 */
function leftMs(deadline: number, capMs: number): number {
  const left = deadline - Date.now();
  return Math.max(0, Math.min(capMs, left));
}

/** 给外部调用套上总预算上限:超预算返回 BUDGET_EXHAUSTED(被丢下的 Promise 静默吞错)。 */
function raceWithBudget<T>(p: Promise<T>, ms: number): Promise<T | typeof BUDGET_EXHAUSTED> {
  if (ms <= 0) {
    p.catch(() => {});
    return Promise.resolve(BUDGET_EXHAUSTED);
  }
  return new Promise<T | typeof BUDGET_EXHAUSTED>((resolve, reject) => {
    const timer = setTimeout(() => resolve(BUDGET_EXHAUSTED), ms);
    (timer as { unref?: () => void }).unref?.();
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

let playableTtlMs = PLAYABLE_TTL_DEFAULT_MS;
let negativeTtlMs = NEGATIVE_TTL_DEFAULT_MS;
let transientBackoffMs = TRANSIENT_BACKOFF_DEFAULT_MS;

/** 覆写缓存 TTL(由 core-pre-probe 配置驱动;非法/缺省值保持原值)。 */
export function configureStreamFallbackCache(opts: {
  playableTtlMs?: number;
  negativeTtlMs?: number;
  transientBackoffMs?: number;
}): void {
  if (Number.isFinite(opts.playableTtlMs) && (opts.playableTtlMs as number) > 0) playableTtlMs = opts.playableTtlMs as number;
  if (Number.isFinite(opts.negativeTtlMs) && (opts.negativeTtlMs as number) > 0) negativeTtlMs = opts.negativeTtlMs as number;
  if (Number.isFinite(opts.transientBackoffMs) && (opts.transientBackoffMs as number) >= 0) transientBackoffMs = opts.transientBackoffMs as number;
}

// 搜索结果的源排序偏好:由源插件 manifest.sourcePreference 声明(核心不写死平台顺序)。
function getSourcePreference(providerId: string): string[] {
  return getPluginManifest(providerId)?.sourcePreference || [];
}

// Default fallback provider: the song's own pluginEntry if known, else the first
// enabled source plugin that declares the "stream" capability. Returns "" when no
// source plugin is available (no plugin → no fallback, behaviour-safe).
function defaultStreamProviderId(songPluginEntry?: string | null): string {
  if (songPluginEntry) return songPluginEntry;
  for (const { manifest } of getEnabledSourcePlugins()) {
    // 严格按「媒体获取」页 stream.sourcePriority 白名单:列表外插件绝不被调用。
    if (!isStreamSourceAllowed(manifest.id)) continue;
    if (manifest.capabilities.includes("stream")) return manifest.id;
  }
  return "";
}

// songId -> 换源结果。url=命中 URL / null=无替代源；at=写入时间；ttlMs=有效期
// (负结果与网络异常两种)；transient=true 表示"这是网络异常，不是判定不可播"；
// provisional=true 表示「本次放行不落库」的短时临时记录(闸门未验成,默认 60s)。
type FallbackEntry = { url: string | null; at: number; ttlMs: number; transient: boolean; provisional?: boolean };
const fallbackCache = new Map<string, FallbackEntry>();

function setFallback(key: string, url: string | null, opts?: { transient?: boolean; ttlMs?: number; provisional?: boolean }) {
  const transient = opts?.transient === true;
  fallbackCache.set(key, {
    url,
    at: Date.now(),
    ttlMs: opts?.ttlMs ?? (transient ? transientBackoffMs : negativeTtlMs),
    transient,
    provisional: opts?.provisional === true,
  });
  // 取证日志(2026-10-30,纯增量):只记**负结果**写入 —— 正结果每次切歌都有,记了是噪音。
  // ttl 从缓存读回,不重算 TTL 表达式,确保与真实生效值一致。
  if (url === null) {
    const e = fallbackCache.get(key);
    log.info(
      `负缓存写入 song=${key} 档=${transient ? "transient" : "definitive"}` +
        ` ttlMs=${e?.ttlMs ?? -1}`,
    );
    // definitive 负缓存 = identity/内容判死或换源穷尽。若本机客户端队列正停在这首歌上，
    // 立刻定向发 next 跳过该队列位置，避免客户端再空等 60s+ 超时（见 deadPositionSkip.ts）。
    if (!transient) {
      void import("../../player/deadPositionSkip.js")
        .then((m) => m.notifyDeadSong(key, "definitive-negative-cache"))
        .catch(() => {});
    }
  }
  if (fallbackCache.size > FALLBACK_CACHE_MAX) {
    const oldest = fallbackCache.keys().next().value;
    if (oldest === undefined) return;
    fallbackCache.delete(oldest);
  }
}

/** 读取未过期的换源条目；已过期则删除并返回 undefined（下次调用会重新探测）。 */
function getFallback(key: string): FallbackEntry | undefined {
  const e = fallbackCache.get(key);
  if (!e) return undefined;
  if (Date.now() - e.at >= e.ttlMs) {
    fallbackCache.delete(key);
    return undefined;
  }
  return e;
}

/** 该曲当前的换源结果是否只是「未验证临时放行」(只放行不落库,60s 后重验)。 */
export function isFallbackProvisional(songId: string): boolean {
  const e = getFallback(songId);
  return !!e && e.provisional === true && !!e.url;
}

/**
 * 解析换源兜底用的 provider:优先 song.pluginEntry 本尊;本尊缺 stream 或 search
 * 能力(纯曲库核实源,如 huawei-chart:有 search 能核实、无 stream 出直链)时,
 * 回退首个「search + stream」齐备的启用源插件。都无 → null(不兜底,行为安全)。
 */
function resolveStreamProvider(providerId: string): { provider: any; config: Record<string, any> } | null {
  // 白名单闸门(2026-12-23 P0):列表外插件(如 lx-source)绝不进入取源/换源链路。
  if (!isStreamSourceAllowed(providerId)) return null;
  const primary = getConfiguredProvider(providerId);
  if (
    primary?.provider &&
    typeof primary.provider.streamUrl === "function" &&
    typeof primary.provider.search === "function"
  ) {
    return primary;
  }
  for (const { manifest } of getEnabledSourcePlugins()) {
    if (!isStreamSourceAllowed(manifest.id)) continue;
    if (!manifest.capabilities.includes("stream") || !manifest.capabilities.includes("search")) continue;
    if (manifest.id === providerId) continue; // 本尊已查过,不合格
    const alt = getConfiguredProvider(manifest.id);
    if (
      alt?.provider &&
      typeof alt.provider.streamUrl === "function" &&
      typeof alt.provider.search === "function"
    ) {
      return alt;
    }
  }
  return null;
}

// ==================== 播放来源优先级(用户可调取源顺序) ====================
//
// 用户在「插件管理 → 媒体获取」页配置取源顺序(见 streamSourcePriority.ts)。
// 列表**非空**时,findFallbackStream 严格按列表顺序逐项尝试,歌曲「本尊插件」不再
// 享有特权(本尊不在列表里就不被优先尝试)。列表条目**只有插件级**(就是 plugin id),
// 插件内部用哪个平台、按什么顺序取源由插件自己决定,宿主不干预:
//   - 具备 search 能力的插件:走该插件常规 search —— 按插件内置 sourcePreference 排列
//     各平台候选,候选须过 importGate;并沿用旧语义跳过「本尊失败平台」(同平台多半是
//     同一条死链);
//   - 纯 stream 插件(含 stream 不含 search):走 `resolveStream(config, songLike)`。
// 任一项拿到 probe 通过的 URL 即返回;全部失败 → 用与默认路径同一把尺子写负缓存/退避。
// 列表为空 → 原有路径(本尊优先 → 启用顺序,含纯 stream 轮询)完全不变。

/** B(2026-12-21):固定顺序下的分项预算 —— 每项 prep 保底 5s,探针/内容闸门硬预留 2s。 */
export const PRIORITY_MIN_PLUGIN_MS = 5 * 1000;
export const PRIORITY_PROBE_RESERVE_MS = 2 * 1000;

/**
 * 按剩余预算与后续插件个数计算「当前插件可用窗口」。规则(用户拍板):
 *   - 每项至少保底 5s;当前项最多用到「剩余 − 后续项保底(5s×backlog) − 2s 探针预留」;
 *   - 最后一项把结尾 2s 预留也划给自己做 probe+内容闸门;
 *   - 剩余不足 2s(或算出的窗口 <=0)⇒ 不再启动新插件(返回 null)。
 * 某项提前结束时,剩余时间自然顺延给下一项(每次按当时剩余重算)。
 */
export function priorityPluginWindow(
  remainingMs: number,
  backlog: number,
): { pluginMs: number; prepMs: number } | null {
  // 剩余不足 2s(probe+内容闸门硬预留)⇒ 不再启动新插件。
  if (remainingMs <= PRIORITY_PROBE_RESERVE_MS) return null;
  // 最后一项把 2s 预留也划给自己。
  if (backlog <= 0) {
    return { pluginMs: remainingMs, prepMs: Math.max(0, remainingMs - PRIORITY_PROBE_RESERVE_MS) };
  }
  const allocatable = remainingMs - PRIORITY_PROBE_RESERVE_MS;
  // 每项保底「5s prep + 2s probe/内容闸门」;若预算不足以给所有后续都留 5s 保底,
  // 当前项仍至少拿到保底窗口(若可分配时间本身不足则给满可分配时间),避免列表前面
  // 有无效/空结果条目时把后面的真候选直接饿死。
  const minWindow = PRIORITY_MIN_PLUGIN_MS + PRIORITY_PROBE_RESERVE_MS;
  const pluginMs = Math.min(allocatable, Math.max(minWindow, allocatable - backlog * PRIORITY_MIN_PLUGIN_MS));
  if (pluginMs <= 0) return null;
  return { pluginMs, prepMs: Math.max(0, pluginMs - PRIORITY_PROBE_RESERVE_MS) };
}

/** 内部命中结果:verified=false 表示本次放行但不落库(见 gateCandidateContent)。 */
type PriorityHit = { url: string; source: string; verified: boolean };

/** 优先级取源上下文(把 findFallbackStream 的入参与预计算项打包,供各 helper 共用)。 */
interface PriorityContext {
  songId: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  providerId: string;
  failingSource: string;
  timeoutMs: number;
  /** 当前插件 prep(search / resolveStream)的截止时刻(ms epoch)。 */
  prepDeadline: number;
  /** 当前插件整体(含 probe + 内容闸门)的截止时刻(ms epoch)。 */
  deadline: number;
  query: string;
  gateCfg: ImportGateConfig | undefined;
}

/** 优先级取源的副作用标记:用于末尾统一判定「负结果」还是「短期退避」。 */
interface PriorityFlags {
  /** 出现过「网络异常/超时」——不得据此判定不可播。 */
  sawTransient: boolean;
  /** 任一 search 抛错 —— 属不可判定,最终按 transient 退避而非判死。 */
  searchFailed: boolean;
  /** 出现过「无标签按配置拒绝」——策略拒绝不写 2h 不可播负缓存，只按 transient 短期退避。 */
  sawPolicyReject: boolean;
}

/** 组装纯 stream 插件 resolveStream 的入参 songLike(含 songs.sourceData 原文)。 */
function loadSongLike(ctx: PriorityContext): {
  id: string; title: string; artist: string; album: string;
  duration: number; pluginEntry: string; sourceData: string | null;
} {
  let sdRaw: string | null = null;
  try {
    sdRaw = db.select({ sourceData: songs.sourceData }).from(songs).where(eq(songs.id, ctx.songId)).get()?.sourceData ?? null;
  } catch { sdRaw = null; }
  return {
    id: ctx.songId, title: ctx.title, artist: ctx.artist, album: ctx.album,
    duration: ctx.duration, pluginEntry: ctx.providerId, sourceData: sdRaw,
  };
}

/**
 * 用某个「具备 search 能力」的插件尝试取源(插件级)。
 * 走该插件常规 search(插件内部自行决定各平台候选),沿用旧语义跳过本尊失败平台
 * (同平台多半是同一条死链);不向插件透传 `sources`,平台选择交给插件自己。
 */
async function tryPrioritySearchProvider(
  pluginId: string,
  configured: { provider: any; config: Record<string, any> },
  ctx: PriorityContext,
  flags: PriorityFlags,
): Promise<PriorityHit | null> {
  const { provider, config } = configured;
  if (typeof provider?.search !== "function" || typeof provider?.streamUrl !== "function") return null;

  const params = { query: ctx.query };
  let results: OnlineSongResult[];
  const searchLeft = leftMs(ctx.prepDeadline, ctx.timeoutMs);
  if (searchLeft <= 0) {
    flags.searchFailed = true;
    return null;
  }
  try {
    const r = await raceWithBudget(Promise.resolve(provider.search(config, params)), searchLeft);
    if (r === BUDGET_EXHAUSTED) {
      // 总预算耗尽:不可判定(非「没有源」),按 transient 退避。
      flags.searchFailed = true;
      return null;
    }
    results = r?.songs || [];
  } catch {
    // 搜索请求失败(网络异常/上游 5xx)→ 不判定「没有源」,只打标记供末尾退避。
    flags.searchFailed = true;
    return null;
  }

  const preference = getSourcePreference(pluginId);
  const ranked = results
    .filter(s => {
      if (!s?.name) return false;
      if (s.source === ctx.failingSource) {
        // 跳过「刚失败的平台」(与默认路径同语义)。
        return false;
      }
      return passesImportGate(
        { title: ctx.title, artist: ctx.artist, album: ctx.album || null, duration: ctx.duration > 0 ? ctx.duration : null },
        { name: s.name, artist: s.artist, album: s.album, duration: s.duration },
        ctx.gateCfg,
      ).ok;
    })
    .sort((a, b) => {
      const ar = preference.indexOf(a.source);
      const br = preference.indexOf(b.source);
      return (ar === -1 ? 99 : ar) - (br === -1 ? 99 : br);
    });

  const want = gateWant({ title: ctx.title, artist: ctx.artist, album: ctx.album, duration: ctx.duration });
  for (const cand of ranked) {
    const url = provider.streamUrl(config, cand);
    if (!url) continue;
    if (isUrlInCooldown(url)) {
      log.info(`换源候选处于判死冷却期 ⇒ 跳过 url=${url.slice(0, 96)}`);
      continue;
    }
    const left = leftMs(ctx.deadline, ctx.timeoutMs);
    if (left <= 0) {
      flags.sawTransient = true;
      break;
    }
    const outcome = await probe(url, left);
    if (outcome === "ok") {
      const g = await gateCandidateContent(url, want, leftMs(ctx.deadline, ctx.timeoutMs), ctx.songId);
      if (g.outcome === "rejected") {
        if (g.reason === "tagless") flags.sawPolicyReject = true;
        continue;
      }
      return { url, source: cand.source, verified: g.outcome === "verified" };
    }
    if (outcome === "gone") markUrlDead(url);
    if (outcome === "transient") flags.sawTransient = true;
  }
  return null;
}

/** 用某个「纯 stream 插件」尝试取源:resolveStream(config, songLike) → URL,probe 通过才换。 */
async function tryPriorityResolveStream(
  manifest: PluginManifest,
  configured: { provider: any; config: Record<string, any> },
  ctx: PriorityContext,
  flags: PriorityFlags,
): Promise<PriorityHit | null> {
  const { provider, config } = configured;
  if (typeof provider?.resolveStream !== "function") return null;
  const rsLeft = leftMs(ctx.prepDeadline, ctx.timeoutMs);
  if (rsLeft <= 0) {
    flags.sawTransient = true;
    return null;
  }
  let url = "";
  try {
    const r = await raceWithBudget(Promise.resolve(provider.resolveStream(config, loadSongLike(ctx))), rsLeft);
    if (r === BUDGET_EXHAUSTED) {
      flags.sawTransient = true;
      return null;
    }
    url = String(r || "");
  } catch {
    url = ""; // 插件内部错误 = 该跳失败,与返回 "" 同语义,不阻塞后续候选
  }
  if (!url) return null;
  if (isUrlInCooldown(url)) {
    log.info(`换源候选处于判死冷却期 ⇒ 跳过 url=${url.slice(0, 96)}`);
    return null;
  }
  const left = leftMs(ctx.deadline, ctx.timeoutMs);
  if (left <= 0) {
    flags.sawTransient = true;
    return null;
  }
  const outcome = await probe(url, left);
  if (outcome === "ok") {
    const want = gateWant({ title: ctx.title, artist: ctx.artist, album: ctx.album, duration: ctx.duration });
    const g = await gateCandidateContent(url, want, leftMs(ctx.deadline, ctx.timeoutMs), ctx.songId);
    if (g.outcome === "rejected") {
      if (g.reason === "tagless") flags.sawPolicyReject = true;
      return null;
    }
    return { url, source: manifest.id, verified: g.outcome === "verified" };
  }
  if (outcome === "gone") markUrlDead(url);
  if (outcome === "transient") flags.sawTransient = true;
  return null;
}

/**
 * 严格按用户优先级列表逐项尝试取源。命中 → {url, source, verified};全部失败 → null。
 * 列表条目即规范化的 plugin id:有 search 能力走 search 路径,否则纯 stream
 * 插件走 resolveStream。未启用/未配置的插件条目直接跳过(可用性由 UI 保障)。
 * B(2026-12-21):每插件独立预算窗口(见 priorityPluginWindow) —— 前一项最多用到
 * 「剩余 − 后续保底 5s×N − 2s 探针预留」,提前结束则剩余顺延;避免第一项吃光 15s。
 */
async function tryPrioritySources(
  priority: string[],
  ctx: PriorityContext,
  flags: PriorityFlags,
): Promise<PriorityHit | null> {
  const total = priority.length;
  for (let i = 0; i < total; i++) {
    const pluginId = priority[i];
    const backlog = total - 1 - i;
    const win = priorityPluginWindow(ctx.deadline - Date.now(), backlog);
    if (!win) {
      flags.sawTransient = true;
      break;
    }
    const now = Date.now();
    const subCtx: PriorityContext = {
      ...ctx,
      prepDeadline: now + win.prepMs,
      deadline: now + win.pluginMs,
    };
    const configured = getConfiguredProvider(pluginId);
    if (!configured?.provider) continue;
    if (typeof configured.provider.search === "function") {
      const hit = await tryPrioritySearchProvider(pluginId, configured, subCtx, flags);
      if (hit) return hit;
      continue;
    }
    const manifest = getPluginManifest(pluginId);
    if (manifest && typeof configured.provider.resolveStream === "function") {
      const hit = await tryPriorityResolveStream(manifest, configured, subCtx, flags);
      if (hit) return hit;
    }
  }
  return null;
}

export async function findFallbackStream(
  songId: string,
  title: string,
  artist: string,
  album: string,
  duration: number,
  providerId: string,
  failingSource: string,
  timeoutMs: number = PROBE_TIMEOUT_DEFAULT_MS,
  opts?: { originalTransient?: boolean; budgetMs?: number },
): Promise<{ url: string; source: string } | null> {
  // 原链探测结果若为 transient(429/5xx/超时),换源全部失败时只能写 transient 短期退避,
  // 不得把网络抖动写成 2h 的 definitive 负缓存(2026-12-16 B2 修复:此前此处丢失语义)。
  const originalTransient = opts?.originalTransient === true;
  const cachedEntry = getFallback(songId);
  if (cachedEntry) {
    if (cachedEntry.url) return { url: cachedEntry.url, source: "" };
    return null;
  }
  // 结构性无解(缺标题 / provider 解析不出):确定性结论,写负缓存(原链 transient 时降级为退避)。
  if (!title) { setFallback(songId, null, { transient: originalTransient }); return null; }

  // 总开关(core-stream-fallback):关闭时不再搜索替代源。不写负缓存——开关
  // 随时可改,负缓存会让重新开启后首次播放仍误判无兜底。
  const fbCfg = getFallbackConfig();
  if (!fbCfg.enabled) return null;

  const budgetMs =
    typeof opts?.budgetMs === "number" && opts.budgetMs > 0 ? opts.budgetMs : FALLBACK_TOTAL_BUDGET_DEFAULT_MS;
  const deadline = Date.now() + budgetMs;

  const query = [title, artist].filter(Boolean).join(" ");
  const gateCfg: ImportGateConfig | undefined = fbCfg.durationTolerance > 0
    ? { ...getImportGateConfig(), durationTolerance: fbCfg.durationTolerance }
    : undefined;

  // ---------- 用户配置的「播放来源优先级」:列表非空 → 严格按列表顺序取源 ----------
  const priority = getStreamSourcePriority();
  if (priority.length > 0) {
    const flags: PriorityFlags = { sawTransient: false, searchFailed: false, sawPolicyReject: false };
    const ctx: PriorityContext = {
      songId, title, artist, album, duration, providerId, failingSource, timeoutMs,
      prepDeadline: deadline, deadline, query, gateCfg,
    };
    const hit = await tryPrioritySources(priority, ctx, flags);
    if (hit) {
      if (hit.verified) setFallback(songId, hit.url);
      else setFallback(songId, hit.url, { ttlMs: CANDIDATE_PROVISIONAL_TTL_MS, provisional: true });
      return { url: hit.url, source: hit.source };
    }
    // 列表内全部候选都不可播:与默认路径同一把尺子 —— 只要出现过网络异常/search 抛错
    // 就只短期退避(网络抖动 ≠ 没有源),否则写负结果(45s 后重探,源恢复即复活)。
    setFallback(songId, null, {
      // 无标签等策略硬拒绝必须写「不可播」负缓存（不可用 transient 软退避）；
      // 其它情况只要出现过网络异常/search 抛错就只短期退避。
      transient: !flags.sawPolicyReject && (flags.sawTransient || flags.searchFailed || originalTransient),
    });
    return null;
  }

  // provider 解析:pluginEntry 缺 stream/search 能力时自动回退首个齐备源插件
  // (resolveStreamProvider),避免对纯核实源(huawei-chart 等)误判无兜底。
  const configured = resolveStreamProvider(providerId);
  if (!configured) { setFallback(songId, null, { transient: originalTransient }); return null; }

  let results: OnlineSongResult[];
  let searchFailed = false;
  let budgetHit = false;
  const searchLeft = leftMs(deadline, timeoutMs);
  if (searchLeft <= 0) {
    searchFailed = true;
    budgetHit = true;
    results = [];
  } else try {
    const r = await raceWithBudget(Promise.resolve(configured.provider.search(configured.config, { query })), searchLeft);
    if (r === BUDGET_EXHAUSTED) {
      searchFailed = true;
      budgetHit = true;
      results = [];
    } else results = r.songs || [];
  } catch {
    // 搜索请求本身失败(网络异常/上游 5xx)→**不判定"没有源"**,只短期退避
    // (2026-10-04 240 真机实锤):旧实现在此直接 return,把下游「纯 stream 插件
    // 跨插件兜底」整段跳过——本尊(gmd)一抛错,洛雪按歌曲 sourceData 里的平台
    // 原生 ID 直查直链的机会就没了(gmd 挂掉时正是这个场景)。改为打标记后
    // 走空结果路径,纯 stream 插件照常轮询;全无果时再由末尾统一按 searchFailed
    // 写 transient 负缓存,语义与原「短期退避」完全一致。
    searchFailed = true;
    results = [];
  }

  // 换源兜底与导入门禁同套断言(v2.3.4):候选必须通过 passesImportGate——
  // 规范化标题+歌手(强制)+ 专辑一致(开关默认开)+ 时长差 ≤ 容差,全命中才允许换源。
  // 此前兜底只有「歌名严格相等 + 歌手首位名分」两维,元数据冒名候选(如《恋人》
  // 被换成网易云「李荣浩-、Montagem」的 funk remix:歌名相等、'李荣浩-'.includes
  // ('李荣浩') 恒真)通过后还被 updateSongUrl 持久化污染 songs.url,此后每次播放
  // 都直用错链。期望侧缺字段(无专辑/无时长)时对应维度自动跳过,与导入语义一致。
  // 时长容差由 gateCfg(函数入口已按 core-stream-fallback.durationTolerance 计算)承载;
  // 排序偏好(sourcePreference)不变。
  const preference = getSourcePreference(providerId);
  const ranked = results
    .filter(s => {
      if (s.source === failingSource || !s.name) return false;
      return passesImportGate(
        { title, artist, album: album || null, duration: duration > 0 ? duration : null },
        { name: s.name, artist: s.artist, album: s.album, duration: s.duration },
        gateCfg,
      ).ok;
    })
    .sort((a, b) => {
      const ar = preference.indexOf(a.source);
      const br = preference.indexOf(b.source);
      return (ar === -1 ? 99 : ar) - (br === -1 ? 99 : br);
    });

  let sawTransient = false;
  let sawPolicyReject = false;
  const gateExpect = gateWant({ title, artist, album, duration });
  for (const cand of ranked) {
    const left = leftMs(deadline, timeoutMs);
    if (left <= 0) {
      budgetHit = true;
      sawTransient = true;
      break;
    }
    const url = configured.provider.streamUrl(configured.config, cand);
    if (!url) continue;
    if (isUrlInCooldown(url)) {
      log.info(`换源候选处于判死冷却期 ⇒ 跳过 url=${url.slice(0, 96)}`);
      continue;
    }
    const outcome = await probe(url, left);
    if (outcome === "ok") {
      const g = await gateCandidateContent(url, gateExpect, leftMs(deadline, timeoutMs), songId);
      if (g.outcome === "rejected") {
        if (g.reason === "tagless") sawPolicyReject = true;
        continue;
      }
      if (g.outcome === "verified") setFallback(songId, url);
      else setFallback(songId, url, { ttlMs: CANDIDATE_PROVISIONAL_TTL_MS, provisional: true });
      return { url, source: cand.source };
    }
    if (outcome === "gone") markUrlDead(url);
    if (outcome === "transient") sawTransient = true;
  }

  // 纯 stream 插件跨插件兜底(2026-10-04):本尊重搜+平台轮换全败后,逐个尝试
  // 只声明 stream、**不含** search 的启用源插件(如 lx-source:按歌 sourceData 里的
  // 平台原生 ID 直查洛雪源脚本 musicUrl 并多源轮切,不依赖重搜)。契约与核心调用
  // 插件的既有惯例一致:resolveStream(config, songLike) → Promise<string>,
  // 成功=直链 URL,失败/无链=""(异常同败)。probe 通过才换链;任何结果都计入
  // sawTransient 语义,最终负缓存/退避判定与原先完全一致。
  let sdRaw: string | null = null;
  try {
    sdRaw = db.select({ sourceData: songs.sourceData }).from(songs).where(eq(songs.id, songId)).get()?.sourceData ?? null;
  } catch { sdRaw = null; }
  const songLike = { id: songId, title, artist, album, duration, pluginEntry: providerId, sourceData: sdRaw };
  if (!budgetHit) for (const { manifest } of getEnabledSourcePlugins()) {
    // P0 白名单修复(2026-12-23):旧实现漏了 stream.sourcePriority 过滤,导致 gmdl
    // 重搜失败(32% 404)时误调列表外的 lx-source。列表外插件一律跳过。
    if (!isStreamSourceAllowed(manifest.id)) continue;
    if (!manifest.capabilities.includes("stream") || manifest.capabilities.includes("search")) continue;
    if (manifest.id === providerId) continue; // 本尊已在上面走过,不重复
    const alt = getConfiguredProvider(manifest.id);
    if (!alt?.provider || typeof alt.provider.resolveStream !== "function") continue;
    const rsLeft = leftMs(deadline, timeoutMs);
    if (rsLeft <= 0) {
      budgetHit = true;
      sawTransient = true;
      break;
    }
    let url = "";
    try {
      const r = await raceWithBudget(Promise.resolve(alt.provider.resolveStream(alt.config, songLike)), rsLeft);
      if (r === BUDGET_EXHAUSTED) {
        // 总预算耗尽(lx-source 全源回退可阻塞 8s+):放弃本插件,按 transient 退避。
        budgetHit = true;
        sawTransient = true;
        break;
      }
      url = String(r || "");
    } catch {
      url = ""; // 插件内部错误=该跳失败,与返回 "" 同语义,不阻塞后续候选
    }
    if (!url) continue;
    if (isUrlInCooldown(url)) {
      log.info(`换源候选处于判死冷却期 ⇒ 跳过 url=${url.slice(0, 96)}`);
      continue;
    }
    const pLeft = leftMs(deadline, timeoutMs);
    if (pLeft <= 0) {
      budgetHit = true;
      sawTransient = true;
      break;
    }
    const outcome = await probe(url, pLeft);
    if (outcome === "ok") {
      const g = await gateCandidateContent(url, gateExpect, leftMs(deadline, timeoutMs), songId);
      if (g.outcome === "rejected") {
        if (g.reason === "tagless") sawPolicyReject = true;
        continue;
      }
      if (g.outcome === "verified") setFallback(songId, url);
      else setFallback(songId, url, { ttlMs: CANDIDATE_PROVISIONAL_TTL_MS, provisional: true });
      return { url, source: manifest.id };
    }
    if (outcome === "gone") markUrlDead(url);
    if (outcome === "transient") sawTransient = true;
  }

  // 全候选都不可播:只要其中有「网络异常/超时」就不判定不可播(网络抖动 ≠ 没有源),
  // 只按短期退避记;只有全是明确的 403/404/410 才写负结果。
  setFallback(songId, null, {
    // 无标签等策略硬拒绝写「不可播」负缓存；其它情况保留网络异常短期退避语义。
    transient: !sawPolicyReject && (sawTransient || searchFailed || originalTransient || budgetHit),
  });
  return null;
}

/** 单曲探测结果。刻意分三态,避免把「网络异常」误判成「没有源」。 */
export type ProbeOutcome = "ok" | "gone" | "transient";

/**
 * content-type 明确非音频 → 判 gone(2026-09-14「带我走-杨丞琳」实锤:migu 源挂掉时
 * music-dl 透传上游 `HTTP 200 + application/json {"code":"200002","info":"PE参数格式错误"}`,
 * 仅凭状态码判 ok → 死链当可播 → 设备拉到 47 字节垃圾后 MUZO 永久卡 BUFFERING)。
 * 黑名单只拦"明确不是音频"的信号(json/text);缺失、audio/*、octet-stream、application/ogg
 * 等模糊值保守放行 —— 正规 CDN 存在无 content-type / octet-stream 的合法音频响应,
 * 宁漏杀不错杀。
 */
function isExplicitNonAudioContentType(contentType: string | null): boolean {
  const ct = (contentType || "").split(";")[0].trim().toLowerCase();
  if (!ct) return false;
  return ct === "application/json" || ct.endsWith("+json") || ct.startsWith("text/");
}

/**
 * 探测一个流 URL 是否可播。
 *   - "ok"        200/206 且 content-type 非明确非音频 → 可播;
 *   - "gone"      403/404/410,或 200/206 但 content-type 明确非音频(JSON/text 错误体)
 *                 → **明确不可播**,可据此判定不可播并触发多源兜底;
 *   - "transient" 429/5xx/网络异常/超时 → **不可判定**,调用方不得据此写负缓存。
 * 此前把三者一律算 false(2026-09-11 前),一次网络抖动就能把一首歌永久判死。
 */
async function probe(url: string, timeoutMs: number = PROBE_TIMEOUT_DEFAULT_MS): Promise<ProbeOutcome> {
  if (!url) return "gone";
  try {
    const res = await fetch(url, { headers: { Range: "bytes=0-20000" }, signal: AbortSignal.timeout(timeoutMs) });
    const status = res.status;
    const contentType = res.headers.get("content-type");
    await res.body?.cancel();
    if (status === 200 || status === 206) {
      if (isExplicitNonAudioContentType(contentType)) return "gone";
      return "ok";
    }
    if (status === 403 || status === 404 || status === 410) return "gone";
    return "transient";
  } catch {
    return "transient";
  }
}

export { probe as probeStream };

/**
 * 在线直链轻量复核(预探测扫描与 judge 播前裁决**共用同一把尺子**)。
 *
 * 背景:正缓存(可播记忆,TTL 1 小时)命中即短路 —— 一首歌扫描时活、播时死
 * (酷狗直链 404),judge 若盲信正缓存就会把死链推给播放器。2026-09-16 的复核
 * 只长在扫描路径,judge 没份,两把尺子量同一个"可播"。
 *
 * 语义:仅对「在线直链行」(有 url ＋ pluginEntry)做一次短超时 probe;
 * 非在线行(本地/WebDAV/空直链)返回 "skip",调用方按原逻辑走。
 *   - "ok"        直链仍活,维持原判;
 *   - "gone"      直链明确已死(404/403/410 或显式非音频) —— 这是知识不是未知,
 *                 调用方应逐出正缓存、找替代,无替代可判跳过;
 *   - "transient" 网络抖动,维持原判(绝不据此写负缓存);
 *   - "skip"      非在线直链行,调用方按原逻辑走。
 */
export async function recheckOnlineDirect(
  row: { url?: string | null; pluginEntry?: string | null } | null | undefined,
  timeoutMs: number,
): Promise<"ok" | "gone" | "transient" | "skip"> {
  const url = row?.url;
  const isOnlineDirect =
    typeof url === "string" && url.length > 0 &&
    typeof row?.pluginEntry === "string" && !!row.pluginEntry;
  if (!isOnlineDirect) return "skip";
  try {
    const outcome = await probe(url, timeoutMs);
    if (outcome === "gone") markUrlDead(url);
    return outcome;
  } catch {
    return "transient";
  }
}

export function clearFallbackCache(songId?: string) {
  if (songId) fallbackCache.delete(songId);
  else fallbackCache.clear();
}

/**
 * 内容型判死（预取完整性判官专用）：把「整首字节已抓到、但内容是试听片段/假成功」
 * 记为负结果。与探测路径的负缓存**同一份数据**（`getCachedPlayability` 直接读），
 * 且共用**同一份可配置 TTL**（`negativeTtlMs`，模块默认 2 小时，core-pre-probe
 * 插件配置 negativeTtlSeconds 可覆写）—— 2026-10-27 用户拍板统一，废除原独立
 * 固定值 5 分钟（5 分钟过期太快，重复播放场景每 5 分钟重蹈一次坏源）。
 * 判据是完整字节跑出来的硬结论，不是一次抖动；又不锁死太久：平台版权/VIP/试听
 * 策略会变，过期后自动复活重探。
 */
/**
 * 判官判死后清掉库里的赃直链(2026-12-20):仅当 songs.url 仍等于刚才判死的那条
 * URL 才清(清空 url + 删除 extra.streamSource),让下次解析走换源重新取链;
 * 不删歌曲行、不动 provider/source/remoteId 等去重指纹字段。
 */
export function clearDeadPersistedUrl(songId: string, deadUrl: string): boolean {
  if (!songId || !deadUrl) return false;
  try {
    const row = db
      .select({ url: songs.url, sourceData: songs.sourceData })
      .from(songs)
      .where(eq(songs.id, songId))
      .get() as any;
    if (!row || row.url !== deadUrl) return false;
    let sd: any = {};
    let sourceChanged = false;
    try { sd = JSON.parse(row.sourceData || "{}") || {}; } catch { sd = {}; }
    if (sd.extra && typeof sd.extra === "object" && "streamSource" in sd.extra) {
      delete sd.extra.streamSource;
      sourceChanged = true;
    }
    db.update(songs)
      .set({ url: "", ...(sourceChanged ? { sourceData: JSON.stringify(sd) } : {}) })
      .where(eq(songs.id, songId))
      .run();
    log.info(`判死赃直链已清除 song=${songId} url=${deadUrl.slice(0, 96)}`);
    return true;
  } catch {
    return false;
  }
}

export function markUnplayable(songId: string, opts?: { ttlMs?: number }): void {
  if (!songId) return;
  const ttlMs = opts?.ttlMs && opts.ttlMs > 0 ? opts.ttlMs : negativeTtlMs;
  // 立即清掉可能存在的正缓存：否则同一首歌同时持有「可播(1h)」与「不可播」两条，
  // 读视图按正缓存优先 ⇒ 判跳失效（见 addPlayable 的注释）。
  playableCache.delete(songId);
  // 与 setFallback 的通用负缓存日志分开:这条是**内容判官**的结论(整曲字节判出
  // 试听片段/假成功),性质与「换源穷尽」不同,排障要能一眼分辨。
  log.debug(`判死(内容判官) song=${songId} ttlMs=${ttlMs}`);
  setFallback(songId, null, { transient: false, ttlMs });
}

/**
 * 拉流实测失败时逐出该歌的换源/可播缓存(由代理层在 upstream 真实 403/404/5xx
 * 时调用)。插件源直链会过期(网易等约 20 分钟),而两个缓存命中即返回、不重探
 * (probe 只发生在搜索候选时),过期链会被锁死到 FIFO 淘汰或重启 —— 逐出后下次
 * findFallbackStream/ensurePlayableStream 重新走真实探测/换源。
 */
export function evictStreamFallbackCache(songId: string): void {
  fallbackCache.delete(songId);
  playableCache.delete(songId);
  const prefix = `${songId}\n`;
  for (const k of [...playContentVerified.keys()]) {
    if (k.startsWith(prefix)) playContentVerified.delete(k);
  }
}

/** 清空全部回退缓存(含可播记忆/URL 判死冷却/内容已验标记;下次使用会重新探测)。 */
export function clearStreamFallbackCache(): void {
  fallbackCache.clear();
  playableCache.clear();
  urlDeadCooldown.clear();
  playContentVerified.clear();
}

// songId -> 确认可播的时间戳（带 TTL,见文件头说明）。
const playableCache = new Map<string, number>();

function addPlayable(songId: string) {
  // ★ 2026-10-27（《纵身一跃》第四刀）：**已知不可播的歌不得被「源解析成功」重新标成
  //   可播**。VIP 试听源的直链能 200/206 正常解析（源没错，错在内容只有 60s），于是
  //   队列预解析（RESOLVE-AUDIO）先写正缓存，把判官刚写的负缓存盖住；而
  //   getCachedPlayability 读正缓存优先 ⇒ 判跳失效，照播 60s 假歌。
  //   负缓存未过期期间一律拒绝写正缓存；负缓存过期（源可能已恢复）后自动解禁。
  // 取证:正缓存被负缓存拒绝(源解析成功但翻不回 playable)的唯一痕迹。
  // 注意:下面这行 `if (isNegativeFresh(songId)) return;` 必须保持单行形态,
  // 不许改写成花括号块 —— 负缓存未过期即禁写正缓存,是这条路径的唯一判据。
  if (isNegativeFresh(songId)) log.debug(`正缓存被负缓存拒绝 song=${songId} (负结果仍新鲜)`);
  if (isNegativeFresh(songId)) return;
  playableCache.set(songId, Date.now());
  if (playableCache.size > PLAYABLE_CACHE_MAX) {
    const oldest = playableCache.keys().next().value;
    if (oldest !== undefined) playableCache.delete(oldest);
  }
}

/**
 * 负结果是否仍然有效（**只读**，不做过期删除 —— 这里是写路径的判据，不是读视图）。
 * 只认「明确不可播」（url 为空且非 transient）；网络抖动档不拦截正缓存。
 */
function isNegativeFresh(songId: string): boolean {
  const e = fallbackCache.get(songId);
  if (!e || e.url || e.transient) return false;
  return Date.now() - e.at < e.ttlMs;
}

/** 正结果是否仍然可信(带 TTL)；过期则删除并返回 false。 */
function isPlayableFresh(songId: string): boolean {
  const at = playableCache.get(songId);
  if (at === undefined) return false;
  if (Date.now() - at >= playableTtlMs) {
    playableCache.delete(songId);
    return false;
  }
  return true;
}

/**
 * 查询某首歌**当前**的可播性判定（供预探测调度与"已知不可播就跳过"使用）。
 * 全部带 TTL，过期即"unknown"：
 *   - "playable"   正缓存未过期，确认可播；
 *   - "unplayable" 负缓存未过期，**明确的**不可播（所有平台都没有可播候选）；
 *   - "transient"  近期网络异常/超时 —— 不可判定，调用方**不得**据此跳过；
 *   - "unknown"    无记录或已过期 —— 调用方**不得**据此跳过（应照常播放）。
 */
export function getCachedPlayability(songId: string): "playable" | "unplayable" | "transient" | "unknown" {
  if (!songId) return "unknown";
  if (isPlayableFresh(songId)) return "playable";
  const e = getFallback(songId);
  if (!e) return "unknown";
  if (e.url) return "playable";
  return e.transient ? "transient" : "unplayable";
}

/**
 * 远程(**未入库**)行的出流前可播地址裁决(P2-7)。
 *
 * 为什么必须放在「交给管道之前」:出流改走服务端实时管道后,URL 是交给 ffmpeg
 * 子进程去取的 —— 上游 401/403/404 只会让 ffmpeg 报错退出,主进程再无机会换源。
 * 旧 `serveWebSongStream` 的「多源换源」(原平台 404/VIP 时按歌名-歌手换平台)
 * 就长在那次代理 fetch 上,改管道后会整段丢掉,所以把它前移成一次轻量裁决。
 *
 * 判定(与 judge 同一把尺子,`probe` 语义见上):
 *   - "ok"                  → 返回原链;
 *   - "gone"                → 原链明确不可播,试多源换源,命中返回替代链;
 *   - "gone" 且换源未命中   → 返回 **null**(明确不可播,交调用方回 404,别起注定
 *                             失败的空管道);
 *   - "transient"           → 返回原链(一次网络抖动不该把能播的源换成别的平台,
 *                             更不该判死 —— 成败交给 ffmpeg)。
 *
 * cacheKey 用调用方的合成 id(`remote:provider:source:id`),与库内真实行隔离;
 * 正缓存(TTL)让同一首搜索即播在 TTL 内不再重复探测。
 */
export async function resolveRemoteStreamUrl(
  url: string,
  meta: { cacheKey: string; title?: string; artist?: string; album?: string; duration?: number; provider: string; source: string },
  timeoutMs: number = PROBE_TIMEOUT_DEFAULT_MS,
  opts?: { budgetMs?: number },
): Promise<string | null> {
  if (!url) return null;
  const outcome: ProbeOutcome =
    getCachedPlayability(meta.cacheKey) === "playable" ? "ok" : await probe(url, timeoutMs);
  if (outcome === "ok") {
    addPlayable(meta.cacheKey);
    return url;
  }
  if (outcome !== "gone") return url;
  markUrlDead(url);
  const fb = await findFallbackStream(
    meta.cacheKey, meta.title || "", meta.artist || "", meta.album || "",
    Number(meta.duration || 0), meta.provider, meta.source, timeoutMs,
    opts?.budgetMs ? { budgetMs: opts.budgetMs } : undefined,
  );
  return fb?.url || null;
}

/** 远程(未入库)候选内容闸门：整曲下载 + judgeBuffer(play)，通过则登记 membuf 复用字节。 */
export async function gateRemoteStreamContent(
  url: string,
  meta: { cacheKey: string; title?: string; artist?: string; album?: string; duration?: number },
  timeoutMs: number = PROBE_TIMEOUT_DEFAULT_MS,
): Promise<CandidateGateResult & { membufUrl?: string }> {
  // 判官永久开启：不存在关闭分支。
  if (meta.cacheKey && isPlayContentVerified(meta.cacheKey, url)) {
    return { outcome: "verified", reason: "verified-cache" };
  }
  // 整曲下载需要覆盖普通歌曲；上限 25s 防远程播放请求无限等待。
  const budget = Math.max(1000, Math.min(timeoutMs > 0 ? timeoutMs : PROBE_TIMEOUT_DEFAULT_MS, 25_000));
  let r: Awaited<ReturnType<typeof fetchWholeSongBuffered>>;
  try {
    r = await fetchWholeSongBuffered(url, {}, {
      retries: 0,
      deadlineMs: budget,
      stallMs: Math.min(4000, budget),
    });
  } catch {
    return { outcome: "unverified", reason: "fetch-error" };
  }
  if (!r.ok) return { outcome: "unverified", reason: `fetch-${r.kind}` };
  const want = gateWant({ title: meta.title, artist: meta.artist, album: meta.album, duration: meta.duration });
  const { judgeBuffer } = await import("../../contentJudge/judge.js");
  const verdict = await judgeBuffer(
    r.buf,
    want.durationSec,
    { title: want.title, artist: want.artist, album: want.album },
    undefined,
    "play",
  );
  if (verdict.dead) {
    // 非例外死因统一硬拒绝：URL 冷却（无标签例外关闭或下载/洗版仍 dead:tagless）。
    markUrlDead(url);
    return { outcome: "rejected", reason: verdict.reason, detail: verdict.detail };
  }
  const taglessPlayback = verdict.taglessPlayback === true;
  // 完全确定性通过才登记真实标签锚点；无标签播放例外不写锚点/不写库。
  if (!taglessPlayback && verdict.realTags && meta.cacheKey && !meta.cacheKey.startsWith("remote:")) {
    try {
      const { rememberRealTags } = await import("../../contentJudge/anchor.js");
      rememberRealTags(meta.cacheKey, verdict.realTags, "remote");
    } catch { /* 锚点登记失败不影响出流 */ }
  }
  if (meta.cacheKey) markPlayContentVerified(meta.cacheKey, url);
  let membufUrl: string | undefined;
  if (meta.cacheKey) {
    try {
      const pc = await import("../prefetchCache.js");
      const registered = await pc.registerVerifiedMemBuffer(r.buf, r.bytes, { songId: meta.cacheKey });
      if (registered) membufUrl = pc.prefetchHit(meta.cacheKey) || undefined;
    } catch {
      /* 字节登记失败不影响已验证结论，回退原链出流 */
    }
  }
  if (taglessPlayback) {
    // 无标签播放例外：仅内存播放（membuf 不落盘/不落库），不写锚点/不持久化。
    log.warn(
      `远程候选无标签播放例外 ⇒ 仅内存播放不落库 key=${meta.cacheKey}` +
        `（已过音频头/体积/时长/码率/身份等其余限制，缺少标签无法保证完全一致）`,
    );
    return { outcome: "unverified", reason: "tagless-allowed", membufUrl };
  }
  return { outcome: "verified", membufUrl };
}

/**
 * 远程(未入库)搜索即播出流前裁决：probe + 内容确定性判官 + 换源。
 * 修复 gmdl 同步 streamUrl 直链绕过判官：不论首链来自 streamUrl 还是换源，
 * 只要取到字节就必须先过 judgeBuffer(play)；通过后登记 membuf 供管道复用，避免二次下载。
 */
export async function resolveRemotePlayableStream(
  url: string,
  meta: { cacheKey: string; title?: string; artist?: string; album?: string; duration?: number; provider: string; source: string },
  timeoutMs: number = PROBE_TIMEOUT_DEFAULT_MS,
  opts?: { budgetMs?: number; preGated?: boolean },
): Promise<{ url: string; fromMembuf?: boolean } | null> {
  if (!url) return null;
  const tryFallback = async (): Promise<{ url: string; fromMembuf?: boolean } | null> => {
    const fb = await findFallbackStream(
      meta.cacheKey, meta.title || "", meta.artist || "", meta.album || "",
      Number(meta.duration || 0), meta.provider, meta.source, timeoutMs,
      opts?.budgetMs ? { budgetMs: opts.budgetMs } : undefined,
    );
    if (!fb?.url) return null;
    try {
      const pc = await import("../prefetchCache.js");
      const hit = pc.prefetchHit(meta.cacheKey);
      if (hit) return { url: hit, fromMembuf: true };
    } catch { /* 查询失败回退原链 */ }
    return { url: fb.url };
  };
  if (opts?.preGated) {
    // 无 streamUrl 的源已走 findFallbackStream（内部每个候选都过 gateCandidateContent）。
    try {
      const pc = await import("../prefetchCache.js");
      const hit = pc.prefetchHit(meta.cacheKey);
      if (hit) return { url: hit, fromMembuf: true };
    } catch { /* ignore */ }
    return { url };
  }
  const outcome: ProbeOutcome =
    getCachedPlayability(meta.cacheKey) === "playable" ? "ok" : await probe(url, timeoutMs);
  if (outcome === "gone") {
    markUrlDead(url);
    return await tryFallback();
  }
  const gate = await gateRemoteStreamContent(url, meta, timeoutMs);
  if (gate.outcome === "rejected") {
    log.info(
      `远程候选内容不符 ⇒ 拒绝并换源 url=${url.slice(0, 96)} reason=${gate.reason}` +
        `${gate.detail ? ` (${gate.detail})` : ""}`,
    );
    return await tryFallback();
  }
  if (gate.outcome === "verified") {
    if (outcome === "ok") addPlayable(meta.cacheKey);
    if (gate.membufUrl) return { url: gate.membufUrl, fromMembuf: true };
    return { url };
  }
  if (outcome === "ok") addPlayable(meta.cacheKey);
  // 无标签播放例外会返回 unverified + membufUrl：优先用内存缓冲出流（仍不落盘/不落库）。
  if (gate.membufUrl) return { url: gate.membufUrl, fromMembuf: true };
  return { url };
}

/**
 * 空直链 web 行的兜底解析(纯曲库核实源导入,如 huawei-chart:门禁在华为曲库
 * 核实通过,但华为无公开全曲直链,songs.url 为空)。跳过原链探测,直接多源换源;
 * 命中即回写 songs.url,此后 /rest/stream 直用,不再每次播放都搜。
 * 无 pluginEntry/sourceData 或兜底未命中 → null。
 */
export async function resolveEmptyUrlStream(
  song: {
    id: string; title?: string | null; artist?: string | null; album?: string | null;
    duration?: number | null; pluginEntry?: string | null; sourceData?: string | null;
  },
  timeoutMs: number = PROBE_TIMEOUT_DEFAULT_MS,
  opts?: { budgetMs?: number },
): Promise<string | null> {
  if (!song?.id || !song.pluginEntry) return null;
  let sd: any = null;
  try { sd = JSON.parse(song.sourceData || "{}"); } catch {}
  const fb = await findFallbackStream(
    song.id, song.title || sd?.title || "", song.artist || sd?.artist || "",
    song.album || sd?.album || "", Number(song.duration || sd?.duration || 0),
    song.pluginEntry, sd?.source || "", timeoutMs,
    opts?.budgetMs ? { budgetMs: opts.budgetMs } : undefined,
  );
  if (!fb) return null;
  if (isFallbackProvisional(song.id)) {
    // A:未验证候选只放行本次出流,不落库(60s 后重验;判死另有冷却)。
    log.info(`空直链换源结果未验证 ⇒ 本次放行不落库 song=${song.id} url=${fb.url.slice(0, 96)}`);
  } else {
    updateSongUrl(song.id, fb.url, fb.source || undefined);
  }
  return fb.url;
}

/**
 * Ensure a web song has a streamable URL before casting it to a renderer.
 *   - If the original URL probes OK, returns it (cached per songId, 带 TTL).
 *   - Otherwise tries findFallbackStream (multi-source) and, on a hit,
 *     persists the replacement URL back into songs.url so future casts and
 *     /rest/stream proxies use it directly.
 *   - Empty original URL (纯核实源导入行)直接走多源兜底,不再恒判不可播。
 *   - Returns null when no source is playable (caller should skip the track).
 *
 * 注意:缓存命中/未命中都受 TTL 约束(2026-09-11),过期即重新探测 ——
 * 源恢复后不需要等重启。网络异常不写负缓存。
 */
export async function ensurePlayableStream(
  song: { id: string; title?: string | null; artist?: string | null; album?: string | null; duration?: number | null; url?: string | null; pluginEntry?: string | null; sourceData?: string | null },
  timeoutMs: number = PROBE_TIMEOUT_DEFAULT_MS,
  opts?: { budgetMs?: number },
): Promise<string | null> {
  if (!song?.id) return null;
  if (isPlayableFresh(song.id)) return song.url || null;
  const cachedEntry = getFallback(song.id);
  if (cachedEntry) {
    const cached = cachedEntry.url;
    if (cached) {
      // A:未验证临时记录(60s)只放行,不写 1h 正缓存、不落库。
      if (!cachedEntry.provisional) {
        addPlayable(song.id);
        // Persist the previously-discovered replacement URL if the song still
        // carries the failing original (keeps /rest/stream fast on later plays).
        if (song.url && cached !== song.url) updateSongUrl(song.id, cached);
      }
    }
    return cached;
  }

  // Original missing → 空直链兜底(命中回写),不再直接判死。
  if (!song.url) return resolveEmptyUrlStream(song, timeoutMs, opts);

  const origOutcome = await probe(song.url, timeoutMs);
  if (origOutcome === "ok") {
    addPlayable(song.id);
    return song.url;
  }
  if (origOutcome === "gone") markUrlDead(song.url);

  // Original fails → try the multi-source fallback.
  // 原链为 transient(429/5xx/超时)时向下透传:换源全败只能写短期退避,不写 definitive 负缓存。
  let sd: any = null;
  try { sd = JSON.parse(song.sourceData || "{}"); } catch {}
  const fb = await findFallbackStream(
    song.id, song.title || sd?.title || "", song.artist || sd?.artist || "",
    song.album || sd?.album || "", Number(song.duration || sd?.duration || 0),
    defaultStreamProviderId(song.pluginEntry), sd?.source || "", timeoutMs,
    { originalTransient: origOutcome === "transient", ...(opts?.budgetMs ? { budgetMs: opts.budgetMs } : {}) },
  );
  if (fb) {
    if (isFallbackProvisional(song.id)) {
      // A:未验证候选只放行本次出流,不写 1h 正缓存、不落库。
      log.info(`换源结果未验证 ⇒ 本次放行不落库 song=${song.id} url=${fb.url.slice(0, 96)}`);
    } else {
      addPlayable(song.id);
      updateSongUrl(song.id, fb.url, fb.source || undefined);
    }
    return fb.url;
  }

  // 本行自身无可用源,但「播放优选」可能在出流时把它换成组内可播的兄弟行
  // (web→local/webdav 优选,或 local 不可用→web 回退)。那种情况这首歌实际
  // 能播 —— 之前探测不知道这件事,把可播的歌判成无可用音源,客户端照着判定
  // 就白跳一首(实测 60 首 web 行里 5 首属此类)。这里复用出流同一份解析,
  // 保证探测结论与实际出流一致。
  // 返回 /rest/stream?id=<原行>:出流端点自己会再走一遍优选换源,所以这里
  // 既不标可播(isPlayableFresh 会让后续调用直接返回原死链)、也不回写原行
  // URL(会污染去重指纹与来源角标)。
  const preferred = await resolvePreferredStreamUrl(song.id);
  if (preferred) return preferred;

  return null;
}

/** 播放优选能在组内换成可播源时,返回「走服务端出流」的 URL;否则 null。 */
async function resolvePreferredStreamUrl(songId: string): Promise<string | null> {
  try {
    const row = db.select().from(songs).where(eq(songs.id, songId)).get();
    if (!row) return null;
    const pref = await resolvePreferredSong(row);
    if (!pref || pref.id === row.id) return null;
    return `${getEffectiveBaseUrl()}/rest/stream?id=${songId}`;
  } catch {
    return null;
  }
}

/** 写回换源命中 URL(可带显示用 streamSource)。E:判死冷却期内的 URL 一律拒绝写回。 */
export function updateSongUrl(songId: string, url: string, streamSource?: string): boolean {
  if (!songId || !url) return false;
  if (isUrlInCooldown(url)) {
    log.info(`判死冷却期内的 URL 拒绝写回 song=${songId} url=${url.slice(0, 96)}`);
    return false;
  }
  try {
    const patch: { url: string; sourceData?: string } = { url };
    if (streamSource) {
      // 显示语义:角标优先展示「实际出流平台」(extra.streamSource),不动
      // provider/source/remoteId——它们参与去重指纹,改了会导致同一首歌被
      // 反复重新导入。extra 其余键保留合并。
      const row = db.select({ sourceData: songs.sourceData }).from(songs).where(eq(songs.id, songId)).get();
      let sd: any = {};
      try { sd = JSON.parse(row?.sourceData || "{}"); } catch {}
      sd.extra = { ...(sd.extra || {}), streamSource };
      patch.sourceData = JSON.stringify(sd);
    }
    db.update(songs).set(patch).where(eq(songs.id, songId)).run();
    return true;
  } catch {
    return false;
  }
}
