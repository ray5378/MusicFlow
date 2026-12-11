// 预灌列表过滤已判死曲目的回归守卫(2026-12-12)。
// 契约:被判死(unplayable)的曲目**不得**进入 MF 预灌给 MA 的队列。
// 背景(240 实测两次同型事故,用户听到的「曲末静音直到结束」):
//   Whiplash(aespa) 184s，idx=3096，下一首 3e827238 已判死(unplayable)，
//   MF 仍把它预灌进 MA 队列 ⇒ MA 的 prepare_next_audio_buffer 对这条 membuf URL
//   ffprobe 拿 502 ⇒ 抛 InvalidDataError ⇒ sendspin `Background task failed: playback`
//   (00:13:48) ⇒ 客户端 buffer 烧完，Whiplash 从 pos155/184 静音到曲末；
//   23:55:02 那次同理(下一首 72043518，曲末 34s 无声)。
// 关键点:判死必须在**入队前**生效。入队后 MF 只剩 502 一条路，而 502 对 MA 是
// 致命异常而不是可跳过的「不可播」信号。
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

// 预灌只在 MA 后端生效(isMaBackend)。这里只改这一个判据，其余配置保持真实，
// 避免污染 QueueController 的其它分支。
vi.mock(import("../../src/services/ma/config.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, isMaBackend: () => true };
});

import { QueueController } from "../../src/services/player/QueueController.js";
import {
  markUnplayable,
  clearStreamFallbackCache,
} from "../../src/services/source/online/streamFallback.js";

type Item = { songId: string };

function queue(items: Item[], currentIndex = 0, playMode = "order"): unknown {
  return { items, currentIndex, playMode } as unknown;
}

/** 走私有 preloadItemsFor(生产唯一调用方是起播/自切后的补灌)。 */
function preload(qc: QueueController, q: unknown): string[] {
  const out = (qc as unknown as { preloadItemsFor(q: unknown): Item[] }).preloadItemsFor(q);
  return out.map((it) => it.songId);
}

beforeEach(() => {
  vi.stubEnv("MF_MA_PRELOAD_N", "3");
});

afterEach(() => {
  clearStreamFallbackCache();
  vi.unstubAllEnvs();
});

describe("预灌列表过滤死歌(曲末静音根因)", () => {
  it("已判死的下一首不进预灌列表，顺位后补到 N 首", () => {
    markUnplayable("dead-1");
    const qc = new QueueController();
    const got = preload(
      qc,
      queue([{ songId: "cur" }, { songId: "dead-1" }, { songId: "ok-1" }, { songId: "ok-2" }]),
    );
    // dead-1 被剔除，后面的 ok-1/ok-2 补位；当前曲不重复预灌
    expect(got).toEqual(["ok-1", "ok-2"]);
    expect(got).not.toContain("dead-1");
  });

  it("全部判死 ⇒ 一条都不预灌(不给 MA 任何死链)", () => {
    markUnplayable("dead-a");
    markUnplayable("dead-b");
    const qc = new QueueController();
    const got = preload(
      qc,
      queue([{ songId: "cur" }, { songId: "dead-a" }, { songId: "dead-b" }]),
    );
    expect(got).toEqual([]);
  });

  it("活歌不受影响:照常取满 N 首且保持原顺序", () => {
    const qc = new QueueController();
    const got = preload(
      qc,
      queue([
        { songId: "cur" },
        { songId: "n1" },
        { songId: "n2" },
        { songId: "n3" },
        { songId: "n4" },
      ]),
    );
    expect(got).toEqual(["n1", "n2", "n3"]);
  });

  it("去重仍生效:同一首在队列里重复出现只预灌一次", () => {
    const qc = new QueueController();
    const got = preload(
      qc,
      queue([{ songId: "cur" }, { songId: "n1" }, { songId: "n1" }, { songId: "n2" }]),
    );
    expect(got).toEqual(["n1", "n2"]);
  });
});
