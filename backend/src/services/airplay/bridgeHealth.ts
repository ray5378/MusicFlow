/** 桥侧缓冲水位（主进程共享单例）。
 *
 *  来源：airplay 子进程每 2s 推送一条 `bridgeStats` 事件。为什么不走 RPC：
 *  `airplaySupervisor.rpc("bridgeStatus")` 会因 supervisor.running 与真实子进程状态
 *  不同步而误报「子进程未运行」（240 2026-11-19 实测：桥 tick 一直在打、音频一直在播，
 *  RPC 却全拒）。
 *
 *  消费方：streamEngine 低缓冲自愈。inQueueMs 是设备侧真实缓冲（正常 5000~6000、
 *  被追发抽干时 0~175），sendspin 侧算不出 —— `depthMs` 含 30s 未投递量、
 *  `queuedMs` 健康时本就小，两者都已证伪。
 */
export interface BridgeHealthRow {
  inQueueMs: number;
  /** [S8 复核④]如实命名:入向 ring 积压(ms,同 inQueueMs 口径)—— sendspin 逐设备
   *  投递窗口(ceil = max(now+2s, now+backlog+500ms))的数据源。 */
  backlogMs: number;
  /** [方案A 2026-11-26]设备侧「已收未播」时长(ms),= bridgeSession tick 的 `deltaUs/1000`
   *  (见 bridgeSession 顶部 §10.5:`deltaUs` 才是「设备提前拿到多久的音频」)。
   *  `backlogMs` 只覆盖「尚未写进 RAOP 的垫子」,不含已发出但设备还没播完的那段;
   *  两者相加才是「泵一停投,桥还能撑多久」的完整口径 —— 曲末续静音量的判据用它。 */
  deviceLeadMs: number;
  at: number;
}

const rows = new Map<string, BridgeHealthRow>();

/** 2026-12-02:桥设备可用性（webhook 通知状态机的数据源）。
 *  与水位同源（airplay 子进程每 2s 的 bridgeStats 事件），不依赖 RPC。 */
export interface BridgeAvailabilityRow {
  availability: "ok" | "unavailable";
  unavailableSinceMs: number;
  recoveredAtMs: number;
  healthyForMs: number;
  consecutiveRebuildFailures: number;
  at: number;
}
interface AvailabilityStore {
  record(deviceId: string, row: Omit<BridgeAvailabilityRow, "at">): void;
  all(): Record<string, BridgeAvailabilityRow>;
  reset(): void;
}
const AKEY = "__mf_bridgeAvailability_v1";
const availRows = new Map<string, BridgeAvailabilityRow>();
const existingAvail = (globalThis as unknown as Record<string, AvailabilityStore | undefined>)[AKEY];
export const bridgeAvailability: AvailabilityStore = existingAvail ?? {
  record(deviceId: string, row: Omit<BridgeAvailabilityRow, "at">): void {
    availRows.set(deviceId, { ...row, at: Date.now() });
  },
  all(): Record<string, BridgeAvailabilityRow> {
    const out: Record<string, BridgeAvailabilityRow> = {};
    for (const [id, v] of availRows.entries()) out[id] = { ...v };
    return out;
  },
  reset(): void { availRows.clear(); },
};
(globalThis as unknown as Record<string, AvailabilityStore>)[AKEY] = bridgeAvailability;

/** 超过该时长未更新视为陈旧（tick 2s 一次，给 3 个周期余量）。 */
const STALE_MS = 6_000;

/** 注意：必须挂 globalThis —— tsc 的 ESM 解析在 supervisor 与 streamEngine 之间
 *  曾出现同一模块被加载成两个实例（240 实测：supervisor 收到 inQueue=5525，
 *  streamEngine 读到的 min() 恒为 Infinity）。挂全局对象是唯一可靠的跨模块共享。 */
const GKEY = "__mf_bridgeHealth_v1";
type Health = {
  record(deviceId: string, inQueueMs: number, backlogMs?: number, deviceLeadMs?: number): void;
  min(): number;
  /** [S8 任务 2]全部有效设备的积压快照(key=deviceId)—— 转发 sendspin 用。 */
  backlogs(): Record<string, number>;
  /** [方案A 2026-11-26]全部有效设备的「已收未播」快照(key=deviceId)—— 与 backlogs
   *  同链上行,泵侧据此算「桥链路真实余量」。 */
  deviceLeads(): Record<string, number>;
  /** [2026-12-02 在线判据] 仍在投流的设备快照:maxAgeMs 内有 tick,且设备侧仍有
   *  待播内容(inQueueMs>0 或 deviceLeadMs>0)。用于前端「在线」兜底 ——
   *  不能用 bridgeAvailability:那个状态机对 timing-capable=none 的设备会因
   *  NTP 探测失败误判 unavailable(240 GGMM 实测:正在出声却报不可用)。 */
  aliveIds(maxAgeMs: number): Record<string, boolean>;
  reset(): void;
};
const existing = (globalThis as unknown as Record<string, Health | undefined>)[GKEY];
export const bridgeHealth: Health = existing ?? {
  record(deviceId: string, inQueueMs: number, backlogMs?: number, deviceLeadMs?: number): void {
    if (!Number.isFinite(inQueueMs)) return;
    const prev = rows.get(deviceId);
    rows.set(deviceId, {
      inQueueMs,
      backlogMs: Number.isFinite(backlogMs) ? (backlogMs as number) : (prev?.backlogMs ?? 0),
      deviceLeadMs: Number.isFinite(deviceLeadMs)
        ? (deviceLeadMs as number)
        : (prev?.deviceLeadMs ?? 0),
      at: Date.now(),
    });
  },

  /** 最薄那座桥的缓冲（ms）；无有效条目返回 Infinity（判据不成立）。 */
  min(): number {
    const now = Date.now();
    let m = Number.POSITIVE_INFINITY;
    for (const v of rows.values()) {
      if (now - v.at > STALE_MS) continue;
      if (v.inQueueMs < m) m = v.inQueueMs;
    }
    return m;
  },

  backlogs(): Record<string, number> {
    const now = Date.now();
    const out: Record<string, number> = {};
    for (const [id, v] of rows.entries()) {
      if (now - v.at > STALE_MS) continue;
      out[id] = v.backlogMs;
    }
    return out;
  },

  deviceLeads(): Record<string, number> {
    const now = Date.now();
    const out: Record<string, number> = {};
    for (const [id, v] of rows.entries()) {
      if (now - v.at > STALE_MS) continue;
      out[id] = v.deviceLeadMs;
    }
    return out;
  },

  aliveIds(maxAgeMs: number): Record<string, boolean> {
    const now = Date.now();
    const out: Record<string, boolean> = {};
    for (const [id, v] of rows.entries()) {
      if (now - v.at > maxAgeMs) continue;
      // 只有「设备侧还有待播内容」才算真的在投流;断连/断电时两者都会归 0。
      if (v.inQueueMs <= 0 && v.deviceLeadMs <= 0) continue;
      out[id] = true;
      out[id.toUpperCase()] = true;
    }
    return out;
  },

  reset(): void {
    rows.clear();
  },
};
(globalThis as unknown as Record<string, Health>)[GKEY] = bridgeHealth;

// ==================== 设备链路可用性（webhook 通知独立条件 D）====================
//
// 与桥侧可用性（连续重建失败 / 数据面 60s 无健康发送 / none 探活判死）**并列且独立**：
// 它不依赖 airplay 子进程的 bridgeStats（设备可能根本没有桥会话），而是由主进程直接
// 对「正在播放的组内 AirPlay 成员」的 RTSP 端口做 TCP 探活。
//
// 覆盖的故障面（240 GGMM 2026-12-02 实证）：设备网络层在线（ping 通、mDNS 仍应答），
// 但 5000/7000 等 AirPlay 服务端口全部关闭 → 桥永远建不起来 → 每首歌 D7 跳过。
// 此时桥侧三条判据一条都不会触发，必须由本条独立触发。
//
// 判据：连续失败 ≥3 次且首次失败至今 ≥60s ⇒ unavailable；
//       连续成功 ≥2 次且稳定 60s ⇒ recovered。发送前仍由通知层 ping 闸过滤「用户主动关机」。

import { connect as tcpConnect } from "node:net";
import { createLogger } from "../../utils/logger.js";

const linkLog = createLogger("airplay-link");

/** 链路探活节拍（ms）。 */
export const LINK_PROBE_INTERVAL_MS = 30_000;
/** 单次 TCP 连接超时（ms）。 */
export const LINK_PROBE_TIMEOUT_MS = 2_000;
/** 判不可用所需连续失败次数。 */
export const LINK_PROBE_FAIL_THRESHOLD = 3;
/** 首次失败到判不可用的最短时长（ms）—— 过滤单次网络抖动。 */
export const LINK_PROBE_MIN_DOWN_MS = 60_000;
/** 判恢复所需连续成功次数。 */
export const LINK_PROBE_RECOVER_SUCCESSES = 2;
/** 恢复后需持续健康多久才发恢复通知（ms）。 */
export const LINK_PROBE_RECOVER_STABLE_MS = 60_000;
/** 设备离开播放组后，多久清理其链路状态（ms）—— 避免停播后仍持续提醒。 */
export const LINK_PROBE_FORGET_IDLE_MS = 5 * 60_000;

/** 探活目标：正在播放的组内 AirPlay 成员。 */
export interface AirplayLinkTarget {
  deviceId: string;
  host: string;
  port: number;
}

/** 单设备链路状态机（纯数据，便于单测）。 */
export interface LinkAvailabilityState {
  consecutiveFailures: number;
  firstFailureAtMs: number;
  consecutiveSuccesses: number;
  healthySinceMs: number;
  unavailableSinceMs: number;
  recoveredAtMs: number;
  lastEventAtMs: number;
}

export const EMPTY_LINK_STATE: LinkAvailabilityState = {
  consecutiveFailures: 0,
  firstFailureAtMs: 0,
  consecutiveSuccesses: 0,
  healthySinceMs: 0,
  unavailableSinceMs: 0,
  recoveredAtMs: 0,
  lastEventAtMs: 0,
};

/** 推进一次探活/建桥失败事件（纯函数）。 */
export function applyLinkProbeEvent(
  prev: LinkAvailabilityState,
  ev: { ok: boolean; nowMs: number },
): LinkAvailabilityState {
  if (!ev.ok) {
    const first = prev.firstFailureAtMs > 0 ? prev.firstFailureAtMs : ev.nowMs;
    const failures = prev.consecutiveFailures + 1;
    const shouldDown =
      failures >= LINK_PROBE_FAIL_THRESHOLD && ev.nowMs - first >= LINK_PROBE_MIN_DOWN_MS;
    return {
      consecutiveFailures: failures,
      firstFailureAtMs: first,
      consecutiveSuccesses: 0,
      healthySinceMs: 0,
      unavailableSinceMs: prev.unavailableSinceMs > 0
        ? prev.unavailableSinceMs
        : (shouldDown ? ev.nowMs : 0),
      recoveredAtMs: 0,
      lastEventAtMs: ev.nowMs,
    };
  }
  if (prev.unavailableSinceMs > 0) {
    const successes = prev.consecutiveSuccesses + 1;
    let healthySince = prev.healthySinceMs;
    if (successes >= LINK_PROBE_RECOVER_SUCCESSES && healthySince === 0) healthySince = ev.nowMs;
    if (healthySince > 0 && ev.nowMs - healthySince >= LINK_PROBE_RECOVER_STABLE_MS) {
      return {
        consecutiveFailures: 0,
        firstFailureAtMs: 0,
        consecutiveSuccesses: 0,
        healthySinceMs: 0,
        unavailableSinceMs: 0,
        recoveredAtMs: ev.nowMs,
        lastEventAtMs: ev.nowMs,
      };
    }
    return {
      consecutiveFailures: 0,
      firstFailureAtMs: 0,
      consecutiveSuccesses: successes,
      healthySinceMs: healthySince,
      unavailableSinceMs: prev.unavailableSinceMs,
      recoveredAtMs: 0,
      lastEventAtMs: ev.nowMs,
    };
  }
  return {
    ...prev,
    consecutiveFailures: 0,
    firstFailureAtMs: 0,
    consecutiveSuccesses: 0,
    healthySinceMs: 0,
    lastEventAtMs: ev.nowMs,
  };
}

/** 状态 → 通知行（与 BridgeAvailabilityRow 兼容）。 */
export function linkStateToRow(
  s: LinkAvailabilityState,
  nowMs: number,
): Omit<BridgeAvailabilityRow, "at"> & { consecutiveProbeFailures: number } {
  return {
    availability: s.unavailableSinceMs > 0 ? "unavailable" : "ok",
    unavailableSinceMs: s.unavailableSinceMs,
    recoveredAtMs: s.recoveredAtMs,
    // 恢复判据本身已要求稳定 60s，通知层再要求 healthyForMs≥60s —— 这里直接给出终值。
    healthyForMs: s.recoveredAtMs > 0
      ? LINK_PROBE_RECOVER_STABLE_MS
      : (s.healthySinceMs > 0 ? Math.max(0, nowMs - s.healthySinceMs) : 0),
    consecutiveRebuildFailures: 0,
    consecutiveProbeFailures: s.consecutiveFailures,
  };
}

interface LinkStore {
  note(deviceId: string, ok: boolean, nowMs?: number): void;
  all(): Record<string, BridgeAvailabilityRow>;
  state(deviceId: string): LinkAvailabilityState | undefined;
  ids(): string[];
  forget(deviceId: string): void;
  reset(): void;
}

const LKEY = "__mf_airplayLinkAvailability_v1";
const linkStates = new Map<string, LinkAvailabilityState>();
const existingLink = (globalThis as unknown as Record<string, LinkStore | undefined>)[LKEY];
export const airplayLinkAvailability: LinkStore = existingLink ?? {
  note(deviceId: string, ok: boolean, nowMs: number = Date.now()): void {
    const prev = linkStates.get(deviceId) ?? EMPTY_LINK_STATE;
    const next = applyLinkProbeEvent(prev, { ok, nowMs });
    linkStates.set(deviceId, next);
    const wasDown = prev.unavailableSinceMs > 0;
    const isDown = next.unavailableSinceMs > 0;
    if (!wasDown && isDown) {
      linkLog.warn(`[link] device=${deviceId} 服务不可达(连续失败 ${next.consecutiveFailures} 次) ⇒ unavailable`);
    } else if (wasDown && !isDown && next.recoveredAtMs > 0) {
      linkLog.info(`[link] device=${deviceId} 服务恢复 ⇒ recovered`);
    }
  },
  all(): Record<string, BridgeAvailabilityRow> {
    const now = Date.now();
    const out: Record<string, BridgeAvailabilityRow> = {};
    for (const [id, s] of linkStates.entries()) out[id] = { ...linkStateToRow(s, now), at: s.lastEventAtMs };
    return out;
  },
  state(deviceId: string): LinkAvailabilityState | undefined {
    return linkStates.get(deviceId);
  },
  ids(): string[] {
    return Array.from(linkStates.keys());
  },
  forget(deviceId: string): void {
    linkStates.delete(deviceId);
  },
  reset(): void {
    linkStates.clear();
  },
};
(globalThis as unknown as Record<string, LinkStore>)[LKEY] = airplayLinkAvailability;

/** 合并两份可用性快照（桥侧与链路侧并列）：任一侧 unavailable 即不可用；
 *  不可用起点取最早、恢复时刻取最晚，避免两侧互相覆盖。 */
export function mergeAvailabilityRows(
  primary: Record<string, BridgeAvailabilityRow>,
  secondary: Record<string, BridgeAvailabilityRow>,
): Record<string, BridgeAvailabilityRow> {
  const out: Record<string, BridgeAvailabilityRow> = {};
  const ids = new Set([...Object.keys(primary), ...Object.keys(secondary)]);
  for (const id of ids) {
    const a = primary[id];
    const b = secondary[id];
    if (!a) { out[id] = b; continue; }
    if (!b) { out[id] = a; continue; }
    const down = a.availability === "unavailable" || b.availability === "unavailable";
    if (down) {
      const since = [a.unavailableSinceMs, b.unavailableSinceMs].filter((x) => x > 0);
      out[id] = {
        availability: "unavailable",
        unavailableSinceMs: since.length > 0 ? Math.min(...since) : Math.min(a.at, b.at),
        recoveredAtMs: 0,
        healthyForMs: 0,
        consecutiveRebuildFailures: Math.max(a.consecutiveRebuildFailures, b.consecutiveRebuildFailures),
        at: Math.max(a.at, b.at),
      };
    } else {
      out[id] = {
        availability: "ok",
        unavailableSinceMs: 0,
        recoveredAtMs: Math.max(a.recoveredAtMs, b.recoveredAtMs),
        healthyForMs: Math.max(a.healthyForMs, b.healthyForMs),
        consecutiveRebuildFailures: Math.max(a.consecutiveRebuildFailures, b.consecutiveRebuildFailures),
        at: Math.max(a.at, b.at),
      };
    }
  }
  return out;
}

/** 单次 TCP 探活（连上即算可达，立即销毁，不发任何应用层字节）。 */
export function probeTcpReachable(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const sock = tcpConnect({ host, port });
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
  });
}

let linkTimer: NodeJS.Timeout | null = null;
let linkTicking = false;

/** 启动链路探活（幂等）。devices 由装配层提供，本模块不引用 group/airplay 业务模块。 */
export function startAirplayLinkProbe(opts: {
  devices: () => AirplayLinkTarget[];
  /** 已有活桥（10s 内有 tick 且设备仍有余量）的设备直接算健康，不再开 socket。 */
  isHealthy?: (deviceId: string) => boolean;
  intervalMs?: number;
  timeoutMs?: number;
}): void {
  if (linkTimer !== null) return;
  const interval = opts.intervalMs ?? LINK_PROBE_INTERVAL_MS;
  const timeout = opts.timeoutMs ?? LINK_PROBE_TIMEOUT_MS;
  const tick = async (): Promise<void> => {
    if (linkTicking) return;
    linkTicking = true;
    try {
      const targets = opts.devices();
      const seen = new Set<string>();
      for (const t of targets) {
        if (!t.host || !t.port) continue;
        seen.add(t.deviceId);
        const ok = opts.isHealthy?.(t.deviceId) === true ||
          await probeTcpReachable(t.host, t.port, timeout);
        airplayLinkAvailability.note(t.deviceId, ok, Date.now());
      }
      // 设备已不在任何在播组：闲置超时后清理，避免停播后仍每 10 分钟提醒。
      const now = Date.now();
      for (const id of airplayLinkAvailability.ids()) {
        if (seen.has(id)) continue;
        const st = airplayLinkAvailability.state(id);
        if (st && now - st.lastEventAtMs >= LINK_PROBE_FORGET_IDLE_MS) {
          airplayLinkAvailability.forget(id);
        }
      }
    } catch (e) {
      linkLog.warn(`[link] 探活轮次失败: ${(e as Error)?.message || e}`);
    } finally {
      linkTicking = false;
    }
  };
  void tick();
  linkTimer = setInterval(() => { void tick(); }, interval);
  linkTimer.unref?.();
  linkLog.info(`[link] 链路探活已启动(interval=${interval}ms, timeout=${timeout}ms)`);
}

export function stopAirplayLinkProbe(): void {
  if (linkTimer !== null) {
    clearInterval(linkTimer);
    linkTimer = null;
  }
}
