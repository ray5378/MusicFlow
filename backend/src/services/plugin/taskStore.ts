// ==================== 插件/异步任务结果落库 ====================
//
// 背景(2026-12-29):jobRunner 的 states 与 asyncTasks 的 tasks 都是纯内存 Map,
// 进程重启即清零,前端/排障无法回看历史任务结果与失败原因;P2-3 要求任务进度
// 可推送、结果可沉淀。这里以独立表 plugin_task_runs 落库:
//   - 任务开始写一行(status=running),进度更新(节流)、结束更新终态;
//   - 写库全程 try/catch:数据库异常绝不阻断任务执行(降级为仅内存);
//   - 只保留最近 N 条终态记录(启动新任务时顺手裁剪),避免表无界膨胀。
//
// 表由本模块 ensureTable 惰性创建(与 plugins/health.ts 同款模式,不走 drizzle schema)。

import { sqlite } from "../../db/index.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("PLUGIN-TASK");

export type TaskRunStatus = "running" | "ok" | "error";

export interface TaskRunRecord {
  id: string;
  kind: string;
  pluginId: string | null;
  method: string | null;
  status: TaskRunStatus;
  progress: unknown;
  summary: unknown;
  error: string | null;
  sandboxCode: string | null;
  hint: string | null;
  attempts: number;
  startedAt: string;
  finishedAt: string | null;
  updatedAt: string;
}

let ensured = false;
function ensureTable(): void {
  if (ensured) return;
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS plugin_task_runs (
      id          TEXT PRIMARY KEY,
      kind        TEXT NOT NULL,
      plugin_id   TEXT,
      method      TEXT,
      status      TEXT NOT NULL DEFAULT 'running',
      progress    TEXT,
      summary     TEXT,
      error       TEXT,
      sandbox_code TEXT,
      hint        TEXT,
      attempts    INTEGER NOT NULL DEFAULT 1,
      started_at  TEXT NOT NULL,
      finished_at TEXT,
      updated_at  TEXT NOT NULL
    )
  `);
  ensured = true;
}

const TEXT_LIMIT = 4000;
function toJsonText(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  try {
    const s = typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v);
    if (s === undefined) return null;
    return s.length > TEXT_LIMIT ? s.slice(0, TEXT_LIMIT) + "…" : s;
  } catch {
    const s = String(v);
    return s.length > TEXT_LIMIT ? s.slice(0, TEXT_LIMIT) + "…" : s;
  }
}
function parseJsonText(s: string | null): unknown {
  if (s === null || s === undefined) return undefined;
  try { return JSON.parse(s); } catch { return s; }
}

/** 保留的终态任务记录条数上限(超出按 started_at 最老删除)。 */
const KEEP_FINISHED_MAX = 200;

function pruneFinished(): void {
  try {
    sqlite.prepare(`
      DELETE FROM plugin_task_runs WHERE status != 'running' AND id NOT IN (
        SELECT id FROM plugin_task_runs WHERE status != 'running' ORDER BY started_at DESC LIMIT ?
      )
    `).run(KEEP_FINISHED_MAX);
  } catch { /* 忽略:清理失败不影响主流程 */ }
}

function safeExec(fn: () => void): void {
  try { ensureTable(); fn(); } catch (e: any) {
    log.debug(`任务记录落库失败(已降级为仅内存): ${e?.message || e}`);
  }
}

/** 任务开始:写入 running 记录。 */
export function recordTaskStart(t: { id: string; kind: string; pluginId?: string; method?: string; startedAt?: string }): void {
  safeExec(() => {
    const now = new Date().toISOString();
    sqlite.prepare(`
      INSERT INTO plugin_task_runs (id, kind, plugin_id, method, status, attempts, started_at, updated_at)
      VALUES (?, ?, ?, ?, 'running', 1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET status='running', error=NULL, sandbox_code=NULL, hint=NULL, finished_at=NULL, updated_at=excluded.updated_at
    `).run(t.id, t.kind, t.pluginId ?? null, t.method ?? null, t.startedAt ?? now, now);
    pruneFinished();
  });
}

/** 进度更新(节流由调用方/事件总线负责,这里直接落库)。 */
export function recordTaskProgress(id: string, progress: unknown, attempts?: number): void {
  safeExec(() => {
    const now = new Date().toISOString();
    if (attempts !== undefined) {
      sqlite.prepare(`UPDATE plugin_task_runs SET progress=?, attempts=?, updated_at=? WHERE id=?`)
        .run(toJsonText(progress) ?? "null", attempts, now, id);
    } else {
      sqlite.prepare(`UPDATE plugin_task_runs SET progress=?, updated_at=? WHERE id=?`)
        .run(toJsonText(progress) ?? "null", now, id);
    }
  });
}

/** 任务结束:写入终态/摘要/错误/尝试次数。 */
export function recordTaskFinish(id: string, patch: {
  status: "ok" | "error";
  summary?: unknown;
  error?: string;
  sandboxCode?: string;
  hint?: string;
  attempts?: number;
  finishedAt?: string;
}): void {
  safeExec(() => {
    const now = patch.finishedAt ?? new Date().toISOString();
    sqlite.prepare(`
      UPDATE plugin_task_runs SET status=?, summary=?, error=?, sandbox_code=?, hint=?,
        attempts=COALESCE(?, attempts), finished_at=?, updated_at=?
      WHERE id=?
    `).run(
      patch.status,
      toJsonText(patch.summary),
      patch.error ?? null,
      patch.sandboxCode ?? null,
      patch.hint ?? null,
      patch.attempts ?? null,
      now,
      now,
      id,
    );
  });
}

function rowToRecord(r: any): TaskRunRecord {
  return {
    id: r.id,
    kind: r.kind,
    pluginId: r.plugin_id ?? null,
    method: r.method ?? null,
    status: r.status,
    progress: parseJsonText(r.progress),
    summary: parseJsonText(r.summary),
    error: r.error ?? null,
    sandboxCode: r.sandbox_code ?? null,
    hint: r.hint ?? null,
    attempts: r.attempts ?? 1,
    startedAt: r.started_at,
    finishedAt: r.finished_at ?? null,
    updatedAt: r.updated_at,
  };
}

/** 查询最近任务记录(新的在前)。DB 不可用时返回空数组。 */
export function listTaskRuns(limit = 50, opts: { pluginId?: string; kind?: string } = {}): TaskRunRecord[] {
  try {
    ensureTable();
    const n = Math.max(1, Math.min(500, Number(limit) || 50));
    const where: string[] = [];
    const args: any[] = [];
    if (opts.pluginId) { where.push("plugin_id = ?"); args.push(opts.pluginId); }
    if (opts.kind) { where.push("kind = ?"); args.push(opts.kind); }
    const sql = `SELECT * FROM plugin_task_runs ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY started_at DESC LIMIT ?`;
    const rows = sqlite.prepare(sql).all(...args, n) as any[];
    return rows.map(rowToRecord);
  } catch {
    return [];
  }
}

/** 按 id 查询单条任务记录。 */
export function getTaskRun(id: string): TaskRunRecord | null {
  try {
    ensureTable();
    const r = sqlite.prepare("SELECT * FROM plugin_task_runs WHERE id = ?").get(id) as any;
    return r ? rowToRecord(r) : null;
  } catch {
    return null;
  }
}

/** 测试专用:仅重置惰性建表标记(便于隔离库重跑)。 */
export function _resetTaskStoreForTest(): void {
  ensured = false;
}
