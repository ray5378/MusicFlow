// ==================== C-14/O-03:AP2 buffer_depth 全局配置 ====================
//
// MA `buffer_depth` 可选 500–3000ms(Automatic≈600ms);本仓此前只有硬编码
// AP2_DEFAULT_LATENCY_FRAMES=11025(229.7ms)。这里钉住 env 解析/钳位:
//   - 未配置/非法 ⇒ 11025(逐字节保持现网缺省,不是 250ms 换算的 12000);
//   - 500–3000ms ⇒ ms×48 帧;
//   - 越界 ⇒ 钳到 [250, 3000]ms。
import { afterEach, describe, expect, it } from "vitest";
import { ap2LatencyMinFrames } from "../../src/services/airplay/rates.js";

const KEY = "MF_AIRPLAY_AP2_LATENCY_MS";

describe("ap2LatencyMinFrames", () => {
  const prev = process.env[KEY];
  afterEach(() => {
    if (prev === undefined) delete process.env[KEY];
    else process.env[KEY] = prev;
  });

  it("未配置/非法 ⇒ 现网缺省 11025", () => {
    delete process.env[KEY];
    expect(ap2LatencyMinFrames()).toBe(11_025);
    process.env[KEY] = "abc";
    expect(ap2LatencyMinFrames()).toBe(11_025);
    process.env[KEY] = "0";
    expect(ap2LatencyMinFrames()).toBe(11_025);
  });

  it("MA Automatic 量级 600ms ⇒ 28800 帧", () => {
    process.env[KEY] = "600";
    expect(ap2LatencyMinFrames()).toBe(28_800);
  });

  it("越界钳位:[250, 3000]ms", () => {
    process.env[KEY] = "100";
    expect(ap2LatencyMinFrames()).toBe(12_000); // 250ms
    process.env[KEY] = "9999";
    expect(ap2LatencyMinFrames()).toBe(144_000); // 3000ms
  });
});
