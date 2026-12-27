// ==================== 判死队列位置自动跳过（deadPositionSkip）回归 ====================
// 240 实测：本机队列（local_queues）由客户端推进，服务端只写负缓存不够，客户端仍会在
// identity/换源穷尽的坏曲上空等 60s+。本模块负责在 definitive unplayable 时定向发
// peer_command: next，且绝不误跳未知/抖动/在播正常的歌。
import "../plugins/_env.js";

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const M = vi.hoisted(() => ({
  playability: new Map<string, "playable" | "unplayable" | "transient" | "unknown">(),
  reports: [] as Array<{ peerId: string; songId?: string; state: string; reportedAt: number }>,
  currentSong: new Map<string, string | undefined>(),
  sent: [] as Array<{ peerId: string; msg: any }>,
  delivered: 1,
  now: 1_800_000_000_000,
}));

vi.mock("../../src/services/peer.js", () => ({
  getPeerManager: () => ({
    listActiveLocalReports: () => M.reports.map((r) => ({ ...r, reportedAt: M.now })),
    currentLocalSongId: (peerId: string) => M.currentSong.get(peerId),
  }),
}));

vi.mock("../../src/services/source/online/streamFallback.js", () => ({
  getCachedPlayability: (songId: string) => M.playability.get(songId) ?? "unknown",
}));

vi.mock("../../src/services/ws/index.js", () => ({
  sendToLocalPeer: (peerId: string, msg: any) => {
    M.sent.push({ peerId, msg });
    return M.delivered;
  },
}));

import {
  skipDeadCurrentPositions,
  notifyDeadSong,
  resetDeadPositionSkipForTest,
} from "../../src/services/player/deadPositionSkip.js";

const PEER = "local:u1:app-4a39fb47ff45";
const DEAD = "dead-song-1";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(M.now);
  M.playability.clear();
  M.reports.length = 0;
  M.currentSong.clear();
  M.sent.length = 0;
  M.delivered = 1;
  resetDeadPositionSkipForTest();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("deadPositionSkip 判死队列位置跳过", () => {
  it("① definitive unplayable ⇒ 定向发 peer_command next", async () => {
    M.playability.set(DEAD, "unplayable");
    M.reports.push({ peerId: PEER, songId: DEAD, state: "PLAYING", reportedAt: M.now });
    const n = await skipDeadCurrentPositions({ songId: DEAD, reason: "definitive-negative-cache" });
    expect(n).toBe(1);
    expect(M.sent).toHaveLength(1);
    expect(M.sent[0].peerId).toBe(PEER);
    expect(M.sent[0].msg).toMatchObject({ type: "peer_command", action: "next" });
    expect(M.sent[0].msg.payload.songId).toBe(DEAD);
  });

  it("② unknown / transient / playable 一律不跳（绝不误跳未知或抖动）", async () => {
    for (const verdict of ["unknown", "transient", "playable"] as const) {
      M.sent.length = 0;
      M.playability.set(DEAD, verdict);
      M.reports.length = 0;
      M.reports.push({ peerId: PEER, songId: DEAD, state: "PLAYING", reportedAt: M.now });
      expect(await skipDeadCurrentPositions({ songId: DEAD })).toBe(0);
      expect(M.sent).toHaveLength(0);
    }
  });

  it("③ 同 (peer,song) 60s 去重 + 同 peer 1.5s 最小间隔", async () => {
    M.playability.set(DEAD, "unplayable");
    M.reports.push({ peerId: PEER, songId: DEAD, state: "PLAYING", reportedAt: M.now });
    expect(await skipDeadCurrentPositions({ songId: DEAD })).toBe(1);
    expect(await skipDeadCurrentPositions({ songId: DEAD })).toBe(0); // 同曲去重

    // 换歌但距上次 < 1.5s ⇒ 最小间隔拦下
    M.playability.set("dead-song-2", "unplayable");
    M.reports[0].songId = "dead-song-2";
    M.now += 1_000;
    vi.setSystemTime(M.now);
    expect(await skipDeadCurrentPositions({ songId: "dead-song-2" })).toBe(0);
    expect(M.sent).toHaveLength(1);

    // 过最小间隔 ⇒ 可继续跳
    M.now += 1_000;
    vi.setSystemTime(M.now);
    expect(await skipDeadCurrentPositions({ songId: "dead-song-2" })).toBe(1);
    expect(M.sent).toHaveLength(2);

    // 同曲去重过期（61s 后）⇒ 可再次跳
    M.reports[0].songId = DEAD;
    M.now += 60_000;
    vi.setSystemTime(M.now);
    expect(await skipDeadCurrentPositions({ songId: DEAD })).toBe(1);
    expect(M.sent).toHaveLength(3);
  });

  it("④ 5 分钟内连跳上限 20，防整队死源死循环", async () => {
    M.delivered = 1;
    let total = 0;
    for (let i = 0; i < 25; i++) {
      const sid = `dead-${i}`;
      M.playability.set(sid, "unplayable");
      M.reports.length = 0;
      M.reports.push({ peerId: PEER, songId: sid, state: "PLAYING", reportedAt: M.now });
      M.now += 2_000;
      vi.setSystemTime(M.now);
      total += await skipDeadCurrentPositions({ songId: sid });
    }
    expect(total).toBe(20);
    expect(M.sent).toHaveLength(20);
  });

  it("⑤ 客户端离线(delivered=0)不计入跳过状态，恢复后立即下发", async () => {
    M.playability.set(DEAD, "unplayable");
    M.reports.push({ peerId: PEER, songId: DEAD, state: "PLAYING", reportedAt: M.now });
    M.delivered = 0;
    expect(await skipDeadCurrentPositions({ songId: DEAD })).toBe(0);
    M.delivered = 1;
    expect(await skipDeadCurrentPositions({ songId: DEAD })).toBe(1);
  });

  it("⑥ preferredPeerId + currentLocalSongId 兜底（无实时上报时）", async () => {
    M.playability.set(DEAD, "unplayable");
    M.currentSong.set(PEER, DEAD);
    expect(await skipDeadCurrentPositions({ songId: DEAD, reason: "stream-explicit-failure", preferredPeerId: PEER })).toBe(1);
    expect(M.sent).toHaveLength(1);
    expect(M.sent[0].msg.payload.reason).toBe("unplayable");
  });

  it("⑦ notifyDeadSong fire-and-forget 不抛异常", async () => {
    vi.useRealTimers();
    M.playability.set(DEAD, "unplayable");
    M.reports.push({ peerId: PEER, songId: DEAD, state: "PLAYING", reportedAt: Date.now() });
    expect(() => notifyDeadSong(DEAD, "definitive-negative-cache")).not.toThrow();
    await new Promise((r) => setTimeout(r, 30));
    expect(M.sent).toHaveLength(1);
  });
});
