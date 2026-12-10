// 起播前钉住 MA 的 shuffle = off —— 保护 MF 的洗牌预灌序列。
//
// 为什么必须钉：预灌的 N 首是 MF 自己洗牌序列算出的「真正的下一首」；MA 若
// `shuffle_enabled=true`，`REPLACE_NEXT` 会 `load(..., shuffle=True)` 把这批项
// 重新随机排（MA 2.10.15 queue_loader.py:198/264），MF 序列当场作废，
// `alignMaNativeTrack` 的 peekNext 预判也对不上。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const maState = vi.hoisted(() => ({
  cmds: [] as Array<{ name: string; args: Record<string, unknown> }>,
  failShuffle: false,
}));

vi.mock("../../src/services/ma/config.js", () => ({
  loadMaConfig: () => ({ backend: "ma", control: "on", allowlist: [] }),
  isMaBackend: () => true,
}));
vi.mock("../../src/services/ma/runtime.js", () => ({
  getMaClient: () => ({
    command: async (name: string, args: Record<string, unknown>) => {
      maState.cmds.push({ name, args });
      if (name === "player_queues/get") return { items: 0 };
      if (name === "player_queues/shuffle" && maState.failShuffle) throw new Error("boom");
      return {};
    },
  }),
  getMaDeviceSync: () => null,
}));
vi.mock("../../src/services/ma/devices.js", () => ({ listDiscoveredDevices: () => [] }));
vi.mock("../../src/services/ma/wake.js", () => ({ wakeOnStreamStart: async () => {} }));
vi.mock("../../src/services/ma/playerStatus.js", () => ({ readMaPlayerStatus: async () => ({}) }));
vi.mock("../../src/services/ma/client.js", () => ({
  MaApiError: class MaApiError extends Error {},
}));

// 预灌前预热用的预取缓存替身：默认「已命中」⇒ 零等待，行为与改前一致。
vi.mock("../../src/services/source/prefetchCache.js", () => ({
  prefetchHit: () => "http://127.0.0.1:46400/rest/membuf/pf",
  prefetchInFlight: () => null,
  prefetchSong: async () => {},
}));

import { createMaProtocolPlayer } from "../../src/services/ma/player.js";
import type { QueueItem } from "../../src/services/player/types.js";

const source = {
  mint: (it: QueueItem) => `http://mf.local:46400/rest/membuf/tok-${it.songId}`,
};

function item(songId: string): QueueItem {
  return { songId, title: `t-${songId}`, mime: "audio/flac" };
}

function newPlayer() {
  return createMaProtocolPlayer("airplay", "dev1", source, {
    playerId: "group:g1",
    resolveTarget: async () => "syncgroup_x",
    groupVolume: true,
  });
}

const names = () => maState.cmds.map((c) => c.name);
const idxOf = (n: string) => names().indexOf(n);

beforeEach(() => {
  maState.cmds.length = 0;
  maState.failShuffle = false;
  delete process.env.MF_MA_SHUFFLE_OFF;
});

afterEach(() => {
  delete process.env.MF_MA_SHUFFLE_OFF;
});

describe("起播钉住 MA shuffle = off", () => {
  it("起播下发 shuffle_enabled=false，且在所有 play_media 之前", async () => {
    await newPlayer().playMedia(item("X"), "http://mf.local:46400", 0, undefined, {
      preloadItems: [item("Y"), item("Z")],
    });

    const at = idxOf("player_queues/shuffle");
    expect(at).toBeGreaterThanOrEqual(0);
    expect(maState.cmds[at].args).toMatchObject({
      queue_id: "syncgroup_x",
      shuffle_enabled: false,
    });
    // 两条 play_media（PLAY 起播 + REPLACE_NEXT 预灌）都必须排在它后面，
    // 否则 REPLACE_NEXT 会把预灌项重新随机排。
    const plays = maState.cmds
      .map((c, i) => (c.name === "player_queues/play_media" ? i : -1))
      .filter((i) => i >= 0);
    expect(plays).toHaveLength(2);
    expect(at).toBeLessThan(plays[0]);
    expect(at).toBeLessThan(plays[1]);
  });

  it("MF_MA_SHUFFLE_OFF=0 ⇒ 不下发（回滚开关）", async () => {
    process.env.MF_MA_SHUFFLE_OFF = "0";
    await newPlayer().playMedia(item("X"), "http://mf.local:46400");
    expect(idxOf("player_queues/shuffle")).toBe(-1);
    expect(idxOf("player_queues/play_media")).toBeGreaterThanOrEqual(0);
  });

  it("下发失败 ⇒ 起播照旧（钉 shuffle 是尽力而为）", async () => {
    maState.failShuffle = true;
    await expect(newPlayer().playMedia(item("X"), "http://mf.local:46400")).resolves.toBeTruthy();
    expect(idxOf("player_queues/play_media")).toBeGreaterThanOrEqual(0);
  });
});
