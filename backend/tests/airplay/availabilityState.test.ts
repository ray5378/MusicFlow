// 2026-12-02 桥设备可用性状态机(纯函数)回归。
// 钉死:不可用三条判据、恢复需持续健康 60s、恢复边沿只报一次、不可用期间不累计健康。
// 2026-12-09:通知侧的链路探活(D)与合并逻辑已随掉线判定摘除,本文件只保留子进程侧状态机。
import "../plugins/_env.js";

import { describe, expect, it } from "vitest";
import { computeAvailabilityState } from "../../src/services/airplay/bridgeSession.js";
import type { AvailabilityState } from "../../src/services/airplay/bridgeSession.js";


const T0 = 1_700_000_000_000;

function base(prev: Partial<AvailabilityState> = {}) {
  return {
    lastHealthyTickAtMs: T0,
    unavailableSinceMs: 0,
    healthySinceMs: 0,
    recoveredAtMs: 0,
    ...prev,
  };
}
function input(over: Partial<Parameters<typeof computeAvailabilityState>[0]> = {}) {
  return {
    nowMs: T0 + 1_000,
    eligible: true,
    sendErrors30s: 0,
    consecutiveRebuildFailures: 0,
    noneProbeDead: false,
    prev: base(),
    ...over,
  };
}

describe("computeAvailabilityState:不可用判据", () => {
  it("健康 tick(在播 + 0 错误)刷新 lastHealthy,可用", () => {
    const s = computeAvailabilityState(input({ nowMs: T0 + 5_000 }));
    expect(s.lastHealthyTickAtMs).toBe(T0 + 5_000);
    expect(s.availability).toBe("ok");
  });

  it("60s 内没有任何健康 tick(暂停/加不上数据面)⇒ 不可用;59.999s 仍可用(边界)", () => {
    const before = computeAvailabilityState(input({ nowMs: T0 + 59_999, eligible: false }));
    expect(before.availability).toBe("ok");
    const after = computeAvailabilityState(input({ nowMs: T0 + 60_000, eligible: false }));
    expect(after.availability).toBe("unavailable");
    expect(after.unavailableSinceMs).toBe(T0 + 60_000);
  });

  it("发送错误会打断健康计时:错误期间健康时刻不刷新", () => {
    const s = computeAvailabilityState(input({ nowMs: T0 + 59_000, sendErrors30s: 3 }));
    expect(s.lastHealthyTickAtMs).toBe(T0);
    const u = computeAvailabilityState(input({ nowMs: T0 + 60_001, sendErrors30s: 3 }));
    expect(u.availability).toBe("unavailable");
  });

  it("连续 2 次重建失败 ⇒ 不可用(即使刚刚还在健康发送)", () => {
    const s = computeAvailabilityState(input({ nowMs: T0 + 1_000, consecutiveRebuildFailures: 2 }));
    expect(s.availability).toBe("unavailable");
    expect(s.unavailableSinceMs).toBe(T0 + 1_000);
  });

  it("none 设备 OPTIONS 探活判死 ⇒ 不可用", () => {
    const s = computeAvailabilityState(input({ nowMs: T0 + 1_000, noneProbeDead: true }));
    expect(s.availability).toBe("unavailable");
  });

  it("尚未健康过的设备(最后健康时刻 0)不按 60s 判死", () => {
    const s = computeAvailabilityState(input({
      nowMs: T0 + 999_999,
      prev: base({ lastHealthyTickAtMs: 0 }),
    }));
    expect(s.availability).toBe("ok");
  });
});

describe("computeAvailabilityState:AP2 控制面/时钟信号", () => {
  it("controlDead(feedback 连续 3 次超时)⇒ 立即不可用,不等 60s", () => {
    const s = computeAvailabilityState(input({ nowMs: T0 + 1_000, controlDead: true }));
    expect(s.availability).toBe("unavailable");
    expect(s.unavailableSinceMs).toBe(T0 + 1_000);
  });

  it("clockStalled(NTP 回包 >5s)⇒ 立即不可用", () => {
    const s = computeAvailabilityState(input({ nowMs: T0 + 1_000, clockStalled: true }));
    expect(s.availability).toBe("unavailable");
  });

  it("信号消失后仍需连续健康 60s 才恢复", () => {
    const down = computeAvailabilityState(input({ nowMs: T0 + 1_000, controlDead: true }));
    expect(down.availability).toBe("unavailable");
    const s1 = computeAvailabilityState(input({ nowMs: T0 + 30_000, prev: down }));
    expect(s1.availability).toBe("unavailable");
    expect(s1.healthySinceMs).toBe(T0 + 30_000);
    const s2 = computeAvailabilityState(input({ nowMs: T0 + 90_000, prev: s1 }));
    expect(s2.availability).toBe("ok");
    expect(s2.recoveredAtMs).toBe(T0 + 90_000);
  });
});

describe("computeAvailabilityState:恢复判定", () => {
  const down = base({ lastHealthyTickAtMs: T0, unavailableSinceMs: T0 + 1_000 });

  it("恢复需「连续健康满 60s」:59.999s 仍不可用,满 60s 才恢复并记录边沿", () => {
    const s1 = computeAvailabilityState(input({ nowMs: T0 + 60_000, prev: down }));
    expect(s1.availability).toBe("unavailable");
    expect(s1.healthySinceMs).toBe(T0 + 60_000);

    const s2 = computeAvailabilityState(input({ nowMs: T0 + 119_999, prev: s1 }));
    expect(s2.availability).toBe("unavailable");

    const s3 = computeAvailabilityState(input({ nowMs: T0 + 120_000, prev: s2 }));
    expect(s3.availability).toBe("ok");
    expect(s3.unavailableSinceMs).toBe(0);
    expect(s3.recoveredAtMs).toBe(T0 + 120_000);
  });

  it("恢复期间再次判死(连续错误拖过 60s)⇒ 健康计时清零,不误报恢复", () => {
    const s1 = computeAvailabilityState(input({ nowMs: T0 + 30_000, prev: down }));
    expect(s1.healthySinceMs).toBe(T0 + 30_000);
    const s2 = computeAvailabilityState(input({ nowMs: T0 + 90_001, sendErrors30s: 1, prev: s1 }));
    expect(s2.healthySinceMs).toBe(0);
    expect(s2.availability).toBe("unavailable");
    expect(s2.unavailableSinceMs).toBe(T0 + 1_000);
  });

  it("不满足健康条件(暂停/重连中)时不计恢复", () => {
    const s1 = computeAvailabilityState(input({ nowMs: T0 + 30_000, eligible: false, prev: down }));
    expect(s1.healthySinceMs).toBe(0);
    const s2 = computeAvailabilityState(input({ nowMs: T0 + 90_000, eligible: false, prev: s1 }));
    expect(s2.availability).toBe("unavailable");
  });
});

// 独立条件 D:设备在线(网络层)但 AirPlay 服务端口不可达。
// 场景:GGMM mDNS 仍应答、ping 通,但 5000/7000 全关,桥永远建不起来。
