// ==================== MusicFetch 洗版（无损替换低码率）====================
//
// 语义：手动触发一次「洗版」任务，把下载区（/MUSIC/DOWNLOAD）里**码率不达标**的曲子
// 重新取链，只认无损、且要到「原生无损」档：
//   - 压缩无损（flac / alac / ape）：有效码率 **≥ 700 kbps**；
//   - 未压缩无损（wav / aiff）    ：有效码率 **≥ 1400 kbps**（≈ CD 级 1411 kbps）。
// 命中更好音质后落盘到 /MUSIC/LOSSLESS，并（按用户选择）处置原低码率文件。
//
// ⚠️ 原件处置（尤其 delete）**不可逆** —— 所以 `disposeOriginalFile` 里每一条安全闸
// 都是硬要求，任何一条不满足都必须退化为「不碰文件 + warning」，**绝不放宽**。
//
// 为什么门槛要做成「按容器分档」：`quality.ts:classifyTier` 按「有效码率 ≥ 该容器下限」
// 才认无损档（**flac 只是容器，不代表无损**，产品定调 2026-10-11）——所以「压缩 700 /
// 未压缩 1400」这个双档同时驱动**档位判定**与**假无损判定**（两处共用 `losslessMinEffBitrate`）
// —— 见 types.ts 的 `uncompressedContainers` / `uncompressedMinKbps` 与 `buildUpgradeQuality`。
// 洗版档 qualityFloor=lossless 因此天然把「有损转 flac」的假无损挡在门外；
// 另有「有效码率高于原件则原地替换」的抢救通道（orchestrator 的 inPlace）。
//
// 无 IO 的部分（门槛判定 / 计划派生）是纯函数，便于单测；有副作用的部分
// （迁移库行 / 处置文件）各自 try/catch，失败只返回 warning，**绝不抛**。
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import * as path from "node:path";
import { eq, and, gte, lt } from "drizzle-orm";
import { db, sqlite } from "../../db/index.js";
import { songs, albums } from "../../db/schema.js";
import { applyAlbumConsensus, extractMetadataLocal, upsertSong } from "../source/scanner.js";
import { recomputeSourceSongCount, sourceIdOfSongPath } from "../source/songCount.js";
import type { FetchTarget } from "./candidates.js";
import {
  DEFAULT_DOWNLOAD_ROOT,
  DEFAULT_LOSSLESS_ROOT,
  DEFAULT_UPGRADE_COMPRESSED_MIN_KBPS,
  DEFAULT_UPGRADE_UNCOMPRESSED_MIN_KBPS,
  clampUpgradeMinKbps,
  type FetchConfig,
} from "./config.js";
import type { QualityConfig } from "./types.js";
import { effectiveBitrateKbps } from "./quality.js";
import { ensureDownloadSource } from "./source.js";
import { createFetchJob, type FetchJobRecord } from "./jobStore.js";
import { canonicalPlatformName } from "../plugin/sourcePlatforms.js";

/** 压缩无损容器（码率下限 = fakeLosslessMinEffBitrate = 700）。 */
export const LOSSLESS_COMPRESSED_CONTAINERS: string[] = ["flac", "alac", "ape"];
/** 未压缩无损容器（码率下限 = uncompressedMinKbps = 1400）。 */
export const LOSSLESS_UNCOMPRESSED_CONTAINERS: string[] = ["wav", "aiff"];

/** 与 scanner 同口径的音频扩展名集合（scanner 里是模块私有的，这里独立一份）。 */
const AUDIO_EXTENSIONS = new Set([
  ".mp3", ".flac", ".wav", ".aac", ".ogg", ".m4a", ".wma", ".ape", ".aiff", ".opus",
]);

/**
 * 洗版**目标门槛**（压缩 / 未压缩无损）——洗版要达成的音质标准，**不是筛选条件**。
 *   压缩无损（flac / alac / ape）：目标 ≥700kbps；
 *   未压缩无损（wav / aiff）    ：目标 ≥1400kbps（≈ CD 级 1411kbps）。
 * 它同时驱动两处：
 *   ① 洗版任务取链的质量档（buildUpgradeJobConfig → quality = buildUpgradeQuality(...)）；
 *   ② 下载按品质分流（orchestrator：达标 → 无损目录，未达标 → 下载目录）。
 * ⚠️ 它**不**决定「哪些歌进洗版队列」——洗版候选 = 目标目录全量（见 buildUpgradePlan）。
 */
const UPGRADE_COMPRESSED_MIN_KBPS = DEFAULT_UPGRADE_COMPRESSED_MIN_KBPS;
const UPGRADE_UNCOMPRESSED_MIN_KBPS = DEFAULT_UPGRADE_UNCOMPRESSED_MIN_KBPS;

function msgOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 库内一行（洗版用到的列）。 */
export interface UpgradeSongRow {
  id: string;
  path: string;
  title: string;
  artist: string;
  album: string;
  suffix: string;
  bitRate: number;
  durationSec: number;
  size: number;
  /**
   * 原歌 `source_data`（原始 JSON 字符串，可能为空）。
   * 洗版 target 要把平台 ID 带给纯 stream 源（如 lx-source 的 resolveStream），
   * 只留 `{upgrade:{…}}` 会让候选源判定「无平台 ID」而跳过（见 buildUpgradeTargets）。
   */
  sourceData: string;
}

/** 一条洗版计划项（只读快照，供 UI 展示 / 建 target）。 */
export interface UpgradePlanItem {
  songId: string;
  title: string;
  artist: string;
  album: string;
  suffix: string;
  bitrateKbps: number;
  durationSec: number;
  path: string;
  reason: string;
  /** 原歌 source_data（原样透传，建 target 时与 `upgrade` 块合并）。 */
  sourceData?: string;
}

// ==================== 纯函数：档位与门槛 ====================

/**
 * 由基础质量配置派生「洗版档」：无损 + 双档码率。
 * 保留 base 的时长区间 / 关键词 / 采样率上下限等旋钮，只覆盖与「无损原生」相关的项。
 */
export interface UpgradeThresholds {
  compressedMinKbps?: number;
  uncompressedMinKbps?: number;
}

/** 从完整配置取两口洗版目标门槛（供 buildUpgradeQuality 的第二个参数）。 */
export function upgradeThresholdsOf(
  cfg: Pick<FetchConfig, "upgradeCompressedMinKbps" | "upgradeUncompressedMinKbps">,
): { compressedMinKbps: number; uncompressedMinKbps: number } {
  return {
    compressedMinKbps: clampUpgradeMinKbps(cfg.upgradeCompressedMinKbps, UPGRADE_COMPRESSED_MIN_KBPS),
    uncompressedMinKbps: clampUpgradeMinKbps(cfg.upgradeUncompressedMinKbps, UPGRADE_UNCOMPRESSED_MIN_KBPS),
  };
}

export function buildUpgradeQuality(base: QualityConfig, thresholds?: UpgradeThresholds): QualityConfig {
  // 目标门槛可由配置覆盖（upgradeCompressedMinKbps / upgradeUncompressedMinKbps，64-8192 钳制）；
  // 未给时回落默认 700 / 1400（保持既有调用方零改动语义）。
  const compressed = clampUpgradeMinKbps(thresholds?.compressedMinKbps, UPGRADE_COMPRESSED_MIN_KBPS);
  const uncompressed = clampUpgradeMinKbps(thresholds?.uncompressedMinKbps, UPGRADE_UNCOMPRESSED_MIN_KBPS);
  return {
    ...base,
    qualityFloor: "lossless",
    minBitrateKbps: compressed, // 第 6 步 lossy 专用，这里仅兜底
    allowedContainers: [...LOSSLESS_COMPRESSED_CONTAINERS, ...LOSSLESS_UNCOMPRESSED_CONTAINERS],
    preferLossless: true,
    fakeLosslessDetect: "bitrate",
    fakeLosslessMinEffBitrate: compressed, // 压缩无损下限
    uncompressedContainers: [...LOSSLESS_UNCOMPRESSED_CONTAINERS],
    uncompressedMinKbps: uncompressed, // 未压缩无损下限
  };
}

/**
 * 某个「容器 + 体量」是否**低于**洗版门槛（纯函数）。
 * 有损格式 / 码率未知 / 低于该容器对应下限 → below:true。
 *
 * 入参刻意做成**宽形状**：既服务库内行（suffix/bitRate/size/durationSec），也服务
 * **下载侧源探针**（container/bytes/durationSec）—— 下载按品质分流时直接复用这一套门槛，
 * 不另造判据（产品定调 2026-10-11）。码率一律走 `upgradeBaselineKbps`：`size/duration`
 * 现场换算优先，**平台不声明码率也能算出来**，`bit_rate` 列只作回落。
 */
export function isBelowUpgradeBar(
  row: {
    suffix?: string;
    bitRate?: number;
    size?: number;
    durationSec?: number;
  },
  upQ: QualityConfig,
): { below: boolean; reason: string } {
  const suffix = String(row.suffix ?? "").toLowerCase();
  const allLossless = [...LOSSLESS_COMPRESSED_CONTAINERS, ...LOSSLESS_UNCOMPRESSED_CONTAINERS];
  if (!allLossless.includes(suffix)) {
    return { below: true, reason: `有损格式 ${suffix || "(未知)"}` };
  }
  const br = upgradeBaselineKbps(row);
  if (!(br > 0)) {
    return { below: true, reason: "码率未知，视为低码率" };
  }
  const isUncompressed = LOSSLESS_UNCOMPRESSED_CONTAINERS.includes(suffix);
  const need = isUncompressed
    ? (upQ.uncompressedMinKbps ?? UPGRADE_UNCOMPRESSED_MIN_KBPS)
    : (upQ.fakeLosslessMinEffBitrate ?? UPGRADE_COMPRESSED_MIN_KBPS);
  if (br < need) {
    return { below: true, reason: `${Math.round(br)}kbps < ${need}kbps（${suffix}）` };
  }
  return { below: false, reason: `${Math.round(br)}kbps >= ${need}kbps（${suffix}）` };
}

/**
 * 取洗版基准码率（kbps）。
 *
 * 🔴 **size/duration 现场换算优先，`bit_rate` 列只作回落** —— 与 `quality.ts:pickBitrateKbps`
 * 同一条不变量（字节数才是真实体量）。原因：240 生产实测，扫描入库的 `bit_rate` 对
 * flac 基本是垃圾（49,358 首 flac 的库存值平均只有真实值的 1/202，随机样本
 * 853kbps→8、1726kbps→2；mp3 则是准的），直接信它会把曲库 94% 误判成「低于洗版门槛」。
 * `size` 与 `duration` 则 100% 可信（w: 行 size 全量有值）。
 */
export function upgradeBaselineKbps(row: {
  size?: number;
  durationSec?: number;
  bitRate?: number;
}): number {
  const eff = effectiveBitrateKbps(Number(row.size ?? 0), Number(row.durationSec ?? 0));
  if (eff > 0) return eff;
  const br = Number(row.bitRate ?? 0);
  return br > 0 ? br : 0;
}

// ==================== 查库与计划 ====================

/**
 * 查库：这些媒体源下的所有 local 行（`path like 'l:<sourceId>:%'`）。
 * sourceIds 为空 → 返回空数组（回落逻辑由调用方负责）。
 */
export function collectUpgradeSongs(sourceIds: string[]): UpgradeSongRow[] {
  const ids = Array.isArray(sourceIds)
    ? [...new Set(sourceIds.filter((s) => typeof s === "string" && s))] // 去重：重复源不得重复计行
    : [];
  if (ids.length === 0) return [];
  const out: UpgradeSongRow[] = [];
  for (const sid of ids) {
    let rows: any[];
    try {
      rows = db
        .select({
          id: songs.id,
          path: songs.path,
          title: songs.title,
          artist: songs.artist,
          album: songs.album,
          suffix: songs.suffix,
          bitRate: songs.bitRate,
          duration: songs.duration,
          size: songs.size,
          sourceData: songs.sourceData,
        })
        .from(songs)
        .where(and(eq(songs.type, "local"), gte(songs.path, `l:${sid}:`), lt(songs.path, `l:${sid};`)))
        .all();
    } catch {
      continue; // 单个源查询失败不影响其它源
    }
    for (const r of rows) {
      out.push({
        id: String(r.id),
        path: String(r.path ?? ""),
        title: String(r.title ?? ""),
        artist: String(r.artist ?? ""),
        album: String(r.album ?? ""),
        suffix: String(r.suffix ?? ""),
        bitRate: Number(r.bitRate ?? 0),
        durationSec: Number(r.duration ?? 0),
        size: Number(r.size ?? 0),
        sourceData: String(r.sourceData ?? ""),
      });
    }
  }
  return out;
}

/**
 * 只出统计的 SQL 快路径（不 materialize 明细），口径与 `buildUpgradePlan` 明细路径逐项等价：
 *   total     = 各源 `type='local' AND path LIKE 'l:<sid>:%'` 的行数之和（源已去重）；
 *   attempted = 这些行中在 `fetch_upgrade_attempts` 有记录的行数（与冷却窗口无关，累计口径）；
 *   cooled    = 这些行中尝试时间仍在冷却窗口内的行数（当前冷却中）；
 *   belowBar  = `max(0, total - cooled)`，即**本轮可洗数**（未被冷却挡住、下一批能选中的上限）。
 *
 * ⚠️ 「可洗数」口径（2026-11-11 修正，推翻 2026-10-16 的 belowBar = total）：
 * 2026-10-16 让 belowBar 恒等于 total，直接后果是前端「待洗版」与「全库共」永远是同一个数：
 * 建批/冷却/失败都不会让它变化，只有洗版成功迁出目标目录才 -1，用户观感是「跑了一天数字没动」。
 * 现在的口径让 belowBar 随冷却窗口实时变化：建批预记冷却后立刻下降，冷却过期后自然回升，
 * 与全库下载的 `pending = total - cooled` 保持一致。total 仍然单调递减（成功洗版会迁出），
 * 想表达「总量」时看 total，想表达「这轮还能洗多少」时看 belowBar。
 */
// 2026-12-16(性能):统计快路径此前用 `path LIKE 'l:<sid>:%'`(无法走 idx_songs_path,
// 240 采样 countUpgradePlanStats 2.9s/30%;每次设置页/建批都重算),且合计再跑一遍
// attempts JOIN。现改为:
//   ① 路径前缀改区间谓词 `path >= 'l:<sid>:' AND path < 'l:<sid>;'`(命中 idx_songs_path);
//   ② 结果加 5s 缓存,用连接级 total_changes() 写探针判定失效(任何 songs/attempts 写入
//      或测试直写 SQL 都会使探针变化 → 立即重算,保持写后可见);超过 5s 也重算(冷却窗口随时间漂移)。
const UPGRADE_STATS_TTL_MS = 5_000;
let upChangesStmt: { get(): unknown } | null = null;

function dbChanges(): number {
  try {
    if (!upChangesStmt) upChangesStmt = sqlite.prepare("SELECT total_changes() AS n") as unknown as { get(): unknown };
    return Number((upChangesStmt.get() as { n?: number } | undefined)?.n) || 0;
  } catch {
    upChangesStmt = null;
    return -1;
  }
}

let upgradeStatsCache: {
  key: string;
  changes: number;
  at: number;
  value: { total: number; attempted: number; cooled: number; belowBar: number };
} | null = null;

export function countUpgradePlanStats(
  sourceIds: string[],
  cfg: FetchConfig,
): { total: number; attempted: number; cooled: number; belowBar: number } {
  const ids = Array.isArray(sourceIds)
    ? [...new Set(sourceIds.filter((s) => typeof s === "string" && s))] // 去重：重复源不得重复计数
    : [];
  ensureUpgradeAttemptsTable();
  if (ids.length === 0) return { total: 0, attempted: 0, cooled: 0, belowBar: 0 };

  const cooldownDays = Math.min(
    365,
    Math.max(1, Math.floor(cfg.upgradeCooldownDays > 0 ? cfg.upgradeCooldownDays : 30)),
  );
  const cacheKey = `${ids.join("\u0001")}|${cooldownDays}`;
  const changes = dbChanges();
  const now = Date.now();
  if (
    upgradeStatsCache &&
    upgradeStatsCache.key === cacheKey &&
    upgradeStatsCache.changes === changes &&
    now - upgradeStatsCache.at < UPGRADE_STATS_TTL_MS
  ) {
    return { ...upgradeStatsCache.value };
  }

  let total = 0;
  const cnt = sqlite.prepare("SELECT COUNT(*) AS n FROM songs WHERE type = 'local' AND path >= ? AND path < ?");
  for (const sid of ids) {
    try {
      total += Number((cnt.get(`l:${sid}:`, `l:${sid};`) as any)?.n ?? 0);
    } catch {
      continue; // 单源查询失败不影响其它源（对齐 collectUpgradeSongs 的容错层级）
    }
  }

  // attempted_at 统一是 new Date().toISOString()（定宽 UTC），字符串比较等价于时间比较。
  const cutoff = new Date(now - cooldownDays * 86_400_000).toISOString();
  const where = ids.map(() => "(s.type = 'local' AND s.path >= ? AND s.path < ?)").join(" OR ");
  const rangeArgs = ids.flatMap((sid) => [`l:${sid}:`, `l:${sid};`]);
  const row = sqlite
    .prepare(
      `SELECT COUNT(*) AS attempted,
              COALESCE(SUM(CASE WHEN a.attempted_at > ? THEN 1 ELSE 0 END), 0) AS cooled
         FROM fetch_upgrade_attempts a
         JOIN songs s ON s.id = a.song_id
        WHERE ${where}`,
    )
    .get(cutoff, ...rangeArgs) as any;
  const attempted = Number(row?.attempted ?? 0);
  const cooled = Number(row?.cooled ?? 0);
  // belowBar = 本轮可洗 = total - cooled（与全库下载 pending 同口径）；建批预记冷却 → 立刻下降。
  const value = { total, attempted, cooled, belowBar: Math.max(0, total - cooled) };
  upgradeStatsCache = { key: cacheKey, changes, at: now, value };
  return { ...value };
}

/**
 * 出洗版计划（只读，不下载）。
 *
 * 候选口径（产品定调 2026-10-12）：**目标目录下的每一首歌都是待洗版对象**。
 * 下载目录（`upgradeSourceIds`，默认 /MUSIC/DOWNLOAD）天然就是「没达到洗版目标门槛」的落地区；
 * 且下载时把有损源转码成 flac 容器会让体积膨胀到 700~1000kbps（看起来像真无损），
 * 用「有效码率」二次筛选会把大量假无损漏掉（240 实测：14107 首里 10484 首被误判达标、永不入选）。
 * 因此这里**不再**用 `isBelowUpgradeBar` 筛候选，只保留冷却过滤。
 *
 * - `songIds` 给了 → 只保留这些 id 的行（点名重试，绕过冷却）；否则取目标目录全部。
 * - `limit` 截断时 `truncated:true`；`total` = 范围内总数、
 *   `belowBar` = **本轮可洗数 = total - cooled**（字段名沿用历史接口，与快路径同口径）、
 *   `cooled` = 因冷却期跳过的行数（cooldownDays 天内已尝试过洗版，无论成败）、
 *   `attempted` = 范围内任何时间在册的已尝试数（对齐全库下载统计口径，供设置页展示）。
 * - `items[].reason` 仍带 `isBelowUpgradeBar` 的**目标门槛**判定文案，仅作展示。
 */
export function buildUpgradePlan(
  sourceIds: string[],
  cfg: FetchConfig,
  opts?: { limit?: number; offset?: number; songIds?: string[]; statsOnly?: boolean },
): { sourceIds: string[]; total: number; attempted: number; belowBar: number; cooled: number; truncated: boolean; items: UpgradePlanItem[] } {
  const sidList: string[] = opts && Array.isArray(opts.songIds) ? opts.songIds : [];
  const wanted = sidList.length > 0 ? new Set(sidList.map((v) => String(v))) : null;

  // 快路径（UI「只看统计」，洗版预览已下线）：JSON 无 songIds 点名时用 SQL COUNT 出
  // total/attempted/belowBar/cooled，不把目标目录全部行 materialize 成 JS 对象。
  // 只有 GET /upgrade/plan（未带 limit）走这里；建任务的 POST /tasks 仍走明细路径，
  // 条目选择与截断语义**零改动**。
  if (opts?.statsOnly && !wanted) {
    const s = countUpgradePlanStats(sourceIds, cfg);
    return {
      sourceIds,
      total: s.total,
      attempted: s.attempted,
      belowBar: s.belowBar,
      cooled: s.cooled,
      truncated: false,
      items: [],
    };
  }

  const upQ = buildUpgradeQuality(cfg.quality, upgradeThresholdsOf(cfg));

  // 冷却过滤：N 天内尝试过（无论成败）的歌自动跳过；显式 songIds 视为用户点名重试，绕过冷却。
  const cooldownDays = Math.min(365, Math.max(1, Math.floor(cfg.upgradeCooldownDays > 0 ? cfg.upgradeCooldownDays : 30)));
  const nowMs = Date.now();
  const offRaw = opts?.offset;
  const offset = typeof offRaw === "number" && Number.isFinite(offRaw) && offRaw > 0 ? Math.floor(offRaw) : 0;
  const limRaw = opts?.limit;
  const limit = typeof limRaw === "number" && Number.isFinite(limRaw) && limRaw > 0
    ? Math.floor(limRaw)
    : (cfg.upgradeBatchLimit > 0 ? cfg.upgradeBatchLimit : 20);

  // 统计四项统一走 SQL 快路径（已带 5s 写探针缓存），与旧「全量 materialize 再 JS 过滤」口径等价
  // （statsOnly 路径与本路径共用同一函数，测试锁死二者一致）。
  const stats = countUpgradePlanStats(sourceIds, cfg);
  const { total, attempted, cooled, belowBar } = stats;

  const items: UpgradePlanItem[] = [];
  let truncated = false;

  if (wanted) {
    // 点名重试（songIds）：少见路径，保留原全量过滤逻辑（顺序/语义零改动）。
    const rows = collectUpgradeSongs(sourceIds);
    const pool = rows.filter((r) => wanted.has(r.id));
    const sliced = pool.slice(offset, offset + limit);
    truncated = offset + sliced.length < pool.length;
    for (const r of sliced) {
      items.push({
        songId: r.id,
        title: r.title,
        artist: r.artist,
        album: r.album,
        suffix: r.suffix,
        bitrateKbps: Math.round(upgradeBaselineKbps(r)),
        durationSec: r.durationSec,
        path: r.path,
        reason: isBelowUpgradeBar(r, upQ).reason,
        sourceData: r.sourceData,
      });
    }
    return { sourceIds, total, attempted, belowBar, cooled, truncated, items };
  }

  // 2026-12-16(性能):常规明细路径不再把目标目录全部行(生产 2.1 万首)materialize 成 JS 对象、
  // 再把 attempts 全表(2.4 万行)读成 Map 做冷却过滤(240 采样 buildUpgradePlan limit20 322ms)。
  // 现按源用 SQL 直接分页:冷却过滤下推到 `NOT EXISTS(... attempted_at > cutoff)`,
  // 仅取当前页 `LIMIT ? OFFSET ?`(ORDER BY rowid 与旧全表扫描顺序一致)。
  ensureUpgradeAttemptsTable();
  const dedupIds = [...new Set(sourceIds.filter((s) => typeof s === "string" && s))];
  const cutoff = new Date(nowMs - cooldownDays * 86_400_000).toISOString();
  const belowWhere =
    "s.type = 'local' AND s.path >= ? AND s.path < ? " +
    "AND NOT EXISTS (SELECT 1 FROM fetch_upgrade_attempts a WHERE a.song_id = s.id AND a.attempted_at > ?)";
  const countStmt = sqlite.prepare(`SELECT COUNT(*) AS n FROM songs s WHERE ${belowWhere}`);
  const pageStmt = sqlite.prepare(
    "SELECT s.id AS id, s.path AS path, s.title AS title, s.artist AS artist, s.album AS album, " +
      "s.suffix AS suffix, s.bit_rate AS bitRate, s.duration AS duration, s.size AS size, " +
      "s.source_data AS sourceData " +
      `FROM songs s WHERE ${belowWhere} ORDER BY s.rowid LIMIT ? OFFSET ?`,
  );
  let remaining = limit;
  let skip = offset;
  for (const sid of dedupIds) {
    if (remaining <= 0) break;
    const lo = `l:${sid}:`;
    const hi = `l:${sid};`;
    if (skip > 0) {
      let n = 0;
      try {
        n = Number((countStmt.get(lo, hi, cutoff) as { n?: number } | undefined)?.n) || 0;
      } catch {
        n = 0;
      }
      if (skip >= n) {
        skip -= n;
        continue;
      }
    }
    let raw: any[] = [];
    try {
      raw = pageStmt.all(lo, hi, cutoff, remaining, skip) as any[];
    } catch {
      raw = [];
    }
    skip = 0;
    for (const r of raw) {
      const row: UpgradeSongRow = {
        id: String(r.id ?? ""),
        path: String(r.path ?? ""),
        title: String(r.title ?? ""),
        artist: String(r.artist ?? ""),
        album: String(r.album ?? ""),
        suffix: String(r.suffix ?? ""),
        bitRate: Number(r.bitRate ?? 0),
        durationSec: Number(r.duration ?? 0),
        size: Number(r.size ?? 0),
        sourceData: String(r.sourceData ?? ""),
      };
      items.push({
        songId: row.id,
        title: row.title,
        artist: row.artist,
        album: row.album,
        suffix: row.suffix,
        bitrateKbps: Math.round(upgradeBaselineKbps(row)),
        durationSec: row.durationSec,
        path: row.path,
        reason: isBelowUpgradeBar(row, upQ).reason,
        sourceData: row.sourceData,
      });
    }
    remaining -= raw.length;
  }
  truncated = offset + items.length < belowBar;
  return { sourceIds, total, attempted, belowBar, cooled, truncated, items };
}

/**
 * 计划项 → FetchTarget。
 *
 * `sourceData` 里把洗版信息**包一层 `upgrade`**（而不是平铺 songId/path/...）：
 * `candidates.ts` 的 `readSourceData` 会从顶层抓 `remoteId ?? songId ?? id` 与
 * `source ?? platform ?? ...`，平铺会被误当成「分支 B 的平台歌曲 ID」而触发一次无意义取链。
 *
 * **5.1.17 起额外合并原歌 sourceData 的顶层键**（`source` / `remoteId` / `extra` …）：
 * 洗版的是**已入库的本地文件**，其来源平台 ID 只存在原歌 source_data 里。旧实现只给
 * `{upgrade:{…}}`，纯 stream 源（lx-source）两条路由都不成立 ——
 * 240 实测 `源不参与本轮换（能力/元数据不匹配）pluginId=lx-source`，洗版只能靠「桥接搜索」
 * 按标题撞运气。合并后走分支 B：直接用原歌的平台 ID 调 `resolveStream`，无需搜索。
 * - 原 source_data 缺失 / 非对象 / 坏 JSON → 仍只留 `upgrade` 块（老行为，不抛）；
 * - 原数据里的 `upgrade` 键一律丢弃，本轮洗版信息优先，防旧批次残留覆盖。
 * - 本地/WebDAV 来的歌 source_data 里没有平台键，顶层不出现 `source`/`remoteId`，
 *   分支 B 自然不触发 —— 与改动前完全一致。
 */
export function buildUpgradeTargets(items: UpgradePlanItem[]): FetchTarget[] {
  return items.map((it) => ({
    id: `upgrade:${it.songId}`,
    title: it.title,
    artist: it.artist,
    album: it.album,
    durationSec: it.durationSec > 0 ? it.durationSec : undefined,
    sourceData: JSON.stringify(mergeUpgradeSourceData(it)),
  }));
}

/** 原歌 sourceData（对象形式）与 `upgrade` 块的合并；脏数据一律降级到「只有 upgrade」。 */
function mergeUpgradeSourceData(it: UpgradePlanItem): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  const raw = typeof it.sourceData === "string" ? it.sourceData.trim() : "";
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (k === "upgrade") continue;
          merged[k] = v;
        }
      }
    } catch {
      /* 原 source_data 不是合法 JSON：按无平台信息处理 */
    }
  }
  merged.upgrade = {
    songId: it.songId,
    path: it.path,
    suffix: it.suffix,
    bitRate: it.bitrateKbps,
  };
  return merged;
}

// ==================== 洗版成功后的来源回写（source_data 反映实际取链）====================

/** 实际取链的插件/平台（orchestrator 的 chosen 摘要）。 */
export interface StreamOriginInfo {
  pluginId: string;
  platform: string;
  /** `<pluginId>:<platform>:<平台原生 ID>` —— remoteId 从这里取。 */
  candidateId?: string;
}

export interface SourceDataRewrite {
  /** 改写后的 source_data JSON 串。 */
  value: string;
  /** provider / source / remoteId 是否真的变了。 */
  changed: boolean;
  warnings: string[];
}

/** 从 candidateId（`plugin:platform:songId`，songId 可能自带冒号）取平台原生 ID。 */
function originRemoteIdOf(candidateId: string | undefined): string {
  if (!candidateId) return "";
  const parts = String(candidateId).split(":");
  return parts.length >= 3 ? parts.slice(2).join(":").trim() : "";
}

/**
 * 洗版成功后改写 `songs.source_data`：把 `provider / source / remoteId` 换成**实际出流**的
 * 插件与平台，原值留进 `upgrade.previous` 审计；`extra.streamSource` 同步实际插件
 * （沿用 streamFallback 既有约定，`songSourceInfo` 优先读它）。
 *
 * 为什么必须回写（2026-12-15 240 实测）：洗版迁移只拷元数据列，`source_data` 原样延续
 * 旧来源 —— 500 首全部原登记 `go-music-dl/netease`，实际 103 首成功全由 `lx-source/wy`
 * 取链，库里却显示成 go-music-dl；更糟的是下一轮 `buildUpgradeTargets` 仍拿旧平台/旧
 * plugin 语义去取链，越洗越偏。脏 JSON / 缺字段一律降级：能写多少写多少，绝不抛。
 */
export function rewriteSourceDataForOrigin(
  rawOld: string | null | undefined,
  origin: StreamOriginInfo,
): SourceDataRewrite | null {
  const warnings: string[] = [];
  const pluginId = String(origin?.pluginId ?? "").trim();
  if (!pluginId) return null;
  const rawPlatform = String(origin?.platform ?? "").trim().toLowerCase();
  const platform = canonicalPlatformName(rawPlatform);
  const remoteId = originRemoteIdOf(origin.candidateId);

  let old: Record<string, unknown> = {};
  let oldUsable = false;
  const raw = typeof rawOld === "string" ? rawOld.trim() : "";
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        old = parsed as Record<string, unknown>;
        oldUsable = true;
      } else {
        warnings.push("原 source_data 非对象，已按空对象改写");
      }
    } catch {
      warnings.push("原 source_data 不是合法 JSON，已按空对象改写");
    }
  }

  const merged: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(old)) {
    if (k === "upgrade") continue;
    merged[k] = v;
  }

  const prevProvider = typeof old.provider === "string" ? old.provider : "";
  const prevSource = typeof old.source === "string" ? old.source : "";
  const prevRemoteId =
    old.remoteId === undefined || old.remoteId === null ? "" : String(old.remoteId);
  const prevExtra =
    old.extra && typeof old.extra === "object" && !Array.isArray(old.extra)
      ? (old.extra as Record<string, unknown>)
      : null;

  const nextProvider = pluginId;
  const nextSource = platform || prevSource || prevProvider;
  const nextRemoteId = remoteId || prevRemoteId;
  merged.provider = nextProvider;
  merged.source = nextSource;
  merged.remoteId = nextRemoteId;
  merged.extra = { ...(prevExtra ?? {}), streamSource: pluginId };

  // 原值归档到 upgrade.previous（保留旧 upgrade 里除 previous 外的键）。
  const oldUpgrade =
    old.upgrade && typeof old.upgrade === "object" && !Array.isArray(old.upgrade)
      ? { ...(old.upgrade as Record<string, unknown>) }
      : {};
  const previous: Record<string, unknown> = {};
  if (oldUsable) {
    if (prevProvider) previous.provider = prevProvider;
    if (prevSource) previous.source = prevSource;
    if (prevRemoteId) previous.remoteId = prevRemoteId;
    if (prevExtra) previous.extra = prevExtra;
  }
  merged.upgrade = {
    ...oldUpgrade,
    ...(Object.keys(previous).length ? { previous } : {}),
  };

  const changed =
    nextProvider !== prevProvider || nextSource !== prevSource || nextRemoteId !== prevRemoteId;
  return { value: JSON.stringify(merged), changed, warnings };
}

// ==================== 库行迁移（保住旧行 id，别让歌单变死引用）====================

/** 迁移结果。 */
export interface MigrateResult {
  migrated: boolean;
  removedRowId?: string;
  warnings: string[];
  /** 本次迁移涉及的专辑/源（供批量调用方在批末统一重算计数，见 recomputeUpgradeCounters）。 */
  albumIds?: Array<string | null | undefined>;
  sourceIds?: string[];
}

/** 批末一次性重算迁移影响的专辑计数与源曲目数（去重后各算一次）。
 *  批量迁移（orchestrator flush）逐首调用 migrateUpgradedSong({deferCounters:true}),
 *  最后调用本函数 —— 100 首只需 2 次源计数而非 200+ 次（240 实测 21ms/首 → 批均摊亚毫秒）。 */
export function recomputeUpgradeCounters(
  albumIds: Array<string | null | undefined>,
  sourceIds: string[],
): void {
  recomputeAlbumCounts(albumIds);
  for (const sid of [...new Set(sourceIds.filter((s): s is string => typeof s === "string" && !!s))]) {
    recomputeSourceSongCount(sid);
  }
}

/** 需要从新行拷到旧行的元数据列（不含 id/group/createdAt/playCount —— 那些保留旧行原值）。 */
const COPY_COLUMNS = [
  "title", "artist", "artistId", "album", "albumId", "duration", "bitRate",
  "contentType", "suffix", "size", "genre", "discNumber", "track", "year",
  "albumArtist", "composer", "comment", "tags", "hasLyrics", "coverArt", "fingerprint",
] as const;

/** 按文件 stat 生成与 scanLocalFiles 一致的指纹。 */
function fingerprintOf(filePath: string): string | undefined {
  try {
    const st = statSync(filePath);
    return `${st.size}|${st.mtimeMs}`;
  } catch {
    return undefined;
  }
}

/** 删行后修正专辑曲目数/时长（删新行会让扫描时算出的 count 多 1）。 */
function recomputeAlbumCounts(albumIds: Array<string | null | undefined>): void {
  const ids = [...new Set(albumIds.filter((x): x is string => !!x))];
  for (const id of ids) {
    try {
      const agg = sqlite
        .prepare("SELECT COUNT(*) AS cnt, COALESCE(SUM(duration), 0) AS dur FROM songs WHERE album_id = ?")
        .get(id) as any;
      db.update(albums)
        .set({ songCount: agg?.cnt ?? 0, duration: agg?.dur ?? 0 })
        .where(eq(albums.id, id))
        .run();
    } catch {
      /* 计数修正失败不影响迁移主流程 */
    }
  }
}

/**
 * 把新无损文件的库行「迁移」到旧行上（**保持旧行 id 不变**），并删掉扫描新建的那行。
 *
 * 为什么必须保住旧行 id：`playlist_songs.song_id` / `user_favorite_songs.song_id` 引用它，
 * 一旦换成新 id，用户歌单/收藏里这首歌就成了死引用。
 *
 * ⚠️ 与设计稿的一处必要偏差：本函数是 **async**。原因是「扫描没建出新行」的兜底分支
 * 需要 `await extractMetadataLocal(newPath)`（music-metadata 只有异步 API）。正常流程
 * （新行已由 scanLocalFiles 建好）走纯同步分支。
 *
 * 任何异常都只返回 warning，**绝不抛**（抛了会把已落盘的无损文件连累成失败项）。
 */
export async function migrateUpgradedSong(args: {
  oldSongId: string;
  newPath: string;
  newSourceId: string;
  /**
   * 洗版：实际取链的插件/平台（orchestrator 的 chosen）。给了就回写 source_data
   * （见 rewriteSourceDataForOrigin）；不给 = 老行为（source_data 不动）。
   */
  origin?: StreamOriginInfo;
  /** true = 跳过逐首的专辑/源计数重算，由调用方批末调 recomputeUpgradeCounters（批量迁移提速）。 */
  deferCounters?: boolean;
}): Promise<MigrateResult> {
  const warnings: string[] = [];
  try {
    const oldRow = db.select().from(songs).where(eq(songs.id, args.oldSongId)).get();
    if (!oldRow) return { migrated: false, warnings: ["旧曲目行不存在"] };

    const originRewrite = args.origin
      ? rewriteSourceDataForOrigin(oldRow.sourceData, args.origin)
      : null;

    const newFullPath = `l:${args.newSourceId}:${args.newPath}`;
    let newRow = db.select().from(songs).where(eq(songs.path, newFullPath)).get();

    // 扫描没建出新行（scanLocalFiles 失败/未跑）→ 自己抽元数据入库（复用 scanner 的
    // upsertSong，封面/专辑/艺人的副作用与正常扫描完全一致）。
    if (!newRow && existsSync(args.newPath)) {
      try {
        const meta = await extractMetadataLocal(args.newPath);
        // 与扫描入库同一口径：专辑无法自证时先做多平台一致判定(≥2 平台一致才采用)。
        await applyAlbumConsensus(meta, newFullPath);
        upsertSong(newFullPath, meta, args.newSourceId, fingerprintOf(args.newPath));
      } catch (e) {
        warnings.push(`新文件元数据抽取失败: ${msgOf(e)}`);
      }
      newRow = db.select().from(songs).where(eq(songs.path, newFullPath)).get();
    }
    if (!newRow) return { migrated: false, warnings: [...warnings, "新文件未入库，无法迁移"] };

    const now = new Date().toISOString();
    // 新行就是旧行（同一 path，原地替换）→ 无需迁移；但实际来源仍要回写，
    // 否则 source_data 还挂着旧 provider（见 rewriteSourceDataForOrigin）。
    if (newRow.id === args.oldSongId) {
      if (originRewrite) {
        warnings.push(...originRewrite.warnings);
        if (originRewrite.changed) {
          db.update(songs)
            .set({ sourceData: originRewrite.value, updatedAt: now } as any)
            .where(eq(songs.id, args.oldSongId))
            .run();
        }
      }
      return { migrated: true, warnings };
    }

    const patch: Record<string, unknown> = { path: newFullPath, updatedAt: now };
    // 迁移即「今天入库」（产品定调 2026-10-10）：created_at 一并刷新为迁移时刻。
    // 否则 webdav 老行迁移后「最近添加」（按 created_at 倒序）仍按老时间排序，
    // 用户看不到刚下载的歌（240 实测：45 行迁移后挂在 2026-08-12 上）。
    patch.createdAt = now;
    for (const k of COPY_COLUMNS) patch[k] = (newRow as any)[k];
    // type 一并跟随新行：web 行被「全库下载」替换成实体文件后必须是 local，否则
    // `type='local' AND path LIKE 'l:%'` 这类查询会永远漏掉它（洗版场景新行本就是 local，无变化）。
    patch.type = (newRow as any).type ?? "local";
    // 洗版实际取链来源回写（provider/source/remoteId + extra.streamSource；原值进 upgrade.previous）。
    // 注意不能跟着 COPY_COLUMNS 走：新行是本地扫描行，source_data 为 NULL，拷过来会把旧登记抹掉。
    if (originRewrite) {
      warnings.push(...originRewrite.warnings);
      patch.sourceData = originRewrite.value;
    }

    const oldSourceId = sourceIdOfSongPath(oldRow.path);
    const defer = args.deferCounters === true;
    // 单首迁移的多条写(UPDATE 旧行 + DELETE 新行 + 计数回写)包进一个事务：
    // 既避免中途失败留下「两行并存/删了没改」的中间态，也省掉多次隐式提交开销。
    sqlite.transaction(() => {
      db.update(songs)
        .set(patch as any)
        .where(eq(songs.id, args.oldSongId))
        .run();
      db.delete(songs).where(eq(songs.id, newRow.id)).run();
      if (!defer) {
        // 删行会让扫描阶段算出的专辑计数多 1：修正旧行/新行涉及的专辑。
        recomputeAlbumCounts([oldRow.albumId, newRow.albumId]);
        // 迁移 = 一行从旧源挪到新源，曲目数不经过扫描就变了：两个源都重算一次。
        if (oldSourceId) recomputeSourceSongCount(oldSourceId);
        recomputeSourceSongCount(args.newSourceId);
      }
    })();

    const affectedSources: string[] = [];
    if (oldSourceId) affectedSources.push(oldSourceId);
    affectedSources.push(args.newSourceId);
    return {
      migrated: true,
      removedRowId: newRow.id,
      warnings,
      albumIds: [oldRow.albumId, newRow.albumId],
      sourceIds: affectedSources,
    };
  } catch (e) {
    return { migrated: false, warnings: [`库行迁移失败: ${msgOf(e)}`] };
  }
}

// ==================== 原件处置（不可逆 → 多重安全闸）====================

export interface DisposeResult {
  action: string;
  deleted?: boolean;
  movedTo?: string;
  warnings: string[];
}

/** originalPath 是否落在 root（或等于 root）之下。 */
function isUnderRoot(originalPath: string, root: string): boolean {
  const r = path.resolve(root);
  if (r === originalPath) return true;
  const rel = path.relative(r, originalPath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * 原低码率文件的处置（带安全闸）。
 *
 * 🔴 用户选择的是「直接删除原件」，**不可逆**。因此以下每一条都必须同时满足，否则
 * 一律退化为「不碰文件 + warning」：
 *   1. 原路径与新路径（解析后）不同；
 *   2. 新文件确实存在（existsSync(newPath)）；
 *   3. 原路径落在 allowedRoots 中任意一个之下；
 *   4. 扩展名在音频扩展名集合内。
 * delete → unlinkSync；move → 备份到 backupDir（EXDEV 降级 copy+unlink）。
 */
export function disposeOriginalFile(args: {
  originalPath: string;
  newPath: string;
  action: "keep" | "move" | "delete";
  backupDir?: string;
  allowedRoots: string[];
}): DisposeResult {
  const warnings: string[] = [];
  try {
    const orig = path.resolve(args.originalPath);
    const neu = path.resolve(args.newPath);

    // 闸 1：原、新不同路径。
    if (orig === neu) {
      return { action: "skip", warnings: ["原件与新文件为同一路径，跳过处置"] };
    }
    // 闸 2：新文件真的在。
    if (!existsSync(neu)) {
      return { action: "skip", warnings: ["新文件不存在，拒绝处置原件"] };
    }
    // 闸 3：原路径必须在允许的下载根之下。
    const allowed = Array.isArray(args.allowedRoots) ? args.allowedRoots.filter((r) => typeof r === "string" && r) : [];
    if (!allowed.some((root) => isUnderRoot(orig, root))) {
      return { action: "skip", warnings: [`原件不在允许的下载根之下，拒绝处置: ${orig}`] };
    }
    // 闸 4：音频扩展名。
    const ext = path.extname(orig).toLowerCase();
    if (!AUDIO_EXTENSIONS.has(ext)) {
      return { action: "skip", warnings: [`非音频扩展名（${ext || "无"}），拒绝处置`] };
    }
    // 闸 5：动作合法性（未知动作一律不碰文件）。
    if (args.action === "keep") {
      return { action: "keep", warnings };
    }
    if (args.action === "delete") {
      unlinkSync(orig);
      return { action: "delete", deleted: true, warnings };
    }

    // move：备份到 backupDir（缺省不动）。
    if (!args.backupDir) {
      return { action: "skip", warnings: ["未指定 backupDir，拒绝移动原件"] };
    }
    const backupRoot = path.resolve(args.backupDir);
    mkdirSync(backupRoot, { recursive: true });
    const base = path.basename(orig);
    let dest = path.join(backupRoot, base);
    // 目标重名时加序号，绝不覆盖备份目录里已有文件。
    for (let i = 1; existsSync(dest); i++) {
      const stem = base.slice(0, base.length - ext.length);
      dest = path.join(backupRoot, `${stem}.${i}${ext}`);
    }
    try {
      renameSync(orig, dest);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "EXDEV") {
        copyFileSync(orig, dest);
        try {
          unlinkSync(orig);
        } catch {
          warnings.push("跨卷复制成功但删除原件失败，请手动清理");
        }
        warnings.push("跨卷（EXDEV），移动已退化为复制 + 删除");
      } else {
        throw e;
      }
    }
    return { action: "move", movedTo: dest, warnings };
  } catch (e) {
    return { action: "skip", warnings: [`原件处置失败（已保留原件）: ${msgOf(e)}`] };
  }
}

/**
 * 递归清理空目录（洗版成功后，原文件所在的专辑/歌手目录可能整条链都空了）。
 *
 * 从 `filePath` 所在目录开始**向上**逐级删除空目录，停止条件（任一命中即止）：
 *   - 该目录**非空**（还有别的文件）→ 停（不动它及其任何祖先）；
 *   - 走到了 `stopRoot` 本身 → 停（**根目录永不删除**，否则后续写入要重建）；
 *   - 越过 `stopRoot` 继续向上 → 停（越界一律不碰）。
 *
 * 安全闸：只删**空目录**（readdirSync 长度为 0）；每步 try/catch，失败只记 warning，**绝不抛**
 * （清理失败不该把已成功的洗版判成失败）。
 */
export function pruneEmptyDirs(filePath: string, stopRoot: string): { removed: string[]; warnings: string[] } {
  const removed: string[] = [];
  const warnings: string[] = [];
  try {
    const root = path.resolve(stopRoot);
    let dir = path.dirname(path.resolve(filePath));
    for (let i = 0; i < 64; i++) {
      // 必须严格位于 root 之下（root 本身不删，越界不碰）。
      if (path.resolve(dir) === root || !isUnderRoot(dir, root)) break;
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        break; // 目录不存在 / 无权限 → 停
      }
      if (entries.length > 0) break; // 非空 → 停
      try {
        rmdirSync(dir);
        removed.push(dir);
      } catch (e) {
        warnings.push(`删除空目录失败: ${dir}: ${msgOf(e)}`);
        break;
      }
      dir = path.dirname(dir);
    }
  } catch (e) {
    warnings.push(`清理空目录失败: ${msgOf(e)}`);
  }
  return { removed, warnings };
}

// ==================== 洗版任务 config_json 快照（自 routes 迁入，供调度器复用） ====================

/** 洗版任务的 config_json 快照（含 __upgrade 供批量子进程还原）。 */
export function buildUpgradeJobConfig(
  cfg: FetchConfig,
  opts?: { noAutoContinue?: boolean },
): Record<string, any> {
  return {
    ...cfg,
    skipIfInLibrary: false, // 洗版必须能命中「库内已有的低码率行」，绕开「已有则跳过」
    // 候选音质预探是**必须功能**（产品定调 2026-10-11：开关已从 UI 摘除）——洗版要判
    // 「候选有效码率是否高于原件」，不预探就只能信信源虚标的声明值，误判率极高。
    // 这里硬钉 true，避免历史遗留的 `inspectCandidates:false` 覆盖项把它静默关掉。
    inspectCandidates: true,
    // 洗版档 = 洗版**目标**：默认压缩无损 ≥700kbps / 未压缩无损 ≥1400kbps，
    // 可被 upgradeCompressedMinKbps / upgradeUncompressedMinKbps 覆盖（见 buildUpgradeQuality）。
    // 它决定「取链时要求候选达到什么音质」，与「哪些歌进洗版队列」（目标目录全量）是两件事。
    quality: buildUpgradeQuality(cfg.quality, upgradeThresholdsOf(cfg)),
    __upgrade: {
      downloadRootOverride: cfg.losslessRoot || DEFAULT_LOSSLESS_ROOT,
      // 点名批次（手动指定 songIds）不接续：语义是「洗完点名的这几首」。
      ...(opts?.noAutoContinue ? { noAutoContinue: true } : {}),
      // 原件处置固定「删除」（产品定调 2026-10-12：UI 已摘除处置选项，恒为删原件）。
      // 🔴 删除前置条件由 orchestrator 硬保证：**新文件已落盘 + 库行迁移成功**，否则保留原件。
      originalDisposal: {
        action: "delete",
        allowedRoots: [cfg.downloadRoot],
      },
    },
  };
}

/**
 * 洗版范围解析（与路由 / 调度器同口径）：显式 upgradeSourceIds > 回落「/MUSIC/DOWNLOAD 对应的源」。
 */
export function resolveUpgradeSourceIds(cfg: FetchConfig): string[] {
  if (Array.isArray(cfg.upgradeSourceIds) && cfg.upgradeSourceIds.length > 0) return [...new Set(cfg.upgradeSourceIds)];
  return [ensureDownloadSource(DEFAULT_DOWNLOAD_ROOT).sourceId];
}

/**
 * 组装「自动续批」的下一批洗版任务（**只创建不启动**，启动由 jobRunner 负责）。
 *
 * 产品定调 2026-10-12（对齐全库下载 libraryAutoContinue）：一批终态后若仍有可洗歌曲，
 * 自动开下一批，直到低于门槛的歌唱完。冷却在**建批时**整批预记（与手动触发同语义），
 * 未尝试集每批必收缩 → 链条天然终止，不会重选同一批歌。点名 songIds 的批次由路由
 * 打 noAutoContinue，不进此链。
 */
export function buildUpgradeContinuation(
  cfg: FetchConfig,
): { job: FetchJobRecord | null; enqueued: number; remaining: number } {
  const sourceIds = resolveUpgradeSourceIds(cfg);
  const limit = Math.max(1, Math.floor(cfg.upgradeBatchLimit || 500));
  const plan = buildUpgradePlan(sourceIds, cfg, { limit });
  // remaining = 「下一批仍可参与洗版的歌曲数」（= 本轮可洗 belowBar - 本批带入的）。
  // belowBar 已改为 total - cooled（本轮可洗数），故这里只需再减去本批条数。
  if (plan.items.length === 0) return { job: null, enqueued: 0, remaining: plan.belowBar };
  const job = createFetchJob({
    kind: "upgrade",
    targets: { targets: buildUpgradeTargets(plan.items) },
    // sourceId 留空：批量子进程会按 downloadRootOverride(=/MUSIC/LOSSLESS) 自建洗版源（与手动触发同口径）。
    config: buildUpgradeJobConfig(cfg),
  });
  // 落冷却记录（失败也记——产品定调 2026-10-10：失败短期内也好不了，不该天天白扫）。
  recordUpgradeAttempts(job.id, plan.items.map((i) => i.songId));
  return { job, enqueued: plan.items.length, remaining: Math.max(0, plan.belowBar - plan.items.length) };
}

// ==================== 洗版冷却（fetch_upgrade_attempts 表） ====================
//
// 产品语义（2026-10-10 确认）：同一首歌 N 天内（默认 30）只要**尝试过**洗版
// ——无论成败——下次触发就自动跳过（「失败的短时间内也可能好不了」，不该天天白扫）。
// 与 fetch_library_attempts 同构但独立：song_id 主键 + UPSERT（刷新 attempted_at）天然幂等；
// resetUpgradeAttempts() 供「清空洗版记录」按钮用（下一次全量可触发）。

let upgradeAttemptsEnsured = false;

/** 幂等建「洗版已尝试」表（本仓无迁移框架，CREATE TABLE IF NOT EXISTS 即可）。 */
export function ensureUpgradeAttemptsTable(): void {
  if (upgradeAttemptsEnsured) return;
  sqlite
    .prepare(
      `CREATE TABLE IF NOT EXISTS fetch_upgrade_attempts (
         song_id      TEXT PRIMARY KEY,
         attempted_at TEXT NOT NULL,
         batch_id     TEXT NOT NULL,
         status       TEXT NOT NULL DEFAULT 'attempted'
       )`,
    )
    .run();
  upgradeAttemptsEnsured = true;
}

/**
 * 记录「这一批已尝试洗版」（失败也记）。
 *
 * ⚠️ 必须 UPSERT 刷新 `attempted_at`（2026-10-16 修正，原为 INSERT OR IGNORE）：
 * 同一首歌可能被重复尝试（冷却期过后重进候选池、点名重试、换源再试）。若沿用 OR IGNORE，
 * `attempted_at` 会**冻结在首次尝试时刻**，带来两个后果：
 *   ① 冷却判定（`attempted_at > now - N天`）随时间单向衰减 → 早已过期的歌重新「解冻」，
 *      前端「冷却中」数虚高（2026-11-11 起「本轮可洗」= total - cooled，会据此错误回升）；
 *   ② 一批歌冷却过期后重新入选、又被 OR IGNORE 静默跳过刷新 → 下一批仍选同一批歌 → 无限空转
 *      （每次尝试都不刷新时间戳，永远停在「刚过期」边界）。
 * 改为冲突时刷新时间戳/批次/状态，幂等语义不变（重复调用只更新时间，不产生新行）。
 */
export function recordUpgradeAttempts(batchId: string, songIds: string[]): void {
  if (!batchId || songIds.length === 0) return;
  ensureUpgradeAttemptsTable();
  const now = new Date().toISOString();
  const stmt = sqlite.prepare(
    `INSERT INTO fetch_upgrade_attempts (song_id, attempted_at, batch_id, status)
     VALUES (?, ?, ?, 'attempted')
     ON CONFLICT(song_id) DO UPDATE SET
       attempted_at = excluded.attempted_at,
       batch_id     = excluded.batch_id,
       status       = excluded.status`,
  );
  const tx = sqlite.transaction((ids: string[]) => {
    for (const id of ids) if (id) stmt.run(id, now, batchId);
  });
  tx(songIds);
}

/** songId → 最近一次尝试时间（ISO 串）。 */
export function collectUpgradeAttemptedAt(): Map<string, string> {
  ensureUpgradeAttemptsTable();
  const rows = sqlite.prepare("SELECT song_id, attempted_at FROM fetch_upgrade_attempts").all() as Array<{
    song_id: string;
    attempted_at: string;
  }>;
  const out = new Map<string, string>();
  for (const r of rows) out.set(String(r.song_id ?? ""), String(r.attempted_at ?? ""));
  return out;
}

/** 清空全部洗版冷却记录，返回清除行数。 */
export function resetUpgradeAttempts(): number {
  ensureUpgradeAttemptsTable();
  const res = sqlite.prepare("DELETE FROM fetch_upgrade_attempts").run();
  return Number(res?.changes ?? 0);
}
