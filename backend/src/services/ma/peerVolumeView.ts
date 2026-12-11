// ==================== 音量回显统一口径（MA-Only，v5.1.6） ====================
//
// 背景：v5.1.5 之前只有 sendspin 写成功会广播 `peer_volume_changed`，airplay /
// dlna / group 全靠客户端 2s 轮询 `/status` 才看到变化；而 MA 侧（设备旋钮 /
// MA UI / 其它客户端）改音量时 MF 完全不知情，WEB 与 HA 卡片的音量条会停在旧值。
//
// 本文件把「读」和「广播」收成两个单一入口，三个协议共用：
//   - `readPeerVolume(peerId)`：需要**权威实时值**的调用方用（MA live 优先，
//     读不到才按协议回落 MF 本地持久值）；
//   - `broadcastPeerVolume(peerId, patch)`：写成功后 / MA 事件回灌时广播。
//
// 口径边界（关键，勿混）：
//   - `peekMaPlayerVolume()` 的 30s TTL 同步镜像**只服务列表快照**
//     （decoratePeersForClient / 群组成员行），绝不当广播或 /status 的音量源 ——
//     镜像可能是写之前的旧值，会让「刚调完音量，另一台端还是旧值」。
//   - 广播是同步 emit，不能 await MA 网络读：所以 patch 必须带本次写入/事件带来的
//     权威值；只在缺省字段上按协议回落本地持久值，不再读 peek 镜像。
//
// 依赖纪律：ma/devices.ts 只用**动态** import 本文件（事件回灌），故这里静态
// import peer / group 不会形成静态加载环 —— 静态图里 devices 不指回本文件。
// 所有协议共用 `getPeerManager().notifyPeerVolume` 这一个出口，WS 层只订阅
// `peer_volume_changed`（services/ws/index.ts），不在本文件另造通道。
import { isMaBackend } from "./config.js";
import { readMaPlayerVolume } from "./playerVolume.js";
import { getSendspinDeviceVolume } from "../deviceRegistry/sendspinVolume.js";
import { getEventManager } from "../dlnaEventing.js";
import { getDeviceVolumeState, DEFAULT_SENDSPIN_VOLUME } from "../deviceRegistry/deviceState.js";
import { getAirPlayDevice } from "../deviceRegistry/airplayDevices.js";
import {
  getAirPlayVolumeState,
  defaultVolumeForDevice,
} from "../deviceRegistry/airplayVolumeState.js";
import { getGroupManager } from "../group/index.js";
import { getPeerManager, parsePeerId } from "../peer.js";

export interface PeerVolumeSnapshot {
  volume: number;
  muted: boolean;
  /** true = 取到 MA 实时值（在线）；false = 本地持久值兜底（离线/MA 未连）。 */
  online: boolean;
}

function clampVolume(raw: unknown): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? Math.round(raw) : 0;
  return Math.min(100, Math.max(0, n));
}

type ParsedPeerId = ReturnType<typeof parsePeerId>;

/** 同步兜底口径：仅用于广播 patch 的缺省字段，以及离线回显。
 *  优先级与 `readPeerVolume` 的 MA 分支一致（MA 分支在 async 路径里先试过）。 */
function localVolumeOf(parsed: NonNullable<ParsedPeerId>): PeerVolumeSnapshot {
  switch (parsed.kind) {
    case "sendspin":
      return getSendspinDeviceVolume(parsed.id);
    case "airplay": {
      const saved = getAirPlayVolumeState(parsed.id);
      return {
        volume: saved?.volume ?? defaultVolumeForDevice(getAirPlayDevice(parsed.id)),
        muted: saved?.muted ?? false,
        online: false,
      };
    }
    case "dlna": {
      // DLNA 没有本地持久音量行；MA 未连时回落 GENA 事件缓存的最后一帧
      // （setDlnaVolume 写成功会同步刷新它的 volume），再退 0/false。
      const evt = getEventManager().getEventState(parsed.id);
      return {
        volume: typeof evt?.volume === "number" ? evt.volume : 0,
        muted: typeof evt?.muted === "boolean" ? evt.muted : false,
        online: false,
      };
    }
    case "group": {
      const g = getGroupManager().get(parsed.id);
      return { volume: g?.volume ?? DEFAULT_SENDSPIN_VOLUME, muted: false, online: false };
    }
    default:
      return { volume: 0, muted: false, online: false };
  }
}

/** ③ 统一读入口：MA live → 各协议本地持久值兜底。
 *  sendspin 复用 `getSendspinDeviceVolumeLive`（MA 优先 + 持久库，契约含 online），
 *  airplay / dlna 直读 `readMaPlayerVolume`。组没有独立的 MA player 音量，
 *  直接返回组台账音量（其权威是成员扇出结果）。 */
export async function readPeerVolume(peerId: string): Promise<PeerVolumeSnapshot> {
  const parsed = parsePeerId(peerId);
  if (!parsed || parsed.kind === "local") return { volume: 0, muted: false, online: false };
  if (parsed.kind === "group") return localVolumeOf(parsed);
  if (isMaBackend()) {
    try {
      const ma = await readMaPlayerVolume(parsed.kind, parsed.id);
      if (ma) return { volume: clampVolume(ma.volume), muted: ma.muted, online: true };
    } catch { /* MA 读失败按离线兜底 */ }
  }
  return localVolumeOf(parsed);
}

/** ① 协议无关广播：所有协议写成功 / MA 事件回灌共用。
 *  patch 带全值时直接采用（写后回显的权威来源）；缺省字段按协议本地值兜底。
 *  local 实例不作为被控端，跳过。广播失败不影响写入。 */
export function broadcastPeerVolume(
  peerId: string,
  patch: { volume?: number; muted?: boolean },
): void {
  const parsed = parsePeerId(peerId);
  if (!parsed || parsed.kind === "local") return;
  // patch 带全值时完全不读本地（写后广播的常见情形），避免无谓的 DB/事件缓存访问。
  const needFallback = patch.volume === undefined || patch.muted === undefined;
  const cur = needFallback ? localVolumeOf(parsed) : null;
  const volume = patch.volume === undefined ? clampVolume(cur!.volume) : clampVolume(patch.volume);
  const muted = patch.muted === undefined ? !!cur!.muted : !!patch.muted;
  try { getPeerManager().notifyPeerVolume(peerId, volume, muted); }
  catch { /* 广播失败不影响写入 */ }
}
