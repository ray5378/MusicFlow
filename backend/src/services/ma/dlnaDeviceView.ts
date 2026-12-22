// DLNA 设备视图（MA-Only）
//
// 2026-12-10 native 整树删除（阶段二 A3）：本文件接管原 `services/dlna/control.ts`
// 里**仍然活着**的那一小块 —— 设备台账读面 / 状态回显 / 音量静音写 / 重扫 / MA→台账同步。
// 原 control.ts 的其余内容（SSDP 发现、SOAP AVTransport/RenderingControl、DIDL 元数据、
// gapless 预载、seek 落位校验 seekGuard、cast 会话与重投流）随 native 传输整块删除：
// 解码/设备控制/组同步全归 MA，MF 只在需要时读 MA 的 player 真相。
//
// 依赖方向：ma/* 只能读中立层台账（deviceRegistry）+ MA 客户端，不反向 import 协议子树。
import { PlaybackState } from "../player/types.js";
import { isMaBackend } from "./config.js";
import { resolvePlayerId } from "./player.js";
import { readMaPlayerStatus } from "./playerStatus.js";
import {
  peekMaPlayerVolume,
  readMaPlayerVolume,
  setMaPlayerMute,
  setMaPlayerVolume,
} from "./playerVolume.js";
import { rescanWithWake } from "./wake.js";
import { getCachedDevices } from "../deviceRegistry/index.js";
import { markDeviceOfflineInDb, upsertDeviceRow } from "../deviceRegistry/dlnaRecords.js";
import type { DlnaDevice } from "../deviceRegistry/types.js";
import { getEventManager } from "../dlnaEventing.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("DLNA");

/** 台账陈旧判定：与 native 发现同口径（10 min 无任何消息 → 视为离线）。
 *  MA 每 30s 会把 `players/all` 结果灌进来（`syncDlnaDevicesFromMa`），正常情况走不到这里；
 *  它只在 MA 掉线/连接中断时兜底，避免把「很久没更新」当成仍然在线。 */
const STALENESS_MS = 10 * 60 * 1000;

/** 状态回显形状（原 `dlna/control.ts::DeviceStatus`；DLNA 用 UPnP 状态词表，
 *  与 `/status` 的 evt 合并、HA 卡片、WS 推送同源，故保留字符串而非枚举）。 */
export interface DlnaDeviceStatus {
  state: string;      // PLAYING / PAUSED_PLAYBACK / STOPPED / TRANSITIONING
  position: number;   // seconds
  duration: number;   // seconds
  volume: number;     // 0-100
  muted: boolean;
  /** 当前曲（封面/歌词/队列视图用）。MA 只回 mediaUri，**不带歌曲元数据**，所以这条
   *  取 MF 自己的权威队列项；优先按 MA 实报的 mediaSongId 对齐（镜像 currentIndex
   *  可能滞后一拍），对不上再回落镜像下标。取不到就留空，不猜。 */
  media?: { songId: string; title?: string; artist?: string; album?: string; coverArt?: string };
  /** 实时当前曲 songId（MA mediaSongId，流转起点校正/客户端接回定位用）。 */
  songId?: string;
  trackUri?: string;
  updatedAt: number;
}

/** MF 权威队列里的当前项（设备队列以**裸 deviceId** 为键）。 */
async function mediaFromLocalQueue(
  deviceId: string,
  liveSongId?: string | null,
): Promise<DlnaDeviceStatus["media"]> {
  try {
    const { getQueueController } = await import("../player/index.js");
    const snap: any = getQueueController()?.snapshot?.(deviceId);
    const items = Array.isArray(snap?.items) ? snap.items : [];
    let idx = typeof snap?.currentIndex === "number" ? snap.currentIndex : -1;
    if (liveSongId) {
      const hit = items.findIndex((it: any) => it?.songId === liveSongId);
      if (hit >= 0) idx = hit;
    }
    const cur = idx >= 0 && idx < items.length ? items[idx] : undefined;
    if (!cur?.songId) return undefined;
    return { songId: cur.songId, title: cur.title, artist: cur.artist, album: cur.album, coverArt: cur.coverArt };
  } catch {
    return undefined;
  }
}

/** 设备视图（选择器 / 群组候选 / 播放器页的唯一数据源）。
 *  带陈旧标记：超过 STALENESS_MS 没被 MA 同步到的设备标离线。 */
export function listDlnaDevices(): DlnaDevice[] {
  const now = Date.now();
  for (const d of getCachedDevices()) {
    if (now - d.lastSeen > STALENESS_MS) d.available = false;
  }
  return getCachedDevices();
}

export function getDlnaDevice(deviceId: string): DlnaDevice | undefined {
  return getCachedDevices().find((d) => d.id === deviceId);
}

/** 台账口径的在线判定（`available` 由 MA 同步写入）。
 *  未知设备 **乐观返回 true**：它服务的是「要不要重投/续播」，与 native 时代
 *  `isDeviceAvailable` 同语义（原实现读 runtime 的 available 位，未知设备同样为 true）。 */
export function isDlnaDeviceAvailable(deviceId: string): boolean {
  const d = getDlnaDevice(deviceId);
  return d ? !!d.available : true;
}

/** 「拉列表时要不要后台补扫」。MA 常驻同步设备表（30s 一轮 + WS 事件），
 *  本进程不再做周期性 SSDP，因此**永不需要**补扫；保留入口只为调用方无需分支。 */
export function shouldRefreshDlnaDevices(): boolean {
  return false;
}

/** 「重新扫描」：唤醒 MA 真的查一轮（shim 唤醒窗口 → 一轮 SSDP），再重拉台账。
 *  旧实现是本进程 M-SEARCH；MA-Only 下本进程绝不启动 SSDP。
 *  返回重扫后的设备数（调用方拿它判断「有没有新设备」）。 */
export async function refreshDlnaDevices(): Promise<number> {
  try {
    return await rescanWithWake("dlna", () => getCachedDevices().length);
  } catch {
    /* 唤醒失败不抛：调用方只关心「重扫完了」 */
    return getCachedDevices().length;
  }
}

/** 设备状态回显（`/v1/peers/dlna:<id>/status`、`readPeerPositionSeconds` 等共用）。
 *
 *  MA-Only 下位置/播放态/音量的真相全在 MA player 上：`players/get` 的
 *  position/duration（秒）+ volume_level/volume_muted。读不到一律回落
 *  「STOPPED/0」—— 与 native 时代设备不在缓存时的早退口径一致，绝不冒充可用。
 */
export async function getDlnaDeviceStatus(deviceId: string): Promise<DlnaDeviceStatus> {
  const fallback: DlnaDeviceStatus = {
    state: "STOPPED", position: 0, duration: 0, volume: 0, muted: false, updatedAt: Date.now(),
  };
  if (!isMaBackend()) return fallback;
  try {
    const target = await resolvePlayerId("dlna", deviceId);
    const ps = await readMaPlayerStatus({ playerId: `dlna:${deviceId}`, resolveTarget: () => target });
    if (ps.unavailable) return fallback;
    // 音量/静音取 MA player 真相（players/get 的 volume_level / volume_muted），
    // 顺带刷新同步镜像供 peek 调用方用。读不到退 0/false —— 音量读失败不该把整条
    // 状态判成不可用（位置与播放态仍然有效）。
    const mv = await readMaPlayerVolume("dlna", deviceId);
    const liveSongId = ps.mediaSongId || undefined;
    const media = await mediaFromLocalQueue(deviceId, liveSongId);
    return {
      // UPnP 词表：MA 的 PAUSED → PAUSED_PLAYBACK，BUFFERING → TRANSITIONING（原实现同映射）。
      state: ps.playbackState === PlaybackState.PLAYING ? "PLAYING"
        : ps.playbackState === PlaybackState.PAUSED ? "PAUSED_PLAYBACK"
        : ps.playbackState === PlaybackState.BUFFERING ? "TRANSITIONING" : "STOPPED",
      position: ps.position,
      duration: ps.duration,
      volume: mv?.volume ?? 0,
      muted: mv?.muted ?? false,
      ...(media ? { media } : {}),
      ...(liveSongId ? { songId: liveSongId } : {}),
      ...(ps.mediaUri ? { trackUri: ps.mediaUri } : {}),
      updatedAt: ps.updatedAt,
    };
  } catch {
    return fallback;
  }
}

/** 音量写（MA `players/cmd/volume_set`，0..100 int；MA controllers/players/volume.py:55-57，
 *  与 ma/playerVolume.ts 同源）。成功后照 native 分支同一收尾写事件缓存 —— 这样
 *  `/status` 的 evt 合并、HA 与 WS 侧都不必区分后端。失败抛错，绝不返回假成功。 */
export async function setDlnaVolume(deviceId: string, volume: number): Promise<void> {
  const vol = Math.max(0, Math.min(100, Math.round(volume)));
  if (!(await setMaPlayerVolume("dlna", deviceId, vol))) throw new Error("MA 未连接，无法设置音量");
  getEventManager().setVolume(deviceId, vol);
}

/** 静音写（MA `players/cmd/volume_mute`，music_assistant/controllers/players/volume.py:198）。
 *  与音量相互独立：静音不改 Volume 值，取消静音后恢复原音量。 */
export async function setDlnaMute(deviceId: string, muted: boolean): Promise<void> {
  if (!(await setMaPlayerMute("dlna", deviceId, muted))) throw new Error("MA 未连接，无法设置静音");
  getEventManager().setMuted(deviceId, muted);
}

/** MA 音量镜像（`peek` 优先，未同步时实时读）。群组成员行/播放器页回显用。 */
export async function getDlnaVolume(deviceId: string): Promise<{ volume: number; muted: boolean }> {
  const peeked = peekMaPlayerVolume("dlna", deviceId);
  if (peeked) return peeked;
  const live = await readMaPlayerVolume("dlna", deviceId);
  return live ?? { volume: 0, muted: false };
}

/** MA 模式下的设备来源：用 MA `players/all` 的结果驱动同一份 DLNA 设备台账 + 表。
 *
 *  id 已在 MA 适配层归一（去掉 `uuid:`），与历史 SSDP 解析一致，因此既有行（别名/禁用）
 *  会被复用而不是分裂成两条。MA 模式没有 location / 控制地址 —— 播放由 MA 执行，
 *  这里只需要「设备台账 + 在线状态」。本轮未出现的设备置离线并保留。 */
export interface DlnaDiscoveredDevice {
  deviceId: string;
  name: string;
  available: boolean;
  manufacturer?: string;
  model?: string;
}

export function syncDlnaDevicesFromMa(list: readonly DlnaDiscoveredDevice[]): void {
  const cachedDevices = getCachedDevices();
  const now = Date.now();
  const seen = new Set<string>();
  for (const item of list) {
    if (!item.deviceId) continue;
    seen.add(item.deviceId);
    const idx = cachedDevices.findIndex((d) => d.id === item.deviceId);
    let dev: DlnaDevice;
    if (idx >= 0) {
      const prev = cachedDevices[idx];
      dev = { ...prev, name: item.name || prev.name, lastSeen: now, available: item.available };
      if (item.manufacturer) dev.manufacturer = item.manufacturer;
      if (item.model) dev.model = item.model;
      cachedDevices[idx] = dev;
    } else {
      dev = {
        id: item.deviceId,
        name: item.name || "未知设备",
        location: "",
        manufacturer: item.manufacturer,
        model: item.model,
        lastSeen: now,
        available: item.available,
      };
      cachedDevices.push(dev);
    }
    // upsertDeviceRow 固定写 available=1 并保留 alias/disabled；离线设备随后回落。
    upsertDeviceRow(dev);
    if (!item.available) {
      dev.available = false;
      markDeviceOfflineInDb(dev.id);
    }
  }
  for (const d of cachedDevices) {
    if (seen.has(d.id) || !d.available) continue;
    d.available = false;
    markDeviceOfflineInDb(d.id);
  }
  try { getEventManager().emitDeviceListChanged(cachedDevices.length); } catch { /* 广播失败不影响台账 */ }
  log.debug(`[DLNA] MA 同步 ${list.length} 台(台账 ${cachedDevices.length})`);
}
