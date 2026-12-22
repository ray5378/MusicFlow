// P2: MA 队列滚动预灌 —— playMedia 的两段式投递契约
//
// 背景（2026-12-10 240 实测）：MA 队列播完就 `End of queue reached` 并销毁 AirPlay 桥，
// 下次投歌只能冷启动 `Bridge protocol started`（RTP 静默 11.2~11.9s）。队列里只要还有
// 未播的歌，flow 就活着、桥就活着，投歌走 `Bridge protocol resumed`（291ms）。
// 所以 MF 投歌时要把「后面 N 首」一并垫进 MA 队列。
//
// 两条命令的分工（MA 2.10.15 queue_loader.py）：
//   PLAY         插到 cur_index+1 并从新项开始播（keep_remaining=True，旧尾部还在）
//   REPLACE_NEXT 只把 cur_index+1 之后的尾部换成新项，**不调 play_index**，当前曲不受影响
// 因此必须「PLAY 起播 → REPLACE_NEXT 补尾部」，只发一条都会留下旧残留或累积。
import { beforeEach, describe, expect, it, vi } from "vitest";

const maState = vi.hoisted(() => ({
  cmds: [] as Array<{ name: string; args: Record<string, unknown> }>,
}));

vi.mock("../../src/services/ma/config.js", () => ({
  loadMaConfig: () => ({ backend: "ma", control: "on", allowlist: [] }),
  isMaBackend: () => true,
}));
vi.mock("../../src/services/ma/runtime.js", () => ({
  getMaClient: () => ({
    command: async (name: string, args: Record<string, unknown>) => {
      maState.cmds.push({ name, args });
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

function item(songId: string): QueueItem {
  return { songId, title: `t-${songId}`, mime: "audio/flac" };
}

/** source.mint 只回一个可解析的 URL；URL 里的 songId 便于断言顺序。 */
const source = {
  mint: (it: QueueItem) => `http://mf.local:46400/rest/membuf/tok-${it.songId}`,
};

function newPlayer() {
  return createMaProtocolPlayer("airplay", "dev1", source, {
    playerId: "group:g1",
    resolveTarget: async () => "syncgroup_x",
    groupVolume: true,
  });
}

function playCmd() {
  return maState.cmds.filter((c) => c.name === "player_queues/play_media");
}

/** [方案② 2026-12-10] media 载荷已从 "builtin://track/<url>" 字符串换成完整 MediaItem
 *  （MA 入队不再 ffprobe 探测 name/duration）。顺序断言仍按 item_id（=出流 URL）取。 */
function urlOf(entry: unknown): string {
  return String((entry as Record<string, unknown>).item_id);
}

beforeEach(() => {
  maState.cmds.length = 0;
});

describe("MA 预灌投递", () => {
  it("带 preloadItems ⇒ PLAY 起播 + REPLACE_NEXT 补尾部（两条命令）", async () => {
    await newPlayer().playMedia(item("X"), "http://mf.local:46400", 0, {
      preloadItems: [item("Y"), item("Z")],
    });

    const cmds = playCmd();
    expect(cmds).toHaveLength(2);

    // 第一条：当前曲 + PLAY（插到 cur+1 并起播）
    expect(cmds[0].args).toMatchObject({ queue_id: "syncgroup_x", option: "play" });
    expect(urlOf(cmds[0].args.media)).toBe("http://mf.local:46400/rest/membuf/tok-X");

    // 第二条：后续 N 首 + REPLACE_NEXT（只换尾部，不打断当前曲）
    expect(cmds[1].args.option).toBe("replace_next");
    expect((cmds[1].args.media as unknown[]).map(urlOf)).toEqual([
      "http://mf.local:46400/rest/membuf/tok-Y",
      "http://mf.local:46400/rest/membuf/tok-Z",
    ]);
  });

  it("不带 preloadItems ⇒ 只发 PLAY 一条（零行为变化）", async () => {
    await newPlayer().playMedia(item("X"), "http://mf.local:46400");
    const cmds = playCmd();
    expect(cmds).toHaveLength(1);
    expect(cmds[0].args.option).toBe("play");
  });

  it("preloadItems 为空数组 ⇒ 只发 PLAY 一条", async () => {
    await newPlayer().playMedia(item("X"), "http://mf.local:46400", 0, {
      preloadItems: [],
    });
    expect(playCmd()).toHaveLength(1);
  });

  it("isolateCurrent ⇒ 只发 REPLACE 一条且不带预灌（宽容尾巴当前曲防 MA 自跳下一首）", async () => {
    await newPlayer().playMedia(item("X"), "http://mf.local:46400", 0, {
      preloadItems: [item("Y"), item("Z")],
      isolateCurrent: true,
    });
    const cmds = playCmd();
    expect(cmds).toHaveLength(1);
    expect(cmds[0].args).toMatchObject({ queue_id: "syncgroup_x", option: "replace" });
    expect(urlOf(cmds[0].args.media)).toBe("http://mf.local:46400/rest/membuf/tok-X");
    expect(cmds.some((c) => c.args.option === "replace_next")).toBe(false);
  });
});
