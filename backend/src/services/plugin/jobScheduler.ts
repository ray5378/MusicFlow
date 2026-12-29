// ==================== 插件自定义 cron 定时任务调度器(P2-1) ====================
//
// 语义(2026-12-29 定稿):
//   - manifest.jobs: [{ method, cron }],cron 为标准 5 段表达式(服务器本地时区,分钟粒度);
//   - 每 60s tick 一次(启动后延迟 15s 首轮),遍历「已启用插件」声明的全部 jobs;
//   - 每个 (插件,方法) 在 plugin_job_state 持久化 last_fired_at 游标:
//       (游标, now] 区间内跨过至少一个 cron 匹配分钟点 → 触发一次;
//       跨过多个(停机/休眠)→ 只补跑一次;首次观察(无记录)只登记基线不触发;
//   - 到点统一调用 runPluginJob(pluginId, method, {}),复用其同插件串行锁、
//     任务落库(plugin_task_runs)、WS 进度、失败自动重试、熔断与全局 FIFO 批量子进程;
//   - 触发时同插件已有任务在跑 → 跳过本次(warn 日志,不排队堆积,不写任务表);
//   - 游标每轮 tick 都前移到 now(无论是否命中),保证每分钟槽位只判定一次。
//   - manifest.jobs[].method 禁止 runDailyJob(由每日定时同步统一调度,validateManifest 已拦截)。

import { getEnabledPlugins } from "../../plugins/registry.js";
import { parseCron, hasCronMatchBetween } from "../../utils/cron.js";
import { runPluginJob } from "./jobRunner.js";
import { getJobCursor, setJobCursor } from "./jobStateStore.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("PLUGIN-JOB-SCHEDULER");

/** 默认 tick 间隔(60s)与首轮延迟(15s,给插件加载/DB 留时间)。 */
export const JOB_TICK_MS = 60_000;
export const JOB_FIRST_TICK_DELAY_MS = 15_000;

export interface PluginJobTickResult {
  /** 本轮实际启动的任务数 */
  fired: number;
  /** 到点但因同插件忙/插件不可用而跳过的数量 */
  skipped: number;
  /** 本轮评估的 (插件,job) 数量 */
  evaluated: number;
}

/**
 * 执行一轮调度判定(纯同步,可测)。
 * @param now 本次 tick 的时间戳(ms,默认当前时间)
 */
export function runPluginJobSchedulerTick(now: number = Date.now()): PluginJobTickResult {
  const res: PluginJobTickResult = { fired: 0, skipped: 0, evaluated: 0 };
  let plugins: ReturnType<typeof getEnabledPlugins>;
  try {
    plugins = getEnabledPlugins();
  } catch (e: any) {
    log.warn(`读取已启用插件失败: ${e?.message || e}`);
    return res;
  }
  for (const p of plugins) {
    const manifest: any = p?.manifest;
    const jobs = manifest?.jobs;
    if (!manifest?.id || !Array.isArray(jobs) || jobs.length === 0) continue;
    const id = String(manifest.id);
    for (const job of jobs) {
      const method = typeof job?.method === "string" ? job.method : "";
      const expr = typeof job?.cron === "string" ? job.cron : "";
      if (!method || !expr) continue;
      let spec = null as ReturnType<typeof parseCron>;
      try {
        spec = parseCron(expr);
      } catch {
        spec = null;
      }
      if (!spec) {
        log.warn(`[${id}.${method}] cron 表达式非法,已跳过: ${expr}`);
        continue;
      }
      res.evaluated++;
      try {
        const last = getJobCursor(id, method);
        // 首次观察 / 时钟回拨:只登记基线游标,不补跑历史匹配点
        if (!last || last > now) {
          setJobCursor(id, method, now);
          continue;
        }
        const due = hasCronMatchBetween(spec, last, now);
        setJobCursor(id, method, now);
        if (!due) continue;
        const r = runPluginJob(id, method, {});
        if (r.started) {
          res.fired++;
          log.info(`[${id}.${method}] cron="${expr}" 到点,已启动任务`);
        } else {
          res.skipped++;
          log.warn(
            `[${id}.${method}] cron="${expr}" 到点但跳过: ${r.alreadyRunning ? "同插件已有任务在运行" : "插件未启用或方法未实现"}`,
          );
        }
      } catch (e: any) {
        log.warn(`[${id}.${method}] 定时触发异常(已忽略): ${e?.message || e}`);
      }
    }
  }
  return res;
}

let firstTimer: ReturnType<typeof setTimeout> | null = null;
let intervalTimer: ReturnType<typeof setInterval> | null = null;

/** 启动调度器(幂等;tickMs/initialDelayMs 可覆盖,供测试)。 */
export function startPluginJobScheduler(opts: { tickMs?: number; initialDelayMs?: number } = {}): void {
  if (firstTimer || intervalTimer) return;
  const rawTick = Number(opts.tickMs);
  const tickMs = Number.isFinite(rawTick) && rawTick > 0 ? Math.max(10, rawTick) : JOB_TICK_MS;
  const rawDelay = Number(opts.initialDelayMs);
  const delay = Number.isFinite(rawDelay) ? Math.max(0, rawDelay) : JOB_FIRST_TICK_DELAY_MS;
  const tick = () => {
    try {
      runPluginJobSchedulerTick();
    } catch (e: any) {
      log.warn(`tick 异常(已忽略): ${e?.message || e}`);
    }
  };
  firstTimer = setTimeout(() => {
    firstTimer = null;
    tick();
    intervalTimer = setInterval(tick, tickMs);
    try {
      (intervalTimer as any).unref?.();
    } catch {
      /* ignore */
    }
  }, delay);
  try {
    (firstTimer as any).unref?.();
  } catch {
    /* ignore */
  }
  log.info(`插件 cron 定时调度器已启动(首轮延迟 ${Math.round(delay / 1000)}s,间隔 ${Math.round(tickMs / 1000)}s)`);
}

/** 停止调度器(测试/优雅关闭用)。 */
export function stopPluginJobScheduler(): void {
  if (firstTimer) {
    clearTimeout(firstTimer);
    firstTimer = null;
  }
  if (intervalTimer) {
    clearInterval(intervalTimer);
    intervalTimer = null;
  }
}
