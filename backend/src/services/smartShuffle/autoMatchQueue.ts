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

/** 自动匹配失败重试:最多尝试次数与退避基数(30s / 60s 后放弃)。 */
const MAX_ATTEMPTS = 3;
const RETRY_BASE_MS = 30_000;
/** 运行中任务超过该时长仍未更新,视为进程崩溃残留,回收为 pending。 */
const STALE_RUNNING_MS = 15 * 60 * 1000;
/** worker 正在跑某副本时又收到新入队请求:记下,当前轮结束后立刻重新排队。 */
const requeuedWhileRunning = new Map<string, boolean>();

/** 写入/更新一条待匹配标记。已存在时刷新 pending;正在 running 则登记"完成后重跑"。 */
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
    if (existing.status === "running") {
      // running 保持(由当前 worker 收尾时重新排队),但记录"期间有新请求"避免被 done 吞掉。
      requeuedWhileRunning.set(id, true);
      sqlite
        .prepare(
          `UPDATE plugin_auto_match_jobs
              SET requested_at = ?, priority = MAX(COALESCE(priority, 0), ?),
                  skip_auto_match = ?, match_provider = ?, updated_at = ?
            WHERE playlist_id = ? AND status = 'running'`,
        )
        .run(now, priority, skip, provider || String(existing.match_provider || ""), now, id);
      return;
    }
    // 新请求(含失败/完成后再次触发):重置重试预算与退避时间,立即可领取。
    sqlite
      .prepare(
        `UPDATE plugin_auto_match_jobs
            SET requested_at = ?, status = 'pending', attempts = 0, priority = MAX(COALESCE(priority, 0), ?),
                skip_auto_match = ?, match_provider = ?, last_error = '', updated_at = ?
          WHERE playlist_id = ?`,
      )
      .run(now, priority, skip, provider || String(existing.match_provider || ""), now, id);
  } catch (e: any) {
    log.warn(`enqueue 失败(${id}): ${e?.message || e}`);
  }
}

/** 领取一条到期的 pending 任务(高 priority 优先,同优先级先到先得)。无任务返回 null。 */
export function claimNextAutoMatchJob(): AutoMatchJob | null {
  try {
    const now = new Date().toISOString();
    // 回收崩溃/重启残留的 running(长时间无更新)为 pending,避免永久卡住。
    const staleBefore = new Date(Date.now() - STALE_RUNNING_MS).toISOString();
    sqlite
      .prepare(
        `UPDATE plugin_auto_match_jobs
            SET status = 'pending', requested_at = ?, updated_at = ?
          WHERE status = 'running' AND COALESCE(updated_at, '') < ?`,
      )
      .run(now, now, staleBefore);
    const row = sqlite
      .prepare(
        `SELECT * FROM plugin_auto_match_jobs WHERE status = 'pending'
            AND (COALESCE(requested_at, '') = '' OR requested_at <= ?)
          ORDER BY COALESCE(priority, 0) DESC, requested_at ASC, playlist_id ASC LIMIT 1`,
      )
      .get(now) as any;
    if (!row) return null;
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

export function finishAutoMatchJob(
  playlistId: string,
  status: "done" | "failed",
  lastError = "",
  expectedAttempts?: number,
): void {
  try {
    const now = new Date().toISOString();
    const msg = String(lastError || "").slice(0, 500);
    if (expectedAttempts !== undefined) {
      // 只收尾本轮认领的任务:期间被删除/重建(attempts 重置为 0)或重新入队时不覆盖新状态。
      sqlite
        .prepare(
          `UPDATE plugin_auto_match_jobs
              SET status = ?, last_error = ?, updated_at = ?
            WHERE playlist_id = ? AND status = 'running' AND attempts = ?`,
        )
        .run(status, msg, now, playlistId, expectedAttempts);
    } else {
      sqlite
        .prepare("UPDATE plugin_auto_match_jobs SET status = ?, last_error = ?, updated_at = ? WHERE playlist_id = ?")
        .run(status, msg, now, playlistId);
    }
  } catch {
    /* ignore */
  }
}

/** 副本被删除/重建时清理其待匹配任务。 */
export function removeAutoMatchJob(playlistId: string): void {
  try {
    const id = String(playlistId);
    requeuedWhileRunning.delete(id);
    sqlite.prepare("DELETE FROM plugin_auto_match_jobs WHERE playlist_id = ?").run(id);
  } catch {
    /* ignore */
  }
}

/** 运行期间是否有新请求(进程内标记,或 DB updated_at 被外部/子进程刷新)。 */
function hasNewerRequest(job: AutoMatchJob): boolean {
  if (requeuedWhileRunning.get(job.playlistId)) return true;
  try {
    const row = sqlite
      .prepare("SELECT status, attempts, updated_at FROM plugin_auto_match_jobs WHERE playlist_id = ?")
      .get(job.playlistId) as any;
    if (!row) return false;
    if (row.status !== "running" || Number(row.attempts) !== job.attempts) return false; // 已被删除/重建
    return String(row.updated_at || "") !== job.updatedAt;
  } catch {
    return false;
  }
}

/** 本轮收尾:若运行期间有新请求则立刻重新排队(重置预算),否则正常落 done。 */
function settleAutoMatchJob(job: AutoMatchJob, status: "done" | "failed", lastError = ""): void {
  if (hasNewerRequest(job)) {
    requeuedWhileRunning.delete(job.playlistId);
    try {
      const now = new Date().toISOString();
      sqlite
        .prepare(
          `UPDATE plugin_auto_match_jobs
              SET status = 'pending', attempts = 0, requested_at = ?, last_error = '', updated_at = ?
            WHERE playlist_id = ? AND status = 'running' AND attempts = ?`,
        )
        .run(now, now, job.playlistId, job.attempts);
      return;
    } catch { /* 回退正常收尾 */ }
  }
  finishAutoMatchJob(job.playlistId, status, lastError, job.attempts);
}

/** 失败收尾:未超限则按退避时间置回 pending;超限记日志放弃。 */
function retryOrGiveUpAutoMatchJob(job: AutoMatchJob, error: string): void {
  const msg = String(error || "").slice(0, 500);
  const requeued = hasNewerRequest(job);
  requeuedWhileRunning.delete(job.playlistId);
  if (!requeued && job.attempts >= MAX_ATTEMPTS) {
    finishAutoMatchJob(job.playlistId, "failed", msg, job.attempts);
    log.warn(`匹配失败已达上限(${job.attempts}/${MAX_ATTEMPTS}),放弃 ${job.playlistId}: ${msg}`);
    return;
  }
  try {
    const now = new Date();
    // 运行期间有新请求 → 立即重排并重置预算;否则按 30s/60s 退避。
    const delay = requeued ? 0 : RETRY_BASE_MS * Math.pow(2, Math.max(0, job.attempts - 1));
    const due = new Date(now.getTime() + delay).toISOString();
    const nowIso = now.toISOString();
    const r = sqlite
      .prepare(
        `UPDATE plugin_auto_match_jobs
            SET status = 'pending', attempts = ?, requested_at = ?, last_error = ?, updated_at = ?
          WHERE playlist_id = ? AND status = 'running' AND attempts = ?`,
      )
      .run(requeued ? 0 : job.attempts, due, msg, nowIso, job.playlistId, job.attempts);
    if (r.changes > 0) {
      log.warn(
        `匹配失败,${Math.round(delay / 1000)}s 后重试(${job.attempts}/${MAX_ATTEMPTS}) ${job.playlistId}: ${msg}`,
      );
    }
  } catch (e: any) {
    finishAutoMatchJob(job.playlistId, "failed", msg, job.attempts);
    log.warn(`匹配失败且重排异常,放弃 ${job.playlistId}: ${e?.message || e}`);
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
      settleAutoMatchJob(job, "done");
      return true;
    }
    if (job.skipAutoMatch) {
      settleAutoMatchJob(job, "done");
      return true;
    }
    const unplayable = sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM playlist_songs WHERE playlist_id = ? AND playable = 0 AND external_title IS NOT NULL AND external_title <> ''",
      )
      .get(job.playlistId) as { n: number };
    if (!unplayable || unplayable.n === 0) {
      settleAutoMatchJob(job, "done");
      return true;
    }
    const { matchPlaylistInBackground } = await import("../plugin/shared.js");
    const stats = await matchPlaylistInBackground(job.playlistId, undefined, job.matchProvider || undefined);
    settleAutoMatchJob(job, "done", "");
    log.info(`匹配完成 ${job.playlistId}: matched=${stats.matched} noMatch=${stats.noMatch} error=${stats.error}`);
  } catch (e: any) {
    retryOrGiveUpAutoMatchJob(job, e?.message || String(e));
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
