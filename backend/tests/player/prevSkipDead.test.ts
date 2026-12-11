// 「上一首」反向回溯的回归守卫（2026-12-12）。
//
// 用户实测：点「上一首」听到的是**当前曲从头再播一遍**，不是上一曲。
// 根因：旧 prev 只做 `currentIndex--` / `shufflePos--`，若那一格是已判死曲，
//   playCurrentInner 的跳过循环只能朝**前进方向**（pickNext）找可播位置，
//   于是又落回当前曲 ⇒ 听感就是从头上播。
// 定稿语义（用户）：上一首 = 上一首**真实可播**的曲，不含死歌；
//   反向没有可播曲时保持当前播放不动（不得重播当前曲）。
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import { QueueController } from "../../src/services/player/QueueController.js";
import {
  markUnplayable,
  clearStreamFallbackCache,
} from "../../src/services/source/online/streamFallback.js";

type Any = any;

/** 只保留队列判据本身：所有外部副作用（落库/广播/预取/预探测）全部短路。 */
function mkQc(): Any {
  const qc = new QueueController() as Any;
  for (const name of [
    "persist",
    "emit",
    "schedulePreProbe",
    "schedulePrefetch",
    "flushStudyProgress",
    "clearDisplayHold",
    "ensureShuffleReady",
  ]) {
    qc[name] = () => undefined;
  }
  return qc;
}

function setQueue(
  qc: Any,
  songs: string[],
  currentIndex: number,
  playMode = "order",
  shuffle?: { order: number[]; pos: number },
): Any {
  qc.queues.set("d1", {
    items: songs.map((songId) => ({ songId })),
    currentIndex,
    playMode,
    isActive: true,
    ended: false,
    shuffleOrder: shuffle?.order ?? [],
    shufflePos: shuffle?.pos ?? -1,
    shuffleLen: songs.length,
  });
  return qc.queues.get("d1");
}

beforeEach(() => {
  clearStreamFallbackCache();
});

afterEach(() => {
  clearStreamFallbackCache();
  vi.restoreAllMocks();
});

describe("prev 反向回溯：跳过死歌", () => {
  it("order:前一首已判死 ⇒ 继续往前落到最近可播，且跳过方向为 backward", async () => {
    markUnplayable("dead-1");
    const qc = mkQc();
    const q = setQueue(qc, ["ok-0", "dead-1", "cur"], 2);
    const spy = vi.spyOn(qc, "playCurrent").mockResolvedValue(undefined);

    await qc.prev("dlna:d1", "http://b");

    expect(q.currentIndex).toBe(0);
    expect(spy).toHaveBeenCalledTimes(1);
    // 第 6 个入参 = skipDir：落点若现场才判死，跳过循环必须继续往回找
    expect(spy.mock.calls[0][5]).toBe("backward");
  });

  it("order:前面**全**判死 ⇒ 保持当前曲不动，不重播、不报整队无源", async () => {
    markUnplayable("dead-a");
    markUnplayable("dead-b");
    const qc = mkQc();
    const q = setQueue(qc, ["dead-a", "dead-b", "cur"], 2);
    const spy = vi.spyOn(qc, "playCurrent").mockResolvedValue(undefined);

    await qc.prev("dlna:d1", "http://b");

    expect(q.currentIndex).toBe(2);
    expect(spy).not.toHaveBeenCalled();
  });

  it("order:已在首曲 ⇒ 不绕回、不重播（旧实现会 playCurrent 把当前曲从头再播）", async () => {
    const qc = mkQc();
    const q = setQueue(qc, ["cur", "b", "c"], 0);
    const spy = vi.spyOn(qc, "playCurrent").mockResolvedValue(undefined);

    await qc.prev("dlna:d1", "http://b");

    expect(q.currentIndex).toBe(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it("all:首曲回退绕到队尾；队尾已判死则继续往前找", async () => {
    markUnplayable("dead-last");
    const qc = mkQc();
    const q = setQueue(qc, ["cur", "mid", "dead-last"], 0, "all");
    const spy = vi.spyOn(qc, "playCurrent").mockResolvedValue(undefined);

    await qc.prev("dlna:d1", "http://b");

    expect(q.currentIndex).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("shuffle:按 shuffleOrder 反向回溯，并同步 shufflePos（否则会重复卡在同一死歌格）", async () => {
    const qc = mkQc();
    // 队列 A/B/C/D(cur)，序列 [B,D,A,C] 且 pos=1 → 反向第一格是 B。
    // 顺序语义会落到 C(idx=2)，随机语义必须落到 B(idx=1) —— 两者可区分。
    const q = setQueue(qc, ["A", "B", "C", "D"], 3, "shuffle", {
      order: [1, 3, 0, 2],
      pos: 1,
    });
    const spy = vi.spyOn(qc, "playCurrent").mockResolvedValue(undefined);

    await qc.prev("dlna:d1", "http://b");

    expect(q.currentIndex).toBe(1);
    expect(q.shufflePos).toBe(0);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("shuffle:随机序列上一格是死歌 ⇒ 沿序列继续往回，不落到死歌", async () => {
    markUnplayable("dead-B");
    const qc = mkQc();
    // 队列 A/dead-B/C/D(cur)，序列 [A,C,dead-B,D]，pos=3 → 反向 2 是死歌、1 是 C
    const q = setQueue(qc, ["A", "dead-B", "C", "D"], 3, "shuffle", {
      order: [0, 2, 1, 3],
      pos: 3,
    });
    const spy = vi.spyOn(qc, "playCurrent").mockResolvedValue(undefined);

    await qc.prev("dlna:d1", "http://b");

    expect(q.currentIndex).toBe(2);
    expect(q.shufflePos).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("shuffle:序列头之前全判死 ⇒ 不动（不绕回）", async () => {
    markUnplayable("dead-x");
    const qc = mkQc();
    const q = setQueue(qc, ["dead-x", "cur"], 1, "shuffle", { order: [1, 0], pos: 1 });
    const spy = vi.spyOn(qc, "playCurrent").mockResolvedValue(undefined);

    await qc.prev("dlna:d1", "http://b");

    expect(q.currentIndex).toBe(1);
    expect(q.shufflePos).toBe(1);
    expect(spy).not.toHaveBeenCalled();
  });

  it("shuffle:序列与队列未对齐(未洗牌/增删曲后过期) ⇒ 退化为顺序反向前一首，且不重洗", async () => {
    const qc = mkQc();
    // shuffleLen=0 表示序列从未物化；此时重建会把当前曲顶到序列头，反而无路可退
    const q = setQueue(qc, ["a", "b", "cur"], 2, "shuffle", { order: [], pos: -1 });
    q.shuffleLen = 0;
    const spy = vi.spyOn(qc, "playCurrent").mockResolvedValue(undefined);
    const rebuild = vi.spyOn(qc, "rebuildShuffle").mockImplementation(() => undefined);

    await qc.prev("dlna:d1", "http://b");

    expect(q.currentIndex).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(rebuild).not.toHaveBeenCalled();
  });

  it("shuffle:shufflePos 与 currentIndex 错位 ⇒ 以序列中实际位置校准后再回退", async () => {
    markUnplayable("dead-s2");
    const qc = mkQc();
    // order=[3,2,1,0]、pos=3（错位：order[3]=0 ≠ 当前 2）；实际位置 indexOf(2)=1
    // 正确回退应落到 order[0]=3（可播），而不是按旧 pos 走到 order[2]=1(死)
    const q = setQueue(qc, ["0", "dead-s2", "cur", "ok3"], 2, "shuffle", {
      order: [3, 2, 1, 0],
      pos: 3,
    });
    const spy = vi.spyOn(qc, "playCurrent").mockResolvedValue(undefined);

    await qc.prev("dlna:d1", "http://b");

    expect(q.currentIndex).toBe(3);
    expect(q.shufflePos).toBe(0);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("shuffle:当前曲不在序列里(序列被外部改坏) ⇒ 退化为顺序回退，不抛错", async () => {
    const qc = mkQc();
    // order 长度与队列一致但含重复、缺下标 3（非法态）：indexOf(currentIndex) = -1
    const q = setQueue(qc, ["a", "b", "cur", "d"], 3, "shuffle", {
      order: [2, 2, 0, 1],
      pos: 1,
    });
    const spy = vi.spyOn(qc, "playCurrent").mockResolvedValue(undefined);

    await qc.prev("dlna:d1", "http://b");

    expect(q.currentIndex).toBe(2);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("未知可播性不当死：从未探测过的曲目照旧作为上一首", async () => {
    const qc = mkQc();
    const q = setQueue(qc, ["never-probed", "cur"], 1);
    const spy = vi.spyOn(qc, "playCurrent").mockResolvedValue(undefined);

    await qc.prev("dlna:d1", "http://b");

    expect(q.currentIndex).toBe(0);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("单曲循环(one)保持既有语义：重播当前曲，不走回溯", async () => {
    markUnplayable("dead-o");
    const qc = mkQc();
    const q = setQueue(qc, ["dead-o", "cur"], 1, "one");
    const spy = vi.spyOn(qc, "playCurrent").mockResolvedValue(undefined);

    await qc.prev("dlna:d1", "http://b");

    expect(q.currentIndex).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
    // one 模式不是「手动回退」语义，skipDir 保持默认
    expect(spy.mock.calls[0][5]).toBeUndefined();
  });
});
