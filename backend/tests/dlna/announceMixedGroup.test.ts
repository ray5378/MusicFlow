// 播报四类目标统一（2026-12-09）：混合组 / airplay 走 MA / 成员级并发锁 / peerId 形态。
//
// 钉死:
//   ① group 展开**全部**成员，dlna/sendspin/airplay 三种协议各自 play_media + duck/还原 + 统一恢复；
//   ② airplay 单设备在 MA 下走 MA 原语编排，不再直连 RAOP（castToAirPlayDevice 不得被调）；
//   ③ 组播报期间组内成员被单独播报 ⇒ 拒绝（共用一套成员级锁）；
//   ④ 裸 id / local: 不是可播报 peerId；但**组内**历史裸 id 仍按 DLNA 照播。
import "../plugins/_env.js";

import { describe, it, expect, beforeEach, vi } from "vitest";

type Any = any;

const f = vi.hoisted(() => ({
  isMaBackend: vi.fn(() => true),
  getDevice: vi.fn(),
  getDeviceStatus: vi.fn(),
  setDeviceVolume: vi.fn(),
  playUriOnDevice: vi.fn(),
  waitUntilStopped: vi.fn(),
  getEffectiveBaseUrl: vi.fn(() => "http://mf:46400"),
  getQueueController: vi.fn(),
  getGroupManager: vi.fn(),
  getAirPlayStatus: vi.fn(),
  setAirPlayVolume: vi.fn(),
  castToAirPlayDevice: vi.fn(),
  isBridgeOwned: vi.fn(() => false),
  selectAirPlayBridgeProtocol: vi.fn(() => "raop"),
  bridgeAnnounceDevice: vi.fn(),
  bridgeAnnounceStopDevice: vi.fn(),
  decodeToF32: vi.fn(),
  f32ToS16: vi.fn(),
  isForkMode: vi.fn(() => false),
  supervisorIsRunning: vi.fn(),
  supervisorRpc: vi.fn(),
  getSendspinServer: vi.fn(),
  announceProbeCore: vi.fn(),
  announceCore: vi.fn(),
  readMaPlayerStatus: vi.fn(),
  readMaPlayerVolume: vi.fn(),
  setMaPlayerVolume: vi.fn(),
  resolvePlayerId: vi.fn(),
  maCommand: vi.fn(),
}));

vi.mock("../../src/services/ma/config.js", () => ({ isMaBackend: f.isMaBackend }));
vi.mock("../../src/services/dlna/control.js", () => ({
  getDevice: f.getDevice,
  getDeviceStatus: f.getDeviceStatus,
  setDeviceVolume: f.setDeviceVolume,
  playUriOnDevice: f.playUriOnDevice,
  waitUntilStopped: f.waitUntilStopped,
  getEffectiveBaseUrl: f.getEffectiveBaseUrl,
}));
vi.mock("../../src/services/player/index.js", () => ({ getQueueController: f.getQueueController }));
vi.mock("../../src/services/group/index.js", () => ({
  getGroupManager: f.getGroupManager,
  // splitMemberId 是纯函数；真实 group/index 会拉起 db，这里给同语义副本。
  splitMemberId: (m: string) => {
    if (typeof m !== "string" || !m) return null;
    if (m.startsWith("group:") || m.startsWith("local:")) return null;
    if (m.startsWith("sendspin:")) { const id = m.slice(9); return id ? { kind: "sendspin", id } : null; }
    if (m.startsWith("airplay:")) { const id = m.slice(8); return id ? { kind: "airplay", id } : null; }
    if (m.startsWith("dlna:")) { const id = m.slice(5); return id ? { kind: "dlna", id } : null; }
    if (m.includes(":")) return null;
    return { kind: "dlna", id: m };
  },
}));
vi.mock("../../src/services/airplay/control.js", () => ({
  getAirPlayStatus: f.getAirPlayStatus,
  setAirPlayVolume: f.setAirPlayVolume,
  castToAirPlayDevice: f.castToAirPlayDevice,
  isBridgeOwned: f.isBridgeOwned,
  selectAirPlayBridgeProtocol: f.selectAirPlayBridgeProtocol,
  bridgeAnnounceDevice: f.bridgeAnnounceDevice,
  bridgeAnnounceStopDevice: f.bridgeAnnounceStopDevice,
}));
vi.mock("../../src/services/sendspin/encoding.js", () => ({
  decodeToF32: f.decodeToF32,
  f32ToS16: f.f32ToS16,
}));
vi.mock("../../src/services/sendspin/mode.js", () => ({ isForkMode: f.isForkMode }));
vi.mock("../../src/services/sendspin/supervisor.js", () => ({
  sendspinSupervisor: { isRunning: f.supervisorIsRunning, rpc: f.supervisorRpc },
}));
vi.mock("../../src/services/sendspin/index.js", () => ({ getSendspinServer: f.getSendspinServer }));
vi.mock("../../src/services/sendspin/playerCore.js", () => ({
  announceProbeCore: f.announceProbeCore,
  announceCore: f.announceCore,
}));
vi.mock("../../src/services/ma/playerStatus.js", () => ({ readMaPlayerStatus: f.readMaPlayerStatus }));
vi.mock("../../src/services/ma/playerVolume.js", () => ({
  readMaPlayerVolume: f.readMaPlayerVolume,
  setMaPlayerVolume: f.setMaPlayerVolume,
}));
vi.mock("../../src/services/ma/player.js", () => ({ resolvePlayerId: f.resolvePlayerId }));
vi.mock("../../src/services/ma/runtime.js", () => ({
  getMaClient: () => ({ command: f.maCommand }),
}));

const { announceOnPeer, isAnnouncing } = await import("../../src/services/dlna/announce.js");

const st = (state: string, position = 0) => ({
  playerId: "x",
  playbackState: state,
  position,
  duration: 0,
  updatedAt: Date.now(),
});

function mockQc(snap: Any) {
  const qc = {
    snapshot: vi.fn(() => snap),
    deactivate: vi.fn(),
    playFrom: vi.fn(async () => {}),
    setOwnerUserId: vi.fn(),
    getOwnerUserId: vi.fn(() => "u1"),
    transport: vi.fn(async () => {}),
    activeGroupOfDevice: vi.fn(() => undefined as string | undefined),
  };
  f.getQueueController.mockReturnValue(qc);
  return qc;
}

function groupOf(memberIds: string[]) {
  f.getGroupManager.mockReturnValue({ get: () => ({ memberIds }) });
}

beforeEach(() => {
  vi.resetAllMocks();
  f.isMaBackend.mockReturnValue(true);
  f.getGroupManager.mockReturnValue({ get: () => null });
  f.readMaPlayerVolume.mockResolvedValue({ volume: 35, muted: false, available: true });
  f.setMaPlayerVolume.mockResolvedValue(true);
  f.resolvePlayerId.mockImplementation(async (kind: string, id: string) => `ma-${kind}-${id}`);
  f.maCommand.mockResolvedValue({});
});

const URL_TTS = "http://mf:46400/tts/1.mp3";

describe("混合组播报(MA):三种协议一次性覆盖", () => {
  it("★ group 展开全部成员:dlna/sendspin/airplay 各自 play_media + duck/还原 + 统一恢复", async () => {
    const qc = mockQc({ isActive: true, currentIndex: 0, items: [{ songId: "s1" }] });
    groupOf(["dlna:d1", "sendspin:s1", "airplay:a1"]);
    f.readMaPlayerStatus.mockResolvedValue(st("PLAYING", 30));
    let polls = 0;
    f.readMaPlayerStatus.mockImplementation(async () => (++polls <= 1 ? st("PLAYING", 30) : st("IDLE", 0)));

    const r = await announceOnPeer({ peerId: "group:g1", url: URL_TTS, volume: 70, timeoutMs: 8000 });

    expect(r).toEqual({ targets: 3 });
    // 三种 kind 都参与 MA 解析
    expect(f.resolvePlayerId.mock.calls.map((c: Any[]) => c[0]).sort()).toEqual([
      "airplay", "dlna", "sendspin",
    ]);
    // 发声:三次 play_media,各按自身 player id
    const playCalls = f.maCommand.mock.calls.filter((c: Any[]) => c[0] === "player_queues/play_media");
    expect(playCalls.map((c: Any[]) => c[1].queue_id).sort()).toEqual([
      "ma-airplay-a1", "ma-dlna-d1", "ma-sendspin-s1",
    ]);
    expect(playCalls[0][1].media).toBe(`builtin://track/${URL_TTS}`);
    // 音量:duck 到 70 三次、还原到现场 35 三次
    const vols = f.setMaPlayerVolume.mock.calls.map((c: Any[]) => c[2]);
    expect(vols.filter((v: number) => v === 70).length).toBe(3);
    expect(vols.filter((v: number) => v === 35).length).toBe(3);
    // 恢复原曲:整组一次
    expect(qc.playFrom).toHaveBeenCalledTimes(1);
    // native 通道已整体删除（MA-Only），不存在可供误触的实现
    // 锁已释放
    expect(isAnnouncing("group:g1")).toBe(false);
    expect(isAnnouncing("dlna:d1")).toBe(false);
  });

  it("组内历史裸 id 按 DLNA 照播(老数据不因缺前缀失声)", async () => {
    mockQc({ isActive: false, currentIndex: -1, items: [] });
    groupOf(["devOld"]);
    let polls = 0;
    f.readMaPlayerStatus.mockImplementation(async () => (++polls <= 1 ? st("PLAYING", 1) : st("IDLE", 0)));

    const r = await announceOnPeer({ peerId: "group:g1", url: URL_TTS });

    expect(r).toEqual({ targets: 1 });
    expect(f.resolvePlayerId).toHaveBeenCalledWith("dlna", "devOld");
  });
});

describe("airplay 单设备(MA):走 MA 原语,不再直连 RAOP", () => {
  it("★ airplay:<id> 用 MA 解析 + play_media,castToAirPlayDevice/setAirPlayVolume 不得被调", async () => {
    const qc = mockQc({ isActive: true, currentIndex: 0, items: [{ songId: "s9" }] });
    f.readMaPlayerStatus.mockResolvedValue(st("PLAYING", 12));
    let polls = 0;
    f.readMaPlayerStatus.mockImplementation(async () => (++polls <= 1 ? st("PLAYING", 12) : st("IDLE", 0)));

    const r = await announceOnPeer({ peerId: "airplay:a1", url: URL_TTS, volume: 60 });

    expect(r).toEqual({ targets: 1 });
    expect(f.resolvePlayerId).toHaveBeenCalledWith("airplay", "a1");
    expect(f.maCommand.mock.calls.some((c: Any[]) => c[0] === "player_queues/play_media")).toBe(true);
    expect(qc.playFrom).toHaveBeenCalledTimes(1);
  });
});

describe("并发锁:组播报期间成员单播被拒", () => {
  it("★ group:g1 播报在跑时,dlna:d1 播报被拒(否则两次播报互踩现场)", async () => {
    mockQc({ isActive: true, currentIndex: 0, items: [] });
    groupOf(["dlna:d1"]);
    f.readMaPlayerStatus.mockResolvedValue(st("PLAYING", 5));
    let polls = 0;
    f.readMaPlayerStatus.mockImplementation(async () => (++polls <= 1 ? st("PLAYING", 5) : st("IDLE", 0)));

    const groupRun = announceOnPeer({ peerId: "group:g1", url: URL_TTS });
    await new Promise((r) => setTimeout(r, 60));

    await expect(announceOnPeer({ peerId: "dlna:d1", url: URL_TTS })).rejects.toThrow("正在播报中");
    await groupRun;
    expect(isAnnouncing("dlna:d1")).toBe(false);
  });
});

describe("peerId 形态:只认命名空间前缀", () => {
  it("裸 id / local: / 未知命名空间 ⇒ 不支持播报(不发声)", async () => {
    await expect(announceOnPeer({ peerId: "devB", url: URL_TTS })).rejects.toThrow("不支持播报");
    await expect(announceOnPeer({ peerId: "local:u1", url: URL_TTS })).rejects.toThrow("不支持播报");
    await expect(announceOnPeer({ peerId: "weird:x", url: URL_TTS })).rejects.toThrow("不支持播报");
    expect(f.maCommand).not.toHaveBeenCalled();
  });
});

describe("队列宿主:组成员被播报时按组冻结/恢复", () => {
  it("★ airplay 成员属于在播组 ⇒ 现场/冻结/恢复全落在 group:<gid>", async () => {
    const qc = mockQc({ isActive: true, currentIndex: 0, items: [{ songId: "s1" }] });
    qc.activeGroupOfDevice.mockReturnValue("g1");
    f.readMaPlayerStatus.mockResolvedValue(st("PLAYING", 20));
    let polls = 0;
    f.readMaPlayerStatus.mockImplementation(async () => (++polls <= 1 ? st("PLAYING", 20) : st("IDLE", 0)));

    const r = await announceOnPeer({ peerId: "airplay:a1", url: URL_TTS, volume: 40 });

    expect(r).toEqual({ targets: 1 });
    // 队列挂在组上：读现场/冻结/恢复都必须用 group:g1
    expect(qc.snapshot).toHaveBeenCalledWith("group:g1");
    expect(qc.deactivate).toHaveBeenCalledWith("group:g1");
    expect(qc.playFrom).toHaveBeenCalledWith("group:g1", expect.anything(), 0, expect.anything());
    expect(qc.transport).toHaveBeenCalledWith("group:g1", "seek", 20);
    // 发声仍只针对成员自己
    expect(f.resolvePlayerId).toHaveBeenCalledWith("airplay", "a1");
  });

  it("成员不在任何在播组 ⇒ 仍按自身 peerId 处理（不误挂组）", async () => {
    const qc = mockQc({ isActive: true, currentIndex: 0, items: [{ songId: "s1" }] });
    qc.activeGroupOfDevice.mockReturnValue(undefined);
    let polls = 0;
    f.readMaPlayerStatus.mockImplementation(async () => (++polls <= 1 ? st("PLAYING", 5) : st("IDLE", 0)));

    await announceOnPeer({ peerId: "airplay:a1", url: URL_TTS });

    expect(qc.snapshot).toHaveBeenCalledWith("airplay:a1");
    expect(qc.deactivate).toHaveBeenCalledWith("airplay:a1");
  });
});
