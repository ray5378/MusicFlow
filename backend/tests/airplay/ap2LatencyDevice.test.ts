// ==================== C-14/O-03:按设备 AP2 缓冲深度 ====================
//
// airplay_device_state.ap2_latency_ms(0=自动,250–3000ms) → SETUP latencyMin(帧)。
// 这里钉住唯一合法化口径与 ms→帧换算;DB 读写由 deviceState 负责。
import { describe, expect, it } from "vitest";
import { clampAp2LatencyMs, ap2LatencyMsToFrames } from "../../src/services/airplay/rates.js";

describe("clampAp2LatencyMs", () => {
  it("0/缺省/非法 ⇒ 0(自动)", () => {
    expect(clampAp2LatencyMs(0)).toBe(0);
    expect(clampAp2LatencyMs(-1)).toBe(0);
    expect(clampAp2LatencyMs(undefined)).toBe(0);
    expect(clampAp2LatencyMs("abc")).toBe(0);
  });

  it("显式值钳在 [250, 3000]ms", () => {
    expect(clampAp2LatencyMs(600.4)).toBe(600);
    expect(clampAp2LatencyMs(100)).toBe(250);
    expect(clampAp2LatencyMs(9999)).toBe(3000);
  });
});

describe("ap2LatencyMsToFrames(@48k)", () => {
  it("ms → 样本数", () => {
    expect(ap2LatencyMsToFrames(250)).toBe(12_000);
    expect(ap2LatencyMsToFrames(600)).toBe(28_800);
    expect(ap2LatencyMsToFrames(3000)).toBe(144_000);
  });
});
