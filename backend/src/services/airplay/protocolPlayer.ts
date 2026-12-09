// AirPlay peer 状态视图（MA-Only）。
//
// 2026-12-09 L3-a：native 播放器整块删除 —— 直连 cast（createAirPlayProtocolPlayer）、
// 单机桥（createAirPlayBridgePlayer / soloBridgeRoutes / soloBridgeGroupId）、统一入口
// createAirPlayPlayerForDevice 全部移除。MA 是唯一渲染后端，AirPlay 设备的状态一律从
// MA 读；读不到返回 null，绝不冒充可用。
import { PlaybackState } from "../player/types.js";
import { toDecisecond } from "../../utils/progressPrecision.js";
import { isMaBackend } from "../ma/config.js";

/** AirPlay 设备播放状态（供 `/v1/peers/airplay:<dev>/status` 与 readPeerPositionSeconds 派生）。
 *
 *  返回 `null` = 非 MA 后端 / MA 未连接 / 未注册该设备 —— 调用方回落到设备会话视图
 *  （IDLE/STOPPED），行为与「桥不存在」时完全一致。任何查询失败也返回 null：
 *  **状态查询绝不能反过来打断正在播放的会话**。
 */
export async function getBridgePeerStatus(deviceId: string): Promise<{
  state: string;
  position: number;
  duration: number;
  media?: { songId: string; title?: string; artist?: string; album?: string; coverArt?: string };
} | null> {
  if (!isMaBackend()) return null;
  try {
    const { resolvePlayerId } = await import("../ma/player.js");
    const { readMaPlayerStatus } = await import("../ma/playerStatus.js");
    const target = await resolvePlayerId("airplay", deviceId);
    const ps = await readMaPlayerStatus({ playerId: `airplay:${deviceId}`, resolveTarget: () => target });
    if (ps.unavailable) return null;
    const { getQueueController } = await import("../player/index.js");
    const snap: any = getQueueController().snapshot(`airplay:${deviceId}`);
    const items = Array.isArray(snap?.items) ? snap.items : [];
    const idx = typeof snap?.currentIndex === "number" ? snap.currentIndex : -1;
    const cur = idx >= 0 && idx < items.length ? items[idx] : undefined;
    // 换代窗口守卫：队列已 advance 而泵还在放上一首时宁可留空，不错配封面/歌词。
    const staleGuard = typeof ps.duration === "number" && ps.duration > 0 &&
      typeof cur?.duration === "number" && cur.duration > 0 &&
      Math.abs(cur.duration - ps.duration) > 1;
    const media = cur?.songId && !staleGuard
      ? { songId: cur.songId, title: cur.title, artist: cur.artist, album: cur.album, coverArt: cur.coverArt }
      : undefined;
    // 泵侧 BUFFERING 归一到 PLAYING：锚点 lead 期内设备其实已经在收包，报 BUFFERING
    // 会让客户端把「正常起播」画成卡顿（与 MA 推流语义对齐）。
    const state = ps.playbackState === PlaybackState.BUFFERING ? PlaybackState.PLAYING : ps.playbackState;
    return {
      state,
      position: toDecisecond((ps.position ?? 0) * 1000),
      duration: Math.floor(ps.duration || 0),
      ...(media ? { media } : {}),
    };
  } catch {
    /* MA 读不到 → 返回 null，不冒充可用 */
    return null;
  }
}
