// ==================== 桥链路纯逻辑补充:登记表 / 开关 / 排空上限 / 标定 ====================
//
// 基线缺口都在「导出但没人调用」的纯逻辑上:
//   - BridgeGroupAnchorRegistry:TTL、可达性容差、首个发布者优先、maxEntries 淘汰;
//   - BridgeGroupBoundaryRegistry:clear 只能升级不可降级、TTL;
//   - bridgeTrackKeepQueueEnabled / getBridgeLeadMs 的缺省与过期口径;
//   - bridgeMath.capEndDrainMs 的纯桥钳制;bridgeCalib 的 settings 读取。
// 全部零设备/零子进程。
import { describe, it, expect, vi, afterEach } from "vitest";

const S = vi.hoisted(() => ({ raw: "" }));
vi.mock("../../src/services/settings.js", () => ({
  getSetting: (_k: string, d: string) => (S.raw === "" ? d : S.raw),
}));

import {
  BridgeGroupAnchorRegistry,
  BridgeGroupBoundaryRegistry,
  GROUP_ANCHOR_LATE_TOLERANCE_US,
  bridgeTrackKeepQueueEnabled,
  getBridgeLeadMs,
} from "../../src/services/airplay/bridgeSession.js";
import { capEndDrainMs } from "../../src/services/airplay/bridgeMath.js";
import {
  BRIDGE_END_DRAIN_MARGIN_MS,
  BRIDGE_END_DRAIN_SAFE_MAX_MS,
} from "../../src/services/airplay/rates.js";
import { getBridgeAvShiftMs, getBridgeAvShiftUs } from "../../src/services/airplay/bridgeCalib.js";

afterEach(() => {
  vi.useRealTimers();
  delete process.env.MF_BRIDGE_TRACK_KEEP_QUEUE;
  S.raw = "";
});

describe("BridgeGroupAnchorRegistry", () => {
  it("peek:未发布 → null;发布后可取回同一锚点与组级 lead", () => {
    const reg = new BridgeGroupAnchorRegistry();
    expect(reg.peek("g1", 1, 0n, 0n)).toBeNull();
    reg.publish("g1", 1, 10_000_000n, 4_000_000n);
    expect(reg.peek("g1", 1, 1_000_000n, 500_000n)).toEqual({ anchorUs: 10_000_000n, leadUs: 4_000_000n });
  });

  it("首个发布者优先:同组同代次后到 publish 被忽略", () => {
    const reg = new BridgeGroupAnchorRegistry();
    reg.publish("g1", 2, 100n, 10n);
    reg.publish("g1", 2, 999n, 99n);
    expect(reg.peek("g1", 2, 0n, 0n)).toEqual({ anchorUs: 100n, leadUs: 10n });
  });

  it("对不同 generation 分别登记,互不串味", () => {
    const reg = new BridgeGroupAnchorRegistry();
    reg.publish("g1", 1, 111n, 1n);
    reg.publish("g1", 2, 222n, 2n);
    expect(reg.peek("g1", 1, 0n, 0n)!.anchorUs).toBe(111n);
    expect(reg.peek("g1", 2, 0n, 0n)!.anchorUs).toBe(222n);
  });

  it("TTL 过期即删(默认 120s)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const reg = new BridgeGroupAnchorRegistry();
    reg.publish("g1", 1, 10_000_000n, 0n);
    vi.setSystemTime(1_000 + 121_000);
    expect(reg.peek("g1", 1, 0n, 0n)).toBeNull();
  });

  it("可达性容差:锚点比 now+floor 早超过 500ms → 不复用", () => {
    const reg = new BridgeGroupAnchorRegistry();
    const anchor = 10_000_000n;
    reg.publish("g1", 1, anchor, 0n);
    // 边界:anchor + tolerance 仍 >= now + floor ⇒ 可复用
    const tol = BigInt(GROUP_ANCHOR_LATE_TOLERANCE_US);
    expect(reg.peek("g1", 1, anchor + tol, 0n)).not.toBeNull();
    // 再晚 1µs ⇒ 不可达
    expect(reg.peek("g1", 1, anchor + tol + 1n, 0n)).toBeNull();
  });

  it("maxEntries 淘汰最旧条目", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const reg = new BridgeGroupAnchorRegistry(120_000, 2);
    reg.publish("g1", 1, 1n, 0n);
    vi.setSystemTime(1_001);
    reg.publish("g2", 1, 2n, 0n);
    vi.setSystemTime(1_002);
    reg.publish("g3", 1, 3n, 0n);
    expect(reg.peek("g1", 1, 0n, 0n)).toBeNull();
    expect(reg.peek("g2", 1, 0n, 0n)!.anchorUs).toBe(2n);
    expect(reg.peek("g3", 1, 0n, 0n)!.anchorUs).toBe(3n);
  });

  it("clear 清空登记", () => {
    const reg = new BridgeGroupAnchorRegistry();
    reg.publish("g1", 1, 1n, 0n);
    reg.clear();
    expect(reg.peek("g1", 1, 0n, 0n)).toBeNull();
  });
});

describe("BridgeGroupBoundaryRegistry", () => {
  it("未登记 → 不需要 clear", () => {
    expect(new BridgeGroupBoundaryRegistry().isClearRequired("g", 1)).toBe(false);
  });

  it("clear 可升级不可降级:先 false 后 true → true;先 true 后 false → 仍 true", () => {
    const up = new BridgeGroupBoundaryRegistry();
    up.publish("g", 1, false);
    expect(up.isClearRequired("g", 1)).toBe(false);
    up.publish("g", 1, true);
    expect(up.isClearRequired("g", 1)).toBe(true);

    const stay = new BridgeGroupBoundaryRegistry();
    stay.publish("g", 2, true);
    stay.publish("g", 2, false);
    expect(stay.isClearRequired("g", 2)).toBe(true);
  });

  it("TTL 过期即删(默认 60s)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(5_000);
    const reg = new BridgeGroupBoundaryRegistry();
    reg.publish("g", 1, true);
    vi.setSystemTime(5_000 + 61_000);
    expect(reg.isClearRequired("g", 1)).toBe(false);
  });

  it("clear 清空登记", () => {
    const reg = new BridgeGroupBoundaryRegistry();
    reg.publish("g", 1, true);
    reg.clear();
    expect(reg.isClearRequired("g", 1)).toBe(false);
  });

  it("maxEntries 淘汰最旧条目", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const reg = new BridgeGroupBoundaryRegistry(60_000, 1);
    reg.publish("a", 1, true);
    vi.setSystemTime(1_001);
    reg.publish("b", 1, true);
    expect(reg.isClearRequired("a", 1)).toBe(false);
    expect(reg.isClearRequired("b", 1)).toBe(true);
  });
});

describe("开关与 lead 读取", () => {
  it("bridgeTrackKeepQueueEnabled:缺省 OFF(恒清),仅 1/true/on 开启", () => {
    expect(bridgeTrackKeepQueueEnabled()).toBe(false);
    process.env.MF_BRIDGE_TRACK_KEEP_QUEUE = "0";
    expect(bridgeTrackKeepQueueEnabled()).toBe(false);
    process.env.MF_BRIDGE_TRACK_KEEP_QUEUE = "false";
    expect(bridgeTrackKeepQueueEnabled()).toBe(false);
    process.env.MF_BRIDGE_TRACK_KEEP_QUEUE = "off";
    expect(bridgeTrackKeepQueueEnabled()).toBe(false);
    process.env.MF_BRIDGE_TRACK_KEEP_QUEUE = "1";
    expect(bridgeTrackKeepQueueEnabled()).toBe(true);
    process.env.MF_BRIDGE_TRACK_KEEP_QUEUE = "true";
    expect(bridgeTrackKeepQueueEnabled()).toBe(true);
  });

  it("getBridgeLeadMs:无记录 → 0", () => {
    expect(getBridgeLeadMs("never-ticked")).toBe(0);
  });
});

describe("capEndDrainMs(纯桥排空钳制)", () => {
  it("非纯桥原值返回(行为与引入前逐字节一致)", () => {
    expect(capEndDrainMs(12_000, false)).toEqual({ contentMs: 12_000, drainMs: 12_000, clamped: false });
  });

  it("非有限/≤0 归 0", () => {
    expect(capEndDrainMs(Number.NaN, false)).toEqual({ contentMs: 0, drainMs: 0, clamped: false });
    expect(capEndDrainMs(-5, true)).toEqual({ contentMs: 0, drainMs: 0, clamped: false });
  });

  it("纯桥:content − margin 后以安全上限兜顶", () => {
    const huge = BRIDGE_END_DRAIN_SAFE_MAX_MS + 100_000;
    expect(capEndDrainMs(huge, true)).toEqual({
      contentMs: huge,
      drainMs: BRIDGE_END_DRAIN_SAFE_MAX_MS,
      clamped: true,
    });
    const small = BRIDGE_END_DRAIN_MARGIN_MS + 123;
    expect(capEndDrainMs(small, true)).toEqual({
      contentMs: small,
      drainMs: 123,
      clamped: true,
    });
  });
});

describe("bridgeCalib 读取 settings", () => {
  it("无设置 → 0(不标定);设置后 ms/us 同源", () => {
    expect(getBridgeAvShiftMs()).toBe(0);
    expect(getBridgeAvShiftUs()).toBe(0);
    S.raw = "250";
    expect(getBridgeAvShiftMs()).toBe(250);
    expect(getBridgeAvShiftUs()).toBe(250_000);
    S.raw = "-120";
    expect(getBridgeAvShiftUs()).toBe(-120_000);
  });
});
