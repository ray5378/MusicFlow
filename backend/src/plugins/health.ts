// ==================== Plugin health tracking ====================
//
// Songsloft tracks a per-plugin success rate and flags green/yellow/red with
// automatic recovery. We have no VM to "recover", but the same observability
// is valuable: a misconfigured lyric/cover provider that throws on every call
// shouldn't spam errors forever, and the admin UI should show a status.
//
// Consecutive failures drive the status: 0 = green, 1–2 = yellow, >=3 = red.
// A red plugin is still tried (the user may fix its config), but the status
// surfaces in the admin Plugins page and the /v1/plugins/health endpoint.

import { sqlite } from "../db/index.js";
import { listRegistered } from "./registry.js";

export type HealthStatus = "green" | "yellow" | "red" | "down" | "unknown" | "none";

interface HealthRecord {
  status: HealthStatus;
  successes: number;
  failures: number;
  consecutiveFailures: number;
  lastError: string | null;
  lastCheck: string;
}

let ensured = false;
function ensureTable(): void {
  if (ensured) return;
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS plugin_health (
      plugin_id         TEXT PRIMARY KEY,
      status            TEXT NOT NULL DEFAULT 'unknown',
      successes         INTEGER NOT NULL DEFAULT 0,
      failures          INTEGER NOT NULL DEFAULT 0,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      last_error        TEXT,
      last_check        TEXT,
      updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )
  `);
  ensured = true;
}

const cache = new Map<string, HealthRecord>();

// 2026-12-16(性能):每次 recordSuccess/recordFailure 都同步 UPSERT(240 采样 persist
// 91.5ms/3.2%)。改为内存记录即时更新 + 脏集去抖批量落库:成功/普通失败攒 800ms
// 合并写一次;连续失败达到熔断阈值(第 3 次)时立刻落盘(熔断状态跨重启要保留)。
// 读路径(getHealth/isCircuitOpen/allHealth)全部以内存为准,不受落库延迟影响。
const dirty = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
/** 落库失败后的重试退避(指数封顶)。此前 catch 只把 id 放回 dirty 而未重新定时,
 *  数据库短暂故障后记录可能一直留在内存直到下一次 markDirty / 进程退出。 */
const FLUSH_DEBOUNCE_MS = 800;
const FLUSH_RETRY_MIN_MS = 2_000;
const FLUSH_RETRY_MAX_MS = 60_000;
let flushRetryMs = FLUSH_RETRY_MIN_MS;

function scheduleFlush(delayMs: number): void {
  if (flushTimer) return;
  const t = setTimeout(() => {
    flushTimer = null;
    flushDirty();
  }, delayMs);
  // 不让去抖定时器阻止进程退出
  (t as { unref?: () => void }).unref?.();
  flushTimer = t;
}

function flushDirty(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (dirty.size === 0) return;
  const ids = [...dirty];
  dirty.clear();
  try {
    ensureTable();
    for (const id of ids) {
      const rec = cache.get(id);
      if (rec) persist(id, rec);
    }
    flushRetryMs = FLUSH_RETRY_MIN_MS;
  } catch {
    // 落库失败时把脏标记放回去并重新调度重试(内存视图仍然正确)。
    for (const id of ids) dirty.add(id);
    const delay = Math.max(10, Number(process.env.MF_PLUGIN_HEALTH_RETRY_MS) || flushRetryMs);
    flushRetryMs = Math.min(FLUSH_RETRY_MAX_MS, flushRetryMs * 2);
    if (dirty.size > 0) scheduleFlush(delay);
  }
}

/** 立即把去抖队列里的健康记录落库(进程退出/测试需要强一致读库时调用)。 */
export function flushHealthNow(): void {
  flushDirty();
}

function markDirty(id: string, flushNow = false): void {
  dirty.add(id);
  if (flushNow) {
    flushDirty();
    return;
  }
  scheduleFlush(FLUSH_DEBOUNCE_MS);
}

process.once("exit", () => {
  try {
    flushDirty();
  } catch {
    /* 进程退出阶段忽略落库异常 */
  }
});

function load(id: string): HealthRecord {
  ensureTable();
  let rec = cache.get(id);
  if (rec) return rec;
  const row = sqlite.prepare("SELECT * FROM plugin_health WHERE plugin_id = ?").get(id) as any;
  rec = row
    ? {
        status: row.status,
        successes: row.successes,
        failures: row.failures,
        consecutiveFailures: row.consecutive_failures,
        lastError: row.last_error,
        lastCheck: row.last_check,
      }
    : { status: "unknown", successes: 0, failures: 0, consecutiveFailures: 0, lastError: null, lastCheck: "" };
  cache.set(id, rec);
  return rec;
}

function persist(id: string, rec: HealthRecord): void {
  sqlite.prepare(`
    INSERT INTO plugin_health (plugin_id, status, successes, failures, consecutive_failures, last_error, last_check, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(plugin_id) DO UPDATE SET
      status = excluded.status, successes = excluded.successes, failures = excluded.failures,
      consecutive_failures = excluded.consecutive_failures, last_error = excluded.last_error,
      last_check = excluded.last_check, updated_at = excluded.updated_at
  `).run(id, rec.status, rec.successes, rec.failures, rec.consecutiveFailures, rec.lastError, rec.lastCheck, new Date().toISOString());
}

function statusFor(consecutiveFailures: number): HealthStatus {
  if (consecutiveFailures === 0) return "green";
  if (consecutiveFailures <= 2) return "yellow";
  return "red";
}

/** Record a successful invocation. Resets the consecutive-failure counter. */
export function recordSuccess(id: string): void {
  const rec = load(id);
  rec.successes += 1;
  rec.consecutiveFailures = 0;
  rec.status = "green";
  rec.lastCheck = new Date().toISOString();
  markDirty(id);
}

/** Record a failed invocation. */
export function recordFailure(id: string, error: string): void {
  const rec = load(id);
  rec.failures += 1;
  rec.consecutiveFailures += 1;
  rec.status = statusFor(rec.consecutiveFailures);
  rec.lastError = error.slice(0, 500);
  rec.lastCheck = new Date().toISOString();
  // 失败立刻落盘：失败次数远少于成功（240 实测 338 vs 51592），且熔断/告警状态
  // 需要跨重启保留、外部查询也直接读 DB（保持与旧版一致的即时可见语义）。
  markDirty(id, true);
}

/** Get the current health record for a plugin (never throws). */
export function getHealth(id: string): HealthRecord {
  return load(id);
}

/** 连续失败熔断:同一 provider 连续失败 ≥3 次后,2 分钟内不再参与搜索,
 *  避免每个请求都为已挂掉的源反复等超时(240 歌词长尾的直接诱因)。 */
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 2 * 60 * 1000;

export function isCircuitOpen(id: string, now = Date.now()): boolean {
  const rec = load(id);
  if (rec.consecutiveFailures < CIRCUIT_FAILURE_THRESHOLD) return false;
  const t = Date.parse(rec.lastCheck || "");
  if (!Number.isFinite(t)) return false;
  return now - t < CIRCUIT_COOLDOWN_MS;
}

/** Get health for every tracked plugin. */
export function allHealth(): { pluginId: string; status: HealthStatus; successes: number; failures: number; lastError: string | null }[] {
  ensureTable();
  const map = new Map<string, { pluginId: string; status: HealthStatus; successes: number; failures: number; lastError: string | null }>();
  const rows = sqlite.prepare("SELECT plugin_id, status, successes, failures, last_error FROM plugin_health").all() as any[];
  for (const r of rows) {
    map.set(r.plugin_id, {
      pluginId: r.plugin_id,
      status: r.status,
      successes: r.successes,
      failures: r.failures,
      lastError: r.last_error,
    });
  }
  // 去抖落库前,内存里的最新记录优先(保持「记录后立即可见」)
  for (const [id, rec] of cache) {
    if (!dirty.has(id) && !map.has(id)) continue;
    map.set(id, {
      pluginId: id,
      status: rec.status,
      successes: rec.successes,
      failures: rec.failures,
      lastError: rec.lastError,
    });
  }
  return [...map.values()];
}

/** Optional self-check hook: a plugin may implement `health()` returning
 *  "ok" | "degraded" | "down" (or green/yellow/red) with a message.
 *  Returns null if not implemented. Normalizes ok→green / degraded→yellow. */
export async function pingPlugin(impl: any): Promise<{ status: HealthStatus; message?: string } | null> {
  if (typeof impl?.health !== "function") return null;
  try {
    const r = await impl.health();
    if (!r || typeof r.status !== "string") return null;
    const s = String(r.status).toLowerCase();
    const map: Record<string, HealthStatus> = {
      ok: "green", degraded: "yellow", down: "down",
      green: "green", yellow: "yellow", red: "red",
    };
    return { status: map[s] || "unknown", message: r.message };
  } catch (e: any) {
    return { status: "down", message: e?.message || String(e) };
  }
}

// ==================== 主动 ping(插件自检) ====================
// /v1/plugins/health 调 pingAllHealth:对实现了 health() 的插件(含沙箱外置插件)
// 主动探测其自检逻辑(如检查 baseUrl 可达、token 已配置);结果缓存 PING_TTL 秒,
// 避免每次打开插件页都真的发起网络请求。无 health() 的插件回落被动观测记录
// (plugin_health 表),再无记录则为 none(前端显示「未监控」)。ping 结果**不写
// 入** plugin_health 表——主动探测与「真实调用」语义不同,避免污染被动观测的
// 连续失败计数。

const PING_TTL = 60_000; // 60s
const PING_TIMEOUT = 5_000; // 单插件自检超时
const pingCache = new Map<string, { at: number; status: HealthStatus; message?: string }>();

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("自检超时")), ms))]);
}

export interface PluginHealthItem {
  pluginId: string;
  status: HealthStatus;
  message?: string;
  lastError?: string | null;
  /** ping=主动自检 / record=被动观测记录 / none=未监控 */
  source: "ping" | "record" | "none";
}

/** 汇总全部已注册插件的健康状态(主动 ping 优先,被动观测其次,无则 none)。 */
export async function pingAllHealth(): Promise<PluginHealthItem[]> {
  const now = Date.now();
  const records = new Map(allHealth().map((h) => [h.pluginId, h]));
  const out: PluginHealthItem[] = [];
  for (const { manifest, impl } of listRegistered()) {
    const id = manifest.id;
    if (typeof impl?.health === "function") {
      const cached = pingCache.get(id);
      if (cached && now - cached.at < PING_TTL) {
        out.push({ pluginId: id, status: cached.status, message: cached.message, source: "ping" });
        continue;
      }
      let r: { status: HealthStatus; message?: string } | null = null;
      try {
        r = await withTimeout(pingPlugin(impl) as Promise<{ status: HealthStatus; message?: string } | null>, PING_TIMEOUT);
      } catch {
        r = { status: "down", message: "自检超时" };
      }
      const status = r?.status || "unknown";
      pingCache.set(id, { at: now, status, message: r?.message });
      out.push({ pluginId: id, status, message: r?.message || undefined, source: "ping" });
      continue;
    }
    const rec = records.get(id);
    if (rec) {
      out.push({ pluginId: id, status: rec.status, lastError: rec.lastError, source: "record" });
    } else {
      out.push({ pluginId: id, status: "none", source: "none" });
    }
  }
  return out;
}
