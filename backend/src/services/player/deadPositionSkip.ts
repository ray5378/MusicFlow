// ==================== 判死/identity 拒绝的队列位置自动跳过（2026-12-27） ====================
//
// **要解决的问题**（240 实测）：本机队列（Web / Flutter / HomePC 的 local_queues）由客户端
// 自己推进，服务端此前只把判死/identity 拒绝的歌写进 streamFallback 负缓存，队列游标
// 仍停在这首歌上。客户端必须先在 /rest/stream 上连续撞 60s+ 超时才肯前进，于是
// 「服务端明明已经把后面可播的曲子预取好了，却仍出现 60s~3min 固定空窗」。
//
// **做法**：服务端一旦拿到**确定**不可播结论（内容判官 identity/duration/preview 判死、
// 换源穷尽 definitive 负缓存、PreProbe 判死、/rest/stream 显式失败），检查活跃本机端
// 是否正停在这首歌上；若 `getCachedPlayability === "unplayable"`，定向下发
// `peer_command: next` 让客户端立刻跳过该队列位置，而不是等它自己的重试/看门狗。
//
// **四道保险（绝不误跳正在正常播放的歌）**：
//   1. 只认 definitive `unplayable`；unknown / transient / playable 一律不动；
//   2. 仅定向发 `peer_command: next` 给客户端，由客户端推进自己的队列游标，
//      服务端不越过客户端偷偷改 currentIndex/shufflePos（避免切歌竞态）；
//   3. 同 (peer, song) 60s 去重 + 同 peer 1.5s 最小间隔，避免并发探测重复指挥；
//   4. 同 peer 5 分钟内最多连续跳 20 首，整队死源时不无限自动 next。
//
// 依赖全部惰性 import：streamFallback ↔ peer ↔ ws 之间有环，热路径每次调用都是 Map 查找。

import { createLogger } from "../../utils/logger.js";

const log = createLogger("DeadSkip");

const SKIP_DEDUPE_MS = 60_000;
const SKIP_MIN_GAP_MS = 1_500;
const STREAK_WINDOW_MS = 5 * 60_000;
const STREAK_MAX = 20;
const REPORT_FRESH_MS = 20_000;

const lastSkipByPeerSong = new Map<string, number>();
const lastSkipByPeer = new Map<string, number>();
const streakByPeer = new Map<string, { at: number; count: number }>();

/** 单测隔离：清空跳过状态（不改变业务缓存）。 */
export function resetDeadPositionSkipForTest(): void {
  lastSkipByPeerSong.clear();
  lastSkipByPeer.clear();
  streakByPeer.clear();
}

function prune(now: number): void {
  if (lastSkipByPeerSong.size > 500) {
    for (const [k, t] of lastSkipByPeerSong) if (now - t > SKIP_DEDUPE_MS) lastSkipByPeerSong.delete(k);
  }
  if (lastSkipByPeer.size > 200) {
    for (const [k, t] of lastSkipByPeer) if (now - t > SKIP_MIN_GAP_MS) lastSkipByPeer.delete(k);
  }
  if (streakByPeer.size > 200) {
    for (const [k, s] of streakByPeer) if (now - s.at > STREAK_WINDOW_MS) streakByPeer.delete(k);
  }
}

export interface DeadSkipOptions {
  /** 只处理停在这首歌上的本机端；省略则检查所有活跃本机端的当前曲。 */
  songId?: string;
  /** 日志归因（definitive-negative-cache / preprobe-unplayable / stream-explicit-failure / ...）。 */
  reason?: string;
  /** /rest/stream 若自报 peerId，优先纳入候选（仍须 definitive unplayable 才跳）。 */
  preferredPeerId?: string;
}

/**
 * 检查活跃本机端是否停在已判死的歌曲上，是则定向下发 `next` 跳过该队列位置。
 * 返回实际下发成功的客户端连接数（0 = 无需跳过 / 离线 / 达上限）。
 */
export async function skipDeadCurrentPositions(opts: DeadSkipOptions = {}): Promise<number> {
  const now = Date.now();
  prune(now);
  try {
    const [{ getPeerManager }, { getCachedPlayability }, { sendToLocalPeer }] = await Promise.all([
      import("../peer.js"),
      import("../source/online/streamFallback.js"),
      import("../ws/index.js"),
    ]);
    const pm = getPeerManager();
    const reports = pm.listActiveLocalReports(REPORT_FRESH_MS);
    const candidates = new Map<string, string | undefined>();
    for (const r of reports) candidates.set(r.peerId, r.songId);
    if (opts.preferredPeerId?.startsWith("local:") && !candidates.has(opts.preferredPeerId)) {
      candidates.set(opts.preferredPeerId, undefined);
    }
    if (candidates.size === 0) return 0;

    let sent = 0;
    for (const [peerId, reportedSongId] of candidates) {
      const songId = reportedSongId || pm.currentLocalSongId(peerId);
      if (!songId) continue;
      if (opts.songId && songId !== opts.songId) continue;
      // ★ 唯一跳歌判据：definitive unplayable；unknown/transient 绝不跳。
      if (getCachedPlayability(songId) !== "unplayable") continue;

      const songKey = `${peerId}|${songId}`;
      if (now - (lastSkipByPeerSong.get(songKey) ?? 0) < SKIP_DEDUPE_MS) continue;
      if (now - (lastSkipByPeer.get(peerId) ?? 0) < SKIP_MIN_GAP_MS) continue;
      const prevStreak = streakByPeer.get(peerId);
      const streak = prevStreak && now - prevStreak.at < STREAK_WINDOW_MS
        ? prevStreak
        : { at: now, count: 0 };
      if (streak.count >= STREAK_MAX) {
        if (streak.count === STREAK_MAX) {
          streak.count++;
          streakByPeer.set(peerId, streak);
          log.warn(`[DeadSkip] ${peerId}: 5 分钟内已连跳 ${STREAK_MAX} 首，暂停自动跳过（防整队死源死循环）`);
        }
        continue;
      }

      const delivered = sendToLocalPeer(peerId, {
        type: "peer_command",
        action: "next",
        payload: { reason: "unplayable", songId },
      });
      if (delivered <= 0) continue;

      lastSkipByPeerSong.set(songKey, now);
      lastSkipByPeer.set(peerId, now);
      streak.count++;
      streakByPeer.set(peerId, streak);
      sent++;
      log.info(
        `[DeadSkip] peer=${peerId} song=${songId} reason=${opts.reason || "unplayable"}` +
          ` ⇒ peer_command next (consecutive=${streak.count})`,
      );
    }
    return sent;
  } catch (e: any) {
    log.debug(`跳过判死队列位置异常（已忽略）: ${String(e?.message || e).slice(0, 160)}`);
    return 0;
  }
}

/** fire-and-forget 入口，供各判死来源调用（绝不抛、绝不阻塞主链路）。 */
export function notifyDeadSong(songId: string, reason?: string, preferredPeerId?: string): void {
  if (!songId) return;
  void skipDeadCurrentPositions({ songId, reason, preferredPeerId }).catch(() => {});
}
