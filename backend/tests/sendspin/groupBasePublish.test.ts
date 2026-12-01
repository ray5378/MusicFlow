// [2026-12-01] 组零点广播 + 首波限流的接线回归。
// 钉死：① publishBridgeGroupBase 把同一 base 广播给**每台**桥（桥只做映射，不选参考）；
// ② 换代首波上沿 = now+4s，之后按墙钟 1.5x 爬升，追平 8s 视界后 ramp 记录清除。
import { describe, it, expect, afterEach, beforeAll, vi } from "vitest";

vi.hoisted(() => {
  process.env.MF_PLAYER_ISOLATION = "1";
  process.env.MF_PLAYER_BROADCAST = "1";
});

import "../plugins/_env.js";
import { initDatabase } from "../../src/db/index.js";
import { SendspinGroup } from "../../src/services/sendspin/server.js";
import { nowUs } from "../../src/services/sendspin/clock.js";
import { paceBumpBus } from "../../src/services/sendspin/paceBumpBus.js";

function bridgeStub(deviceId: string) {
  const pushed: { data: Uint8Array; ts: bigint }[] = [];
  const groupBases: bigint[] = [];
  return {
    deviceId,
    pushed,
    groupBases,
    queuedMs: undefined as number | undefined,
    pushAudio(data: Uint8Array, ts: bigint) {
      pushed.push({ data: Uint8Array.from(data), ts });
    },
    notifyGroupBase(base: bigint) {
      groupBases.push(base);
    },
  };
}

const liveGroups: SendspinGroup[] = [];
function groupWith(bridges: ReturnType<typeof bridgeStub>[]) {
  const logs: string[] = [];
  const g = new SendspinGroup("g-group-base", {
    log: (level: string, msg: string) => logs.push(level + "|" + msg),
  } as any);
  (g as any).logs = logs;
  for (const b of bridges) g.bridges.set(b.deviceId, b as any);
  liveGroups.push(g);
  return g;
}

function addRingFrame(g: SendspinGroup, tsUs: bigint, durUs = 25_000): void {
  const key = (g as any).encoderKey("pcm", 100);
  const ring = (g as any).ringFor(key);
  ring.push({ tsUs, durUs, data: new Uint8Array(2400), ep: (g as any).bridgeContentEpoch });
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
});

afterEach(() => {
  paceBumpBus.reset();
  for (const g of liveGroups.splice(0)) g.stopBridgePushTimer();
});

describe("publishBridgeGroupBase — 组时间线归 sendspin", () => {
  it("同一 base 广播给所有桥；0 与空集合不发", () => {
    const a = bridgeStub("ap-a");
    const b = bridgeStub("ap-b");
    const g = groupWith([a, b]);
    const base = 833_517_858_000n;

    (g as any).publishBridgeGroupBase(base);
    expect(a.groupBases).toEqual([base]);
    expect(b.groupBases).toEqual([base]); // 逐位同源，不按设备改写

    (g as any).publishBridgeGroupBase(0n);
    expect(a.groupBases).toHaveLength(1);

    const empty = groupWith([]);
    expect(() => (empty as any).publishBridgeGroupBase(base)).not.toThrow();
  });
});

describe("换代首波限流 — 4s 起步 / 1.5x 爬升 / 追平即清除", () => {
  it("ramp 上沿按墙钟 1.5x 增长，到 8s 视界后删除记录", () => {
    const b = bridgeStub("ap-ramp");
    const g = groupWith([b]);
    const t0 = nowUs();
    for (let i = 0; i < 1200; i++) addRingFrame(g, t0 + BigInt(i) * 25_000n); // 内容尾 t0+30s

    // 首拍：按「新代次」初始化为 t0+4s（现有 8s 视界内）
    (g as any).bridgeBroadcastTick(t0);
    expect((g as any).bridgeRampCapUs.get("ap-ramp")).toBe(t0 + 4_000_000n);
    expect(b.pushed.length).toBeGreaterThan(0);

    // +2s：4s + 3s = 7s
    (g as any).bridgeBroadcastTick(t0 + 2_000_000n);
    expect((g as any).bridgeRampCapUs.get("ap-ramp")).toBe(t0 + 7_000_000n);

    // +4s：7s + 3s = 10s
    (g as any).bridgeBroadcastTick(t0 + 4_000_000n);
    expect((g as any).bridgeRampCapUs.get("ap-ramp")).toBe(t0 + 10_000_000n);

    // +6s：13s，仍低于 8s 视界（now+8s = t0+14s）
    (g as any).bridgeBroadcastTick(t0 + 6_000_000n);
    expect((g as any).bridgeRampCapUs.get("ap-ramp")).toBe(t0 + 13_000_000n);

    // +8s：16s 追平视界 ⇒ 清除 ramp，回到常规 8s 闸
    (g as any).bridgeBroadcastTick(t0 + 8_000_000n);
    expect((g as any).bridgeRampCapUs.has("ap-ramp")).toBe(false);
    expect((g as any).bridgeRampAtUs.has("ap-ramp")).toBe(false);

    // 稳态后再拍不再重新进入 ramp
    (g as any).bridgeBroadcastTick(t0 + 10_000_000n);
    expect((g as any).bridgeRampCapUs.has("ap-ramp")).toBe(false);
  });
});
