import { describe, it, expect, vi, beforeEach, beforeAll } from "vitest";
import { QueueController } from "../../src/services/player/QueueController.js";
import { PlaybackState } from "../../src/services/player/types.js";
import type { UniversalPlayer } from "../../src/services/player/UniversalPlayer.js";
import { sqlite } from "../../src/db/index.js";

// [A5 2026-12-11] 切歌即时释放要能在队列层被判据到。partial mock:保留 bufferedFetch
// 的全部真实导出(registerMemStream/resolveMemStream/onMemStreamEvicted 等仍被
// prefetchCache 在模块顶层使用),只把 releaseSongMemStreams 换成可断言的 spy。
vi.mock(import("../../src/services/source/bufferedFetch.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, releaseSongMemStreams: vi.fn(actual.releaseSongMemStreams) };
});
import { releaseSongMemStreams } from "../../src/services/source/bufferedFetch.js";

// 预探测在纯队列测试里一律关闭:vitest 共 worker 时插件内存注册表可能带着
// 其它文件注册的 core 插件(preProbeActive() 变 true),异步扫描会污染
// snapshot 断言。partial mock:只把 preProbeActive/readPreProbeConfig 换成
// disabled,其余导出(manifest 等)保持原样。
const PRE_PROBE_DISABLED_CFG = {
  enabled: false, lookaheadSongs: 3, deadRunLimit: 50, exhaustedCooldownSeconds: 90,
  probeTimeoutMs: 5000, probeCooldownSeconds: 60, windowMinutes: 8,
  negativeTtlSeconds: 45, concurrency: 3,
};
vi.mock(import("../../src/services/plugin/core/preProbe.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    preProbeActive: () => false,
    readPreProbeConfig: () => ({ ...PRE_PROBE_DISABLED_CFG }),
  };
});

// 测试环境不会调 initDatabase(),手动建 device_queues 表以让 persist 可写。
beforeAll(() => {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS device_queues (
      device_id TEXT PRIMARY KEY,
      items_json TEXT NOT NULL DEFAULT '[]',
      current_index INTEGER NOT NULL DEFAULT -1,
      play_mode TEXT NOT NULL DEFAULT 'order',
      is_active INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
  `);
});

// Mock UniversalPlayer
function makeMockPlayer(): UniversalPlayer & { calls: string[] } {
  const calls: string[] = [];
  const proto = {
    playerId: "dlna:d1",
    async playMedia() { calls.push("playMedia"); return { mediaUri: "u-new" }; },
    async stop() { calls.push("stop"); },
    async pause() { calls.push("pause"); },
    async resume() { calls.push("resume"); },
    async seek() { calls.push("seek"); },
    async setVolume() { calls.push("setVolume"); },
    async pollState() { calls.push("pollState"); return { playerId: "dlna:d1", playbackState: PlaybackState.IDLE, position: 0, duration: 0, updatedAt: Date.now() }; },
  };
  const up = {
    playerId: "dlna:d1",
    name: "test",
    attachProtocol: () => {},
    getProtocol: () => proto,
    playMedia: proto.playMedia,
    stop: proto.stop,
    pause: proto.pause,
    resume: proto.resume,
    seek: proto.seek,
    setVolume: proto.setVolume,
    pollState: proto.pollState,
    calls,
  } as unknown as UniversalPlayer & { calls: string[] };
  return up;
}

describe("QueueController", () => {
  let qc: QueueController;
  let mockPlayer: ReturnType<typeof makeMockPlayer>;
  let mockCtrl: { beginOptimistic: ReturnType<typeof vi.fn>; endOptimistic: ReturnType<typeof vi.fn>; reportState: ReturnType<typeof vi.fn>; resetTracker: ReturnType<typeof vi.fn>; setExpectedDuration: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    mockPlayer = makeMockPlayer();
    mockCtrl = {
      beginOptimistic: vi.fn(),
      endOptimistic: vi.fn(),
      reportState: vi.fn(),
      resetTracker: vi.fn(),
      setExpectedDuration: vi.fn(),
    };
    qc = new QueueController();
    // QueueController 内部用裸 deviceId 作 key(与路由/DB 一致);
    // PlayerController 用 "dlna:<deviceId>" 作 playerId。
    qc.registerPlayer("d1", mockPlayer, mockCtrl as any);
    // 填入队列(setQueue 不触发播放,仅设数据)
    qc.setQueue("d1", [
      { songId: "s1", title: "t1", mime: "audio/mpeg" },
      { songId: "s2", title: "t2", mime: "audio/mpeg" },
    ], 0, "http://base");
  });

  it("onDecision('advance'): 推进到下一首并 cast", async () => {
    await qc.handleDecision("advance", "dlna:d1");
    expect(mockPlayer.calls).toContain("playMedia");
    // 乐观窗口在 cast 之前开启(对照 MA 乐观设态),mediaUri 为 "pending";
    // cast 后调 resetTracker 清上一首状态。窗口保持开启等 PLAYING 确认。
    expect(mockCtrl.beginOptimistic).toHaveBeenCalledWith("dlna:d1", "pending");
    expect(mockCtrl.resetTracker).toHaveBeenCalledWith("dlna:d1");
  });

  it("onDecision('ended'): 无下一首,标记结束,不 cast", async () => {
    qc.setQueue("d1", [{ songId: "s1", title: "t1", mime: "audio/mpeg" }], 0, "http://base");
    await qc.handleDecision("ended", "dlna:d1");
    expect(mockPlayer.calls).not.toContain("playMedia");
  });

  it("onDecision('stalled'): 卡死,重试当前首一次", async () => {
    await qc.handleDecision("stalled", "dlna:d1");
    expect(mockPlayer.calls).toContain("playMedia");
  });

  it("playMode=one: advance 时重播当前首", async () => {
    qc.setPlayMode("d1", "one");
    await qc.handleDecision("advance", "dlna:d1");
    expect(mockPlayer.calls).toContain("playMedia");
  });

  // [P0 2026-12-11] MA 预灌自切后必须重注入本曲时长。
  // 缺陷现场:tracker.expectedDuration 仍留着**上一首**的值 → 新曲播到旧曲时长就被
  // 位置外推判 advance(240 实测「位置外推 284s ≥ 时长 276s」)→ 提前切歌 + 重投回源
  // = 用户听到的「曲中静音几秒」。同时自切一律不得重新 cast(会打断已在播的歌)。
  it("track_changed 自切对齐后重注入本曲时长(不沿用上一首 duration)", async () => {
    qc.setQueue("d1", [
      { songId: "s1", title: "t1", mime: "audio/mpeg", duration: 276 },
      { songId: "s2", title: "t2", mime: "audio/mpeg", duration: 300 },
    ], 0, "http://base");
    // 「设备当前播的是哪首」由 poll 侧的 state.mediaSongId 记录;这里直接注入该状态。
    (qc as any).lastMediaSongId.set("d1", "s2");
    mockCtrl.setExpectedDuration.mockClear();
    await qc.handleDecision("track_changed", "dlna:d1");
    expect(qc.snapshot("d1").currentIndex).toBe(1);
    // 关键断言:注入的是**本曲** 300s,而不是上一首的 276s
    expect(mockCtrl.setExpectedDuration).toHaveBeenCalledWith("dlna:d1", 300);
    expect(mockPlayer.calls).not.toContain("playMedia");
  });

  // [A1′ 2026-12-11] STANDBY 窗口 = 当前曲之后的 2 首 —— membuf 据此让「预打开候选」
  // 的条目跨越 120s 空闲阈值。MA 的 StreamFeeder 在曲末前约 95s 预打开下一首，读一次
  // 后静置待播；不含候选窗口就会在真正切过去时回源(240 一小时实测 3 次，间隔恒 95s)。
  it("standbySongIds: 后续 2 首入窗口，不含当前曲", () => {
    qc.setQueue("d1", [
      { songId: "s1", title: "t1", mime: "audio/mpeg" },
      { songId: "s2", title: "t2", mime: "audio/mpeg" },
      { songId: "s3", title: "t3", mime: "audio/mpeg" },
      { songId: "s4", title: "t4", mime: "audio/mpeg" },
    ], 0, "http://base");
    expect([...qc.standbySongIds()].sort()).toEqual(["s2", "s3"]);
    expect(qc.standbySongIds().has("s1")).toBe(false);
  });

  it("standbySongIds: 队列尾部不足 2 首不绕回(未播到的队首不算候选)", () => {
    qc.setQueue("d1", [
      { songId: "s1", title: "t1", mime: "audio/mpeg" },
      { songId: "s2", title: "t2", mime: "audio/mpeg" },
      { songId: "s3", title: "t3", mime: "audio/mpeg" },
    ], 2, "http://base");
    expect([...qc.standbySongIds()]).toEqual([]);
  });

  it("standbySongIds: 清空后为空(不误留候选)", () => {
    qc.clear("d1");
    expect([...qc.standbySongIds()]).toEqual([]);
  });

  // [A5 2026-12-11] 切歌那一刻上一首已确定离播 ⇒ 立即标记其 membuf 条目到期，
  // 不必等 120s 空闲回收(240 实测切歌后条目还会白占 25MB 近两分钟)。
  it("track_changed 自切后释放上一首的 membuf 条目", async () => {
    qc.setQueue("d1", [
      { songId: "s1", title: "t1", mime: "audio/mpeg", duration: 200 },
      { songId: "s2", title: "t2", mime: "audio/mpeg", duration: 200 },
    ], 0, "http://base");
    (releaseSongMemStreams as any).mockClear();
    (qc as any).lastMediaSongId.set("d1", "s2");
    await qc.handleDecision("track_changed", "dlna:d1");
    expect(releaseSongMemStreams).toHaveBeenCalledWith("s1");
  });

  it("advance 切到下一首后释放上一首的 membuf 条目", async () => {
    (releaseSongMemStreams as any).mockClear();
    await qc.handleDecision("advance", "dlna:d1");
    expect(releaseSongMemStreams).toHaveBeenCalledWith("s1");
  });

  it("clear: 清空队列同时 best-effort stop 设备播放", () => {
    qc.clear("d1");
    expect(mockPlayer.calls).toContain("stop");
    const snap = qc.snapshot("d1");
    expect(snap.items).toHaveLength(0);
    expect(snap.currentIndex).toBe(-1);
    expect(snap.isActive).toBe(false);
    expect(snap.ended).toBe(false);
  });

  it("clear: stop 失败(设备离线)静默,不影响清空", () => {
    const bad = makeMockPlayer();
    bad.stop = async () => { throw new Error("device offline"); };
    qc.registerPlayer("d2", bad, mockCtrl as any);
    qc.setQueue("d2", [{ songId: "s1", title: "t1", mime: "audio/mpeg" }], 0, "http://base");
    expect(() => qc.clear("d2")).not.toThrow();
    expect(qc.snapshot("d2").items).toHaveLength(0);
  });

  it("clear: emit queue_changed(空快照)", () => {
    const listener = vi.fn();
    qc.on("queue_changed", listener);
    qc.clear("d1");
    // 空快照含权威洗牌序列字段(客户端镜像用,见 PlayStartOwnership.test.ts)。
    // preProbe:预探测状态位(2026-09-11)—— clear 时一并清空,前端提示随之消失。
    // revision:队列版本号(4.12.9)—— 每次 queue_changed 自增,具体值取决于本用例
    // 之前发生过几次队列变更,故只校验类型(它是客户端「变了才拉」的判据,不参与空快照契约)。
    expect(listener).toHaveBeenCalledWith("d1", {
      items: [], currentIndex: -1, playMode: "shuffle", isActive: false, ended: false,
      shuffleOrder: [], shufflePos: -1,
      preProbe: { ready: 0, scanned: 0, misses: 0, exhausted: false, cooldownUntil: null, at: 0 },
      revision: expect.any(Number),
      // 倍速(2026-11-14):快照新增 speed 字段,clear 后回到缺省 1x。
      speed: 1,
    });
  });

  describe("shuffle 上一首稳定性(v1.7.52 修复:当前曲固定在序列头,pos 可回退)", () => {
    beforeEach(() => {
      qc.setQueue("d1", [
        { songId: "s1", title: "t1", mime: "audio/mpeg" },
        { songId: "s2", title: "t2", mime: "audio/mpeg" },
        { songId: "s3", title: "t3", mime: "audio/mpeg" },
      ], 0, "http://base");
      qc.setPlayMode("d1", "shuffle");
    });

    it("next 后 prev 回到起播曲", async () => {
      // setQueue(startIndex=0) → 起播曲 s0 固定在序列头(order[0]=0,pos=0)
      await qc.next("d1", "http://base");
      const mid = qc.snapshot("d1").currentIndex;
      expect(mid).not.toBe(0); // 下一首不是起播曲
      await qc.prev("d1", "http://base");
      expect(qc.snapshot("d1").currentIndex).toBe(0); // 回到起播曲
    });

    it("跳播(jumpTo)后 next 再 prev 回到跳播曲", async () => {
      await qc.jumpTo("d1", 2, "http://base");
      await qc.next("d1", "http://base");
      expect(qc.snapshot("d1").currentIndex).not.toBe(2);
      await qc.prev("d1", "http://base");
      expect(qc.snapshot("d1").currentIndex).toBe(2);
    });

    it("prev 在序列头部不绕回(保持当前曲)", async () => {
      await qc.prev("d1", "http://base"); // pos=0
      expect(qc.snapshot("d1").currentIndex).toBe(0);
    });

    it("一轮播完自动重洗后 next 不立刻重播当前曲", async () => {
      // 2 首歌:序列 [0,1],pos=0;next→1;再 next 一轮播完→重建→当前曲入头→取第 2 位
      qc.setQueue("d1", [
        { songId: "s1", title: "t1", mime: "audio/mpeg" },
        { songId: "s2", title: "t2", mime: "audio/mpeg" },
      ], 0, "http://base");
      await qc.next("d1", "http://base");
      const second = qc.snapshot("d1").currentIndex;
      await qc.next("d1", "http://base"); // 一轮播完 → 重建
      const third = qc.snapshot("d1").currentIndex;
      expect(second).not.toBe(0);
      expect(third).not.toBe(second); // 新轮次:换成另一首(不立刻重播当前曲)
    });
  });
});
