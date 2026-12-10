// group/protocolPlayer.ts 定向单测：成员分桶与在线判定。
//
// 为什么留这份：`splitGroupMembers` / `hasOnlineMember` / `getOnlineMemberIds` 是全仓
// 「组播放成员可见性」的唯一事实源，路由层、playTarget 与 GroupManager 都直接消费。
// 未覆盖的正是事故高发区：拿 sendspin 成员去 DLNA 缓存查 ⇒ 恒判离线、整行被剪掉。
// [A5 2026-12-10] getOnlineSendspinIds / getOnlineAirplayIds / getGroupLeader 已随
// native 链路删除,其用例直接删。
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

  // [MA-Only 2026-12-10] 在线判定的真源已从 native sendspin front（clients.ready）
  // 换成 MA 设备同步快照（getMaDeviceSync().currentDevices）。
  const state = {
    ma: null as any,
  };

  return { devices, apDevices, apStatus, apDisabled, groups, gm, state };
});

vi.mock("../../src/services/group/index.js", async (importOriginal) => {
  // 部分 mock：只替 getGroupManager，splitMemberId 走真实实现（命名空间语义随源码演进）。
  const actual = await importOriginal<any>();
  return { getGroupManager: () => h.gm, splitMemberId: actual.splitMemberId };
});

vi.mock("../../src/services/ma/dlnaDeviceView.js", () => ({
  isDlnaDeviceAvailable: (id: string) => !!h.devices[id]?.available,
}));


// L3-b-2a：禁用判定住在 deviceRegistry（中立台账层），不再属 airplay 协议子树。
vi.mock("../../src/services/deviceRegistry/airplayRecords.js", () => ({
  setAirPlayDeviceAccess: () => undefined,
  isAirPlayDeviceDisabled: (id: string) => h.apDisabled.has(id),
}));

// 2026-12-10 A3：airplay 侧改由 ma/airplayDeviceView + deviceRegistry/airplayDevices
// 提供（原 services/airplay/{control,discovery,protocolPlayer} 已整树删除）。真实模块会
// 拉起 MA 运行时链，测试里必须桩掉，否则 mock 工厂加载真实模块时自身抛错。

vi.mock("../../src/services/deviceRegistry/airplayDevices.js", () => ({
  getAirPlayDevice: (id: string) => h.apDevices[id],
  getAirPlayDevices: () => Object.values(h.apDevices),
}));

vi.mock("../../src/services/ma/airplayDeviceView.js", () => ({
  getAirPlayStatus: (id: string) => h.apStatus[id] ?? { available: false, name: id },
  hasAirPlayDevice: (id: string) => !!(h.apStatus[id] ?? h.apDevices[id]),
  listAirPlayDevices: () => [],
  rescanAirPlayDevices: async () => ({ scanned: 0 }),
  getBridgePeerStatus: async () => null,
}));

vi.mock("../../src/services/ma/runtime.js", () => ({ getMaDeviceSync: () => h.state.ma }));


import {
  getGroupLeaderDeviceId,
  getOnlineMemberIds,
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
  h.state.ma = null;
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

  it("hasOnlineMember:只看 airplay / sendspin(MA 快照),DLNA 成员不参与", () => {
    setGroup(["d1", "airplay:a1", "sendspin:sp1"]);
    expect(hasOnlineMember("g1")).toBe(false);
    // DLNA 可达也不再算在线（组只收 airplay / sendspin）
    h.devices.d1 = { available: true };
    expect(hasOnlineMember("g1")).toBe(false);
    h.state.ma = { currentDevices: [{ kind: "sendspin", deviceId: "sp1", available: true }] };
    expect(hasOnlineMember("g1")).toBe(true);
    h.state.ma.currentDevices[0].available = false;
    h.state.ma.currentDevices.push({ kind: "airplay", deviceId: "a1", available: true });
    expect(hasOnlineMember("g1")).toBe(true);
  });
});
