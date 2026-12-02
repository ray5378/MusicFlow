// 2026-12-02 通知判据:桥设备可用性状态机(纯函数)回归。
// 钉死:不可用三条判据、恢复需持续健康 60s、恢复边沿只报一次、不可用期间不累计健康。
import "../plugins/_env.js";

import { describe, expect, it } from "vitest";
import { computeAvailabilityState } from "../../src/services/airplay/bridgeSession.js";
import type { AvailabilityState } from "../../src/services/airplay/bridgeSession.js";
import {
  applyLinkProbeEvent,
  linkStateToRow,
  mergeAvailabilityRows,
  EMPTY_LINK_STATE,
  LINK_PROBE_MIN_DOWN_MS,
  LINK_PROBE_RECOVER_STABLE_MS,
} from "../../src/services/airplay/bridgeHealth.js";
import type { BridgeAvailabilityRow } from "../../src/services/airplay/bridgeHealth.js";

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
describe("applyLinkProbeEvent:链路探活判据 D", () => {
  it("3 次连续失败且跨度满 60s 才判不可用", () => {
    const f1 = applyLinkProbeEvent(EMPTY_LINK_STATE, { ok: false, nowMs: T0 });
    expect(f1.unavailableSinceMs).toBe(0);
    const f2 = applyLinkProbeEvent(f1, { ok: false, nowMs: T0 + 30_000 });
    expect(f2.unavailableSinceMs).toBe(0);
    const f3 = applyLinkProbeEvent(f2, { ok: false, nowMs: T0 + LINK_PROBE_MIN_DOWN_MS });
    expect(f3.unavailableSinceMs).toBe(T0 + LINK_PROBE_MIN_DOWN_MS);
    expect(linkStateToRow(f3, T0 + LINK_PROBE_MIN_DOWN_MS).availability).toBe("unavailable");
  });

  it("失败次数够但跨度不足 60s(同一次补桥风暴)⇒ 不判不可用", () => {
    let s = applyLinkProbeEvent(EMPTY_LINK_STATE, { ok: false, nowMs: T0 });
    s = applyLinkProbeEvent(s, { ok: false, nowMs: T0 + 1_000 });
    s = applyLinkProbeEvent(s, { ok: false, nowMs: T0 + 2_000 });
    expect(s.consecutiveFailures).toBe(3);
    expect(s.unavailableSinceMs).toBe(0);
  });

  it("中间成功一次即清零失败计数,不会误判", () => {
    const f1 = applyLinkProbeEvent(EMPTY_LINK_STATE, { ok: false, nowMs: T0 });
    const ok = applyLinkProbeEvent(f1, { ok: true, nowMs: T0 + 10_000 });
    expect(ok.consecutiveFailures).toBe(0);
    const f2 = applyLinkProbeEvent(ok, { ok: false, nowMs: T0 + 20_000 });
    expect(f2.consecutiveFailures).toBe(1);
    expect(f2.unavailableSinceMs).toBe(0);
  });

  it("恢复需连续成功 ≥2 次且再稳定 60s;恢复边沿 healthyForMs 直接给 60s", () => {
    let s = applyLinkProbeEvent(EMPTY_LINK_STATE, { ok: false, nowMs: T0 });
    s = applyLinkProbeEvent(s, { ok: false, nowMs: T0 + 30_000 });
    s = applyLinkProbeEvent(s, { ok: false, nowMs: T0 + 60_000 });
    expect(s.unavailableSinceMs).toBe(T0 + 60_000);

    const ok1 = applyLinkProbeEvent(s, { ok: true, nowMs: T0 + 90_000 });
    expect(ok1.unavailableSinceMs).toBe(T0 + 60_000);
    const ok2 = applyLinkProbeEvent(ok1, { ok: true, nowMs: T0 + 120_000 });
    expect(ok2.unavailableSinceMs).toBe(T0 + 60_000);
    expect(ok2.healthySinceMs).toBe(T0 + 120_000);

    const recovered = applyLinkProbeEvent(ok2, {
      ok: true,
      nowMs: T0 + 120_000 + LINK_PROBE_RECOVER_STABLE_MS,
    });
    expect(recovered.unavailableSinceMs).toBe(0);
    expect(recovered.recoveredAtMs).toBe(T0 + 120_000 + LINK_PROBE_RECOVER_STABLE_MS);
    const row = linkStateToRow(recovered, T0 + 120_000 + LINK_PROBE_RECOVER_STABLE_MS);
    expect(row.availability).toBe("ok");
    expect(row.healthyForMs).toBe(LINK_PROBE_RECOVER_STABLE_MS);
  });
});

describe("mergeAvailabilityRows:桥侧与链路侧并列", () => {
  const okRow = (recoveredAtMs = 0, healthyForMs = 0): BridgeAvailabilityRow => ({
    availability: "ok",
    unavailableSinceMs: 0,
    recoveredAtMs,
    healthyForMs,
    consecutiveRebuildFailures: 0,
    at: T0,
  });
  const downRow = (since: number): BridgeAvailabilityRow => ({
    availability: "unavailable",
    unavailableSinceMs: since,
    recoveredAtMs: 0,
    healthyForMs: 0,
    consecutiveRebuildFailures: 0,
    at: T0,
  });

  it("任一侧不可用即不可用,起点取最早", () => {
    const merged = mergeAvailabilityRows(
      { a: okRow() },
      { a: downRow(T0 + 60_000), b: downRow(T0 + 30_000) },
    );
    expect(merged.a.availability).toBe("unavailable");
    expect(merged.a.unavailableSinceMs).toBe(T0 + 60_000);
    expect(merged.b.availability).toBe("unavailable");
  });

  it("两侧都可用时,恢复时刻取最晚、healthyForMs 取最大", () => {
    const merged = mergeAvailabilityRows(
      { a: okRow(T0 + 1_000, 0) },
      { a: okRow(T0 + 5_000, 60_000) },
    );
    expect(merged.a.availability).toBe("ok");
    expect(merged.a.recoveredAtMs).toBe(T0 + 5_000);
    expect(merged.a.healthyForMs).toBe(60_000);
  });

  it("单侧存在时原样保留(链路侧独有 / 桥侧独有)", () => {
    const merged = mergeAvailabilityRows({ a: okRow() }, { b: downRow(T0) });
    expect(merged.a.availability).toBe("ok");
    expect(merged.b.availability).toBe("unavailable");
  });
});
