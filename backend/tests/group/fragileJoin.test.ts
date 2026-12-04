import { describe, expect, it } from "vitest";
import { fragileJoinDelayMsFromEnv, shouldStaggerFragileJoin } from "../../src/services/group/fragileJoin.js";

describe("shouldStaggerFragileJoin", () => {
  it("capability=none 且启动窗口内 ⇒ 错峰", () => {
    expect(shouldStaggerFragileJoin("none", 5_000)).toBe(true);
  });
  it("capable 设备 ⇒ 不错峰", () => {
    expect(shouldStaggerFragileJoin("capable", 5_000)).toBe(false);
  });
  it("启动窗口外(normal resume)⇒ 不错峰", () => {
    expect(shouldStaggerFragileJoin("none", 200_000)).toBe(false);
  });
  it("未知能力 ⇒ 不错峰", () => {
    expect(shouldStaggerFragileJoin(undefined, 5_000)).toBe(false);
  });
});

describe("fragileJoinDelayMsFromEnv", () => {
  it("缺省 6s", () => {
    expect(fragileJoinDelayMsFromEnv({})).toBe(6_000);
  });
  it("可覆盖并收敛到 2~15s", () => {
    expect(fragileJoinDelayMsFromEnv({ MF_BRIDGE_FRAGILE_JOIN_DELAY_MS: "8000" })).toBe(8_000);
    expect(fragileJoinDelayMsFromEnv({ MF_BRIDGE_FRAGILE_JOIN_DELAY_MS: "1" })).toBe(2_000);
    expect(fragileJoinDelayMsFromEnv({ MF_BRIDGE_FRAGILE_JOIN_DELAY_MS: "99999" })).toBe(15_000);
  });
});
