// MA 播放器状态解析（P2 从 services/ma/player.ts 抽出为公共 provider）。
// 共用方：createMaProtocolPlayer.pollState 与 dlna.getDeviceStatus 的 MA 分支。
// 协议层零依赖：本文件只经 services/ma/{runtime,types} 读状态，不碰原生子树。
import { getMaClient } from "./runtime.js";
import { PlaybackState, type PlayerState } from "../player/types.js";
// seekSettle 是纯函数模块（只依赖 logger），不会与 player/ 形成加载环。
import { withinSeekSettle } from "../player/seekSettle.js";
import { resolveStableStreamToken } from "../source/stableStreamToken.js";
import { parseProviderTrackUri } from "./subsonicProvider.js";

type Rec = Record<string, unknown>;

/** 曲末归零识别开关（回滚用）：MF_MA_TAILZERO_FIX=0 恢复旧行为。 */
const TAILZERO_FIX = process.env.MF_MA_TAILZERO_FIX !== "0";

/** 上一拍读数：用于识别 MA 曲末 elapsed_time 归零。key = playerId（MF 侧 id）。
 *  条目数 = 设备数（Map 覆盖写），无需清理。 */
const lastRead = new Map<string, { itemKey: string; position: number; duration: number }>();

function stateText(data: Rec): string {
  const raw = data.state ?? data.playback_state ?? data.status;
  if (raw && typeof raw === "object") return String((raw as Rec).value ?? "");
  return String(raw ?? "");
}

/** 从 MF 出流地址里取出签名 token：`/rest/membuf/<t>` 或 `/rest/dlna/stream/<t>`。
 *  MA 裸 URL 直发时 `streamdetails` 为 null，`item_id` 就是这条 URL，songId 只能从
 *  token 反解 —— 上层靠它判断「MA 走到队列哪一首了」（预灌场景必需）。 */
function streamTokenOf(uri: string): string {
  const m = /\/(?:membuf|dlna\/stream)\/([^/?#]+)/.exec(uri);
  return m ? m[1] : "";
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
      let queue0: Rec | undefined;
      try {
        const queue = await client.command<Rec>("player_queues/get", { queue_id: target });
        queue0 = queue;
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
      if (!duration) {
        // MF → MA 是裸 HTTP 流地址直发（play_media 裸 URL，MA streamdetails.duration=null、
        // current_media.duration=0，MA 按 radio 流处理拿不到曲目时长，2026-12-09 真机
        // 实证：group /status duration 恒 0 → 前端进度条无总时长）。按 MF 主进程权威
        // 队列的当前曲目时长兜底 —— 单位秒，与 PlayerState.duration 同口径
        // （player/types.ts QueueItem.duration 注释「秒」）。运行时动态 import 避免
        // 加载环；队列读失败不致命，保持 0（与 MA 真值一致，不冒充）。
        try {
          const { getQueueController } = await import("../player/index.js");
          const snap: any = getQueueController().snapshot(playerId);
          const items = Array.isArray(snap?.items) ? snap.items : [];
          const idx = typeof snap?.currentIndex === "number" ? snap.currentIndex : -1;
          const cur = idx >= 0 && idx < items.length ? (items[idx] as any) : undefined;
          if (typeof cur?.duration === "number" && cur.duration > 0) duration = cur.duration;
        } catch { /* 队列兜底失败不致命 */ }
      }

      // 反解 songId：预灌后 MA 会自己切到队列下一首，MF 靠它对齐 currentIndex。
      // 两条来源：
      //   · A 方案（2026-12-12）：item 的 uri 就是 `opensubsonic*://track/<songId>`，
      //     直接取尾段（比反解 token 更可靠，也不依赖 MF 自己签的 URL）；
      //   · 旧路径：`/rest/membuf/<t>` 或 `/rest/dlna/stream/<t>` 里的签名 token。
      // 反解失败不算错（旧 token / 非本仓地址）——只是退化为按 mediaUri 判换歌。
      const providerRef = parseProviderTrackUri(mediaUri);
      const token = providerRef ? "" : streamTokenOf(mediaUri);
      const mediaSongId = providerRef?.songId || (token && resolveStableStreamToken(token)?.songId) || "";

      // ── 曲末归零识别（2026-12-10 240 实测）────────────────────────────────
      // MA 播完一首、准备下一首时会把 queue.elapsed_time 归零，但 state 仍报 playing。
      // 实测 15:22:26 pos 264.4→0（dur=265 不变，current_item 不变）。
      // 这个 0 同时打穿 MF 三条判据：lastPlaying 被覆盖 → idle_early 慢路径、
      // pollNearEnd 失效 → 轮询从 1s 退回 5s、tick 外推从 0 起算 → 永远到不了曲末。
      // 后果：多等 5 秒才切歌，且必然落在 MA `End of queue reached` 之后
      //       → MA 拆桥 → 新歌 cast 时 `Bridge protocol started` → RTP 静默 11.8s。
      // 处理：把这一拍认定为「本曲已播完」，报 IDLE + position=duration，
      //       让 PlaybackTracker 走 advance 快路径（lastPlaying 仍保留真实曲末位置）。
      const curItem = queue0?.current_item as Rec | undefined;
      const itemKey = mediaUri || String(curItem?.item_id ?? "");
      const prevRead = lastRead.get(playerId);
      const zeroAtTail =
        TAILZERO_FIX
        && position < 1                              // 本拍读数为 0（严格）
        && duration > 0                              // 时长已知
        && prevRead !== undefined
        && prevRead.itemKey === itemKey              // 同一首（排除 MA 自己切歌）
        && Math.abs(prevRead.duration - duration) <= 0.5  // 时长未变（排除换曲/兜底跳变）
        && prevRead.position >= duration - 5         // 上一拍确实在曲末 5 秒内
        && !withinSeekSettle(playerId);              // 刚 seek 过 → 不判（唯一防线，见下）
      // ⚠️ handleDecision 的 advance 分支**没有** seekSettle 守卫（只有 idle_early 分支有），
      //    所以上面那句 `!withinSeekSettle` 是阻止「用户拖到 0 被误切下一首」的唯一防线。
      if (zeroAtTail) {
        lastRead.set(playerId, { itemKey, position: duration, duration });
        return {
          playerId,
          playbackState: PlaybackState.IDLE,         // 明确「已播完」
          position: duration,                        // 不把 0 漏给下游
          duration,
          mediaUri,
          mediaSongId,
          updatedAt: Date.now(),
          ...(player.available === false && !isGroupPlayer ? { unavailable: true } : {}),
        };
      }
      lastRead.set(playerId, { itemKey, position, duration });

      return {
        playerId,
        playbackState: mapState(rawState),
        position,
        duration,
        mediaUri,
        mediaSongId,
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
