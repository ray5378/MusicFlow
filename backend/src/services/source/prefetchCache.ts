// ==================== 下一首预缓冲（后台预热 membuf，2026-10-12） ====================
//
// **要解决的问题**（240 生产实测）：播放队列里下一首若是天翼网盘（`w:` WebDAV 行）或插件在线源
// （`web` 行）的大文件，`/rest/stream` 的整曲内存缓冲要等上游取完才吐第一个字节 —— 实测 3~10s，
// 慢的那首直接撞 18s 硬顶回退直通，客户端首播体验差并触发反代超时。
//
// **做法**：服务端在切歌事件里用 `peekUpcomingPositions` 算出下一首，后台 fire-and-forget 把整曲
// 取进 membuf 并记到 `songId → token` 索引；用户真切过去时 `resolveTranscodeInput` 同步命中，
// 首字节从「等上游」变成「一次 Map 查找」。
//
// ### 三条红线（违反即事故，测试已锁）
//   1. **绝不共用播放路径的 single-flight**。`fetchSongWithRetryWindow` 的 key 是 `song:${songId}`，
//      与正在播的那条共用一个循环 —— 预取若先建循环，播放请求会**继承预取的 cfg**（30 分钟重试窗被
//      改短 / 后台任务被挂 30 分钟）。故这里只用 `fetchWholeSongBuffered`，去重**自己维护**。
//   2. **绝不动播放路径的超时**。放宽（deadline 120s / stall 30s）只发生在后台预取；
//      `STREAM_BUFFER_TOTAL_TIMEOUT_MS=18s` / `STREAM_BUFFER_STALL_MS=10s` 一个字都不改。
//   3. **取流失败全静默**（不 warn、不重试、不抛给调用方、不写任何可播性缓存 —— 那是 PreProbe 的
//      地盘，把「慢」误判成「无源」会冤枉好歌）。
//      ⚠ 唯一例外 = 下面的**完整性判官**：它依据是「整首歌的字节已经抓下来了」这个硬事实，比
//      PreProbe 的在线探测结论更强 —— 文件头是 HTML/JSON 错误页（假成功）、或实际时长比曲库
//      基准绝对差超过判死线（默认 8s）/标签身份矛盾（平台试听片段/截断/错歌）。这种歌登记进预取缓存只会害播放器，故判死后写
//      streamFallback 负缓存（复用「无可用源」语义，PreProbe 与播放路径都读它）。
//
// ### 完整性判官（2026-10-12 用户拍板：差值兜底判「试听/截断片段」）
//   网络平台大量歌曲整首只放几十秒试听。判官在 `registerMemStream` **之前**跑，判死即放弃登记：
//     档 1 too-small ：buf < 64KB —— 音频不可能这么小；
//     档 2 magic     ：`sniffMagic` 判非音频 —— 上游把 HTML/JSON 错误页当 200 返回（最常见假成功）；
//     档 3 identity  ：`parseBuffer` 读出的标题/歌手标签与期望矛盾 ⇒ 判死（reason=identity；
//                      缺标签放行，说明性括号宽松等价，版本关键词括号保留并必须一致）；
//     档 4 duration  ：`parseBuffer` 拿实际时长，与曲库基准（`songs.duration`，队列 item 同源）
//                      比，**绝对差超过 `integrityDeltaSec`（默认 8s）⇒ 判死**；
//     档 5 bitrate   ：duration 缺失（ogg 等）时码率×字节推算实际时长，判死线单独放宽到
//                      `integrityBitrateDeltaSec`（默认 15s）
//                      （推算是近似值，VBR/封面/tag 都会偏 —— 宁可漏杀不可误杀）。
//   保守原则：无基准（曲库 duration=0）不杀；magic 认音频但 metadata 解析失败不杀（防冷门容器误杀）。
//   ffmpeg 全解码档（decodable）**不做**：它抓「头对中间坏」，抓不到完整的短文件，还每首几秒 CPU。
//
// ### 组内换源（2026-10-12 用户拍板：判死先换源，全死才跳下一首）
//   判官判死**不直接跳下一首**：候选链 = 解析后首选行 + 同组其他网络源行（WebDAV 行优先
//   于平台 web 行 —— 自己的曲库文件没有「试听片段」问题；上限 PREFETCH_MAX_ALT_SOURCES=3）。
//   逐个抓取 + 判官；通过即登记并**双写索引**（候选 id + 解析后 id —— membuf 存的是**内容**，
//   ffmpeg 不关心字节来自组内哪一行，出流侧解析到哪行都能命中）。
//   每个判死的候选都逐个记无源负缓存；**全部**候选都判死时才把**队列行 id**也标上
//   （judgePlayable/客户端「无可用源」按队列行 id 判跳 —— 不标就变成播 30s 试听片段）。
//   有候选没被评估（取流失败 / 闸门拦下）时不标队列行：知识不完整，不能把未知当死。
//
// ### 五道闸门（进预取前全查）
//   1. 同曲去重（已缓存 / 在途）；
//   2. 全局并发 1（串行排队，不并发 —— 天翼那跳带宽共享，并发只会一起变慢并拖慢正在播的那条）；
//   3. 预算：在途 + 预估 > 全局预算 × 0.5 → 放弃（给正在播的那条留一半）；
//   4. 单曲 > `STREAM_BUFFER_MAX_FILE_MB`(1GB,2026-12-23 起) → 跳过（必然 too-big，白取）；
//   5. 只预取网络源（web 无可用 cachePath / `w:` 行）；`l:` 本地磁盘行**不下字节**，只做
//      「解析预热」—— 提前把 `resolvePlayableRow` 的结论算好（2026-11-05）。
//
// 一句话：**宁可预取失败，也绝不能让正在播的流变慢或断流。**

import { eq } from "drizzle-orm";
import { db } from "../../db/index.js";
import { songs } from "../../db/schema.js";
import { createLogger } from "../../utils/logger.js";
import { runAsBackgroundTask } from "../../utils/backgroundTaskContext.js";
import { isNetworkSong, resolveNetworkInput, isWebDAVSourceSong } from "./networkInput.js";
import { sniffMagic } from "../fetch/integrity.js";
import { parseBuffer } from "music-metadata";
import { checkAudioTagIdentity } from "./audioIdentity.js";
import {
  appendMemFill,
  bufferedInFlightBytes,
  claimFillDriver,
  discardMemFill,
  fetchWholeSongBuffered,
  finishMemFill,
  getMemFill,
  onMemStreamEvicted,
  peekMemStream,
  registerMemStream,
  releaseMemStream,
  touchMemStream,
  startMemFill,
  STREAM_BUFFER_BUDGET_MB,
  STREAM_BUFFER_MAX_FILE_MB,
  type MemFill,
} from "./bufferedFetch.js";
import { getPrefetchCandidateTimeoutsMs, getPrefetchGraceMs } from "./streamBufferConfig.js";
import { peekUpcomingPositions, type QueuePeekSource } from "../player/preProbeScheduler.js";
import { getPrefetchSettings } from "./prefetchConfig.js";

const log = createLogger("PREFETCH");

const MB = 1024 * 1024;

// ---------------- 配置（模块常量 = **文档默认值**；运行时一律读内置插件 core-prefetch 配置） ----------------
// 全部可调项归口内置插件 `core-prefetch`（configSchema 即 UI 表单，即存即生效，见
// prefetchConfig.ts）。旧 settings 表键 `prefetch.settings` 只在升级时一次性迁移。
// 下面的常量只作默认值与文档，热路径读 getPrefetchSettings()（插件配置缓存，成本可忽略）。

/** 向前预取几首。1 = 只预取下一首（2026-12-16 用户拍板默认改 1）。 */
export const PREFETCH_LOOKAHEAD = 1;
/** 预取宽限等待默认值（ms，文档默认；运行时真源为 Web「媒体获取」页 prefetchGraceSec，默认 120s）。 */
export const PREFETCH_DEADLINE_MS = 120_000;
/** 单次预取的停摆判据（ms）。天翼是「慢但不停」，10s 太激进 —— 它不是停摆，只是慢。 */
export const PREFETCH_STALL_MS = 30_000;
/**
 * 单候选取流的**总时长硬顶**（ms，默认值；运行时真源是 Web「媒体获取」页设置
 * `stream.buffer.settings.prefetchDeadlineSec`，2026-12-23 用户拍板 15s → 25s）。
 * 候选链逐个试，单个候选不能吃掉全部预算；WebDAV 候选仍走 30s/120s 固定档。
 */
export const PREFETCH_CANDIDATE_DEADLINE_MS = 25_000;
/**
 * 单候选的**停摆/首连判据**（ms，默认值；运行时真源是 Web「媒体获取」页设置
 * `stream.buffer.settings.prefetchStallSec`，2026-12-23 用户拍板 2.5s → 10s）。
 * 240 实测 gmdl TTFB p95 3.42s/max 3.49s，旧 2.5s 会误杀约 24% 的正常候选。
 */
export const PREFETCH_CANDIDATE_STALL_MS = 10_000;
/** 无 size 信息（web 行常为 0）时的预估字节数 —— 取 240 曲库 `w:` 行实测均值 29.3MB。 */
export const PREFETCH_ASSUMED_BYTES = 30 * MB;
/**
 * 组内换源的候选源上限：首选行（解析后）判死后，最多再试几个同组其他网络源。
 * 用户 2026-10-12 拍板「先换源、全不可用才跳下一首」；0 = 关闭换源（旧行为）。
 */
export const PREFETCH_MAX_ALT_SOURCES = 3;
/** AbortController 兜底计时器在 deadline 之外的宽限（ms）。 */
const PREFETCH_GUARD_GRACE_MS = 5_000;

// ---------------- 完整性判官配置 ----------------

/**
 * 判死线（秒，默认 8）：实际时长与曲库基准**绝对差超过这么多** ⇒ 判「试听/截断片段」。
 * 用绝对差（不用比例）：既覆盖「4 分钟给 30 秒」，也覆盖「4 分钟给 3 分钟」。
 * 真源 `core-prefetch.integrityDeltaSec`；env `PREFETCH_INTEGRITY_DELTA_SEC` 仅作兜底。
 */
export const PREFETCH_INTEGRITY_DELTA_SEC = 8;
/** 音频文件的最小合理字节数（低于此高度可疑：真音频不可能这么小）。 */
export const PREFETCH_MIN_AUDIO_BYTES = 64 * 1024;
/**
 * **硬算术下界**用的地板码率（字节/秒），4000 = 32kbps（2026-10-27）。
 * 任何真实音乐流都 ≥32kbps：buf < expectedSec × 4000 时，无论什么编码都装不下
 * expectedSec 秒 ⇒ 「残缺」是**硬结论**而非弱信号，不走「重试一次不记负缓存」
 * 的宽待（那套宽待只配给「装得下、只是这次拿少了」的场景）。取地板值防误杀：
 * 宁可漏过一个 24kbps 的天书，不可误杀正常歌。
 */
export const PREFETCH_HARD_MIN_BYTES_PER_SEC = 4000;
/**
 * **码率推算路径**的判死线（秒），默认 15 —— 比 metadata 真值路径（8s）宽松。
 * 推算 `actual ≈ bytes*8/bitrate` 是近似值（VBR 文件平均码率 ≠ 瞬时码率、封面/冗余
 * tag 也占字节），只在 duration 缺失（ogg 等容器）时兜底 —— 判据松一档，宁可漏过
 * 一个截断片段，也不可误杀正常歌。真源 `core-prefetch.integrityBitrateDeltaSec`。
 */
export const PREFETCH_INTEGRITY_DELTA_SEC_BITRATE = 15;

/**
 * 判官总开关 + 两条判死线。真源在内置插件 `core-prefetch` 的 config（插件管理 →
 * 配置弹窗按 manifest configSchema 渲染，即存即生效）；未显式配置时回落 env / 默认值
 * （见 prefetchConfig.ts）。本函数保留为兼容导出(tests 与旧调用方沿用)。
 */
export function prefetchIntegrityConfig(): { enabled: boolean; deltaSec: number; bitrateDeltaSec: number } {
  const s = getPrefetchSettings();
  return {
    enabled: s.integrityEnabled,
    deltaSec: s.integrityDeltaSec,
    bitrateDeltaSec: s.integrityBitrateDeltaSec,
  };
}

export interface PrefetchVerdict {
  dead: boolean;
  /** 判死原因（too-small / too-small-hard / not-audio / preview / identity）；放过时为 undefined。 */
  reason?: string;
  /** probe 档拿到的实际时长（秒，能解析出才有）。 */
  actualSec?: number;
  /** 曲库基准时长（秒，>0 才有时长对比档）。 */
  expectedSec?: number;
  /** 实际时长来源：metadata 真值 / 码率推算（两条路径判死线不同，日志可辨）。 */
  via?: "metadata" | "bitrate";
  /** reason=identity 时的标签矛盾明细（期望值 vs 音频内嵌标签）。 */
  identity?: { field: "title" | "artist"; expected: string; actual: string };
  detail?: string;
}

/** 判官期望曲目身份(标题/歌手用于核对音频内嵌标签;专辑不强制)。 */
export interface JudgeExpectation {
  title?: string | null;
  artist?: string | null;
  album?: string | null;
}

/**
 * 对预取到的完整 Buffer 做完整性判定（纯判定，不碰任何缓存/索引，便于测试）。
 *
 * 规则（保守优先 —— 宁可放过一个片段，不可误杀一首冷门格式的好歌）：
 *   1. `sniffMagic(buf)` 判非音频 → dead: not-audio（HTML/JSON 错误页假成功）；
 *      240 实测：平台试听文件是 **M4A/mp4**（fLaC 之外的各种容器 sniffMagic 都认）；
 *      ★ 2026-10-27 起**先判 magic、后判体积**（顺序理由见下方 judgePrefetchedBuffer
 *      函数体注释）：几 KB 的 JSON/HTML 错误页是**硬结论**，不是「弱信号 too-small」。
 *   2. `buf.length < PREFETCH_MIN_AUDIO_BYTES` → dead: too-small（**弱信号**，
 *      2026-10-21 策略：只重试一次、不写负缓存，见下方 tooSmallRetry 注释）；
 *      ★ 2026-10-27 起先过一道**硬算术下界**：`buf < expectedSec × 4000`（32kbps
 *      地板，装不下期望时长）⇒ dead: too-small-hard，照常记负缓存 —— 残缺是硬
 *      结论，宽待只配给「装得下、只是这次拿少了」的场景（fetch 层截断对账的
 *      chunked 兜底，见 bufferedFetch.ts TRUNCATION_TOLERANCE）；
 *   3. 基准 <= 0（曲库无 duration）→ 放过（没有参考答案，只靠绝对阈值会误杀真短歌）；
 *   4. `parseBuffer` 解析失败 → 放过（magic 已认它是音频容器；冷门容器/怪 metadata 不杀）；
 *   5. 标签身份矛盾 → dead: identity（标题/歌手强校验；缺标签放行）；
 *   6. 能解析出时长且 `|actual - expected| > deltaSec` → dead: preview；
 *   7. **解析不出时长但有码率** → 码率推算兜底 `actual ≈ bytes*8/bitrate`（240 实测：
 *      ogg Buffer 模式 duration=undefined，但 640kbps×20.31MB ⇒ 253s 成功抓出截断；
 *      mp3 128kbps×5.04MB=330s 与 music-metadata 真值完全吻合 —— 推算可信）。
 *      ⚠ 推算是近似值（VBR/封面/tag 都会让字节≠时长×码率）⇒ 该路径判死线单独放宽
 *      到 `integrityBitrateDeltaSec`（默认 15s），宁可漏杀不可误杀。
 *      240 实测样例（泪海-许茹芸，基准 298s）：汽水音乐源 = 0.89MB M4A，
 *      duration=29.0017s、256kbps —— 差值 269s ⇒ 必判死。
 */
export async function judgePrefetchedBuffer(
  buf: Buffer,
  expectedSec: number,
  want?: JudgeExpectation,
): Promise<PrefetchVerdict> {
  const base: PrefetchVerdict = dead0(expectedSec);
  // ==================== 判据顺序（2026-10-27 240 生产缺陷修复）====================
  // magic 必须先于 too-small：真错误页（非音频）是硬结论，且不受体积影响；
  // too-small 是弱信号（本次拿少了），只有「magic 认音频 + 字节少」才配得上重试宽待。
  const sniff = sniffMagic(buf);
  if (!sniff.audio) {
    return { ...base, dead: true, reason: "not-audio" };
  }
  const icfg = prefetchIntegrityConfig();
  const minBytes = prefetchMinAudioBytes();
  // 元数据只解析一次（标签身份 + 时长共用）；解析失败保持旧口径「保守放过」。
  let metaParsed = false;
  let meta: any = null;
  const readMeta = async (): Promise<any> => {
    if (metaParsed) return meta;
    metaParsed = true;
    try {
      meta = await parseBuffer(buf, { duration: true } as any);
    } catch {
      meta = null;
    }
    return meta;
  };
  const tagExpected = !!(String(want?.title || "").trim() || String(want?.artist || "").trim());
  // 2026-12-20 统一身份校验：有标签才比、缺标签放行；标题(允许剥离说明性括号后缀)+
  // 歌手强校验；专辑不强制。与换源兜底内容闸门共用 audioIdentity.ts。
  const tagVerdict = (m: any): PrefetchVerdict | null => {
    if (!m || !tagExpected) return null;
    const r = checkAudioTagIdentity(want || {}, {
      title: m?.common?.title,
      artist: m?.common?.artist,
    });
    if (r.ok) return null;
    return {
      ...base,
      dead: true,
      reason: "identity",
      identity: {
        field: r.reason === "artist" ? "artist" : "title",
        expected: r.expected || "",
        actual: r.actual || "",
      },
      detail: r.detail,
    };
  };
  if (buf.length < minBytes) {
    // ★ 硬算术下界：期望时长连 32kbps 地板都装不下 ⇒ 必然残缺，直接判死。
    if (expectedSec > 0 && buf.length < expectedSec * PREFETCH_HARD_MIN_BYTES_PER_SEC) {
      return { ...base, dead: true, reason: "too-small-hard" };
    }
    // ★ 中段缓冲兜底：≥64KB 的缓冲 metadata 解析可靠；标签矛盾或实际时长与基准
    //   绝对差超过判死线 ⇒ 照 preview/identity 档判死；解析失败才按弱信号放行。
    if (buf.length >= PREFETCH_MIN_AUDIO_BYTES && (expectedSec > 0 || tagExpected)) {
      const m = await readMeta();
      const tv = tagVerdict(m);
      if (tv) return tv;
      const d = m?.format?.duration;
      if (
        expectedSec > 0 &&
        typeof d === "number" && Number.isFinite(d) && d > 0 &&
        Math.abs(d - expectedSec) > icfg.deltaSec
      ) {
        return { ...base, dead: true, reason: "preview", actualSec: d, via: "metadata" };
      }
    }
    return { ...base, dead: true, reason: "too-small" };
  }
  if (!(expectedSec > 0) && !tagExpected) return base;
  const m = await readMeta();
  if (!m) return base; // magic 认音频但 metadata 解析不出 ⇒ 冷门容器/怪 tag，保守放过
  const tv = tagVerdict(m);
  if (tv) return tv;
  if (!(expectedSec > 0)) return base;
  const f: any = m?.format;
  let actualSec: number | undefined;
  let via: "metadata" | "bitrate" | undefined;
  const d = f?.duration;
  if (typeof d === "number" && Number.isFinite(d) && d > 0) {
    actualSec = d;
    via = "metadata";
  } else if (typeof f?.bitrate === "number" && f.bitrate > 0) {
    // 规则 6：duration 缺失（ogg 等）时用码率×字节推算（单位：bit → 秒）。
    actualSec = (buf.length * 8) / f.bitrate;
    via = "bitrate";
  }
  if (actualSec === undefined) return base;
  // 码率推算是近似值 ⇒ 独立判死线（默认 15s，可配）；metadata 真值路径默认 8s。
  const deltaSec = via === "bitrate" ? icfg.bitrateDeltaSec : icfg.deltaSec;
  // 2026-12-20：原「只拦偏短」改为**绝对差**双向拦截（偏长同样判死）。
  if (Math.abs(actualSec - expectedSec) > deltaSec) {
    return { ...base, dead: true, reason: "preview", actualSec, via };
  }
  return via ? { ...base, via } : base;
}

function dead0(expectedSec: number): PrefetchVerdict {
  return expectedSec > 0 ? { dead: false, expectedSec } : { dead: false };
}

/**
 * 全局并发缓冲预算(字节)。优先读 env `STREAM_BUFFER_BUDGET_MB`(与 bufferedFetch 同一把尺子),
 * 没设才用模块常量 —— 运维调预算时预取闸门跟着一起变,不会各按一套算。
 */
function prefetchBudgetBytes(): number {
  const n = Number(process.env.STREAM_BUFFER_BUDGET_MB);
  return (Number.isFinite(n) && n > 0 ? Math.floor(n) : STREAM_BUFFER_BUDGET_MB) * MB;
}

/** 单文件上限(字节),同读 env `STREAM_BUFFER_MAX_MB`。 */
function prefetchMaxFileBytes(): number {
  const n = Number(process.env.STREAM_BUFFER_MAX_MB);
  return (Number.isFinite(n) && n > 0 ? Math.floor(n) : STREAM_BUFFER_MAX_FILE_MB) * MB;
}

// ---------------- 运行时配置(core-prefetch 插件 config,即存即生效) ----------------
// 真源在 prefetchConfig.ts(getPluginConfig("core-prefetch"));下面的 getter 只是把秒/KB
// 换算成本模块使用的毫秒/字节。模块常量降级为**文档默认值**。

// 2026-12-23:预取任务总宽限改读 Web「媒体获取」页新设置 prefetchGraceSec(默认 120s);
// 旧 core-prefetch.deadlineSec 不再作为独立等待口径(仅保留兼容字段,不参与本模块等待)。
function prefetchGraceMs(): number {
  return getPrefetchGraceMs();
}
function prefetchStallMs(): number {
  return getPrefetchSettings().stallSec * 1000;
}
function prefetchBudgetRatio(): number {
  return getPrefetchSettings().budgetRatio;
}
function prefetchConcurrency(): number {
  return getPrefetchSettings().concurrency;
}
function prefetchEntryTtlMs(): number {
  return getPrefetchSettings().entryTtlSec * 1000;
}
function prefetchLookahead(): number {
  return getPrefetchSettings().lookahead;
}
function prefetchMaxAltSources(): number {
  return getPrefetchSettings().maxAltSources;
}
function prefetchMinAudioBytes(): number {
  return getPrefetchSettings().minAudioKB * 1024;
}

// ---------------- 索引 ----------------

interface PrefetchEntry {
  token: string;
  /** 登记时算好的 membuf 回环 URL（`/rest/membuf/:token`）。 */
  url: string;
  bytes: number;
  at: number;
}

/** 解析后的 songId（= 出流侧实际用的 key）→ membuf 条目。
 *  只记**预取**产生的条目（播放路径的条目不进这里，避免互相污染）。
 *  ⚠ key 是 `resolvePreferredSong(row).id`，**不是**队列行 id —— 出流侧
 *  `resolveTranscodeInput` 拿到的就是解析后的行，`prefetchHit(song?.id)` 查的也是它。 */
const bySong = new Map<string, PrefetchEntry>();
/** 队列行 id → 解析后 id 的别名。去重仍按**队列行 id** 走，索引登记在**解析后 id** 上：
 *  同曲多源组里，队列行可能是 web 行、实际出流却是组内 local/webdav 兄弟行。 */
const alias = new Map<string, string>();
/** 同曲去重（自己维护，不与播放共用 —— 见文件头红线 1）。 */
const inflight = new Map<string, Promise<void>>();
/** 解析后 songId → 在途预取的落地 promise（冷播放搭车用，2026-10-13）。
 *  与 inflight（按队列行 id）分开记：播放路径 bufferNetworkSource 拿到的是
 *  **解析后** id（resolvePreferredSong 之后），两边才能对上。 */
const inflightByResolved = new Map<string, Promise<void>>();
/** 并发闸门后的等待队列：**按播放器分桶**（2026-12-01 用户拍板）。
 *
 *  历史问题：原先只有一条全局 FIFO，全屋组（投屏泵）、Web 客户端、独立播放器同时
 *  在播时，后到者的「下一首」会被先进者的「再下一首」挤到后面 —— 每个在播播放器
 *  都应该有自己的一份预取，而不是抢同一口锅。
 *
 *  设计：want / queued 按 bucketId（= 裸 playerId）分开存；drain 在**有活的桶之间
 *  轮转**（每轮每桶只取一首），于是并发=2 时两个在播播放器的 depth0 都排得上。
 *  全局仍然只有一份 `running`（≤ 并发上限）与一份 `inflight`/`bySong`
 *  （同一首歌被多个桶需要时只下一份，落地后大家共享命中）。 */
interface PrefetchBucket {
  id: string;
  /** 最近一次算出的「前方 N 首」（按优先序）。不在其中的排队项会被清掉。 */
  want: string[];
  /** 该桶的待下载队列（优先序 = want 序）。 */
  queued: string[];
  /** 该桶**请求过**的全部歌曲（含窗口外的即时预取，如起播前 precheck）。
   *  播放结束时按它回收内存：只删「没有其它桶还需要」的条目，共享不误删。 */
  owned: Set<string>;
  lastActiveAt: number;
}

const buckets = new Map<string, PrefetchBucket>();
/** 没有播放器上下文（测试 / 未带 bucketId 的旧调用）的默认桶。 */
const DEFAULT_PREFETCH_BUCKET = "default";
/** 桶空闲回收：该播放器 30 分钟没有任何队列变动/起播触发，整桶丢掉（防止 Map 无界增长）。 */
const PREFETCH_BUCKET_TTL_MS = 30 * 60_000;
/** 轮转游标：上次被服务过的桶，下一轮从它后面开始（保证各桶机会均等）。 */
let lastServedBucket: string | null = null;
/** 播放结束（桶被释放）时仍在下载的歌：落地即回收，不让「没有播放器等它」的字节驻留到 TTL。 */
const pendingRelease = new Set<string>();
let running = 0;

/** `loopbackBase` 的引用。由出流模块在加载时 bind，或首次预取时惰性取。 */
let loopbackBaseRef: (() => string) | null = null;

/** 出流模块（routes/rest/index.ts）在模块加载时把自己用的 `loopbackBase` 交出来。 */
export function bindLoopbackBase(fn: () => string): void {
  loopbackBaseRef = fn;
}

async function ensureLoopbackBase(): Promise<void> {
  if (loopbackBaseRef) return;
  try {
    const m = await import("./loopbackStream.js");
    loopbackBaseRef = m.loopbackBase;
  } catch {
    /* 取不到就退回「只认 token」，由调用方自行拼 URL */
  }
}

// ---------------- 查询（出流侧热路径，同步，纳秒级） ----------------

/** 该 songId 是否有**仍存活**的预取条目；返回 membuf token，没有 → null。
 *  不写 `lastReadAt`（不把预取条目标记成「已消费」，否则会被 120s 空闲回收提前清掉）。 */
/** 该 songId 是否有**仍存活**的预取条目；返回 membuf token，没有 → null。
 *  不写 `lastReadAt`（不把预取条目标记成「已消费」，否则会被 120s 空闲回收提前清掉）。
 *
 *  ★ 2026-12-01：先查直接 key，再查别名（队列行 id → 解析后 id）。
 *  出流侧/泵拿到的 `sid` 可能是**队列行 id**，而字节索引登记在**解析后 id** 上
 *  （见 bySong 注释）；只查直连 key 会让「预取明明在内存」被判 miss ⇒ 回源空窗。 */
export function prefetchToken(songId: string): string | null {
  if (!songId) return null;
  const direct = liveEntryFor(songId);
  if (direct) return direct.token;
  const resolved = alias.get(songId);
  if (resolved && resolved !== songId) {
    const viaAlias = liveEntryFor(resolved);
    if (viaAlias) return viaAlias.token;
  }
  return null;
}

/** 取一条**仍存活**的索引条目：TTL 内 + memstream 还在。失效即删除索引与别名。 */
function liveEntryFor(songId: string): PrefetchEntry | null {
  const e = bySong.get(songId);
  if (!e) return null;
  if (Date.now() - e.at > prefetchEntryTtlMs() || !peekMemStream(e.token)) {
    bySong.delete(songId);
    dropAliasesFor(songId);
    return null;
  }
  return e;
}

/** 出流侧唯一入口：命中则返回 membuf 回环 URL，未命中返回 null。 */
export function prefetchHit(songId: string): string | null {
  const t = prefetchToken(songId);
  if (!t || !loopbackBaseRef) return null;
  return `${loopbackBaseRef()}/rest/membuf/${t}`;
}

// ---------------- 触发 ----------------

/** `streamFallback.getCachedPlayability` 的**同步**句柄:首次预取时惰性装载并缓存,
 *  供 `prefetchSong` 的同步闸门 0 使用。未装载 ⇒ 闸门未生效(等价「不知道」,放行)。
 *  之所以要句柄而不是每次 await import:闸门 0 必须在**同步**入口就能拦下排队的请求。 */
let playabilityReader: ((songId: string) => string) | null = null;

/** 续期一条仍存活的预取条目：同时续 memstream TTL 与索引条目 TTL。 */
function refreshEntry(entry: PrefetchEntry, now: number = Date.now()): boolean {
  if (!touchMemStream(entry.token, now)) return false;
  entry.at = now;
  return true;
}

/** 查队列行 id 可命中的存活条目：先直连 key，再查别名（解析后 id）。 */
function findLiveEntry(queueId: string): { entry: PrefetchEntry; resolvedId: string } | null {
  const direct = liveEntryFor(queueId);
  if (direct) return { entry: direct, resolvedId: queueId };
  const resolved = alias.get(queueId);
  if (resolved && resolved !== queueId) {
    const viaAlias = liveEntryFor(resolved);
    if (viaAlias) return { entry: viaAlias, resolvedId: resolved };
  }
  return null;
}

/** 该队列行 id 是否已有**存活**条目（= 去重命中）。
 *  ★ 2026-12-01：不再只看 `bySong.has` —— 条目可能已被 sweep 回收而索引未清，
 *  那样闸门 1 会把一次真需要的预取静默吞掉（240 实测 1.8s 空窗的根因）。
 *  ★ 2026-12-23：兼容换源闸门 `registerVerifiedMemBuffer` 的直接登记（无别名条目）。 */
function aliasLive(queueId: string): boolean {
  return findLiveEntry(queueId) !== null;
}

/** membuf 回收通知（sweep / 驱逐 / TTL / 播放结束主动释放）→ 立即删索引与别名，
 *  并把该曲从所有桶的归属集合里摘掉，不留悬空「活条目」。 */
onMemStreamEvicted((token: string, songId?: string) => {
  for (const [key, entry] of bySong) {
    if (entry.token !== token) continue;
    bySong.delete(key);
    dropAliasesFor(key);
  }
  if (songId) {
    pendingRelease.delete(songId);
    for (const b of buckets.values()) b.owned.delete(songId);
  }
});

/** 清掉所有指向该解析后 id 的别名，避免条目死后留下悬空别名。 */
function dropAliasesFor(resolvedId: string): void {
  for (const [q, r] of alias) {
    if (r === resolvedId) alias.delete(q);
  }
}

/**
 * D(2026-12-21) 一次下载字节复用：换源内容闸门 verified 后，把这次抓到的整曲字节
 * 直接登记进 membuf + prefetch 索引 —— 出流侧 `prefetchHit(songId)` 立即命中内存回环，
 * 不再二次下载。`aliasFrom` 可把队列行 id 指向同一份字节（同区内解析后 id 语义）。
 */
export async function registerVerifiedMemBuffer(
  buf: Buffer,
  bytes: number,
  opts: { songId: string; resolvedId?: string; aliasFrom?: string[] },
): Promise<boolean> {
  const primary = opts.resolvedId || opts.songId;
  if (!primary || !buf || buf.length === 0) return false;
  await ensureLoopbackBase();
  if (!loopbackBaseRef) return false;
  const token = registerMemStream(buf, undefined, { songId: primary, prefetched: true });
  if (!token) return false;
  const entry: PrefetchEntry = {
    token,
    url: `${loopbackBaseRef()}/rest/membuf/${token}`,
    bytes: bytes > 0 ? bytes : buf.length,
    at: Date.now(),
  };
  const keys = new Set<string>([primary, opts.songId]);
  for (const k of opts.aliasFrom || []) if (k) keys.add(k);
  for (const k of keys) if (k) bySong.set(k, entry);
  if (opts.songId && opts.songId !== primary) alias.set(opts.songId, primary);
  for (const from of opts.aliasFrom || []) {
    if (from && from !== primary) alias.set(from, primary);
  }
  log.info(`验证字节已登记 membuf song=${primary} bytes=${entry.bytes} token=${token.slice(0, 12)}`);
  return true;
}

/** 预取请求的落地形态（只用于排程计数与可观测日志，调用方多数忽略）。
 *  - started  : 当场启动（占用并发槽）
 *  - queued   : 并发已满，进 FIFO 等待
 *  - cached   : 该曲已有存活预取条目（不用再下）
 *  - inflight : 该曲正在下载
 *  - skip     : 闸门拦下（空 id / 已判死）
 *  ★ 2026-12-01：`taken++` 只对「真的进了预取管线」（started/queued）与「已经就绪」
 *  （cached/inflight）计数；闸门 1 静默 return 不再吃掉 lookahead 名额。 */
export type PrefetchRequestResult = "started" | "queued" | "cached" | "inflight" | "skip";

/**
 * 预取一首（幂等）。fire-and-forget 用；返回的 promise 仅供测试等待。
 * 命中任一闸门 → 立即 resolve，不产生任何副作用。
 * **入参是队列行 id**；索引实际登记在 `resolvePreferredSong` 之后的 id 上（见 doPrefetch）。
 */
export function prefetchSong(songId: string, bucketId: string = DEFAULT_PREFETCH_BUCKET): Promise<void> {
  const st = requestPrefetch(songId, bucketId);
  if (st === "started" || st === "inflight") return inflight.get(songId) ?? Promise.resolve();
  return Promise.resolve();
}

/** 取（或建）一个播放器预取桶。 */
function ensureBucket(bucketId: string): PrefetchBucket {
  const id = bucketId || DEFAULT_PREFETCH_BUCKET;
  let b = buckets.get(id);
  if (!b) {
    b = { id, want: [], queued: [], owned: new Set(), lastActiveAt: Date.now() };
    buckets.set(id, b);
  }
  return b;
}

/** 回收长期没有活动的桶（含其名下的预取内存）。 */
function sweepBuckets(now = Date.now()): void {
  for (const [id, b] of buckets) {
    if (now - b.lastActiveAt > PREFETCH_BUCKET_TTL_MS) {
      buckets.delete(id);
      if (lastServedBucket === id) lastServedBucket = null;
      releaseBucketOwned(b);
    }
  }
}

/** 某首歌是否仍被**其它**存活桶需要（共享内容不误删）。按解析后 id 比对，覆盖换源别名。 */
function ownedByOtherBucket(songId: string): boolean {
  const resolved = alias.get(songId) ?? songId;
  for (const other of buckets.values()) {
    for (const o of other.owned) {
      if (o === songId) return true;
      if ((alias.get(o) ?? o) === resolved) return true;
    }
  }
  return false;
}

/** 从索引里摘掉一首预取的歌并立即释放它的内存条目。返回释放字节数。 */
function dropPrefetchedSong(songId: string): number {
  const resolved = alias.get(songId) ?? songId;
  let freed = 0;
  for (const key of new Set([songId, resolved])) {
    const e = bySong.get(key);
    if (!e) continue;
    freed += releaseMemStream(e.token);
    bySong.delete(key);
    dropAliasesFor(key);
  }
  alias.delete(songId);
  return freed;
}

/** 释放一个桶名下的预取内存：在途的先挂 pending，落地即回收。 */
function releaseBucketOwned(b: PrefetchBucket): { songs: number; bytes: number } {
  let songs = 0;
  let bytes = 0;
  for (const songId of b.owned) {
    if (ownedByOtherBucket(songId)) continue;
    if (inflight.has(songId) || inflightByResolved.has(songId)) {
      pendingRelease.add(songId);
      continue;
    }
    const freed = dropPrefetchedSong(songId);
    if (freed > 0) {
      songs++;
      bytes += freed;
    }
  }
  if (songs > 0) {
    log.info(`[prefetch] bucket=${b.id} 播放结束回收 ${songs} 首/${Math.round(bytes / MB)}MB`);
  }
  return { songs, bytes };
}

/** 播放结束（停止/清空/下线/换队）时彻底回收该播放器桶：
 *  立即删桶 + 删它名下**没有其它桶还需要**的预取内存与索引；在途的落地即回收。
 *  返回实际释放的歌曲数与字节数（供测试与日志核对）。 */
export function releasePrefetchBucket(bucketId: string): { songs: number; bytes: number } {
  const id = bucketId || DEFAULT_PREFETCH_BUCKET;
  const b = buckets.get(id);
  if (!b) return { songs: 0, bytes: 0 };
  buckets.delete(id);
  if (lastServedBucket === id) lastServedBucket = null;
  return releaseBucketOwned(b);
}

/** 同步登记入口（P1-3）：返回本次请求的落地形态，供排程侧按「真启动」计数。
 *  `bucketId` = 播放器预取桶（裸 playerId）；缺省落 default 桶。 */
function requestPrefetch(songId: string, bucketId: string = DEFAULT_PREFETCH_BUCKET): PrefetchRequestResult {
  if (!songId) return "skip";
  // 闸门 0(2026-10-28):已判死 ⇒ 一个字节都不下。此前只有「已缓存 / 在途 / 并发上限」
  // 三道闸门,一首试听片段每次轮到都重新下一遍(240 实测同一首 972KB / 6h 内 5 次)。
  if (playabilityReader?.(songId) === "unplayable") return "skip";
  const b = ensureBucket(bucketId);
  b.lastActiveAt = Date.now();
  // 归属登记：播放结束时按 owned 回收内存；共享曲（多桶都要）不会被单桶释放误删。
  b.owned.add(songId);
  const live = findLiveEntry(songId);
  if (live && refreshEntry(live.entry)) {
    // cached 命中续期，避免"预取刚完成但 10/30 分钟后过期"式浪费
    return "cached"; // 闸门 1（已缓存）
  }
  if (inflight.has(songId)) return "inflight"; // 闸门 1（在途）
  // 同一首歌在同一桶里只排一次（多桶之间允许各排一份，inflight 全局去重兜底）。
  if (!b.queued.includes(songId)) b.queued.push(songId);
  drain();
  return inflight.has(songId) ? "started" : "queued";
}

/** 占用一个并发槽并启动（`inflight` 登记在这里，保证后续请求能看到「在途」）。
 *  启动即从所有桶的排队里摘掉该曲 —— 避免多个桶的重复排队在落地后又被扫到。 */
function startOne(songId: string, bucketId: string = DEFAULT_PREFETCH_BUCKET): void {
  for (const b of buckets.values()) {
    const i = b.queued.indexOf(songId);
    if (i >= 0) b.queued.splice(i, 1);
  }
  const p = runOne(songId, bucketId);
  inflight.set(songId, p);
}

/**
 * 队列变动后预取前方 N 首（fire-and-forget）。
 * **「下一首是谁」一律由 `peekUpcomingPositions` 算**（四种 playMode 全覆盖、只读不改状态）。
 * `n` 省略时取运行时配置（settings `lookahead`，前端「媒体获取」页可调）。
 */
export function prefetchUpcoming(
  peek: QueuePeekSource | undefined,
  n?: number,
  bucketId: string = DEFAULT_PREFETCH_BUCKET,
): void {
  if (!peek) return;
  const count = n ?? prefetchLookahead();
  if (count <= 0) return;
  // 单曲循环没有「下一首」（与 QueueController.peekNext 的 `one => -1` 同口径）。
  // 预探测仍需 peek 返回当前曲（判它可不可播），但**预取**不需要 —— 当前曲已经在播，
  // 再灌一遍整曲只会白占串行通道（并发恒 1）。
  if (peek.playMode === "one") return;
  try {
    // 判死曲不占预取额度(2026-11-18)：与 drainPreheat.peekNextSongId 的 `skipDead`
    // 同一判据 —— 起播会被跳过的歌，预取它等于白占串行通道（并发恒 1），真下一首
    // 反而排不上。多看几个位置，凑够 count 个「非判死」即停。
    // 注：闸门 0（prefetchSong 内部）仍保留 —— 这里只是不把它算进额度。
    const { positions } = peekUpcomingPositions(peek, Math.max(count, count * 4));
    const want: string[] = [];
    let taken = 0;
    for (const p of positions) {
      if (taken >= count) break;
      const songId = peek.items?.[p]?.songId;
      if (!songId) continue;
      if (playabilityReader?.(songId) === "unplayable") {
        log.info(`[prefetch] bucket=${bucketId} 落点 pos=${p} song=${songId} 跳过：已判死(unplayable)`);
        continue;
      }
      const st = requestPrefetch(songId, bucketId);
      // P1-7 三态日志：完成/失败/跳过原因都由后续 doPrefetch/attempt 记；这里记**排程**三态。
      log.info(
        `[prefetch] bucket=${bucketId} 落点 pos=${p} song=${songId} 排程=${st}` +
          (st === "skip" ? "（闸门拦下，不占 lookahead 名额）" : ""),
      );
      // ★ 2026-12-01（P1-3）：只有真进了管线的请求才占用「向前 N 首」的额度。
      // 此前无条件 taken++ ⇒ 一次 aliasLive 假命中就把额度吃掉，真正下一首永远排不上。
      if (st === "skip") continue;
      want.push(songId);
      taken++;
    }
    // 本桶的最新窗口：清掉已经不在「前方 N 首」里的排队项（换歌/改模式后旧项作废）。
    const b = ensureBucket(bucketId);
    b.want = want;
    b.lastActiveAt = Date.now();
    b.queued = b.queued.filter((id) => want.includes(id));
  } catch (e: any) {
    // 预取绝不能影响调用方（localSetIndex / 切歌推进）。
    log.debug(`预取排程异常（已忽略）: ${String(e?.message || e).slice(0, 120)}`);
  }
}

async function runOne(songId: string, bucketId: string = DEFAULT_PREFETCH_BUCKET): Promise<void> {
  running++;
  try {
    await doPrefetch(songId, bucketId);
  } catch (e: any) {
    log.debug(`[prefetch] ${songId} 异常（已忽略）: ${String(e?.message || e).slice(0, 160)}`);
  } finally {
    running--;
    inflight.delete(songId);
    // 失败/跳过路径清掉「等待回收」标记，避免集合长期驻留（成功路径已自行消费）。
    pendingRelease.delete(songId);
    drain();
  }
}

/**
 * 并发闸门放行：在**有活的桶之间轮转**取下一首。
 *
 * 每轮每桶只取一首（该桶队列头 = 该播放器最靠前的那首），并发=2 时两个在播播放器
 * 的 depth0 都能排上；单播放器独占时仍按自己的优先序逐首消费（行为与旧 FIFO 一致）。
 * 全局 `running ≤ 并发上限`、同曲 `inflight` 全局去重的约束不变。
 */
function drain(): void {
  sweepBuckets();
  while (running < prefetchConcurrency()) {
    const next = pickFromBuckets();
    if (!next) break;
    if (aliasLive(next.songId) || inflight.has(next.songId)) continue;
    lastServedBucket = next.bucketId;
    startOne(next.songId, next.bucketId);
  }
}

/** 轮转取一个待下载项：从上次服务过的桶之后开始，跳过已缓存/在途的项。 */
function pickFromBuckets(): { songId: string; bucketId: string } | null {
  const ids = [...buckets.keys()];
  if (ids.length === 0) return null;
  const startAt = lastServedBucket ? ids.indexOf(lastServedBucket) : -1;
  for (let i = 1; i <= ids.length; i++) {
    const bucketId = ids[(startAt + i + ids.length) % ids.length];
    const b = buckets.get(bucketId);
    if (!b) continue;
    while (b.queued.length > 0) {
      const songId = b.queued.shift()!;
      if (aliasLive(songId) || inflight.has(songId)) continue;
      b.lastActiveAt = Date.now();
      return { songId, bucketId };
    }
  }
  return null;
}

/**
 * 本地行解析预热的去重记账（resolvedId → 上次预热时刻）。
 * 5 分钟与 localSourceProbe 的本地失败记忆同量级：同一首在队列里反复成为「下一首」
 * 时不必每拍都跑一遍（l: 行虽是微秒级，但日志会淹没排障）。
 */
const localWarmAt = new Map<string, number>();
const LOCAL_WARM_TTL_MS = 5 * 60_000;

/**
 * 本地行「解析预热」：只算可播结论，**不下一个字节**（2026-11-05）。
 *
 * 与网络行预取的分工:网络行把整曲字节灌进 membuf；本地行从磁盘直读，灌 membuf
 * 纯浪费，但「这首到底能不能播」仍值得在曲末之前算完 —— 否则起播路径第一次裁决
 * 就落在排空窗口里（240 现场 RESOLVE-AUDIO 23s）。
 */
async function warmLocalResolve(resolvedId: string, queueId: string): Promise<void> {
  const last = localWarmAt.get(resolvedId);
  if (last && Date.now() - last < LOCAL_WARM_TTL_MS) return;
  localWarmAt.set(resolvedId, Date.now());
  const t0 = Date.now();
  try {
    const { resolvePlayableRow } = await import("./resolveAudio.js");
    const r = await resolvePlayableRow(resolvedId);
    // 队列行 id 与解析后 id 不同时仍登记别名(与网络行同一口径)。
    if (queueId !== resolvedId) alias.set(queueId, resolvedId);
    log.info(
      `[prefetch] ${resolvedId} 本地行解析预热 reason=${r.reason} ok=${r.row ? 1 : 0} ms=${Date.now() - t0}`,
    );
  } catch (e: any) {
    log.debug(`[prefetch] ${resolvedId} 本地行解析预热异常(已忽略): ${String(e?.message || e).slice(0, 160)}`);
  }
}

/** 等一个已有填充结束(ended/error)或超时/被外部 abort。轮询 50ms(后台路径,成本可忽略)。 */
async function waitFillSettled(fill: MemFill, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const t0 = Date.now();
  while (!fill.ended && !fill.error) {
    if (signal?.aborted) return;
    if (Date.now() - t0 >= timeoutMs) return;
    await new Promise<void>((r) => setTimeout(r, 50));
  }
}

// 后台预取上下文包裹:让宿主 HTTP 对预取链路的插件请求按 host 温和节流
// (2026-12-24 限流治理 C),不影响前台播放/手动搜索。
async function doPrefetch(songId: string, bucketId: string = DEFAULT_PREFETCH_BUCKET): Promise<void> {
  return runAsBackgroundTask("prefetch", () => doPrefetchInner(songId, bucketId));
}

async function doPrefetchInner(songId: string, bucketId: string = DEFAULT_PREFETCH_BUCKET): Promise<void> {
  const queuedLive = findLiveEntry(songId);
  if (queuedLive && refreshEntry(queuedLive.entry)) {
    return; // 闸门 1（排队期间可能已被填上，命中续期）
  }
  const row = db.select().from(songs).where(eq(songs.id, songId)).get() as any;
  if (!row) return;
  // 闸门 0 的**权威版**（同步版本可能因句柄未装载而漏判，这里补一次，且装载句柄）：
  // 已判死的歌直接返回，连 resolvePreferredSong / 换源链都不跑 —— 不产生任何上游字节。
  const sf0 = await import("./online/streamFallback.js");
  playabilityReader = sf0.getCachedPlayability;
  if (playabilityReader(songId) === "unplayable") {
    log.debug(`[prefetch] ${songId} 已判死(unplayable),跳过预取(不下字节)`);
    return;
  }

  // 出流侧（/rest/stream、cast、flow 三处）都先过 resolvePreferredSong —— 预取必须登记在
  // **解析后**的 id 上。否则「队列行是 webId、实际出流是组内 localId」时，
  // 出流查 prefetchHit(resolvedId) 必然 miss（240 实测：83dc3a9b 预取、fa623669 出流）。
  // 惰性 import：preferredSource 会拉进 playPreference / localSourceProbe，
  // 静态 import 可能引出循环依赖（参照 networkInput 对 streamFallback 的 await import 写法）。
  const { resolvePreferredSong } = await import("./preferredSource.js");
  const resolved: any = await resolvePreferredSong(row);
  const resolvedId: string = resolved?.id ?? songId;

  // 解析后去重：同一个 resolvedId 可能被多个队列行映射（组内多个 web 兄弟行）。
  // ★ 2026-12-23：必须用 liveEntryFor 判断存活并续期；旧写法 `bySong.has` 不检查 TTL，
  // 临近过期的条目会被静默跳过（不刷新也不重取），过期后播放回落冷路径（240 实测）。
  const existing = liveEntryFor(resolvedId) ?? (songId !== resolvedId ? liveEntryFor(songId) : null);
  if (existing) {
    alias.set(songId, resolvedId);
    if (refreshEntry(existing)) {
      log.info(
        `[prefetch] ${songId} cand=${resolvedId} 复用存活预取条目 token=${existing.token.slice(0, 12)}(已续期)`,
      );
      return;
    }
  }

  // 闸门 5：网络源才下字节；`l:` 本地磁盘行改走「解析预热」(2026-11-05)。
  //
  // 原来的 `return` 什么都不做：本地行既不下字节，也没提前把可播结论算好 ——
  // 曲末换歌时起播路径才第一次 `resolvePlayableRow`（240 现场那一步耗 23s）。
  // 现在仍不取字节（本地文件走 membuf 纯浪费），但把结论提前算出来并留一行可 grep 的日志。
  if (!(await isNetworkSong(resolved))) {
    await warmLocalResolve(resolvedId, songId);
    return;
  }

  // ---- 候选源链（组内换源，2026-10-12 用户拍板）----
  // 首选行判死后**不直接跳下一首**：同曲多源组里其他网络源可能完整可播（平台 A 只给
  // 30s 试听、平台 B 给全曲是常态 —— 240 实测泪海-许茹芸：汽水 29s 片段、酷狗 404）。
  // 候选链 = 解析后的首选行 + 同组其他网络源行（WebDAV 行优先于平台 web 行：
  // 自己的曲库文件没有「试听片段」问题），逐个抓取 + 判官，通过即登记。
  const candidates = await listPrefetchCandidates(resolved, resolvedId);

  // 闸门 3：预算 —— 给正在播的那条留一半（在途字节是**全局**记账，预取也占）。
  const budgetBytes = prefetchBudgetBytes();
  const icfg = prefetchIntegrityConfig();
  // 判官开时才惰性 import streamFallback（会拉进 registry/plugins，静态引入有环风险；
  // networkInput 对同一模块也是惰性 import，模式已验证）。
  // ⚠ 相对基准是本文件（src/services/source/）—— online 在 source **下面**，是 ./ 不是 ../
  const sf = icfg.enabled ? await import("./online/streamFallback.js") : null;
  await ensureLoopbackBase();

  // ---- 冷播放搭车登记（2026-10-13）----
  // 播放路径（bufferNetworkSource）发现同一首有预取正在飞时，不起第二份下载，
  // 等这一份落地（有界，见 index.ts）。只在**确定要下了**之后登记（五道闸门全过、
  // 候选链已算出）—— 排队中 / 被闸门拦下的场景等它没有意义，那些走冷路径。
  // 判官判死（试听片段）时本 promise 照常 settle，播放侧拿到「没落地」落冷路径，
  // 此时负缓存已被判官写上，冷路径选源/跳过行为与今天一致（且不双份下载）。
  let settleJoin: () => void = () => {};
  const joinP = new Promise<void>((r) => { settleJoin = r; });
  inflightByResolved.set(resolvedId, joinP);

  // 自带 AbortController + 兜底计时器：预取没人会 abort 它，不能泄漏。
  const ctrl = new AbortController();
  const guard = setTimeout(() => ctrl.abort(), prefetchGraceMs() + PREFETCH_GUARD_GRACE_MS);
  // 真拿到完整字节并过了判官的候选（按 id 去重：too-small 的候选会被重试一次，
  // 不能用自增计数，否则「全候选判死」的判断会算重）。
  const evaluatedIds = new Set<string>();
  const deadIds = new Set<string>();
  /**
   * too-small 重试队列（2026-10-21 用户拍板）。
   *
   * 判据背景：too-small（<64KB）几乎都是**上游一次截断/错误页**，不是「这首歌只有
   * 试听片段」—— 240 实测同一首预取拿到 <64KB，几分钟后播放路径整曲缓冲 1.93MB
   * 成功。此前直接 `markUnplayable`（TTL 5 分钟）会让 `QueueController.judgePlayable`
   * 把整首歌判跳，正是「一直跳下一首」的放大器。
   *
   * 现在的顺序：主链先把**同曲其他源**全部试完（真正的换源），都没成才回到这里
   * 把 too-small 的候选**再抓一次**；重试仍 too-small **也不写负缓存**（弱信号，
   * 交给播放侧 probe 用 404/403 做硬判定），避免一次上游截断把整首歌判跳。
   */
  const tooSmallRetry: any[] = [];

  /** 抓一个候选并判定/登记。ok = 已登记；dead = 内容判死；toosmall = 可重试；skip = 闸门/取流失败。 */
  const attempt = async (cand: any): Promise<"ok" | "dead" | "toosmall" | "skip"> => {
    if (ctrl.signal.aborted) return "skip"; // 预取宽限已到期:静默放弃,不再试后续候选
    // 闸门 4：超单文件上限必然 too-big，白取一趟（每个候选各判一次）。
    const csize = typeof cand.size === "number" && cand.size > 0 ? cand.size : 0;
    if (csize > prefetchMaxFileBytes()) return "skip";
    // 闸门 3（候选循环内复判：在途字节会随抓取增长）。
    const estimate = csize > 0 ? csize : PREFETCH_ASSUMED_BYTES;
    if (bufferedInFlightBytes() + estimate > budgetBytes * prefetchBudgetRatio()) {
      log.debug(`[prefetch] ${songId} 预算闸门拦下 cand=${cand.id} inFlight=${bufferedInFlightBytes()} est=${estimate}`);
      return "skip";
    }
    // 与出流**共用同一份** URL 推导（见 networkInput.ts）—— 喂候选行。
    const net = await resolveNetworkInput(cand);
    if (!net) return "skip";
    // D(2026-12-21)：空直链候选在 resolveNetworkInput → 换源闸门里已经「整曲下载 + 判官 +
    // 登记 membuf」⇒ 这里直接复用那次下载的字节，绝不再下第二遍。
    const reused = liveEntryFor(cand.id) ?? (cand.id !== resolvedId ? liveEntryFor(resolvedId) : null);
    if (reused && refreshEntry(reused)) {
      bySong.set(cand.id, reused);
      bySong.set(resolvedId, reused);
      alias.set(songId, resolvedId);
      if (pendingRelease.has(songId) || pendingRelease.has(resolvedId)) {
        pendingRelease.delete(songId);
        pendingRelease.delete(resolvedId);
        if (!ownedByOtherBucket(songId) && !ownedByOtherBucket(resolvedId)) {
          dropPrefetchedSong(songId);
          log.info(`[prefetch] bucket=${bucketId} ${songId} 下载途中桶已释放 ⇒ 落地即回收`);
          return "ok";
        }
      }
      log.info(`[prefetch] bucket=${bucketId} ${songId} cand=${cand.id} 换源闸门已验证并登记字节 ⇒ 复用(不再二次下载)`);
      const { evictStreamFallbackCache } = await import("./online/streamFallback.js");
      evictStreamFallbackCache(cand.id);
      if (songId !== cand.id) evictStreamFallbackCache(songId);
      return "ok";
    }
    if (reused) {
      // 续期失败（恰好过期）：清掉陈旧索引后继续新建填充，不能被死条目拦住。
      bySong.delete(cand.id);
      if (cand.id !== resolvedId) bySong.delete(resolvedId);
    }
    if (sf0.isUrlInCooldown(net.url)) {
      log.info(`[prefetch] ${songId} cand=${cand.id} URL 处于判死冷却期 ⇒ 跳过`);
      return "skip";
    }
    const webdavCand = isWebDAVSourceSong(cand);

    // ---- 统一下载器/单曲单次上游读取(2026-12-23)----
    // 同一首歌只保留一条 MemFill:冷路径/其他请求正在填时直接等它落地并复用索引,
    // 不再起第二份上游读取;本预取创建 fill 后边下边写进 fill,判官通过才 finishMemFill
    // 登记进 memStreams(未过判官前不暴露完成态索引,保持原「判官先于登记」语义)。
    const indexFillEntry = (f: MemFill, bytes: number): PrefetchEntry | null => {
      if (!f.readyToken || !loopbackBaseRef) return null;
      return {
        token: f.readyToken,
        url: `${loopbackBaseRef()}/rest/membuf/${f.readyToken}`,
        bytes: bytes > 0 ? bytes : f.received,
        at: Date.now(),
      };
    };
    const existingFill = getMemFill(resolvedId);
    if (existingFill) {
      if (!existingFill.ended && !existingFill.error) {
        // 冷路径(或其它请求)正在填同一首:等它结束(有界),绝不并行起第二份上游。
        await waitFillSettled(existingFill, prefetchGraceMs(), ctrl.signal);
        if (ctrl.signal.aborted) return "skip";
      }
      // 只有登记 token 仍存活才算可复用;释放/驱逐后的陈旧完成条目先摘除再重新填。
      if (existingFill.ended && existingFill.readyToken && peekMemStream(existingFill.readyToken)) {
        const entry = indexFillEntry(existingFill, existingFill.received);
        if (!entry) return "skip";
        bySong.set(cand.id, entry);
        if (cand.id !== resolvedId) bySong.set(resolvedId, entry);
        alias.set(songId, resolvedId);
        log.info(`[prefetch] ${songId} cand=${cand.id} 复用同曲在填/已填字节(不再二次下载)`);
        return "ok";
      }
      // 已有失败态:静默跳过,不重试同一死源。
      if (existingFill.error) {
        log.debug(`[prefetch] ${songId} cand=${cand.id} 同曲填充已失败 reason=${existingFill.error} ⇒ 跳过`);
        return "skip";
      }
      // 已完成但登记 token 已释放/无 token:摘掉旧条目,继续创建新填充。
      if (existingFill.ended) {
        discardMemFill(existingFill, "stale-fill");
      }
    }
    const fill = startMemFill(resolvedId);
    if (!fill) {
      log.debug(`[prefetch] ${songId} 并发填充已满 ⇒ 跳过预取`);
      return "skip";
    }
    fill.prefetched = true;
    if (!claimFillDriver(fill)) {
      log.debug(`[prefetch] ${songId} 同曲填充已有驱动器 ⇒ 跳过(等待已有驱动)`)
      return "skip";
    }
    // 独立 abort 通道:清扫/判死 abortMemFill 时只中止本次上游读取,不影响预取后续候选。
    const fillCtrl = new AbortController();
    const onOuterAbort = () => fillCtrl.abort(new Error("prefetch-abort"));
    if (ctrl.signal.aborted) fillCtrl.abort(new Error("prefetch-abort"));
    else ctrl.signal.addEventListener("abort", onOuterAbort, { once: true });
    fill.abort = fillCtrl;

    // P1(2026-12-23):预取候选超时改读 Web「媒体获取」页设置(默认停摆 10s / 总时长 25s);
    // WebDAV 候选仍走固定 30s/120s 档。240 实测 gmdl TTFB p95 3.42s,旧 2.5s 误杀约 24%。
    const candTimeouts = getPrefetchCandidateTimeoutsMs();
    let r: Awaited<ReturnType<typeof fetchWholeSongBuffered>>;
    try {
      r = await fetchWholeSongBuffered(net.url, net.headers, {
        signal: fillCtrl.signal,
        retries: 0,
        sink: {
          onHeaders: (len) => { if (len && len > 0) fill.total = len; },
          onChunk: (chunk) => appendMemFill(fill, chunk),
          emittedBytes: () => fill.received,
        },
        ...(webdavCand
          ? { webdav: true }
          : { deadlineMs: candTimeouts.deadlineMs, stallMs: candTimeouts.stallMs }),
      });
    } finally {
      ctrl.signal.removeEventListener("abort", onOuterAbort);
    }
    if (!r.ok) {
      // 静默：kind 不写任何可播性缓存（那是 PreProbe 的地盘）。
      // 取流失败:放弃本填充(摘表,让冷路径/下一候选可重新开填充)。
      discardMemFill(fill, `fetch:${r.kind}`);
      log.debug(`[prefetch] ${songId} cand=${cand.id} 未成 kind=${r.kind}${r.err ? ` err=${r.err}` : ""}`);
      return "skip";
    }
    // ---- 完整性判官（红线 3 的唯一例外，理由见文件头）----
    // 依据是「整首字节已在手里」这个硬事实：判死 ⇒ 不登记 + 记无源负缓存 + 换下一个候选。
    if (icfg.enabled) {
      const expectedSec = candidateDurationSec(cand, row);
      const verdict = await judgePrefetchedBuffer(r.buf, expectedSec, {
        title: cand.title ?? row.title ?? "",
        artist: cand.artist ?? row.artist ?? "",
        album: cand.album ?? row.album ?? "",
      });
      if (verdict.dead) {
        evaluatedIds.add(cand.id);
        const act = verdict.actualSec !== undefined ? ` 实际${Math.round(verdict.actualSec)}s` : "";
        const exp = verdict.expectedSec !== undefined ? ` 期望${Math.round(verdict.expectedSec)}s` : "";
        // 判死:放弃本填充(正在从该填充读的冷路径连接随之收尾)。
        discardMemFill(fill, `judge:${verdict.reason}`);
        if (verdict.reason === "too-small") {
          // 先不判死、不写负缓存：主链走完其他源后再重试一次（见 tooSmallRetry）。
          log.info(
            `[prefetch] ${songId} cand=${cand.id} 判 too-small${act}${exp} ⇒ 暂不记负缓存（稍后重试一次）`,
          );
          return "toosmall";
        }
        deadIds.add(cand.id);
        sf?.markUnplayable(cand.id); // 逐个记：出流侧换源/探测/判跳都读这份负缓存
        // E(2026-12-21): 所有判死原因统一登记 URL 冷却(10min) —— 冷却期内换源候选跳过、
        // updateSongUrl 拒绝写回，防止「判死→又换回同一条→再判死」抖动。
        try { sf?.markUrlDead?.(net.url); } catch { /* 冷却登记失败不影响判死结论 */ }
        // 2026-12-20：判死即清坏链 —— 仅当命中的候选 URL 就是库内持久化的 songs.url
        // （避免把组内其他行的正常 url 清掉）；下次播放重新走换源/解析取链。
        try {
          sf?.clearDeadPersistedUrl?.(cand.id, net.url);
          if (row?.id && row.id !== cand.id) sf?.clearDeadPersistedUrl?.(row.id, net.url);
        } catch { /* 清链失败不影响判死结论 */ }
        log.info(
          `[prefetch] ${songId} cand=${cand.id} 完整性判死 reason=${verdict.reason}${act}${exp}` +
            `${verdict.detail ? ` (${verdict.detail})` : ""} ⇒ 记无源负缓存（不登记预取）`,
        );
        return "dead";
      }
      evaluatedIds.add(cand.id);
    }
    // 判官通过 → 合并整曲并登记进 memStreams(后续 Range/seek 走同一份内存字节)。
    finishMemFill(fill);
    const token = fill.readyToken;
    // 驱逐不掉（全是正在消费的在用条目）→ 放弃登记，绝不踢正在播的那条。
    if (!token) {
      discardMemFill(fill, "register-failed");
      log.debug(`[prefetch] ${songId} cand=${cand.id} 注册表无空位，放弃登记（不驱逐在用条目）`);
      return "skip";
    }
    if (!loopbackBaseRef) {
      log.debug(`[prefetch] ${songId} cand=${cand.id} 取不到 loopbackBase，放弃索引`);
      return "skip";
    }
    const entry: PrefetchEntry = {
      token,
      url: `${loopbackBaseRef()}/rest/membuf/${token}`,
      bytes: r.bytes,
      at: Date.now(),
    };
    // 双写：候选 id + 解析后 id。出流侧 resolvePreferredSong 永远解析到 resolvedId，
    // 而 membuf 里存的是**内容**（ffmpeg 不关心字节来自组内哪一行）⇒ 两个 key 同指一条。
    bySong.set(cand.id, entry);
    if (cand.id !== resolvedId) {
      bySong.set(resolvedId, entry);
      log.info(`[prefetch] ${songId} 换源成功：首选 ${resolvedId} 不可用，改用组内候选 ${cand.id}`);
    }
    alias.set(songId, resolvedId);
    // 播放结束竞态（2026-12-01）：下载途中桶已被释放 ⇒ 落地即回收，
    // 不让「已经没有播放器等它」的字节驻留到 TTL（除非别的桶还需要它）。
    if (pendingRelease.has(songId) || pendingRelease.has(resolvedId)) {
      pendingRelease.delete(songId);
      pendingRelease.delete(resolvedId);
      if (!ownedByOtherBucket(songId) && !ownedByOtherBucket(resolvedId)) {
        dropPrefetchedSong(songId);
        log.info(`[prefetch] bucket=${bucketId} ${songId} 下载途中桶已释放 ⇒ 落地即回收`);
        return "ok";
      }
    }
    // ★ 2026-10-21：整曲字节已完整拿到 = 这首歌**确实可播**的硬证据 —— 主动失效
    //   此前写下的负缓存。只清**这份内容实际来自的行**(cand) 与**队列行**
    //   (judgePlayable 的判跳键)；不要清 resolvedId —— 它可能是刚被判死的兄弟源，
    //   清掉会让下一轮预取/探测重复去试一个已知坏的源。
    const { evictStreamFallbackCache } = await import("./online/streamFallback.js");
    evictStreamFallbackCache(cand.id);
    if (songId !== cand.id) evictStreamFallbackCache(songId);
    log.info(`[prefetch] bucket=${bucketId} ${songId} → ${resolvedId} 预取完成 ${r.bytes}B/${Math.round(r.ms)}ms → 切过去即零上游`);
    return "ok";
  };
  try {
    // 第一轮：候选链按原顺序（首选 + 组内其他网络源），too-small 先挂起。
    for (const cand of candidates) {
      if (ctrl.signal.aborted) break;
      const out = await attempt(cand);
      if (out === "ok") return;
      if (out === "toosmall") tooSmallRetry.push(cand);
    }
    // 第二轮：其他源都没成，too-small 的候选再抓一次（只此一次）。
    for (const cand of tooSmallRetry) {
      if (ctrl.signal.aborted) break;
      const out = await attempt(cand);
      if (out === "ok") return;
      if (out === "dead") {
        deadIds.add(cand.id);
        sf?.markUnplayable(cand.id);
        log.info(`[prefetch] ${songId} cand=${cand.id} 重试判死 ⇒ 记无源负缓存`);
      } else if (out === "toosmall") {
        // ★ 重试仍 too-small **不写负缓存**（2026-10-21）：它只是「这次拿到的字节
        //   太小」这一个弱信号 —— 240 实测同一首预取两次 <64KB、播放路径几分钟后
        //   整曲缓冲 1.93MB 成功。写 5 分钟「无源」会让 judgePlayable 直接判跳，
        //   正是「一直跳下一首」的放大器。真死假死交给播放侧 probe(404/403 才是硬证据)。
        log.info(`[prefetch] ${songId} cand=${cand.id} 重试仍 too-small ⇒ 不记负缓存（弱信号，交给播放侧探测）`);
      }
    }
    // 全候选都判死（每个候选都真拿到了完整字节且都判死）⇒ 把**队列行 id** 也标上。
    // judgePlayable/客户端「无可用源」判定按**队列行 id** 查（QueueController.judgePlayable），
    // 不标这一条的后果是播 30s 试听片段而不是跳下一首。有候选没被评估（取流失败/
    // 闸门拦下）时不标 —— 知识不完整，不能把「未知」当「死」（红线同 streamFallback 2026-09-11）。
    if (deadIds.size > 0 && deadIds.size === evaluatedIds.size && evaluatedIds.size === candidates.length && songId !== resolvedId) {
      sf?.markUnplayable(songId);
      log.info(`[prefetch] ${songId} 全部 ${candidates.length} 个候选源均判死 ⇒ 记队列行负缓存（跳下一首）`);
      return;
    }
    if (ctrl.signal.aborted) {
      log.info(`[prefetch] bucket=${bucketId} ${songId} 预取宽限等待到期 ⇒ 静默放弃本任务(不写可播性负缓存)`);
      return;
    }
    // P1-7 三态日志的「失败」态：到这儿说明没有任何候选登记成功（每个候选的失败原因
    // 已由 attempt 内的 debug/info 逐条记录，这里补一条可 grep 的汇总）。
    log.info(
      `[prefetch] bucket=${bucketId} ${songId} 预取失败：${candidates.length} 个候选均未落地` +
        `（判死 ${deadIds.size} / 已评估 ${evaluatedIds.size}）`,
    );
  } finally {
    clearTimeout(guard);
    inflightByResolved.delete(resolvedId);
    settleJoin();
  }
}

/**
 * 组内换源的候选链：首选行（解析后）打头，随后是同 groupId 的其他行。
 * 排序：WebDAV 行（path `w:`）优先于平台 web 行（自己的曲库文件没有试听片段问题）；
 * 只收**网络源**（本地直读行不走 membuf，且它真能播时出流侧自己会优选到它）。
 * 无 groupId / 查询失败 / 上限为 0 ⇒ 只有首选行（行为与换源前完全一致）。
 */
async function listPrefetchCandidates(resolved: any, resolvedId: string): Promise<any[]> {
  const out: any[] = [resolved];
  const gid = resolved?.groupId;
  if (!gid || prefetchMaxAltSources() <= 0) return out;
  try {
    const sibs = db.select().from(songs).where(eq(songs.groupId, gid)).all() as any[];
    const seen = new Set<string>([resolvedId]);
    const ranked = sibs
      .filter((s) => !!s?.id && !seen.has(s.id))
      .sort((a, b) => webdavRank(a) - webdavRank(b));
    let added = 0;
    for (const s of ranked) {
      if (added >= prefetchMaxAltSources()) break;
      seen.add(s.id);
      if (!(await isNetworkSong(s))) continue;
      out.push(s);
      added++;
    }
  } catch {
    /* 查询失败 ⇒ 只用首选行,行为安全 */
  }
  return out;
}

/** 候选排序：本地(0) > SMB(1) > WebDAV(2) > 平台 web(3)。
 *  本地行不会进候选(非网络源)，保留 0 档只为口径统一。 */
function webdavRank(s: any): number {
  const p = String(s?.path || "");
  if (p.startsWith("l:")) return 0;
  if (p.startsWith("s:")) return 1;
  if (p.startsWith("w:")) return 2;
  return 3;
}

/** 候选行的时长基准：候选自身 duration 优先，缺省回退队列行（同曲多源组两行时长应一致）。 */
function candidateDurationSec(cand: any, queueRow: any): number {
  for (const r of [cand, queueRow]) {
    const d = typeof r?.duration === "number" && r.duration > 0 ? r.duration : 0;
    if (d > 0) return d;
  }
  return 0;
}

// ---------------- 测试用 ----------------

/** 清空全部预取内存状态。 */
export function resetPrefetchForTest(): void {
  bySong.clear();
  alias.clear();
  inflight.clear();
  inflightByResolved.clear();
  buckets.clear();
  lastServedBucket = null;
  pendingRelease.clear();
  running = 0;
}

/** 观测用：当前索引条目数 / 在途数 / 排队数（各桶合计）。 */
export function prefetchStats(): { cached: number; inflight: number; queued: number; running: number } {
  let queued = 0;
  for (const b of buckets.values()) queued += b.queued.length;
  return { cached: bySong.size, inflight: inflight.size, queued, running };
}

/** 观测用：分桶快照（id / want / queued）。用于断言「每个播放器各一份预取」。 */
export function prefetchBucketsForTest(): Array<{ id: string; want: string[]; queued: string[] }> {
  return [...buckets.values()].map((b) => ({ id: b.id, want: [...b.want], queued: [...b.queued] }));
}

/** 观测用：别名表（队列行 id → 解析后 id）快照。用于断言「条目回收后别名不悬空」。 */
export function prefetchAliasesForTest(): Array<[string, string]> {
  return [...alias.entries()];
}

/**
 * 冷播放搭车入口（routes/rest/index.ts 的 bufferNetworkSource 用）：该**解析后
 * songId** 是否有**正在下载**的预取。返回其落地 promise（landed-or-failed，
 * 不 reject；落地后 `prefetchHit` 即可命中）；没有（未触发 / 排队中 / 已结束 /
 * 闸门拦下）⇒ null，调用方走既有冷路径。
 *
 * 语义边界（与文件头红线 1 对齐）：本函数只让播放**等待同一份在途下载**，
 * 绝不把预取拉进播放路径的 single-flight（`song:${songId}` 重试表保持为空，
 * 既有守卫 retryLoopKeysForTest 不变）。
 */
export function prefetchInFlight(songId: string): Promise<void> | null {
  if (!songId) return null;
  return inflightByResolved.get(songId) ?? null;
}
