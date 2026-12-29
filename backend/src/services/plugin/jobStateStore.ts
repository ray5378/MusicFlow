// ==================== 插件定时任务调度游标落库 ====================
//
// P2-1(2026-12-29):jobScheduler 为每个 (plugin_id, method) 持久化一条 last_fired_at
// (毫秒时间戳)游标,用于判定「(上次 tick, 本次 tick] 区间内是否跨过 cron 匹配点」:
//   - 进程重启/机器休眠跨过多个匹配点 → 只补跑一次(不会补跑 N 次);
//   - 首次观察到某个 job(无行)→ 只登记基线游标,不在安装瞬间误触发历史匹配点。
//
// 表由本模块 ensureTable 惰性创建(与 taskStore.ts 同款模式,不走 drizzle schema);
// 写库全程 try/catch 降级:游标读写失败最坏只影响一次调度判定,不阻断调度 tick。

import { sqlite } from "../../db/index.js";

let ensured = false;
function ensureTable(): void {
  if (ensured) return;
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS plugin_job_state (
      plugin_id     TEXT NOT NULL,
      method        TEXT NOT NULL,
      last_fired_at INTEGER NOT NULL DEFAULT 0,
      updated_at    TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (plugin_id, method)
    )
  `);
  ensured = true;
}

/** 读取某 job 的上次调度游标(ms);无记录返回 0。 */
export function getJobCursor(pluginId: string, method: string): number {
  try {
    ensureTable();
    const r = sqlite
      .prepare("SELECT last_fired_at FROM plugin_job_state WHERE plugin_id = ? AND method = ?")
      .get(pluginId, method) as any;
    const v = Number(r?.last_fired_at);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  } catch {
    return 0;
  }
}

/** 写入某 job 的调度游标(ms)。 */
export function setJobCursor(pluginId: string, method: string, atMs: number): void {
  try {
    ensureTable();
    sqlite
      .prepare(
        `INSERT INTO plugin_job_state (plugin_id, method, last_fired_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(plugin_id, method) DO UPDATE SET
           last_fired_at = excluded.last_fired_at,
           updated_at = excluded.updated_at`,
      )
      .run(pluginId, method, Math.floor(atMs), new Date().toISOString());
  } catch {
    /* 游标落库失败不阻断调度(最坏下轮重新登记基线) */
  }
}

/** 删除某 job 的调度游标。用于插件关闭自定义 cron 开关/表达式非法时重置基线:
 *  重新开启后首轮只登记基线,不补跑关闭期间的匹配点。 */
export function clearJobCursor(pluginId: string, method: string): void {
  try {
    ensureTable();
    sqlite.prepare("DELETE FROM plugin_job_state WHERE plugin_id = ? AND method = ?").run(pluginId, method);
  } catch {
    /* 清理失败不阻断调度(最坏下轮重新判定) */
  }
}

/** 测试专用:重置惰性建表标记(便于隔离库重跑)。 */
export function _resetJobStateStoreForTest(): void {
  ensured = false;
}
