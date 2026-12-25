// ==================== MusicFetch 任务级配置 ====================
//
// 一次下载任务「生效的配置」集中在这里：既包含落盘命名 / 质量门槛（复用 naming.ts /
// types.ts 的既有默认值，不另起一套），也包含并发 / 超时 / 冲突等同一次任务相关的旋钮。
//
// 三条硬性需求在本文件里各有对应开关（由上层 orchestrator 消费）：
//   1. 同一首网络源的歌只下载一次（幂等，跨任务也不重复下）→ 上层配合 `source.ts` +
//      `existing.ts` 判定「是否已有」，本配置提供 `skipIfInLibrary`；
//   2. 只下载最高音质（且必须是完整歌曲）→ `strictBestTier`（true=最高档优先、失败后
//      **降档兜底**；false=只在最优档内换源）+ `quality.minDurationSec`（过滤试听片段）；
//   3. 本地 / WebDAV 已有则不重复下 → `skipIfInLibrary`（默认开）。
//
// 注意：本文件刻意**零 IO、零副作用**（除 path.resolve 外），便于单测与在任意层引用。
import * as path from "node:path";
import { DEFAULT_NAMING_CONFIG, type ConflictPolicy, type NamingConfig } from "./naming.js";
import { DEFAULT_QUALITY_CONFIG, type QualityConfig } from "./types.js";
import type { IntegrityLevel } from "./integrity.js";
// 仅取类型（type-only import：编译后擦除，不会把 200KB+ 的转换表拖进本「零 IO」模块）。
import type { ChineseVariant } from "../../utils/chineseConv.js";

/** 默认下载根目录（落盘成品）。 */
export const DEFAULT_DOWNLOAD_ROOT = "/MUSIC/DOWNLOAD";
/** 默认缓存根目录（半成品 / 死信）。 */
export const DEFAULT_CACHE_ROOT = "/MUSIC/DOWNLOADCACHE";
/** 洗版成品根目录（容器内英文目录；宿主机挂载自 …/无损音乐）。 */
export const DEFAULT_LOSSLESS_ROOT = "/MUSIC/LOSSLESS";
/** 洗版目标门槛默认值（kbps）：压缩无损（flac/alac/ape）≥700；未压缩无损（wav/aiff）≥1400。 */
export const DEFAULT_UPGRADE_COMPRESSED_MIN_KBPS = 700;
export const DEFAULT_UPGRADE_UNCOMPRESSED_MIN_KBPS = 1400;
/** 洗版目标门槛允许范围（kbps）：配置解析与 PUT /upgrade/config 都会钳制到该闭区间。 */
export const UPGRADE_MIN_KBPS_FLOOR = 64;
export const UPGRADE_MAX_KBPS_CEIL = 8192;
/** 把洗版目标门槛归一成范围内的整数；非有限数回落 fallback。 */
export function clampUpgradeMinKbps(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v)
    ? Math.min(UPGRADE_MAX_KBPS_CEIL, Math.max(UPGRADE_MIN_KBPS_FLOOR, Math.floor(v)))
    : fallback;
}

/** 标签修复扫描范围(2026-10-16):download=仅流媒体下载目录 / lossless=仅无损目录 / both=两者。 */
export type TagRepairScope = "download" | "lossless" | "both";

/** 一次下载任务生效的完整配置。 */
export interface FetchConfig {
  enabled: boolean;
  /** 成品落盘根目录，默认 "/MUSIC/DOWNLOAD" */
  downloadRoot: string;
  /** 缓存/半成品根目录，默认 "/MUSIC/DOWNLOADCACHE" */
  cacheRoot: string;
  /** 可信内网主机（自建信源如 go-music-dl）：命中即放行下载，不受内网段拦截。默认 [] */
  ssrfTrustedHosts: string[];
  /** 任务记录保留天数（终态任务超期自动清理；0 = 关闭自动清理）。默认 30 */
  jobRetentionDays: number;
  /** 全库下载自动续批：任务终态后若仍有待下歌曲，自动开下一批直到全库完成（取消不续）。默认 true */
  libraryAutoContinue: boolean;
  /** 全库下载冷却天数：失败尝试 N 天内不再自动选中（成功歌已迁移本地行天然不会重选）。默认 30 */
  libraryCooldownDays: number;
  /** 定时自动全库下载总开关。默认 false */
  libraryAutoEnabled: boolean;
  /** 定时自动全库下载间隔天数。默认 1 */
  libraryAutoIntervalDays: number;
  /** 定时自动全库下载时刻（HH:mm，服务器本地时区）。默认 "03:00" */
  libraryAutoTimeOfDay: string;
  /** 下载尝试冷却天数：最近 N 天内试过（无论成败）的歌在下载任务里直接跳过（0 = 关闭）。
   *  断点续跑/反复触发不再从头重试（PATCH17，产品定调 2026-10-10）。默认 7 */
  downloadCooldownDays: number;
  /**
   * 死链清理阈值：一首网络歌连续 N 轮都以「资源不存在类」原因失败
   * （NO_CANDIDATE / HTTP_404 / HTTP_410 / HTTP_451 / INTEGRITY_FAILED），
   * 即从曲库移除，并把引用它的歌单条目转成未匹配。0 = 关闭清理（只记不删）。
   * 默认 2（连续两次即判死，产品定调 2026-10-11）—— 移除可逆：歌单条目保留
   * external_* 快照，之后可用「一键在线匹配」拉回来。调大更保守。 */
  deadSongPurgeThreshold: number;
  /** 落盘命名模板（复用 naming.ts） */
  naming: NamingConfig;
  /** 质量门槛（复用 types.ts） */
  quality: QualityConfig;
  /** 本地(l:)/WebDAV(w:)已有同曲 → 跳过不下载。默认 true */
  skipIfInLibrary: boolean;
  /**
   * 最高档优先 + 失败降档兜底（v5.1.18 起语义收敛）。
   * true(默认)：先在最优档内按来源优先级换源，全失败后继续按档位降序降档重试（仍受
   *   qualityFloor / minBitrateKbps 把关，绝不落到门槛以下）。
   * false：只在最优档内换源，最优档全失败即整曲失败（旧行为，宁可失败也不降质）。
   */
  strictBestTier: boolean;
  /** 完整性校验档位，默认 "probe" */
  integrityLevel: IntegrityLevel;
  /** 转码默认开启（用户已拍板） */
  transcodeEnabled: boolean;
  transcodeTarget: "flac" | "alac" | "wav";
  /** 目标采样率（Hz）；**缺省 = 跟随源采样率**（产品定调 2026-10-10：自适应、无上限）。 */
  transcodeSampleRateHz?: number;
  /** 目标位深；**缺省 "auto" = 跟随源位深**（16bit 源→16、24bit 源→24；16/24 = 强制）。 */
  transcodeBitDepth?: 16 | 24 | "auto";
  /**
   * 转码成功后是否**保留缓存目录里的源文件**。true = 源文件留在 cacheRoot（不删除、
   * 也不进入最终音乐库）；false（默认）= 转码产物替代源，源文件即刻清理，避免缓存残留。
   */
  transcodeKeepOriginal: boolean;
  /** 转码时是否把响度归一化到目标 LUFS（-14）。默认开。 */
  /**
   * 响度归一化（-14 LUFS）：**强制的标准化处理**，不是可选增值 —— 所有入库音频统一电平
   * （产品定调 2026-10-10）。与位深/采样率的「跟随源」不同：响度是唯一主动改变音频内容的环节。
   */
  transcodeLoudnessNormalize: boolean;
  /** 响度目标 LUFS；缺省 -14（= services/audio/normalization.ts 的 DEFAULT_TARGET_LUFS）。 */
  transcodeLoudnessTargetLufs: number;
  /** 两遍（先测后编，linear）响度归一化；默认 true，false = 单遍动态。 */
  transcodeLoudnessTwoPass: boolean;
  /**
   * 【下载/洗版链路】来源优先级:「音乐下载 → 配置 → 来源优先级」。
   * 同一音质档内按本列表顺序取链(排前面的先取),跨档仍以更高音质优先。
   * 与【实时播放链路】的 `stream.sourcePriority`(媒体获取页)完全独立、互不串用;
   * 下载/洗版允许把 lx-source 排在最前,不受实时播放白名单影响。
   */
  sourcePriority: string[];
  maxCandidatesPerSong: number;
  /**
   * 单源取链预算(毫秒)。5.1.17 起缺省 **30000**(原 15000)：
   * 洛雪音源要现下脚本 + 在沙箱里跑 musicUrl,冷启动/慢源在 15s 内常常跑不完,
   * 240 实测 `candidate source timeout after 15000ms` 直接让整轮换判空。
   * 只放宽**单源**预算,跨源仍是并发的,所以最坏墙钟代价可控。
   */
  candidateTimeoutMs: number;
  /** 取链后是否对候选做 inspect 预探（拿真实体积/码率来选最高音质）。默认 true。
   *  插件未实现 `inspectSong` 或服务不可达时静默降级（只记 debug 日志）。 */
  inspectCandidates?: boolean;
  /** 单次 inspect 请求超时（毫秒）。默认 8000。与取链/下载预算是**三个独立预算**。 */
  inspectTimeoutMs?: number;
  /** 每首歌最多 inspect 前 N 个候选（按 extra 阶梯预排序后），防请求放大。默认 6。 */
  inspectTopN?: number;
  fileConflictPolicy: ConflictPolicy;
  overwriteExisting: boolean;
  embedCover: boolean;
  maxConcurrentDownloads: number;
  /** 同时推进多少首歌的流水线（目标级并行，PATCH16）。1 = 串行（旧行为）；上限 64（PATCH20）。
   *  注意：全库下载 / 洗版都是**单个**任务，此值就是它们真正的并发天花板 —— 若小于
   *  `maxConcurrentDownloads`，后者永远吃不满。 */
  maxConcurrentTargets: number;
  /** 同时推进多少个 fetch 任务（任务级并行，PATCH19）。每个任务内仍按片串行、片内按目标并行 */
  maxConcurrentJobs: number;
  /** PATCH22 转码总闸：同一时刻最多 N 首歌在跑 ffmpeg 转码（1..16，默认 4），超出 FIFO 排队 */
  maxConcurrentTranscodes: number;
  maxConcurrentPerHost: number;
  perHostMinIntervalMs: number;
  /** 0 = 不限速（单位 KB/s） */
  rateLimitKBps: number;
  perFileTimeoutSec: number;
  stallTimeoutSec: number;
  syncToPlaylistIds: string[];
  scanBatchSize: number;
  /** batch 子进程分片大小，见 M2 §2 */
  chunkSize: number;
  /** 洗版（无损替换低码率）成品根目录；容器内英文目录，宿主机挂载自 …/无损音乐。 */
  losslessRoot: string;
  /** 洗版范围：媒体源 id 列表；空数组 = 运行时回落到「/MUSIC/DOWNLOAD 对应的源」。 */
  upgradeSourceIds: string[];
  /** 单次洗版最多处理多少首（手动触发的默认批量上限）。 */
  upgradeBatchLimit: number;
  /** 洗版目标门槛：压缩无损（flac/alac/ape）有效码率下限（kbps，64-8192）。默认 700。 */
  upgradeCompressedMinKbps: number;
  /** 洗版目标门槛：未压缩无损（wav/aiff）有效码率下限（kbps，64-8192）。默认 1400。 */
  upgradeUncompressedMinKbps: number;
  /** 「全库下载」单批上限（产品定 500/次，防止一次把平台接口打爆）。 */
  libraryBatchLimit: number;
  /** 洗版冷却期（天，1-365）：同一首歌 N 天内尝试过洗版（无论成败）就自动跳过。 */
  upgradeCooldownDays: number;
  /** 定时自动洗版开关（产品定调 2026-10-10：默认关闭）。 */
  upgradeAutoEnabled: boolean;
  /** 定时自动洗版间隔（天，1-365）。 */
  upgradeAutoIntervalDays: number;
  /** 定时自动洗版每日触发时刻（"HH:mm" 24 小时制，服务器本地时区）。 */
  upgradeAutoTimeOfDay: string;
  /** 洗版自动续批：一批终态后若仍有可洗歌曲，自动开下一批直到全部洗完（取消不续；
   *  点名 songIds 的批次不接续）。容器重启/让渡后由调度器凭会话标记立即接上。默认 true */
  upgradeAutoContinue: boolean;
  /** 标签缺失修复（歌词/封面/专辑回写两个下载目录）：事件队列 + 定时兜底。默认 true（产品定调 2026-10-11）。 */
  tagRepairEnabled: boolean;
  /** 全量兜底扫描间隔（小时，1-8760）。默认 168 = 每周一次；事件队列不受它限制。 */
  tagRepairIntervalHours: number;
  /** 标签修复扫描范围(手动触发可在请求里覆盖):两个下载目录之一或两者。默认 both。 */
  tagRepairScope: TagRepairScope;
  /**
   * 中文文本字形(产品定调 2026-10-16):**所有由 provider 提供的文本**(歌词 + 写入文件的
   * 全部标签:标题/歌手/专辑/专辑艺术家/风格)按所选字形输出,默认 simplified(简体中文)。
   * 平台(如 QQ 音乐)返回曲目存储字形且无简繁开关,故在写入边界统一转换。
   */
  chineseVariant: ChineseVariant;
}

/** 默认配置（所有旋钮的缺省取值见各字段注释）。 */
export const DEFAULT_FETCH_CONFIG: FetchConfig = {
  enabled: true,
  downloadRoot: DEFAULT_DOWNLOAD_ROOT,
  cacheRoot: DEFAULT_CACHE_ROOT,
  ssrfTrustedHosts: [],
  jobRetentionDays: 30,
  libraryAutoContinue: true,
  libraryCooldownDays: 30,
  libraryAutoEnabled: false,
  libraryAutoIntervalDays: 1,
  libraryAutoTimeOfDay: "03:00",
  downloadCooldownDays: 7,
  deadSongPurgeThreshold: 2,
  naming: DEFAULT_NAMING_CONFIG,
  quality: DEFAULT_QUALITY_CONFIG,
  skipIfInLibrary: true,
  strictBestTier: true,
  integrityLevel: "probe",
  transcodeEnabled: true,
  transcodeTarget: "flac",
  transcodeBitDepth: "auto", // 跟随源位深（产品定调 2026-10-10）
  transcodeKeepOriginal: false,
  // 响度归一化（-14 LUFS）：强制的标准化处理 —— 所有入库音频统一电平，非可选增值（产品定调 2026-10-10）。
  transcodeLoudnessNormalize: true,
  transcodeLoudnessTargetLufs: -14,
  transcodeLoudnessTwoPass: true,
  sourcePriority: [],
  maxCandidatesPerSong: 6,
  candidateTimeoutMs: 30000,
  inspectCandidates: true,
  inspectTimeoutMs: 8000,
  inspectTopN: 6,
  fileConflictPolicy: "keepBetter",
  overwriteExisting: false,
  embedCover: true,
  maxConcurrentDownloads: 2,
  /** PATCH16 目标级并行：同时推进多少首歌的流水线（下载仍受 maxConcurrentDownloads / 单站闸约束）。默认 3 */
  maxConcurrentTargets: 3,
  /** PATCH19 任务级并行：全局批量闸的 fetch 保底下限（1=串行排队旧行为，上限 16）。
   *  下载 / 洗版 / 全库下载 / 重试**共用**这一个闸（都走 startFetchJob）。默认 2 */
  maxConcurrentJobs: 2,
  /** PATCH22 转码总闸：同一时刻最多 N 首歌在跑 ffmpeg 转码（含响度归一化），超出排队。
   *  下载与洗版走同一条流水线，一个闸两类都覆盖。默认 4（1..16）。 */
  maxConcurrentTranscodes: 4,
  maxConcurrentPerHost: 1,
  perHostMinIntervalMs: 500,
  rateLimitKBps: 0,
  perFileTimeoutSec: 120,
  stallTimeoutSec: 20,
  syncToPlaylistIds: [],
  scanBatchSize: 10,
  chunkSize: 20,
  losslessRoot: DEFAULT_LOSSLESS_ROOT,
  upgradeSourceIds: [],
  upgradeBatchLimit: 20,
  upgradeCompressedMinKbps: DEFAULT_UPGRADE_COMPRESSED_MIN_KBPS,
  upgradeUncompressedMinKbps: DEFAULT_UPGRADE_UNCOMPRESSED_MIN_KBPS,
  libraryBatchLimit: 500,
  upgradeCooldownDays: 30,
  upgradeAutoEnabled: false,
  upgradeAutoIntervalDays: 30,
  upgradeAutoTimeOfDay: "03:00",
  upgradeAutoContinue: true,
  tagRepairEnabled: true,
  tagRepairIntervalHours: 168,
  tagRepairScope: "both",
  chineseVariant: "simplified",
};

/**
 * 把用户传入的部分配置与默认值合并成完整配置。
 * naming / quality 做**一层深合并**（只覆盖用户显式给的子字段），数组字段做浅拷贝，
 * 避免调用方改到 DEFAULT_FETCH_CONFIG 里的常量对象。
 */
export function resolveFetchConfig(partial?: Partial<FetchConfig>): FetchConfig {
  const p = { ...(partial ?? {}) } as Partial<FetchConfig> & { durationToleranceSec?: unknown };
  // 旧质量门槛时长容差已清理（统一由内容确定性判官 durationDeltaSec 判定）：
  // 旧覆盖项里可能残留顶层或 quality 内的 durationToleranceSec，合并时一律剔除。
  delete p.durationToleranceSec;
  const qualityIn = { ...(p.quality ?? {}) } as QualityConfig & { durationToleranceSec?: unknown };
  delete qualityIn.durationToleranceSec;
  return {
    ...DEFAULT_FETCH_CONFIG,
    ...p,
    naming: { ...DEFAULT_NAMING_CONFIG, ...(p.naming ?? {}) },
    quality: { ...DEFAULT_QUALITY_CONFIG, ...qualityIn },
    sourcePriority: p.sourcePriority ? [...p.sourcePriority] : [...DEFAULT_FETCH_CONFIG.sourcePriority],
    ssrfTrustedHosts: p.ssrfTrustedHosts
      ? [...p.ssrfTrustedHosts]
      : [...DEFAULT_FETCH_CONFIG.ssrfTrustedHosts],
    jobRetentionDays:
      typeof p.jobRetentionDays === "number" && Number.isFinite(p.jobRetentionDays)
        ? Math.min(3650, Math.max(0, Math.floor(p.jobRetentionDays)))
        : DEFAULT_FETCH_CONFIG.jobRetentionDays,
    // PATCH19 任务级并行：1..16（与批量闸硬上限一致）。
    maxConcurrentJobs:
      typeof p.maxConcurrentJobs === "number" && Number.isFinite(p.maxConcurrentJobs)
        ? Math.min(16, Math.max(1, Math.floor(p.maxConcurrentJobs)))
        : DEFAULT_FETCH_CONFIG.maxConcurrentJobs,
    // PATCH20 目标级并行：1..64。**必须与前端可配项同步**，否则「最大并发下载数」会被
    // 一个看不见的小值卡住（旧行为：硬夹 8 且不可配 → 用户调多少都白搭）。
    maxConcurrentTargets:
      typeof p.maxConcurrentTargets === "number" && Number.isFinite(p.maxConcurrentTargets)
        ? Math.min(64, Math.max(1, Math.floor(p.maxConcurrentTargets)))
        : DEFAULT_FETCH_CONFIG.maxConcurrentTargets,
    // PATCH22 转码总闸：1..16，默认 4。
    maxConcurrentTranscodes:
      typeof p.maxConcurrentTranscodes === "number" && Number.isFinite(p.maxConcurrentTranscodes)
        ? Math.min(16, Math.max(1, Math.floor(p.maxConcurrentTranscodes)))
        : DEFAULT_FETCH_CONFIG.maxConcurrentTranscodes,
    // PATCH21 死链清理阈值：0（关闭）..20，非有限数回落默认 3。
    deadSongPurgeThreshold:
      typeof p.deadSongPurgeThreshold === "number" && Number.isFinite(p.deadSongPurgeThreshold)
        ? Math.min(20, Math.max(0, Math.floor(p.deadSongPurgeThreshold)))
        : DEFAULT_FETCH_CONFIG.deadSongPurgeThreshold,
    syncToPlaylistIds: p.syncToPlaylistIds
      ? [...p.syncToPlaylistIds]
      : [...DEFAULT_FETCH_CONFIG.syncToPlaylistIds],
    // 洗版目标门槛（kbps）：64-8192 钳制，非有限数回落默认 700 / 1400。
    upgradeCompressedMinKbps: clampUpgradeMinKbps(
      p.upgradeCompressedMinKbps,
      DEFAULT_UPGRADE_COMPRESSED_MIN_KBPS,
    ),
    upgradeUncompressedMinKbps: clampUpgradeMinKbps(
      p.upgradeUncompressedMinKbps,
      DEFAULT_UPGRADE_UNCOMPRESSED_MIN_KBPS,
    ),
    // 标签修复（2026-10-11）：兜底扫描间隔 1..8760 小时。
    tagRepairIntervalHours:
      typeof p.tagRepairIntervalHours === "number" && Number.isFinite(p.tagRepairIntervalHours)
        ? Math.min(8760, Math.max(1, Math.floor(p.tagRepairIntervalHours)))
        : DEFAULT_FETCH_CONFIG.tagRepairIntervalHours,
    // 标签修复扫描范围（2026-10-16）：只接受三个白名单值，其余回落默认 both。
    tagRepairScope:
      p.tagRepairScope === "download" || p.tagRepairScope === "lossless" || p.tagRepairScope === "both"
        ? p.tagRepairScope
        : DEFAULT_FETCH_CONFIG.tagRepairScope,
    // 中文文本字形（2026-10-16）：只接受两个白名单值，其余回落默认 simplified。
    chineseVariant:
      p.chineseVariant === "simplified" || p.chineseVariant === "traditional"
        ? p.chineseVariant
        : DEFAULT_FETCH_CONFIG.chineseVariant,
  };
}

/** rel 是否真的落在 base 之内（""=同一路径；以 ".." 开头或为绝对路径=在外）。 */
function isInside(rel: string): boolean {
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * 校验下载 / 缓存两路径。
 *
 * 必须满足：两路径均为绝对路径、互不相同、**互不为祖先**。
 * 为什么要求「互不为祖先」：
 *   - 扫描器（`scanLocalSource`）只遍历 media source 的根目录，若 `cacheRoot` 落在
 *     `downloadRoot` 之内，缓存半成品 / 死信文件会在下一次全量扫描时被一并遍历、
 *     误当成品入库；
 *   - 「结构性隔离」（两目录互不包含）是最可靠的一道防线：另两道是 `.part` 后缀不在
 *     `AUDIO_EXTENSIONS` 里（临时件不入选）、以及只把 rename 成功后的最终路径传给扫描。
 *   三道防线里只有第一道是结构性的，故在此显式校验。
 *
 * 注意：本函数只做**路径形态**校验，不触发任何磁盘 IO（不建目录、不探挂载点）。
 */
export function validateFetchPaths(cfg: FetchConfig): {
  ok: boolean;
  errors: string[];
  warnings: string[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];

  const dl = cfg.downloadRoot;
  const ca = cfg.cacheRoot;

  if (typeof dl !== "string" || dl.trim() === "") {
    errors.push("downloadRoot 为空");
  } else if (!path.isAbsolute(dl)) {
    errors.push(`downloadRoot 必须是绝对路径: ${dl}`);
  }
  if (typeof ca !== "string" || ca.trim() === "") {
    errors.push("cacheRoot 为空");
  } else if (!path.isAbsolute(ca)) {
    errors.push(`cacheRoot 必须是绝对路径: ${ca}`);
  }

  // 形态不对时不再做祖先判断（relative 结果无意义）。
  if (errors.length === 0) {
    const a = path.resolve(dl);
    const b = path.resolve(ca);
    if (a === b) {
      errors.push("downloadRoot 与 cacheRoot 不能是同一路径");
    } else {
      if (isInside(path.relative(a, b))) {
        errors.push(
          `cacheRoot 位于 downloadRoot 之内（${ca} 在 ${dl} 下）：缓存/死信文件会被扫描器一并遍历`,
        );
      }
      if (isInside(path.relative(b, a))) {
        errors.push(
          `downloadRoot 位于 cacheRoot 之内（${dl} 在 ${ca} 下）：成品会被当成缓存清理`,
        );
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}
