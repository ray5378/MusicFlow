// 2026-12-02 看门狗回归:移除熔断/give-up 后的重连节流。
// 钉死:首次 30s、之后固定 60s、无限次、累加失败不 disabled、已关闭/已排程不重复排。
import "../plugins/_env.js";

import { afterEach, describe, expect, it, vi } from "vitest";
import { BridgeSession } from "../../src/services/airplay/bridgeSession.js";

function fakeSession() {
  // 不构造真实会话(避免定时器/网络副作用),只借用 scheduleRaopReconnect 的字段。
  const s = Object.create(BridgeSession.prototype) as any;
  s.closed = false;
  s.deviceId = "bk-dev";
  s.raopReconnectTimer = null;
  s.raopReconnectAttempt = 0;
  s.reconnectRaop = vi.fn(async () => {});
  return s;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("scheduleRaopReconnect:30s → 60s 慢速无限重试", () => {
  it("首次 29.999s 不发,30.000s 才触发", async () => {
    vi.useFakeTimers();
    const s = fakeSession();
    s.scheduleRaopReconnect("first");
    expect(s.raopReconnectAttempt).toBe(1);
    expect(s.raopReconnectTimer).not.toBeNull();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(s.reconnectRaop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(s.reconnectRaop).toHaveBeenCalledTimes(1);
    expect(s.raopReconnectTimer).toBeNull();
  });

  it("第 2 次起固定 60s(不做 30s 以下抖动)", async () => {
    vi.useFakeTimers();
    const s = fakeSession();
    s.scheduleRaopReconnect("first");
    await vi.advanceTimersByTimeAsync(30_000);
    s.scheduleRaopReconnect("second");
    expect(s.raopReconnectAttempt).toBe(2);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(s.reconnectRaop).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.reconnectRaop).toHaveBeenCalledTimes(2);
  });

  it("★ 失败 20 次仍继续排程:不退避到 30min,也从不 disabled", async () => {
    vi.useFakeTimers();
    const s = fakeSession();
    for (let i = 0; i < 20; i++) {
      s.scheduleRaopReconnect(`retry-${i}`);
      expect(s.raopReconnectTimer).not.toBeNull();
      expect(s.transportGivenUp).toBeUndefined();
      await vi.advanceTimersByTimeAsync(i === 0 ? 30_000 : 60_000);
    }
    expect(s.raopReconnectAttempt).toBe(20);
    expect(s.reconnectRaop).toHaveBeenCalledTimes(20);
  });

  it("已排程时重复调用不重复排(jitter 期间只保留一个计时器)", () => {
    const s = fakeSession();
    s.scheduleRaopReconnect("a");
    s.scheduleRaopReconnect("b");
    expect(s.raopReconnectAttempt).toBe(1);
    clearTimeout(s.raopReconnectTimer);
    s.raopReconnectTimer = null;
  });

  it("会话已关闭 ⇒ 不再排程", () => {
    const s = fakeSession();
    s.closed = true;
    s.scheduleRaopReconnect("closed");
    expect(s.raopReconnectAttempt).toBe(0);
    expect(s.raopReconnectTimer).toBeNull();
  });
});
