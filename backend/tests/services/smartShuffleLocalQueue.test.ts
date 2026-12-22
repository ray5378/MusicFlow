// 阶段 5:本机队列(local_queues)洗牌接入智能随机门面 + 序列持久化/重启恢复 + queueRev。
// 首 import 重定向 DATA_DIR 到隔离目录,避免污染真实库。
import "../plugins/_env.js";

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { db, initDatabase, sqlite } from "../../src/db/index.js";
import { localQueues, users } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";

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

// 预探测调度器 mock:避免真实网络探测副作用。
vi.mock("../../src/services/player/preProbeScheduler.js", () => ({
  getPreProbeScheduler: () => new Proxy({} as Record<string, unknown>, {
    get: (_t, prop: string) => () => undefined,
  }),
}));

import { getPeerManager } from "../../src/services/peer.js";

const pm = getPeerManager();

function items(n: number): any[] {
  return Array.from({ length: n }, (_, i) => ({
    songId: `ls${i}`, title: `歌${i}`, artist: `手${i}`, mime: "audio/mpeg", entryKey: `q:ls${i}#${i}`,
  }));
}

let seq = 0;
function uniq(prefix: string): string {
  seq++;
  return `local:${prefix}-${Date.now()}-${seq}`;
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  if (!db.select().from(users).where(eq(users.id, "lq-user")).get()) {
    sqlite.prepare("INSERT INTO users (id, username, password, salt, subsonic_salt) VALUES (?, ?, ?, ?, ?)")
      .run("lq-user", "lquser", "", "s", "ss");
  }
});

beforeEach(() => {
  H.calls.length = 0;
  H.buildOrder = null;
});

afterEach(() => {
  pm.removeAllListeners();
});

describe("阶段5:本机队列智能随机 + shuffle 持久化", () => {
  it("有歌单来源+归属用户 → buildOrder 按 entryKey 重排,锚点钉头", () => {
    const peerId = uniq("smart");
    H.buildOrder = (input: any) => ({
      order: [input.anchorEntryKey, "q:ls2#2", "q:ls0#0", "q:ls1#1"],
      startPos: 0, windowDays: 7, headCount: 4, tailCount: 0,
      anchorEntryKey: input.anchorEntryKey,
    });
    pm.localPlayFrom(peerId, "lq-user", items(4), 1, undefined, "pl-smart");
    pm.localSetPlayMode(peerId, "shuffle" as any);
    const snap = pm.getQueueSnapshot(peerId);
    expect(H.calls.length).toBeGreaterThan(0);
    const input = H.calls[0];
    expect(input.userId).toBe("lq-user");
    expect(input.playlistId).toBe("pl-smart");
    expect(input.mode).toBe("anchor");
    // 锚点(当前曲 index=1 → q:ls1#1)被 unshift 到 idxs 头,作为首项传给 buildOrder。
    expect(input.items[0].entryKey).toBe("q:ls1#1");
    expect(input.anchorEntryKey).toBe("q:ls1#1");
    // buildOrder 返回 order[0]=锚点 → 映射回原下标 1 钉在序列头。
    expect(snap!.shuffleOrder![0]).toBe(1);
    expect(snap!.shufflePos).toBe(0);
  });

  it("歌单来源落库 + shuffle 序/游标/长度持久化到 local_queues", () => {
    const peerId = uniq("persist");
    pm.localPlayFrom(peerId, "lq-user", items(5), 0, undefined, "pl-persist");
    pm.localSetPlayMode(peerId, "shuffle" as any);
    pm.getQueueSnapshot(peerId);
    const row = db.select().from(localQueues).where(eq(localQueues.peerId, peerId)).get();
    expect(row!.sourcePlaylistId).toBe("pl-persist");
    expect(row!.shuffleLen).toBe(5);
    const order = JSON.parse(row!.shuffleOrderJson || "[]");
    expect(order.length).toBe(5);
    expect(new Set(order).size).toBe(5);
  });

  it("插件停用(buildOrder 返回 null) → 回退普通随机,不崩", () => {
    const peerId = uniq("off");
    H.buildOrder = () => null;
    pm.localPlayFrom(peerId, "lq-user", items(4), 0, undefined, "pl-off");
    pm.localSetPlayMode(peerId, "shuffle" as any);
    const snap = pm.getQueueSnapshot(peerId);
    expect(snap!.shuffleOrder!.length).toBe(4);
    expect(new Set(snap!.shuffleOrder!).size).toBe(4);
  });

  it("buildOrder 抛异常 → 回退普通随机,不阻塞播放", () => {
    const peerId = uniq("throw");
    H.buildOrder = () => { throw new Error("算法炸了"); };
    pm.localPlayFrom(peerId, "lq-user", items(4), 0, undefined, "pl-throw");
    pm.localSetPlayMode(peerId, "shuffle" as any);
    const snap = pm.getQueueSnapshot(peerId);
    expect(snap!.shuffleOrder!.length).toBe(4);
  });

  it("重启恢复:内存序列丢失后从 DB 恢复原序列,不重建", () => {
    const peerId = uniq("restart");
    pm.localPlayFrom(peerId, "lq-user", items(5), 0, undefined, "pl-restart");
    pm.localSetPlayMode(peerId, "shuffle" as any);
    const before = pm.getQueueSnapshot(peerId)!.shuffleOrder!;
    // 模拟进程重启:清掉内存账本,但保留 DB 行。
    (pm as any).localShuffle.delete(peerId);
    H.calls.length = 0;
    const after = pm.getQueueSnapshot(peerId)!.shuffleOrder!;
    expect(after).toEqual(before);
    // 从 DB 恢复不再调 buildOrder。
    expect(H.calls.length).toBe(0);
  });

  it("增量操作递增 queueRev:增删/拖拽/重洗各自 +1", () => {
    const peerId = uniq("rev");
    pm.localPlayFrom(peerId, "lq-user", items(4), 0);
    const rev0 = Number(db.select().from(localQueues).where(eq(localQueues.peerId, peerId)).get()!.queueRev);
    expect(rev0).toBe(1); // 整队替换为版本 1
    pm.localEnqueue(peerId, "lq-user", [items(1)[0]]);
    const rev1 = Number(db.select().from(localQueues).where(eq(localQueues.peerId, peerId)).get()!.queueRev);
    expect(rev1).toBe(rev0 + 1);
    pm.localReorder(peerId, 0, 2);
    const rev2 = Number(db.select().from(localQueues).where(eq(localQueues.peerId, peerId)).get()!.queueRev);
    expect(rev2).toBe(rev1 + 1);
    pm.localRemoveAt(peerId, 0);
    const rev3 = Number(db.select().from(localQueues).where(eq(localQueues.peerId, peerId)).get()!.queueRev);
    expect(rev3).toBe(rev2 + 1);
  });

  it("非歌单来源(单曲点播) → 不调 buildOrder,回退普通随机", () => {
    const peerId = uniq("nop");
    pm.localPlayFrom(peerId, "lq-user", items(4), 0); // 无 sourcePlaylistId
    pm.localSetPlayMode(peerId, "shuffle" as any);
    pm.getQueueSnapshot(peerId);
    expect(H.calls.length).toBe(0);
  });
});

// 阶段 5 / line 519:本机队列 shuffle 增量维护(删/加/跳/拖,不整体重算)。
describe("本机队列 shuffle 增量维护", () => {
  // 用真实 buildOrder 固定返回一条已知序列 [s0,s2,s1,s3],便于验证增量映射。
  const seed = (peerId: string, n = 4) => {
    H.buildOrder = (input: any) => {
      const keys = input.items.map((it: any) => it.entryKey);
      const orderKeys = [keys[0], keys[2], keys[1], keys[3]].filter(Boolean);
      return { order: orderKeys, startPos: 0, windowDays: 7, headCount: n, tailCount: 0 };
    };
    const it = items(n);
    pm.localPlayFrom(peerId, "lq-user", it, 0, undefined, "pl-inc");
    pm.localSetPlayMode(peerId, "shuffle" as any);
    return pm.getQueueSnapshot(peerId)!;
  };

  it("删歌:按 entryKey 移除并重映射,剩余序列合法且不整体重算", () => {
    const peerId = uniq("inc-rm");
    seed(peerId);
    const before = pm.getQueueSnapshot(peerId)!.shuffleOrder!;
    H.calls.length = 0;
    pm.localRemoveAt(peerId, 0); // 删 q:ls0#0
    const after = pm.getQueueSnapshot(peerId)!;
    const order = after.shuffleOrder!;
    expect(order).toHaveLength(3);
    expect(new Set(order).size).toBe(3);
    expect(order.every((v) => Number.isInteger(v) && v >= 0 && v < 3)).toBe(true);
    // 增量维护不重调 buildOrder。
    expect(H.calls.length).toBe(0);
    expect(before).not.toEqual(order);
  });

  it("加歌(shuffle):新下标插游标后,既有下标不漂移,不整体重算", () => {
    const peerId = uniq("inc-add");
    seed(peerId);
    H.calls.length = 0;
    const extra = items(5).slice(4); // q:ls4#4
    pm.localEnqueue(peerId, "lq-user", extra);
    const snap = pm.getQueueSnapshot(peerId)!;
    const order = snap.shuffleOrder!;
    expect(order).toHaveLength(5);
    expect(order).toContain(4);
    expect(H.calls.length).toBe(0);
  });

  it("跳播(localSetIndex):只定位 shufflePos,序列不变", () => {
    const peerId = uniq("inc-jump");
    const snap = seed(peerId);
    const before = snap.shuffleOrder!;
    pm.localSetIndex(peerId, 2);
    const after = pm.getQueueSnapshot(peerId)!;
    expect(after.shuffleOrder).toEqual(before);
    expect(after.shufflePos).toBe(before.indexOf(2));
  });

  it("顺序→随机切回:按当前曲锚定重算,不复用旧序列/旧游标(重启后仍一致)", () => {
    const peerId = uniq("modeswitch");
    pm.localPlayFrom(peerId, "lq-user", items(5), 0);
    pm.localSetPlayMode(peerId, "shuffle" as any);
    pm.localSetPlayMode(peerId, "order" as any);
    const row0 = db.select().from(localQueues).where(eq(localQueues.peerId, peerId)).get()!;
    expect(row0.shuffleOrderJson).toBeNull();
    pm.localSetIndex(peerId, 3);
    pm.localSetPlayMode(peerId, "shuffle" as any);
    const snap = pm.getQueueSnapshot(peerId)!;
    expect(snap.shuffleOrder![0]).toBe(3);
    expect(snap.shufflePos).toBe(0);
    // 模拟重启:内存序列清空后从 DB 恢复的仍是新锚定序列。
    (pm as any).localShuffle.delete(peerId);
    const snap2 = pm.getQueueSnapshot(peerId)!;
    expect(snap2.shuffleOrder![0]).toBe(3);
  });

  it("拖拽:只重排剩余未播段,游标与已播不动,不整体重算", () => {
    const peerId = uniq("inc-move");
    seed(peerId);
    const before = pm.getQueueSnapshot(peerId)!;
    const beforeOrder = before.shuffleOrder!;
    const oldPos = before.shufflePos!;
    // 已播段(序列头..游标)的条目身份按拖拽前的 items 解析。
    const headKeys = beforeOrder.slice(0, oldPos + 1).map((i) => before.items[i].songId);
    H.calls.length = 0;
    pm.localReorder(peerId, 0, 3);
    const after = pm.getQueueSnapshot(peerId)!;
    const order = after.shuffleOrder!;
    // 序列长度/去重合法。
    expect(order).toHaveLength(4);
    expect(new Set(order).size).toBe(4);
    // 已播段(序列头..游标)的歌曲身份保持原顺序不变(下标因 items 重排会变,身份不变)。
    expect(order.slice(0, headKeys.length).map((i) => after.items[i].songId)).toEqual(headKeys);
    expect(H.calls.length).toBe(0);
  });
});

// ==================== 阶段 0 / line 429:本机队列 entryKey 条目协议 ====================
describe("阶段0 entryKey 协议:本机队列条目 key 随 items_json 持久化 + 序列存 key 列表", () => {
  it("localPlayFrom 为缺省条目补发 entryKey;重复曲目按条目区分", () => {
    const peerId = uniq("ek");
    pm.localPlayFrom(peerId, "lq-user", [
      { songId: "s1", title: "a", mime: "audio/mpeg" },
      { songId: "s1", title: "b", mime: "audio/mpeg" },
      { songId: "s2", title: "c", mime: "audio/mpeg" },
    ] as any, 0);
    pm.localSetPlayMode(peerId, "shuffle" as any);
    const snap = pm.getQueueSnapshot(peerId)!;
    const keys = snap.items.map((i: any) => i.entryKey);
    expect(keys.every((k: any) => typeof k === "string" && k.length > 0)).toBe(true);
    expect(new Set(keys).size).toBe(3);
    const row = db.select().from(localQueues).where(eq(localQueues.peerId, peerId)).get()!;
    const items = JSON.parse(row.itemsJson || "[]");
    expect(items.map((i: any) => i.entryKey)).toEqual(keys);
  });

  it("shuffle_order_json 存 entryKey 列表;清内存后按 key 列表还原同一序列", () => {
    const peerId = uniq("ekres");
    pm.localPlayFrom(peerId, "lq-user", items(4), 0);
    pm.localSetPlayMode(peerId, "shuffle" as any);
    const snap = pm.getQueueSnapshot(peerId)!;
    const row = db.select().from(localQueues).where(eq(localQueues.peerId, peerId)).get()!;
    const orderKeys = JSON.parse(row.shuffleOrderJson || "[]");
    expect(orderKeys).toHaveLength(4);
    expect(orderKeys.every((k: any) => typeof k === "string")).toBe(true);
    const keys = snap.items.map((i: any) => i.entryKey);
    expect(orderKeys).toEqual(snap.shuffleOrder!.map((i) => keys[i]));
    // 模拟重启:清掉内存态 shuffle,从 DB key 列还原 → 与原序列一致
    (pm as any).localShuffle.delete(peerId);
    const snap2 = pm.getQueueSnapshot(peerId)!;
    expect(snap2.shuffleOrder).toEqual(snap.shuffleOrder);
  });

  it("兼容旧版:shuffle_order_json 为数字下标数组仍可恢复", () => {
    const peerId = uniq("ekleg");
    pm.localPlayFrom(peerId, "lq-user", items(3), 0);
    pm.localSetPlayMode(peerId, "shuffle" as any);
    pm.getQueueSnapshot(peerId);
    sqlite.prepare("UPDATE local_queues SET shuffle_order_json=?, shuffle_pos=0, shuffle_len=3 WHERE peer_id=?")
      .run(JSON.stringify([2, 0, 1]), peerId);
    (pm as any).localShuffle.delete(peerId);
    const snap = pm.getQueueSnapshot(peerId)!;
    expect(snap.shuffleOrder).toEqual([2, 0, 1]);
  });
});
