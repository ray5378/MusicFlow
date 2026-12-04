// ==================== 优雅关停:逐个等 TEARDOWN 回执(2026-12-04) ====================
//
// 背景:退出时只发 stop 就很快 exit,设备没等到完整 RTSP TEARDOWN 回执;GGMM 固件
// 被硬断(RST)后 AirPlay 守护进程挂掉,只留 mDNS 残留。这里钉死关停编排的判据:
//   ① 全成功 ⇒ 全部 ok、无 skipped;
//   ② 单台失败 ⇒ 只有它 ok=false,不影响其它台;
//   ③ 单台超时 ⇒ ok=false(error=timeout),不拖累整体 timedOut;
//   ④ 总预算先到 ⇒ 未完成标 skipped、timedOut=true(绝不无限挂住退出);
//   ⑤ 真并行 ⇒ 3 台各 40ms 的总耗时接近 40ms 而非 120ms;
//   ⑥ 开关关闭 ⇒ 立即空返回;
//   ⑦ env 缺省/覆盖/越界收敛;
//   ⑧ 路由去重:同 token 只保留一次。
import { afterEach, describe, expect, it } from "vitest";

import {
  shutdownTeardownBudgetFromEnv,
  teardownWithBudget,
  type ShutdownTeardownBudget,
  type ShutdownTeardownTarget,
} from "../../src/services/airplay/shutdownTeardown.js";
import {
  listActiveBridgeTeardownTargets,
  resetBridgeRouteReconcilerForTest,
  setBridgeRoutesForTest,
} from "../../src/services/group/protocolPlayer.js";

const BUDGET: ShutdownTeardownBudget = { enabled: true, perDeviceMs: 500, totalMs: 2_000 };
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const T = (deviceId: string, token?: string): ShutdownTeardownTarget => ({ deviceId, token });

describe("teardownWithBudget", () => {
  it("全部成功 ⇒ 全部 ok、无跳过", async () => {
    const r = await teardownWithBudget([T("a"), T("b")], async () => undefined, BUDGET);
    expect(r.timedOut).toBe(false);
    expect(r.outcomes.map((o) => [o.deviceId, o.ok, !!o.skipped])).toEqual([
      ["a", true, false],
      ["b", true, false],
    ]);
  });

  it("单台失败不影响其它台", async () => {
    const r = await teardownWithBudget(
      [T("a"), T("b")],
      async (t) => { if (t.deviceId === "b") throw new Error("boom"); },
      BUDGET,
    );
    expect(r.timedOut).toBe(false);
    expect(r.outcomes.find((o) => o.deviceId === "a")?.ok).toBe(true);
    const b = r.outcomes.find((o) => o.deviceId === "b");
    expect(b?.ok).toBe(false);
    expect(b?.error).toContain("boom");
  });

  it("单台超时 ⇒ ok=false(timeout),整体不 timedOut", async () => {
    const r = await teardownWithBudget(
      [T("a")],
      () => new Promise(() => { /* never */ }),
      { ...BUDGET, perDeviceMs: 40, totalMs: 1_000 },
    );
    expect(r.timedOut).toBe(false);
    expect(r.outcomes[0].ok).toBe(false);
    expect(r.outcomes[0].error).toContain("timeout");
  });

  it("总预算先到 ⇒ 未完成标 skipped、timedOut=true", async () => {
    const r = await teardownWithBudget(
      [T("a"), T("b")],
      () => sleep(300),
      { ...BUDGET, perDeviceMs: 500, totalMs: 60 },
    );
    expect(r.timedOut).toBe(true);
    expect(r.outcomes.length).toBe(2);
    expect(r.outcomes.every((o) => o.skipped === true)).toBe(true);
  });

  it("真并行:3 台各 40ms 总耗时接近 40ms", async () => {
    const r = await teardownWithBudget(
      [T("a"), T("b"), T("c")],
      () => sleep(40),
      { ...BUDGET, perDeviceMs: 300, totalMs: 1_000 },
    );
    expect(r.outcomes.every((o) => o.ok)).toBe(true);
    expect(r.elapsedMs).toBeLessThan(120);
  });

  it("开关关闭 ⇒ 立即空返回", async () => {
    const r = await teardownWithBudget([T("a")], async () => { throw new Error("不应被调用"); }, { ...BUDGET, enabled: false });
    expect(r.outcomes).toEqual([]);
    expect(r.timedOut).toBe(false);
  });
});

describe("shutdownTeardownBudgetFromEnv", () => {
  it("缺省值", () => {
    expect(shutdownTeardownBudgetFromEnv({})).toEqual({ enabled: true, perDeviceMs: 3_000, totalMs: 6_000 });
  });
  it("=0 关闭", () => {
    expect(shutdownTeardownBudgetFromEnv({ MF_SHUTDOWN_TEARDOWN: "0" }).enabled).toBe(false);
  });
  it("合法覆盖", () => {
    const c = shutdownTeardownBudgetFromEnv({
      MF_SHUTDOWN_TEARDOWN_PER_DEVICE_MS: "4000",
      MF_SHUTDOWN_TEARDOWN_TOTAL_MS: "8000",
    });
    expect(c.perDeviceMs).toBe(4_000);
    expect(c.totalMs).toBe(8_000);
  });
  it("非法回落、越界收敛", () => {
    const c = shutdownTeardownBudgetFromEnv({
      MF_SHUTDOWN_TEARDOWN_PER_DEVICE_MS: "abc",
      MF_SHUTDOWN_TEARDOWN_TOTAL_MS: "1",
    });
    expect(c.perDeviceMs).toBe(3_000);
    expect(c.totalMs).toBe(1_000); // 下限
    expect(shutdownTeardownBudgetFromEnv({ MF_SHUTDOWN_TEARDOWN_TOTAL_MS: "999999" }).totalMs).toBe(20_000);
  });
});

describe("listActiveBridgeTeardownTargets", () => {
  afterEach(() => resetBridgeRouteReconcilerForTest());

  it("按 token 去重并保留路由顺序", () => {
    setBridgeRoutesForTest(new Map([
      ["g1", [
        { deviceId: "d1", socketPath: "/tmp/a", token: "t1", protocol: "raop" },
        { deviceId: "d1", socketPath: "/tmp/a2", token: "t1", protocol: "raop" },
        { deviceId: "d2", socketPath: "/tmp/b", token: "t2", protocol: "raop" },
      ]],
      ["g2", [
        { deviceId: "d2", socketPath: "/tmp/c", token: "t2", protocol: "raop" },
      ]],
    ]));
    expect(listActiveBridgeTeardownTargets()).toEqual([
      { deviceId: "d1", token: "t1" },
      { deviceId: "d2", token: "t2" },
    ]);
  });
});
