// 本机实例「播放状态上报」账本(2026-09-15)。
//
// 背景:本机播放的传输状态权威在客户端本地播放器,服务端只有队列元数据。当**别的**
// 播放端(网页 / HA / 另一台客户端)切成遥控这台本机实例时,它靠轮询
// `GET /v1/peers/:peerId/status` 镜像进度条与播放按钮 —— 没有这份上报,对端只能读到
// 队列快照,进度条恒为 0、按钮恒显示「未播放」。
//
// 本文件锁住这份内存账本的语义:字段级合并、音量夹取、非 local 拒绝、TTL 过期。
//
// MUST be the first import: redirects DATA_DIR to an isolated temp dir.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { db, initDatabase, sqlite } from "../../src/db/index.js";
import { users, localQueues } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { getPeerManager } from "../../src/services/peer.js";
import {
  resetDrainPreheatForTest,
  setDrainPreheatExecutorForTest,
} from "../../src/services/player/drainPreheat.js";
import { prefetchBucketsForTest, resetPrefetchForTest } from "../../src/services/source/prefetchCache.js";

const SELF = "local:u1:app-bbb";

beforeAll(() => {
  initDatabase();
  if (!db.select().from(users).where(eq(users.id, "u1")).get()) {
    sqlite
      .prepare("INSERT INTO users (id, username, password, salt, subsonic_salt) VALUES (?, ?, ?, ?, ?)")
      .run("u1", "drain-user", "", "s", "ss");
  }
});

beforeEach(() => {
  resetDrainPreheatForTest();
  resetPrefetchForTest();
});

afterEach(() => {
  resetDrainPreheatForTest();
  vi.useRealTimers();
});

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

describe("本机实例播放状态上报 PeerManager.reportLocalStatus", () => {
  it("记录一次完整上报,读回同值", () => {
    const pm = getPeerManager();
    const rep = pm.reportLocalStatus(SELF, {
      state: "PLAYING", position: 42.5, duration: 210, volume: 66, songId: "s-1",
    });
    expect(rep).toBeTruthy();
    const read = pm.getLocalStatusReport(SELF);
    expect(read?.state).toBe("PLAYING");
    expect(read?.position).toBe(42.5);
    expect(read?.duration).toBe(210);
    expect(read?.volume).toBe(66);
    expect(read?.songId).toBe("s-1");
  });

  it("字段级合并:未给的字段沿用上次(暂停时只报 state 不会把进度/曲目清掉)", () => {
    const pm = getPeerManager();
    const id = "local:u1:merge-1";
    pm.reportLocalStatus(id, { state: "PLAYING", position: 30, duration: 200, songId: "s-9", volume: 50 });
    pm.reportLocalStatus(id, { state: "PAUSED_PLAYBACK" });
    const read = pm.getLocalStatusReport(id);
    expect(read?.state).toBe("PAUSED_PLAYBACK");
    expect(read?.position).toBe(30);   // 未被清掉
    expect(read?.duration).toBe(200);
    expect(read?.songId).toBe("s-9");
    expect(read?.volume).toBe(50);
  });

  it("首次上报只给 state 时,数值字段落到安全缺省(0),不产生 NaN", () => {
    const pm = getPeerManager();
    const id = "local:u1:partial-1";
    pm.reportLocalStatus(id, { state: "STOPPED" });
    const read = pm.getLocalStatusReport(id);
    expect(read?.state).toBe("STOPPED");
    expect(read?.position).toBe(0);
    expect(read?.duration).toBe(0);
    expect(read?.volume).toBeUndefined();
    expect(read?.songId).toBeUndefined();
  });

  it("音量夹取到 0-100;非法数值(负数 position)不被采信", () => {
    const pm = getPeerManager();
    const id = "local:u1:clamp-1";
    pm.reportLocalStatus(id, { state: "PLAYING", volume: 250, position: 10 });
    expect(pm.getLocalStatusReport(id)?.volume).toBe(100);
    pm.reportLocalStatus(id, { volume: -20, position: -5 });
    const read = pm.getLocalStatusReport(id);
    expect(read?.volume).toBe(0);
    expect(read?.position).toBe(10); // 负数不采信 → 沿用上次
  });

  it("非 local 一律拒绝(投屏设备的状态由各自链路实时查询,不走这份账本)", () => {
    const pm = getPeerManager();
    expect(pm.reportLocalStatus("dlna:dev-1", { state: "PLAYING" })).toBeUndefined();
    expect(pm.reportLocalStatus("group:g-1", { state: "PLAYING" })).toBeUndefined();
    expect(pm.reportLocalStatus("sendspin:sp-1", { state: "PLAYING" })).toBeUndefined();
    expect(pm.reportLocalStatus("garbage", { state: "PLAYING" })).toBeUndefined();
    expect(pm.getLocalStatusReport("dlna:dev-1")).toBeUndefined();
  });

  it("上报过期(>30s)后读回 undefined —— 掉线端不会永远显示「播放中」", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-15T10:00:00Z"));
    const pm = getPeerManager();
    const id = "local:u1:ttl-1";
    pm.reportLocalStatus(id, { state: "PLAYING", position: 5, duration: 100 });
    expect(pm.getLocalStatusReport(id)?.state).toBe("PLAYING");
    // 29s:仍在窗口内
    vi.setSystemTime(new Date("2026-09-15T10:00:29Z"));
    expect(pm.getLocalStatusReport(id)).toBeTruthy();
    // 31s:过期
    vi.setSystemTime(new Date("2026-09-15T10:00:31Z"));
    expect(pm.getLocalStatusReport(id)).toBeUndefined();
  });

  it("STOPPED 清空 songId —— 客户端停止时根本不发 songId 字段,不能沿用上一首", () => {
    const pm = getPeerManager();
    const id = "local:u1:stop-clear-song";
    // 先播起来,账本里留下曲目。
    pm.reportLocalStatus(id, {
      state: "PLAYING", position: 12, duration: 200, songId: "s-old",
    });
    expect(pm.getLocalStatusReport(id)?.songId).toBe("s-old");
    // 客户端停止:只报 state —— 见客户端 _pushLocalStatus,songId 为空时整个字段不发。
    pm.reportLocalStatus(id, { state: "STOPPED" });
    const read = pm.getLocalStatusReport(id);
    expect(read?.state).toBe("STOPPED");
    // 回归点:字段级合并若沿用旧值,已停止的端会在 /status 里永远挂着上一首,
    // 对端据此刷新封面/歌词,表现为「这台还在播」。且客户端每 4s 续报,
    // 30s TTL 永不到期 —— 只能靠这里显式清空。
    expect(read?.songId).toBeUndefined();
  });

  it("STOPPED 只清曲目,不整条作废(音量/时长仍沿用)", () => {
    const pm = getPeerManager();
    const id = "local:u1:stop-keep-volume";
    pm.reportLocalStatus(id, {
      state: "PLAYING", position: 30, duration: 180, volume: 40, songId: "s-1",
    });
    pm.reportLocalStatus(id, { state: "STOPPED" });
    const read = pm.getLocalStatusReport(id);
    expect(read?.volume).toBe(40);
    expect(read?.duration).toBe(180);
    expect(read?.songId).toBeUndefined();
  });

  it("PAUSED_PLAYBACK 保留 songId(暂停=曲目没变,与 STOPPED 区别对待)", () => {
    const pm = getPeerManager();
    const id = "local:u1:paused-keep-song";
    pm.reportLocalStatus(id, {
      state: "PLAYING", position: 8, duration: 100, songId: "s-keep",
    });
    pm.reportLocalStatus(id, { state: "PAUSED_PLAYBACK" });
    expect(pm.getLocalStatusReport(id)?.songId).toBe("s-keep");
  });

  it("clearLocalStatusReport 丢弃整条上报 —— 流转/销毁收尾后 /status 只回队列快照", () => {
    const pm = getPeerManager();
    const id = "local:u1:clear-report";
    pm.reportLocalStatus(id, {
      state: "PLAYING", position: 9, duration: 90, songId: "s-gone",
    });
    expect(pm.getLocalStatusReport(id)).toBeTruthy();
    pm.clearLocalStatusReport(id);
    expect(pm.getLocalStatusReport(id)).toBeUndefined();
    // 幂等:重复清 / 清一个从没上报过的端,都不报错。
    expect(() => pm.clearLocalStatusReport(id)).not.toThrow();
    expect(() => pm.clearLocalStatusReport("local:u1:never-reported")).not.toThrow();
  });
});

describe("本机曲末预热 PeerManager.reportLocalStatus", () => {
  const queueItems = () => ([
    { songId: "d-a", duration: 200 },
    { songId: "d-b", duration: 180 },
    { songId: "d-c", duration: 170 },
  ] as any);

  it("进入曲末窗口才预热下一首，重复上报幂等；暂停后恢复可重新预热", async () => {
    const id = "local:u1:drain-window";
    const calls: string[] = [];
    setDrainPreheatExecutorForTest(async (songId: string) => {
      calls.push(songId);
      return { row: { id: songId }, reason: "local-probe-ok" };
    });
    const pm = getPeerManager();
    pm.localPlayFrom(id, "u1", queueItems(), 0);

    pm.reportLocalStatus(id, { state: "PLAYING", position: 10, duration: 200, songId: "d-a" });
    await flush();
    expect(calls).toEqual([]);

    pm.reportLocalStatus(id, { state: "PLAYING", position: 170, duration: 200, songId: "d-a" });
    await flush();
    expect(calls).toEqual(["d-b"]);

    pm.reportLocalStatus(id, { state: "PLAYING", position: 171, duration: 200, songId: "d-a" });
    await flush();
    expect(calls).toEqual(["d-b"]);

    pm.reportLocalStatus(id, { state: "PAUSED_PLAYBACK" });
    pm.reportLocalStatus(id, { state: "PLAYING", position: 172, duration: 200, songId: "d-a" });
    await flush();
    expect(calls).toEqual(["d-b", "d-b"]);
  });

  it("用实时上报 songId 对齐索引：索引同步滞后也预热真正下一首", async () => {
    const id = "local:u1:drain-align";
    const calls: string[] = [];
    setDrainPreheatExecutorForTest(async (songId: string) => {
      calls.push(songId);
      return { row: { id: songId }, reason: "local-probe-ok" };
    });
    const pm = getPeerManager();
    pm.localPlayFrom(id, "u1", queueItems(), 0);
    // 队列 currentIndex 仍是 0，但客户端实际在播 d-b（索引 1）→ 下一首应为 d-c。
    pm.reportLocalStatus(id, { state: "PLAYING", position: 170, duration: 180, songId: "d-b" });
    await flush();
    expect(calls).toEqual(["d-c"]);
  });

  it("localSetIndex 重置曲末预热标记，同一首再次进入窗口可重新预热", async () => {
    const id = "local:u1:drain-reset";
    const calls: string[] = [];
    setDrainPreheatExecutorForTest(async (songId: string) => {
      calls.push(songId);
      return { row: { id: songId }, reason: "local-probe-ok" };
    });
    const pm = getPeerManager();
    pm.localPlayFrom(id, "u1", queueItems(), 0);
    pm.reportLocalStatus(id, { state: "PLAYING", position: 170, duration: 200, songId: "d-a" });
    await flush();
    expect(calls).toEqual(["d-b"]);
    pm.localSetIndex(id, 0);
    pm.reportLocalStatus(id, { state: "PLAYING", position: 171, duration: 200, songId: "d-a" });
    await flush();
    expect(calls).toEqual(["d-b", "d-b"]);
  });

  it("STOPPED 释放本机预取 bucket", async () => {
    const id = "local:u1:drain-stop-release";
    const pm = getPeerManager();
    pm.localPlayFrom(id, "u1", queueItems(), 0);
    expect(prefetchBucketsForTest().some(b => b.id === id)).toBe(true);
    pm.reportLocalStatus(id, { state: "STOPPED" });
    expect(prefetchBucketsForTest().some(b => b.id === id)).toBe(false);
  });
});

describe("本机曲末预热（随机模式 shuffle）", () => {
  const IDS = ["s0", "s1", "s2", "s3", "s4"];

  function installCapture(calls: string[]): void {
    setDrainPreheatExecutorForTest(async (songId: string) => {
      calls.push(songId);
      return { row: { id: songId }, reason: "local-probe-ok" };
    });
  }

  /** 建一个 5 首 shuffle 队列，并把持久化序列固定为 order（entryKey 格式）。 */
  function forceShuffleOrder(id: string, order: number[]): void {
    const pm = getPeerManager();
    pm.localPlayFrom(id, "u1", IDS.map((songId) => ({ songId, duration: 200 })) as any, 0);
    const row = db.select().from(localQueues).where(eq(localQueues.peerId, id)).get() as any;
    const items = JSON.parse(row.itemsJson || "[]") as any[];
    const keys = items.map((it) => String(it.entryKey));
    db.update(localQueues).set({
      playMode: "shuffle",
      shuffleOrderJson: JSON.stringify(order.map((i) => keys[i])),
      shufflePos: 0,
      shuffleLen: order.length,
      currentIndex: order[0],
    }).where(eq(localQueues.peerId, id)).run();
    (pm as any).localShuffle.delete(id);
  }

  function orderSongIds(id: string): string[] {
    const snap = getPeerManager().getQueueSnapshot(id)!;
    return (snap.shuffleOrder || []).map((i) => snap.items[i]?.songId);
  }

  it("曲末预热沿服务端洗牌序取下一首，而不是队列下标下一首", async () => {
    const id = "local:u1:sh-drain-order";
    const calls: string[] = [];
    installCapture(calls);
    forceShuffleOrder(id, [0, 3, 1, 4, 2]);
    const pm = getPeerManager();
    pm.reportLocalStatus(id, { state: "PLAYING", position: 170, duration: 200, songId: "s0" });
    await flush();
    // 顺序下标下一首是 s1；洗牌序列下一首是 order[1]=3 → s3
    expect(calls).toEqual(["s3"]);
  });

  it("localSetIndex 同步并持久化 shufflePos：重启恢复后序列与游标不回退", async () => {
    const id = "local:u1:sh-index-persist";
    forceShuffleOrder(id, [0, 3, 1, 4, 2]);
    const pm = getPeerManager();
    pm.localSetIndex(id, 3);
    expect(pm.getQueueSnapshot(id)!.shufflePos).toBe(1);
    // 模拟重启：清内存，仅靠 DB 恢复
    (pm as any).localShuffle.delete(id);
    const restored = pm.getQueueSnapshot(id)!;
    expect(orderSongIds(id)).toEqual(["s0", "s3", "s1", "s4", "s2"]);
    expect(restored.shufflePos).toBe(1);
    // 重启后曲末预热仍取 order[2]=s1
    const calls: string[] = [];
    installCapture(calls);
    pm.reportLocalStatus(id, { state: "PLAYING", position: 170, duration: 200, songId: "s3" });
    await flush();
    expect(calls).toEqual(["s1"]);
  });

  it("DB shufflePos 过期时按当前曲在序列中的实际位置对齐（不预热当前曲/错歌）", async () => {
    const id = "local:u1:sh-stale-pos";
    forceShuffleOrder(id, [0, 3, 1, 4, 2]);
    const pm = getPeerManager();
    pm.localSetIndex(id, 4); // 序列位置 3，下一首应为 order[4]=2 → s2
    // 模拟旧版/中断导致 DB 游标停在 0，且内存已丢失
    db.update(localQueues).set({ shufflePos: 0 }).where(eq(localQueues.peerId, id)).run();
    (pm as any).localShuffle.delete(id);
    const calls: string[] = [];
    installCapture(calls);
    pm.reportLocalStatus(id, { state: "PLAYING", position: 170, duration: 200, songId: "s4" });
    await flush();
    expect(calls).toEqual(["s2"]);
  });

  it("删歌后持久化洗牌序按新队列映射，重启恢复不串歌", async () => {
    const id = "local:u1:sh-remove-persist";
    forceShuffleOrder(id, [0, 3, 1, 4, 2]);
    const pm = getPeerManager();
    pm.localRemoveAt(id, 3); // 删 s3；原序列剩 s0,s1,s4,s2
    (pm as any).localShuffle.delete(id);
    expect(orderSongIds(id)).toEqual(["s0", "s1", "s4", "s2"]);
    const calls: string[] = [];
    installCapture(calls);
    pm.reportLocalStatus(id, { state: "PLAYING", position: 170, duration: 200, songId: "s0" });
    await flush();
    expect(calls).toEqual(["s1"]);
  });

  it("拖拽排序后持久化洗牌序按新队列映射，重启恢复不串歌", async () => {
    const id = "local:u1:sh-reorder-persist";
    forceShuffleOrder(id, [0, 3, 1, 4, 2]);
    const pm = getPeerManager();
    pm.localReorder(id, 4, 1); // 新 items 顺序：s0,s4,s1,s2,s3；已播段 s0 固定头，未播段按新顺序
    (pm as any).localShuffle.delete(id);
    expect(orderSongIds(id)).toEqual(["s0", "s4", "s1", "s2", "s3"]);
  });
});
