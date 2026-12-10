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
  snapshot: vi.fn(),
}));

vi.mock("../../src/services/ma/runtime.js", () => ({
  getMaDeviceSync: H.getMaDeviceSync,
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

import { readMaAirPlayPeerStatus } from "../../src/services/ma/airplayPeerStatus.js";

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
