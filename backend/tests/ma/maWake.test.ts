// ==================== MA 唤醒窗口:MF 侧调用契约 ====================
// 契约另一端是 mf-ma 的 `ma_host.py::mf_wake`（`musicflow/wake`）。本守卫钉死三件事：
//   1. 只在「音流被触发」且目标不可用时开窗；AirPlay 例外（available 恒 true ⇒ 无条件探一次）；
//   2. 目标重新出现在 players/all 且 available ⇒ 发 `ttl_s=0` 提前关窗；
//   3. 旧 shim 没有该命令（MaApiError code=12）⇒ 只降级一次，绝不影响播放路径。
// 为什么不能靠 MA 自己恢复：见 services/ma/wake.ts 文件头（三协议实测证据链）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface View {
  kind: string;
  maPlayerId: string;
  available: boolean;
  protocolId?: string;
  deviceId?: string;
}

const runtime = vi.hoisted(() => ({
  client: null as unknown as { command: ReturnType<typeof vi.fn> } | null,
  sync: null as unknown as {
    currentDevices: unknown[];
    syncNow: ReturnType<typeof vi.fn>;
  } | null,
}));

vi.mock("../../src/services/ma/runtime.js", () => ({
  getMaClient: () => runtime.client,
  getMaDeviceSync: () => runtime.sync,
}));

import { MaApiError } from "../../src/services/ma/client.js";
import {
  activeMaWakes,
  isMaWakeUnsupported,
  resetMaWakes,
  rescanWithWake,
  syncMaWakes,
  WAKE_COMMAND,
  wakeOnFlowWait,
  wakeOnScan,
  wakeOnStreamStart,
} from "../../src/services/ma/wake.js";

function fakeClient(
  handler?: (name: string, args: Record<string, unknown>) => unknown,
): { command: ReturnType<typeof vi.fn> } {
  return {
    command: vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (handler) return handler(name, args);
      return { ok: true, active: true };
    }),
  };
}

function setDevices(list: View[]): void {
  runtime.sync = { currentDevices: list, syncNow: vi.fn(async () => undefined) };
}

function calls(client: { command: ReturnType<typeof vi.fn> }): Array<Record<string, unknown>> {
  return client.command.mock.calls.map((call) => call[1] as Record<string, unknown>);
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  resetMaWakes();
  runtime.client = fakeClient();
  setDevices([]);
});

afterEach(() => {
  resetMaWakes();
  runtime.client = null;
  runtime.sync = null;
  vi.useRealTimers();
});

describe("wakeOnStreamStart:音流触发才开窗", () => {
  it("DLNA 离线 → 开 180s 窗口(proto/target/ttl 与 shim 契约一致)", async () => {
    setDevices([{ kind: "dlna", maPlayerId: "up-a", available: false }]);
    const client = runtime.client as { command: ReturnType<typeof vi.fn> };

    expect(await wakeOnStreamStart("dlna", "up-a")).toBe(true);

    expect(client.command).toHaveBeenCalledTimes(1);
    expect(client.command.mock.calls[0][0]).toBe(WAKE_COMMAND);
    expect(client.command.mock.calls[0][1]).toEqual({
      proto: "dlna",
      target: "up-a",
      ttl_s: 180,
    });
    expect(activeMaWakes()).toEqual([{ kind: "dlna", target: "up-a", ttlS: 180 }]);
  });

  it("MA 认为在线 → 不开窗(不掺和原生链路)", async () => {
    setDevices([{ kind: "dlna", maPlayerId: "up-a", available: true }]);
    const client = runtime.client as { command: ReturnType<typeof vi.fn> };

    expect(await wakeOnStreamStart("dlna", "up-a")).toBe(false);
    expect(client.command).not.toHaveBeenCalled();
    expect(activeMaWakes()).toEqual([]);
  });

  it("Sendspin 离线 → 同样开窗(MF 传 MA player id,shim 自己按 protocol_parent_id 找子播放器)", async () => {
    setDevices([{ kind: "sendspin", maPlayerId: "esp32-meet", available: false }]);
    const client = runtime.client as { command: ReturnType<typeof vi.fn> };

    expect(await wakeOnStreamStart("sendspin", "esp32-meet")).toBe(true);
    expect(calls(client)[0]).toEqual({ proto: "sendspin", target: "esp32-meet", ttl_s: 180 });
  });

  it("同一目标重复触发 → 不重复下发", async () => {
    setDevices([{ kind: "dlna", maPlayerId: "up-a", available: false }]);
    const client = runtime.client as { command: ReturnType<typeof vi.fn> };

    await wakeOnStreamStart("dlna", "up-a");
    await wakeOnStreamStart("dlna", "up-a");
    expect(client.command).toHaveBeenCalledTimes(1);
  });

  it("AirPlay:available 恒 true 也要探一次(短窗 30s),且 60s 内不重复", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T23:40:00+08:00"));
    setDevices([{ kind: "airplay", maPlayerId: "up-b", available: true }]);
    const client = runtime.client as { command: ReturnType<typeof vi.fn> };

    expect(await wakeOnStreamStart("airplay", "up-b", { probe: true })).toBe(true);
    expect(calls(client)[0]).toEqual({ proto: "airplay", target: "up-b", ttl_s: 30 });

    expect(await wakeOnStreamStart("airplay", "up-b", { probe: true })).toBe(false);
    expect(client.command).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date("2026-12-08T23:41:05+08:00"));
    expect(await wakeOnStreamStart("airplay", "up-b", { probe: true })).toBe(true);
    expect(client.command).toHaveBeenCalledTimes(2);
  });
});

describe("wakeOnFlowWait:音流等待阶段按成员保活唤醒窗口", () => {
  it("AirPlay:即便快照 available=true 也开 30s 窗(available 不可信);活跃期内不重复下发", async () => {
    setDevices([{ kind: "airplay", maPlayerId: "up-b", available: true }]);
    const client = runtime.client as { command: ReturnType<typeof vi.fn> };

    expect(await wakeOnFlowWait("airplay", "up-b")).toBe(true);
    expect(calls(client)[0]).toEqual({ proto: "airplay", target: "up-b", ttl_s: 30 });

    // 等待循环下一轮(仍在 30s 活跃窗内)不再打第二条命令
    expect(await wakeOnFlowWait("airplay", "up-b")).toBe(true);
    expect(client.command).toHaveBeenCalledTimes(1);
  });

  it("AirPlay:没有 60s 探测节流,窗口到期后下一轮立即重开(等待期间持续催发现)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T20:00:00+08:00"));
    setDevices([{ kind: "airplay", maPlayerId: "up-b", available: false }]);
    const client = runtime.client as { command: ReturnType<typeof vi.fn> };

    expect(await wakeOnFlowWait("airplay", "up-b")).toBe(true);
    expect(client.command).toHaveBeenCalledTimes(1);

    // 只过 35s(仍落在 wakeOnStreamStart 的 60s 探测节流窗内)——flow 等待必须能重开
    vi.setSystemTime(new Date("2026-12-18T20:00:35+08:00"));
    expect(await wakeOnFlowWait("airplay", "up-b")).toBe(true);
    expect(client.command).toHaveBeenCalledTimes(2);
  });

  it("Sendspin:target 传协议侧 client id(不是 universal id),开 30s 窗", async () => {
    setDevices([
      { kind: "sendspin", deviceId: "CID1", protocolId: "CID1", maPlayerId: "up-s", available: false },
    ]);
    const client = runtime.client as { command: ReturnType<typeof vi.fn> };

    expect(await wakeOnFlowWait("sendspin", "CID1")).toBe(true);
    expect(calls(client)[0]).toEqual({ proto: "sendspin", target: "CID1", ttl_s: 30 });
  });

  it("Sendspin:快照已 available → 不开窗(已连着,别重复拨号)", async () => {
    setDevices([
      { kind: "sendspin", deviceId: "CID1", protocolId: "CID1", maPlayerId: "up-s", available: true },
    ]);
    const client = runtime.client as { command: ReturnType<typeof vi.fn> };

    expect(await wakeOnFlowWait("sendspin", "CID1")).toBe(false);
    expect(client.command).not.toHaveBeenCalled();
  });

  it("Sendspin 上线(按 protocolId/deviceId 匹配) ⇒ syncMaWakes 也能提前关窗", async () => {
    setDevices([
      { kind: "sendspin", deviceId: "CID1", protocolId: "CID1", maPlayerId: "up-s", available: false },
    ]);
    const client = runtime.client as { command: ReturnType<typeof vi.fn> };
    await wakeOnFlowWait("sendspin", "CID1");

    syncMaWakes([
      { kind: "sendspin", deviceId: "CID1", protocolId: "CID1", maPlayerId: "up-s", available: true },
    ] as never);
    await flush();

    expect(calls(client)[1]).toEqual({ proto: "sendspin", target: "CID1", ttl_s: 0 });
    expect(activeMaWakes()).toEqual([]);
  });
});

describe("syncMaWakes:上线即提前关窗", () => {
  it("目标重新 available → 发 ttl_s=0 并清空登记", async () => {
    setDevices([{ kind: "dlna", maPlayerId: "up-a", available: false }]);
    const client = runtime.client as { command: ReturnType<typeof vi.fn> };
    await wakeOnStreamStart("dlna", "up-a");

    syncMaWakes([{ kind: "dlna", maPlayerId: "up-a", available: true }]);
    await flush();

    expect(client.command).toHaveBeenCalledTimes(2);
    expect(calls(client)[1]).toEqual({ proto: "dlna", target: "up-a", ttl_s: 0 });
    expect(activeMaWakes()).toEqual([]);
  });

  it("还有别的协议挂着 → 不被误关", async () => {
    setDevices([
      { kind: "dlna", maPlayerId: "up-a", available: false },
      { kind: "sendspin", maPlayerId: "esp32-meet", available: false },
    ]);
    const client = runtime.client as { command: ReturnType<typeof vi.fn> };
    await wakeOnStreamStart("dlna", "up-a");
    await wakeOnStreamStart("sendspin", "esp32-meet");

    // 只有 sendspin 上线：dlna 的窗口必须继续拨
    syncMaWakes([
      { kind: "dlna", maPlayerId: "up-a", available: false },
      { kind: "sendspin", maPlayerId: "esp32-meet", available: true },
    ]);
    await flush();

    const closes = calls(client).filter((args) => args.ttl_s === 0);
    expect(closes).toEqual([{ proto: "sendspin", target: "esp32-meet", ttl_s: 0 }]);
    expect(activeMaWakes().map((w) => w.kind)).toEqual(["dlna"]);
  });

  it("到期登记只做本地清理,不再发命令(shim 自己会到点收回)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T23:40:00+08:00"));
    setDevices([{ kind: "dlna", maPlayerId: "up-a", available: false }]);
    const client = runtime.client as { command: ReturnType<typeof vi.fn> };
    await wakeOnStreamStart("dlna", "up-a");

    vi.setSystemTime(new Date("2026-12-08T23:44:00+08:00"));
    syncMaWakes([]);
    // 超时分支不发命令、也不起任何异步任务，不需要 flush(fake timers 下 setTimeout 不会跑)

    expect(client.command).toHaveBeenCalledTimes(1);
    expect(activeMaWakes()).toEqual([]);
  });
});

describe("兼容与降级", () => {
  it("旧 shim(code=12) → 只降级一次,之后不再发命令、也不抛", async () => {
    setDevices([{ kind: "dlna", maPlayerId: "up-a", available: false }]);
    const client = fakeClient(() => {
      throw new MaApiError(12, "Invalid or unsupported command: musicflow/wake");
    });
    runtime.client = client;

    expect(await wakeOnStreamStart("dlna", "up-a")).toBe(false);
    expect(isMaWakeUnsupported()).toBe(true);

    expect(await wakeOnStreamStart("dlna", "up-a")).toBe(false);
    expect(client.command).toHaveBeenCalledTimes(1);
  });

  it("连接类错误 → 吞掉、可重试(不标记 unsupported)", async () => {
    setDevices([{ kind: "dlna", maPlayerId: "up-a", available: false }]);
    const client = fakeClient(() => {
      throw new Error("socket hang up");
    });
    runtime.client = client;

    expect(await wakeOnStreamStart("dlna", "up-a")).toBe(false);
    expect(isMaWakeUnsupported()).toBe(false);

    runtime.client = fakeClient();
    expect(await wakeOnStreamStart("dlna", "up-a")).toBe(true);
  });

  it("shim 回 ok:false → 视为失败、不登记窗口", async () => {
    setDevices([{ kind: "dlna", maPlayerId: "up-a", available: false }]);
    runtime.client = fakeClient(() => ({ ok: false, error: "unknown target" }));

    expect(await wakeOnStreamStart("dlna", "up-a")).toBe(false);
    expect(activeMaWakes()).toEqual([]);
  });
});

describe("扫描按钮:接协议发现而不是只重拉台账", () => {
  it("DLNA 开一个代表窗口(shim 是 provider 级 SSDP,多开只会重复发 M-SEARCH)", async () => {
    setDevices([
      { kind: "dlna", maPlayerId: "up-a", available: false },
      { kind: "dlna", maPlayerId: "up-b", available: false },
      { kind: "dlna", maPlayerId: "up-c", available: true },
    ]);
    const client = runtime.client as { command: ReturnType<typeof vi.fn> };

    expect(await wakeOnScan("dlna")).toBe(1);
    expect(client.command).toHaveBeenCalledTimes(1);
    expect(calls(client)[0].ttl_s).toBe(30);
  });

  it("AirPlay 逐台开窗(定向查询是每台一条)", async () => {
    setDevices([
      { kind: "airplay", maPlayerId: "up-a", available: true },
      { kind: "airplay", maPlayerId: "up-b", available: true },
    ]);
    const client = runtime.client as { command: ReturnType<typeof vi.fn> };

    expect(await wakeOnScan("airplay")).toBe(2);
    expect(client.command).toHaveBeenCalledTimes(2);
  });

  it("rescanWithWake 在旧 shim 上退回老行为(只 syncNow)", async () => {
    setDevices([{ kind: "dlna", maPlayerId: "up-a", available: false }]);
    runtime.client = fakeClient(() => {
      throw new MaApiError(12, "Invalid or unsupported command: musicflow/wake");
    });
    const sync = runtime.sync as { syncNow: ReturnType<typeof vi.fn> };

    expect(await rescanWithWake("dlna", () => 7)).toBe(7);
    expect(sync.syncNow).toHaveBeenCalled();
  });

  it("rescanWithWake 台账有变化就提前返回,不把按钮按满超时", async () => {
    setDevices([{ kind: "dlna", maPlayerId: "up-a", available: false }]);
    let count = 2;
    const sync = runtime.sync as { syncNow: ReturnType<typeof vi.fn> };
    sync.syncNow.mockImplementation(async () => {
      count = 3;
    });

    const started = Date.now();
    expect(await rescanWithWake("dlna", () => count, 5000)).toBe(3);
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it("rescanWithWake 无变化时到超时返回当前计数", async () => {
    setDevices([{ kind: "dlna", maPlayerId: "up-a", available: false }]);
    const started = Date.now();

    expect(await rescanWithWake("dlna", () => 2, 1200)).toBe(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1100);
  });
});
