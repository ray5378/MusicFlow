// ==================== 副本自动匹配待处理队列 ====================
//
// batch 子进程/插件宿主写副本后只写 plugin_auto_match_jobs 标记(不 fire-and-forget
// 跑匹配);主进程 worker 限额(串行)消费,按物理 id 调 matchPlaylistInBackground,
// 避免子进程抢在线源/重复匹配。播放/详情路径即时异步触发本人副本匹配并写高 priority。

import { sqlite } from "../../db/index.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("AUTO-MATCH-QUEUE");

export interface AutoMatchJob {
  playlistId: string;
  requestedAt: string;
  attempts: number;
  status: string;
  lastError: string;
  priority: number;
  skipAutoMatch: number;
  matchProvider: string;
  updatedAt: string;
}

export interface EnqueueOpts {
  priority?: number;
  skipAutoMatch?: boolean;
  matchProvider?: string;
}

/** 写入/更新一条待匹配标记。已存在时刷新 pending(除非正在 running 且不是高优先级?)。 */
export function enqueueAutoMatchJob(playlistId: string, opts: EnqueueOpts = {}): void {
  const id = String(playlistId || "").trim();
  if (!id) return;
  const now = new Date().toISOString();
  const priority = Number.isFinite(Number(opts.priority)) ? Number(opts.priority) : 0;
  const skip = opts.skipAutoMatch ? 1 : 0;
  const provider = String(opts.matchProvider || "");
  try {
    const existing = sqlite.prepare("SELECT * FROM plugin_auto_match_jobs WHERE playlist_id = ?").get(id) as any;
    if (!existing) {
      sqlite
        .prepare(
          `INSERT INTO plugin_auto_match_jobs (playlist_id, requested_at, attempts, status, last_error, priority, skip_auto_match, match_provider, updated_at)
           VALUES (?, ?, 0, 'pending', '', ?, ?, ?, ?)`,
        )
        .run(id, now, priority, skip, provider, now);
      return;
    }
    // 更高优先级(即时触发)可打断 pending;running 保持(worker 完成后如仍需重跑会再次入队)。
    const nextStatus = existing.status === "running" ? "running" : "pending";
    sqlite
      .prepare(
        `UPDATE plugin_auto_match_jobs
            SET requested_at = ?, status = ?, priority = MAX(COALESCE(priority, 0), ?),
                skip_auto_match = ?, match_provider = ?, last_error = '', updated_at = ?
          WHERE playlist_id = ?`,
      )
      .run(now, nextStatus, priority, skip, provider || String(existing.match_provider || ""), now, id);
  } catch (e: any) {
    log.warn(`enqueue 失败(${id}): ${e?.message || e}`);
  }
}

/** 领取一条 pending 任务(高 priority 优先,同优先级先到先得)。无任务返回 null。 */
export function claimNextAutoMatchJob(): AutoMatchJob | null {
  try {
    const row = sqlite
      .prepare(
        `SELECT * FROM plugin_auto_match_jobs WHERE status = 'pending'
          ORDER BY COALESCE(priority, 0) DESC, requested_at ASC, playlist_id ASC LIMIT 1`,
      )
      .get() as any;
    if (!row) return null;
    const now = new Date().toISOString();
    const r = sqlite
      .prepare(
        `UPDATE plugin_auto_match_jobs
            SET status = 'running', attempts = COALESCE(attempts, 0) + 1, updated_at = ?
          WHERE playlist_id = ? AND status = 'pending'`,
      )
      .run(now, row.playlist_id);
    if (r.changes === 0) return null;
    return {
      playlistId: row.playlist_id,
      requestedAt: row.requested_at || "",
      attempts: Number(row.attempts || 0) + 1,
      status: "running",
      lastError: row.last_error || "",
      priority: Number(row.priority || 0),
      skipAutoMatch: Number(row.skip_auto_match || 0),
      matchProvider: row.match_provider || "",
      updatedAt: now,
    };
  } catch {
    return null;
  }
}

export function finishAutoMatchJob(playlistId: string, status: "done" | "failed", lastError = ""): void {
  try {
    sqlite
      .prepare("UPDATE plugin_auto_match_jobs SET status = ?, last_error = ?, updated_at = ? WHERE playlist_id = ?")
      .run(status, String(lastError || "").slice(0, 500), new Date().toISOString(), playlistId);
  } catch {
    /* ignore */
  }
}

/** 副本被删除/重建时清理其待匹配任务。 */
export function removeAutoMatchJob(playlistId: string): void {
  try {
    sqlite.prepare("DELETE FROM plugin_auto_match_jobs WHERE playlist_id = ?").run(String(playlistId));
  } catch {
    /* ignore */
  }
}

/** 主进程处理一条待匹配任务(同步等待完成)。返回是否处理了任务。 */
export async function runAutoMatchWorkerOnce(): Promise<boolean> {
  const job = claimNextAutoMatchJob();
  if (!job) return false;
  try {
    // 副本不存在(已删除)→ 直接完成,不调匹配。
    const exists = sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(job.playlistId);
    if (!exists) {
      finishAutoMatchJob(job.playlistId, "done");
      return true;
    }
    if (job.skipAutoMatch) {
      finishAutoMatchJob(job.playlistId, "done");
      return true;
    }
    const unplayable = sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM playlist_songs WHERE playlist_id = ? AND playable = 0 AND external_title IS NOT NULL AND external_title <> ''",
      )
      .get(job.playlistId) as { n: number };
    if (!unplayable || unplayable.n === 0) {
      finishAutoMatchJob(job.playlistId, "done");
      return true;
    }
    const { matchPlaylistInBackground } = await import("../plugin/shared.js");
    const stats = await matchPlaylistInBackground(job.playlistId, undefined, job.matchProvider || undefined);
    finishAutoMatchJob(job.playlistId, "done", "");
    log.info(`匹配完成 ${job.playlistId}: matched=${stats.matched} noMatch=${stats.noMatch} error=${stats.error}`);
  } catch (e: any) {
    finishAutoMatchJob(job.playlistId, "failed", e?.message || String(e));
    log.warn(`匹配失败 ${job.playlistId}: ${e?.message || e}`);
  }
  return true;
}

let workerTimer: ReturnType<typeof setInterval> | null = null;
let workerBusy = false;

/** 启动主进程限额 worker(全局串行 1 条;幂等)。 */
export function startAutoMatchWorker(intervalMs = 3000): void {
  if (workerTimer) return;
  workerTimer = setInterval(() => {
    if (workerBusy) return;
    workerBusy = true;
    void (async () => {
      try {
        // 每轮最多消费若干条,避免长任务饿死定时器。
        for (let i = 0; i < 4; i++) {
          const done = await runAutoMatchWorkerOnce();
          if (!done) break;
        }
      } finally {
        workerBusy = false;
      }
    })();
  }, intervalMs);
  workerTimer.unref?.();
}

export function stopAutoMatchWorker(): void {
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = null;
}
