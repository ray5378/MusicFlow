// v4.9.3 方向 A 定向单测:纯 AirPlay 组强制走 Sendspin 桥。
// 覆盖:
//   ① spin=0 且 ap>0 → prepareBridgeRoute 照走(不再要求组内有 sendspin 成员),
//     且组落库音量随 bridgePrepare 下发(initialVolume);
//   ② 纯 AP 桥组仍起组泵(spin job 带 bridge 规格下发)且桥成员不 solo cast;
//   ③ prepare 全失败 → 本曲该设备不播放(D7:不回落 solo cast),本组无可用出流即抛错;
//   ④ 暖复用:同集合同协议二连播沿用 token、不拆桥;
//   ⑤ 传输 op(暂停/停)落到组泵(spinOp 对纯 AP 桥组不再早退);
//   ⑥ pollState / getGroupStatus:leader=桥占用 airplay 的纯 AP 组从组泵派生;
//   ⑦ isGroupBridgeSessionAttached:组存在且设备仍是成员才豁免互斥。
// 全部依赖 mock,不碰真实网络/子进程(同 GroupProtocolPlayerRoutes.test.ts 姿势)。
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  const calls: Record<string, string[]> = {};
  const rec = (id: string, s: string): void => { (calls[id] ??= []).push(s); };

  const groups = new Map<string, { id: string; name: string; memberIds: string[] }>();
  const gmVolumeWrite: Array<[string, number]> = [];
  const gm = {
    get: (id: string) => groups.get(id),
    list: () => Array.from(groups.values()),
    getVolume: () => 37,
    setVolume: (id: string, v: number) => { gmVolumeWrite.push([id, v]); return v; },
    resolveMemberStates: () => [],
    groupsOfDevice: () => [],
  };

  const apStatus: Record<string, any> = {};
  const bridgeOwned = new Set<string>();
  const devices: Record<string, { available: boolean }> = {};
  const devStatus: Record<string, any> = {};
  /** 桥成员档案(host/port/lastSeen)：轻探活路径用；默认空 = 不探测。 */
  const apDevices: Record<string, any> = {};
  /** 轻探活结果：默认可达；显式 false 模拟死设备。 */
  const probeAlive: Record<string, boolean> = {};

  const prepareCalls: Array<{ deviceId: string; token: string; protocol: string; groupId?: string; opts?: any }> = [];
  const prepareFail = new Set<string>();
  const prepareFailWith = new Map<string, string>();
  /** 首次 prepare 挂起(永不返回):模拟 2026-11-29 240「源未就绪时桥侧等不到回复」。 */
  const prepareHangOnce = new Set<string>();
  const bridgeStopCalls: Array<{ token: string; deviceId?: string }> = [];
  const bridgeSyncCalls: Array<{ gname: string; deviceIds: string[] }> = [];
  const spinPlayCalls: any[] = [];
  const transportCalls: Array<{ gname: string; op: string; arg?: any }> = [];
  const state = { groupPoll: { playing: true, paused: false, positionMs: 12_000, durationMs: 100_000 } };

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
        return { playerId: pid, playbackState: "PLAYING", position: 9, duration: 100, updatedAt: 1 };
      },
    };
  }

  function spinPlayer(gid: string) {
    const key = `spin:${gid}`;
    return {
      playerId: key,
      async playMedia(item: any, baseUrl: string, startMs: number, extra?: any) {
        spinPlayCalls.push({ gid, songId: item.songId, startMs, extra });
        return { mediaUri: `spin-${gid}` };
      },
      async stop() { rec(key, "stop"); },
      async pause() { rec(key, "pause"); },
      async resume() { rec(key, "resume"); },
      async seek(s: number) { rec(key, `seek:${s}`); },
      async setVolume(v: number) { rec(key, `vol:${v}`); },
      async pollState() {
        rec(key, "poll");
        return { playerId: key, playbackState: "PLAYING", position: 12, duration: 100, mediaUri: "spin", updatedAt: 2 };
      },
    };
  }

  function reset(): void {
    for (const k of Object.keys(calls)) delete calls[k];
    groups.clear();
    gmVolumeWrite.length = 0;
    for (const k of Object.keys(apStatus)) delete apStatus[k];
    bridgeOwned.clear();
    for (const k of Object.keys(devices)) delete devices[k];
    for (const k of Object.keys(devStatus)) delete devStatus[k];
    for (const k of Object.keys(apDevices)) delete apDevices[k];
    for (const k of Object.keys(probeAlive)) delete probeAlive[k];
    prepareCalls.length = 0;
    prepareFail.clear();
    prepareFailWith.clear();
    prepareHangOnce.clear();
    bridgeStopCalls.length = 0;
    bridgeSyncCalls.length = 0;
    spinPlayCalls.length = 0;
    transportCalls.length = 0;
  }

  return { calls, rec, groups, gm, gmVolumeWrite, apStatus, bridgeOwned, devices, devStatus, apDevices, probeAlive,
    prepareCalls, prepareFail, prepareFailWith, prepareHangOnce, bridgeStopCalls, bridgeSyncCalls,
    spinPlayCalls, transportCalls, state, protoPlayer, spinPlayer, reset };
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
}));

vi.mock("../../src/services/airplay/protocolPlayer.js", () => ({
  // 统一入口:桥开 ⇒ 单机伪组桥播放器;组层只在 `MUSICFLOW_AIRPLAY_BRIDGE=0` 回滚时扇出本桩。
  createAirPlayPlayerForDevice: (id: string) => h.protoPlayer("airplay", id),
  createAirPlayProtocolPlayer: (id: string) => h.protoPlayer("airplay", id),
}));

vi.mock("../../src/services/airplay/control.js", () => ({
  // protocolPlayer 建 BridgeSocketSpec 时会取 PCM 载体;本用例统一 s16le。
  bridgePcmFormatForDevice: () => "s16le" as const,
  getAirPlayStatus: (id: string) =>
    h.apStatus[id] ?? { available: false, name: id, playbackState: "IDLE", position: 0, duration: 0, volume: 0, muted: false },
  isAirPlayDeviceDisabled: () => false,
  isAirplayBridgeEnabled: () => true,
  isBridgeOwned: (id: string) => h.bridgeOwned.has(id),
  selectAirPlayBridgeProtocol: () => "raop" as const,
  bridgePrepareDevice: async (deviceId: string, token: string, protocol: string, groupId?: string, opts?: any) => {
    h.prepareCalls.push({ deviceId, token, protocol, groupId, opts });
    if (h.prepareFailWith.has(deviceId)) throw new Error(h.prepareFailWith.get(deviceId));
    if (h.prepareFail.has(deviceId)) throw new Error("prepare failed");
    if (h.prepareHangOnce.delete(deviceId)) return new Promise<never>(() => { /* 永不返回 */ });
    return { listening: true as const, socketPath: `/tmp/b_${deviceId}_${token}.sock` };
  },
  bridgeStopDevice: async (token: string, deviceId?: string) => {
    h.bridgeStopCalls.push({ token, deviceId });
  },
}));

// 轻探活：默认可达；测试可把 probeAlive[id] 设为 false 模拟离线成员。
vi.mock("../../src/services/airplay/raopProbe.js", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, probeAirplayAlive: async (id: string) => h.probeAlive[id] !== false };
});

// 设备档案：默认无记录（旧用例零探测）；轻探活用例显式给 host/port/lastSeen。
vi.mock("../../src/services/airplay/discovery.js", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, getAirPlayDevice: (id: string) => h.apDevices[id] };
});

vi.mock("../../src/services/airplay/bridgeChannel.js", () => ({
  bridgeSocketPath: (deviceId: string, token: string) => `/tmp/b_${deviceId}_${token}.sock`,
}));

vi.mock("../../src/services/sendspin/index.js", () => ({
  getSendspinFront: () => null,
  sendspinGroupBridgeSync: async (_g: string, specs: Array<{ deviceId: string }>) => {
    h.bridgeSyncCalls.push({ gname: _g, deviceIds: specs.map((s) => s.deviceId) });
    return { synced: specs.length, backfilled: 0, confirmed: true };
  },
  sendspinGroupPoll: async () => h.state.groupPoll,
  sendspinBridgeStatus: async () => [],
  sendspinBridgeDetach: async () => true,
  sendspinGroupJoin: async () => true,
  sendspinGroupTransport: async (gname: string, op: string, arg?: any) => {
    h.transportCalls.push({ gname, op, arg });
    return true;
  },
}));

vi.mock("../../src/services/sendspin/playerCore.js", () => ({
  sendspinGroupName: (gid: string) => `ug:${gid}`,
}));

vi.mock("../../src/services/sendspin/protocolPlayer.js", () => ({
  createSendspinGroupPlayer: (gid: string) => h.spinPlayer(gid),
}));

vi.mock("../../src/services/airplay/supervisor.js", () => ({
  airplaySupervisor: { isRunning: () => false, rpc: async () => null },
}));

vi.mock("../../src/services/player/index.js", () => ({
  getQueueController: () => ({ stopPlayback: () => {}, snapshot: () => null }),
  getPlayerController: () => ({ reportState: () => {} }),
}));

import {
  createGroupProtocolPlayer,
  getBridgeUnavailableReason,
  getGroupStatus,
  isGroupBridgeSessionAttached,
  setBridgeRoutesForTest,
} from "../../src/services/group/protocolPlayer.js";

function makeItem(songId = "s1"): any { return { songId, title: "t", mime: "audio/mpeg", duration: 100 }; }
function setGroup(memberIds: string[], id = "g1"): void { h.groups.set(id, { id, name: "组", memberIds }); }
function apOn(id: string): void {
  h.apStatus[id] = { available: true, name: id, playbackState: "PLAYING", position: 5, duration: 100, volume: 50, muted: false };
}

beforeEach(() => {
  h.reset();
  // activeBridgeRoutes 是模块级事实源:不清会让上一用例的残留路由把本用例的首播
  // 判成 warm 复用(settleDlna=false),冷建语义断言失真。
  setBridgeRoutesForTest(new Map());
});

describe("v4.9.3 方向 A:纯 AirPlay 组强制走桥", () => {
  it("spin=0 且 ap>0:prepareBridgeRoute 照走,组泵带桥规格起推,桥成员不 solo cast,组落库音量随 prepare 下发", async () => {
    setGroup(["airplay:ap1"]);
    apOn("ap1");
    const r = await createGroupProtocolPlayer("g1").playMedia(makeItem(), "http://b");
    expect(h.prepareCalls).toHaveLength(1);
    expect(h.prepareCalls[0].deviceId).toBe("ap1");
    expect(h.prepareCalls[0].groupId).toBe("g1");
    // 组落库音量(getVolume=37)作为 initialVolume 随 prepare 下发(§音量语义)
    expect(h.prepareCalls[0].opts?.initialVolume).toBe(37);
    // 冷建(新 token)⇒ settleDlna=true(v4.9.4:桥 prepare 先 settle 同 host DLNA)
    expect(h.prepareCalls[0].opts?.settleDlna).toBe(true);
    // 组泵起推且桥规格透传
    expect(h.spinPlayCalls).toHaveLength(1);
    expect(h.spinPlayCalls[0].songId).toBe("s1");
    expect(h.spinPlayCalls[0].extra?.sockets).toHaveLength(1);
    expect(h.spinPlayCalls[0].extra.sockets[0].deviceId).toBe("ap1");
    // 桥成员不 solo cast(桥消费组泵 PCM)
    expect(h.calls["ap1"]).toBeUndefined();
    expect(r.mediaUri).toBe("spin-g1");
  });

  it("prepare 全失败 → 桥路由为 null,纯 AP 成员本曲不播放(D7 不回落 solo cast),本组无可用出流即抛错", async () => {
    setGroup(["airplay:ap1"]);
    apOn("ap1");
    h.prepareFail.add("ap1");
    // D7:失败者不 solo cast ⇒ jobs 为空 ⇒ 本组无任何出流,playMedia 抛「全部成员 cast 失败」
    await expect(createGroupProtocolPlayer("g1").playMedia(makeItem(), "http://b")).rejects.toThrow(
      /全部成员 cast 失败/,
    );
    expect(h.spinPlayCalls).toHaveLength(0); // 无桥规格不起泵
    expect(h.calls["ap1"]).toBeUndefined(); // ★ 不得回落 legacy solo cast
    expect(getBridgeUnavailableReason("ap1")?.reason).toMatch(/prepare failed/);
  });

  it("失败设备进负缓存:下一首歌不再为它发起 bridgePrepare(离线成员不拖住起播)", async () => {
    setGroup(["airplay:ap1"]);
    apOn("ap1");
    h.prepareFail.add("ap1");
    const p = createGroupProtocolPlayer("g1");
    await expect(p.playMedia(makeItem(), "http://b")).rejects.toThrow(/全部成员 cast 失败/);
    h.prepareCalls.length = 0; // 只统计第二首
    await expect(p.playMedia(makeItem("s2"), "http://b")).rejects.toThrow(/全部成员 cast 失败/);
    expect(h.prepareCalls).toHaveLength(0); // ★ 负缓存命中:零网络握手
    expect(getBridgeUnavailableReason("ap1")?.reason).toMatch(/负缓存/);
  });

  it("可疑成员(>60s 无活动):起播前 500ms 轻探活,不可达直接跳过,不发起 10s 握手", async () => {
    setGroup(["airplay:ap1"]);
    apOn("ap1");
    h.apDevices.ap1 = { host: "10.0.0.9", port: 5000, lastSeen: Date.now() - 120_000 };
    h.probeAlive.ap1 = false;
    await expect(createGroupProtocolPlayer("g1").playMedia(makeItem(), "http://b")).rejects.toThrow(
      /全部成员 cast 失败/,
    );
    expect(h.prepareCalls).toHaveLength(0); // ★ 死设备不进入握手预算
    expect(getBridgeUnavailableReason("ap1")?.reason).toMatch(/轻探活/);
  });

  it("可疑成员轻探活可达 → 清掉失败史并正常建桥", async () => {
    setGroup(["airplay:ap1"]);
    apOn("ap1");
    h.apDevices.ap1 = { host: "10.0.0.9", port: 5000, lastSeen: Date.now() - 120_000 };
    h.probeAlive.ap1 = true;
    await createGroupProtocolPlayer("g1").playMedia(makeItem(), "http://b");
    expect(h.prepareCalls).toHaveLength(1);
    expect(h.spinPlayCalls).toHaveLength(1);
  });

  it("暖复用:同集合同协议二连播沿用 token、不拆桥(routeReusable 判据改 ap 集合)", async () => {
    setGroup(["airplay:ap1"]);
    apOn("ap1");
    const p = createGroupProtocolPlayer("g1");
    await p.playMedia(makeItem(), "http://b");
    await p.playMedia(makeItem("s2"), "http://b");
    expect(h.prepareCalls).toHaveLength(2);
    expect(h.prepareCalls[1].token).toBe(h.prepareCalls[0].token);
    expect(h.bridgeStopCalls).toHaveLength(0);
    // 冷建 settle、暖复用不 settle(v4.9.4)
    expect(h.prepareCalls[0].opts?.settleDlna).toBe(true);
    expect(h.prepareCalls[1].opts?.settleDlna).toBe(false);
  });

  it("纯 AP 桥组传输 op 落泵:pause/stop 经 spinOp 下发组泵(spinOp 不再对 sp=0 早退)", async () => {
    setGroup(["airplay:ap1"]);
    apOn("ap1");
    const p = createGroupProtocolPlayer("g1");
    await p.playMedia(makeItem(), "http://b");
    await p.pause();
    await p.stop();
    expect(h.calls["spin:g1"]).toContain("pause");
    expect(h.calls["spin:g1"]).toContain("stop");
    // stop 后桥路由回收
    expect(h.bridgeStopCalls).toHaveLength(1);
  });

  it("pollState:leader=桥占用 airplay 的纯 AP 组从共享组泵派生(不落 solo 恒 STOPPED)", async () => {
    setGroup(["airplay:ap1"]);
    apOn("ap1");
    h.bridgeOwned.add("ap1");
    const s = await createGroupProtocolPlayer("g1").pollState();
    expect(s.playbackState).toBe("PLAYING");
    expect(s.position).toBe(12);
    expect(h.calls["spin:g1"]).toContain("poll");
    expect(h.calls["ap1"]).toBeUndefined();
  });

  it("getGroupStatus:纯 AP 桥组回组泵状态 + player_groups 落库音量", async () => {
    setGroup(["airplay:ap1"]);
    apOn("ap1");
    h.bridgeOwned.add("ap1");
    const st = await getGroupStatus("g1");
    expect(st.state).toBe("PLAYING");
    expect(st.volume).toBe(37);
  });

  it("isGroupBridgeSessionAttached:组存在且设备仍是成员才豁免;组解散/设备移出/非成员均 false", () => {
    setGroup(["airplay:ap1", "dlna:d1"]);
    expect(isGroupBridgeSessionAttached("g1", "ap1")).toBe(true);
    expect(isGroupBridgeSessionAttached("g1", "ap2")).toBe(false);
    expect(isGroupBridgeSessionAttached("nope", "ap1")).toBe(false);
    setGroup(["dlna:d1"]);
    expect(isGroupBridgeSessionAttached("g1", "ap1")).toBe(false);
  });
});

// 2026-11-29 240 事故回归:看门狗/桥不能只看"桥侧等待"。
// 现场:warm-reuse prepare 在 airplay 子进程里立刻返回,主进程事件循环被取源拖住,
// 5s cap 17.7s 才触发 → 旧代码把它当 D7,还 bridgeStopDevice 拆掉正在出声的暖会话,
// 导致整曲静音 + 88s 空窗。修复后:超时(非设备原因)不判 D7、不拆暖会话;
// 源就绪(泵起流)后按原 token 重 prepare 一次并 bridgeSync 补挂。
describe("2026-11-29 240:源未就绪时桥 prepare 超时不得判死", () => {
  it("暖复用 prepare 超时(源侧慢 20s)→ 不判 D7、不 stop 暖会话、源起流后原 token 重 prepare 并补挂", async () => {
    vi.useFakeTimers();
    try {
      setGroup(["airplay:ap1"]);
      apOn("ap1");
      // 上一条路由仍在(warm):token 即正在出声的会话,绝不能 stop。
      setBridgeRoutesForTest(new Map([["g1", [
        { deviceId: "ap1", socketPath: "/tmp/b_ap1_tokWarm.sock", token: "tokWarm", protocol: "raop" as const },
      ]]]));
      h.prepareHangOnce.add("ap1");

      const p = createGroupProtocolPlayer("g1");
      const playing = p.playMedia(makeItem(), "http://b");
      // 取源 20s:cap(暖 8s)先在源就绪前过期。
      await vi.advanceTimersByTimeAsync(20_000);
      const r = await playing;
      await vi.advanceTimersByTimeAsync(0); // 让 void retryDeferredBridges 的微任务跑完

      // ① 不判 D7、不进负缓存
      expect(getBridgeUnavailableReason("ap1")).toBeUndefined();
      // ② 绝不拆正在用的暖会话
      expect(h.bridgeStopCalls).toHaveLength(0);
      // ③ 暖复用超时仍沿用旧规格起播(泵带 1 条桥规格)
      expect(h.spinPlayCalls).toHaveLength(1);
      expect(h.spinPlayCalls[0].extra?.sockets).toHaveLength(1);
      expect(h.spinPlayCalls[0].extra.sockets[0].token).toBe("tokWarm");
      // ④ 源起流后重 prepare 一次:同 token 暖复用,并 bridgeSync 补挂
      expect(h.prepareCalls).toHaveLength(2);
      expect(h.prepareCalls[1].token).toBe("tokWarm");
      expect(h.prepareCalls[1].opts?.settleDlna).toBe(false); // 源已在出流,绝不再 settle/stop
      expect(h.bridgeSyncCalls.at(-1)?.deviceIds).toEqual(["ap1"]);
      expect(r.mediaUri).toBe("spin-g1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("源就绪后桥真失败(ECONNREFUSED)→ 仍正常 D7 + 长负缓存", async () => {
    setGroup(["airplay:ap1"]);
    apOn("ap1");
    h.prepareFailWith.set("ap1", "connect ECONNREFUSED 192.168.1.9:5000");
    const p = createGroupProtocolPlayer("g1");
    await expect(p.playMedia(makeItem(), "http://b")).rejects.toThrow(
      /全部成员 cast 失败/,
    );
    expect(getBridgeUnavailableReason("ap1")?.reason).toMatch(/ECONNREFUSED/);
    expect(h.bridgeStopCalls).toHaveLength(0);
    expect(h.bridgeSyncCalls).toHaveLength(0);
    // 负缓存:下一首不再为它付握手探测
    h.prepareCalls.length = 0;
    await expect(p.playMedia(makeItem("s2"), "http://b")).rejects.toThrow(
      /全部成员 cast 失败/,
    );
    expect(h.prepareCalls).toHaveLength(0);
  });
});
