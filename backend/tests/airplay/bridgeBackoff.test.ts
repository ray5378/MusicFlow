// ==================== P2 C-10:桥重连退避对齐 MA ====================
import "../plugins/_env.js";
import { describe, expect, it } from "vitest";
import { BRIDGE_BACKOFF_MAX_MS } from "../../src/services/airplay/rates.js";
import {
  BRIDGE_BACKOFF_STEPS_MS,
  computeBridgeBackoffMs,
} from "../../src/services/airplay/bridgeSource.js";

describe("computeBridgeBackoffMs", () => {
  it("★ 阶梯 = 5/15/30/60/120s", () => {
    expect([...BRIDGE_BACKOFF_STEPS_MS]).toEqual([5_000, 15_000, 30_000, 60_000, 120_000]);
    expect(BRIDGE_BACKOFF_MAX_MS).toBe(120_000);
  });

  it("★ 无抖动(rnd=0.5)逐级命中阶梯,末级封顶", () => {
    expect([1, 2, 3, 4, 5, 6, 99].map((n) => computeBridgeBackoffMs(n, 0.5)))
      .toEqual([5_000, 15_000, 30_000, 60_000, 120_000, 120_000, 120_000]);
  });

  it("±20% 抖动且不越过上限", () => {
    expect(computeBridgeBackoffMs(1, 0)).toBe(4_000);
    expect(computeBridgeBackoffMs(1, 0.999)).toBe(5_998);
    expect(computeBridgeBackoffMs(99, 0.999)).toBe(120_000);
  });

  it("自定义 base/max 仍走指数(测试注入兼容)", () => {
    expect(computeBridgeBackoffMs(1, 0.5, 1_000, 10_000)).toBe(1_000);
    expect(computeBridgeBackoffMs(3, 0.5, 1_000, 10_000)).toBe(4_000);
    expect(computeBridgeBackoffMs(9, 0.5, 1_000, 10_000)).toBe(10_000);
  });
});
