// P2: getDeviceStatus 的 MA 分支契约——MA 模式读真实状态、失败回落 SOAP 路径。
import { beforeEach, describe, expect, it, vi } from "vitest";

const maState = vi.hoisted(() => ({
  isMa: true,
  resolve: null as null | ((kind: string, id: string) => Promise<string>),
  readStatus: null as null | ((opts: unknown) => Promise<unknown>),
}));

vi.mock("../../src/services/ma/config.js", () => ({
  isMaBackend: () => maState.isMa,
  loadMaConfig: () => ({ backend: "ma", allowlist: [] }),
}));
vi.mock("../../src/services/ma/player.js", () => ({
  resolvePlayerId: (kind: string, id: string) => maState.resolve!(kind, id),
}));
vi.mock("../../src/services/ma/playerStatus.js", () => ({
  readMaPlayerStatus: (opts: unknown) => maState.readStatus!(opts),
}));

// [A3 2026-12-10] MA 状态读面搬到 ma/dlnaDeviceView（native 控制面删除）。
import { getDlnaDeviceStatus as getDeviceStatus } from "../../src/services/ma/dlnaDeviceView.js";

beforeEach(() => {
  maState.isMa = true;
  maState.resolve = async () => "up-study";
  maState.readStatus = async () => ({
    playerId: "dlna:study",
    playbackState: "PLAYING",
    position: 42,
    duration: 180,
    mediaUri: "http://mf/rest/dlna/stream/u",
    updatedAt: 123456,
  });
});

describe("getDeviceStatus MA 分支", () => {
  it("MA 模式用 provider 的 position/duration/mediaUri，并映射状态到 DLNA 口径", async () => {
    const st = await getDeviceStatus("study");
    expect(st).toMatchObject({
      state: "PLAYING",
      position: 42,
      duration: 180,
      volume: 0,
      muted: false,
      trackUri: "http://mf/rest/dlna/stream/u",
      updatedAt: 123456,
    });
  });

  it("PAUSED / BUFFERING / IDLE 映射", async () => {
    for (const [ma, dlna] of [["PAUSED", "PAUSED_PLAYBACK"], ["BUFFERING", "TRANSITIONING"], ["IDLE", "STOPPED"]]) {
      maState.readStatus = async () => ({ playbackState: ma, position: 3, duration: 10, updatedAt: 1 });
      expect((await getDeviceStatus("study")).state).toBe(dlna);
    }
  });

  it("provider 报 unavailable 时回落 SOAP 路径（STOPPED/0）", async () => {
    maState.readStatus = async () => ({ unavailable: true, playbackState: "IDLE", position: 0, duration: 0, updatedAt: 1 });
    const st = await getDeviceStatus("study");
    expect(st.state).toBe("STOPPED");
    expect(st.position).toBe(0);
  });

  it("resolvePlayerId 抛错时回落 SOAP 路径，不抛给调用方", async () => {
    maState.resolve = async () => { throw new Error("MA 中找不到设备"); };
    const st = await getDeviceStatus("study");
    expect(st.state).toBe("STOPPED");
  });
});
