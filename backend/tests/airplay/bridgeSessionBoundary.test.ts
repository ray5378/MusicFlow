// ==================== 桥会话边界仲裁(onBoundary / onGroupBase / 垫片) ====================
//
// bridgeSession.ts 里 1774-1967 这一大段协议语义此前零直测(基线缺口):
//   - 换曲 track:自然换歌保留旧队列、换代重锚、同代 seek 吸收;
//   - stop:终态清锚点 + 手动 FLUSH 传递(track 不重复 FLUSH);
//   - 组级统一:clear 优先(任一成员要清 ⇒ 全组清),D8 分裂防护;
//   - onGroupBase:sendspin 组零点只保存、非法值忽略;
//   - 垫片窗静音续流:dry/AP2 不启用,fillGapSilence 生命周期。
// 这些都是同步状态机,dry/未连接会话即可完整驱动,不碰设备。
import { afterEach, describe, expect, it } from "vitest";
import { bridgeSocketPath } from "../../src/services/airplay/bridgeChannel.js";
import {
  BridgeGroupBoundaryRegistry,
  BridgeSession,
  BridgeTimelineAligner,
} from "../../src/services/airplay/bridgeSession.js";

let n = 0;
function mk(
  opts: Record<string, unknown> = {},
  boundaries?: BridgeGroupBoundaryRegistry,
): BridgeSession {
  const id = `bnd-${Date.now()}-${++n}`;
  return new BridgeSession(
    { deviceId: id, token: `${id}-t`, protocol: "raop", socketPath: bridgeSocketPath(id, id), dry: true, ...opts } as any,
    undefined,
    boundaries,
  );
}

afterEach(() => {
  delete process.env.MF_BRIDGE_TRACK_KEEP_QUEUE;
});

describe("BridgeTimelineAligner 只读访问器", () => {
  it("contentPos / contentAnchorUs / pendingDrops / realignments / lastDriftUs", () => {
    const a = new BridgeTimelineAligner(5_000_000n, 48_000);
    expect(a.contentAnchorUs).toBe(5_000_000n);
    expect(a.contentPos).toBe(0);
    expect(a.pendingDrops).toBe(0);
    expect(a.realignments).toBe(0);
    expect(a.lastDriftUs).toBe(0);
  });
});

describe("onGroupBase(sendspin 广播的组零点)", () => {
  it("保存代次/零点/到达时刻;非正值忽略", () => {
    const s: any = mk();
    s.onGroupBase(7, 123_456_789n);
    expect(s.groupBaseGen).toBe(7);
    expect(s.groupBaseUs).toBe(123_456_789n);
    expect(s.groupBaseAtMs).toBeGreaterThan(0);

    const at = s.groupBaseAtMs;
    s.onGroupBase(8, 0n); // 0 = 无锚点,不覆盖
    expect(s.groupBaseGen).toBe(7);
    expect(s.groupBaseAtMs).toBe(at);
  });
});

describe("onBoundary:换曲 / 停止 / 换代重锚", () => {
  it("stop:清队列与锚点、传手动 FLUSH 意图给紧随的 track", () => {
    const s: any = mk({ groupKey: undefined });
    s.inQueue = [Buffer.alloc(4)];
    s.inBytes = 8;
    s.outBuf = Buffer.alloc(8);
    s.markManual();
    s.onBoundary(3, "stop");

    expect(s.generation).toBe(3);
    expect(s.inQueue).toHaveLength(0); // stop 必须清队列
    expect(s.stats.staleFramesDropped).toBe(4); // (8>>2)+(8>>2)
    expect(s.aligner).toBeNull();
    expect(s.anchorUs).toBeNull();
    expect(s.streamAborted).toBe(true);
    expect(s.manualFlushDone).toBe(true);
    expect(s.carriedManualAt).toBeGreaterThan(0);
  });

  it("track(自然换歌,换代):清空旧代次队列(单一切点),并清锚点/对齐器、中止旧流", () => {
    const s: any = mk({ groupKey: undefined });
    s.inQueue = [Buffer.alloc(4)];
    s.inBytes = 4;
    s.outBuf = Buffer.alloc(8);
    // 旧代次遗留的时间线状态:修复后必须全部作废,不能让两套时间轴并存
    s.aligner = new BridgeTimelineAligner(1_000_000n, 48_000);
    s.anchors = { stale: true };
    s.firstFrameTsUs = 1_000_000n;
    s.onBoundary(2, "track");

    expect(s.generation).toBe(2);
    // 2026-12-02 确定性切点:track 边界必是真实切割 ⇒ 旧队列一律清空,
    // 不再按各设备本地残留量决定保留(那会让同组 AirPlay 内容起点分裂)。
    expect(s.inQueue).toHaveLength(0);
    expect(s.inBytes).toBe(0);
    expect(s.outBuf.length).toBe(0);
    expect(s.stats.staleFramesDropped).toBe(3); // inBytes 4B(1 帧)+ outBuf 8B(2 帧)
    expect(s.lastBoundaryReason).toBe("track");
    // P0-B:换代 track 必须重锚(旧实现 generation 先赋值导致此分支恒 false)
    expect(s.aligner).toBeNull();
    expect(s.anchors).toBeNull();
    expect(s.firstFrameTsUs).toBeNull();
    expect(s.streamAborted).toBe(true);
  });

  it("track:同代重复边界不清锚点(只停垫片,不误重锚)", () => {
    const s: any = mk({ groupKey: undefined });
    s.onBoundary(1, "track"); // 0→1:换代重锚
    const al = new BridgeTimelineAligner(2_000_000n, 48_000);
    s.aligner = al;
    s.streamAborted = false;
    s.onBoundary(1, "track"); // gen 未变
    expect(s.generation).toBe(1);
    expect(s.aligner).toBe(al); // 未被清
    expect(s.streamAborted).toBe(false);
  });

  it("track + MF_BRIDGE_TRACK_KEEP_QUEUE=0:回退为旧口径(清队列 + stale 统计)", () => {
    process.env.MF_BRIDGE_TRACK_KEEP_QUEUE = "0";
    const s: any = mk({ groupKey: undefined });
    s.inQueue = [Buffer.alloc(4)];
    s.inBytes = 8;
    s.onBoundary(2, "track");
    expect(s.inQueue).toHaveLength(0);
    expect(s.stats.staleFramesDropped).toBe(2);
    expect(s.streamAborted).toBe(true); // 换代 track 仍重锚
  });

  it("同代 initial-seek(track→seek ≤10s):吸收,不二次清队列/重锚", () => {
    const s: any = mk({ groupKey: undefined });
    s.onBoundary(5, "track");
    s.inQueue = [Buffer.alloc(4)];
    s.inBytes = 4;
    s.onBoundary(5, "seek");
    expect(s.inQueue).toHaveLength(1);
    expect(s.stats.staleFramesDropped).toBe(0);
    expect(s.streamAborted).toBe(true); // track 换代已中止;同代 seek 只吸收,不二次重锚
  });

  it("换代 seek:走 boundary-reanchor,清队列 + 中止旧流", () => {
    const s: any = mk({ groupKey: undefined });
    s.inQueue = [Buffer.alloc(4)];
    s.inBytes = 8;
    s.outBuf = Buffer.alloc(4);
    s.onBoundary(9, "seek");
    expect(s.generation).toBe(9);
    expect(s.inQueue).toHaveLength(0);
    expect(s.streamAborted).toBe(true);
    expect(s.pendingRewindFrames ?? 0).toBe(0); // seek 非手动 → 不设回拨
  });

  it("手动 track(pendingManual):不保留队列,走重启型边界并设回拨", () => {
    const s: any = mk({ groupKey: undefined });
    s.markManual();
    s.inQueue = [Buffer.alloc(4)];
    s.inBytes = 4;
    s.onBoundary(4, "track");
    expect(s.generation).toBe(4);
    expect(s.inQueue).toHaveLength(0);
    expect(s.pendingRewindFrames).toBeGreaterThan(0); // RAOP 手动回拨
    expect(s.pendingRewindAt).toBeGreaterThan(0);
  });

  it("组级统一:他成员要求 clear 时,本机 track keep 让位于 clear(防 D8 分裂)", () => {
    const reg = new BridgeGroupBoundaryRegistry();
    reg.publish("g-1", 7, true); // 另一成员已判「必须清」
    const s: any = mk({ groupKey: "g-1" }, reg);
    s.inQueue = [Buffer.alloc(4)];
    s.inBytes = 4;
    s.onBoundary(7, "track");
    expect(s.inQueue).toHaveLength(0); // clear 优先
    expect(s.stats.staleFramesDropped).toBe(1);
    expect(s.streamAborted).toBe(true); // 换代 track 重锚
  });

  it("已关闭会话:onBoundary 直接忽略", () => {
    const s: any = mk();
    s.closed = true;
    s.onBoundary(2, "stop");
    expect(s.generation).toBe(0);
  });

  it("关闭后 onBoundary 不进入 track 重锚", () => {
    const s: any = mk();
    s.closed = true;
    s.onBoundary(2, "track");
    expect(s.lastBoundaryReason).toBeNull();
  });
});

describe("垫片窗静音续流(startGapFiller / stopGapFiller)", () => {
  function nonDry(): any {
    const id = `gap-${Date.now()}-${++n}`;
    return new BridgeSession({
      deviceId: id, token: `${id}-t`, protocol: "raop", socketPath: bridgeSocketPath(id, id),
    } as any);
  }

  it("dry / 无 player / AP2 出口都不启用垫片", async () => {
    const dry: any = mk();
    dry.startGapFiller();
    expect(dry.gapFillerPromise).toBeNull();

    const noPlayer = nonDry();
    noPlayer.startGapFiller();
    expect(noPlayer.gapFillerPromise).toBeNull();

    const ap2 = nonDry();
    ap2.ap2Session = {};
    ap2.player = { fillGapSilence: async () => 1 };
    ap2.startGapFiller();
    expect(ap2.gapFillerPromise).toBeNull();
  });

  it("有 player:按 shouldStop/maxMs=8s 交付,结束后停止并清空持有", async () => {
    const s = nonDry();
    let seen: any = null;
    s.player = {
      fillGapSilence: async (o: any) => {
        seen = { maxMs: o.maxMs, stopNow: o.shouldStop() };
        return 3;
      },
    } as any;
    (s as any).startGapFiller();
    const p = (s as any).gapFillerPromise;
    expect(p).not.toBeNull();
    await expect(p).resolves.toBe(3);
    expect(seen).toEqual({ maxMs: 8_000, stopNow: false });
    await (s as any).stopGapFiller();
    expect((s as any).gapFillerPromise).toBeNull();
  });

  it("player 没有 fillGapSilence(测试桩/旧 player)→ 不启用", () => {
    const s = nonDry();
    s.player = {} as any;
    (s as any).startGapFiller();
    expect((s as any).gapFillerPromise).toBeNull();
  });
});
