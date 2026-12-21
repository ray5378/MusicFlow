import { describe, it, expect, vi, beforeEach, beforeAll } from "vitest";

// 共享句柄:mock 提升在 import 之前。
const H = vi.hoisted(() => ({
  buildOrder: null as any,
  calls: [] as any[],
}));

// 智能随机门面 mock:可控返回 order / null(停用) / throw(异常)。
vi.mock("../../src/services/pluginAccess.js", () => ({
  smartShuffleApi: () => ({
    buildOrder: (...a: any[]) => { H.calls.push(a[0]); return H.buildOrder ? H.buildOrder(...a) : null; },
  }),
}));

vi.mock(import("../../src/services/source/bufferedFetch.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, releaseSongMemStreams: vi.fn() };
});
vi.mock(import("../../src/services/plugin/core/preProbe.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, preProbeActive: () => false, readPreProbeConfig: () => ({ enabled: false, lookaheadSongs: 3 }) };
});

import { QueueController } from "../../src/services/player/QueueController.js";
import { sqlite } from "../../src/db/index.js";

beforeAll(() => {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS device_queues (
      device_id TEXT PRIMARY KEY, items_json TEXT NOT NULL DEFAULT '[]',
      current_index INTEGER NOT NULL DEFAULT -1, play_mode TEXT NOT NULL DEFAULT 'order',
      is_active INTEGER NOT NULL DEFAULT 0,
      owner_user_id TEXT, source_playlist_id TEXT, shuffle_order_json TEXT,
      shuffle_pos INTEGER NOT NULL DEFAULT 0, shuffle_len INTEGER NOT NULL DEFAULT 0,
      queue_rev INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
  `);
});
beforeEach(() => {
  H.calls.length = 0;
  H.buildOrder = null;
  sqlite.prepare("DELETE FROM device_queues").run();
});

function items(n: number): any[] {
  return Array.from({ length: n }, (_, i) => ({
    songId: `s${i}`, title: `歌${i}`, artist: `手${i}`, mime: "audio/mpeg", entryKey: `q:s${i}#${i}`,
  }));
}

describe("阶段5:队列随机播放接入智能随机", () => {
  it("有歌单上下文+归属用户 → 用 buildOrder 的 order(entryKey) 重排,锚点钉头", () => {
    const c = new QueueController();
    const its = items(4);
    H.buildOrder = () => ({ order: ["q:s3#3", "q:s0#0", "q:s2#2", "q:s1#1"], startPos: 0, windowDays: 7, headCount: 4, tailCount: 0, anchorEntryKey: "q:s3#3" });
    // startIndex=0 → currentIndex=0,keepCurrent=true → 锚点是 item0 的 key
    H.buildOrder = (input: any) => ({ order: [input.anchorEntryKey, "q:s1#1", "q:s2#2", "q:s3#3"], startPos: 0, windowDays: 7, headCount: 4, tailCount: 0, anchorEntryKey: input.anchorEntryKey });
    c.setQueue("d1", its, 0, "http://x", "playlist:pl-mix", "u1");
    expect(H.calls.length).toBeGreaterThanOrEqual(1);
    const input = H.calls[0];
    expect(input.userId).toBe("u1");
    expect(input.playlistId).toBe("pl-mix");
    expect(input.mode).toBe("anchor");
    expect(input.anchorEntryKey).toBe("q:s0#0");
    const snap = c.snapshot("d1") as any;
    // shuffleOrder 是 index 序列,首项应为锚点 item0(index 0)
    expect(snap.shuffleOrder[0]).toBe(0);
  });

  it("无歌单上下文(单曲点播) → 不调 buildOrder,回退普通随机", () => {
    const c = new QueueController();
    c.setQueue("d2", items(5), 0, "http://x");
    expect(H.calls.length).toBe(0);
    const snap = c.snapshot("d2") as any;
    expect(snap.shuffleOrder).toHaveLength(5);
    expect(new Set(snap.shuffleOrder).size).toBe(5); // 一轮不重复
  });

  it("插件停用(buildOrder 返回 null) → 回退普通随机,不崩", () => {
    const c = new QueueController();
    H.buildOrder = () => null;
    c.setQueue("d3", items(5), 0, "http://x", "playlist:pl-mix", "u1");
    expect(H.calls.length).toBeGreaterThanOrEqual(1);
    const snap = c.snapshot("d3") as any;
    expect(snap.shuffleOrder).toHaveLength(5);
    expect(new Set(snap.shuffleOrder).size).toBe(5);
  });

  it("buildOrder 抛异常 → 回退普通随机,不阻塞播放", () => {
    const c = new QueueController();
    H.buildOrder = () => { throw new Error("算法炸了"); };
    c.setQueue("d4", items(5), 0, "http://x", "playlist:pl-mix", "u1");
    const snap = c.snapshot("d4") as any;
    expect(snap.shuffleOrder).toHaveLength(5);
    expect(new Set(snap.shuffleOrder).size).toBe(5);
  });

  it("持久化:shuffleOrder/queueRev/来源/归属写入 DB,重启 loadFromDb 恢复", () => {
    const c = new QueueController();
    c.setQueue("d5", items(4), 0, "http://x", "playlist:pl-mix", "u1");
    const row = sqlite.prepare("SELECT * FROM device_queues WHERE device_id='d5'").get() as any;
    expect(row.owner_user_id).toBe("u1");
    expect(row.source_playlist_id).toBe("pl-mix");
    expect(row.shuffle_order_json).toBeTruthy();
    expect(JSON.parse(row.shuffle_order_json)).toHaveLength(4);
    const c2 = new QueueController();
    c2.loadFromDb();
    const snap = c2.snapshot("d5") as any;
    expect(snap.shuffleOrder).toHaveLength(4);
    expect(c2.getContentContext("d5")).toBe("playlist:pl-mix");
    expect(c2.getOwnerUserId("d5")).toBe("u1");
  });
});

// ==================== 阶段 0 / line 429:entryKey 条目协议 ====================
describe("阶段0 entryKey 协议:条目稳定 key + shuffle_order_json 存 key 列表", () => {
  it("setQueue 为缺省条目补发 entryKey 并随 items_json 持久化;重复曲目按条目区分", () => {
    const c = new QueueController();
    c.setQueue("d6", [
      { songId: "s1", title: "a", mime: "audio/mpeg" },
      { songId: "s1", title: "b", mime: "audio/mpeg" },
      { songId: "s2", title: "c", mime: "audio/mpeg" },
    ] as any, 0, "http://x", "playlist:pl-mix", "u1");
    const snap = c.snapshot("d6") as any;
    const keys = snap.items.map((i: any) => i.entryKey);
    expect(keys.every((k: any) => typeof k === "string" && k.length > 0)).toBe(true);
    expect(new Set(keys).size).toBe(3); // 同 songId 重复曲目各自独立 key
    const row = sqlite.prepare("SELECT * FROM device_queues WHERE device_id='d6'").get() as any;
    const items = JSON.parse(row.items_json);
    expect(items.map((i: any) => i.entryKey)).toEqual(keys);
  });

  it("shuffle_order_json 存 entryKey 列表(非数字下标)", () => {
    const c = new QueueController();
    c.setQueue("d7", items(4), 0, "http://x", "playlist:pl-mix", "u1");
    const snap = c.snapshot("d7") as any;
    const row = sqlite.prepare("SELECT * FROM device_queues WHERE device_id='d7'").get() as any;
    const orderKeys = JSON.parse(row.shuffle_order_json);
    expect(orderKeys).toHaveLength(4);
    expect(orderKeys.every((k: any) => typeof k === "string")).toBe(true);
    const keys = snap.items.map((i: any) => i.entryKey);
    expect(orderKeys).toEqual(snap.shuffleOrder.map((i: number) => keys[i]));
  });

  it("loadFromDb 按 entryKey 列表还原序列(重复曲目按 key 精确区分)", () => {
    const c = new QueueController();
    c.setQueue("d8", [
      { songId: "s1", title: "a", mime: "audio/mpeg" },
      { songId: "s1", title: "b", mime: "audio/mpeg" },
      { songId: "s2", title: "c", mime: "audio/mpeg" },
    ] as any, 0, "http://x", "playlist:pl-mix", "u1");
    const snap = c.snapshot("d8") as any;
    const c2 = new QueueController();
    c2.loadFromDb();
    const snap2 = c2.snapshot("d8") as any;
    expect(snap2.shuffleOrder).toEqual(snap.shuffleOrder);
    expect(snap2.items.map((i: any) => i.entryKey)).toEqual(snap.items.map((i: any) => i.entryKey));
  });

  it("兼容旧版:shuffle_order_json 为数字下标数组仍可恢复,并迁移为 key 列表", () => {
    sqlite.prepare(
      "INSERT INTO device_queues (device_id, items_json, current_index, play_mode, is_active, shuffle_order_json, shuffle_pos, shuffle_len) VALUES (?,?,?,?,?,?,?,?)",
    ).run("d9", JSON.stringify([{ songId: "s1", title: "a" }, { songId: "s2", title: "b" }, { songId: "s3", title: "c" }]),
      0, "shuffle", 1, JSON.stringify([2, 0, 1]), 0, 3);
    const c = new QueueController();
    c.loadFromDb();
    const snap = c.snapshot("d9") as any;
    expect(snap.shuffleOrder).toEqual([2, 0, 1]);
    // 老行补发 entryKey 并迁移:items_json 带 key、序列落库为 key 列表
    const row = sqlite.prepare("SELECT * FROM device_queues WHERE device_id='d9'").get() as any;
    const items = JSON.parse(row.items_json);
    expect(items.every((i: any) => typeof i.entryKey === "string" && i.entryKey)).toBe(true);
    const orderKeys = JSON.parse(row.shuffle_order_json);
    expect(orderKeys.every((k: any) => typeof k === "string")).toBe(true);
    expect(orderKeys).toEqual(snap.shuffleOrder.map((i: number) => items[i].entryKey));
  });
});
