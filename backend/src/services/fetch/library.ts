// ==================== MusicFetch 全库平台音乐下载（手动按钮）====================
//
// 语义：一键把「库里本地没有实体文件」的歌逐首交给平台音源下载到本地。
//   - 范围（产品已确认 2026-10-10，2026-11 补 SMB）：`songs.path NOT LIKE 'l:%' AND path NOT LIKE 's:%' AND path NOT LIKE 'w:%'`
//     —— 即「本地磁盘源」「SMB 源」与「WebDAV 源」都没有实体文件的行（240 生产 134,500 行中占 82,256）。
//     已有实体文件的歌会被 `skipIfInLibrary`（existing.ts 只认 l:/s:/w: 物理行）自动挡掉，不重复下载。
//   - 触发：**直接开始**（无预览确认），单批上限 `libraryBatchLimit`（默认 500），可反复点。
//   - 成功后：把原 `web` 行「迁移」成指向新本地文件的行（保住旧行 id，歌单/收藏不失效），
//     由 orchestrator 的 `migrateRowOnly` 模式驱动 —— **只迁移库行，绝不删任何文件**。
//
// 🔴 为什么必须落一张「已尝试」表：任务 items 只存在 `fetch_jobs.items_json`
// （jobStore.ts 顶部注释明确「不做拆表」），无法反查「这首歌试过没有」。若只靠上面的
// path 过滤，**下载失败的歌（无候选 / BELOW_BAR）会每次都被重新选中**，按钮会永远卡在
// 同一批 500 首。`fetch_library_attempts` 用 `song_id` 主键 + `INSERT OR IGNORE` 天然幂等；
// `resetLibraryAttempts()` 供「重跑失败项」用。

import { sqlite } from "../../db/index.js";
import type { FetchTarget } from "./candidates.js";
import type { FetchConfig } from "./config.js";
import { createFetchJob, type FetchJobRecord } from "./jobStore.js";

/** 全库下载 target id 前缀（orchestrator 据此 + `sourceData.library` 定位旧行）。 */
export const LIBRARY_TARGET_PREFIX = "library:";

/** 单曲计划项（`path` 是原库行路径，仅作审计；migrateRowOnly 下不参与删文件）。 */
export interface LibraryPlanItem {
  songId: string;
  path: string;
  title: string;
  artist: string;
  album: string;
  durationSec: number;
  suffix: string;
  bitRate: number;
}

export interface LibraryPlan {
  /** 库里「本地无实体文件」的行总数（含已尝试的）。 */
  total: number;
  /** 已尝试过的行数。 */
  attempted: number;
  /** 待尝试行数（应用 songIds 白名单过滤后）。 */
  pending: number;
  /** 冷却期内被跳过的数量（对齐洗版 summary）。 */
  cooled: number;
  /** 本次将排入的数量。 */
  willEnqueue: number;
  /** 是否因 limit 截断（还有更多待尝试）。 */
  truncated: boolean;
  items: LibraryPlanItem[];
}

let ensured = false;

/** 幂等建「已尝试」表（本仓无迁移框架，CREATE TABLE IF NOT EXISTS 即可）。 */
export function ensureLibraryAttemptsTable(): void {
  if (ensured) return;
  sqlite
    .prepare(
      `CREATE TABLE IF NOT EXISTS fetch_library_attempts (
         song_id      TEXT PRIMARY KEY,
         attempted_at TEXT NOT NULL,
         batch_id     TEXT NOT NULL,
         status       TEXT NOT NULL DEFAULT 'queued'
       )`,
    )
    .run();
  ensured = true;
}

/**
 * 收集「本地无实体文件」的行，**按 `rowid` 升序**（稳定顺序，保证「下一批」可持续推进）。
 * 单查询失败抛错由调用方兜（与 `collectUpgradeSongs` 的容错层级一致）。
 */
export function collectLibrarySongs(): LibraryPlanItem[] {
  ensureLibraryAttemptsTable();
  const rows = sqlite
    .prepare(
      `SELECT id, path, title, COALESCE(artist,'') AS artist, COALESCE(album,'') AS album,
              COALESCE(duration,0) AS duration, COALESCE(suffix,'') AS suffix, COALESCE(bit_rate,0) AS bit_rate
         FROM songs
        WHERE path NOT LIKE 'l:%' AND path NOT LIKE 's:%' AND path NOT LIKE 'w:%'
        ORDER BY rowid ASC`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    songId: String(r.id ?? ""),
    path: String(r.path ?? ""),
    title: String(r.title ?? ""),
    artist: String(r.artist ?? ""),
    album: String(r.album ?? ""),
    durationSec: Number(r.duration ?? 0) || 0,
    suffix: String(r.suffix ?? ""),
    bitRate: Number(r.bit_rate ?? 0) || 0,
  }));
}

/** 已尝试过的 songId 集合。 */
export function collectAttemptedSongIds(): Set<string> {
  ensureLibraryAttemptsTable();
  const rows = sqlite.prepare("SELECT song_id FROM fetch_library_attempts").all() as Array<{
    song_id: string;
  }>;
  return new Set(rows.map((r) => String(r.song_id ?? "")));
}

/** 记录「这一批已尝试」（`INSERT OR IGNORE` 幂等，重复点不会膨胀）。 */
/**
 * 收集「已尝试」时间戳（冷却判定用）：song_id → attempted_at(ISO)。
 * 表不存在时先建（首个用例/冷启动前可能还没跑过任何全库任务）。
 */
export function collectLibraryAttemptedAt(): Map<string, string> {
  ensureLibraryAttemptsTable();
  const rows = sqlite
    .prepare("SELECT song_id, attempted_at FROM fetch_library_attempts")
    .all() as { song_id: string; attempted_at: string }[];
  return new Map(rows.map((r) => [r.song_id, r.attempted_at]));
}

/**
 * 单歌记账（PATCH19 终态时点）：条目到达终态（done/failed/skipped）才写，
 * **不再在任务创建时整批预记** —— 否则中断/重启后未处理的歌被冷却锁 30 天。
 * UPSERT：同一首歌重试后以最新终态/时间覆盖（轮转语义：attempted_at 即冷却起点）。
 */
export function recordLibraryAttempt(songId: string, batchId: string, status: string): void {
  if (!songId) return;
  ensureLibraryAttemptsTable();
  sqlite
    .prepare(
      `INSERT INTO fetch_library_attempts (song_id, attempted_at, batch_id, status)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(song_id) DO UPDATE SET
         attempted_at = excluded.attempted_at,
         batch_id = excluded.batch_id,
         status = excluded.status`,
    )
    .run(songId, new Date().toISOString(), batchId, status);
}

/** 批量记账兼容包装（测试/工具用）：按指定状态逐首记账。 */
export function recordLibraryAttempts(batchId: string, songIds: string[], status = "failed"): void {
  for (const id of songIds) recordLibraryAttempt(id, batchId, status);
}

/** 清空尝试记录（重跑失败项用），返回清除行数。 */
export function resetLibraryAttempts(): number {
  ensureLibraryAttemptsTable();
  const res = sqlite.prepare("DELETE FROM fetch_library_attempts").run();
  return Number(res?.changes ?? 0);
}

/**
 * 只出统计的 SQL 快路径（不 materialize 明细）。
 *
 * 与 `collectLibrarySongs` + 冷却过滤的统计口径**逐项等价**：
 *   total     = 库里「本地无实体文件」的行数（`path` 既非 `l:` 也非 `w:`）；
 *   attempted = 这些行中在 `fetch_library_attempts` 有记录的行数（与冷却窗口无关）；
 *   cooled    = 这些行中尝试时间仍落在冷却窗口内的行数；
 *   pending   = total - cooled。
 *
 * 用途：UI 只看统计（`limit<=0` 且无 songIds 点名）时省掉「把全库行读出来再映射成 JS 对象」
 * 的开销——240 生产该池约 8.2 万行，`better-sqlite3` 同步执行时这段 materialize 会阻塞
 * 整个事件循环，是「音乐下载」页打开卡加载的主因之一。
 */
let planStatsCache: {
  key: string;
  cooldownDays: number;
  at: number;
  result: { total: number; attempted: number; cooled: number; pending: number };
} | null = null;
let planStatsChangesStmt: { get(): unknown } | null = null;
function planStatsDbChanges(): number {
  try {
    if (!planStatsChangesStmt) planStatsChangesStmt = sqlite.prepare("SELECT total_changes() AS n") as unknown as { get(): unknown };
    return Number((planStatsChangesStmt.get() as { n?: number } | undefined)?.n) || 0;
  } catch {
    return -1;
  }
}
const PLAN_STATS_TTL_MS = 5_000;

export function countLibraryPlanStats(cfg: FetchConfig): {
  total: number;
  attempted: number;
  cooled: number;
  pending: number;
} {
  ensureLibraryAttemptsTable();
  const cooldownDays = Math.min(
    365,
    Math.max(1, Math.floor(cfg.libraryCooldownDays > 0 ? cfg.libraryCooldownDays : 30)),
  );
  // 2026-12-16: fast-anything httpall session 实测该函数占 8.1% CPU（自耗 0.716s / 7 轮），
  // 单次 ~250ms（全表 path 扫描 47ms + attempts×songs join 183ms），且每次 /v1/fetch/library/plan
  // 或冷却续批判定都会重算。结果只随 songs/fetch_library_attempts 写入变化，故按
  // 当前连接写版本(total_changes) + 5s TTL 缓存（同连接任何写入立即失效，跨进程最迟 5s 收敛）。
  const cacheKey = `${planStatsDbChanges()}:${cooldownDays}`;
  const now = Date.now();
  if (planStatsCache && planStatsCache.key === cacheKey && now - planStatsCache.at < PLAN_STATS_TTL_MS) {
    return { ...planStatsCache.result };
  }
  const total = Number(
    (
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM songs WHERE path NOT LIKE 'l:%' AND path NOT LIKE 's:%' AND path NOT LIKE 'w:%'")
        .get() as any
    )?.n ?? 0,
  );
  // attempted_at 统一是 new Date().toISOString()（定宽 UTC），字符串比较等价于时间比较。
  const cutoff = new Date(now - cooldownDays * 86_400_000).toISOString();
  const row = sqlite
    .prepare(
      `SELECT COUNT(*) AS attempted,
              COALESCE(SUM(CASE WHEN a.attempted_at > ? THEN 1 ELSE 0 END), 0) AS cooled
         FROM fetch_library_attempts a
         JOIN songs s ON s.id = a.song_id
        WHERE s.path NOT LIKE 'l:%' AND s.path NOT LIKE 's:%' AND s.path NOT LIKE 'w:%'`,
    )
    .get(cutoff) as any;
  const attempted = Number(row?.attempted ?? 0);
  const cooled = Number(row?.cooled ?? 0);
  const result = { total, attempted, cooled, pending: Math.max(0, total - cooled) };
  planStatsCache = { key: cacheKey, cooldownDays, at: now, result };
  return { ...result };
}

/**
 * 生成计划：全量 → 剔除已尝试 → （可选）按 songIds 白名单收窄 → 按 limit 截断。
 * `limit` 缺省 / 0 → 只回统计、`items` 为空。
 */
export function buildLibraryPlan(
  cfg: FetchConfig,
  opts?: { limit?: number; songIds?: string[] },
): LibraryPlan {
  const wanted =
    Array.isArray(opts?.songIds) && opts!.songIds!.length > 0
      ? new Set(opts!.songIds!.map((v) => String(v)))
      : null;
  const capRaw =
    typeof opts?.limit === "number" && Number.isFinite(opts.limit) ? Math.floor(opts.limit) : 0;

  // 快路径：UI「只看统计」（无 limit、无 songIds 点名）→ 走 SQL COUNT，不拉明细。
  if (capRaw <= 0 && !wanted) {
    const s = countLibraryPlanStats(cfg);
    return {
      total: s.total,
      attempted: s.attempted,
      pending: s.pending,
      cooled: s.cooled,
      willEnqueue: 0,
      truncated: false,
      items: [],
    };
  }

  const all = collectLibrarySongs();
  const total = all.length;

  // 冷却过滤（产品定调 2026-10-10，对齐洗版）：失败尝试 N 天内不再自动选中；
  // 成功的歌已迁移成本地行（path l:）天然不进 pool；显式 songIds 点名绕过冷却（用户重试语义）。
  const cooldownDays = Math.min(365, Math.max(1, Math.floor(cfg.libraryCooldownDays > 0 ? cfg.libraryCooldownDays : 30)));
  const attemptedAt = collectLibraryAttemptedAt();
  const nowMs = Date.now();
  let cooled = 0;
  const pool = all.filter((r) => {
    if (wanted && !wanted.has(r.songId)) return false;
    const at = attemptedAt.get(r.songId);
    if (!at) return true;
    if (wanted) return true; // 点名重试绕过冷却
    const t = Date.parse(at);
    if (Number.isFinite(t) && nowMs - t < cooldownDays * 86_400_000) {
      cooled += 1;
      return false;
    }
    return true;
  });
  const attemptedCount = all.reduce((n, r) => n + (attemptedAt.has(r.songId) ? 1 : 0), 0);

  const items = capRaw > 0 ? pool.slice(0, capRaw) : [];
  return {
    total,
    attempted: attemptedCount,
    pending: pool.length,
    cooled,
    willEnqueue: items.length,
    truncated: capRaw > 0 && pool.length > items.length,
    items,
  };
}

/**
 * 组装 targets。**`sourceData` 必须包一层 `library` 字段**（与洗版的 `upgrade` 同一手法），
 * 否则会被当成平台歌曲 id 触发无意义的取链预解析。
 */
export function buildLibraryTargets(items: LibraryPlanItem[]): FetchTarget[] {
  return items.map((it) => ({
    id: `${LIBRARY_TARGET_PREFIX}${it.songId}`,
    title: it.title,
    ...(it.artist ? { artist: it.artist } : {}),
    ...(it.album ? { album: it.album } : {}),
    ...(it.durationSec > 0 ? { durationSec: it.durationSec } : {}),
    sourceData: JSON.stringify({
      library: {
        songId: it.songId,
        path: it.path,
        suffix: it.suffix,
        bitRate: it.bitRate,
      },
    }),
  }));
}

/** 全库下载任务的 config_json：只加 `__library` 开关，其余沿用普通下载配置。 */
/**
 * 组装「自动续批」的下一批任务（**只创建不启动**，启动由 jobRunner 负责）。
 *
 * 产品定调 2026-10-10：全库下载任务跑完终态后，若仍有待下歌曲则自动开下一批，
 * 直到全库完成。开关 `libraryAutoContinue`（默认开）；用户取消的任务不续。
 * 返回 job=null 表示无需续批（开关关 / 无待下项）。
 */
export function buildLibraryContinuation(
  cfg: FetchConfig,
): { job: FetchJobRecord | null; enqueued: number; remaining: number } {
  if (!cfg.libraryAutoContinue) return { job: null, enqueued: 0, remaining: 0 };
  const limit = Math.max(1, Math.floor(cfg.libraryBatchLimit || 500));
  const plan = buildLibraryPlan(cfg, { limit });
  if (plan.items.length === 0) return { job: null, enqueued: 0, remaining: plan.pending };
  const job = createFetchJob({
    kind: "library",
    targets: { targets: buildLibraryTargets(plan.items) },
    config: buildLibraryJobConfig(cfg),
  });
  // PATCH19：记账移到条目终态时（fetchHandler onItem），创建时不再整批预记。
  return { job, enqueued: plan.items.length, remaining: Math.max(0, plan.pending - plan.items.length) };
}

/**
 * 上一批全库下载是否「有进展」——值得继续自动续批才算有(供 jobRunner 的
 * libraryAutoContinue 钩子消费,决定任务终态后要不要开下一批)。
 *
 * 2026-10-12 修 240 无限续批循环:一批歌若 done=0 且 failed=0(全部 skipped),
 * 典型是**全部处于下载冷却期被 COOLDOWN_SKIPPED**(attempts.ts shouldSkipByCooldown),
 * 而 COOLDOWN_SKIPPED 按设计**不写** fetch_library_attempts(batch/jobs.ts) —— 于是
 * buildLibraryPlan 下一批仍选中**同一批**未尝试歌 → 无限重选同一批、每批都秒跳。
 * 有任一 done(迁移成 l: 离开曲库池)或 failed(记账进冷却)才会让未尝试集收缩,
 * 续批才有推进意义;全跳过=集不收缩=必然死循环,必须中止,交由后续定时调度/手动重试。
 */
export function libraryBatchProgressed(
  counts: { done?: number; failed?: number; skipped?: number } | null | undefined,
): boolean {
  const done = Number(counts?.done) || 0;
  const failed = Number(counts?.failed) || 0;
  return done > 0 || failed > 0;
}

/**
 * 全库下载任务的 config_json：只加 `__library` 开关，其余沿用普通下载配置。
 *
 * `noAutoContinue`：**导入触发**的批次必须带上——否则任务终态后 jobRunner 会顺手开
 * 「全库自动续批」，把「下完这批导入的歌」放大成「把全库 8 万首全下完」。
 */
export function buildLibraryJobConfig(
  cfg: FetchConfig,
  opts?: { noAutoContinue?: boolean },
): Record<string, unknown> {
  return {
    ...cfg,
    __library: {
      migrateRowOnly: true,
      ...(opts?.noAutoContinue ? { noAutoContinue: true } : {}),
    },
  };
}
