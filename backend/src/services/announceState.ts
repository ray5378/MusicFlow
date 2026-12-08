// ==================== 播报进行中标记（跨模块，单一真源） ====================
//
// 为什么需要它：播报期间设备会进 IDLE，QueueController 的 PlaybackTracker 会把
// 它判成「这首放完了」从而自动切下一首。播报本身已改由 MA 执行（
// `players/cmd/play_announcement`，MA 负责恢复播放），但**推进判定仍在 MF**，
// 所以这里只维护一个「谁正在播报」的内存集合，供推进漏斗跳过。
//
// 为什么不用 MF 原来的 `dlna/announce.ts::isAnnouncing`：那是自研播报实现的私有
// 状态（用户 2026-12-08 定调移除自研播报），与「MA 播报」不是同一件事，必须解耦。

const active = new Set<string>();

/** 播报开始（可重入计数：同一 peer 并发播报时以最后一次 end 为准）。 */
const depth = new Map<string, number>();

export function beginAnnounce(peerId: string): void {
  depth.set(peerId, (depth.get(peerId) ?? 0) + 1);
  active.add(peerId);
}

export function endAnnounce(peerId: string): void {
  const left = (depth.get(peerId) ?? 1) - 1;
  if (left > 0) { depth.set(peerId, left); return; }
  depth.delete(peerId);
  active.delete(peerId);
}

/** 该 peer 是否正在播报（推进判定用）。 */
export function isAnnouncingPeer(peerId: string): boolean {
  return active.has(peerId);
}
