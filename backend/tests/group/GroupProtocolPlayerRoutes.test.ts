// group/protocolPlayer.ts 定向单测:在线判定 / 桥路由生命周期 / 扇出 / 状态派生 / 对账。
//
// 为什么补这份:该文件是全仓「组播放」的事实源(572 行,基线 67.89% 行 / 44.79% 分支),
// 未覆盖的正是事故高发区:
//   ① 按 kind 的在线判定(拿 sendspin 成员去 DLNA 缓存查 ⇒ 恒判离线,整行被剪掉);
//   ② 桥路由生命周期(播中加入/摘除/子进程重启重建/离线摘除)与 §5.5 owner token;
//   ③ 对账宽限(孤儿句柄连摘两轮才动手,摘早了会打断正在重锚的桥);
//   ④ pollState 在「leader=桥占用 airplay」时必须从共享组泵派生(否则恒报 STOPPED
//      → tracker 判曲目结束 → 每 ~5s 无限重启,2026-10-26 A/B 实测)。
// 全部依赖 mock:桥 prepare/stop、sendspin 组泵、设备状态都不碰真实网络与子进程。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => {
  const calls: Record<string, string[]> = {};
  const rec = (id: string, s: string): void => { (calls[id] ??= []).push(s); };

  const devices: Record<string, { available: boolean; alias?: string; name?: string }> = {};
  const apStatus: Record<string, any> = {};
  const apDisabled = new Set<string>();
  const bridgeOwned = new Set<string>();
  const devStatus: Record<string, any> = {};

  const groups = new Map<string, { id: string; name: string; memberIds: string[] }>();
  const gm = {
    get: (id: string) => groups.get(id),
    list: () => Array.from(groups.values()),
    getVolume: () => 20,
    setVolume: (_id: string, v: number) => { gmVolumeWrite.push([_id, v]); return v; },
    resolveMemberStates: () => [],
    groupsOfDevice: () => [],
  };
  const gmVolumeWrite: Array<[string, number]> = [];

  const prepareCalls: any[] = [];
  const prepareFail = new Set<string>();
  // S1:握手阶段设备类失败(read ECONNRESET)专用 —— 与语义性 prepareFail 分开,
  // 用于验证「TEARDOWN 探测 + 退避重试」救回路径。
  const prepareFailReset = new Set<string>();
  const probeCalls: string[] = [];
  const probeReply = { reachable: true, optionsStatus: 200, teardownStatus: 454, detail: "ok" };
  /** true = probe 成功后顺手撤掉 prepareFailReset(模拟冷却后固件 GC 了半开会话)。 */
  let probeClearsFail = false;
  const bridgeStopCalls: Array<{ token: string; deviceId?: string }> = [];
  const syncCalls: Array<{ gname: string; devices: string[] }> = [];
  const detachCalls: Array<[string, string]> = [];
  const spinPlayCalls: any[] = [];
  const state = {
    bridgeEnabled: true,
    syncConfirmed: true,
    syncThrows: false,
    spinPlayFail: false,
    supervisorRunning: false,
    bridgeStatus: [] as Array<{ group: string; deviceId: string }>,
    airStatus: [] as Array<{ deviceId: string; token: string }>,
    groupPoll: { playing: true, paused: false, positionMs: 33_500, durationMs: 120_000 },
    front: null as any,
  };

  function protoPlayer(kind: "dlna" | "airplay", id: string) {
    const pid = `${kind}:${id}`;
    return {
      playerId: pid,
      async playMedia() { rec(id, "play"); return { mediaUri: `${kind}-${id}` }; },
      async stop() { rec(id, "stop"); },
      async pause() { rec(id, "pause"); },
      async resume() { rec(id, "resume"); },
      async seek(s: number) { rec(id, `seek:${s}`); },
      async setVolume(v: number) { rec(id, `vol:${v}`); },
      async pollState() {
        rec(id, "poll");
        return {
          playerId: pid,
          playbackState: "PLAYING",
          position: kind === "dlna" ? 11 : 12,
          duration: 100,
          mediaUri: `${kind}-${id}`,
          updatedAt: kind === "dlna" ? 1000 : 2000,
        };
      },
    };
  }

  function spinPlayer(gid: string) {
    const key = `spin:${gid}`;
    return {
      playerId: key,
      async playMedia(item: any, baseUrl: string, startMs: number, extra?: any) {
        spinPlayCalls.push({ gid, songId: item.songId, baseUrl, startMs, extra });
        if (state.spinPlayFail) throw new Error("spin cast 失败");
        return { mediaUri: `spin-${gid}` };
      },
      async stop() { rec(key, "stop"); },
      async pause() { rec(key, "pause"); },
      async resume() { rec(key, "resume"); },
      async seek(s: number) { rec(key, `seek:${s}`); },
      async setVolume(v: number) { rec(key, `vol:${v}`); },
      async pollState() {
        rec(key, "poll");
        return { playerId: key, playbackState: "PLAYING", position: 33, duration: 120, mediaUri: "spin-uri", updatedAt: 3000 };
      },
    };
  }

  return {
    calls, rec, devices, apStatus, apDisabled, bridgeOwned, devStatus,
    groups, gm, gmVolumeWrite,
    prepareCalls, prepareFail, prepareFailReset, probeCalls, probeReply, probeClearsFail, bridgeStopCalls, syncCalls, detachCalls, spinPlayCalls,
    state, protoPlayer, spinPlayer,
  };
});

vi.mock("../../src/services/group/index.js", async (importOriginal) => {
  // 部分 mock:只替 getGroupManager,splitMemberId 走真实实现(命名空间语义随源码演进)。
  const actual = await importOriginal<any>();
  return { getGroupManager: () => h.gm, splitMemberId: actual.splitMemberId };
});

vi.mock("../../src/services/dlna/control.js", () => ({
  createDlnaProtocolPlayer: (id: string) => h.protoPlayer("dlna", id),
  getDevice: (id: string) => (h.devices[id] ? { id } : undefined),
  isDeviceAvailable: (id: string) => !!h.devices[id]?.available,
  getDeviceStatus: async (id: string) =>
    h.devStatus[id] ?? { state: "STOPPED", position: 0, duration: 0, volume: 0 },
  // bridgeJoinMember 推路由时会取 LAN 可达 baseUrl。
  getEffectiveBaseUrl: () => "http://127.0.0.1:8686",
}));

vi.mock("../../src/services/airplay/protocolPlayer.js", () => ({
  // 统一入口(D2/R1):桥开关开 ⇒ 单机伪组桥播放器,否则落回旧直连实现。
  // 组层用它做 `MUSICFLOW_AIRPLAY_BRIDGE=0` 的整体回滚扇出,不直连旧工厂。
  createAirPlayPlayerForDevice: (id: string) => h.protoPlayer("airplay", id),
  createAirPlayProtocolPlayer: (id: string) => h.protoPlayer("airplay", id),
}));

vi.mock("../../src/services/airplay/control.js", () => ({
  // protocolPlayer 建 BridgeSocketSpec 时会取 PCM 载体;本用例不关心位深,统一 s16le。
  bridgePcmFormatForDevice: () => "s16le" as const,
  getAirPlayStatus: (id: string) =>
    h.apStatus[id] ?? {
      available: false, name: id, playbackState: "IDLE", position: 0, duration: 0, volume: 0, muted: false,
    },
  isAirPlayDeviceDisabled: (id: string) => h.apDisabled.has(id),
  isAirplayBridgeEnabled: () => h.state.bridgeEnabled,
  isBridgeOwned: (id: string) => h.bridgeOwned.has(id),
  hasActiveSession: () => false,
  // Phase 6b:桥协议逐成员选。本文件默认全部按 AP1(raop)走 —— 与改动前逐字节同行为;
  // AP2 分流矩阵在 tests/group/groupAp2Route.test.ts 覆盖。
  selectAirPlayBridgeProtocol: () => "raop" as const,
  bridgePrepareDevice: async (deviceId: string, token: string, protocol: string, groupId?: string) => {
    h.prepareCalls.push({ deviceId, token, protocol, groupId });
    if (h.prepareFailReset.has(deviceId)) throw new Error("read ECONNRESET");
    if (h.prepareFail.has(deviceId)) throw new Error("prepare failed");
    return { listening: true, socketPath: `/tmp/b_${deviceId}_${token}.sock` };
  },
  bridgeStopDevice: async (token: string, deviceId?: string) => {
    h.bridgeStopCalls.push({ token, deviceId });
  },
}));

// S1:重试梯用真实现(classifier/backoff 不 mock 漂移),只替 raopProbeDevice(不碰网络)。
vi.mock("../../src/services/airplay/raopProbe.js", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    raopProbeDevice: async (deviceId: string) => {
      h.probeCalls.push(deviceId);
      if (h.probeClearsFail) h.prepareFailReset.delete(deviceId);
      return h.probeReply;
    },
  };
});

vi.mock("../../src/services/airplay/bridgeChannel.js", () => ({
  bridgeSocketPath: (deviceId: string, token: string) => `/tmp/b_${deviceId}_${token}.sock`,
}));

vi.mock("../../src/services/sendspin/index.js", () => ({
  getSendspinFront: () => h.state.front,
  sendspinGroupBridgeSync: async (gname: string, specs: Array<{ deviceId: string }>) => {
    h.syncCalls.push({ gname, devices: specs.map((s) => s.deviceId) });
    if (h.state.syncThrows) throw new Error("sync boom");
    return { synced: specs.length, backfilled: 0, confirmed: h.state.syncConfirmed };
  },
  sendspinGroupPoll: async () => {
    if (h.state.spinPlayFail) throw new Error("poll boom");
    return h.state.groupPoll;
  },
  sendspinBridgeStatus: async () => h.state.bridgeStatus,
  sendspinBridgeDetach: async (group: string, deviceId: string) => {
    h.detachCalls.push([group, deviceId]);
    return true;
  },
  sendspinGroupJoin: async () => true,
  sendspinGroupTransport: async () => true,
}));

vi.mock("../../src/services/sendspin/playerCore.js", () => ({
  sendspinGroupName: (gid: string) => `ug:${gid}`,
}));

vi.mock("../../src/services/sendspin/protocolPlayer.js", () => ({
  createSendspinGroupPlayer: (gid: string) => h.spinPlayer(gid),
}));

vi.mock("../../src/services/airplay/supervisor.js", () => ({
  airplaySupervisor: {
    isRunning: () => h.state.supervisorRunning,
    rpc: async (method: string) => (method === "bridgeStatus" ? h.state.airStatus : null),
  },
}));

import {
  bridgeJoinMember,
  bridgeLeaveMember,
  createGroupProtocolPlayer,
  getBridgeUnavailableReason,
  getGroupLeader,
  getGroupLeaderDeviceId,
  getGroupStatus,
  getOnlineAirplayIds,
  getOnlineMemberIds,
  getOnlineSendspinIds,
  hasOnlineMember,
  isBridgeRouteActive,
  notifyAirplayDeviceOffline,
  rebuildBridgeRoutes,
  reconcileBridgeRoutesOnce,
  resetBridgeRouteReconcilerForTest,
  setBridgeRoutesForTest,
  splitGroupMembers,
  startBridgeRouteReconciler,
  stopBridgeRouteReconciler,
} from "../../src/services/group/protocolPlayer.js";
// S1:真实现 setter(mock 工厂 spread actual,同一模块实例 ⇒ 钩子对重试梯生效)。
import { setBridgePrepareRetrySleepForTest } from "../../src/services/airplay/raopProbe.js";

function makeItem(songId = "s1"): any {
  return { songId, title: "t", mime: "audio/mpeg", duration: 100 };
}

function setGroup(memberIds: string[], id = "g1"): void {
  h.groups.set(id, { id, name: "组", memberIds });
}

function apOn(id: string, over: Record<string, unknown> = {}): void {
  h.apStatus[id] = {
    available: true, name: id, playbackState: "PLAYING", position: 5, duration: 100, volume: 50, muted: false, ...over,
  };
}

beforeEach(() => {
  for (const k of Object.keys(h.calls)) delete h.calls[k];
  for (const k of Object.keys(h.devices)) delete h.devices[k];
  for (const k of Object.keys(h.apStatus)) delete h.apStatus[k];
  for (const k of Object.keys(h.devStatus)) delete h.devStatus[k];
  h.apDisabled.clear();
  h.bridgeOwned.clear();
  h.groups.clear();
  h.gmVolumeWrite.length = 0;
  h.prepareCalls.length = 0;
  h.prepareFail.clear();
  h.prepareFailReset.clear();
  h.probeCalls.length = 0;
  h.probeReply.reachable = true;
  h.probeReply.detail = "ok";
  h.probeClearsFail = false;
  setBridgePrepareRetrySleepForTest(null);
  h.bridgeStopCalls.length = 0;
  h.syncCalls.length = 0;
  h.detachCalls.length = 0;
  h.spinPlayCalls.length = 0;
  h.state.bridgeEnabled = true;
  h.state.syncConfirmed = true;
  h.state.syncThrows = false;
  h.state.spinPlayFail = false;
  h.state.supervisorRunning = false;
  h.state.bridgeStatus = [];
  h.state.airStatus = [];
  h.state.groupPoll = { playing: true, paused: false, positionMs: 33_500, durationMs: 120_000 };
  h.state.front = null;
  resetBridgeRouteReconcilerForTest();
  vi.clearAllMocks();
});

afterEach(() => {
  resetBridgeRouteReconcilerForTest();
  setBridgePrepareRetrySleepForTest(null);
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
describe("成员分桶与在线判定(按 kind 分派,不许拿单一缓存查全部)", () => {
  it("splitGroupMembers:未知组 → 三个空桶", () => {
    expect(splitGroupMembers("nope")).toEqual({ dlna: [], airplay: [], spin: [] });
  });

  it("splitGroupMembers:按 kind 分桶,并跳过不可解析成员(group:/local: 不能入组)", () => {
    setGroup(["d1", "airplay:a1", "sendspin:sp1", "group:x", "local:me"]);
    expect(splitGroupMembers("g1")).toEqual({ dlna: ["d1"], airplay: ["a1"], spin: ["sp1"] });
  });

  it("getOnlineSendspinIds:组内无 sendspin 成员 → 空(不做无谓判定)", () => {
    setGroup(["d1"]);
    expect(getOnlineSendspinIds("g1")).toEqual([]);
  });

  it("getOnlineSendspinIds:sendspin front 未启动 → 空(服务没跑就是没在线)", () => {
    setGroup(["sendspin:sp1"]);
    h.state.front = null;
    expect(getOnlineSendspinIds("g1")).toEqual([]);
  });

  it("getOnlineSendspinIds:只保留 ready !== false 的 client(缺 ready 视为在线)", () => {
    setGroup(["sendspin:sp1", "sendspin:sp2", "sendspin:sp3"]);
    h.state.front = {
      clients: new Map<string, any>([
        ["sp1", { ready: true }],
        ["sp2", { ready: false }],
        ["sp3", {}],
      ]),
      groups: new Map(),
    };
    expect(getOnlineSendspinIds("g1")).toEqual(["sp1", "sp3"]);
  });

  it("getOnlineAirplayIds:已禁用或不可达的 airplay 成员被过滤", () => {
    setGroup(["airplay:a1", "airplay:a2", "airplay:a3"]);
    apOn("a1");
    apOn("a2", { available: false });
    apOn("a3");
    h.apDisabled.add("a3");
    expect(getOnlineAirplayIds("g1")).toEqual(["a1"]);
  });

  it("getOnlineMemberIds / getGroupLeaderDeviceId:只看 DLNA 成员且按成员顺序", () => {
    setGroup(["d2", "d1", "airplay:a1", "sendspin:sp1"]);
    h.devices.d2 = { available: true };
    h.devices.d1 = { available: true };
    expect(getOnlineMemberIds("g1")).toEqual(["d2", "d1"]);
    expect(getGroupLeaderDeviceId("g1")).toBe("d2");
    // 未知组
    expect(getOnlineMemberIds("nope")).toEqual([]);
    expect(getGroupLeaderDeviceId("nope")).toBeUndefined();
  });

  it("getGroupLeader:固定顺序首个在线成员,能跨 kind;未知组/全离线 → undefined", () => {
    expect(getGroupLeader("nope")).toBeUndefined();
    setGroup(["sendspin:sp1", "airplay:a1", "d1"]);
    h.devices.d1 = { available: true };
    apOn("a1");
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map() };
    expect(getGroupLeader("g1")).toEqual({ kind: "sendspin", id: "sp1" });

    // sendspin 离线 → leader 递补到 airplay
    h.state.front.clients.get("sp1").ready = false;
    expect(getGroupLeader("g1")).toEqual({ kind: "airplay", id: "a1" });

    // airplay 离线 → 递补到 dlna
    h.apStatus.a1.available = false;
    expect(getGroupLeader("g1")).toEqual({ kind: "dlna", id: "d1" });

    // 全离线 → undefined(调用方据此报 BUFFERING 而不是 IDLE)
    h.devices.d1.available = false;
    expect(getGroupLeader("g1")).toBeUndefined();
  });

  it("hasOnlineMember:任一 kind 在线即为 true,全离线才 false", () => {
    setGroup(["d1", "airplay:a1", "sendspin:sp1"]);
    expect(hasOnlineMember("g1")).toBe(false);
    h.devices.d1 = { available: true };
    expect(hasOnlineMember("g1")).toBe(true);
    h.devices.d1.available = false;
    apOn("a1");
    expect(hasOnlineMember("g1")).toBe(true);
    delete h.apStatus.a1;
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map() };
    expect(hasOnlineMember("g1")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe("桥路由生命周期(§5.1 路由快照 / §5.2 流内成员变化 / §5.5 owner token)", () => {
  const route = (deviceId: string, token = "tk0") => ({ deviceId, socketPath: `/tmp/b_${deviceId}_${token}.sock`, token, protocol: "raop" as const });

  it("isBridgeRouteActive:无登记 false;登记后 true;复位后 false", () => {
    expect(isBridgeRouteActive("g1")).toBe(false);
    setBridgeRoutesForTest(new Map([["g1", [route("ap1")]]]));
    expect(isBridgeRouteActive("g1")).toBe(true);
    expect(isBridgeRouteActive("g2")).toBe(false);
    resetBridgeRouteReconcilerForTest();
    expect(isBridgeRouteActive("g1")).toBe(false);
  });

  it("bridgeJoinMember:该组无桥路由 → false(调用方回落 legacy join)", async () => {
    await expect(bridgeJoinMember("g1", "ap1")).resolves.toBe(false);
    expect(h.prepareCalls).toHaveLength(0);
  });

  it("bridgeJoinMember:桥总开关关闭 → false(纯 sendspin 组逐字节同旧行为)", async () => {
    setBridgeRoutesForTest(new Map([["g1", [route("ap1")]]]));
    h.state.bridgeEnabled = false;
    await expect(bridgeJoinMember("g1", "ap2")).resolves.toBe(false);
    expect(h.prepareCalls).toHaveLength(0);
  });

  it("bridgeJoinMember:设备已在路由内 → 幂等 true,不重复 prepare", async () => {
    setBridgeRoutesForTest(new Map([["g1", [route("ap1")]]]));
    await expect(bridgeJoinMember("g1", "ap1")).resolves.toBe(true);
    expect(h.prepareCalls).toHaveLength(0);
    expect(h.syncCalls).toHaveLength(0);
  });

  it("bridgeJoinMember:新设备 → bridgePrepare(带 groupId) + 推路由 + 泵侧 sync", async () => {
    setBridgeRoutesForTest(new Map([["g1", [route("ap1", "tkA")]]]));
    await expect(bridgeJoinMember("g1", "ap2")).resolves.toBe(true);
    expect(h.prepareCalls).toHaveLength(1);
    expect(h.prepareCalls[0]).toMatchObject({ deviceId: "ap2", protocol: "raop", groupId: "g1" });
    expect(h.prepareCalls[0].token).toMatch(/^[0-9a-f]{24}$/); // 12B hex owner token
    expect(h.syncCalls.at(-1)).toEqual({ gname: "ug:g1", devices: ["ap1", "ap2"] });
    expect(isBridgeRouteActive("g1")).toBe(true);
  });

  it("bridgeJoinMember:prepare 失败 → 抛错(调用方按 MAJ-07 降级 solo cast)", async () => {
    setBridgeRoutesForTest(new Map([["g1", [route("ap1", "tkA")]]]));
    h.prepareFail.add("ap2");
    await expect(bridgeJoinMember("g1", "ap2")).rejects.toThrow("prepare failed");
  });

  it("bridgeLeaveMember:无路由 / 设备不在路由内 → false(幂等)", async () => {
    await expect(bridgeLeaveMember("g1", "ap1")).resolves.toBe(false);
    setBridgeRoutesForTest(new Map([["g1", [route("ap1")]]]));
    await expect(bridgeLeaveMember("g1", "apX")).resolves.toBe(false);
    expect(h.bridgeStopCalls).toHaveLength(0);
  });

  it("bridgeLeaveMember:泵侧确认摘句柄后才 bridgeStop(设备回到可 cast 状态)", async () => {
    setBridgeRoutesForTest(new Map([["g1", [route("ap1", "tkA"), route("ap2", "tkB")]]]));
    h.state.syncConfirmed = true;
    await expect(bridgeLeaveMember("g1", "ap1")).resolves.toBe(true);
    expect(h.syncCalls.at(-1)).toEqual({ gname: "ug:g1", devices: ["ap2"] });
    expect(h.bridgeStopCalls).toEqual([{ token: "tkA", deviceId: "ap1" }]);
  });

  it("bridgeLeaveMember:泵侧未确认(confirmed=false)→ 推迟 bridgeStop 交对账兜底", async () => {
    setBridgeRoutesForTest(new Map([["g1", [route("ap1", "tkA")]]]));
    h.state.syncConfirmed = false;
    await expect(bridgeLeaveMember("g1", "ap1")).resolves.toBe(true);
    expect(h.bridgeStopCalls).toHaveLength(0); // 不 unlink 活路径 ⇒ 不产生单侧孤儿
  });

  it("bridgeLeaveMember:sync 抛错同样推迟(吞错但不摘会话)", async () => {
    setBridgeRoutesForTest(new Map([["g1", [route("ap1", "tkA")]]]));
    h.state.syncThrows = true;
    await expect(bridgeLeaveMember("g1", "ap1")).resolves.toBe(true);
    expect(h.bridgeStopCalls).toHaveLength(0);
  });

  it("rebuildBridgeRoutes:原 token 重发 prepare;onlyGroupId 只重建该组;失败不计入", async () => {
    setBridgeRoutesForTest(new Map([
      ["g1", [route("ap1", "tkA"), route("ap2", "tkB")]],
      ["g2", [route("ap3", "tkC")]],
    ]));
    await expect(rebuildBridgeRoutes()).resolves.toBe(3);
    expect(h.prepareCalls.map((c) => c.deviceId)).toEqual(["ap1", "ap2", "ap3"]);
    expect(h.prepareCalls[0]).toMatchObject({ token: "tkA", protocol: "raop", groupId: "g1" });

    h.prepareCalls.length = 0;
    h.prepareFail.add("ap2");
    await expect(rebuildBridgeRoutes("g1")).resolves.toBe(1);
    expect(h.prepareCalls.map((c) => c.deviceId)).toEqual(["ap1", "ap2"]);
  });

  it("notifyAirplayDeviceOffline:命中组的设备被摘除并计数,未命中不动作", async () => {
    setBridgeRoutesForTest(new Map([
      ["g1", [route("ap1", "tkA"), route("ap2", "tkB")]],
      ["g2", [route("ap3", "tkC")]],
    ]));
    await expect(notifyAirplayDeviceOffline("ap9")).resolves.toBe(0);
    await expect(notifyAirplayDeviceOffline("ap1")).resolves.toBe(1);
    expect(h.bridgeStopCalls).toEqual([{ token: "tkA", deviceId: "ap1" }]);
  });
});

// ---------------------------------------------------------------------------
describe("桥路由对账(60s 周期,宽限两轮)", () => {
  it("start/stop 幂等:重复 start 只挂一个定时器", () => {
    startBridgeRouteReconciler(1000);
    startBridgeRouteReconciler(1000);
    stopBridgeRouteReconciler();
    stopBridgeRouteReconciler(); // 再停不抛
  });

  it("孤儿句柄:首轮只登记,过宽限后才摘除(避免打断正在重锚的桥)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    setBridgeRoutesForTest(new Map());
    h.state.bridgeStatus = [{ group: "ug:g1", deviceId: "ap9" }];

    await reconcileBridgeRoutesOnce();
    expect(h.detachCalls).toEqual([]); // 首见只登记

    vi.setSystemTime(new Date("2026-01-01T00:00:30Z")); // 未过宽限
    await reconcileBridgeRoutesOnce();
    expect(h.detachCalls).toEqual([]);

    vi.setSystemTime(new Date("2026-01-01T00:01:30Z")); // 过宽限
    await reconcileBridgeRoutesOnce();
    expect(h.detachCalls).toEqual([["ug:g1", "ap9"]]);
  });

  it("登记内设备不摘;supervisor 未运行则跳过 airplay 侧", async () => {
    setBridgeRoutesForTest(new Map([["g1", [{ deviceId: "ap1", socketPath: "/tmp/b", token: "tkA", protocol: "raop" }]]]));
    h.state.bridgeStatus = [{ group: "ug:g1", deviceId: "ap1" }];
    h.state.airStatus = [{ deviceId: "ap1", token: "tkA" }];
    h.state.supervisorRunning = false;
    await reconcileBridgeRoutesOnce();
    await reconcileBridgeRoutesOnce();
    expect(h.detachCalls).toEqual([]);
    expect(h.bridgeStopCalls).toEqual([]);
  });

  it("airplay 侧孤儿会话(同设备换 token):过宽限后 bridgeStop 摘除", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    setBridgeRoutesForTest(new Map([["g1", [{ deviceId: "ap1", socketPath: "/tmp/b", token: "tkNew", protocol: "raop" }]]]));
    h.state.supervisorRunning = true;
    h.state.airStatus = [{ deviceId: "ap1", token: "tkOld" }];
    h.state.bridgeStatus = [];

    await reconcileBridgeRoutesOnce();
    vi.setSystemTime(new Date("2026-01-01T00:01:30Z"));
    await reconcileBridgeRoutesOnce();
    expect(h.bridgeStopCalls).toEqual([{ token: "tkOld", deviceId: "ap1" }]);
  });
});

// ---------------------------------------------------------------------------
describe("playMedia 扇出与桥接降级", () => {
  it("无在线成员 → 抛错(路由层据此回 409,不产生空 cast)", async () => {
    setGroup(["d1", "airplay:a1"]);
    const p = createGroupProtocolPlayer("g1");
    await expect(p.playMedia(makeItem(), "http://base")).rejects.toThrow("无在线成员");
  });

  it("sendspin + airplay 混编且桥可用:桥规格透传给组泵,airplay 不 solo cast", async () => {
    setGroup(["sendspin:sp1", "airplay:a1"]);
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map() };
    apOn("a1");
    const p = createGroupProtocolPlayer("g1");
    const r = await p.playMedia(makeItem(), "http://base");

    expect(h.prepareCalls).toHaveLength(1);
    expect(h.prepareCalls[0]).toMatchObject({ deviceId: "a1", groupId: "g1" });
    expect(h.spinPlayCalls).toHaveLength(1);
    expect(h.spinPlayCalls[0].extra.sockets.map((s: any) => s.deviceId)).toEqual(["a1"]);
    expect(h.calls.a1 ?? []).toEqual([]); // 桥成员不 solo cast
    expect(r.mediaUri).toBe("spin-g1"); // mediaUri 取首个成功
  });

  // D7(2026-10-31):桥握手失败 = **仅该台本次不播放**(标 bridgeUnavailable 并留可读
  // 原因),不再回落 solo cast;组内其它成员照常走桥。
  it("单设备 prepare 失败 → 该台本曲不播放(D7 不回落 solo),其余照常走桥", async () => {
    setGroup(["sendspin:sp1", "airplay:a1", "airplay:a2"]);
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map() };
    apOn("a1");
    apOn("a2");
    h.prepareFail.add("a1");
    const p = createGroupProtocolPlayer("g1");
    await p.playMedia(makeItem(), "http://base");

    expect(h.calls.a1 ?? []).toEqual([]); // 绝不 solo cast(旧 MAJ-07 降级口已按 D7 关闭)
    expect(h.calls.a2 ?? []).toEqual([]); // 走桥
    expect(h.spinPlayCalls[0].extra.sockets.map((s: any) => s.deviceId)).toEqual(["a2"]); // 泵侧只挂成功者
    expect(h.prepareCalls.map((c: any) => c.deviceId).sort()).toEqual(["a1", "a2"]); // 两台都尝试建桥
    // 失败原因必须可读(状态面上报,而不是静默无声)
    expect(getBridgeUnavailableReason("a1")?.reason).toMatch(/prepare failed/);
    expect(getBridgeUnavailableReason("a2")).toBeUndefined(); // 成功者不标失败
  });

  it("全部成员 cast 失败 → 抛错(不返回伪成功)", async () => {
    setGroup(["sendspin:sp1"]);
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map() };
    h.state.spinPlayFail = true;
    const p = createGroupProtocolPlayer("g1");
    await expect(p.playMedia(makeItem(), "http://base")).rejects.toThrow("全部成员 cast 失败");
  });

  it("桥总开关关闭:airplay 逐成员 solo cast(与旧行为一致)", async () => {
    setGroup(["sendspin:sp1", "airplay:a1"]);
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map() };
    apOn("a1");
    h.state.bridgeEnabled = false;
    const p = createGroupProtocolPlayer("g1");
    await p.playMedia(makeItem(), "http://base");
    expect(h.prepareCalls).toHaveLength(0);
    expect(h.calls.a1).toContain("play");
  });

  it("B 方案暖复用:上一条路由与在线成员同集合同协议 ⇒ 不拆会话、沿用 token(子进程据此暖复用)", async () => {
    setGroup(["sendspin:sp1", "airplay:a1"]);
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map() };
    apOn("a1");
    setBridgeRoutesForTest(new Map([["g1", [{ deviceId: "a1", socketPath: "/tmp/b_a1_old.sock", token: "oldtok", protocol: "raop" }]]]));
    h.prepareCalls.length = 0;
    h.bridgeStopCalls.length = 0;
    const p = createGroupProtocolPlayer("g1");
    await p.playMedia(makeItem(), "http://base");

    expect(h.bridgeStopCalls).toHaveLength(0); // 不拆会话 = RAOP 握手/设备缓冲零重来
    expect(h.prepareCalls).toHaveLength(1); // 仍 prepare(子进程做健康判定与暖复用)
    expect(h.prepareCalls[0]!.token).toBe("oldtok"); // 沿用旧 token
    expect(h.spinPlayCalls[0]!.extra.sockets[0]!.token).toBe("oldtok");
  });

  it("逐设备复用:新增 a2 ⇒ 老成员 a1 沿用旧 token(暖复用),只有 a2 冷建", async () => {
    setGroup(["sendspin:sp1", "airplay:a1", "airplay:a2"]);
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map() };
    apOn("a1");
    apOn("a2");
    setBridgeRoutesForTest(new Map([["g1", [{ deviceId: "a1", socketPath: "/tmp/x", token: "oldtok", protocol: "raop" }]]]));
    h.prepareCalls.length = 0;
    h.bridgeStopCalls.length = 0;
    const p = createGroupProtocolPlayer("g1");
    await p.playMedia(makeItem(), "http://base");

    // 2026-11-03 改判据:集合差异只影响差异项 —— a1 不断线(否则每首/每次成员变化
    // 都要重握手,240 实测换歌处 RTP 空洞 2220ms),a2 才走冷建新 token。
    expect(h.bridgeStopCalls).toHaveLength(0);
    const a1 = h.prepareCalls.find((c: any) => c.deviceId === "a1");
    const a2 = h.prepareCalls.find((c: any) => c.deviceId === "a2");
    expect(a1!.token).toBe("oldtok");
    expect(a2!.token).not.toBe("oldtok");
  });
});

describe("传输类扇出(桥占用成员跳过,setVolume 例外)", () => {
  it("stop:扇出在线成员 + 组停 + 拆桥路由(bridgeStop 逐 device)", async () => {
    setGroup(["d1", "sendspin:sp1"]);
    h.devices.d1 = { available: true };
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map() };
    setBridgeRoutesForTest(new Map([["g1", [{ deviceId: "a1", socketPath: "/tmp/b", token: "tkA", protocol: "raop" }]]]));

    const p = createGroupProtocolPlayer("g1");
    await p.stop();
    expect(h.calls.d1).toEqual(["stop"]);
    expect(h.calls["spin:g1"]).toEqual(["stop"]);
    expect(h.bridgeStopCalls).toEqual([{ token: "tkA", deviceId: "a1" }]);
    expect(isBridgeRouteActive("g1")).toBe(false);
  });

  it("pause/resume/seek 同时扇出 DLNA 与 sendspin 组单发", async () => {
    setGroup(["d1", "sendspin:sp1"]);
    h.devices.d1 = { available: true };
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map() };
    const p = createGroupProtocolPlayer("g1");
    await p.pause();
    await p.resume();
    await p.seek(42.5);
    expect(h.calls.d1).toEqual(["pause", "resume", "seek:42.5"]);
    expect(h.calls["spin:g1"]).toEqual(["pause", "resume", "seek:42.5"]);
  });

  it("桥占用成员:传输类 op 跳过(与桥会话互踩),但 setVolume 仍要扇出(HiVi 音量死案例)", async () => {
    setGroup(["airplay:a1", "airplay:a2"]);
    apOn("a1");
    apOn("a2");
    h.bridgeOwned.add("a1");
    const p = createGroupProtocolPlayer("g1");

    await p.stop();
    expect(h.calls.a1 ?? []).toEqual([]); // 传输由组泵承担
    expect(h.calls.a2).toEqual(["stop"]);

    await p.setVolume(30);
    expect(h.gmVolumeWrite).toEqual([["g1", 30]]); // 先落库(空组也持久)
    expect(h.calls.a1).toEqual(["vol:30"]); // 音量例外:桥占用也扇出
    expect(h.calls.a2).toEqual(["stop", "vol:30"]);
  });

  it("组音量扇出:组内无 sendspin 成员时不触碰组泵", async () => {
    setGroup(["d1"]);
    h.devices.d1 = { available: true };
    const p = createGroupProtocolPlayer("g1");
    await p.setVolume(44);
    expect(h.calls["spin:g1"] ?? []).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
describe("状态派生(pollState / getGroupStatus)", () => {
  it("pollState:无在线 leader → BUFFERING(报 IDLE 会被 tracker 当成曲目结束)", async () => {
    setGroup(["d1"]);
    const p = createGroupProtocolPlayer("g1");
    const s = await p.pollState();
    expect(s).toMatchObject({ playerId: "group:g1", playbackState: "BUFFERING", position: 0, duration: 0 });
  });

  it("pollState:sendspin leader → 从共享组泵派生(playerId 换成 group:)", async () => {
    setGroup(["sendspin:sp1"]);
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map() };
    const s = await createGroupProtocolPlayer("g1").pollState();
    expect(s.playerId).toBe("group:g1");
    expect(s.position).toBe(33);
    expect(s.mediaUri).toBe("spin-uri");
  });

  it("pollState:airplay leader 被桥占用且组内有 sendspin → 必须从组泵派生(否则恒 STOPPED)", async () => {
    setGroup(["airplay:a1", "sendspin:sp1"]);
    apOn("a1");
    h.bridgeOwned.add("a1");
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map() };
    const s = await createGroupProtocolPlayer("g1").pollState();
    expect(s.playerId).toBe("group:g1");
    expect(s.position).toBe(33); // 组泵口径,不是 airplay 会话(桥下恒空)
  });

  // D2(2026-10-31):桥开关开 ⇒ 组内 AirPlay 成员的唯一 PCM 源就是组泵,leader 状态
  // 一律从共享组泵派生;单机 solo 会话视图在桥模式下不再作为事实源(且恒空 ⇒ 恒 STOPPED)。
  it("pollState:airplay leader 且桥开关开 → 从共享组泵派生(不再读 solo 会话)", async () => {
    setGroup(["airplay:a1"]);
    apOn("a1");
    const s = await createGroupProtocolPlayer("g1").pollState();
    expect(s.playerId).toBe("group:g1");
    expect(s.position).toBe(33); // 组泵口径(33S),不是设备 solo 视图(12S)
    expect(s.mediaUri).toBe("spin-uri");
    expect(h.calls.a1 ?? []).not.toContain("poll"); // 设备会话未被查询
  });

  // `MUSICFLOW_AIRPLAY_BRIDGE=0` 整体回滚专线:此路径仍按旧语义从设备会话派生。
  it("pollState:桥总开关关闭 ⇒ airplay leader 仍从设备会话派生(回滚路径)", async () => {
    setGroup(["airplay:a1"]);
    apOn("a1");
    h.state.bridgeEnabled = false;
    const s = await createGroupProtocolPlayer("g1").pollState();
    expect(s.playerId).toBe("group:g1");
    expect(s.position).toBe(12);
    expect(s.mediaUri).toBe("airplay-a1");
  });

  it("pollState:dlna leader → 从设备状态派生", async () => {
    setGroup(["d1"]);
    h.devices.d1 = { available: true };
    const s = await createGroupProtocolPlayer("g1").pollState();
    expect(s.position).toBe(11);
    expect(s.mediaUri).toBe("dlna-d1");
  });

  it("getGroupStatus:无在线成员 → STOPPED + 持久组音量(空组也回显上次音量)", async () => {
    setGroup(["d1"]);
    const st = await getGroupStatus("g1");
    expect(st).toMatchObject({ state: "STOPPED", position: 0, duration: 0, volume: 20, muted: false });
  });

  it("getGroupStatus:sendspin leader → 组泵时间线 + 实时组音量/静音", async () => {
    setGroup(["sendspin:sp1"]);
    h.state.front = {
      clients: new Map([["sp1", { ready: true }]]),
      groups: new Map([["ug:g1", { volume: 42, muted: true, current: { title: "x" } }]]),
    };
    h.state.groupPoll = { playing: true, paused: false, positionMs: 33_500, durationMs: 120_000 };
    let st = await getGroupStatus("g1");
    expect(st).toMatchObject({ state: "PLAYING", position: 33.5, duration: 120, volume: 42, muted: true }); // [D3] 0.1s 精度
    expect(st.media).toEqual({ title: "x" });

    h.state.groupPoll = { playing: false, paused: true, positionMs: 1000, durationMs: 120_000 };
    st = await getGroupStatus("g1");
    expect(st.state).toBe("PAUSED");

    h.state.groupPoll = { playing: false, paused: false, positionMs: 0, durationMs: 0 };
    st = await getGroupStatus("g1");
    expect(st.state).toBe("STOPPED");
  });

  it("getGroupStatus:【v4.8.1】可听前 buffering → BUFFERING(sendspin leader)", async () => {
    setGroup(["sendspin:sp1"]);
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map([["ug:g1", {}]]) };
    h.state.groupPoll = { playing: true, paused: false, positionMs: 0, durationMs: 120_000, buffering: true };
    expect((await getGroupStatus("g1")).state).toBe("BUFFERING");
  });

  it("getGroupStatus:【v4.8.1】桥占用 airplay leader + buffering → BUFFERING;缺省退化 PLAYING", async () => {
    setGroup(["airplay:a1", "sendspin:sp1"]);
    apOn("a1");
    h.bridgeOwned.add("a1");
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map([["ug:g1", {}]]) };
    h.state.groupPoll = { playing: true, paused: false, positionMs: 0, durationMs: 120_000, buffering: true };
    expect((await getGroupStatus("g1")).state).toBe("BUFFERING");
    h.state.groupPoll = { playing: true, paused: false, positionMs: 1_000, durationMs: 120_000 };
    expect((await getGroupStatus("g1")).state).toBe("PLAYING");
  });

  it("getGroupStatus:桥占用 airplay leader → 从组泵派生(否则 status 全程 STOPPED)", async () => {
    setGroup(["airplay:a1", "sendspin:sp1"]);
    apOn("a1");
    h.bridgeOwned.add("a1");
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map() };
    const st = await getGroupStatus("g1");
    expect(st.state).toBe("PLAYING");
    // [D3 2026-11-26] 组泵 33_500ms 在 0.1s 精度下是 33.5。
    expect(st.position).toBe(33.5);
    expect(st.volume).toBe(20); // 持久音量(泵侧实时未就绪)
  });

  // D2:桥开关开时 airplay leader 的状态一律从共享组泵派生;设备会话映射只属于
  // `MUSICFLOW_AIRPLAY_BRIDGE=0` 回滚专线(与 pollState 同名用例同一口径)。
  it("getGroupStatus:airplay solo leader(桥开关开后) → 也从组泵派生,不再读设备会话", async () => {
    setGroup(["airplay:a1"]);
    apOn("a1", { muted: true });
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map() };
    const st = await getGroupStatus("g1");
    expect(st.state).toBe("PLAYING");
    // [D3 2026-11-26] 组泵 33_500ms 在 0.1s 精度下是 33.5。
    expect(st.position).toBe(33.5); // 组泵口径,不是设备会话的 5s
    expect(st.volume).toBe(20); // 持久组音量
  });

  it("getGroupStatus:桥总开关关闭 ⇒ airplay solo leader 从设备会话态映射 PLAYING/PAUSED/STOPPED 与静音回显", async () => {
    setGroup(["airplay:a1"]);
    apOn("a1", { muted: true });
    h.state.bridgeEnabled = false;
    let st = await getGroupStatus("g1");
    expect(st).toMatchObject({ state: "PLAYING", position: 5, duration: 100, muted: true, volume: 20 });

    apOn("a1", { playbackState: "PAUSED", position: 7 });
    st = await getGroupStatus("g1");
    expect(st.state).toBe("PAUSED");
    expect(st.position).toBe(7);

    apOn("a1", { playbackState: "IDLE", position: 0, duration: 0 });
    st = await getGroupStatus("g1");
    expect(st.state).toBe("STOPPED");
  });

  it("getGroupStatus:dlna leader → 设备状态 + 组音量以持久值为准(设备音量是单机标度)", async () => {
    setGroup(["d1"]);
    h.devices.d1 = { available: true };
    h.devStatus.d1 = { state: "PLAYING", position: 61, duration: 200, volume: 88, muted: false };
    const st = await getGroupStatus("g1");
    expect(st).toMatchObject({ state: "PLAYING", position: 61, duration: 200, volume: 20 });
  });
});

// ---------------------------------------------------------------------------
// S1(2026-10-30 全屋 HiVi 无声事故):容器重建后 MUZO 固件保留对旧容器的半开
// RTSP 会话,新握手 ANNOUNCE/SETUP 即 `read ECONNRESET`;旧行为直接回落 solo cast
// (同一条握手必挂)= 设备静默,唯一救法曾是人工 stop→等 10s→play。
// 落地:握手失败 → TEARDOWN 探测(子进程新连接,454 无害)→ 5s/15s 退避重试。
describe("S1:握手失败 TEARDOWN 探测重试(救回不落 solo)", () => {
  function spinOnlySetup(): void {
    setGroup(["sendspin:sp1", "airplay:a1"]);
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map() } as any;
    apOn("a1");
    setBridgePrepareRetrySleepForTest(async () => {}); // 退避零耗
  }

  it("ECONNRESET + probe 可达 + 重试成功 ⇒ 设备进桥(sockets 含 a1),不落 solo", async () => {
    spinOnlySetup();
    h.prepareFailReset.add("a1"); // 首次握手 ECONNRESET
    h.probeClearsFail = true; // probe 后撤标记 ⇒ 模拟「冷却后固件 GC 了半开会话,第二次握手成功」
    const p = createGroupProtocolPlayer("g1");
    await p.playMedia(makeItem(), "http://base");
    expect(h.probeCalls).toEqual(["a1"]);
    expect(h.prepareCalls.filter((c: any) => c.deviceId === "a1")).toHaveLength(2);
    expect(h.spinPlayCalls[0]!.extra.sockets.map((s: any) => s.deviceId)).toContain("a1");
    expect(h.calls.a1 ?? []).not.toContain("play"); // 没落 solo cast
  });

  it("probe 不可达(设备真离线)⇒ 不重试,本曲该台不播放(D7 不回落 solo)", async () => {
    spinOnlySetup();
    h.prepareFailReset.add("a1");
    h.probeReply.reachable = false;
    h.probeReply.detail = "TCP connect: ECONNREFUSED";
    const p = createGroupProtocolPlayer("g1");
    await p.playMedia(makeItem(), "http://base");
    expect(h.probeCalls).toEqual(["a1"]);
    expect(h.prepareCalls.filter((c: any) => c.deviceId === "a1")).toHaveLength(1); // 无重试
    expect(h.calls.a1 ?? []).toEqual([]); // D7:绝不 solo cast
    expect(h.spinPlayCalls).toHaveLength(1);
    expect(h.spinPlayCalls[0]!.extra).toBeUndefined(); // 无桥规格 ⇒ 泵只推 WS/DLNA
    expect(getBridgeUnavailableReason("a1")?.reason).toMatch(/ECONNRESET/); // 原因可读
  });

  // D7:两档(5s/15s)重试全败也只标记该台不可用,不无限重试,更不回落 solo cast。
  it("两档全败 ⇒ 最终该台本曲不播放(D7),不无限重试", async () => {
    spinOnlySetup();
    h.prepareFailReset.add("a1"); // probe 清不掉:两次重试都 ECONNRESET
    const p = createGroupProtocolPlayer("g1");
    await p.playMedia(makeItem(), "http://base");
    expect(h.probeCalls).toEqual(["a1", "a1"]); // 每档重试前各 probe 一次
    expect(h.prepareCalls.filter((c: any) => c.deviceId === "a1")).toHaveLength(3); // 首次 + 2 重试
    expect(h.calls.a1 ?? []).toEqual([]); // 不再落 solo
    expect(getBridgeUnavailableReason("a1")?.reason).toMatch(/ECONNRESET/);
  });

  it("语义性失败(prepare failed,非设备类)⇒ 不 probe 不重试,本曲不播放(D7)", async () => {
    spinOnlySetup();
    h.prepareFail.add("a1");
    const p = createGroupProtocolPlayer("g1");
    await p.playMedia(makeItem(), "http://base");
    expect(h.probeCalls).toEqual([]);
    expect(h.prepareCalls.filter((c: any) => c.deviceId === "a1")).toHaveLength(1);
    expect(h.calls.a1 ?? []).toEqual([]); // 语义错误同样不回落 solo(旧 MAJ-07 已按 D7 关闭)
    expect(getBridgeUnavailableReason("a1")?.reason).toMatch(/prepare failed/);
  });
});

// ---------------------------------------------------------------------------
// R1(2026-10-30 容器重启后续播无声):activeBridgeRoutes 是进程内 Map,重启后为空;
// resume() 旧实现假设桥还活着 ⇒ 只 fanOut DLNA + 组泵,AirPlay 桥无人重建 ⇒ 泵只推
// WS,桥成员全程静默,必须切歌(cast)才恢复。方案 A:resume 前补建路由 + bridgeSync 补挂。
describe("R1:resume 补建桥路由(重启后续播不进静默)", () => {
  it("桥路由表为空 + ap 在线 ⇒ 冷建路由 + 泵补挂 + 登记", async () => {
    setGroup(["sendspin:sp1", "airplay:a1"]);
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map() } as any;
    apOn("a1");
    const p = createGroupProtocolPlayer("g1");
    await p.resume();
    expect(h.prepareCalls.filter((c: any) => c.deviceId === "a1")).toHaveLength(1);
    expect(h.syncCalls).toHaveLength(1); // bridgeSync 补挂泵句柄
    expect(h.syncCalls[0]!.gname).toBe("ug:g1");
    expect(h.syncCalls[0]!.devices).toEqual(["a1"]);
    expect(isBridgeRouteActive("g1")).toBe(true); // 路由已登记(后续 stop 能拆)
    expect(h.calls["spin:g1"]).toContain("resume");
  });

  it("桥路由表已有该组 ⇒ 不重复 prepare(正常 resume 零开销)", async () => {
    setGroup(["sendspin:sp1", "airplay:a1"]);
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map() } as any;
    apOn("a1");
    setBridgeRoutesForTest(new Map([["g1", [{ deviceId: "a1", socketPath: "/tmp/b", token: "tkOld", protocol: "raop" }]]]));
    const p = createGroupProtocolPlayer("g1");
    await p.resume();
    expect(h.prepareCalls).toHaveLength(0);
    expect(h.syncCalls).toHaveLength(0);
    expect(h.calls["spin:g1"]).toContain("resume");
  });

  it("组内无在线 ap ⇒ 不建桥(resume 行为不变)", async () => {
    setGroup(["sendspin:sp1"]);
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map() } as any;
    const p = createGroupProtocolPlayer("g1");
    await p.resume();
    expect(h.prepareCalls).toHaveLength(0);
    expect(h.calls["spin:g1"]).toContain("resume");
  });

  it("桥总开关关闭 ⇒ 不建桥(resume 行为不变)", async () => {
    setGroup(["sendspin:sp1", "airplay:a1"]);
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map() } as any;
    apOn("a1");
    h.state.bridgeEnabled = false;
    const p = createGroupProtocolPlayer("g1");
    await p.resume();
    expect(h.prepareCalls).toHaveLength(0);
    expect(h.syncCalls).toHaveLength(0);
  });

  it("prepare 失败 ⇒ 记录告警但 resume 仍执行(不阻塞播控)", async () => {
    setGroup(["sendspin:sp1", "airplay:a1"]);
    h.state.front = { clients: new Map([["sp1", { ready: true }]]), groups: new Map() } as any;
    apOn("a1");
    h.prepareFail.add("a1");
    const p = createGroupProtocolPlayer("g1");
    await p.resume();
    expect(h.calls["spin:g1"]).toContain("resume"); // 播控不被桥失败阻塞
    expect(isBridgeRouteActive("g1")).toBe(false);
  });
});
