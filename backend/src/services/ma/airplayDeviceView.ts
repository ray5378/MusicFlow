// AirPlay 设备视图（MA-Only）
//
// 2026-12-10 native 整树删除（阶段二 A3）：本文件接管原 `services/airplay/control.ts`
// 里**仍然活着**的那一小块读面 —— 设备列表 / 状态回显 / 服务启停 / 重扫。
// 原 control.ts 的其余内容（AP2 PIN 配对、native 传输、桥协议选择、hires/加密/密码/
// 传输模式五个偏好旋钮）随 native 传输整块删除：MA 管播后这些是 MA provider 的私有
// 旋钮，MF 再存一份只会与 MA 不一致（B4 裁决，见 docs/native删除-阶段二A-…md）。
//
// 依赖方向：ma/* 只能读中立层台账（deviceRegistry），不反向 import 协议子树。
import { PlaybackState } from "../player/types.js";
import { toDecisecond } from "../../utils/progressPrecision.js";
import { isMaBackend } from "./config.js";
import { peekMaPlayerVolume } from "./playerVolume.js";
import { rescanWithWake } from "./wake.js";
import {
  getAirPlayDevice,
  getAirPlayDevices,
  removeAirPlayDevice,
  type AirPlayDevice,
} from "../deviceRegistry/airplayDevices.js";
import {
  defaultVolumeForDevice,
  getAirPlayVolumeState,
  type AirPlayVolumeState,
} from "../deviceRegistry/airplayVolumeState.js";
import { sqlite } from "../../db/index.js";

export interface AirPlayDeviceStatus {
  available: boolean;
  name: string;
  playbackState: PlaybackState;
  position: number;
  duration: number;
  title?: string;
  artist?: string;
  album?: string;
  volume: number;
  muted: boolean;
  supportsRsa: boolean;
  updatedAt: number;
}

/** 音量权威顺序：MA 镜像（30s TTL）→ 持久库值 → 按设备家族缺省。
 *  MA 镜像优先是因为写音量已经走 MA（`setMaPlayerVolume`）；持久行只是重启兜底。 */
function volumeOf(dev: AirPlayDevice | undefined, deviceId: string): AirPlayVolumeState {
  const ma = peekMaPlayerVolume("airplay", deviceId);
  if (ma) return { volume: ma.volume, muted: ma.muted };
  const saved = getAirPlayVolumeState(deviceId);
  if (saved) return saved;
  return { volume: defaultVolumeForDevice(dev), muted: false };
}

/** 设备视图（选择器/群组候选/播放器页的唯一数据源）。
 *
 *  native 传输删掉后，这里只剩「台账 + 能力标记」；AP2 配对、加密、hires、传输模式、
 * RAOP 密码这些旋钮在 MA 模式下由 MA provider 承担，本进程不再持有，字段保留中性值
 * 只为不打断前端既有读取（前端实测零引用，见提交说明）。 */
export function listAirPlayDevices(): {
  id: string; name: string; alias: string; displayName: string;
  available: boolean; disabled: boolean; supportsRsa: boolean; am?: string;
  manufacturer?: string; deviceModel?: string;
  host: string; port: number;
  supportsAp2: boolean;
  ap2Capable: boolean;
  ap2Paired: boolean;
  ap2Only: boolean;
  supportsBuffered: boolean;
  supportsPtp: boolean;
  unsupportedReason?: string;
  selectable: boolean;
  ap2?: { features?: string; srcvers?: string; protovers?: string; gid?: string; flags?: string; model?: string };
  ap2LatencyMs: number;
  encryption: "auto" | "on" | "off";
  passwordRequired: boolean;
  passwordConfigured: boolean;
  streamingMode: "auto" | "raop" | "ap2-realtime" | "ap2-compat";
  hires: boolean;
  hiresSupported: boolean;
  timingCapability: "unknown" | "capable" | "none";
}[] {
  return getAirPlayDevices().map((d) => ({
    id: d.id,
    name: d.name,
    alias: d.alias || "",
    displayName: (d.alias || d.name).trim(),
    available: d.available,
    disabled: !!d.disabled,
    supportsRsa: d.supportsRsa,
    am: d.am,
    manufacturer: d.manufacturer,
    deviceModel: d.deviceModel,
    host: d.host,
    port: d.port,
    supportsAp2: !!d.supportsAp2,
    ap2Capable: !!d.supportsAp2,
    // AP2 配对归 MA provider：MF 不再以「是否配对」做准入，恒 false + 不参与 selectable。
    ap2Paired: false,
    ap2Only: false,
    supportsBuffered: false,
    supportsPtp: false,
    unsupportedReason: undefined,
    selectable: !d.disabled,
    ap2: d.ap2
      ? { features: d.ap2.features, srcvers: d.ap2.srcvers, protovers: d.ap2.protovers, gid: d.ap2.gid, flags: d.ap2.flags, model: d.ap2.model }
      : undefined,
    ap2LatencyMs: 0,
    encryption: "auto",
    passwordRequired: false,
    passwordConfigured: false,
    streamingMode: "auto",
    hires: false,
    hiresSupported: false,
    timingCapability: "unknown",
  }));
}

export function hasAirPlayDevice(deviceId: string): boolean {
  return !!getAirPlayDevice(deviceId);
}

/** AirPlay renderer 插件是否启用（plugins 表 airplay-renderer 行）。 */
export function isAirPlayEnabled(): boolean {
  try {
    const row = sqlite.prepare("SELECT enabled FROM plugins WHERE name = 'airplay-renderer'").get() as any;
    return !!row?.enabled;
  } catch {
    return false;
  }
}

/** 设备状态回显。
 *
 *  MA-Only 下本进程不再持有播放会话，`playbackState` 恒 IDLE、position/duration 恒 0；
 *  真正在播的状态由 `getBridgePeerStatus`（MA 读面）提供。这里保证的是
 *  「音量/静音/在线/名称」四项权威 —— 少了它，群组成员行会读到 undefined。 */
export function getAirPlayStatus(deviceId: string): AirPlayDeviceStatus {
  const dev = getAirPlayDevice(deviceId);
  const vol = volumeOf(dev, deviceId);
  return {
    available: !!dev?.available,
    name: dev?.name || deviceId,
    playbackState: PlaybackState.IDLE,
    position: 0,
    duration: 0,
    volume: vol.volume,
    muted: vol.muted,
    supportsRsa: !!dev?.supportsRsa,
    updatedAt: Date.now(),
  };
}

/** 统一 peer-status 形状（GET /v1/peers/:peerId/status 的 airplay 兜底）。 */
export function getAirPlayPeerStatus(deviceId: string): {
  state: string;
  position: number;
  duration: number;
  volume: number;
  muted: boolean;
  updatedAt: number;
  trackUri: string;
  media?: { songId: string; title?: string; artist?: string; album?: string; coverArt?: string };
} {
  const s = getAirPlayStatus(deviceId);
  return {
    state: s.playbackState,
    position: s.position,
    duration: s.duration,
    volume: s.volume,
    muted: s.muted,
    updatedAt: Date.now(),
    trackUri: "",
  };
}

/** AirPlay 设备播放状态（供 `/v1/peers/airplay:<dev>/status` 与 readPeerPositionSeconds 派生）。
 *
 *  返回 `null` = 非 MA 后端 / MA 未连接 / 未注册该设备 —— 调用方回落到设备会话视图
 *  （IDLE/STOPPED）。任何查询失败也返回 null：**状态查询绝不能反过来打断正在播放的会话**。
 *  （原 `services/airplay/protocolPlayer.ts` 同函数，随子树删除搬入 ma 层。） */
export async function getBridgePeerStatus(deviceId: string): Promise<{
  state: string;
  position: number;
  duration: number;
  media?: { songId: string; title?: string; artist?: string; album?: string; coverArt?: string };
} | null> {
  if (!isMaBackend()) return null;
  try {
    const { resolvePlayerId } = await import("./player.js");
    const { readMaPlayerStatus } = await import("./playerStatus.js");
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

/** 启动设备视图。MA-Only 下不启动任何 mDNS 浏览器（设备表由 MA 同步填充），
 *  幂等；保留该入口只为插件装配与停机路径对称。 */
export function startAirPlayService(): void {
  /* 无 native 发现可启动：MA 的 players/all 同步是唯一设备来源。 */
}

/** 关闭 AirPlay：清内存表 + 移除 peer + 注销 player。目标是零常驻资源。 */
export async function stopAirPlayService(): Promise<void> {
  try {
    const { getPeerManager } = await import("../peer.js");
    getPeerManager().removeAirPlayPeers();
  } catch { /* ignore */ }
  try {
    const { getQueueController } = await import("../player/index.js");
    getQueueController().unregisterAirPlayDevices();
  } catch { /* ignore */ }
  for (const d of Array.from(getAirPlayDevices())) {
    try { removeAirPlayDevice(d.id); } catch { /* ignore */ }
  }
}

/** 「重新扫描」：让 MA 真的查一轮（唤醒窗口 → 逐台定向查询 + TCP 探活），再重拉台账。
 *  旧实现是 native mDNS rescan；MA-Only 下本进程绝不启动 mDNS 浏览器。
 *  返回值 = 重扫后的设备数（调用方拿它判断「有没有新设备」）。 */
export async function rescanAirPlayDevices(_windowMs?: number): Promise<void> {
  try {
    await rescanWithWake("airplay", () => getAirPlayDevices().length);
  } catch {
    /* 唤醒失败不抛：调用方只关心「重扫完了」 */
  }
}
