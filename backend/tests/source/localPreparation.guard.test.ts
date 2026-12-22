// 本机播放「服务端提前准备」链路回归守卫（2026-12-23）。
//
// 线上事故形态：服务端只做队列窗口预取、没有曲末预热 / probe prepare 联动，或随机模式
// 按过期 shufflePos 预热错歌；Web 端漏报 /local-status 导致曲末预热对 Web 静默失效；
// 客户端 probe 不带 prepare 或把已判 playable 的实际下一首跳过，导致预取额度落到后面。
// 这里用静态源码契约把关键接线钉死，放进 blocking playback-chain-guard，任何一处回退都红灯。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const backend = (p: string) => readFileSync(new URL(`../../src/${p}`, import.meta.url), "utf8");
const frontend = (p: string) => readFileSync(new URL(`../../../frontend/src/${p}`, import.meta.url), "utf8");

describe("本机播放服务端提前准备链路守卫", () => {
  const peer = backend("services/peer.ts");
  const drain = backend("services/player/drainPreheat.ts");
  const stream = backend("routes/api/stream.ts");
  const rest = backend("routes/rest/index.ts");
  const player = frontend("stores/player.ts");

  it("本机 peer：local-status → 曲末预热 → 清理/回收 全链路在位", () => {
    expect(peer).toContain("this.maybeLocalDrainPreheat(peerId, report, prev);");
    expect(peer).toContain("preheatNextOnDrain(peerId, peek");
    expect(peer).toContain("this.localPeekSource(peerId, report.songId)");
    expect(drain).toContain("export function preheatNextOnDrain(");
    expect(drain).toContain("prefetchSong(songId, playerId)");
    // STOPPED 释放本机预取桶；暂停/切歌/清空/离线等边界都要清理预热标记。
    expect(peer).toContain('state === "STOPPED"');
    expect(peer).toContain("releasePrefetchBucket(peerId)");
    const resets = peer.match(/resetDrainPreheat\(peerId\)/g) || [];
    expect(resets.length).toBeGreaterThanOrEqual(6);
  });

  it("随机模式：按当前曲实际序列位置对齐，游标持久化，增删排序按新队列映射", () => {
    expect(peer).toContain("const alignedPos = sh.order.indexOf(currentIndex);");
    expect(peer).toContain("src.shufflePos = alignedPos >= 0 ? alignedPos : sh.pos;");
    expect(peer).toContain("...(shufflePos !== undefined ? { shufflePos } : {})");
    // 删歌/拖拽后持久化洗牌序必须基于新队列 items，不能沿用旧队列 keys。
    const persistCalls = peer.match(/this\.persistLocalShuffle\(peerId, next, items\)/g) || [];
    expect(persistCalls.length).toBeGreaterThanOrEqual(2);
  });

  it("probe prepare：按 lookahead 上限预取且旧请求体兼容", () => {
    expect(stream).toContain("const prepare = body.prepare === true;");
    expect(stream).toContain('typeof body.peerId === "string"');
    expect(stream).toContain("Math.min(5");
    expect(stream).toContain("if (!prepare) return {};");
    expect(stream).toContain("if (index >= prepareLimit) return { prepared: false };");
    expect(stream).toContain("void prefetchSong(id, bucketId)");
    expect(stream).toContain("return { prepared: true, ready, preparing: !ready };");
    // 旧 verdict 字段必须保留（Flutter / HA / 第三方客户端依赖）。
    expect(stream).toContain('verdict: "playable" as const');
    expect(stream).toContain('verdict: "unplayable" as const');
    expect(stream).toContain('"unknown" as const');
  });

  it("/rest/stream?prefetch=1 不写播放历史且走低优先级预取槽", () => {
    expect(rest).toContain('const prefetch = getParam(c, "prefetch") === "1";');
    expect(rest).toContain("if (prefetch) return;");
    expect(rest).toContain("opts.prefetch");
    expect(rest).toContain("prefetch skipped: transcode busy");
  });

  it("Web 端：local-status 上报 + probe prepare + 第一候选保留 + 兜底预取带 prefetch=1", () => {
    expect(player).toContain("/local-status");
    expect(player).toContain("function startLocalStatusReporting(): void");
    expect(player).toContain("setInterval(reportLocalStatusNow, 4_000)");
    expect(player).toContain('state: localIsPlaying.value ? "PLAYING" : "PAUSED_PLAYBACK"');
    expect(player).toContain("peerId: localPeerId.value || undefined,");
    expect(player).toContain("prepare: true,");
    expect(player).toContain("const pickCandidate = (idx: number, first: boolean): boolean => {");
    expect(player).toContain("if (v && !first) return false;");
    expect(player).toContain('if (v === "unplayable") return false;');
    expect(player).toContain('prefetch=1');
    expect(player).toContain("resetPrefetch();");
  });
});
