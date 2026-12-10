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

// L3-b-2a：禁用判定住在 deviceRegistry（中立台账层），不再属 airplay 协议子树。
vi.mock("../../src/services/deviceRegistry/airplayRecords.js", () => ({
  isAirPlayDeviceDisabled: (id: string) => h.apDisabled.has(id),
}));

vi.mock("../../src/services/airplay/control.js", () => ({
  // protocolPlayer 建 BridgeSocketSpec 时会取 PCM 载体;本用例不关心位深,统一 s16le。
  bridgePcmFormatForDevice: () => "s16le" as const,
  getAirPlayStatus: (id: string) =>
    h.apStatus[id] ?? {
      available: false, name: id, playbackState: "IDLE", position: 0, duration: 0, volume: 0, muted: false,
    },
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
  getGroupLeader,
  getGroupLeaderDeviceId,
  getOnlineAirplayIds,
  getOnlineMemberIds,
  getOnlineSendspinIds,
  hasOnlineMember,
  splitGroupMembers,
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
  vi.clearAllMocks();
});

afterEach(() => {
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
