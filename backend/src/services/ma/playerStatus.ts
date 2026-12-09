// MA 播放器状态解析（P2 从 services/ma/player.ts 抽出为公共 provider）。
// 共用方：createMaProtocolPlayer.pollState 与 dlna.getDeviceStatus 的 MA 分支。
// 协议层零依赖：本文件只经 services/ma/{runtime,types} 读状态，不碰原生子树。
import { getMaClient } from "./runtime.js";
import { PlaybackState, type PlayerState } from "../player/types.js";

type Rec = Record<string, unknown>;

function stateText(data: Rec): string {
  const raw = data.state ?? data.playback_state ?? data.status;
  if (raw && typeof raw === "object") return String((raw as Rec).value ?? "");
  return String(raw ?? "");
}

function mapState(raw: string): PlaybackState {
  switch (raw.toLowerCase()) {
    case "playing":
      return PlaybackState.PLAYING;
    case "paused":
      return PlaybackState.PAUSED;
    case "buffering":
      return PlaybackState.BUFFERING;
    default:
      return PlaybackState.IDLE;
  }
}

export interface ReadMaStatusOptions {
  playerId: string;
  /** 每次现解析 MA player/queue id（组用：确保 MA 组存在）。 */
  resolveTarget: () => Promise<string> | string;
  /** 缺省时按 playerId 是否 group: 前缀判定。 */
  isGroupPlayer?: boolean;
}

/** 读 MA 侧播放器真实状态。读不到不冒充 IDLE（见 PlayerState.unavailable 注释）。 */
export async function readMaPlayerStatus(opts: ReadMaStatusOptions): Promise<PlayerState> {
  const { playerId, resolveTarget } = opts;
  const isGroupPlayer = opts.isGroupPlayer ?? playerId.startsWith("group:");
  const base: PlayerState = {
    playerId,
    playbackState: PlaybackState.IDLE,
    position: 0,
    duration: 0,
    updatedAt: Date.now(),
  };
  try {
      const client = getMaClient();
      if (!client) {
        return isGroupPlayer
          ? { ...base, playbackState: PlaybackState.BUFFERING }
          : { ...base, unavailable: true };
      }
      const target = await resolveTarget();
      const player = await client.command<Rec>("players/get", { player_id: target });
      if (isGroupPlayer && player.available === false) {
        return { ...base, playbackState: PlaybackState.BUFFERING };
      }
      let rawState = stateText(player);
      let position = Number(player.elapsed_time ?? 0) || 0;
      let duration = 0;
      let mediaUri = "";

      // universal player 的 elapsed_time 不随播放推进，队列里才是真实进度。
      try {
        const queue = await client.command<Rec>("player_queues/get", { queue_id: target });
        const queueState = stateText(queue);
        if (queueState) rawState = queueState;
        if (queue.elapsed_time !== undefined && queue.elapsed_time !== null) {
          position = Number(queue.elapsed_time) || 0;
        }
        const item = queue.current_item as Rec | undefined;
        if (item && typeof item === "object") {
          duration = Number(item.duration ?? 0) || 0;
          const stream = item.streamdetails as Rec | undefined;
          if (stream) mediaUri = String(stream.item_id ?? stream.path ?? "") || "";
        }
      } catch {
        /* 队列读数失败不致命，用 players/get 的字段兜底 */
      }
      if (!duration) {
        const current = player.current_media as Rec | undefined;
        if (current && typeof current === "object") {
          duration = Number(current.duration ?? 0) || 0;
          if (!mediaUri) mediaUri = String(current.uri ?? "") || "";
        }
      }

      return {
        playerId,
        playbackState: mapState(rawState),
        position,
        duration,
        mediaUri,
        updatedAt: Date.now(),
        // 组播放器不透传 available=false（见上方 isGroupPlayer 注释）。
        ...(player.available === false && !isGroupPlayer ? { unavailable: true } : {}),
      };
  } catch {
        // 读不到真实状态就不许冒充 IDLE（见 PlayerState.unavailable 注释）。
        // 组播放器例外：读失败是瞬态，报 BUFFERING 而不是 unavailable（→STOPPED）。
        return isGroupPlayer
          ? { ...base, playbackState: PlaybackState.BUFFERING }
          : { ...base, unavailable: true };
  }
}
