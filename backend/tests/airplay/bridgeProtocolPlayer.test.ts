// ==================== AirPlay 桥播放器适配层(protocolPlayer.ts 桥分支) ====================
//
// 基线 25%:旧测试只覆盖直连路径(createAirPlayProtocolPlayer)。本文件补齐:
//   ① 单机桥播放器的冷启/暖复用 token 纪律(暖复用 = 同 token + settleDlna=false);
//   ② manual 标记、倍速透传、stop 时拆路由;
//   ③ BUFFERING→PLAYING 归一(泵内部预填充口径不是设备状态);
//   ④ getBridgePeerStatus 的单机伪组 / 群组桥两种派生口径。
// 全部走替身:不建真实桥会话、不连 sendspin 泵。
import { describe, it, expect, vi, beforeEach } from "vitest";

const P = vi.hoisted(() => {
  let enabled = true;
  const status: any = {
    available: true, volume: 55, playbackState: "PLAYING",
    position: 10, duration: 200, updatedAt: 1_700_000_000_000,
  };
  const ctrl = {
    castToAirPlayDevice: vi.fn(async (_o: any) => {}),
    getAirPlayMediaUri: vi.fn((_id: string) => undefined as string | undefined),
    getAirPlayStatus: vi.fn((_id: string) => status),
    isAirplayBridgeEnabled: vi.fn(() => enabled),
    bridgePrepareDevice: vi.fn(async (..._a: any[]) => {}),
    bridgeStopDevice: vi.fn(async (..._a: any[]) => {}),
    bridgeManualDevice: vi.fn(async (..._a: any[]) => {}),
    selectAirPlayBridgeProtocol: vi.fn(() => "raop"),
    pauseAirPlay: vi.fn(async (..._a: any[]) => {}),
    resumeAirPlay: vi.fn(async (..._a: any[]) => {}),
    seekAirPlay: vi.fn(async (..._a: any[]) => {}),
    setAirPlayVolume: vi.fn(async (..._a: any[]) => {}),
    stopAirPlay: vi.fn(async (..._a: any[]) => {}),
  };
  const gps = new Map<string, any>();
  function gpFor(name: string): any {
    if (!gps.has(name)) {
      gps.set(name, {
        playMedia: vi.fn(async () => ({ mediaUri: `gp:${name}` })),
        stop: vi.fn(async () => {}),
        pause: vi.fn(async () => {}),
        resume: vi.fn(async () => {}),
        seek: vi.fn(async (_s: number) => {}),
        pollState: vi.fn(async () => ({
          playerId: "x", playbackState: "PLAYING", position: 1, duration: 2,
        })),
      });
    }
    return gps.get(name);
  }
  const poll = vi.fn(async (..._a: any[]) => ({
    playing: true, paused: false, positionMs: 1000, durationMs: 10000, displayPositionMs: 1500,
  }));
  const snapshot = vi.fn((_id: string) => ({ items: [] as any[] }));
  const groupOf = vi.fn((_id: string) => undefined as string | undefined);
  const front: any = { groups: new Map<string, any>() };
  return {
    ctrl, status, gps, gpFor, poll, snapshot, groupOf, front,
    get enabled() { return enabled; },
    set enabled(v: boolean) { enabled = v; },
  };
});

vi.mock("../../src/services/airplay/control.js", () => P.ctrl);
vi.mock("../../src/services/airplay/session.js", () => ({
  createAirPlaySession: (_s: string, _d: string, base: string) => ({ token: "tk", streamUrl: `${base}/st/tk` }),
}));
vi.mock("../../src/services/player/playbackSpeed.js", () => ({ getPlaybackSpeed: () => 1.25 }));
vi.mock("../../src/services/sendspin/protocolPlayer.js", () => ({
  createSendspinGroupPlayer: (name: string) => P.gpFor(name),
}));
vi.mock("../../src/services/sendspin/playerCore.js", () => ({
  sendspinGroupName: (x: string) => `ug:${x}`,
}));
vi.mock("../../src/services/sendspin/index.js", () => ({
  sendspinGroupPoll: (...a: any[]) => P.poll(...a),
  getSendspinFront: () => P.front,
}));
vi.mock("../../src/services/group/protocolPlayer.js", () => ({
  groupIdOfBridgeMember: (id: string) => P.groupOf(id),
}));
vi.mock("../../src/services/player/index.js", () => ({
  getQueueController: () => ({ snapshot: (id: string) => P.snapshot(id) }),
}));

import {
  createAirPlayBridgePlayer,
  createAirPlayPlayerForDevice,
  getBridgePeerStatus,
  isSoloBridgeDevice,
  listSoloBridgeRoutes,
  soloBridgeGroupId,
} from "../../src/services/airplay/protocolPlayer.js";
import { PlaybackState } from "../../src/services/player/types.js";

const ITEM: any = {
  songId: "s1", title: "标题", artist: "歌手", album: "专辑",
  coverArt: "http://h/cover.jpg", mime: "audio/flac", duration: 200,
};

let seq = 0;
const dev = (p = "bpp") => `${p}-${Date.now()}-${++seq}`;

beforeEach(() => {
  P.enabled = true;
  Object.assign(P.status, {
    available: true, volume: 55, playbackState: "PLAYING",
    position: 10, duration: 200, updatedAt: 1_700_000_000_000,
  });
  for (const fn of Object.values(P.ctrl)) (fn as any).mockClear?.();
  P.ctrl.selectAirPlayBridgeProtocol.mockImplementation(() => "raop");
  P.ctrl.bridgePrepareDevice.mockImplementation(async () => {});
  P.ctrl.bridgeStopDevice.mockImplementation(async () => {});
  P.gps.clear();
  P.poll.mockImplementation(async () => ({
    playing: true, paused: false, positionMs: 1000, durationMs: 10000, displayPositionMs: 1500,
  }));
  P.snapshot.mockImplementation(() => ({ items: [] }));
  P.groupOf.mockImplementation(() => undefined);
  P.front.groups.clear();
});

// ---------------------------------------------------------------------------
describe("createAirPlayBridgePlayer:冷启 / 暖复用", () => {
  it("冷启:选协议 + settleDlna=true + 设备落库音量,泵拿 sockets/speed", async () => {
    const id = dev();
    const p = createAirPlayBridgePlayer(id);
    const r = await p.playMedia(ITEM, "http://base", 5000);

    expect(P.ctrl.selectAirPlayBridgeProtocol).toHaveBeenCalledWith(id);
    const prep = P.ctrl.bridgePrepareDevice.mock.calls.at(-1)!;
    expect(prep[0]).toBe(id);
    expect(prep[1]).toMatch(/^[0-9a-f]{24}$/);
    expect(prep[2]).toBe("raop");
    expect(prep[3]).toBeNull();
    // metadata 随 prepare 下发(封面色/时长等),此处只校验音量与 DLNA 收尾开关。
    expect(prep[4]).toMatchObject({ initialVolume: 55, settleDlna: true });

    const gp = P.gpFor(soloBridgeGroupId(id));
    const args = gp.playMedia.mock.calls.at(-1)!;
    expect(args[0]).toBe(ITEM);
    expect(args[1]).toBe("http://base");
    expect(args[2]).toBe(5000);
    expect(args[3].sockets).toHaveLength(1);
    expect(args[3].sockets[0]).toMatchObject({ deviceId: id, protocol: "raop", token: prep[1] });
    expect(args[4]).toMatchObject({ speed: 1.25 }); // 无显式倍速 → 读设备注册表
    expect(r).toEqual({ mediaUri: `gp:${soloBridgeGroupId(id)}` });
    expect(listSoloBridgeRoutes().some((s) => s.deviceId === id)).toBe(true);
  });

  it("暖复用:同协议第二次起播复用 token,settleDlna=false(不重来 RAOP 握手)", async () => {
    const id = dev();
    const p = createAirPlayBridgePlayer(id);
    await p.playMedia(ITEM, "http://base", 0);
    const token1 = P.ctrl.bridgePrepareDevice.mock.calls.at(-1)![1];
    await p.playMedia(ITEM, "http://base", 0);
    const prep2 = P.ctrl.bridgePrepareDevice.mock.calls.at(-1)!;
    expect(P.ctrl.bridgePrepareDevice).toHaveBeenCalledTimes(2);
    expect(prep2[1]).toBe(token1);
    expect(prep2[4]).toMatchObject({ initialVolume: 55, settleDlna: false });
  });

  it("协议切换 → 冷启新 token", async () => {
    const id = dev();
    const p = createAirPlayBridgePlayer(id);
    P.ctrl.selectAirPlayBridgeProtocol.mockReturnValueOnce("raop").mockReturnValueOnce("ap2-realtime");
    await p.playMedia(ITEM, "http://base", 0);
    const token1 = P.ctrl.bridgePrepareDevice.mock.calls.at(-1)![1];
    await p.playMedia(ITEM, "http://base", 0);
    const token2 = P.ctrl.bridgePrepareDevice.mock.calls.at(-1)![1];
    expect(token2).not.toBe(token1);
  });

  it("manual(用户 next/prev)对已存在路由打 sticky 标记;冷启不打", async () => {
    const id = dev();
    const p = createAirPlayBridgePlayer(id);
    await p.playMedia(ITEM, "http://base", 0, undefined, { manual: true });
    expect(P.ctrl.bridgeManualDevice).not.toHaveBeenCalled(); // 冷启无旧轨道
    const token = P.ctrl.bridgePrepareDevice.mock.calls.at(-1)![1];
    await p.playMedia(ITEM, "http://base", 0, undefined, { manual: true });
    expect(P.ctrl.bridgeManualDevice).toHaveBeenCalledWith(token);
  });

  it("显式倍速优先于设备注册表", async () => {
    const id = dev();
    const p = createAirPlayBridgePlayer(id);
    await p.playMedia(ITEM, "http://base", 0, undefined, { speed: 0.75 });
    const gp = P.gpFor(soloBridgeGroupId(id));
    expect(gp.playMedia.mock.calls.at(-1)![4]).toMatchObject({ speed: 0.75 });
  });
});

describe("createAirPlayBridgePlayer:转发与停止", () => {
  it("stop:先停泵,再按 token 拆桥并清路由;拆桥失败被吞", async () => {
    const id = dev();
    const p = createAirPlayBridgePlayer(id);
    await p.playMedia(ITEM, "http://base", 0);
    const token = P.ctrl.bridgePrepareDevice.mock.calls.at(-1)![1];
    P.ctrl.bridgeStopDevice.mockRejectedValueOnce(new Error("no child"));
    await p.stop();
    expect(P.gpFor(soloBridgeGroupId(id)).stop).toHaveBeenCalled();
    expect(P.ctrl.bridgeStopDevice).toHaveBeenCalledWith(token, id);
    expect(isSoloBridgeDevice(id)).toBe(false);
  });

  it("pause/resume/seek/setVolume/isAvailable 各自落到泵与设备音量", async () => {
    const id = dev();
    const p = createAirPlayBridgePlayer(id);
    await p.pause();
    await p.resume();
    await p.seek(33.5);
    await p.setVolume(41);
    const gp = P.gpFor(soloBridgeGroupId(id));
    expect(gp.pause).toHaveBeenCalled();
    expect(gp.resume).toHaveBeenCalled();
    expect(gp.seek).toHaveBeenCalledWith(33.5);
    expect(P.ctrl.setAirPlayVolume).toHaveBeenCalledWith(id, 41);
    await expect(p.isAvailable!()).resolves.toBe(true);
    P.status.available = false;
    await expect(p.isAvailable!()).resolves.toBe(false);
  });

  it("pollState:BUFFERING 归一为 PLAYING(泵内部预填充口径不是设备状态)", async () => {
    const id = dev();
    const p = createAirPlayBridgePlayer(id);
    P.gpFor(soloBridgeGroupId(id)).pollState.mockResolvedValueOnce({
      playerId: "ug", playbackState: PlaybackState.BUFFERING, positionMs: 1, durationMs: 2,
    });
    const st = await p.pollState();
    expect(st.playbackState).toBe(PlaybackState.PLAYING);
    expect(st.playerId).toBe(`airplay:${id}`);
    expect("mediaUri" in st).toBe(false); // 尚未起播 → 不伪造 URI
  });

  it("pollState:非 BUFFERING 原样;起播后带最后一次 mediaUri", async () => {
    const id = dev();
    const p = createAirPlayBridgePlayer(id);
    await p.playMedia(ITEM, "http://base", 0);
    P.gpFor(soloBridgeGroupId(id)).pollState.mockResolvedValueOnce({
      playerId: "ug", playbackState: PlaybackState.PAUSED, positionMs: 5, durationMs: 6,
    });
    const st = await p.pollState();
    expect(st.playbackState).toBe(PlaybackState.PAUSED);
    expect(st.mediaUri).toBe(`gp:${soloBridgeGroupId(id)}`);
  });
});

describe("统一入口与单机路由表", () => {
  it("soloBridgeGroupId 用伪组命名空间(不写 GroupManager)", () => {
    expect(soloBridgeGroupId("d1")).toBe("__bridge_solo:d1");
  });

  it("桥开关关 → 直连播放器,stop 走 stopAirPlay;开 → 桥播放器", async () => {
    P.enabled = false;
    const direct = createAirPlayPlayerForDevice(dev());
    await direct.stop();
    expect(P.ctrl.stopAirPlay).toHaveBeenCalledTimes(1);

    P.enabled = true;
    const id = dev();
    const bridge = createAirPlayPlayerForDevice(id);
    await bridge.playMedia(ITEM, "http://base", 0);
    expect(isSoloBridgeDevice(id)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe("getBridgePeerStatus:单机伪组 / 群组桥", () => {
  it("单机桥:从伪组泵派生 state/position/media(displayPositionMs + 0.1s)", async () => {
    const id = dev();
    const p = createAirPlayBridgePlayer(id);
    await p.playMedia(ITEM, "http://base", 0);
    P.front.groups.set(`ug:${soloBridgeGroupId(id)}`, {
      current: { songId: "s1", title: "t", artist: "a", album: "b", coverArt: "c" },
    });
    const st = await getBridgePeerStatus(id);
    expect(st).toEqual({
      state: PlaybackState.PLAYING,
      position: 1.5,
      duration: 10,
      media: { songId: "s1", title: "t", artist: "a", album: "b", coverArt: "c" },
    });
  });

  it("单机桥:换曲瞬间 current 缺展示字段 → 从队列按 songId 回填", async () => {
    const id = dev();
    await createAirPlayBridgePlayer(id).playMedia(ITEM, "http://base", 0);
    P.front.groups.set(`ug:${soloBridgeGroupId(id)}`, { current: { songId: "s9" } });
    P.snapshot.mockReturnValueOnce({ items: [{ songId: "s9", title: "qt", artist: "qa", album: "qb", coverArt: "qc" }] });
    const st = await getBridgePeerStatus(id);
    expect(st!.media).toEqual({ songId: "s9", title: "qt", artist: "qa", album: "qb", coverArt: "qc" });
    expect(P.snapshot).toHaveBeenCalledWith(`airplay:${id}`);
  });

  it("暂停 / IDLE 状态词表与内部一致", async () => {
    const id = dev();
    await createAirPlayBridgePlayer(id).playMedia(ITEM, "http://base", 0);
    P.poll.mockResolvedValueOnce({ playing: true, paused: true, positionMs: 0, durationMs: 0 });
    expect((await getBridgePeerStatus(id))!.state).toBe(PlaybackState.PAUSED);
    P.poll.mockResolvedValueOnce({ playing: false, paused: false, positionMs: 0, durationMs: 0 });
    expect((await getBridgePeerStatus(id))!.state).toBe(PlaybackState.IDLE);
  });

  it("群组桥成员:无单机路由 → 用 groupIdOfBridgeMember 的组泵,队列归 group:<gid>", async () => {
    const id = dev();
    P.groupOf.mockReturnValue("g-1");
    P.front.groups.set("ug:g-1", { current: { songId: "s2" } });
    P.snapshot.mockReturnValueOnce({ items: [{ songId: "s2", title: "gt", coverArt: "gc" }] });
    const st = await getBridgePeerStatus(id);
    expect(st!.media).toEqual({ songId: "s2", title: "gt", coverArt: "gc" });
    expect(P.snapshot).toHaveBeenCalledWith("group:g-1");
  });

  it("既非单机桥也不在组里 → null(调用方回落设备会话视图)", async () => {
    const id = dev();
    expect(await getBridgePeerStatus(id)).toBeNull();
  });

  it("泵查询失败 → null(状态查询绝不打断正在播放的会话)", async () => {
    const id = dev();
    await createAirPlayBridgePlayer(id).playMedia(ITEM, "http://base", 0);
    P.poll.mockRejectedValueOnce(new Error("pump down"));
    expect(await getBridgePeerStatus(id)).toBeNull();
  });
});
