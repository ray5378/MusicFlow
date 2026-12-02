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
