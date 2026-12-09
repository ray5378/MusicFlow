// ==================== group/protocolPlayer 行为测试 ====================
// 目标:覆盖 src/services/group/protocolPlayer.ts 的成员分流 / 在线判定 / leader 派生 /
//       组播放扇出(dlna 逐成员 cast + sendspin 组单发)/ 状态派生。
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
    spinFront: null as any,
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

vi.mock("../../src/services/dlna/control.js", () => {
  const rec = async (id: string, fn: string, args: any[]) => {
    H.dlnaCalls.push({ id, fn, args });
    const custom = H.dlnaBehavior.get(id);
    if (custom) {
      const r = custom(fn, args);
      if (r instanceof Error) throw r;
      return r;
    }
    if (fn === "pollState") {
      if (H.deviceStatusThrows.has(id)) throw new Error("SOAP 炸了");
      return H.deviceStatus.get(id) ?? { playerId: `dlna:${id}`, playbackState: "STOPPED", position: 0, duration: 0, updatedAt: 0 };
    }
    return { mediaUri: `http://cast/${id}` };
  };
  return {
    createDlnaProtocolPlayer: (id: string) => ({
      playerId: `dlna:${id}`,
      playMedia: (item: any, baseUrl: string) => rec(id, "playMedia", [item, baseUrl]),
      stop: () => rec(id, "stop", []),
      pause: () => rec(id, "pause", []),
      resume: () => rec(id, "resume", []),
      seek: (s: number) => rec(id, "seek", [s]),
      setVolume: (v: number) => rec(id, "setVolume", [v]),
      pollState: () => rec(id, "pollState", []),
    }),
    getDevice: (id: string) => ({ id, name: `dev-${id}` }),
    getDeviceStatus: async (id: string) => {
      if (H.deviceStatusThrows.has(id)) throw new Error("device status 炸了");
      return H.deviceStatus.get(id) ?? { state: "STOPPED", position: 0, duration: 0, volume: 30, muted: false };
    },
    isDeviceAvailable: (id: string) => {
      const q = H.availSeq.get(id);
      if (q && q.length) return q.shift()!;
      return H.dlnaAvailable.has(id);
    },
  };
});

vi.mock("../../src/services/airplay/control.js", () => ({
  isAirPlayDeviceDisabled: (id: string) => H.apDisabled.has(id),
  getAirPlayStatus: (id: string) => ({
    available: H.apAvailable.has(id) && !H.apDisabled.has(id),
    name: `ap-${id}`,
    playbackState: "IDLE",
    position: 0,
    duration: 0,
    volume: 40,
    muted: false,
  }),
  // Phase 3 桥接路由:开关关死 → prepareBridgeRoute 直接跳过(纯 sendspin/dlna 原语义)。
  // isBridgeOwned 走 H.apBridgeOwned 事实表(默认空 → airplay 成员原样扇出)。
  isAirplayBridgeEnabled: () => false,
  isBridgeOwned: (id: string) => H.apBridgeOwned.has(id),
  hasActiveSession: () => false,
  bridgePrepareDevice: async () => {
    throw new Error("bridgePrepareDevice 不应在桥接开关关闭时被调用");
  },
  bridgeStopDevice: async () => {},
}));

vi.mock("../../src/services/airplay/protocolPlayer.js", () => {
  const rec = async (id: string, fn: string, args: any[]) => {
    H.apCalls.push({ id, fn, args });
    const custom = H.apBehavior.get(id);
    if (custom) {
      const r = custom(fn, args);
      if (r instanceof Error) throw r;
      return r;
    }
    return fn === "pollState"
      ? { playerId: `airplay:${id}`, playbackState: "PLAYING", position: 9, duration: 80, updatedAt: 0 }
      : { mediaUri: `http://apcast/${id}` };
  };
  const fakePlayer = (id: string) => ({
    playerId: `airplay:${id}`,
    playMedia: (item: any, baseUrl: string, startMs?: number) => rec(id, "playMedia", [item, baseUrl, startMs]),
    stop: () => rec(id, "stop", []),
    pause: () => rec(id, "pause", []),
    resume: () => rec(id, "resume", []),
    seek: (sec: number) => rec(id, "seek", [sec]),
    setVolume: (v: number) => rec(id, "setVolume", [v]),
    pollState: () => rec(id, "pollState", []),
  });
  return {
    // 统一入口(桥开 ⇒ 单机伪组桥播放器);本文件 mock 的开关恒为关 ⇒ 组层扇出仍走本桩。
    createAirPlayPlayerForDevice: (id: string) => fakePlayer(id),
    createAirPlayProtocolPlayer: (id: string) => fakePlayer(id),
  };
});

vi.mock("../../src/services/sendspin/index.js", () => ({
  getSendspinFront: () => H.spinFront,
  sendspinGroupPoll: async (gname: string) => {
    if (!H.groupPollImpl) throw new Error("no poll impl");
    return H.groupPollImpl(gname);
  },
}));

vi.mock("../../src/services/sendspin/protocolPlayer.js", () => {
  const rec = async (gid: string, fn: string, args: any[]) => {
    H.spinCalls.push({ fn, args });
    if (H.spinBehavior) {
      const r = H.spinBehavior(fn, args);
      if (r instanceof Error) throw r;
      if (r !== undefined) return r;
    }
    return fn === "pollState" ? { playerId: `sendspin:${gid}`, playbackState: "PLAYING", position: 42, duration: 100, updatedAt: 0 } : { mediaUri: "http://spin/group" };
  };
  return {
    createSendspinGroupPlayer: (gid: string) => ({
      playerId: `sendspin:${gid}`,
      playMedia: (item: any, baseUrl: string) => rec(gid, "playMedia", [item, baseUrl]),
      stop: () => rec(gid, "stop", []),
      pause: () => rec(gid, "pause", []),
      resume: () => rec(gid, "resume", []),
      seek: (s: number) => rec(gid, "seek", [s]),
      setVolume: (v: number) => rec(gid, "setVolume", [v]),
      pollState: () => rec(gid, "pollState", []),
    }),
  };
});

vi.mock("../../src/services/sendspin/playerCore.js", () => ({
  sendspinGroupName: (gid: string) => `ug:${gid}`,
}));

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
  getOnlineSendspinIds,
  hasOnlineMember,
  getGroupLeader,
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
  H.spinFront = null;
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
function front(clients: Array<[string, any]>, groups: Array<[string, any]> = []) {
  H.spinFront = { clients: new Map(clients), groups: new Map(groups) };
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
describe("getOnlineSendspinIds:走 front.clients 的 ready 判定", () => {
  it("组内没有 sendspin 成员 → [] 且不去取 front", () => {
    mkGroup("g1", ["d1"]);
    expect(getOnlineSendspinIds("g1")).toEqual([]);
  });

  it("front 尚未建立 → []", () => {
    mkGroup("g1", ["sendspin:c1"]);
    H.spinFront = null;
    expect(getOnlineSendspinIds("g1")).toEqual([]);
  });

  it("ready!==false 视为在线;ready:false 与 client 缺失都剔除;返回裸 clientId", () => {
    mkGroup("g1", ["sendspin:c1", "sendspin:c2", "sendspin:c3", "d1"]);
    front([["c1", { ready: true }], ["c2", { ready: false }]]);
    expect(getOnlineSendspinIds("g1")).toEqual(["c1"]);
  });

  it("client 存在但无 ready 字段 → 视为在线(仅显式 false 才算离线)", () => {
    mkGroup("g1", ["sendspin:c1"]);
    front([["c1", { volume: 10 }]]);
    expect(getOnlineSendspinIds("g1")).toEqual(["c1"]);
  });
});

describe("hasOnlineMember:DLNA 在线 或 sendspin 在线", () => {
  it("仅 DLNA 在线 → true", () => {
    mkGroup("g1", ["d1"]);
    H.dlnaAvailable.add("d1");
    expect(hasOnlineMember("g1")).toBe(true);
  });

  it("DLNA 离线但 sendspin 在线 → true", () => {
    mkGroup("g1", ["dlna:d1", "sendspin:c1"]);
    front([["c1", { ready: true }]]);
    expect(hasOnlineMember("g1")).toBe(true);
  });

  it("两者都离线 → false", () => {
    mkGroup("g1", ["dlna:d1", "sendspin:c1"]);
    front([["c1", { ready: false }]]);
    expect(hasOnlineMember("g1")).toBe(false);
  });
});

// ---------------- leader 派生 ----------------
describe("getGroupLeader:固定顺序首个在线成员(跨 kind)", () => {
  it("组不存在 → undefined", () => {
    expect(getGroupLeader("nope")).toBeUndefined();
  });

  it("首个成员是离线 DLNA、其后是在线 sendspin → 取 sendspin", () => {
    mkGroup("g1", ["dlna:d1", "sendspin:c1"]);
    front([["c1", { ready: true }]]);
    expect(getGroupLeader("g1")).toEqual({ kind: "sendspin", id: "c1" });
  });

  it("首个在线成员是 DLNA → 取 DLNA(kind=dlna,返回裸 deviceId)", () => {
    mkGroup("g1", ["dlna:d1", "sendspin:c1"]);
    H.dlnaAvailable.add("d1");
    front([["c1", { ready: true }]]);
    expect(getGroupLeader("g1")).toEqual({ kind: "dlna", id: "d1" });
  });

  it("无法解析的成员(group:/local:)被跳过,不影响后续成员当选", () => {
    mkGroup("g1", ["group:gx", "local:u1", "d1"]);
    H.dlnaAvailable.add("d1");
    expect(getGroupLeader("g1")).toEqual({ kind: "dlna", id: "d1" });
  });

  it("全部离线 → undefined", () => {
    mkGroup("g1", ["dlna:d1", "sendspin:c1"]);
    front([["c1", { ready: false }]]);
    expect(getGroupLeader("g1")).toBeUndefined();
  });

  it("sendspin 成员不在线时不会回落到后面那个 DLNA 之前就返回(顺序即优先级)", () => {
    mkGroup("g1", ["sendspin:c1", "dlna:d1"]);
    H.dlnaAvailable.add("d1");
    front([]); // c1 缺 client → 离线
    expect(getGroupLeader("g1")).toEqual({ kind: "dlna", id: "d1" });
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

// ---------------- airplay 成员(2026-10-24 入组) ----------------
describe("airplay 成员:在线判定 / leader / 扇出 / 状态派生", () => {
  it("getOnlineAirplayIds:剔除禁用与不可用设备", async () => {
    const { getOnlineAirplayIds } = await import("../../src/services/group/protocolPlayer.js");
    mkGroup("g1", ["airplay:a1", "airplay:a2", "airplay:a3"]);
    H.apAvailable.add("a1");
    H.apAvailable.add("a2");
    H.apDisabled.add("a2");
    expect(getOnlineAirplayIds("g1")).toEqual(["a1"]);
  });

  it("hasOnlineMember:仅 airplay 在线 → true;全离线 → false", () => {
    mkGroup("g1", ["airplay:a1", "sendspin:c1"]);
    H.apAvailable.add("a1");
    front([["c1", { ready: false }]]);
    expect(hasOnlineMember("g1")).toBe(true);
    H.apAvailable.clear();
    expect(hasOnlineMember("g1")).toBe(false);
  });

  it("getGroupLeader:首个在线 airplay 成员当选(kind=airplay)", () => {
    mkGroup("g1", ["airplay:a1", "airplay:a2"]);
    H.apAvailable.add("a2");
    expect(getGroupLeader("g1")).toEqual({ kind: "airplay", id: "a2" });
  });

});
