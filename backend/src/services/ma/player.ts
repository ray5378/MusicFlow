// ==================== MA 协议播放器（替代三个内置渲染器） ====================
//
// 把旧栈的 `airplay:<id>` / `dlna:<id>` / `sendspin:<id>` 设备映射成 MA 的
// universal player：MusicFlow 仍然负责队列、出流 URL、进度/状态上报；MA 负责
// 发现、推流与设备控制。
//
// 出流 URL 的铸造（AirPlay/DLNA token、Sendspin membuf）属于协议目录的实现细节，
// 由插件层通过 `MaPlaybackSource` 注入 —— 本文件不得 import 协议目录（守卫 B1）。
import { createLogger } from "../../utils/logger.js";
import { loadMaConfig } from "./config.js";
import { MaApiError, type MaApiClient } from "./client.js";
import { listDiscoveredDevices, type MaDeviceKind, type MaDiscoveredDevice } from "./devices.js";
import { getMaClient, getMaDeviceSync } from "./runtime.js";
import {
  PlaybackState,
  type PlayerState,
  type ProtocolPlayer,
  type QueueItem,
} from "../player/types.js";
import {
  normalizePlayContext,
  type PlayBridge,
  type PlayContext,
  type PlayMediaOptions,
} from "../player/playContext.js";

const log = createLogger("MA-Player");

/** 协议层注入的“怎么给这台设备造一条 MusicFlow 出流 URL”。 */
export interface MaPlaybackSource {
  /** baseUrl 是 MusicFlow 对外地址；返回 MA 可直接拉取的 URL。 */
  mint(item: QueueItem, baseUrl: string): Promise<string> | string;
  /** 透传给 MA shim 的额外 query（DLNA DIDL MIME / Sendspin 格式声明）。
   *  允许异步：群组要根据当下的 leader kind 才决定带哪组标记。 */
  query?(item: QueueItem): Record<string, string> | Promise<Record<string, string>>;
}

/** 群组播放器复用单机实现时的覆盖项。 */
export interface MaPlayerOptions {
  /** 对外 playerId（默认 `${kind}:${deviceId}`；组用 `group:<id>`）。 */
  playerId?: string;
  /** 每次操作现解析 MA player/queue id（组用：确保 MA 组存在并返回组 id）。 */
  resolveTarget?: () => Promise<string>;
  /** 组音量必须走 `group_volume`（MA 2.10 组播放器 volume_set 是 no-op）。 */
  groupVolume?: boolean;
}

type Rec = Record<string, unknown>;

const FALLBACK_CACHE_MS = 5_000;
let fallbackAt = 0;
let fallbackDevices: MaDiscoveredDevice[] = [];

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function assertControl(): MaApiClient {
  const cfg = loadMaConfig();
  if (cfg.control !== "on") {
    throw new Error("MF_MA_CONTROL=observe，拒绝控制 MA 设备");
  }
  const client = getMaClient();
  if (!client) throw new Error("MA 未连接，无法控制设备");
  return client;
}

/** 旧栈设备 id → MA universal player id（先查同步快照，再回退拉一次 players/all）。 */
async function resolvePlayerId(kind: MaDeviceKind, deviceId: string): Promise<string> {
  const client = getMaClient();
  if (!client) throw new Error("MA 未连接（MF_TRANSPORT_BACKEND=ma 且 MA 不可用）");

  const snapshot = getMaDeviceSync()?.currentDevices;
  const hit = snapshot?.find((d) => d.kind === kind && d.deviceId === deviceId);
  if (hit) return hit.maPlayerId;

  if (fallbackDevices.length === 0 || Date.now() - fallbackAt > FALLBACK_CACHE_MS) {
    const result = await client.command("players/all");
    fallbackDevices = listDiscoveredDevices(result, loadMaConfig().allowlist);
    fallbackAt = Date.now();
  }
  const found = fallbackDevices.find((d) => d.kind === kind && d.deviceId === deviceId);
  if (found) return found.maPlayerId;
  throw new Error(`MA 中找不到设备 ${kind}:${deviceId}`);
}

/** 给设备侧 URL 盖 passthrough / 协议格式标记（MA shim 从 query 读）。 */
function decorateUri(uri: string, query: Record<string, string>): string {
  const parsed = new URL(uri);
  parsed.searchParams.set("musicflow_passthrough", "1");
  for (const [key, value] of Object.entries(query)) {
    if (value) parsed.searchParams.set(key, value);
  }
  return parsed.toString();
}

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

/**
 * 创建一个 MA 后端的 ProtocolPlayer。
 *
 * `kind` + `deviceId` 是旧栈口径；每次操作现查 MA player id（设备重新配对后
 * id 可能变化）。控制类操作在 `observe` 模式下直接拒绝（与 Python 后端一致）。
 */
export function createMaProtocolPlayer(
  kind: MaDeviceKind,
  deviceId: string,
  source: MaPlaybackSource,
  options: MaPlayerOptions = {},
): ProtocolPlayer {
  const playerId = options.playerId ?? `${kind}:${deviceId}`;
  const targetOf = options.resolveTarget ?? (() => resolvePlayerId(kind, deviceId));

  return {
    playerId,

    async playMedia(
      item: QueueItem,
      baseUrlArg: string | PlayContext,
      startMsArg = 0,
      bridgeArg?: PlayBridge,
      optsArg?: PlayMediaOptions,
    ) {
      const { baseUrl, startMs } = normalizePlayContext(baseUrlArg, startMsArg, bridgeArg, optsArg);
      const client = assertControl();
      const target = await targetOf();

      const minted = await source.mint(item, baseUrl);
      const extra = (await source.query?.(item)) ?? {};
      const uri = decorateUri(minted, extra);

      // MA 2.10 实测：队列播放走 `player_queues/play_media`，且裸 URL 会被当成
      // sound_effect（几毫秒就结束），必须包成 `builtin://track/<url>`。
      try {
        await client.command("player_queues/play_media", {
          queue_id: target,
          media: `builtin://track/${uri}`,
        });
      } catch (err) {
        if (!(err instanceof MaApiError)) throw err;
        // 兼容旧版 MA：players/play_media 直接吃 PlayerMedia。
        await client.command("players/play_media", {
          player_id: target,
          media: {
            uri,
            media_type: "track",
            title: item.title,
            artist: item.artist,
            album: item.album,
            duration: item.duration,
            custom_data: { musicflow_passthrough: true, ...extra },
          },
        });
      }

      // 起播落位：出流 URL 不编 timeOffset（MA 的 seek 是绝对内容位置），
      // 起播后把队列进度对齐到用户点的位置。
      if (startMs > 0) {
        try {
          await client.command("players/cmd/seek", {
            player_id: target,
            position: Math.round(startMs / 1000),
          });
        } catch (err) {
          log.warn("MA 起播落位 seek 失败", { playerId, startMs, err: errorText(err) });
        }
      }
      return { mediaUri: uri };
    },

    async stop() {
      const client = assertControl();
      await client.command("players/cmd/stop", { player_id: await targetOf() });
    },

    async pause() {
      const client = assertControl();
      await client.command("players/cmd/pause", { player_id: await targetOf() });
    },

    async resume() {
      const client = assertControl();
      await client.command("players/cmd/play", { player_id: await targetOf() });
    },

    async seek(seconds: number) {
      const client = assertControl();
      await client.command("players/cmd/seek", {
        player_id: await targetOf(),
        position: Math.max(0, Math.round(Number(seconds) || 0)),
      });
    },

    async setVolume(vol: number) {
      const client = assertControl();
      await client.command(
        options.groupVolume ? "players/cmd/group_volume" : "players/cmd/volume_set",
        {
          player_id: await targetOf(),
          volume_level: Math.max(0, Math.min(100, Math.round(Number(vol) || 0))),
        },
      );
    },

    isAvailable() {
      if (options.resolveTarget) return true; // 组的可用性由 GroupManager/成员派生
      const hit = getMaDeviceSync()?.currentDevices.find(
        (d) => d.kind === kind && d.deviceId === deviceId,
      );
      // 快照未就绪时不冒充离线：交给调用方按可用处理（与接口注释一致）。
      return hit ? hit.available : true;
    },

    async pollState(): Promise<PlayerState> {
      const base: PlayerState = {
        playerId,
        playbackState: PlaybackState.IDLE,
        position: 0,
        duration: 0,
        updatedAt: Date.now(),
      };
      // 组播放器（playerId = `group:<gid>`）：组状态只能由 MA 组队列的真实状态决定。
      // MA 会因为**某个成员**短暂离线/重连把组播放器标成 available=false，或读取瞬时
      // 失败 —— 这些都属于成员状态噪声，绝不能把组翻成 STOPPED（会被 PlaybackTracker
      // 当成「曲目结束」放行切歌/停组）。一律按 BUFFERING 瞬态报。
      const isGroupPlayer = playerId.startsWith("group:");
      try {
        const client = getMaClient();
        if (!client) {
          return isGroupPlayer
            ? { ...base, playbackState: PlaybackState.BUFFERING }
            : { ...base, unavailable: true };
        }
        const target = await targetOf();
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
    },
  };
}

/** MA 模式下设备台账里的同类设备（终端/播放器页展示用）。 */
export function listMaDevices(kind: MaDeviceKind): MaDiscoveredDevice[] {
  return (getMaDeviceSync()?.currentDevices ?? []).filter((d) => d.kind === kind);
}

/** 设备是否仍在 MA 设备台账里（插件工厂的归属校验）。 */
export function isMaDeviceKnown(kind: MaDeviceKind, deviceId: string): boolean {
  return (getMaDeviceSync()?.currentDevices ?? []).some(
    (d) => d.kind === kind && d.deviceId === deviceId,
  );
}
