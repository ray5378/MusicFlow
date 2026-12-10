// MA 队列超长收口 —— 起播前按 `MF_MA_QUEUE_MAX`（缺省 500）清空重建。
//
// 为什么只在 cast 前清：MA 播放中删不掉已播/已缓冲项 —— `delete_item` 一旦
// `item_index <= committed_index` 就直接 return（MA 2.10.15 controller.py:997），
// API 也不暴露 `keep_played=False`（queue_loader 只在 REPLACE 分支传 false，
// 而 REPLACE 会打断当前曲）。cast 时本来就要重建流，clear 没有额外代价。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const maState = vi.hoisted(() => ({
  cmds: [] as Array<{ name: string; args: Record<string, unknown> }>,
  queueItems: 0,
  failClear: false,
}));

vi.mock("../../src/services/ma/config.js", () => ({
  loadMaConfig: () => ({ backend: "ma", control: "on", allowlist: [] }),
  isMaBackend: () => true,
}));
vi.mock("../../src/services/ma/runtime.js", () => ({
  getMaClient: () => ({
    command: async (name: string, args: Record<string, unknown>) => {
      maState.cmds.push({ name, args });
      if (name === "player_queues/get") return { items: maState.queueItems };
      if (name === "player_queues/clear" && maState.failClear) throw new Error("boom");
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
  maState.queueItems = 0;
  maState.failClear = false;
  delete process.env.MF_MA_QUEUE_MAX;
});

afterEach(() => {
  delete process.env.MF_MA_QUEUE_MAX;
});

describe("MA 队列超长收口", () => {
  it("items 超过缺省 500 ⇒ 起播前 clear（skip_stop），且在 play_media 之前", async () => {
    maState.queueItems = 600;
    await newPlayer().playMedia(item("X"), "http://mf.local:46400");

    expect(idxOf("player_queues/clear")).toBeGreaterThanOrEqual(0);
    expect(idxOf("player_queues/clear")).toBeLessThan(idxOf("player_queues/play_media"));
    expect(maState.cmds[idxOf("player_queues/clear")].args).toMatchObject({
      queue_id: "syncgroup_x",
      skip_stop: true,
    });
  });

  it("items 等于阈值 ⇒ 不清（边界不误伤）", async () => {
    maState.queueItems = 500;
    await newPlayer().playMedia(item("X"), "http://mf.local:46400");
    expect(idxOf("player_queues/clear")).toBe(-1);
    expect(idxOf("player_queues/play_media")).toBeGreaterThanOrEqual(0);
  });

  it("MF_MA_QUEUE_MAX=0 ⇒ 连长度都不查（完全关闭）", async () => {
    process.env.MF_MA_QUEUE_MAX = "0";
    maState.queueItems = 9999;
    await newPlayer().playMedia(item("X"), "http://mf.local:46400");
    expect(idxOf("player_queues/get")).toBe(-1);
    expect(idxOf("player_queues/clear")).toBe(-1);
  });

  it("自定义阈值生效（MF_MA_QUEUE_MAX=10，items 11 ⇒ 清）", async () => {
    process.env.MF_MA_QUEUE_MAX = "10";
    maState.queueItems = 11;
    await newPlayer().playMedia(item("X"), "http://mf.local:46400");
    expect(idxOf("player_queues/clear")).toBeGreaterThanOrEqual(0);
  });

  it("clear 失败 ⇒ 起播照旧（收口是尽力而为）", async () => {
    maState.queueItems = 900;
    maState.failClear = true;
    await expect(newPlayer().playMedia(item("X"), "http://mf.local:46400")).resolves.toBeTruthy();
    expect(idxOf("player_queues/play_media")).toBeGreaterThanOrEqual(0);
  });
});
