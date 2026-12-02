import { describe, expect, it } from "vitest";
import { dataPlaneLivenessAction } from "../../../src/services/airplay/dataPlaneLiveness.js";

const base = {
  eligible: true,
  sendErrors30s: 0,
  cooldownUntil: 0,
  nowMs: 1_000_000,
};

describe("dataPlaneLivenessAction", () => {
  it("30s 内 3 次发送不可达 → 重建(GGMM:设备在线但音频口已关)", () => {
    expect(dataPlaneLivenessAction({ ...base, sendErrors30s: 3 })).toBe("rebuild");
    expect(dataPlaneLivenessAction({ ...base, sendErrors30s: 9 })).toBe("rebuild");
  });

  it("少于阈值 → 不动(容忍单包抖动)", () => {
    expect(dataPlaneLivenessAction({ ...base, sendErrors30s: 2 })).toBe("none");
    expect(dataPlaneLivenessAction({ ...base, sendErrors30s: 0 })).toBe("none");
  });

  it("冷却期内不重建(熔断/退避)", () => {
    expect(dataPlaneLivenessAction({ ...base, sendErrors30s: 5, cooldownUntil: base.nowMs + 1 })).toBe("none");
  });

  it("未在推流/重连在飞时不重建", () => {
    expect(dataPlaneLivenessAction({ ...base, eligible: false, sendErrors30s: 5 })).toBe("none");
  });

  it("阈值可覆盖", () => {
    expect(dataPlaneLivenessAction({ ...base, sendErrors30s: 2, threshold: 2 })).toBe("rebuild");
  });
});
