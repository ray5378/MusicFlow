// MA 自切「跨过死曲」的对齐回归守卫(2026-12-12)。
//
// 契约:
//   A) MA 自己跳过**已判死**的曲目、落到更靠后的可播曲时，MF 必须认这是「正常前进」，
//      只同步游标、**不得重投**。
//   B) 即使 A 的对账没成立(判死缓存滞后 / lastMediaSongId 未刷新)，只要 MA 已经在这首
//      (或更靠后的死曲之后)上刚起播，也必须不重投。
//
// 背景(240 实测 00:58:53, SWIM 开头播两遍):
//   上一首曲末, MA 连跳 6 首死曲自切到 idx=3119 并已起流(pos=0.62);
//   MF 的 expect 是 3113 ⇒ `idx !== expect` ⇒ 判「非正常前进」⇒ 走原逻辑,
//   MF 又独立跳了同样 6 首 ⇒ cast 3119 ⇒ MA 二次 `requested playback`(间隔 1.7s)
//   ⇒ 用户听到开头播两遍, 设备 WS 还被 rebuild 打成 close_code=1006。
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";

import { QueueController } from "../../src/services/player/QueueController.js";
import {
  markUnplayable,
  clearStreamFallbackCache,
} from "../../src/services/source/online/streamFallback.js";

type Item = { songId: string };

type FakeQ = {
  items: Item[];
  currentIndex: number;
  playMode: string;
  shuffleOrder?: number[];
  shuffleLen?: number;
  shufflePos?: number;
  ended?: boolean;
};

function makeQueue(
  songs: string[],
  currentIndex = 0,
  playMode = "order",
  extra: Partial<FakeQ> = {},
): FakeQ {
  return {
    items: songs.map((songId) => ({ songId })),
    currentIndex,
    playMode,
    ended: false,
    ...extra,
  };
}

/** 造一个副作用全短路的 QueueController：本文件只断言判据与游标。 */
function makeQc(): QueueController {
  const qc = new QueueController() as unknown as Record<string, unknown>;
  const noop = () => {};
  qc.persist = noop;
  qc.emit = noop;
  qc.schedulePreProbe = noop;
  qc.schedulePrefetch = noop;
  qc.flushStudyProgress = noop;
  qc.clearDisplayHold = noop;
  qc.primeExpectedDuration = noop;
  qc.preloadItemsFor = () => [];
  return qc as unknown as QueueController;
}

function align(qc: QueueController, q: FakeQ): boolean {
  return (qc as unknown as { alignMaNativeTrack(id: string, q: unknown): boolean })
    .alignMaNativeTrack("dev", q);
}

function adopt(qc: QueueController, q: FakeQ): number {
  return (qc as unknown as { nativeAdoptIndex(id: string, q: unknown): number })
    .nativeAdoptIndex("dev", q);
}

function setMaSong(qc: QueueController, songId: string): void {
  (qc as unknown as { lastMediaSongId: Map<string, string> }).lastMediaSongId.set("dev", songId);
}

function setMaPos(qc: QueueController, ms: number, key = "dev"): void {
  (qc as unknown as { lastPos: Map<string, number> }).lastPos.set(key, ms);
}

beforeEach(() => {
  clearStreamFallbackCache();
});

afterEach(() => {
  clearStreamFallbackCache();
});

describe("A: MA 自切跨过已判死曲目 ⇒ 只同步不重投", () => {
  it("跨过 3 首全判死 ⇒ 认清并同步 currentIndex", () => {
    markUnplayable("dead-1");
    markUnplayable("dead-2");
    markUnplayable("dead-3");
    const qc = makeQc();
    // expect = idx1(dead-1)，MA 落在 idx4
    const q = makeQueue(["cur", "dead-1", "dead-2", "dead-3", "ok-4"], 0);
    setMaSong(qc, "ok-4");

    expect(align(qc, q)).toBe(true);
    expect(q.currentIndex).toBe(4);
  });

  it("区间里只要有一首可播 ⇒ 不认(可能是用户跳转)，交回原逻辑重投", () => {
    markUnplayable("dead-1");
    markUnplayable("dead-3");
    const qc = makeQc();
    // dead-2 未判死 ⇒ 不是「纯死曲连跳」
    const q = makeQueue(["cur", "dead-1", "dead-2", "dead-3", "ok-4"], 0);
    setMaSong(qc, "ok-4");

    expect(align(qc, q)).toBe(false);
    expect(q.currentIndex).toBe(0);
  });

  it("往回跳(或原地) ⇒ 不认", () => {
    markUnplayable("dead-1");
    markUnplayable("dead-2");
    const qc = makeQc();
    const q = makeQueue(["cur", "dead-1", "dead-2", "ok-3", "ok-4"], 4);
    setMaSong(qc, "ok-3");

    expect(align(qc, q)).toBe(false);
    expect(q.currentIndex).toBe(4);
  });

  it("洗牌模式按 shuffleOrder 取区间，不看队列下标", () => {
    // 播放序列: 0 -> 3 -> 1 -> 4 -> 2；MA 从 0 的下一首(3)连跳到 4
    markUnplayable("s-3");
    markUnplayable("s-1");
    const qc = makeQc();
    const q = makeQueue(["s-0", "s-1", "s-2", "s-3", "s-4"], 0, "shuffle", {
      shuffleOrder: [0, 3, 1, 4, 2],
      shuffleLen: 5,
      shufflePos: 0,
    });
    setMaSong(qc, "s-4");

    // 序列位置 from=1(to=3) 的区间 = [3, 1]，两首均判死 ⇒ 认
    expect(align(qc, q)).toBe(true);
    expect(q.currentIndex).toBe(4);
    expect((q as FakeQ).shufflePos).toBe(3);
  });

  it("洗牌下「实跳曲数」与「队列下标差」不是一回事 ⇒ 日志必须打前者", () => {
    // 播放序列: 0 -> 3 -> 1 -> 2 -> 5 -> 6 -> 7 -> 4。队列下标 3→4 只差 1，但序列上
    // 要跨过 6 首。240 实测出现过「跨过 1183 首」而实际只跳 2 首的日志，那条数当时
    // 把人骗去查「跨了半个队列」的假 bug，这里把语义钉死。
    for (const s of ["s-3", "s-1", "s-2", "s-5", "s-6", "s-7"]) markUnplayable(s);
    const qc = makeQc();
    const q = makeQueue(
      ["s-0", "s-1", "s-2", "s-3", "s-4", "s-5", "s-6", "s-7"],
      0,
      "shuffle",
      { shuffleOrder: [0, 3, 1, 2, 5, 6, 7, 4], shuffleLen: 8, shufflePos: 0 },
    );
    setMaSong(qc, "s-4");

    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const ok = align(qc, q);
    const lines = spy.mock.calls.map((c) => c.map((x) => String(x)).join(" "));
    spy.mockRestore();

    expect(ok).toBe(true);
    expect(q.currentIndex).toBe(4);
    const hit = lines.find((l) => l.includes("已判死曲")) ?? "";
    expect(hit).toContain("跳过 6 首已判死曲");
    expect(hit).toContain("队列下标 3→4");
  });

  it("恰好等于下一首(原路径)照旧认，且不受判死判据影响", () => {
    const qc = makeQc();
    const q = makeQueue(["cur", "ok-1", "ok-2"], 0);
    setMaSong(qc, "ok-1");

    expect(align(qc, q)).toBe(true);
    expect(q.currentIndex).toBe(1);
  });
});

describe("B: MA 已在播 ⇒ 不重投(兜底 A 判据漏判)", () => {
  it("MA 在播的就是当前目标且 pos 很小 ⇒ 采纳(叙事事故的精确形态)", () => {
    const qc = makeQc();
    // 跳过循环已经把 currentIndex 推到 4，MA 已在同一首上播了 0.62s
    const q = makeQueue(["s0", "d1", "d2", "d3", "ok4"], 4);
    setMaSong(qc, "ok4");
    setMaPos(qc, 620);

    expect(adopt(qc, q)).toBe(4);
  });

  it("pos 已过 5s ⇒ 不采纳(那不是「同一次起播的另一半」)", () => {
    const qc = makeQc();
    const q = makeQueue(["s0", "ok1"], 1);
    setMaSong(qc, "ok1");
    setMaPos(qc, 5_001);

    expect(adopt(qc, q)).toBe(-1);
  });

  it("pos 取值取 deviceId/playerId 两键的较大值(避免误判刚起播)", () => {
    const qc = makeQc();
    // 设备注册后 playerId 是 group:<id>，两套键都可能被写过 —— 取 max 才不会
    // 因为 deviceId 键停在 100ms 就把「已播 30s」误判成刚起播。
    (qc as unknown as { players: Map<string, unknown> }).players.set("dev", {
      playerId: "group:dev",
    });
    const q = makeQueue(["s0", "ok1"], 1);
    setMaSong(qc, "ok1");
    setMaPos(qc, 100, "dev");
    setMaPos(qc, 30_000, "group:dev");

    expect(adopt(qc, q)).toBe(-1);
  });

  it("MA 落在更靠后 + 当前曲已判死 ⇒ 采纳其位置", () => {
    markUnplayable("d1");
    const qc = makeQc();
    // MF 判死缓存滞后，currentIndex 还停在 d1；MA 已跳到 ok4
    const q = makeQueue(["s0", "d1", "ok2", "ok3", "ok4"], 1);
    setMaSong(qc, "ok4");
    setMaPos(qc, 300);

    expect(adopt(qc, q)).toBe(4);
  });

  it("MA 落在更靠后但当前曲可播 ⇒ 不采纳(不替用户跳过好歌)", () => {
    const qc = makeQc();
    const q = makeQueue(["s0", "ok1", "ok2"], 1);
    setMaSong(qc, "ok2");
    setMaPos(qc, 300);

    expect(adopt(qc, q)).toBe(-1);
  });

  it("MA 在播的曲不在队列里 ⇒ 不采纳", () => {
    const qc = makeQc();
    const q = makeQueue(["s0", "ok1"], 1);
    setMaSong(qc, "not-in-queue");
    setMaPos(qc, 100);

    expect(adopt(qc, q)).toBe(-1);
  });

  it("拿不到 MA 在播曲 ⇒ 不采纳", () => {
    const qc = makeQc();
    const q = makeQueue(["s0", "ok1"], 1);
    setMaPos(qc, 100);

    expect(adopt(qc, q)).toBe(-1);
  });
});
