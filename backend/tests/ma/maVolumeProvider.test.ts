// P4-c ④类切换（2026-12-09）三组 MA provider 契约：
//   1) ma/playerVolume provider：players/get 读 volume_level/volume_muted、
//      30s 同步镜像、players/cmd/volume_mute 静音写（MA controllers/players/volume.py:198）；
//   2) sendspin/peerVolume.getSendspinDeviceVolumeLive：MA 命中 → online:true，
//      读不到回落旧口径（native 契约不变）；
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const st = vi.hoisted(() => ({
  isMa: true,
  clientCommand: null as null | ((cmd: string, args: unknown) => Promise<unknown>),
  resolve: null as null | ((kind: string, id: string) => Promise<string>),
  readStatus: null as null | ((opts: unknown) => Promise<unknown>),
  queueSnap: null as unknown,
  deviceVolume: null as null | ((id: string) => unknown),
}));

vi.mock("../../src/services/ma/config.js", () => ({
  isMaBackend: () => st.isMa,
  loadMaConfig: () => ({ backend: "ma", allowlist: [] }),
}));
vi.mock("../../src/services/ma/runtime.js", () => ({
  getMaClient: () => (st.clientCommand ? { command: st.clientCommand } : null),
  getMaDeviceSync: () => null,
}));
vi.mock("../../src/services/ma/player.js", () => ({
  resolvePlayerId: (kind: string, id: string) => st.resolve!(kind, id),
}));
vi.mock("../../src/services/ma/playerStatus.js", () => ({
  readMaPlayerStatus: (opts: unknown) => st.readStatus!(opts),
}));
vi.mock("../../src/services/player/index.js", () => ({
  getQueueController: () => ({ snapshot: () => st.queueSnap }),
}));
vi.mock("../../src/services/player/playbackSpeed.js", () => ({ getPlaybackSpeed: () => 1 }));
vi.mock("../../src/services/player/playContext.js", () => ({ normalizePlayContext: vi.fn() }));
vi.mock("../../src/services/deviceRegistry/deviceState.js", () => ({
  getDeviceVolumeState: (id: string) => st.deviceVolume!(id),
  saveDeviceVolumeState: () => undefined,
  DEFAULT_SENDSPIN_VOLUME: 100,
  listKnownDeviceIds: () => [] as string[],
  listDisabledDeviceIds: () => [] as string[],
}));

import { readMaPlayerVolume, peekMaPlayerVolume, setMaPlayerMute } from "../../src/services/ma/playerVolume.js";
import { getSendspinDeviceVolumeLive } from "../../src/services/deviceRegistry/sendspinVolume.js";

beforeEach(() => {
  st.isMa = true;
  st.resolve = async () => "up-1";
  st.readStatus = async () => ({
    playerId: "airplay:dev1",
    playbackState: "PLAYING",
    position: 42.5,
    duration: 180,
    mediaUri: "http://mf/rest/airplay/stream/u",
    updatedAt: 123456,
  });
  st.queueSnap = { currentIndex: 0, items: [{ songId: "s1", title: "T", artist: "A", album: "AL", coverArt: "C", duration: 180 }] };
  st.deviceVolume = () => ({ volume: 33, muted: true });
  st.clientCommand = async () => ({ available: true, volume_level: 66, volume_muted: true });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ma/playerVolume provider", () => {
  it("readMaPlayerVolume 读 players/get 的 volume_level/volume_muted 并刷新镜像", async () => {
    expect(await readMaPlayerVolume("sendspin", "dev1")).toEqual({ volume: 66, muted: true, available: true });
    expect(peekMaPlayerVolume("sendspin", "dev1")).toEqual({ volume: 66, muted: true, available: true });
  });

  it("volume_level 越界钳到 0..100，非法值归 0", async () => {
    st.clientCommand = async () => ({ available: true, volume_level: 130, volume_muted: false });
    expect((await readMaPlayerVolume("sendspin", "dev1"))!.volume).toBe(100);
    st.clientCommand = async () => ({ available: true, volume_level: -5, volume_muted: false });
    expect((await readMaPlayerVolume("sendspin", "dev1"))!.volume).toBe(0);
    st.clientCommand = async () => ({ available: true, volume_level: "abc", volume_muted: false });
    expect((await readMaPlayerVolume("sendspin", "dev1"))!.volume).toBe(0);
  });

  it("available=false / 客户端未连接 → null；镜像 miss → null", async () => {
    st.clientCommand = async () => ({ available: false, volume_level: 66 });
    expect(await readMaPlayerVolume("sendspin", "dev2")).toBeNull();
    st.clientCommand = null;
    expect(await readMaPlayerVolume("sendspin", "dev2")).toBeNull();
    expect(peekMaPlayerVolume("sendspin", "dev2")).toBeNull();
  });

  it("镜像 30s TTL：超时后 peek 返回 null", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
    await readMaPlayerVolume("sendspin", "dev1");
    expect(peekMaPlayerVolume("sendspin", "dev1")).not.toBeNull();
    vi.setSystemTime(new Date("2026-12-09T12:00:31Z"));
    expect(peekMaPlayerVolume("sendspin", "dev1")).toBeNull();
  });

  it("setMaPlayerMute 下发 players/cmd/volume_mute 并回读刷镜像", async () => {
    const calls: Array<[string, unknown]> = [];
    let vol = 66;
    st.clientCommand = async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === "players/get") {
        vol = 40; // 模拟静音后回读到的最新音量
        return { available: true, volume_level: vol, volume_muted: true };
      }
      return {};
    };
    expect(await setMaPlayerMute("sendspin", "dev1", true)).toBe(true);
    expect(calls[0]).toEqual(["players/cmd/volume_mute", { player_id: "up-1", muted: true }]);
    expect(calls[1][0]).toBe("players/get");
    expect(peekMaPlayerVolume("sendspin", "dev1")).toEqual({ volume: 40, muted: true, available: true });
  });

  it("setMaPlayerMute 失败（设备不在清单）→ false", async () => {
    st.resolve = async () => { throw new Error("MA 中找不到设备"); };
    expect(await setMaPlayerMute("sendspin", "dev1", true)).toBe(false);
  });
});

describe("getSendspinDeviceVolumeLive", () => {
  it("MA 命中 → online:true 的实时值", async () => {
    expect(await getSendspinDeviceVolumeLive("dev1")).toEqual({ volume: 66, muted: true, online: true });
  });

  it("MA 读不到 → 回落旧口径（持久库值 + online:false）", async () => {
    st.clientCommand = null;
    expect(await getSendspinDeviceVolumeLive("dev1")).toEqual({ volume: 33, muted: true, online: false });
  });

  it("native 模式 → 直接走旧口径，不碰 MA", async () => {
    st.isMa = false;
    let called = 0;
    st.clientCommand = async () => { called++; return { available: true, volume_level: 1 }; };
    expect(await getSendspinDeviceVolumeLive("dev1")).toEqual({ volume: 33, muted: true, online: false });
    expect(called).toBe(0);
  });
});
