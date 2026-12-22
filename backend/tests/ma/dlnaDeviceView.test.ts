// MA-Only 下 DLNA 的音量/静音/状态三端都必须落在 MA player 上(2026-12-09)。
//
// 背景:MA 渲染器模式下设备由 MA 发现、本进程不再做 SSDP ⇒ 设备表里的
// avTransportUrl / renderingControlUrl 恒空,原 SOAP 路径只会抛「设备不支持音量控制」。
// 本文件钉死三条契约:
//   1) setDeviceVolume / setDeviceMute 改发 players/cmd/volume_set|volume_mute,
//      且成功后照原生分支同一收尾写事件缓存(HA / WS 侧免等轮询);
//   2) provider 返回 false(MA 未连接)必须抛错 —— 绝不返回假成功让 UI 以为音量改了;
//   3) getDeviceStatus 的 MA 分支从 players/get 取 volume_level / volume_muted,
//      音量读不到时退 0/false 而**不是**把整条状态判成不可用(位置与播放态仍有效)。
//
// MUST be the first import: DATA_DIR 必须在后端打开 SQLite 之前重定向。
import "../plugins/_env.js";

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initDatabase } from "../../src/db/index.js";
import { PlaybackState } from "../../src/services/player/types.js";
// [A3 2026-12-10] 被测实现搬到 services/ma/dlnaDeviceView.ts（native 控制面删除后
// 只剩这一层 MA 读写），函数名带 Dlna 前缀以标明归属。
import {
  getDlnaDeviceStatus as getDeviceStatus,
  setDlnaMute as setDeviceMute,
  setDlnaVolume as setDeviceVolume,
} from "../../src/services/ma/dlnaDeviceView.js";

// ---------------------------------------------------------------------------
// MA provider 桩:control.ts 走的是 ma/playerVolume 这层语义 provider,
// 不直接摸 MA client —— 所以这里桩 provider 就能钉住「控制面必须落 MA」。
// 其余导出(entity 解析 / 状态 provider)用真实现 + 覆盖需要观测的那一个。
// ---------------------------------------------------------------------------
const MA = vi.hoisted(() => ({
  setVolume: null as any,
  setMute: null as any,
  readVolume: null as any,
  status: null as any,
  snap: null as any,
}));

vi.mock("../../src/services/player/index.js", async (orig) => ({
  ...(await orig<typeof import("../../src/services/player/index.js")>()),
  getQueueController: () => ({ snapshot: () => MA.snap }),
}));

vi.mock("../../src/services/ma/config.js", async (orig) => ({
  ...(await orig<typeof import("../../src/services/ma/config.js")>()),
  isMaBackend: () => true,
}));

vi.mock("../../src/services/ma/playerVolume.js", async (orig) => ({
  ...(await orig<typeof import("../../src/services/ma/playerVolume.js")>()),
  setMaPlayerVolume: (...a: any[]) => MA.setVolume(...a),
  setMaPlayerMute: (...a: any[]) => MA.setMute(...a),
  readMaPlayerVolume: (...a: any[]) => MA.readVolume(...a),
  peekMaPlayerVolume: () => null,
}));

vi.mock("../../src/services/ma/player.js", async (orig) => ({
  ...(await orig<typeof import("../../src/services/ma/player.js")>()),
  // 组解析需要 ensureMaGroupPlayer(会打 MA),单设备只需回一个稳定 target。
  resolvePlayerId: async (kind: string, id: string) => `${kind}:${id}`,
}));

vi.mock("../../src/services/ma/playerStatus.js", async (orig) => ({
  ...(await orig<typeof import("../../src/services/ma/playerStatus.js")>()),
  readMaPlayerStatus: (...a: any[]) => MA.status(...a),
}));

// ---------------------------------------------------------------------------
// eventing:钉死「控制动作必须同步写进事件缓存并推 WS」—— MA 分支与原生分支
// 共用同一收尾,这正是 HA 侧「免等轮询」依赖的写入面。
// ---------------------------------------------------------------------------
const EV = vi.hoisted(() => ({
  volume: [] as any[],
  muted: [] as any[],
}));
vi.mock("../../src/services/dlnaEventing.js", () => ({
  setTrackChangedHandler: () => {},

  getEventManager: () => ({
    setVolume: (_id: string, v: number) => EV.volume.push(v),
    setMuted: (_id: string, m: boolean) => EV.muted.push(m),
    setTransportState: () => {},
    setPosition: () => {},
    emit: () => {},
    emitDeviceListChanged: () => {},
    isSubscribed: () => false,
    subscribe: async () => {},
    getEventState: () => undefined,
  }),
}));

const DEV = "b30-aa"; // 设备缓存里不存在 —— MA 分支不需要它(这正是重点)

beforeAll(() => {
  initDatabase();
});

beforeEach(() => {
  MA.setVolume = vi.fn(async () => true);
  MA.setMute = vi.fn(async () => true);
  MA.readVolume = vi.fn(async () => ({ volume: 37, muted: true, available: true }));
  MA.status = vi.fn(async () => ({
    playerId: `dlna:${DEV}`,
    playbackState: PlaybackState.PLAYING,
    position: 12,
    duration: 200,
    updatedAt: Date.now(),
  }));
  MA.snap = { items: [], currentIndex: -1 };
  EV.volume = [];
  EV.muted = [];
});

describe("setDeviceVolume:MA 分支", () => {
  it("★ 走 players/cmd/volume_set(kind=dlna)并写事件缓存 —— 不碰未发现设备的 SOAP", async () => {
    await setDeviceVolume(DEV, 42);
    expect(MA.setVolume).toHaveBeenCalledWith("dlna", DEV, 42);
    // 原生路径在 MA 模式必抛(renderingControlUrl 恒空),走通即证明未回落。
    expect(EV.volume).toEqual([42]);
  });

  it("音量钳位到 0..100 并取整——超界/小数都不得原样下发 MA", async () => {
    await setDeviceVolume(DEV, 150);
    await setDeviceVolume(DEV, -5);
    await setDeviceVolume(DEV, 42.6);
    expect(MA.setVolume.mock.calls.map((c: any[]) => c[2])).toEqual([100, 0, 43]);
  });

  it("★ MA 未连接(provider 返回 false)必须抛错,且不得写事件缓存冒充已生效", async () => {
    MA.setVolume = vi.fn(async () => false);
    await expect(setDeviceVolume(DEV, 50)).rejects.toThrow(/MA 未连接/);
    expect(EV.volume).toEqual([]);
  });
});

describe("setDeviceMute:MA 分支", () => {
  it("★ 走 players/cmd/volume_mute 并写事件缓存(静音与音量相互独立)", async () => {
    await setDeviceMute(DEV, true);
    expect(MA.setMute).toHaveBeenCalledWith("dlna", DEV, true);
    expect(EV.muted).toEqual([true]);
  });

  it("MA 未连接必须抛错", async () => {
    MA.setMute = vi.fn(async () => false);
    await expect(setDeviceMute(DEV, false)).rejects.toThrow(/MA 未连接/);
    expect(EV.muted).toEqual([]);
  });
});

describe("getDeviceStatus:MA 分支的音量面", () => {
  it("★ volume/muted 取 players/get 真相(不再恒 0/false)", async () => {
    const s = await getDeviceStatus(DEV);
    expect(s.state).toBe("PLAYING");
    expect(s.position).toBe(12);
    expect(s.volume).toBe(37);
    expect(s.muted).toBe(true);
  });

  it("音量读不到(未连接/设备不在清单)只退 0/false,不把整条状态判成不可用", async () => {
    MA.readVolume = vi.fn(async () => null);
    const s = await getDeviceStatus(DEV);
    expect(s.volume).toBe(0);
    expect(s.muted).toBe(false);
    expect(s.state).toBe("PLAYING");
  });
});

describe("getDeviceStatus:MA 分支的当前曲对齐", () => {
  it("★ 镜像 currentIndex 滞后时,media/songId 按 MA 实报 mediaSongId 对齐(流转接回不接错歌)", async () => {
    MA.snap = {
      items: [{ songId: "s1", title: "t1" }, { songId: "s2", title: "t2" }],
      currentIndex: 0,
    };
    MA.status = vi.fn(async () => ({
      playerId: `dlna:${DEV}`,
      playbackState: PlaybackState.PLAYING,
      position: 31.5,
      duration: 200,
      mediaSongId: "s2",
      updatedAt: Date.now(),
    }));
    const s = await getDeviceStatus(DEV);
    expect(s.songId).toBe("s2");
    expect(s.media?.songId).toBe("s2");
    expect(s.media?.title).toBe("t2");
    expect(s.position).toBe(31.5);
  });

  it("MA 未报 mediaSongId 时回落镜像 currentIndex(旧行为不变)", async () => {
    MA.snap = {
      items: [{ songId: "s1", title: "t1" }, { songId: "s2", title: "t2" }],
      currentIndex: 1,
    };
    const s = await getDeviceStatus(DEV);
    expect(s.songId).toBeUndefined();
    expect(s.media?.songId).toBe("s2");
  });
});
