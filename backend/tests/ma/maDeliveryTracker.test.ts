// MA 未消费投放清理:MF 推给 MA 的曲目若在队列里一直没被消费(没成为当前/没被越过),
// 30 分钟后逐项删除 —— 只删 MF 自己投放且仍在未消费区的项,不动当前曲/已播历史/用户项。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MA_UNCONSUMED_DEFAULT_TTL_MS,
  clearMaDeliveries,
  recordMaDeliveries,
  resetMaDeliveryTrackerForTest,
  snapshotMaDeliveries,
  sweepMaUnconsumedDeliveries,
} from "../../src/services/ma/deliveryTracker.js";

type QueueItem = {
  index: number;
  queue_item_id: string;
  media_item?: Record<string, unknown>;
  streamdetails?: Record<string, unknown>;
};

function fakeClient(opts: {
  queue?: Record<string, unknown> | null;
  items?: QueueItem[];
  deleteThrows?: boolean;
  getThrows?: boolean;
}) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const command = vi.fn(async (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    if (name === "player_queues/get") {
      if (opts.getThrows) throw new Error("MA down");
      return opts.queue ?? null;
    }
    if (name === "player_queues/items") {
      const list = opts.items ?? [];
      const offset = Number(args.offset ?? 0);
      const limit = Number(args.limit ?? 500);
      return list.slice(offset, offset + limit);
    }
    if (name === "player_queues/delete_item") {
      if (opts.deleteThrows) throw new Error("delete failed");
      return undefined;
    }
    return undefined;
  });
  return { command, calls };
}

const T0 = new Date("2026-12-18T22:00:00+08:00").getTime();
const MIN = 60_000;

beforeEach(() => {
  resetMaDeliveryTrackerForTest();
});

afterEach(() => {
  resetMaDeliveryTrackerForTest();
});

describe("recordMaDeliveries / snapshot", () => {
  it("按 queueId 记账;同曲重复投放刷新投放时间", () => {
    recordMaDeliveries("q1", [{ songId: "s1", keys: ["s1", "opensubsonic--x://track/s1"] }], T0);
    expect(snapshotMaDeliveries()).toEqual([
      { queueId: "q1", songId: "s1", keys: ["s1", "opensubsonic--x://track/s1"], deliveredAt: T0 },
    ]);
    recordMaDeliveries("q1", [{ songId: "s1", keys: ["s1", "opensubsonic--x://track/s1"] }], T0 + 5 * MIN);
    expect(snapshotMaDeliveries()[0].deliveredAt).toBe(T0 + 5 * MIN);
    expect(snapshotMaDeliveries()).toHaveLength(1);
  });

  it("clearMaDeliveries 支持按队列清或全清", () => {
    recordMaDeliveries("q1", [{ songId: "s1", keys: ["s1"] }], T0);
    recordMaDeliveries("q2", [{ songId: "s2", keys: ["s2"] }], T0);
    clearMaDeliveries("q1");
    expect(snapshotMaDeliveries().map((x) => x.queueId)).toEqual(["q2"]);
    clearMaDeliveries();
    expect(snapshotMaDeliveries()).toEqual([]);
  });
});

describe("sweepMaUnconsumedDeliveries", () => {
  it("未满 30 分钟不删;满 30 分钟后逐项删未消费项,当前/已播项标消费不删", async () => {
    recordMaDeliveries("q1", [{ songId: "song-cur", keys: ["song-cur"] }], T0);
    recordMaDeliveries("q1", [{ songId: "song-tail", keys: ["song-tail", "opensubsonic--x://track/song-tail"] }], T0);
    const items: QueueItem[] = [
      { index: 0, queue_item_id: "i0", media_item: { item_id: "song-old" } },
      { index: 1, queue_item_id: "i1", media_item: { item_id: "song-cur", uri: "opensubsonic--x://track/song-cur" } },
      { index: 2, queue_item_id: "i2", media_item: { item_id: "song-tail", uri: "opensubsonic--x://track/song-tail" } },
    ];
    const queue = { queue_id: "q1", items: 3, current_index: 1, index_in_buffer: 1, state: "paused" };

    const c1 = fakeClient({ queue, items });
    const s1 = await sweepMaUnconsumedDeliveries(c1, { now: T0 + 29 * MIN });
    expect(s1).toMatchObject({ deleted: 0, consumed: 1 });
    expect(c1.calls.filter((c) => c.name === "player_queues/delete_item")).toHaveLength(0);
    expect(snapshotMaDeliveries().map((x) => x.songId)).toEqual(["song-tail"]);

    const c2 = fakeClient({ queue, items });
    const s2 = await sweepMaUnconsumedDeliveries(c2, { now: T0 + 31 * MIN });
    expect(s2).toMatchObject({ deleted: 1, consumed: 0 });
    const deletes = c2.calls.filter((c) => c.name === "player_queues/delete_item");
    expect(deletes).toHaveLength(1);
    expect(deletes[0].args).toEqual({ queue_id: "q1", item_id_or_index: "i2" });
    expect(snapshotMaDeliveries()).toEqual([]);
  });

  it("同一首歌同时存在已播旧项与队尾未消费新项 → 只删队尾那项", async () => {
    recordMaDeliveries("q1", [{ songId: "dup", keys: ["dup"] }], T0);
    const items: QueueItem[] = [
      { index: 0, queue_item_id: "old", media_item: { item_id: "dup" } },
      { index: 5, queue_item_id: "new", media_item: { item_id: "dup" } },
    ];
    const c = fakeClient({
      queue: { queue_id: "q1", items: 6, current_index: 3, index_in_buffer: 3, state: "playing" },
      items,
    });
    const s = await sweepMaUnconsumedDeliveries(c, { now: T0 + 60 * MIN });
    expect(s.deleted).toBe(1);
    expect(c.calls.filter((x) => x.name === "player_queues/delete_item")[0].args).toEqual({
      queue_id: "q1",
      item_id_or_index: "new",
    });
  });

  it("builtin URL 投放:media_item.item_id 带 builtin://track/ 前缀也能匹配", async () => {
    const uri = "http://mf.local:46400/rest/membuf/tok123?musicflow_dlna_mime=audio%2Fflac";
    recordMaDeliveries("q1", [{ songId: "s1", keys: [uri, "s1"] }], T0);
    const items: QueueItem[] = [
      { index: 0, queue_item_id: "c0", media_item: { item_id: "other" } },
      { index: 1, queue_item_id: "t1", media_item: { item_id: `builtin://track/${uri}` } },
    ];
    const c = fakeClient({
      queue: { queue_id: "q1", items: 2, current_index: 0, index_in_buffer: 0, state: "playing" },
      items,
    });
    const s = await sweepMaUnconsumedDeliveries(c, { now: T0 + 31 * MIN });
    expect(s.deleted).toBe(1);
    expect(c.calls.filter((x) => x.name === "player_queues/delete_item")[0].args).toEqual({
      queue_id: "q1",
      item_id_or_index: "t1",
    });
  });

  it("投放项已不在 MA 队列(被 replace_next 顶掉/清队) → 直接清账本,不发 delete", async () => {
    recordMaDeliveries("q1", [{ songId: "gone", keys: ["gone"] }], T0);
    const c = fakeClient({
      queue: { queue_id: "q1", items: 1, current_index: 0, index_in_buffer: 0, state: "idle" },
      items: [{ index: 0, queue_item_id: "x", media_item: { item_id: "other" } }],
    });
    const s = await sweepMaUnconsumedDeliveries(c, { now: T0 + 31 * MIN });
    expect(s).toMatchObject({ deleted: 0, stale: 1 });
    expect(c.calls.some((x) => x.name === "player_queues/delete_item")).toBe(false);
    expect(snapshotMaDeliveries()).toEqual([]);
  });

  it("delete_item 抛错 → 条目保留,下次 sweep 可重试", async () => {
    recordMaDeliveries("q1", [{ songId: "tail", keys: ["tail"] }], T0);
    const queue = { queue_id: "q1", items: 1, current_index: 0, index_in_buffer: 0, state: "paused" };
    // 注意:entries 若全在未消费区且 delete 抛错,账本保留
    const items: QueueItem[] = [
      { index: 0, queue_item_id: "cur", media_item: { item_id: "cur" } },
      { index: 1, queue_item_id: "tail1", media_item: { item_id: "tail" } },
    ];
    const bad = fakeClient({ queue: { ...queue, items: 2 }, items, deleteThrows: true });
    const s1 = await sweepMaUnconsumedDeliveries(bad, { now: T0 + 31 * MIN });
    expect(s1.errors).toBe(1);
    expect(s1.deleted).toBe(0);
    expect(snapshotMaDeliveries()).toHaveLength(1);

    const ok = fakeClient({ queue: { ...queue, items: 2 }, items });
    const s2 = await sweepMaUnconsumedDeliveries(ok, { now: T0 + 32 * MIN });
    expect(s2.deleted).toBe(1);
    expect(snapshotMaDeliveries()).toEqual([]);
  });

  it("MA 队列已不存在(player_queues/get 返回 null) → 清掉该队列账本,不报错", async () => {
    recordMaDeliveries("q-gone", [{ songId: "s1", keys: ["s1"] }], T0);
    const c = fakeClient({ queue: null, items: [] });
    const s = await sweepMaUnconsumedDeliveries(c, { now: T0 + 31 * MIN });
    expect(s.deleted).toBe(0);
    expect(s.errors).toBe(0);
    expect(snapshotMaDeliveries()).toEqual([]);
  });

  it("MA 读队列报错 → 账本保留、不盲删", async () => {
    recordMaDeliveries("q1", [{ songId: "s1", keys: ["s1"] }], T0);
    const c = fakeClient({ getThrows: true, items: [] });
    const s = await sweepMaUnconsumedDeliveries(c, { now: T0 + 31 * MIN });
    expect(s.errors).toBe(1);
    expect(c.calls.some((x) => x.name === "player_queues/delete_item")).toBe(false);
    expect(snapshotMaDeliveries()).toHaveLength(1);
  });

  it("TTL=0 关闭自动删除(仍做消费/失效清账本)", async () => {
    recordMaDeliveries("q1", [{ songId: "tail", keys: ["tail"] }], T0);
    const c = fakeClient({
      queue: { queue_id: "q1", items: 2, current_index: 0, index_in_buffer: 0, state: "playing" },
      items: [
        { index: 0, queue_item_id: "cur", media_item: { item_id: "cur" } },
        { index: 1, queue_item_id: "tail1", media_item: { item_id: "tail" } },
      ],
    });
    const s = await sweepMaUnconsumedDeliveries(c, { now: T0 + 5 * 60 * MIN, ttlMs: 0 });
    expect(s.deleted).toBe(0);
    expect(c.calls.some((x) => x.name === "player_queues/delete_item")).toBe(false);
    expect(snapshotMaDeliveries()).toHaveLength(1);
  });

  it("默认 TTL 常量 = 30 分钟", () => {
    expect(MA_UNCONSUMED_DEFAULT_TTL_MS).toBe(30 * 60_000);
  });
});
