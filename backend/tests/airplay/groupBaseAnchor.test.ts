// [2026-12-01] 组时间线零点(ANCHOR 帧)与 MA join 语义的回归守卫。
// 钉死三件事：① ANCHOR 帧能无损往返且解码边界仍拒绝未知类型；
// ② 桥拿到组零点后 A = base − 200ms，且**不**按本设备首帧向下裁剪；
// ③ 无组零点时保持旧行为（now+lead，且不晚于首帧−200ms）。
import { describe, it, expect, vi } from "vitest";

vi.hoisted(() => {
  process.env.MF_BRIDGE_SYNC_GROUP_TIMELINE = "1";
});

import { FRAME_TYPE, FrameDecoder, encodeAnchor, encodeFrame } from "../../src/services/airplay/bridgeChannel.js";
import { groupBaseAnchorUs, planBridgeAnchor } from "../../src/services/airplay/bridgeSession.js";

const NOW = 1_000_000_000n;
const ms = (n: number): bigint => BigInt(n) * 1000n;

describe("ANCHOR 帧 = 组时间线零点", () => {
  it("encode/decode 保留 generation/sequence/base，payload 为空", () => {
    const d = new FrameDecoder();
    const frames = d.push(encodeAnchor(42, 7, 830_000_123_456n));
    expect(frames).toHaveLength(1);
    expect(frames[0]!.type).toBe(FRAME_TYPE.ANCHOR);
    expect(frames[0]!.generation).toBe(42);
    expect(frames[0]!.sequence).toBe(7);
    expect(frames[0]!.tsUs).toBe(830_000_123_456n);
    expect(frames[0]!.payload.length).toBe(0);
  });

  it("半包不吐帧，拼上后半段后还原", () => {
    const buf = encodeAnchor(1, 1, 1234n);
    const d = new FrameDecoder();
    expect(d.push(buf.subarray(0, 10))).toHaveLength(0);
    const frames = d.push(buf.subarray(10));
    expect(frames).toHaveLength(1);
    expect(frames[0]!.tsUs).toBe(1234n);
  });

  it("未知帧型 7 仍被拒绝（新增类型不放宽解码边界）", () => {
    const raw = encodeFrame({
      type: 7 as never, flags: 0, generation: 1, sequence: 1, tsUs: 0n, payload: new Uint8Array(0),
    });
    const d = new FrameDecoder();
    expect(() => d.push(raw)).toThrow(/bad frame type/);
  });
});

describe("planBridgeAnchor — 组零点优先（MA join）", () => {
  // forceNow 是生产缺省分支（MF_BRIDGE_RAOP_NOW_ANCHOR，缺省 ON）；
  // 组零点夹紧逻辑在该分支的 anchor-content 段内。
  const base = {
    firstFrameTsUs: NOW + ms(5000),
    latencyFrames: 1024,
    rate: 48000,
    resampled: false,
    nowUs: NOW,
    forceNow: true,
  } as const;

  it("组锚晚于本设备首帧时下夹到首帧（不吞开头，组内同帧仍同源）", () => {
    // 泵把新曲首帧投在组零点之前(预投段)：若硬用组锚，首帧到锚点之间会被 D5 裁掉。
    const groupAnchorUs = NOW + ms(8000);
    const plan = planBridgeAnchor({ ...base, groupAnchorUs });
    expect(plan.anchorUs).toBe(base.firstFrameTsUs);
  });

  it("组锚早于本设备下限时被抬到下限（splice/minSafe 仍按设备夹紧）", () => {
    const groupAnchorUs = NOW - ms(2000); // 已过期
    const plan = planBridgeAnchor({ ...base, groupAnchorUs });
    expect(plan.anchorUs).toBeGreaterThan(NOW);
  });

  it("无组零点时保持旧行为：now+lead 且不晚于首帧−200ms", () => {
    const plan = planBridgeAnchor({ ...base });
    expect(plan.anchorUs).toBeGreaterThan(NOW);
    expect(plan.anchorUs).toBeLessThanOrEqual(NOW + ms(5000) - ms(200));
  });
});

describe("groupBaseAnchorUs — base → A 的纯映射", () => {
  it("新鲜零点：A = base − 200ms（逐位）", () => {
    const base = NOW + ms(5000);
    expect(groupBaseAnchorUs(base, 1_000, 5_000)).toBe(base - ms(200));
  });

  it("映射不随时间过期：30s/1h 后仍是同一组零点（代次由调用方判定）", () => {
    const base = NOW + ms(5000);
    expect(groupBaseAnchorUs(base, 1_000, 31_000)).toBe(base - ms(200));
    expect(groupBaseAnchorUs(base, 1_000, 3_601_000)).toBe(base - ms(200));
  });

  it("从未收到（base/baseAt 为 0）⇒ null", () => {
    expect(groupBaseAnchorUs(0n, 0, 100)).toBeNull();
    expect(groupBaseAnchorUs(NOW + ms(5000), 0, 100)).toBeNull();
  });
});
