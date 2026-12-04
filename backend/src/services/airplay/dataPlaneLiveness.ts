/**
 * 数据面活性判定(纯函数,2026-12-02)。
 *
 * 背景:GGMM(`240A64FED051`)案例证明「服务端发送健康 + RTSP OPTIONS 200」不等于
 * 设备在播放 —— 设备在线,但 RAOP 音频口(6000)已关,每个 RTP 包都被设备回
 * ICMP port unreachable。把音频 socket 置于连接态后,内核把该 ICMP 回填成
 * ECONNREFUSED,`RaopPlayer.audioSendErrors30s` 即可观测。
 *
 * 该信号与设备固件是否发 timing / 任何厂商差异无关,因此作为通用判据:
 * 30s 内 ≥3 次(默认)即判「会话数据面已死」→ 上层 TEARDOWN 并完整重握手。
 * 熔断/冷却沿用既有 liveness 机制,不在本函数内重复实现。
 */
export interface DataPlaneLivenessInput {
  /** 正在推流且无暂停/重连在飞。 */
  eligible: boolean;
  /** 近 30s 发送侧不可达(ICMP port unreachable 等)次数。 */
  sendErrors30s: number;
  /** 既有 liveness 熔断的冷却截止时刻(ms)。 */
  cooldownUntil: number;
  nowMs: number;
  /** 阈值,默认 3。 */
  threshold?: number;
}

export type DataPlaneLivenessAction = "none" | "rebuild";

export function dataPlaneLivenessAction(input: DataPlaneLivenessInput): DataPlaneLivenessAction {
  if (!input.eligible) return "none";
  if (input.nowMs < input.cooldownUntil) return "none";
  const threshold = input.threshold ?? 3;
  if (!Number.isFinite(input.sendErrors30s) || input.sendErrors30s < threshold) return "none";
  return "rebuild";
}


// ==================== 数据面持续不可达 ⇒ 自动重握手(2026-12-04) ====================
//
// 背景(GGMM 240A64FED051 实证):容器重启/设备重启后,桥可能仍复用旧 RAOP 会话,
// 设备换了音频口或旧会话占着端口 —— RTSP OPTIONS 200、SETUP/RECORD 也 200,但每个
// RTP 包都被 ICMP port unreachable 打回(ECONNREFUSED),服务端所有计数"健康"、实际
// 一个字节都没进设备。旧策略「保持会话延续、等端口恢复」在设备重启后永远不会自愈;
// 人工把设备移出/加回组(整条桥路由重建)立刻恢复。
//
// 为什么不在子进程原地重建会话:2026-12-03 曾把 SENDTO 失败升级为原地重建,GGMM
// 实测形成 ~14s 自持循环(重建抬组基准 → 重推音量 → 设备再次关闭音频口)。这里改为
// **主进程整路由重建**(bridgeLeave + bridgeJoin,等价人工摘/加),并加严格去抖:
//   - 近 30s 不可达 ≥3 次且**持续** ≥12s 才动手(单次 ICMP 抖动不动);
//   - 每设备冷却 120s;同一连续不可达期间最多 2 次,之后放弃等设备自愈/下一曲;
//   - 恢复(近 30s 归零)即重置计数与上限。
// 开关:MF_AIRPLAY_DATAPLANE_REHANDSHAKE=1 才启用(2026-12-04 起**默认关闭**);
//   原因:GGMM 这类老设备的音频口会**稳定回 ICMP port unreachable 但仍正常出声**
//   (用户 2026-12-04 实测确认),把它当"数据面已死"会每 ~25s 整路由重建一次,
//   形成重建风暴。默认关,确认设备真死(如 RTSP 也连不上)时再手动开启。
//   阈值/冷却/上限均可用 env 覆盖。
export interface DataPlaneRehandshakeState {
  /** 本次连续不可达起点(ms;0 = 当前未不可达)。 */
  downSinceMs: number;
  /** 本次连续不可达期间已重握手次数。 */
  attempts: number;
  /** 上次重握手时刻(ms;0 = 尚未做过)。 */
  lastAtMs: number;
  /** 已达上限并放弃(恢复后自动清)。 */
  gaveUp: boolean;
}

export interface DataPlaneRehandshakeConfig {
  enabled: boolean;
  /** 近 30s 不可达次数阈值。 */
  threshold: number;
  /** 需持续多久才动手。 */
  sustainMs: number;
  /** 两次重握手之间的最小间隔。 */
  cooldownMs: number;
  /** 同一连续不可达期间的最大次数。 */
  maxAttempts: number;
}

export type DataPlaneRehandshakeAction = "none" | "arm" | "rebuild" | "giveup";

export interface DataPlaneRehandshakeInput extends DataPlaneRehandshakeState, DataPlaneRehandshakeConfig {
  /** 近 30s 发送不可达次数(来自 RaopPlayer.audioSendErrors30s)。 */
  sendErrors30s: number;
  nowMs: number;
}

const DP_DEFAULT_THRESHOLD = 3;
const DP_DEFAULT_SUSTAIN_MS = 12_000;
const DP_DEFAULT_COOLDOWN_MS = 120_000;
const DP_DEFAULT_MAX_ATTEMPTS = 2;

function envInt(v: string | undefined, dflt: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 从环境变量解析配置(纯函数,便于单测;env 缺省读 process.env)。 */
export function dataPlaneRehandshakeConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): DataPlaneRehandshakeConfig {
  return {
    enabled: String(env.MF_AIRPLAY_DATAPLANE_REHANDSHAKE ?? "0") === "1",
    threshold: DP_DEFAULT_THRESHOLD,
    sustainMs: envInt(env.MF_AIRPLAY_DATAPLANE_REHANDSHAKE_MS, DP_DEFAULT_SUSTAIN_MS, 5_000, 120_000),
    cooldownMs: envInt(env.MF_AIRPLAY_DATAPLANE_REHANDSHAKE_COOLDOWN_MS, DP_DEFAULT_COOLDOWN_MS, 30_000, 900_000),
    maxAttempts: envInt(env.MF_AIRPLAY_DATAPLANE_REHANDSHAKE_MAX, DP_DEFAULT_MAX_ATTEMPTS, 1, 10),
  };
}

/** 纯状态机:给定上一次状态与本轮观测,返回下一状态与动作。
 *  - 未不可达(或开关关闭)⇒ 全量复位 + none;
 *  - 首次不可达 ⇒ arm(只记起点,不动手);
 *  - 持续未满 sustainMs ⇒ none;
 *  - 满 sustainMs 且冷却结束且未达上限 ⇒ rebuild(attempts+1,lastAt=now);
 *  - 达上限 ⇒ giveup(只返回一次,之后 gaveUp=true ⇒ none,直到恢复)。 */
export function nextDataPlaneRehandshake(
  input: DataPlaneRehandshakeInput,
): { state: DataPlaneRehandshakeState; action: DataPlaneRehandshakeAction } {
  const reset: DataPlaneRehandshakeState = { downSinceMs: 0, attempts: 0, lastAtMs: 0, gaveUp: false };
  const down = input.enabled
    && Number.isFinite(input.sendErrors30s)
    && input.sendErrors30s >= input.threshold;
  if (!down) return { state: reset, action: "none" };

  const downSinceMs = input.downSinceMs > 0 ? input.downSinceMs : input.nowMs;
  const base: DataPlaneRehandshakeState = {
    downSinceMs,
    attempts: input.attempts,
    lastAtMs: input.lastAtMs,
    gaveUp: input.gaveUp,
  };
  if (base.gaveUp) return { state: base, action: "none" };
  if (input.nowMs - downSinceMs < input.sustainMs) {
    return { state: base, action: downSinceMs === input.nowMs ? "arm" : "none" };
  }
  if (base.attempts >= input.maxAttempts) {
    return { state: { ...base, gaveUp: true }, action: "giveup" };
  }
  if (base.lastAtMs > 0 && input.nowMs - base.lastAtMs < input.cooldownMs) {
    return { state: base, action: "none" };
  }
  return {
    state: { downSinceMs, attempts: base.attempts + 1, lastAtMs: input.nowMs, gaveUp: false },
    action: "rebuild",
  };
}
