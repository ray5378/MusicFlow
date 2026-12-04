// ==================== 脆弱桥成员错峰挂桥(2026-12-04) ====================
// 背景(GGMM 240A64FED051 实证):容器重启后 resume 时所有成员同时冷建桥,
// 该设备(clients capability=none,从不发 timing)会给新流的首播"关音频口",
// 随后连 RTSP/5000 一起死;而手工"摘掉→重加"(加入一条已在跑的流)1~2s 即稳定出声。
// 对策:仅在**启动窗口**内,把 capability=none 的成员从首轮 prepare 里摘出,
// 延后数秒(默认 6s)再用 bridgeJoinMember 加入运行中的组流 —— 复刻已验证可用的路径。
export const FRAGILE_JOIN_STARTUP_WINDOW_MS = 120_000;

/** 错峰延迟(ms):默认 6000,可用 MF_BRIDGE_FRAGILE_JOIN_DELAY_MS 覆盖(2s~15s)。 */
export function fragileJoinDelayMsFromEnv(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.MF_BRIDGE_FRAGILE_JOIN_DELAY_MS);
  if (!Number.isFinite(n) || n <= 0) return 6_000;
  return Math.min(15_000, Math.max(2_000, Math.round(n)));
}

/** 是否应把该成员从首轮挂桥摘出、改走延迟加入。
 *  条件:设备已固化 capability=none 且仍在启动窗口内(避免把后续正常 resume 也推迟)。 */
export function shouldStaggerFragileJoin(capability: string | undefined, msSinceBoot: number): boolean {
  return capability === "none" && msSinceBoot >= 0 && msSinceBoot < FRAGILE_JOIN_STARTUP_WINDOW_MS;
}
