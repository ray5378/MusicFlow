// 2026-12-02 用户确认:移除「重连尝试用尽 / 30s 恢复窗 ⇒ 永久 give-up」。
// 传输死亡后改为**慢速无限重试**:30s 起步、退避封顶 60s;设备恢复即归零。
// 本文件钉死:① 首次/后续都能排程;② 不再有 give-up 状态;③ debug 注入口只喂
// liveness 基线;④ manager 级 debug 口按 deviceId 命中。
import "../plugins/_env.js";

import { afterEach, describe, expect, it, vi } from "vitest";
import { bridgeSocketPath } from "../../src/services/airplay/bridgeChannel.js";
import { BridgeSession, BridgeSessionManager } from "../../src/services/airplay/bridgeSession.js";

const sessions: BridgeSession[] = [];
const logSpy = vi.hoisted(() => vi.fn());
vi.mock("../../src/utils/logger.js", async (io) => ({
  ...(await io<Record<string, unknown>>()),
  createLogger: () => ({ info: logSpy, warn: logSpy, error: logSpy, debug: logSpy }),
}));

function mk(): BridgeSession {
  const n = Math.floor(Math.random() * 1e9);
  const s = new BridgeSession({
    deviceId: `tu-${n}`,
    token: `tu-${n}`,
    protocol: "raop",
    socketPath: bridgeSocketPath(`tu-${n}`, `tu-${n}`),
    dry: true,
    waitDataMs: 50,
  });
  sessions.push(s);
  return s;
}

afterEach(async () => {
  while (sessions.length > 0) await sessions.pop()!.stop().catch(() => {});
  logSpy.mockClear();
});

const giveUpLines = () =>
  logSpy.mock.calls.map((c) => c.map(String).join(" ")).filter((l) => l.includes("raop transport give-up"));

describe("传输重连:慢速无限重试(不再 give-up)", () => {
  it("① 首次死亡 ⇒ 排程 + attempt=1,无 give-up", () => {
    const s = mk();
    const any = s as any;
    any.scheduleRaopReconnect("test-first-death");
    expect(any.transportGivenUp).toBeUndefined();
    expect(any.raopReconnectTimer).not.toBeNull();
    expect(any.raopReconnectAttempt).toBe(1);
    expect(giveUpLines().length).toBe(0);
    clearTimeout(any.raopReconnectTimer);
  });

  it("② 连续排程仍会继续(attempt 增长),不产生 give-up 日志", () => {
    const s = mk();
    const any = s as any;
    for (let i = 0; i < 5; i++) {
      any.raopReconnectTimer = null;
      any.scheduleRaopReconnect(`test-retry-${i}`);
      expect(any.raopReconnectTimer).not.toBeNull();
      clearTimeout(any.raopReconnectTimer);
    }
    expect(any.raopReconnectAttempt).toBe(5);
    expect(giveUpLines().length).toBe(0);
  });

  it("③ debugMarkRecovery 只喂 liveness 基线,不再写恢复守卫窗", () => {
    const s = mk();
    const any = s as any;
    any.player = { lastTimingAt: 0 };
    const before = Date.now();
    any.debugMarkRecovery();
    expect(any.lastRecoveryAtMs).toBeUndefined();
    expect((any.player as { lastTimingAt: number }).lastTimingAt).toBeGreaterThanOrEqual(before);
  });

  it("④ manager 级 debug 口:按 deviceId 命中,未命中返回 false", () => {
    const s = mk();
    const any = s as any;
    const m = new BridgeSessionManager();
    (m as unknown as { sessions: Map<string, unknown> }).sessions.set("tok", s);
    expect(m.debugReconnect(any.opts.deviceId, "inject")).toBe(true);
    clearTimeout((any as { raopReconnectTimer: NodeJS.Timeout }).raopReconnectTimer);
    expect(m.debugMarkRecovery(any.opts.deviceId)).toBe(true);
    expect(m.debugReconnect("no-such-dev", "inject")).toBe(false);
    expect(m.debugMarkRecovery("no-such-dev")).toBe(false);
  });
});
