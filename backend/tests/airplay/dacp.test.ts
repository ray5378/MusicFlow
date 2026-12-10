// ==================== P1-01 DACP 遥控路由 ====================
//
// 钉死:
//   ① Active-Remote → 设备;组内设备 → 组播放器;
//   ② playpause 按真实 PLAYING 状态取反;
//   ③ next/prev/stop/volume 全部落到 QueueController(不复制播放语义);
//   ④ 漏 Active-Remote 时仅在「唯一会话」下回落,多会话必须拒绝。
import "../plugins/_env.js";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlaybackState } from "../../src/services/player/types.js";

const H = vi.hoisted(() => {
  const qc = {
    activeGroupOfDevice: vi.fn((_id: string): string | undefined => undefined),
    getPlayerState: vi.fn(async (_id: string): Promise<any> => ({ playbackState: 2 })),
    transport: vi.fn(async () => undefined),
    next: vi.fn(async () => undefined),
    prev: vi.fn(async () => undefined),
  };
  return { qc, groupVolume: 50, statusVolume: 40, adopt: vi.fn(async () => "applied"), removeDevice: vi.fn() };
});

vi.mock("../../src/services/player/index.js", () => ({ getQueueController: () => H.qc }));
vi.mock("../../src/services/dlna/control.js", () => ({ getEffectiveBaseUrl: () => "http://base" }));
vi.mock("../../src/services/group/index.js", () => ({
  getGroupManager: () => ({ getVolume: () => H.groupVolume, removeDeviceFromAllGroups: H.removeDevice }),
}));
vi.mock("../../src/services/airplay/control.js", () => ({
  getAirPlayStatus: () => ({ volume: H.statusVolume }),
  adoptAirPlayVolumeFromDevice: H.adopt,
}));

import {
  dacpRoutes,
  registerDacpSession,
  unregisterDacpSession,
} from "../../src/services/airplay/dacp.js";

const post = (cmd: string, remote?: string) =>
  dacpRoutes.request(`http://local/${cmd}`, {
    method: "POST",
    headers: remote ? { "Active-Remote": remote } : {},
  });

beforeEach(() => {
  vi.clearAllMocks();
  H.qc.activeGroupOfDevice.mockReturnValue(undefined);
  H.qc.getPlayerState.mockResolvedValue({ playbackState: PlaybackState.PLAYING });
  H.groupVolume = 50;
  H.statusVolume = 40;
});

afterEach(() => {
  unregisterDacpSession("dacp-dev");
  unregisterDacpSession("dacp-dev-2");
});

describe("DACP 命令路由", () => {
  it("★ playpause:PLAYING → pause;PAUSED → play", async () => {
    registerDacpSession("42", "dacp-dev");
    expect((await post("playpause", "42")).status).toBe(200);
    expect(H.qc.transport).toHaveBeenLastCalledWith("dacp-dev", "pause");

    H.qc.getPlayerState.mockResolvedValue({ playbackState: PlaybackState.PAUSED });
    expect((await post("playpause", "42")).status).toBe(200);
    expect(H.qc.transport).toHaveBeenLastCalledWith("dacp-dev", "play");
  });

  it("★ 组内设备 → 命令落到组播放器;next/prev 用 baseUrl", async () => {
    registerDacpSession("42", "dacp-dev");
    H.qc.activeGroupOfDevice.mockReturnValue("grp-1");

    expect((await post("nextitem", "42")).status).toBe(200);
    expect(H.qc.next).toHaveBeenCalledWith("grp-1", "http://base");
    expect((await post("previtem", "42")).status).toBe(200);
    expect(H.qc.prev).toHaveBeenCalledWith("grp-1", "http://base");
    expect((await post("stop", "42")).status).toBe(200);
    expect(H.qc.transport).toHaveBeenLastCalledWith("grp-1", "stop");
  });

  it("★ volumeup/down 用组音量步进;device-prevent-playback = stop", async () => {
    registerDacpSession("42", "dacp-dev");
    H.qc.activeGroupOfDevice.mockReturnValue("grp-1");
    expect((await post("volumeup?volume=5", "42")).status).toBe(200);
    expect(H.qc.transport).toHaveBeenLastCalledWith("grp-1", "volume", 55);
    expect((await post("volumedown?volume=5", "42")).status).toBe(200);
    expect(H.qc.transport).toHaveBeenLastCalledWith("grp-1", "volume", 45);

    expect((await post("device-prevent-playback", "42")).status).toBe(200);
    expect(H.qc.transport).toHaveBeenLastCalledWith("grp-1", "stop");
  });

  it("★ 漏 Active-Remote:唯一会话可回落;无会话 404", async () => {
    registerDacpSession("42", "dacp-dev");
    expect((await post("pause")).status).toBe(200);
    expect(H.qc.transport).toHaveBeenLastCalledWith("dacp-dev", "pause");

    unregisterDacpSession("dacp-dev");
    expect((await post("pause")).status).toBe(404);
  });

  it("未知命令 404;未知 Active-Remote(多会话)404", async () => {
    registerDacpSession("42", "dacp-dev");
    registerDacpSession("43", "dacp-dev-2");
    expect((await post("bogus", "42")).status).toBe(404);
    expect((await post("pause", "99")).status).toBe(404);
  });

  // [L3-b-2 2026-12-10] native 的音量回写（adoptAirPlayVolumeFromDevice → 会话
  // SET_PARAMETER 回声去重 → 写 deviceState）随 native 会话删除。MA-Only 下设备音量
  // 由 MA 的 airplay provider 维护，MF 侧只「确认收到」（否则设备会重试 DACP）。
  it("★ P2 D09:dmcp.device-volume / dmcp.volume 只确认收到(音量归 MA),不落到遥控命令", async () => {
    registerDacpSession("42", "dacp-dev");
    expect((await post("dmcp.device-volume=-15.0", "42")).status).toBe(200);
    expect((await post("dmcp.volume=-144", "42")).status).toBe(200);
    expect(H.adopt).not.toHaveBeenCalled();
    expect(H.qc.transport).not.toHaveBeenCalled();
  });

  it("★ P2 D09:值缺失/非法 400;值放 query 也接受", async () => {
    registerDacpSession("42", "dacp-dev");
    expect((await post("dmcp.device-volume=abc", "42")).status).toBe(400);
    expect((await post("dmcp.device-volume", "42")).status).toBe(400);
    expect((await post("dmcp.device-volume?volume=-20", "42")).status).toBe(200);
    expect(H.adopt).not.toHaveBeenCalled();
  });

  it("★ P2 G-09:prevent-playback=1 单机在播 ⇒ stop(不抢回)", async () => {
    registerDacpSession("42", "dacp-dev");
    expect((await post("device-prevent-playback=1", "42")).status).toBe(200);
    expect(H.qc.transport).toHaveBeenCalledWith("dacp-dev", "stop");
  });

  it("★ P2 G-09:prevent-playback=1 组内 ⇒ 只摘该设备,不整组停", async () => {
    H.qc.activeGroupOfDevice.mockReturnValue("group-1");
    registerDacpSession("42", "dacp-dev");
    expect((await post("dmcp.device-prevent-playback=1", "42")).status).toBe(200);
    expect(H.removeDevice).toHaveBeenCalledWith("dacp-dev");
    expect(H.qc.transport).not.toHaveBeenCalled();
  });

  it("★ P2 G-09:未建流忽略;=0 复位无动作", async () => {
    H.qc.getPlayerState.mockResolvedValue({ playbackState: PlaybackState.IDLE });
    registerDacpSession("42", "dacp-dev");
    expect((await post("device-prevent-playback=1", "42")).status).toBe(200);
    expect(H.qc.transport).not.toHaveBeenCalled();
    expect(H.removeDevice).not.toHaveBeenCalled();
    expect((await post("device-prevent-playback=0", "42")).status).toBe(200);
    expect(H.qc.transport).not.toHaveBeenCalled();
  });
});
