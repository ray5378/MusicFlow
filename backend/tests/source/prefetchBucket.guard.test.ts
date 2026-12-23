// ==================== 分桶预取链路源码守卫（回归门禁，2026-12-01） ====================
//
// 这份文件只做**源码静态断言**，不启动服务、不连设备 —— 钉死两件在真机上才会暴露的契约：
//
//   1. 预取必须**按播放器分桶**（每个在播客户端/组/独立播放器一个桶）。
//      退回全局单桶时，多播放器会抢同一口锅：后开的客户端把先开的预取窗口挤掉，
//      用户感知是「切歌偶发等很久」，单测全绿、日志里也看不出问题。
//   2. 播放**结束**必须立即释放该桶的预取内存（停止 / 清队列 / 页面下线 / 整队替换）。
//      只靠 10 分钟 TTL 回收的话，长期多开会让未消费的预取字节驻留（每桶最多数十 MB）。
//
// 行为层（轮转、共享不误删、在途落地即回收）由 tests/source/prefetchCache.test.ts ⑪⑫ 覆盖；
// 本文件守的是「这些机制**还在**、调用点**没被改回默认桶**、释放钩子**没被删**」。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const SRC = (p: string) => readFileSync(new URL(`../../src/${p}`, import.meta.url), "utf8");

describe("分桶预取链路源码守卫", () => {
  it("桶结构 + 轮转 + TTL 回收仍在", () => {
    const s = SRC("services/source/prefetchCache.ts");
    expect(s).toContain("const buckets = new Map");
    expect(s).toContain("PREFETCH_BUCKET_TTL_MS");
    expect(s).toContain("function ensureBucket");
    expect(s).toContain("function sweepBuckets");
    expect(s).toContain("lastServedBucket");
    expect(s).toContain("export function prefetchUpcoming");
    expect(s).toContain("export function releasePrefetchBucket");
  });

  it("归属登记 + 共享保护 + 在途回收标记在位", () => {
    const s = SRC("services/source/prefetchCache.ts");
    expect(s).toContain("owned: Set<string>");
    expect(s).toContain("b.owned.add(songId)");
    expect(s).toContain("function ownedByOtherBucket");
    expect(s).toContain("pendingRelease");
    expect(s).toContain("下载途中桶已释放 ⇒ 落地即回收");
  });

  it("完整性判官先于唯一的内存登记点（任何桶都不能绕过判官）", () => {
    const s = SRC("services/source/prefetchCache.ts");
    const judge = s.indexOf("judgePrefetchedBuffer(");
    const reg = s.indexOf("registerMemStream(");
    // 2026-12-23 P2:预取主路径改为先写 MemFill 再 finishMemFill(内部 registerMemStream),
    // 判官必须仍先于 finishMemFill;换源闸门 verified 复用仍走 registerMemStream。
    const finish = s.indexOf("finishMemFill(");
    expect(judge).toBeGreaterThan(0);
    expect(reg).toBeGreaterThan(judge);
    expect(finish).toBeGreaterThan(judge);
    expect((s.match(/registerMemStream\(/g) || []).length).toBe(1);
    expect((s.match(/finishMemFill\(/g) || []).length).toBe(1);
    const sf = SRC("services/source/online/streamFallback.ts");
    const sfJudge = sf.indexOf("judgePrefetchedBuffer(");
    const sfReg = sf.indexOf("registerVerifiedMemBuffer(");
    expect(sfJudge).toBeGreaterThan(0);
    expect(sfReg).toBeGreaterThan(sfJudge);
  });

  it("预取日志必须带 bucket=<id>（取证判据不能丢）", () => {
    const s = SRC("services/source/prefetchCache.ts");
    expect(s).toContain("bucket=${bucketId}");
    expect(s).toContain("bucket=${b.id}");
  });

  it("D 字节复用三段日志必须在位（验证→登记→复用，真机取证判据不能丢）", () => {
    const sf = SRC("services/source/online/streamFallback.ts");
    const pc = SRC("services/source/prefetchCache.ts");
    // ① 闸门 verified 决策 + 登记成功/失败
    expect(sf).toContain("换源候选内容已验证 ⇒ 登记整曲字节供复用");
    expect(sf).toContain("换源候选内容已验证但字节登记失败");
    expect(sf).toContain("换源候选字节登记异常");
    // ② 字节落地登记（含 token 取证）
    expect(pc).toContain("验证字节已登记 membuf song=");
    // ③ 出流侧复用命中（不再二次下载）
    expect(pc).toContain("换源闸门已验证并登记字节 ⇒ 复用(不再二次下载)");
  });

  it("调用点必须传各自的播放器桶（不允许退回 default 全局桶）", () => {
    expect(SRC("services/player/QueueController.ts")).toContain("prefetchUpcoming(q, undefined, playerId)");
    const peer = SRC("services/peer.ts");
    // 起播 / 增量队列变更(入队/删除/排序) / 改播放模式 / 切歌 七处
    expect((peer.match(/prefetchUpcoming\(this\.localPeekSource\(peerId\), undefined, peerId\)/g) || []).length)
      .toBe(7);
    expect(SRC("services/player/drainPreheat.ts")).toContain("void prefetchSong(songId, playerId)");
  });

  it("播放结束的四个释放钩子必须在位（停止 / 清队列 / 下线 / 整队替换）", () => {
    // QueueController.stopPlayback：用户停止、流转源端停止、冲突组被停
    expect(SRC("services/player/QueueController.ts")).toContain("releasePrefetchBucket(playerId)");
    const peer = SRC("services/peer.ts");
    expect((peer.match(/releasePrefetchBucket\(/g) || []).length).toBeGreaterThanOrEqual(4); // 换队/清空/下线/STOPPED
    // /stop 与 DELETE /queue 两条路（cast + local）
    const routes = SRC("routes/api/peers.ts");
    expect((routes.match(/releasePrefetchBucket\(/g) || []).length).toBeGreaterThanOrEqual(2);
  });
});
