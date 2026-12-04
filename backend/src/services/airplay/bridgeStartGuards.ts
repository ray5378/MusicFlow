// ==================== 桥起播/重锚安全判据(2026-12-04) ====================
//
// 背景(GGMM 240A64FED051 实证,2026-12-04 02:54 容器重启):
//   自动续播建出新会话 → 10s 后 track-reanchor 在**首帧还没播**时发 FLUSH(设备回 200)
//   → 2.7s 后音频 UDP 口关闭、随后 RTSP/5000 也死 → 只剩 mDNS 残留广告。
//   同一次重启的 forceNow 锚把 lead 顶到 3.94s(首包提前 3.72s),而正常重加只有 2.2s。
// 本模块只放**纯判据**,便于单测,不碰会话状态。

/** 零 timing 设备(从不发 NTP 心跳)自锚时的首锚提前量上限。 */
export const ZERO_TIMING_MAX_LEAD_US = 2_200_000n;

/** 钳制零 timing 设备的自锚 lead:
 *  - 非零 timing(设备会报时钟)⇒ 原样返回,行为不变;
 *  - 零 timing ⇒ 上限 now + 2.2s,但**绝不低于 minSafeUs**(L+safety,否则首包即欠账);
 *  - 只用于「无共享组锚」的自锚路径;有组锚时必须跟组,钳制会导致明显脱组。 */
export function capAnchorLeadForZeroTiming(opts: {
  anchorUs: bigint;
  nowUs: bigint;
  timingCount: number;
  minSafeUs: bigint;
}): bigint {
  if (opts.timingCount !== 0) return opts.anchorUs;
  const cap = opts.nowUs + ZERO_TIMING_MAX_LEAD_US;
  let a = opts.anchorUs > cap ? cap : opts.anchorUs;
  if (a < opts.minSafeUs) a = opts.minSafeUs;
  return a;
}

/** 边界重锚/时间线复位时是否该发 FLUSH。
 *  从未锚定过(空壳/刚建会话)⇒ **不发**:没有可清的内容,FLUSH 只会伤设备。 */
export function shouldFlushOnBoundary(anchoredOnce: boolean): boolean {
  return anchoredOnce;
}

/** 零 timing 设备开喂前的最大推迟量(防止异常深积压把等待拖太长)。 */
export const ZERO_TIMING_START_DELAY_CAP_US = 3_000_000n;

/** 计算「零 timing 设备开喂推迟」:
 *  设备超前超过 ZERO_TIMING_MAX_LEAD_US 时,推迟到只剩该上限再开喂。
 *  - 非零 timing ⇒ 0(行为不变);
 *  - lead ≤ 2.2s ⇒ 0;
 *  - 推迟量封顶 3s(异常深积压也不无限等)。
 *  只推迟开喂、不改共享锚点 ⇒ 组同步不受影响。 */
export function zeroTimingStartDelayUs(commandedLeadUs: bigint, zeroTiming: boolean): bigint {
  if (!zeroTiming) return 0n;
  if (commandedLeadUs <= ZERO_TIMING_MAX_LEAD_US) return 0n;
  const d = commandedLeadUs - ZERO_TIMING_MAX_LEAD_US;
  return d > ZERO_TIMING_START_DELAY_CAP_US ? ZERO_TIMING_START_DELAY_CAP_US : d;
}
