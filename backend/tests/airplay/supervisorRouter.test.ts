// ==================== AirPlay 子进程宿主接线(supervisor.ts) ====================
//
// 本轮补测(supervisor.ts 基线 8.53%):该文件只做「通用 rendererHost 宿主」与
// AirPlay 业务之间的接线 —— 事件分发(sessionEnded / bridgePaceBump / bridgeStats /
// idleReclaim)、子进程崩溃后重建桥路由、以及按 deviceId 路由的 supervisor 表。
// 这些语义都不依赖真的 fork 子进程,因此把通用宿主换成本文件内的 FakeHost,
// 直接驱动它保存的 opts 回调来钉死接线行为(真实网络/子进程由 rendererHost 自己的
// 测试覆盖)。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const H = vi.hoisted(() => {
  const hosts: any[] = [];
  const sendRpc = vi.fn(async (..._a: any[]): Promise<any> => undefined);
  let rpcResult: any = undefined;
  class FakeHost {
    opts: any;
    hooks: any = null;
    running = false;
    rpcCalls: Array<[string, unknown]> = [];
    mirror: any;
    constructor(opts: any) {
      this.opts = opts;
      this.mirror = opts.initialMirror;
      hosts.push(this);
    }
    setHooks(h: any) { this.hooks = h; }
    isRunning() { return this.running; }
    async start() { this.running = true; }
    async stop() { this.running = false; }
    async rpc(op: string, payload?: unknown) { this.rpcCalls.push([op, payload]); return rpcResult; }
  }
  return { hosts, sendRpc, FakeHost, setRpcResult: (v: any) => { rpcResult = v; } };
});

vi.mock("../../src/services/rendererHost/index.js", () => ({
  RendererHostSupervisor: H.FakeHost,
  resolveChildEntry: () => "/fake/child.js",
}));
// supervisor.ts 的 bridgePaceBump / bridgeHealth 转发是动态 import,替身掉以避免
// 拉起真实 sendspin 宿主(本测试只断言「转发到了」)。
vi.mock("../../src/services/sendspin/supervisor.js", () => ({
  sendspinSupervisor: { rpc: H.sendRpc },
}));

import { bridgeHealth } from "../../src/services/airplay/bridgeHealth.js";
import {
  createAirplaySupervisor,
  AirplaySupervisorRouter,
} from "../../src/services/airplay/supervisor.js";

beforeEach(() => {
  H.hosts.length = 0;
  H.sendRpc.mockClear();
  H.setRpcResult(undefined);
  bridgeHealth.reset();
  delete process.env.MF_PLAYER_ISOLATION;
});

afterEach(() => {
  bridgeHealth.reset();
  delete process.env.MF_PLAYER_ISOLATION;
});

// ---------------------------------------------------------------------------
describe("AirplaySupervisor:宿主选项与业务回调", () => {
  it("构造参数:name/logName/childEnv/镜像初值", () => {
    const sup: any = createAirplaySupervisor("d1");
    expect(sup.opts.name).toBe("airplay");
    expect(sup.opts.logName).toBe("Airplay-supervisor");
    expect(sup.opts.childEnv).toEqual({ MUSICFLOW_AIRPLAY_CHILD: "1" });
    expect(sup.opts.initialMirror.sessions.size).toBe(0);
    expect(sup.deviceKey).toBe("d1");
    expect((createAirplaySupervisor() as any).deviceKey).toBe("_legacy");
  });

  it("applyState:按 deviceId 重建镜像;describeMirror 报会话数", () => {
    const sup: any = createAirplaySupervisor("d1");
    sup.opts.applyState(sup.mirror, {
      sessions: [{ deviceId: "a", token: "t1" }, { deviceId: "b", token: "t2" }],
    });
    expect([...sup.mirror.sessions.keys()]).toEqual(["a", "b"]);
    expect(sup.mirror.sessions.get("a").token).toBe("t1");
    expect(sup.opts.describeMirror(sup.mirror)).toBe("sessions=2");
  });

  it("onChildReady:首启(respawn=false)不重建;崩溃重启按 deviceKey 只重建自己", () => {
    const legacy: any = createAirplaySupervisor("_legacy");
    const hooks = { onBridgeChildRestarted: vi.fn() };
    legacy.setHooks(hooks);
    legacy.opts.onChildReady({ respawn: false });
    expect(hooks.onBridgeChildRestarted).not.toHaveBeenCalled();
    legacy.opts.onChildReady({ respawn: true });
    expect(hooks.onBridgeChildRestarted).toHaveBeenCalledWith(undefined);

    const sup: any = createAirplaySupervisor("dev-9");
    const hooks2 = { onBridgeChildRestarted: vi.fn() };
    sup.setHooks(hooks2);
    sup.opts.onChildReady({ respawn: true });
    expect(hooks2.onBridgeChildRestarted).toHaveBeenCalledWith("dev-9");
  });

  it("onChildReady:业务回调抛错不拖垮宿主", () => {
    const sup: any = createAirplaySupervisor("d1");
    sup.setHooks({ onBridgeChildRestarted: () => { throw new Error("boom"); } });
    expect(() => sup.opts.onChildReady({ respawn: true })).not.toThrow();
  });

  it("sessionEnded:deviceId 与完整 info(current/落点)原样转交,抛错被吞", () => {
    const sup: any = createAirplaySupervisor("d1");
    const hooks = { onSessionEnded: vi.fn() };
    sup.setHooks(hooks);
    const ev = { t: "sessionEnded", deviceId: "d1", current: true, positionSec: 12.5, durationSec: 200, loudnessStderr: "x" };
    sup.opts.onEvent(ev, hooks);
    expect(hooks.onSessionEnded).toHaveBeenCalledWith("d1", ev);

    sup.setHooks({ onSessionEnded: () => { throw new Error("boom"); } });
    expect(() => sup.opts.onEvent(ev, { onSessionEnded: () => { throw new Error("boom"); } })).not.toThrow();
  });

  it("bridgePaceBump:经主进程中转给 sendspin 子进程(ms/deficitMs 原样)", async () => {
    const sup: any = createAirplaySupervisor("d1");
    sup.opts.onEvent({ t: "bridgePaceBump", ms: 300, deficitMs: 50 }, {});
    await vi.waitFor(() => {
      expect(H.sendRpc).toHaveBeenCalledWith("paceBump", { ms: 300, deficitMs: 50 });
    });
  });

  it("bridgePaceBump:转发失败只留 warn,不抛", async () => {
    H.sendRpc.mockRejectedValueOnce(new Error("sendspin down"));
    const sup: any = createAirplaySupervisor("d1");
    expect(() => sup.opts.onEvent({ t: "bridgePaceBump", ms: 1, deficitMs: 0 }, {})).not.toThrow();
    await vi.waitFor(() => expect(H.sendRpc).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
  });

  it("bridgeStats:先落本地健康表,再把 min/backlog/deviceLead 转发给泵", async () => {
    const sup: any = createAirplaySupervisor("d1");
    sup.opts.onEvent(
      {
        t: "bridgeStats",
        deviceId: "d1",
        inQueueMs: 5000,
        backlogMs: 4000,
        deviceLeadMs: 2000,
        isAp2: false,
        actualSendAtUs: 1_000_000,
        firstFrameTsUs: 2_000_000,
        firstPacketLeadUs: 0,
        commandedAnchorUs: 0,
      },
      {},
    );
    expect(bridgeHealth.min()).toBe(5000);
    expect(bridgeHealth.backlogs()).toEqual({ d1: 4000 });
    expect(bridgeHealth.deviceLeads()).toEqual({ d1: 2000 });
    await vi.waitFor(() => {
      expect(H.sendRpc).toHaveBeenCalledWith("bridgeHealth", {
        minInQueueMs: 5000,
        backlogMs: { d1: 4000 },
        deviceLeadMs: { d1: 2000 },
      });
    });
  });

  it("bridgeStats:AP2 会话不做 first-ts 提前量留痕(仍转发水位)", async () => {
    const sup: any = createAirplaySupervisor("d1");
    sup.opts.onEvent(
      { t: "bridgeStats", deviceId: "d1", inQueueMs: 3000, backlogMs: 3000, deviceLeadMs: 0, isAp2: true, actualSendAtUs: 10, firstFrameTsUs: 20, firstPacketLeadUs: 0, commandedAnchorUs: 0 },
      {},
    );
    await vi.waitFor(() => expect(H.sendRpc).toHaveBeenCalled());
  });

  it("bridgeStats:无有效水位(非有限且无 backlog)不转发", async () => {
    const sup: any = createAirplaySupervisor("d1");
    sup.opts.onEvent(
      { t: "bridgeStats", deviceId: "d1", inQueueMs: Number.NaN, backlogMs: Number.NaN, deviceLeadMs: Number.NaN, isAp2: false, actualSendAtUs: null, firstFrameTsUs: null, firstPacketLeadUs: 0, commandedAnchorUs: 0 },
      {},
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(H.sendRpc).not.toHaveBeenCalled();
  });

  it("idleReclaim:转交 hooks;抛错不影响子进程", () => {
    const sup: any = createAirplaySupervisor("d1");
    const hooks = { onIdleReclaim: vi.fn() };
    sup.setHooks(hooks);
    sup.opts.onEvent({ t: "idleReclaim", idleMs: 180_000 }, hooks);
    expect(hooks.onIdleReclaim).toHaveBeenCalledWith(180_000);
    expect(() => sup.opts.onEvent({ t: "idleReclaim", idleMs: 1 }, { onIdleReclaim: () => { throw new Error("x"); } })).not.toThrow();
  });

  it("未知事件类型:静默忽略", () => {
    const sup: any = createAirplaySupervisor("d1");
    expect(() => sup.opts.onEvent({ t: "unknown" }, {})).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
describe("AirplaySupervisorRouter:单宿主 / 按设备隔离", () => {
  it("非隔离模式(MF_PLAYER_ISOLATION=0):start 预热 _legacy,mirror/isRunning 走它", async () => {
    process.env.MF_PLAYER_ISOLATION = "0";
    const r = new AirplaySupervisorRouter();
    expect(r.isRunning()).toBe(false);
    expect(r.mirror.sessions.size).toBe(0);
    await r.start();
    expect(H.hosts).toHaveLength(1);
    expect(H.hosts[0].running).toBe(true);
    expect(r.isRunning()).toBe(true);
    expect(r.mirror).toBe(H.hosts[0].mirror);
  });

  it("隔离模式(默认):start 不预热;rpc 按 deviceId 懒建宿主", async () => {
    const r = new AirplaySupervisorRouter();
    await r.start();
    expect(H.hosts).toHaveLength(0);
    H.setRpcResult("ok");
    await expect(r.rpc("x", { deviceId: "d1" })).resolves.toBe("ok");
    expect(H.hosts).toHaveLength(1);
    expect(H.hosts[0].rpcCalls).toEqual([["x", { deviceId: "d1" }]]);
    await r.rpc("y", { deviceId: "d1" });
    expect(H.hosts).toHaveLength(1); // 同设备复用宿主
  });

  it("bridgePrepare 建立 token→device;bridgeStop 用映射路由并清掉映射", async () => {
    const r = new AirplaySupervisorRouter();
    await r.rpc("bridgePrepare", { token: "tk1", deviceId: "d1" });
    await r.rpc("bridgeStop", { token: "tk1" });
    expect(H.hosts).toHaveLength(1);
    expect(H.hosts[0].rpcCalls.at(-1)![0]).toBe("bridgeStop");
    // 映射已删:同一 token 再 stop 落到 _legacy(第二个宿主)
    await r.rpc("bridgeStop", { token: "tk1" });
    expect(H.hosts).toHaveLength(2);
  });

  it("无 deviceId/token 的 rpc 落到 _legacy", async () => {
    const r = new AirplaySupervisorRouter();
    await r.rpc("streams");
    expect(H.hosts).toHaveLength(1);
    expect(H.hosts[0].opts.name).toBe("airplay");
  });

  it("mirror:合并所有设备宿主的会话", async () => {
    const r = new AirplaySupervisorRouter();
    await r.rpc("x", { deviceId: "d1" });
    await r.rpc("x", { deviceId: "d2" });
    H.hosts[0].opts.applyState(H.hosts[0].mirror, { sessions: [{ deviceId: "a" }] });
    H.hosts[1].opts.applyState(H.hosts[1].mirror, { sessions: [{ deviceId: "b" }] });
    expect([...r.mirror.sessions.keys()].sort()).toEqual(["a", "b"]);
    expect(r.isRunning()).toBe(true);
  });

  it("setHooks:已有宿主立即生效,新宿主创建时继承", async () => {
    const r = new AirplaySupervisorRouter();
    await r.rpc("x", { deviceId: "d1" });
    const hooks = { onSessionEnded: vi.fn() };
    r.setHooks(hooks);
    expect(H.hosts[0].hooks).toBe(hooks);
    await r.rpc("x", { deviceId: "d2" });
    expect(H.hosts[1].hooks).toBe(hooks);
  });

  it("stop:逐个优雅停止并清空表(幂等)", async () => {
    const r = new AirplaySupervisorRouter();
    await r.rpc("x", { deviceId: "d1" });
    await r.rpc("x", { deviceId: "d2" });
    const hosts = [...H.hosts];
    await r.stop();
    expect(H.hosts.every((h) => h.running === false)).toBe(true);
    expect(r.isRunning()).toBe(false);
    await r.stop(); // 幂等
    expect(hosts).toHaveLength(2);
  });
});
