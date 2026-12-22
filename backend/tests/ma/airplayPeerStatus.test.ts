// ==================== MA 模式 AirPlay 对端状态 provider（A①）====================
//
// 被测对象：src/services/ma/airplayPeerStatus.ts
//
// 为什么需要这个测试：`/v1/peers/airplay:<id>/status` 在过去一律读 native 的 RAOP
// 会话表，而 MA 渲染器模式下本进程没有会话 ⇒ 恒报 IDLE + media 空，客户端显示
// 「未播放」但声音在响。本文件把三条契约钉住：
//   1) MA 读得到 ⇒ 状态/进度/时长/音量/当前曲逐字段透传（state 用内部词表）；
//   2) MA 清单里没有这台设备 ⇒ available=false + IDLE，**抛错不外泄**；
//   3) 底层读取抛错 ⇒ 不冒充「在播」，也不冒充「可用」。
import { beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({
  resolvePlayerId: vi.fn(),
  readMaPlayerStatus: vi.fn(),
  readMaPlayerVolume: vi.fn(),
  getMaDeviceSync: vi.fn(),
  getMaClient: vi.fn(),
  maCommand: vi.fn(),
  snapshot: vi.fn(),
}));

vi.mock("../../src/services/ma/runtime.js", () => ({
  getMaDeviceSync: H.getMaDeviceSync,
  getMaClient: H.getMaClient,
}));

vi.mock("../../src/services/ma/playerStatus.js", () => ({
  readMaPlayerStatus: H.readMaPlayerStatus,
}));

vi.mock("../../src/services/ma/playerVolume.js", () => ({
  readMaPlayerVolume: H.readMaPlayerVolume,
}));

vi.mock("../../src/services/ma/player.js", () => ({
  resolvePlayerId: H.resolvePlayerId,
}));

// 模块内是动态 import("../player/index.js")，vi.mock 同样生效。
vi.mock("../../src/services/player/index.js", () => ({
  getQueueController: () => ({ snapshot: H.snapshot }),
}));

import {
  hasActiveMaAirPlayOnSameDevice,
  readMaAirPlayPeerStatus,
} from "../../src/services/ma/airplayPeerStatus.js";

function device(over: Record<string, unknown> = {}) {
  return { kind: "airplay", deviceId: "AP1", name: "客厅", available: true, maPlayerId: "ma-ap1", protocolId: "ap1", ...over };
}

beforeEach(() => {
  H.resolvePlayerId.mockReset().mockResolvedValue("ma-ap1");
  H.readMaPlayerStatus.mockReset().mockResolvedValue({
    playerId: "airplay:AP1",
    playbackState: "PLAYING",
    position: 33,
    duration: 210,
    mediaUri: "http://mf/rest/membuf/tok",
    updatedAt: 1_700_000_000_000,
  });
  H.readMaPlayerVolume.mockReset().mockResolvedValue({ volume: 27, muted: true, available: true });
  H.getMaDeviceSync.mockReset().mockReturnValue({ currentDevices: [device()] });
  H.snapshot.mockReset().mockReturnValue({
    currentIndex: 0,
    items: [{ songId: "s1", title: "歌", artist: "手", album: "辑", coverArt: "http://c/1" }],
  });
});

describe("readMaAirPlayPeerStatus", () => {
  it("MA 读得到：状态/进度/时长/音量/当前曲逐字段透传（state 保持内部词表）", async () => {
    const st = await readMaAirPlayPeerStatus("AP1");
    expect(st.state).toBe("PLAYING");
    expect(st.position).toBe(33);
    expect(st.duration).toBe(210);
    expect(st.volume).toBe(27);
    expect(st.muted).toBe(true);
    expect(st.available).toBe(true);
    expect(st.trackUri).toBe("http://mf/rest/membuf/tok");
    // 当前曲元数据一律取 MF 权威队列（MA 裸流直发拿不到 song metadata）
    expect(st.media).toEqual({ songId: "s1", title: "歌", artist: "手", album: "辑", coverArt: "http://c/1" });
    // 解析 MA player id 走 airplay 协议口径
    expect(H.resolvePlayerId).toHaveBeenCalledWith("airplay", "AP1");
  });

  it("★ 镜像 currentIndex 滞后时按 MA 实报 mediaSongId 对齐当前曲(流转接回不接错歌)", async () => {
    H.readMaPlayerStatus.mockResolvedValue({
      playerId: "airplay:AP1",
      playbackState: "PLAYING",
      position: 18,
      duration: 210,
      mediaSongId: "s2",
      updatedAt: 1,
    });
    H.snapshot.mockReturnValue({
      currentIndex: 0,
      items: [
        { songId: "s1", title: "旧", artist: "手", album: "辑", coverArt: "http://c/1" },
        { songId: "s2", title: "新", artist: "手", album: "辑", coverArt: "http://c/2" },
      ],
    });
    const st = await readMaAirPlayPeerStatus("AP1");
    expect(st.songId).toBe("s2");
    expect(st.media?.songId).toBe("s2");
    expect(st.media?.title).toBe("新");
    expect(st.position).toBe(18);
  });

  it("MA 约不到时长时用 MF 队列项时长兜底（playerStatus 兜底失败的第二道）", async () => {
    H.readMaPlayerStatus.mockResolvedValue({
      playerId: "airplay:AP1", playbackState: "PLAYING", position: 5, duration: 0, updatedAt: 1,
    });
    H.snapshot.mockReturnValue({
      currentIndex: 0,
      items: [{ songId: "s1", title: "歌", duration: 188 }],
    });
    const st = await readMaAirPlayPeerStatus("AP1");
    expect(st.duration).toBe(188);
  });

  it("MA 清单里没有这台设备：available=false + IDLE，不外抛", async () => {
    H.resolvePlayerId.mockRejectedValue(new Error("MA 中找不到设备 airplay:AP1"));
    const st = await readMaAirPlayPeerStatus("AP1");
    expect(st.state).toBe("IDLE");
    expect(st.available).toBe(false);
    expect(st.position).toBe(0);
    // 连 players/get 都不该发（省一次 RPC）
    expect(H.readMaPlayerStatus).not.toHaveBeenCalled();
  });

  it("底层读取抛错：不冒充在播、也不冒充可用", async () => {
    H.getMaDeviceSync.mockReturnValue({ currentDevices: [device({ available: false })] });
    H.readMaPlayerStatus.mockRejectedValue(new Error("boom"));
    H.readMaPlayerVolume.mockRejectedValue(new Error("boom"));
    const st = await readMaAirPlayPeerStatus("AP1");
    expect(st.state).toBe("IDLE");
    expect(st.available).toBe(false);
    expect(st.volume).toBe(0);
    expect(st.muted).toBe(false);
  });

  it("volume provider 已判不可用时以它为准（MA 的 available 是设备真相）", async () => {
    H.getMaDeviceSync.mockReturnValue({ currentDevices: [device({ available: false })] });
    H.readMaPlayerVolume.mockResolvedValue({ volume: 0, muted: false, available: true });
    const st = await readMaAirPlayPeerStatus("AP1");
    expect(st.available).toBe(true);
  });
});

// ==================== hasActiveMaAirPlayOnSameDevice（L3-b-2 补漏）====================
//
// 用途：dlna/control.ts::stopDevice 的互斥保护。Linkplay/HiVi 类设备的 DLNA Stop 会
// 连带掐断同一台设备正在输出的 AirPlay（2026-10-22 真机）。native 会话表删除后，判据
// 改成 MA 的 player 归属：同一 player 下的 airplay 协议在播（含 PAUSED）即命中。
// 三条硬约束：①不同 player 不算同设备；②读不到一律 false（绝不永久跳过 Stop）；
// ③PAUSED 必须算命中（会话仍占着音频通路）。
function dlnaDev(over: Record<string, unknown> = {}) {
  return {
    kind: "dlna", deviceId: "FF310013-UDN", name: "HiVi", available: true,
    maPlayerId: "up-hivi", protocolId: "uuid:FF310013-UDN", ...over,
  };
}
function apDev(over: Record<string, unknown> = {}) {
  return {
    kind: "airplay", deviceId: "00226CFFA0C0", name: "HiVi", available: true,
    maPlayerId: "up-hivi", protocolId: "ap00226cffa0c0", ...over,
  };
}

describe("hasActiveMaAirPlayOnSameDevice", () => {
  beforeEach(() => {
    H.getMaClient.mockReset().mockReturnValue({ command: H.maCommand });
    H.maCommand.mockReset().mockResolvedValue({ state: "playing" });
  });

  it("★ 同 player 的 airplay 在播 → true（DLNA Stop 必须跳过）", async () => {
    H.getMaDeviceSync.mockReturnValue({ currentDevices: [dlnaDev(), apDev()] });
    expect(await hasActiveMaAirPlayOnSameDevice("FF310013-UDN")).toBe(true);
    // 走的是 airplay 所属 MA player 的 players/get
    expect(H.maCommand).toHaveBeenCalledWith("players/get", { player_id: "up-hivi" });
  });

  it("★ PAUSED 也算命中（会话仍占着设备音频通路，Stop 同样会误杀）", async () => {
    H.getMaDeviceSync.mockReturnValue({ currentDevices: [dlnaDev(), apDev()] });
    H.maCommand.mockResolvedValue({ state: "paused" });
    expect(await hasActiveMaAirPlayOnSameDevice("FF310013-UDN")).toBe(true);
  });

  it("同 player 的 airplay 是 idle → false（正常停设备）", async () => {
    H.getMaDeviceSync.mockReturnValue({ currentDevices: [dlnaDev(), apDev()] });
    H.maCommand.mockResolvedValue({ state: "idle" });
    expect(await hasActiveMaAirPlayOnSameDevice("FF310013-UDN")).toBe(false);
  });

  it("airplay 属于另一个 MA player（不同物理设备）→ 不算同设备", async () => {
    H.getMaDeviceSync.mockReturnValue({
      currentDevices: [dlnaDev(), apDev({ maPlayerId: "up-other", deviceId: "OTHER" })],
    });
    expect(await hasActiveMaAirPlayOnSameDevice("FF310013-UDN")).toBe(false);
    expect(H.maCommand).not.toHaveBeenCalled();
  });

  it("MA 清单里没有这台 DLNA 设备 → false，且不发 RPC", async () => {
    H.getMaDeviceSync.mockReturnValue({ currentDevices: [apDev()] });
    expect(await hasActiveMaAirPlayOnSameDevice("FF310013-UDN")).toBe(false);
    expect(H.maCommand).not.toHaveBeenCalled();
  });

  it("★ players/get 抛错 → false（绝不因探测失败而永久跳过 Stop）", async () => {
    H.getMaDeviceSync.mockReturnValue({ currentDevices: [dlnaDev(), apDev()] });
    H.maCommand.mockRejectedValue(new Error("MA down"));
    expect(await hasActiveMaAirPlayOnSameDevice("FF310013-UDN")).toBe(false);
  });

  it("MA 未连接（getMaClient=null）→ false", async () => {
    H.getMaDeviceSync.mockReturnValue({ currentDevices: [dlnaDev(), apDev()] });
    H.getMaClient.mockReturnValue(null);
    expect(await hasActiveMaAirPlayOnSameDevice("FF310013-UDN")).toBe(false);
  });

  it("state 是枚举对象形态时取 .value（MA 部分 provider）", async () => {
    H.getMaDeviceSync.mockReturnValue({ currentDevices: [dlnaDev(), apDev()] });
    H.maCommand.mockResolvedValue({ state: { value: "playing" } });
    expect(await hasActiveMaAirPlayOnSameDevice("FF310013-UDN")).toBe(true);
  });
});
