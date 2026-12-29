// ==================== 插件任务执行器(异步任务通道) ====================
//
// 解决「刷新平台歌单等批量任务被 HTTP 请求 + 沙箱 15s 双卡死」:
//   - 触发即返回(HTTP 不阻塞),任务在后台跑——沙箱 invoke 使用 manifest.longRunning
//     声明的方法级长预算(上限 10 分钟,可经 limits.longRunningCapMs 放宽到 30 分钟),
//     不再被 20s 看门狗强杀;
//   - per-plugin 串行锁:同插件同时只跑一个任务,手动刷新 / 每日调度 / 6h 维护
//     同时触发时不会撞车重复全量;
//   - 实际执行在一次性批量子进程里(方案3,runBatchJob):子进程调插件 impl[method],
//     全局批量闸由 runBatchJob 持有(FIFO,同一时刻只跑 1 个批量任务);
//   - 记录最近一次结果(状态/摘要/错误含 sandboxCode/hint),供
//     GET /v1/plugins/:id/job 状态端点查询(前端轮询展示);
//   - 2026-12-29:任务运行落库(plugin_task_runs,taskStore.ts)、进度/终态经 WS 推送
//     (taskEvents.ts → services/ws)、瞬时失败按指数退避自动重试(熔断打开不重试)。
//
// 只做「调度与状态」,不复制任何插件业务逻辑;错误捕获后绝不向外抛。

import { getPlugin } from "../../plugins/registry.js";
import { runBatchJob } from "../../batch/runner.js";
import { isCircuitOpen } from "../../plugins/health.js";
import { recordTaskStart, recordTaskProgress, recordTaskFinish } from "./taskStore.js";
import { emitTaskEvent } from "./taskEvents.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("PLUGIN-JOB");

export interface PluginJobState {
  running: boolean;
  status: "running" | "ok" | "error";
  summary?: string;
  error?: string;
  sandboxCode?: string; // 沙箱限制错误码(SANDBOX_TIMEOUT / SANDBOX_PERMISSION / ...)
  hint?: string;        // 修复提示(可行动文案)
  startedAt?: string;
  finishedAt?: string;
  /** 落库任务运行 id(对应 plugin_task_runs.id) */
  runId?: string;
  /** 已尝试次数(含自动重试;正常完成时为 1) */
  attempts?: number;
}

const running = new Map<string, boolean>();
const states = new Map<string, PluginJobState>();

// 实际执行器:默认 fork 一次性批量子进程(方案3);测试可注入进程内直调,避免真实 fork。
type JobExecFn = (pluginId: string, method: string, opts: any) => Promise<any>;
let execJob: JobExecFn = (pluginId, method, opts) =>
  runBatchJob("plugin-job", { pluginId, method, opts: opts || {} }).then(r => r.result);

/** 测试钩子:替换插件任务的执行实现(注入进程内直调 / 假 runner)。 */
export function _setPluginJobExecForTest(fn: JobExecFn | null): void {
  execJob = fn ?? ((pluginId, method, opts) =>
    runBatchJob("plugin-job", { pluginId, method, opts: opts || {} }).then(r => r.result));
}

/** 查询插件最近一次任务状态;无记录返回 null。 */
export function getPluginJobState(pluginId: string): PluginJobState | null {
  return states.get(pluginId) ?? null;
}

/** 是否有插件任务正在运行(供 GET /v1/system/busy 聚合)。 */
export function anyJobRunning(): boolean {
  for (const v of running.values()) if (v) return true;
  return false;
}

/** 最大尝试次数(含首次):默认 2(1 次自动重试),可用 MF_PLUGIN_JOB_MAX_ATTEMPTS 调整(1~5)。 */
function jobMaxAttempts(): number {
  const v = Number(process.env.MF_PLUGIN_JOB_MAX_ATTEMPTS);
  return Number.isFinite(v) && v >= 1 ? Math.min(5, Math.floor(v)) : 2;
}

/** 重试退避基数(ms):默认 2000,指数翻倍,封顶 30s;MF_PLUGIN_JOB_RETRY_BASE_MS 可覆盖。 */
function jobRetryBaseMs(): number {
  const v = Number(process.env.MF_PLUGIN_JOB_RETRY_BASE_MS);
  return Number.isFinite(v) && v >= 0 ? v : 2000;
}
const JOB_RETRY_CAP_MS = 30_000;

/** 仅瞬时性错误才自动重试:沙箱限制/权限/逻辑错误重试无意义,直接失败。 */
export function isRetryableJobError(e: any): boolean {
  if (!e) return false;
  if (e.sandboxCode) return false;
  if (e.retryable === true) return true;
  const msg = String((e && e.message) || e);
  return /timed? ?out|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|socket hang up|子进程异常退出|子进程已退出|子进程错误|batch child/i.test(msg);
}

/** 启动一个插件任务(异步,fire-and-forget)。
 *  @returns { started:true } 已启动;{ alreadyRunning:true } 同插件任务在跑,本次未叠加;
 *           { started:false, alreadyRunning:false } 插件不存在/未实现该方法。 */
export function runPluginJob(
  pluginId: string,
  /** 插件方法名:既有 runDailyJob/runSyncJob,以及 manifest.jobs 声明的自定义定时方法(P2-1) */
  method: string,
  opts?: { force?: boolean; keywordOnly?: boolean },
): { started: boolean; alreadyRunning: boolean } {
  const reg = getPlugin(pluginId);
  if (!reg || typeof reg.impl?.[method] !== "function") return { started: false, alreadyRunning: false };
  if (running.get(pluginId)) return { started: false, alreadyRunning: true };
  running.set(pluginId, true);
  const startedAt = new Date().toISOString();
  const runId = `job-${pluginId}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const state: PluginJobState = { running: true, status: "running", startedAt, runId, attempts: 1 };
  states.set(pluginId, state);
  recordTaskStart({ id: runId, kind: "plugin-job", pluginId, method, startedAt });
  emitTaskEvent({
    type: "task_progress", taskId: runId, kind: "plugin-job", pluginId, method,
    status: "running", attempts: 1, startedAt,
  });
  (async () => {
    // 实际执行在一次性批量子进程里(方案3):子进程内调插件 impl[method]。
    // 全局批量闸由 runBatchJob 持有(FIFO),这里不再重复取锁。
    const maxAttempts = jobMaxAttempts();
    try {
      for (;;) {
        try {
          const summary = await execJob(pluginId, method, opts || {});
          const finishedAt = new Date().toISOString();
          Object.assign(state, { running: false, status: "ok", summary, finishedAt });
          recordTaskFinish(runId, { status: "ok", summary, attempts: state.attempts, finishedAt });
          emitTaskEvent({
            type: "task_finished", taskId: runId, kind: "plugin-job", pluginId, method,
            status: "ok", summary, attempts: state.attempts, startedAt, finishedAt,
          });
          break;
        } catch (e: any) {
          const attempt = state.attempts ?? 1;
          const errMsg = String((e && e.message) || e);
          // 瞬时失败 + 未熔断 + 还有重试额度 → 指数退避后自动重试(记录在案,不叠加 per-plugin 锁)
          if (attempt < maxAttempts && isRetryableJobError(e) && !isCircuitOpen(pluginId)) {
            const delay = Math.min(JOB_RETRY_CAP_MS, jobRetryBaseMs() * Math.pow(2, attempt - 1));
            state.attempts = attempt + 1;
            state.error = errMsg;
            recordTaskProgress(runId, { retryAfterMs: delay, lastError: errMsg }, state.attempts);
            emitTaskEvent({
              type: "task_progress", taskId: runId, kind: "plugin-job", pluginId, method,
              status: "running", error: errMsg, attempts: state.attempts, startedAt,
            });
            log.warn("插件任务失败,将自动重试", { pluginId, method, attempt, delay, err: errMsg });
            await new Promise<void>((r) => setTimeout(r, delay));
            continue;
          }
          const finishedAt = new Date().toISOString();
          Object.assign(state, {
            running: false,
            status: "error",
            error: errMsg,
            sandboxCode: e?.sandboxCode,
            hint: e?.hint,
            finishedAt,
          });
          recordTaskFinish(runId, {
            status: "error", error: errMsg, sandboxCode: e?.sandboxCode, hint: e?.hint,
            attempts: state.attempts, finishedAt,
          });
          emitTaskEvent({
            type: "task_finished", taskId: runId, kind: "plugin-job", pluginId, method,
            status: "error", error: errMsg, sandboxCode: e?.sandboxCode, hint: e?.hint,
            attempts: state.attempts, startedAt, finishedAt,
          });
          log.error("插件任务执行失败", { pluginId, method, err: errMsg, attempts: state.attempts });
          break;
        }
      }
    } finally {
      running.set(pluginId, false);
    }
  })();
  return { started: true, alreadyRunning: false };
}
