// 2026-12-04 对齐 MA:传输恢复后 30s 内二次故障 ⇒ give-up(摘桥,本曲不重入)。
// 未恢复过的连续失败仍按 2026-12-02 口径慢速无限重试(首次 30s、其后 60s 封顶)。
// 本文件钉死:① 首次死亡可排程;② 恢复后 30s 内再断 ⇒ give-up 且不再排程;
// ③ 超过 30s / 干净曲终 EOF ⇒ 不触发;④ debug 注入口同步写恢复时刻。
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

describe("传输重连:30s 二次故障窗(对齐 MA)", () => {
  it("① 首次死亡(从未恢复过)⇒ 排程 + attempt=1,无 give-up", () => {
    const s = mk();
    const any = s as any;
    any.scheduleRaopReconnect("test-first-death");
    expect(any.transportGivenUp).toBe(false);
    expect(any.raopReconnectTimer).not.toBeNull();
    expect(any.raopReconnectAttempt).toBe(1);
    expect(giveUpLines().length).toBe(0);
    clearTimeout(any.raopReconnectTimer);
  });

  it("② 恢复成功 30s 内再次断流 ⇒ give-up,不排程", () => {
    const s = mk();
    const any = s as any;
    any.lastTransportRecoveryAtMs = Date.now() - 5_000;
    any.scheduleRaopReconnect("test-second-failure");
    expect(any.transportGivenUp).toBe(true);
    expect(any.transportGiveUpReason).toBe("test-second-failure");
    expect(any.raopReconnectTimer).toBeNull();
    expect(any.raopReconnectAttempt).toBe(0);
    expect(giveUpLines().length).toBe(1);
  });

  it("③ 恢复成功超过 30s 再断流 ⇒ 正常排程,不 give-up", () => {
    const s = mk();
    const any = s as any;
    any.lastTransportRecoveryAtMs = Date.now() - 31_000;
    any.scheduleRaopReconnect("test-late-failure");
    expect(any.transportGivenUp).toBe(false);
    expect(any.raopReconnectTimer).not.toBeNull();
    expect(any.raopReconnectAttempt).toBe(1);
    expect(giveUpLines().length).toBe(0);
    clearTimeout(any.raopReconnectTimer);
  });

  it("④ 干净曲终 EOF(clean)在窗口内也不触发 give-up", () => {
    const s = mk();
    const any = s as any;
    any.lastTransportRecoveryAtMs = Date.now() - 5_000;
    any.scheduleRaopReconnect("stream ended", { clean: true });
    expect(any.transportGivenUp).toBe(false);
    expect(any.raopReconnectTimer).not.toBeNull();
    expect(giveUpLines().length).toBe(0);
    clearTimeout(any.raopReconnectTimer);
  });

  it("⑤ give-up 后再次断流:幂等,不重连、不重复放弃", () => {
    const s = mk();
    const any = s as any;
    any.lastTransportRecoveryAtMs = Date.now() - 1_000;
    any.scheduleRaopReconnect("test-first");
    expect(any.transportGivenUp).toBe(true);
    any.scheduleRaopReconnect("test-again");
    expect(any.raopReconnectTimer).toBeNull();
    expect(giveUpLines().length).toBe(1);
  });

  it("⑥ debugMarkRecovery 写入恢复时刻并清除放弃态", () => {
    const s = mk();
    const any = s as any;
    any.player = { lastTimingAt: 0 };
    const before = Date.now();
    any.debugMarkRecovery();
    expect(any.lastTransportRecoveryAtMs).toBeGreaterThanOrEqual(before);
    expect(any.transportGivenUp).toBe(false);
    expect((any.player as { lastTimingAt: number }).lastTimingAt).toBeGreaterThanOrEqual(before);
  });

  it("⑦ manager 级 debug 口:按 deviceId 命中,未命中返回 false", () => {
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
