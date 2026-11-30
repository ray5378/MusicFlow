/** 加压信号总线（**sendspin 子进程内**，挂 globalThis）。
 *
 *  为什么不用 `SendspinServer.requestPaceBump`：240 实测同一版代码下，15 次指令里
 *  5 次成功、14 次报 `srv?.requestPaceBump is not a function` —— `getServer()` 在
 *  不同时机返回的对象不一致（server 会重建），实例方法不可靠。
 *
 *  写入方：childMain 收到主进程转发的 `paceBump` 指令。
 *  读取方：streamEngine 每拍取走并清零，把 pacing 墙钟基准前提对应毫秒。
 */
const GKEY = "__mf_paceBumpBus_v1";

// 2026-11-30 17:51:52 事故：pending 长期只增不减，一次 approve 放出 120s，
// 泵把内容锚点整段前移，直连设备 sync_task 连续 Lost sync、停读 9.8s。
// 因此积压封顶 2s、单次放行封顶 1s；超出部分直接丢弃（过期请求不再有意义）。
const MAX_PENDING_MS = 2_000;
const MAX_APPROVED_PER_APPROVE_MS = 1_000;

type Bus = { pendingMs: number; approvedMs: number; pendingDeficitMs: number; catchupMs: number };

function bus(): Bus {
  const g = globalThis as unknown as Record<string, Bus | undefined>;
  let b = g[GKEY];
  if (!b) {
    b = { pendingMs: 0, approvedMs: 0, pendingDeficitMs: 0, catchupMs: 0 };
    g[GKEY] = b;
  }
  return b;
}

export const paceBumpBus = {
  /** @param deficitMs 桥侧算出的「离目标水位还差多少」(≈ 目标 − inQueue)。
   *  只对 bulk 建缓冲有意义（泵加速用它推导不了量），由投递侧在 reject 分支取走。 */
  add(ms: number, deficitMs = 0): void {
    if (!Number.isFinite(ms) || ms <= 0) return;
    const b = bus();
    b.pendingMs = Math.min(b.pendingMs + Math.round(ms), MAX_PENDING_MS);
    const d = Number(deficitMs);
    if (Number.isFinite(d) && d > 0) {
      b.pendingDeficitMs = Math.max(b.pendingDeficitMs || 0, Math.round(d));
    }
  },

  /** 只看不取（投递侧判断是否需要补时用）。 */
  peek(): number {
    return bus().pendingMs;
  },

  /** 投递侧判定「该补」：把待审量转入待执行槽。 */
  approve(): void {
    const b = bus();
    if (b.pendingMs > 0) {
      b.approvedMs += Math.min(b.pendingMs, MAX_APPROVED_PER_APPROVE_MS);
      b.pendingMs = 0;
    }
    b.pendingDeficitMs = 0;
  },

  /** 桥侧报的缺口（ms）：0 = 未提供。 */
  peekDeficit(): number {
    return bus().pendingDeficitMs || 0;
  },

  /** 投递侧判定「不该补」：丢弃待审量，返回丢弃了多少。 */
  reject(): number {
    const b = bus();
    const v = b.pendingMs;
    b.pendingMs = 0;
    b.pendingDeficitMs = 0;
    return v;
  },

  /** 泵取走**已批准**的加压量（未经 approve 的请求不会被执行）。 */
  takeApproved(): number {
    const b = bus();
    const v = b.approvedMs;
    b.approvedMs = 0;
    return v;
  },

  /**
   * 停读恢复后的“限速追赶”额度（2026-11-30 18:46：设备连续停读 8.6s/9.6s，
   * 恢复后泵只按实时产出，8s 设备缓冲补不回来）。与 bump 不同：不搬锚点，
   * 只是让泵在后续若干拍里多产出，按 PACE_CATCHUP_STEP_MS 逐步释放。
   */
  requestCatchup(ms: number): void {
    if (!Number.isFinite(ms) || ms <= 0) return;
    const b = bus();
    b.catchupMs = Math.min(b.catchupMs + Math.round(ms), 8_000);
  },

  /** 泵每拍取走一小步（用于加速产出），返回本次释放的毫秒数。 */
  takeCatchup(maxMs: number): number {
    const b = bus();
    const v = Math.min(b.catchupMs, Math.max(0, Math.round(maxMs)));
    b.catchupMs -= v;
    return v;
  },

  peekCatchup(): number {
    return bus().catchupMs;
  },

  reset(): void {
    const b = bus();
    b.pendingMs = 0;
    b.approvedMs = 0;
    b.pendingDeficitMs = 0;
    b.catchupMs = 0;
  },
};
