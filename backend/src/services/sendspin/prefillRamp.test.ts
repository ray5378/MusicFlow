// [2026-12-05 分段水位] 爬坡目标纯函数守卫。
//
// 约定：起播仍用配置水位（默认 1s），真正出声 10s 后才开始加深；
// 每 20s 增加 2.5s，稳态上限 30s（实际由设备容量/字节闸钳制）。首声延迟不因加深而变。
import { describe, expect, it } from "vitest";
import {
  computeRampTargetMs,
  PREFILL_RAMP_START_AFTER_MS,
  PREFILL_RAMP_STEP_INTERVAL_MS,
  PREFILL_RAMP_STEP_MS,
} from "./streamEngine.js";

const BASE = 1000;
const STEADY = 30_000;

describe("computeRampTargetMs", () => {
  it("起播等待期内保持配置水位", () => {
    expect(computeRampTargetMs(BASE, STEADY, 0)).toBe(BASE);
    expect(computeRampTargetMs(BASE, STEADY, PREFILL_RAMP_START_AFTER_MS - 1)).toBe(BASE);
  });

  it("到点后逐级加深", () => {
    expect(computeRampTargetMs(BASE, STEADY, PREFILL_RAMP_START_AFTER_MS)).toBe(
      BASE + PREFILL_RAMP_STEP_MS,
    );
    expect(
      computeRampTargetMs(BASE, STEADY, PREFILL_RAMP_START_AFTER_MS + PREFILL_RAMP_STEP_INTERVAL_MS),
    ).toBe(BASE + 2 * PREFILL_RAMP_STEP_MS);
  });

  it("封顶稳态目标", () => {
    expect(computeRampTargetMs(BASE, STEADY, 10 * PREFILL_RAMP_STEP_INTERVAL_MS * 10)).toBe(STEADY);
  });

  it("配置水位已高于稳态目标时不回落", () => {
    expect(computeRampTargetMs(40_000, STEADY, 0)).toBe(40_000);
    expect(computeRampTargetMs(40_000, STEADY, 10 * PREFILL_RAMP_STEP_INTERVAL_MS)).toBe(40_000);
  });
});
