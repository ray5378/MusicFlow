// ==================== group/protocolPlayer 行为测试 ====================
// 目标:覆盖 src/services/group/protocolPlayer.ts 现存的两类能力 —— 成员分流(splitGroupMembers)
//       与「组内是否有人在」判定(hasOnlineMember / getOnlineMemberIds / getGroupLeaderDeviceId)。
// [A5 2026-12-10] getOnlineSendspinIds / getOnlineAirplayIds(+容错版) / getGroupLeader /
//   isGroupBridgeSessionAttached 已随 native 链路删除,对应用例一并删（不是改断言）。
// 手法:整体替换 group/index(getGroupManager + splitMemberId)、dlna/control、
//       sendspin 的 index/protocolPlayer/playerCore 与 logger —— 本文件不碰真实
//       DB / 网络 / 设备。splitMemberId 的替身按 src/services/group/index.ts:26-37
//       的真实语义照抄(裸 id ≡ dlna、group:/local: 前缀 → null)。
import "../plugins/_env.js";

import { describe, it, expect, vi, beforeEach } from "vitest";

const H = vi.hoisted(() => {
  const h: any = {
    groups: new Map<string, any>(),
    // DLNA 可达性:集合为准;availSeq 用于「同一成员先后给出不同答案」
    // (leader 派生时可达、pollState 复查时又不可达)。
    dlnaAvailable: new Set<string>(),
    availSeq: new Map<string, boolean[]>(),
    dlnaCalls: [] as Array<{ id: string; fn: string; args: any[] }>,
    dlnaBehavior: new Map<string, (fn: string, args: any[]) => any>(),
    deviceStatus: new Map<string, any>(),
    deviceStatusThrows: new Set<string>(),
    apAvailable: new Set<string>(),
    apDisabled: new Set<string>(),
    apCalls: [] as Array<{ id: string; fn: string; args: any[] }>,
    apBehavior: new Map<string, (fn: string, args: any[]) => any>(),
    apBridgeOwned: new Set<string>(),
    // [MA-Only 2026-12-10] sendspin 在线的唯一真源：MA 设备同步快照。
    spinMa: null as any,
    spinCalls: [] as Array<{ fn: string; args: any[] }>,
    spinBehavior: null as any,
    groupVolume: 7,
    volumeWrites: [] as Array<[string, number]>,
    volumeSetThrows: false,
    logLines: [] as Array<{ level: string; msg: string }>,
    groupPollImpl: null as any,
  };
  return h;
});

vi.mock("../../src/services/group/index.js", () => ({
  getGroupManager: () => ({
    get: (id: string) => H.groups.get(id),
    setVolume: (id: string, v: number) => {
      if (H.volumeSetThrows) throw new Error("库写失败");
      H.volumeWrites.push([id, v]);
      H.groupVolume = v;
    },
    getVolume: (_id: string) => H.groupVolume,
  }),
  // 照抄 src/services/group/index.ts:26-37
  splitMemberId: (m: any) => {
    if (typeof m !== "string" || !m) return null;
    if (m.startsWith("group:") || m.startsWith("local:")) return null;
    if (m.startsWith("sendspin:")) {
      const id = m.slice("sendspin:".length);
      return id ? { kind: "sendspin", id } : null;
    }
    if (m.startsWith("airplay:")) {
      const id = m.slice("airplay:".length);
      return id ? { kind: "airplay", id } : null;
    }
    if (m.startsWith("dlna:")) {
      const id = m.slice("dlna:".length);
      return id ? { kind: "dlna", id } : null;
    }
    return { kind: "dlna", id: m };
  },
}));

// [A3 2026-12-10] native DLNA 控制面删除后，群组侧只剩「台账 + 在线态」读面：
// createDlnaProtocolPlayer / getDeviceStatus(SOAP) / dlnaCalls 记录器全部作废，
// 在线判定改从 ma/dlnaDeviceView 的 isDlnaDeviceAvailable 读取（语义不变：
// availSeq 可排程返回值，其次看 dlnaAvailable 集合）。
vi.mock("../../src/services/ma/dlnaDeviceView.js", () => ({
  getDlnaDevice: (id: string) => ({ id, name: `dev-${id}` }),
  getDlnaDeviceStatus: async (id: string) => {
    if (H.deviceStatusThrows.has(id)) throw new Error("device status 炸了");
    return H.deviceStatus.get(id) ?? { state: "STOPPED", position: 0, duration: 0, volume: 30, muted: false };
  },
  isDlnaDeviceAvailable: (id: string) => {
    const q = H.availSeq.get(id);
    if (q && q.length) return q.shift()!;
    return H.dlnaAvailable.has(id);
  },
  listDlnaDevices: () => Array.from(H.dlnaAvailable).map((id) => ({ id, name: `dev-${id}`, lastSeen: Date.now(), available: true, location: "" })),
}));

// 2026-12-10 A3：airplay 侧改由 ma/airplayDeviceView + deviceRegistry/* 提供
// （原 services/airplay/* 已整树删除）。真实模块会拉起 MA 运行时链，必须桩掉。
vi.mock("../../src/services/deviceRegistry/airplayRecords.js", () => ({
  setAirPlayDeviceAccess: () => undefined,
  isAirPlayDeviceDisabled: (id: string) => H.apDisabled.has(id),
}));

vi.mock("../../src/services/deviceRegistry/airplayDevices.js", () => ({
  getAirPlayDevice: (id: string) => (H.apAvailable.has(id) ? { id, name: id, lastSeen: Date.now() } : undefined),
  getAirPlayDevices: () => Array.from(H.apAvailable).map((id) => ({ id, name: id, lastSeen: Date.now() })),
}));

vi.mock("../../src/services/ma/airplayDeviceView.js", () => ({
  getAirPlayStatus: (id: string) => ({
    available: H.apAvailable.has(id),
    name: id,
    playbackState: "STOPPED",
    position: 0,
    duration: 0,
    volume: 30,
    muted: false,
  }),
  hasAirPlayDevice: (id: string) => H.apAvailable.has(id),
  listAirPlayDevices: () => Array.from(H.apAvailable).map((id) => ({ id, name: id })),
  rescanAirPlayDevices: async () => ({ scanned: 0 }),
  getBridgePeerStatus: async () => null,
}));

vi.mock("../../src/services/ma/runtime.js", () => ({ getMaDeviceSync: () => H.spinMa }));






vi.mock("../../src/utils/logger.js", () => ({
  createLogger: () => ({
    debug: (m: string) => H.logLines.push({ level: "debug", msg: m }),
    info: (m: string) => H.logLines.push({ level: "info", msg: m }),
    warn: (m: string) => H.logLines.push({ level: "warn", msg: m }),
    error: (m: string) => H.logLines.push({ level: "error", msg: m }),
  }),
}));

import {
  splitGroupMembers,
  hasOnlineMember,
  getOnlineMemberIds,
  getGroupLeaderDeviceId,
} from "../../src/services/group/protocolPlayer.js";

function reset() {
  H.groups.clear();
  H.dlnaAvailable.clear();
  H.availSeq.clear();
  H.dlnaCalls.length = 0;
  H.dlnaBehavior.clear();
  H.deviceStatus.clear();
  H.deviceStatusThrows.clear();
  H.apAvailable.clear();
  H.apDisabled.clear();
  H.apCalls.length = 0;
  H.apBehavior.clear();
  H.apBridgeOwned.clear();
  H.spinMa = null;
  H.spinCalls.length = 0;
  H.spinBehavior = null;
  H.groupVolume = 7;
  H.volumeWrites.length = 0;
  H.volumeSetThrows = false;
  H.logLines.length = 0;
  H.groupPollImpl = null;
}

beforeEach(reset);

function mkGroup(id: string, memberIds: string[], extra: any = {}) {
  H.groups.set(id, { id, name: id, memberIds, ...extra });
}
/** 以「MA 设备同步快照里有哪些 sendspin 设备」表达在线态。
 *  第二元素沿用旧语义：`{ready:false}` = 该设备 available:false，缺 ready = 在线。 */
function front(clients: Array<[string, any]>) {
  H.spinMa = {
    currentDevices: clients.map(([id, c]) => ({ kind: "sendspin", deviceId: id, available: c?.ready !== false })),
  };
}
const warns = () => H.logLines.filter((l) => l.level === "warn").map((l) => l.msg);

// ---------------- 成员分流 ----------------
describe("splitGroupMembers:按 kind 拆成员", () => {
  it("组不存在 → 三个空数组", () => {
    expect(splitGroupMembers("g-x")).toEqual({ dlna: [], airplay: [], spin: [] });
  });

  it("裸 id / dlna: / airplay: / sendspin: 各归其位,group: 与 local: 前缀被丢弃", () => {
    mkGroup("g1", ["bare1", "dlna:d2", "airplay:a3", "sendspin:c3", "group:g9", "local:u1"]);
    expect(splitGroupMembers("g1")).toEqual({ dlna: ["bare1", "d2"], airplay: ["a3"], spin: ["c3"] });
  });

  it("空前缀(只有 'sendspin:' 没有 id)→ splitMemberId 返回 null → 该成员被跳过", () => {
    mkGroup("g1", ["sendspin:", "dlna:", "airplay:", "", "dlna:ok"]);
    expect(splitGroupMembers("g1")).toEqual({ dlna: ["ok"], airplay: [], spin: [] });
  });
});

// ---------------- sendspin 在线判定 ----------------
describe("hasOnlineMember:airplay / sendspin 任一在线(MA 设备快照为唯一真源)", () => {
  it("组不存在 → false", () => {
    expect(hasOnlineMember("nope")).toBe(false);
  });

  it("sendspin 在线 → true;available:false → false", () => {
    mkGroup("g1", ["sendspin:c1"]);
    front([["c1", { ready: true }]]);
    expect(hasOnlineMember("g1")).toBe(true);
    front([["c1", { ready: false }]]);
    expect(hasOnlineMember("g1")).toBe(false);
  });

  it("airplay 在线也算(同一份快照按 kind 分派)", () => {
    mkGroup("g1", ["airplay:a1"]);
    H.spinMa = { currentDevices: [{ kind: "airplay", deviceId: "a1", available: true }] };
    expect(hasOnlineMember("g1")).toBe(true);
    H.spinMa.currentDevices[0].available = false;
    expect(hasOnlineMember("g1")).toBe(false);
  });

  it("DLNA 成员不参与判定(组只收 airplay/sendspin;历史裸 id 归 getOnlineMemberIds)", () => {
    mkGroup("g1", ["dlna:d1", "d1"]);
    H.dlnaAvailable.add("d1");
    front([]);
    expect(hasOnlineMember("g1")).toBe(false);
  });

  it("快照未同步 → false,不抛", () => {
    mkGroup("g1", ["sendspin:c1"]);
    H.spinMa = null;
    expect(hasOnlineMember("g1")).toBe(false);
  });
});

describe("getOnlineMemberIds / getGroupLeaderDeviceId:仅 DLNA 口径", () => {
  it("组不存在 → [] / undefined", () => {
    expect(getOnlineMemberIds("nope")).toEqual([]);
    expect(getGroupLeaderDeviceId("nope")).toBeUndefined();
  });

  it("只保留 kind=dlna 且当前可达的成员(裸 id 与 dlna: 都还原成裸 deviceId)", () => {
    mkGroup("g1", ["d1", "dlna:d2", "sendspin:c1"]);
    H.dlnaAvailable.add("d1");
    H.dlnaAvailable.add("c1"); // 即便 c1 这个 id 可达,它也不是 dlna 成员
    expect(getOnlineMemberIds("g1")).toEqual(["d1"]);
  });

  it("getGroupLeaderDeviceId 取在线 DLNA 成员里的第一个", () => {
    mkGroup("g1", ["d1", "d2"]);
    H.dlnaAvailable.add("d2");
    expect(getGroupLeaderDeviceId("g1")).toBe("d2");
  });
});

