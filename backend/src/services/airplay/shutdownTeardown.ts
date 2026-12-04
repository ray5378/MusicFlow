// ==================== 优雅关停:逐个等 TEARDOWN 回执(2026-12-04) ====================
//
// 背景(GGMM 240A64FED051 实证):退出时只发 stop 就很快 process.exit,设备侧没等到
// 完整的 RTSP TEARDOWN 回执;iEAST/HiVi 能自愈,GGMM 固件脆 —— TCP 被硬断(RST)后
// AirPlay 守护进程挂掉,只留下 mDNS 残留广告(TCP 5000 拒连,DLNA 还活着)。
//
// 这里提供关停用的**带预算并行等回执**编排:
//   - 所有桥会话并行发 TEARDOWN(bridgeStop RPC 内部会 await 设备回 200/403);
//   - 每台设备独立上限(默认 3s,覆盖 RAOP 的 RTSP_CLEANUP_TIMEOUT_MS=2.5s);
//   - 全局总预算(默认 6s),到点即返回并把未完成的标 skipped —— 绝不无限挂住退出;
//   - 任何单台失败/异常都不影响其它台,也不抛出。
// 开关:MF_SHUTDOWN_TEARDOWN=0 跳过;阈值可用 env 覆盖。
export interface ShutdownTeardownTarget {
  deviceId: string;
  token?: string;
}

export interface ShutdownTeardownBudget {
  enabled: boolean;
  /** 单台设备等待回执上限。 */
  perDeviceMs: number;
  /** 全部设备的总等待上限。 */
  totalMs: number;
}

export interface ShutdownTeardownOutcome {
  deviceId: string;
  ok: boolean;
  /** 未在总预算内完成。 */
  skipped?: boolean;
  /** 失败/超时原因。 */
  error?: string;
  /** 单台耗时(ms)。 */
  ms: number;
}

export type ShutdownTeardownStopFn = (target: ShutdownTeardownTarget) => Promise<unknown>;

function envInt(v: string | undefined, dflt: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 从环境变量解析预算(纯函数,便于单测)。 */
export function shutdownTeardownBudgetFromEnv(
  env: Record<string, string | undefined> = process.env,
): ShutdownTeardownBudget {
  return {
    enabled: String(env.MF_SHUTDOWN_TEARDOWN ?? "1") !== "0",
    perDeviceMs: envInt(env.MF_SHUTDOWN_TEARDOWN_PER_DEVICE_MS, 3_000, 500, 10_000),
    totalMs: envInt(env.MF_SHUTDOWN_TEARDOWN_TOTAL_MS, 6_000, 1_000, 20_000),
  };
}

function errText(e: unknown): string {
  return (e as Error)?.message || String(e);
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout ${ms}ms`)), ms);
    t.unref?.();
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

/** 并行对每个目标执行 stopOne,并按单台/总预算回收结果。永不抛。
 *  - 单台超过 perDeviceMs ⇒ ok=false(error=timeout);
 *  - 全局超过 totalMs ⇒ 仍未完成的标 skipped、timedOut=true(后台 promise 不再等待);
 *  - 开关关闭或空列表 ⇒ 立即返回。 */
export async function teardownWithBudget(
  targets: readonly ShutdownTeardownTarget[],
  stopOne: ShutdownTeardownStopFn,
  budget: ShutdownTeardownBudget,
  now: () => number = Date.now,
): Promise<{ outcomes: ShutdownTeardownOutcome[]; timedOut: boolean; elapsedMs: number }> {
  const started = now();
  if (!budget.enabled || targets.length === 0) {
    return { outcomes: [], timedOut: false, elapsedMs: now() - started };
  }
  const outcomes: ShutdownTeardownOutcome[] = [];
  const work = targets.map(async (t) => {
    const s = now();
    try {
      await withTimeout(Promise.resolve(stopOne(t)), budget.perDeviceMs);
      outcomes.push({ deviceId: t.deviceId, ok: true, ms: now() - s });
    } catch (e) {
      outcomes.push({ deviceId: t.deviceId, ok: false, error: errText(e), ms: now() - s });
    }
  });
  let timedOut = false;
  await Promise.race([
    Promise.allSettled(work).then(() => undefined),
    new Promise<void>((resolve) => {
      const t = setTimeout(() => { timedOut = true; resolve(); }, budget.totalMs);
      t.unref?.();
    }),
  ]);
  // 总预算先到:把还没交卷的标 skipped(保持入参顺序,便于日志/测试稳定)。
  const ordered: ShutdownTeardownOutcome[] = [];
  for (const t of targets) {
    const hit = outcomes.find((o) => o.deviceId === t.deviceId);
    if (hit) ordered.push(hit);
    else ordered.push({ deviceId: t.deviceId, ok: false, skipped: true, error: "total-budget", ms: now() - started });
  }
  return { outcomes: ordered, timedOut, elapsedMs: now() - started };
}
