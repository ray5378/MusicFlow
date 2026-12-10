// group/protocolPlayer.ts 定向单测：成员分桶与在线判定。
//
// 为什么留这份：`splitGroupMembers` / `getOnline*Ids` / `getGroupLeader` 是全仓
// 「组播放成员可见性」的唯一事实源，路由层与 GroupManager 都直接消费。未覆盖的
// 正是事故高发区：拿 sendspin 成员去 DLNA 缓存查 ⇒ 恒判离线、整行被剪掉。
//
// 2026-12-10 L3-b-2：桥路由生命周期 / 对账 / 扇出 / 状态派生四节用例随 native 桥
// 编排（bridgeJoinMember / bridgeLeaveMember / degrade / reentry / reconcile）删除。
// 本文件不再 mock airplay supervisor / raopProbe / bridgeChannel / sendspin 组泵 ——
// 这些模块本身就是被删对象。mock 面严格对齐 protocolPlayer.ts 现有 import。
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  const devices: Record<string, { available: boolean; alias?: string; name?: string }> = {};
  const apDevices: Record<string, { id: string; lastSeen: number }> = {};
  const apStatus: Record<string, any> = {};
  const apDisabled = new Set<string>();

  const groups = new Map<string, { id: string; name: string; memberIds: string[] }>();
  const gm = {
    get: (id: string) => groups.get(id),
    list: () => Array.from(groups.values()),
    getVolume: () => 20,
    setVolume: (_id: string, v: number) => v,
    resolveMemberStates: () => [],
    groupsOfDevice: () => [],
  };

  const state = {
    front: null as any,
  };

  return { devices, apDevices, apStatus, apDisabled, groups, gm, state };
});

vi.mock("../../src/services/group/index.js", async (importOriginal) => {
  // 部分 mock：只替 getGroupManager，splitMemberId 走真实实现（命名空间语义随源码演进）。
  const actual = await importOriginal<any>();
  return { getGroupManager: () => h.gm, splitMemberId: actual.splitMemberId };
});

vi.mock("../../src/services/dlna/control.js", () => ({
  isDeviceAvailable: (id: string) => !!h.devices[id]?.available,
}));

vi.mock("../../src/services/airplay/control.js", () => ({
  getAirPlayStatus: (id: string) =>
    h.apStatus[id] ?? {
      available: false, name: id, playbackState: "IDLE", position: 0, duration: 0, volume: 0, muted: false,
    },
}));

// L3-b-2a：禁用判定住在 deviceRegistry（中立台账层），不再属 airplay 协议子树。
vi.mock("../../src/services/deviceRegistry/airplayRecords.js", () => ({
  isAirPlayDeviceDisabled: (id: string) => h.apDisabled.has(id),
}));

// getOnlineAirplayIdsTolerant 的「陈旧容忍」分支要查 lastSeen；rescan 是网络动作，桩掉。
vi.mock("../../src/services/airplay/discovery.js", () => ({
  getAirPlayDevice: (id: string) => h.apDevices[id],
  rescanAirPlayDevices: async () => {},
}));

vi.mock("../../src/services/sendspin/index.js", () => ({
  getSendspinFront: () => h.state.front,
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

function setGroup(memberIds: string[], id = "g1"): void {
  h.groups.set(id, { id, name: "组", memberIds });
}

function apOn(id: string, over: Record<string, unknown> = {}): void {
  h.apStatus[id] = {
    available: true, name: id, playbackState: "PLAYING", position: 5, duration: 100, volume: 50, muted: false, ...over,
  };
}

beforeEach(() => {
  for (const k of Object.keys(h.devices)) delete h.devices[k];
  for (const k of Object.keys(h.apDevices)) delete h.apDevices[k];
  for (const k of Object.keys(h.apStatus)) delete h.apStatus[k];
  h.apDisabled.clear();
  h.groups.clear();
  h.state.front = null;
  vi.clearAllMocks();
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
