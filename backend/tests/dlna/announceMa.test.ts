// MA 播报编排契约测试（2026-12-09 播报迁 MA）。
//
// announceViaMa 在 MA-only 下替代 native SOAP/sendspin 路径,语义同构:
// 保存现场(MA 真值) → 冻结队列 → duck 音量 → play_media(builtin://track/<url>)
// → 等播完(先见 PLAYING 再等非 PLAYING) → 还原音量 → playFrom+seek 恢复。
//
// 全部 MA 依赖(provider/client)换 vi.fn(),只验证编排本身:顺序、参数、
// 部分失败降级、全失败报错、恢复边界。
import "../plugins/_env.js";

import { describe, it, expect, beforeEach, vi } from "vitest";

type Any = any;

const f = vi.hoisted(() => ({
  // ma/config
  isMaBackend: vi.fn(() => true),
  // dlna/control(native 依赖,MA 分支不该触到)
  getDevice: vi.fn(),
  getDeviceStatus: vi.fn(),
  setDeviceVolume: vi.fn(),
  playUriOnDevice: vi.fn(),
  waitUntilStopped: vi.fn(),
  getEffectiveBaseUrl: vi.fn(() => "http://mf:46400"),
  // player / group
  getQueueController: vi.fn(),
  getGroupManager: vi.fn(),
  // airplay/control(静态 import)
  getAirPlayStatus: vi.fn(),
  setAirPlayVolume: vi.fn(),
  castToAirPlayDevice: vi.fn(),
  isBridgeOwned: vi.fn(),
  selectAirPlayBridgeProtocol: vi.fn(),
  bridgeAnnounceDevice: vi.fn(),
  bridgeAnnounceStopDevice: vi.fn(),
  // sendspin(native 回退依赖,MA 分支不该触到)
  decodeToF32: vi.fn(),
  f32ToS16: vi.fn(),
  isForkMode: vi.fn(),
  supervisorIsRunning: vi.fn(),
  supervisorRpc: vi.fn(),
  getSendspinServer: vi.fn(),
  announceProbeCore: vi.fn(),
  announceCore: vi.fn(),
  // ma providers(dynamic import)
  readMaPlayerStatus: vi.fn(),
  readMaPlayerVolume: vi.fn(),
  setMaPlayerVolume: vi.fn(),
  resolvePlayerId: vi.fn(),
  // ma client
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
  // splitMemberId 是纯函数（命名空间 id 拆解）。这里给真实语义副本，而不是
  // importOriginal —— 真实 group/index 会拉起 db 依赖，native 播报测试刻意不碰它。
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

// PlaybackState 枚举值与 player/types 相同字符串。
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
  };
  f.getQueueController.mockReturnValue(qc);
  return qc;
}

beforeEach(() => {
  vi.clearAllMocks();
  f.isMaBackend.mockReturnValue(true);
  f.getGroupManager.mockReturnValue({ get: () => null });
  f.readMaPlayerStatus.mockResolvedValue(st("PLAYING", 42));
  f.readMaPlayerVolume.mockResolvedValue({ volume: 35, muted: false, available: true });
  f.setMaPlayerVolume.mockResolvedValue(true);
  f.resolvePlayerId.mockImplementation(async (kind: string, id: string) => `ma-${kind}-${id}`);
  f.maCommand.mockResolvedValue({});
});

describe("announceViaMa 编排语义(dlna 单设备)", () => {
  it("全链顺序:保存→冻结→duck→play_media(builtin://track/<url>)→还原音量→playFrom+seek", async () => {
    const { announceOnPeer } = await import("../../src/services/dlna/announce.js");
    const snap = { isActive: true, currentIndex: 2, items: [{ songId: "s" }] };
    const qc = mockQc(snap);
    // 状态序列:起播宽限后读到 PLAYING,再读到 IDLE → 收敛
    let calls = 0;
    f.readMaPlayerStatus.mockImplementation(async () => (++calls <= 2 ? st("PLAYING", 42) : st("IDLE", 0)));

    const r = await announceOnPeer({ peerId: "dlna:dev1", url: "https://tts/x.mp3", volume: 60, timeoutMs: 20000 });

    expect(r).toEqual({ targets: 1 });
    expect(f.resolvePlayerId).toHaveBeenCalledWith("dlna", "dev1");
    expect(qc.deactivate).toHaveBeenCalledWith("dlna:dev1");
    expect(f.setMaPlayerVolume).toHaveBeenNthCalledWith(1, "dlna", "dev1", 60); // duck
    expect(f.maCommand).toHaveBeenCalledWith("player_queues/play_media", {
      queue_id: "ma-dlna-dev1",
      media: "builtin://track/https://tts/x.mp3",
    });
    expect(f.setMaPlayerVolume).toHaveBeenLastCalledWith("dlna", "dev1", 35); // 还原
    expect(qc.playFrom).toHaveBeenCalledWith("dlna:dev1", snap.items, 2, "http://mf:46400");
    expect(qc.transport).toHaveBeenCalledWith("dlna:dev1", "seek", 42);
    // native 路径全程未被触到
    expect(f.playUriOnDevice).not.toHaveBeenCalled();
    expect(f.waitUntilStopped).not.toHaveBeenCalled();
    expect(f.announceCore).not.toHaveBeenCalled();
  });

  it("播报前不在播:不冻结、不恢复原曲,只发声", async () => {
    const { announceOnPeer } = await import("../../src/services/dlna/announce.js");
    const snap = { isActive: false, currentIndex: -1, items: [] };
    const qc = mockQc(snap);
    f.readMaPlayerStatus.mockResolvedValue(st("IDLE", 0));

    await announceOnPeer({ peerId: "dlna:dev1", url: "https://tts/x.mp3", timeoutMs: 20000 });

    expect(qc.deactivate).not.toHaveBeenCalled();
    expect(qc.playFrom).not.toHaveBeenCalled();
    expect(f.setMaPlayerVolume).not.toHaveBeenCalled(); // 未传 volume 不 duck
    expect(f.maCommand).toHaveBeenCalledTimes(1);
  });

  it("volume 未传:不 duck 也不还原,但仍恢复原曲", async () => {
    const { announceOnPeer } = await import("../../src/services/dlna/announce.js");
    const snap = { isActive: true, currentIndex: 0, items: [{ songId: "s" }] };
    const qc = mockQc(snap);
    let calls = 0;
    f.readMaPlayerStatus.mockImplementation(async () => (++calls <= 1 ? st("PLAYING", 30) : st("IDLE", 0)));

    await announceOnPeer({ peerId: "dlna:dev1", url: "https://tts/x.mp3", timeoutMs: 20000 });

    expect(f.setMaPlayerVolume).not.toHaveBeenCalled();
    expect(qc.playFrom).toHaveBeenCalled();
    expect(qc.transport).toHaveBeenCalledWith("dlna:dev1", "seek", 30);
  });

  it("MA 中找不到设备:报「目标设备均无响应」", async () => {
    const { announceOnPeer } = await import("../../src/services/dlna/announce.js");
    mockQc({ isActive: false, currentIndex: -1, items: [] });
    f.resolvePlayerId.mockRejectedValue(new Error("MA 中找不到设备"));

    await expect(
      announceOnPeer({ peerId: "dlna:dev1", url: "https://tts/x.mp3", timeoutMs: 20000 }),
    ).rejects.toThrow("目标设备均无响应");
    expect(f.maCommand).not.toHaveBeenCalled();
  });

  it("play_media 全部失败:报「目标设备均无响应」,不进入等待与恢复", async () => {
    const { announceOnPeer } = await import("../../src/services/dlna/announce.js");
    const snap = { isActive: true, currentIndex: 0, items: [] };
    const qc = mockQc(snap);
    f.maCommand.mockRejectedValue(new Error("MA boom"));

    await expect(
      announceOnPeer({ peerId: "dlna:dev1", url: "https://tts/x.mp3", timeoutMs: 20000 }),
    ).rejects.toThrow("目标设备均无响应");
    expect(qc.playFrom).not.toHaveBeenCalled();
  });

  it("非 http(s) URL 仍被入口校验拒绝", async () => {
    const { announceOnPeer } = await import("../../src/services/dlna/announce.js");
    await expect(
      announceOnPeer({ peerId: "dlna:dev1", url: "ftp://tts/x.mp3" } as Any),
    ).rejects.toThrow("http(s)");
    expect(f.maCommand).not.toHaveBeenCalled();
  });
});

describe("announceViaMa 编排语义(sendspin peer 走 MA)", () => {
  it("sendspin: peer 在 MA 下按 sendspin kind 解析并发声,native 分支未触", async () => {
    const { announceOnPeer } = await import("../../src/services/dlna/announce.js");
    const snap = { isActive: true, currentIndex: 0, items: [{ songId: "s" }] };
    const qc = mockQc(snap);
    let calls = 0;
    f.readMaPlayerStatus.mockImplementation(async () => (++calls <= 1 ? st("PLAYING", 12) : st("IDLE", 0)));

    const r = await announceOnPeer({ peerId: "sendspin:abc", url: "https://tts/x.mp3", timeoutMs: 20000 });

    expect(r).toEqual({ targets: 1 });
    expect(f.resolvePlayerId).toHaveBeenCalledWith("sendspin", "abc");
    expect(f.maCommand).toHaveBeenCalledWith("player_queues/play_media", {
      queue_id: "ma-sendspin-abc",
      media: "builtin://track/https://tts/x.mp3",
    });
    expect(qc.transport).toHaveBeenCalledWith("sendspin:abc", "seek", 12);
    expect(f.isForkMode).not.toHaveBeenCalled();
    expect(f.supervisorRpc).not.toHaveBeenCalled();
    expect(f.announceCore).not.toHaveBeenCalled();
  });

  it("非 MA 模式不进 MA 分支(守卫语义)", async () => {
    const { announceOnPeer } = await import("../../src/services/dlna/announce.js");
    mockQc({ isActive: false, currentIndex: -1, items: [] });
    f.isMaBackend.mockReturnValue(false);
    f.isForkMode.mockReturnValue(false);
    f.getSendspinServer.mockReturnValue(null); // native 路径按原样报「服务未运行」

    await expect(
      announceOnPeer({ peerId: "sendspin:abc", url: "https://tts/x.mp3", timeoutMs: 20000 }),
    ).rejects.toThrow("sendspin 服务未运行");
    expect(f.maCommand).not.toHaveBeenCalled();
  });
});
