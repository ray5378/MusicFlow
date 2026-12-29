// P2: MA 预灌项选取（preloadItemsFor）—— order / all / shuffle / one 四模式
//
// 240 现场 `group_queues.play_mode=shuffle`，用户默认就是随机播放。只做 order
// 等于预灌从不生效，所以洗牌必须沿**已就绪的** shuffleOrder 取；序列未就绪时
// 返回空（退回冷路径），绝不在预灌时惰性重建 —— 那会让「下一首」预告自己变。
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/services/ma/config.js", () => ({
  isMaBackend: () => true,
  loadMaConfig: () => ({ backend: "ma" }),
}));

import { QueueController } from "../../src/services/player/QueueController.js";

const items = (ids: string[]) => ids.map((id) => ({ songId: id, title: id, mime: "audio/flac" }));

/** 直接喂 preloadItemsFor 需要的字段（它只读这六个）。 */
function q(over: Record<string, unknown>) {
  return {
    playMode: "order",
    currentIndex: 0,
    items: items(["a", "b", "c", "d"]),
    ...over,
  } as any;
}

function pick(over: Record<string, unknown>): string[] {
  const qc = new QueueController() as any;
  return qc.preloadItemsFor(q(over)).map((it: any) => it.songId);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("MA 预灌项选取", () => {
  it("order：取当前曲之后 N 首", () => {
    expect(pick({ currentIndex: 0 })).toEqual(["b", "c", "d"]);
    expect(pick({ currentIndex: 1 })).toEqual(["c", "d"]);
  });

  it("order：当前是最后一首 ⇒ 空", () => {
    expect(pick({ currentIndex: 3 })).toEqual([]);
  });

  it("all（列表循环）：到队尾绕回队首", () => {
    expect(pick({ playMode: "all", currentIndex: 2 })).toEqual(["d", "a", "b"]);
  });

  it("all：绕回时按 songId 去重，不把当前曲当垫底", () => {
    // items = [a,b]，当前 a：k=1→b；k=2→a(当前曲，去重跳过)
    expect(pick({ playMode: "all", currentIndex: 0, items: items(["a", "b"]) })).toEqual(["b"]);
  });

  it("shuffle：沿已就绪的序列取（order=[2,0,3,1]，当前在序列头）", () => {
    expect(
      pick({
        playMode: "shuffle",
        currentIndex: 2,
        shuffleOrder: [2, 0, 3, 1],
        shufflePos: 0,
        shuffleLen: 4,
      }),
    ).toEqual(["a", "d", "b"]);
  });

  it("shuffle：序列未就绪（空 / 超长 / pos<0）⇒ 空（退回冷路径）", () => {
    expect(pick({ playMode: "shuffle", currentIndex: 2, shuffleOrder: [], shufflePos: 0, shuffleLen: 4 })).toEqual([]);
    expect(pick({ playMode: "shuffle", currentIndex: 2, shuffleOrder: [2, 0, 3, 1, 5], shufflePos: 0, shuffleLen: 4 })).toEqual([]);
    expect(pick({ playMode: "shuffle", currentIndex: 2, shuffleOrder: [2, 0, 3, 1], shufflePos: -1, shuffleLen: 4 })).toEqual([]);
  });

  it("shuffle：同组多源去重后的子集序列合法,沿子集取", () => {
    expect(pick({ playMode: "shuffle", currentIndex: 2, shuffleOrder: [2, 0], shufflePos: 0, shuffleLen: 4 })).toEqual(["a"]);
  });

  it("shuffle：序列走到尾 ⇒ 空（下一轮要重洗，预判不可靠）", () => {
    expect(
      pick({ playMode: "shuffle", currentIndex: 1, shuffleOrder: [2, 0, 3, 1], shufflePos: 3, shuffleLen: 4 }),
    ).toEqual([]);
  });

  it("one（单曲循环）⇒ 空", () => {
    expect(pick({ playMode: "one", currentIndex: 0 })).toEqual([]);
  });

  it("MF_MA_PRELOAD_N=0 ⇒ 关闭", () => {
    vi.stubEnv("MF_MA_PRELOAD_N", "0");
    expect(pick({ currentIndex: 0 })).toEqual([]);
  });

  it("MF_MA_PRELOAD_N=2 ⇒ 只取 2 首", () => {
    vi.stubEnv("MF_MA_PRELOAD_N", "2");
    expect(pick({ currentIndex: 0 })).toEqual(["b", "c"]);
  });
});
