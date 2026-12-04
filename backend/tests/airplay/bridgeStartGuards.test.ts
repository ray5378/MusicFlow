// ==================== 桥起播/重锚安全判据(2026-12-04) ====================
// 背景:GGMM 在容器重启自动续播时,首帧前收到 track-reanchor FLUSH 后音频口关闭;
// 同一次 forceNow 锚 lead 顶到 3.94s(正常重加仅 2.2s)。这里钉死两条纯判据。
import { describe, expect, it } from "vitest";
import {
  ZERO_TIMING_MAX_LEAD_US,
  capAnchorLeadForZeroTiming,
  shouldFlushOnBoundary,
} from "../../src/services/airplay/bridgeStartGuards.js";

const S = 1_000_000n;
const NOW = 2_000_000_000_000n;

describe("capAnchorLeadForZeroTiming", () => {
  it("有 timing 的设备:原样返回,行为不变", () => {
    const a = NOW + 3_940_000n;
    expect(capAnchorLeadForZeroTiming({ anchorUs: a, nowUs: NOW, timingCount: 12, minSafeUs: NOW + 2_050_000n })).toBe(a);
  });

  it("零 timing:3.94s lead 被钳到 2.2s", () => {
    const out = capAnchorLeadForZeroTiming({
      anchorUs: NOW + 3_940_000n,
      nowUs: NOW,
      timingCount: 0,
      minSafeUs: NOW + 2_050_000n,
    });
    expect(out - NOW).toBe(ZERO_TIMING_MAX_LEAD_US);
    expect(ZERO_TIMING_MAX_LEAD_US).toBe(2_200_000n);
  });

  it("零 timing 且 lead 未超上限:不动", () => {
    const a = NOW + 1_200_000n;
    expect(capAnchorLeadForZeroTiming({ anchorUs: a, nowUs: NOW, timingCount: 0, minSafeUs: NOW + 400_000n })).toBe(a);
  });

  it("零 timing:钳制后绝不低于 minSafe(否则首包即欠账)", () => {
    const out = capAnchorLeadForZeroTiming({
      anchorUs: NOW + 9_000_000n,
      nowUs: NOW,
      timingCount: 0,
      minSafeUs: NOW + 2_800_000n,
    });
    expect(out - NOW).toBe(2_800_000n);
  });
});

describe("shouldFlushOnBoundary", () => {
  it("从未锚定 ⇒ 不发 FLUSH", () => {
    expect(shouldFlushOnBoundary(false)).toBe(false);
  });
  it("锚定过 ⇒ 保持原语义,照常 FLUSH", () => {
    expect(shouldFlushOnBoundary(true)).toBe(true);
  });
});

import { zeroTimingStartDelayUs } from "../../src/services/airplay/bridgeStartGuards.js";

describe("zeroTimingStartDelayUs", () => {
  it("非零 timing:不推迟", () => {
    expect(zeroTimingStartDelayUs(3_700_000n, false)).toBe(0n);
  });
  it("零 timing 且 lead 3.69s:推迟约 1.49s", () => {
    expect(zeroTimingStartDelayUs(3_690_000n, true)).toBe(1_490_000n);
  });
  it("零 timing 且 lead 未超 2.2s:不推迟", () => {
    expect(zeroTimingStartDelayUs(2_100_000n, true)).toBe(0n);
  });
  it("零 timing 且 lead 巨大:推迟封顶 3s", () => {
    expect(zeroTimingStartDelayUs(9_000_000n, true)).toBe(3_000_000n);
  });
});
