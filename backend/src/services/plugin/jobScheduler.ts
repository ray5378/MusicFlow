// ==================== 插件定时任务调度器(P2-1) ====================
//
// 两路来源,共用同一套 tick / 游标表 / runPluginJob 通道,但语义互相独立:
//   1. 静态 job:manifest.jobs: [{ method, cron }](插件作者写死在清单里,用户不可配);
//      cron 为标准 5 段表达式(服务器本地时区,分钟粒度)。
//   2. 配置驱动 cron(2026-12-29 新增):读取已启用插件 config 里的
//      syncCronEnabled(开关)/ syncCronExpr(cron 表达式),到点触发 runDailyJob。
//      **这是插件自己的定时,与全局设置的「每日定时任务」(daily_recommend_enabled /
//      daily_recommend_time + 插件 scheduleEnabled)完全独立**:不受全局总开关/时刻
//      影响,开关也不替代 scheduleEnabled;配置保存时由 configHooks 校验表达式。
//
// 通用语义:
//   - 每 60s tick 一次(启动后延迟 15s 首轮),只遍历「已启用插件」;
//   - 每个 (插件,方法) 在 plugin_job_state 持久化 last_fired_at 游标:
//       (游标, now] 区间内跨过至少一个 cron 匹配分钟点 → 触发一次;
//       跨过多个(停机/休眠)→ 只补跑一次;首次观察(无记录)只登记基线不触发;
//   - 到点统一调用 runPluginJob(pluginId, method, {}),复用其同插件串行锁、
//     任务落库(plugin_task_runs)、WS 进度、失败自动重试、熔断与全局 FIFO 批量子进程;
//   - 触发时同插件已有任务在跑 → 跳过本次(warn 日志,不排队堆积,不写任务表);
//   - 游标每轮 tick 都前移到 now(无论是否命中),保证每分钟槽位只判定一次。
//   - manifest.jobs[].method 禁止 runDailyJob(由每日定时同步统一调度);
//     配置驱动 cron 固定触发 runDailyJob,游标键 (pluginId, "runDailyJob") 不会与静态 job 冲突。
//     配置 cron 关闭开关/表达式为空或非法时清掉游标:重新开启后首轮只登记基线,不补跑关闭期间的点。

import { getEnabledPlugins, getPluginConfig } from "../../plugins/registry.js";
import { parseCron, hasCronMatchBetween, type CronSpec } from "../../utils/cron.js";
import { runPluginJob } from "./jobRunner.js";
import { getJobCursor, setJobCursor, clearJobCursor } from "./jobStateStore.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("PLUGIN-JOB-SCHEDULER");

/** 配置驱动 cron 的固定配置键与触发方法(通用约定,见 docs/PLUGIN_DEV.md)。 */
export const CONFIG_CRON_ENABLED_KEY = "syncCronEnabled";
export const CONFIG_CRON_EXPR_KEY = "syncCronExpr";
export const CONFIG_CRON_METHOD = "runDailyJob";

/** 默认 tick 间隔(60s)与首轮延迟(15s,给插件加载/DB 留时间)。 */
export const JOB_TICK_MS = 60_000;
export const JOB_FIRST_TICK_DELAY_MS = 15_000;

export interface PluginJobTickResult {
  /** 本轮实际启动的任务数 */
  fired: number;
  /** 到点但因同插件忙/插件不可用而跳过的数量 */
  skipped: number;
  /** 本轮评估的 (插件,job) / (插件,配置 cron) 数量 */
  evaluated: number;
}

/** 触发一个到点的定时任务并记录结果(两路来源共用)。 */
function fireDueJob(
  id: string,
  method: string,
  label: string,
  res: PluginJobTickResult,
): void {
  const r = runPluginJob(id, method, {});
  if (r.started) {
    res.fired++;
    log.info(`[${id}.${method}] ${label} 到点,已启动任务`);
  } else {
    res.skipped++;
    log.warn(
      `[${id}.${method}] ${label} 到点但跳过: ${r.alreadyRunning ? "同插件已有任务在运行" : "插件未启用或方法未实现"}`,
    );
  }
}

/**
 * 配置驱动 cron:读插件 config 的 syncCronEnabled / syncCronExpr,
 * 到点调用 runDailyJob。与全局每日定时任务(daily_recommend_enabled /
 * daily_recommend_time / scheduleEnabled)完全独立,互不门控。
 * 未声明这两个配置键的插件直接跳过(零 DB 查询开销)。
 */
function evaluateConfigCron(id: string, now: number, res: PluginJobTickResult): void {
  let cfg: Record<string, any> | null = null;
  try {
    cfg = getPluginConfig(id);
  } catch {
    cfg = null;
  }
  if (!cfg || typeof cfg !== "object") return;
  const hasCronConfig =
    Object.prototype.hasOwnProperty.call(cfg, CONFIG_CRON_ENABLED_KEY) ||
    Object.prototype.hasOwnProperty.call(cfg, CONFIG_CRON_EXPR_KEY);
  if (!hasCronConfig) return;

  const enabled = cfg[CONFIG_CRON_ENABLED_KEY] === true;
  const rawExpr = cfg[CONFIG_CRON_EXPR_KEY];
  const expr = typeof rawExpr === "string" ? rawExpr.trim() : "";

  // 关闭开关:丢弃游标(重启后首轮只登记基线,不补跑关闭期间的匹配点)
  if (!enabled) {
    if (getJobCursor(id, CONFIG_CRON_METHOD) !== 0) clearJobCursor(id, CONFIG_CRON_METHOD);
    return;
  }
  if (!expr) {
    log.warn(`[${id}] 已开启自定义 cron 定时同步但未填写 ${CONFIG_CRON_EXPR_KEY},已跳过`);
    if (getJobCursor(id, CONFIG_CRON_METHOD) !== 0) clearJobCursor(id, CONFIG_CRON_METHOD);
    return;
  }
  let spec: CronSpec | null = parseCron(expr);
  if (!spec) {
    log.warn(`[${id}] ${CONFIG_CRON_EXPR_KEY} 非法,已跳过: ${expr}`);
    if (getJobCursor(id, CONFIG_CRON_METHOD) !== 0) clearJobCursor(id, CONFIG_CRON_METHOD);
    return;
  }
  res.evaluated++;
  try {
    const last = getJobCursor(id, CONFIG_CRON_METHOD);
    // 首次观察 / 时钟回拨:只登记基线游标,不补跑历史匹配点
    if (!last || last > now) {
      setJobCursor(id, CONFIG_CRON_METHOD, now);
      return;
    }
    const due = hasCronMatchBetween(spec, last, now);
    setJobCursor(id, CONFIG_CRON_METHOD, now);
    if (!due) return;
    fireDueJob(id, CONFIG_CRON_METHOD, `自定义 cron="${expr}"(独立于全局每日定时任务)`, res);
  } catch (e: any) {
    log.warn(`[${id}.${CONFIG_CRON_METHOD}] 自定义 cron 定时触发异常(已忽略): ${e?.message || e}`);
  }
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
    if (!manifest?.id) continue;
    const id = String(manifest.id);
    // ① 静态 job:manifest.jobs
    const jobs = manifest?.jobs;
    if (Array.isArray(jobs) && jobs.length > 0) {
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
          fireDueJob(id, method, `cron="${expr}"`, res);
        } catch (e: any) {
          log.warn(`[${id}.${method}] 定时触发异常(已忽略): ${e?.message || e}`);
        }
      }
    }
    // ② 配置驱动 cron:config.syncCronEnabled / syncCronExpr → runDailyJob
    evaluateConfigCron(id, now, res);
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
