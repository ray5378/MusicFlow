// DLNA MediaRenderer control + cast-session manager.
//
// Sends SOAP/UPnP actions to a device's AVTransport and RenderingControl
// services. Follows the same flow Music Assistant uses:
//   1. Stop (tolerate errors)   — avoids UPnP error 705 "transport locked"
//   2. SetAVTransportURI          — set the stream URL + DIDL-Lite metadata
//   3. wait_for_can_play          — poll GetTransportInfo until not TRANSITIONING
//   4. Play                       — start playback
//
// Gapless enqueue: if the device advertises SetNextAVTransportURI in its
// AVTransport SCPD, the next track is preloaded via SetNextAVTransportURI so
// the device switches tracks natively without a gap. A state poller (or GENA
// event subscription, see eventing.ts) detects the track change and refills
// the next slot.
//
// The stream URL points at this server's dedicated, token-auth-free
// `/rest/dlna/stream/:token` endpoint so the renderer can pull bytes directly.
import { randomBytes } from "crypto";
import os from "os";
import { discoverDlnaDevices, fetchDeviceAtLocation, lastScanWasErrored, onSsdpEvent, clearAliveEmit, DlnaDevice } from "./discovery.js";
import { DISCOVERY_CACHE_TTL_MS } from "./scanPolicy.js";
import { getEventManager } from "./eventing.js";
import { PlaybackState, type ProtocolPlayer, type PlayerState, type QueueItem } from "../player/types.js";
import { normalizePlayContext, type PlayContext, type PlayBridge, type PlayMediaOptions } from "../player/playContext.js";
import { sqlite } from "../../db/index.js";
import { getSetting, setSetting } from "../settings.js";
import { getPlaybackSpeed, normalizePlaybackSpeed, contentToStreamSec, streamToContentSec } from "../player/playbackSpeed.js";
import { getFlowProgress, flowRelativeContentSec } from "../player/flowProgress.js";
import { createLogger } from "../../utils/logger.js";
import { isMaBackend } from "../ma/config.js";
// P2: MA-only 下 DLNA 设备无 SOAP 控制地址，状态改走 MA provider（非 MA 保留原 SOAP 路径）。
import { resolvePlayerId } from "../ma/player.js";
import { readMaPlayerStatus } from "../ma/playerStatus.js";
import { readMaPlayerVolume, setMaPlayerMute, setMaPlayerVolume } from "../ma/playerVolume.js";
// P0 纯搬迁：base URL 解析已移到 services/baseUrl.ts，此处 re-export 保持旧 import/mock 路径可用。
import { CURRENT_PORT, isPrivateLanHostname, recordBaseUrl, getEffectiveBaseUrl } from "../baseUrl.js";
export { isPrivateLanHostname, recordBaseUrl, getEffectiveBaseUrl };
// P1 纯搬迁：设备台账已移到 services/deviceRegistry，此处别名持有同一数组引用。
import { cachedDevices, getCachedDevices } from "../deviceRegistry/index.js";
export { getCachedDevices };
import {
  type SeekGuard,
  SEEK_GUARD_MS,
  seekGuardExpired,
  seekExpectedPosition,
  isSeekReadingStale,
} from "./seekGuard.js";

// ==================== base URL resolution (DLNA 拉流地址) ====================
// DLNA 设备需要回连本服务的 /rest/dlna/stream/:token 拉取音频流,因此 streamUrl
// 必须是设备在局域网内可达的地址(不能是 0.0.0.0 / localhost)。
//
// 两条路径产生 cast:
//   1. HTTP 触发(首次投屏 / 手动 next/prev)—— 路由层能从请求 Host 头推导正确地址;
//   2. 内部触发(自动切歌 / 卡死重试 / 重启续播)—— 没有 HTTP 上下文。
//
// 曾经内部路径直接用 `env 或 http://0.0.0.0:${PORT}` 兜底,0.0.0.0 设备无法访问
// → 设备一直收不到流 → 乐观窗口 5s 超时 → stalled 重播当前首 → 死循环(用户看到的
// "自动下一首等待很久且无法播放")。这里统一收敛到同一个解析函数:
//   DLNA_BASE_URL 环境变量 > 最近一次 HTTP 请求推导的地址 > 自动探测本机 LAN IP。

/** localhost / 0.0.0.0 / 127.x 等设备永远拉不到的主机名。 */
const LOOPBACK_RE = /^(localhost|0\.0\.0\.0|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|\[::1\])$/i;

/** Host 头推导的主机名能否用于 DLNA 拉流:必须可路由(非回环 IP 或带点主机名)。 */
const log = createLogger("DLNA");
export function isRoutableHostname(hostname: string): boolean {
  if (!hostname) return false;
  const h = hostname.replace(/^\[/, "").replace(/\]$/, "").trim();
  if (!h || LOOPBACK_RE.test(h)) return false;
  // 无点号的单标签名(如 "server")DLNA 设备无法保证解析,拒绝。
  if (!h.includes(".")) return false;
  return true;
}


const AV_TRANSPORT = "urn:schemas-upnp-org:service:AVTransport:1";
const RENDERING_CONTROL = "urn:schemas-upnp-org:service:RenderingControl:1";

// Build a SOAP envelope body for a UPnP action.
function soapEnvelope(service: string, action: string, args: Record<string, string>): string {
  const inner = Object.entries(args)
    .map(([k, v]) => `<${k}>${v}</${k}>`)
    .join("");
  return `<?xml version="1.0" encoding="utf-8"?>` +
    `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ` +
    `s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">` +
    `<s:Body><u:${action} xmlns:u="${service}">${inner}</u:${action}></s:Body></s:Envelope>`;
}

// Escape XML text content (used for tag values, not for the whole envelope
// because args may contain pre-built DIDL-Lite metadata).
function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

class SoapError extends Error {
  constructor(public action: string, message: string) { super(message); }
}

// Send a SOAP action to a control URL. Returns the raw XML response text.
// Throws SoapError on network failure or UPnP fault so callers can react
// (e.g. mark the device for polling fallback).
async function soapCall(controlUrl: string, service: string, action: string, args: Record<string, string>): Promise<string> {
  const body = soapEnvelope(service, action, args);
  let resp: Response;
  try {
    resp = await fetch(controlUrl, {
      method: "POST",
      headers: {
        "Content-Type": `text/xml; charset="utf-8"`,
        "SOAPAction": `"${service}#${action}"`,
      },
      body,
      signal: AbortSignal.timeout(8000),
    });
  } catch (e: any) {
    throw new SoapError(action, e.message || "network error");
  }
  const text = await resp.text();
  // UPnP fault: <s:Fault>...<errorDescription>...</errorDescription>
  if (/<s:Fault[\s\S]*<\/s:Fault>/i.test(text) || /errorCode/i.test(text)) {
    const code = text.match(/<errorCode>([^<]*)<\/errorCode>/i)?.[1].trim();
    const desc = text.match(/<errorDescription>([^<]*)<\/errorDescription>/i)?.[1].trim();
    throw new SoapError(action, `UPnP error ${code || "?"}: ${desc || "fault"}`);
  }
  return text;
}

// Build DIDL-Lite metadata for a single audio track, including album art.
// The albumArtUri is optional and only added when the song has cover art;
// it must be an absolute URL the renderer can fetch without auth (the
// /rest/getCoverArt endpoint is already public — see index.ts middleware).
function buildDidlLite(opts: {
  title: string; artist?: string; album?: string;
  uri: string; mime: string; albumArtUri?: string;
}): string {
  const { title, artist, album, uri, mime, albumArtUri } = opts;
  const protocolInfo = `http-get:*:${mime}:DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000`;
  return `&lt;DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/"` +
    ` xmlns:dc="http://purl.org/dc/elements/1.1/"` +
    ` xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/"&gt;` +
    `&lt;item id="1" parentID="0" restricted="1"&gt;` +
    `&lt;dc:title&gt;${escapeXml(title)}&lt;/dc:title&gt;` +
    (artist ? `&lt;dc:creator&gt;${escapeXml(artist)}&lt;/dc:creator&gt;` : "") +
    (album ? `&lt;upnp:album&gt;${escapeXml(album)}&lt;/upnp:album&gt;` : "") +
    (albumArtUri ? `&lt;upnp:albumArtURI&gt;${escapeXml(albumArtUri)}&lt;/upnp:albumArtURI&gt;` : "") +
    `&lt;upnp:class&gt;object.item.audioItem.musicTrack&lt;/upnp:class&gt;` +
    `&lt;res protocolInfo="${protocolInfo}"&gt;${escapeXml(uri)}&lt;/res&gt;` +
    `&lt;/item&gt;&lt;/DIDL-Lite&gt;`;
}

// ==================== Cast session ====================

export interface CastSession {
  token: string;          // used in /rest/dlna/stream/:token
  songId: string;
  deviceId: string;
  createdAt: number;
  expiresAt: number;      // session validity (ms epoch)
}

// In-memory cast sessions + cached device list.
const sessions = new Map<string, CastSession>();
const SESSION_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

// P1: cachedDevices 已移到 deviceRegistry（上方 import 的别名即同一数组引用）。
let lastDiscovery = 0;

// Per-device runtime state: whether it supports gapless enqueue, whether the
// next track is already preloaded, and an availability flag used by the
// background poller. Mirrors MA's DLNAPlayer attributes.
export interface CurrentMedia {
  songId: string;
  title: string;
  artist?: string;
  album?: string;
  coverArt?: string;
}

interface DeviceRuntime {
  supportsEnqueue?: boolean;   // device advertises SetNextAVTransportURI
  nextEnqueued?: boolean;      // a next track is already set on the device
  available: boolean;          // last SOAP call succeeded
  forcePoll: boolean;          // GENA subscription failed → fall back to polling
  lastSeen: number;            // ms epoch of last successful contact
  currentMedia?: CurrentMedia; // track currently loaded on the device
  suppressAutoNext?: boolean;  // set by stop()/queue.clear to avoid auto-advance
  /** SOAP `Seek`(REL_TIME)对该设备**无效**:落位校验连续无法进行(设备恒报
   *  RelTime=0)或连续未落位。置位后 seek 改走「重投流重建」(MA play_index 语义)。 */
  unreliableSeek?: boolean;
  /** 连续「设备不报位置,落位校验无从进行」的次数(见 verifySeekLanding)。 */
  seekNoReportCount?: number;
  /** 上次投屏参数。seek 需要**重建流**时复用它(songId/标题/mime/封面),避免
   *  重投时丢元数据 —— 重投必须是完整的一次 SetAVTransportURI。 */
  lastCastOptions?: CastOptions;
  /** 当前这条**实际在出流**音频的倍速(2026-11-14;1=原速)。
   *
   *  为什么记在运行时而不是每次读注册表:注册表是「偏好」,用户可能已经改了偏好
   *  但这次 cast 还没重建(起播在途) —— 此刻设备放着的仍是旧倍速的流,进度换算
   *  必须按**实际流**换算,否则会超前/滞后。castToDevice 每次都会覆写它。 */
  castSpeed?: number;
  /** 本次 cast 的**内容秒**起播偏移（timeOffset）。设备 RelTime 从本次 URI 起点
   *  计数（0 起），换算内容位置时必须补上它，否则变速/流转重投后进度从 0 重爬。 */
  castContentOffsetSec?: number;
}
const runtimes = new Map<string, DeviceRuntime>();

/**
 * 出流侧应采用的倍速（2026-11-14）。
 *
 * 优先 `castSpeed`（本次 cast 实际下发的倍速），否则回退到设备偏好。
 * 为什么出流必须读 castSpeed：组内 DLNA 成员由组 player **显式**传组倍速 cast，
 * 若出流侧仍按设备自己的偏好生成音频，就会出现「cast 记的是 1.5x（进度按 1.5x 换算），
 * 实际音频却是 1x」—— 组内同速也直接破功。
 */
export function getCastPlaybackSpeed(deviceId: string): number {
  return runtimeOf(deviceId).castSpeed ?? getPlaybackSpeed(deviceId);
}

// ==================== 活跃出流登记（存活判定的硬证据）====================
// 「设备正在拉我们的流」比 SSDP / SOAP 都硬：字节真的在往外走。出流侧每写一块就
// 登记一次（见 routes/rest/index.ts::noteActivityStream），发现侧据此**豁免离线判定**
// —— 否则一台正在放歌的音箱会因为某轮没回 M-SEARCH（固件忙）或 description 拉取超时
// 就从 Web / HA 卡片 / App 三端列表里消失（用户报的现象）。
//
// 键是 peerId（`dlna:<deviceId>`），与出流侧已知的 deviceId 对齐；条目数受设备数约束，
// 且 refreshDevices 每次顺带清掉已不在缓存里的键，不会无限增长。
const peerActivityAt = new Map<string, number>();

/** 登记一次「该 peer 正在出流」。空串忽略（HTTP 侧可能没有 peerId）。 */
export function notePeerActivity(peerId: string, at: number = Date.now()): void {
  if (peerId) peerActivityAt.set(peerId, at);
}

/** 该 peer 是否在 `windowMs` 内有过出流活动。 */
export function peerActiveWithin(peerId: string, windowMs: number): boolean {
  const t = peerActivityAt.get(peerId);
  return !!t && Date.now() - t <= windowMs;
}

/** 出流活跃豁免窗口：设备在此窗口内拉过流 ⇒ 视为在线（覆盖一次正常的曲间停顿）。 */
const ACTIVE_STREAM_GRACE_MS = 90_000;
/** 抖动宽限：距上次成功发现不足此值 ⇒ 本轮不做离线判定（单轮漏报不算离线）。 */
const OFFLINE_GRACE_MS = 90_000;

function runtimeOf(deviceId: string): DeviceRuntime {
  let r = runtimes.get(deviceId);
  if (!r) { r = { available: true, forcePoll: false, lastSeen: Date.now() }; runtimes.set(deviceId, r); }
  return r;
}

/** 「该设备 SOAP Seek 无效」的持久化键。
 *
 * 运行时标记 `unreliableSeek` 只在进程内存里,容器/服务重启后会重新走一遍
 * 「试 SOAP → 校验失败 2 次 → 降级」的学习过程 —— 每次重启的头两三次拖动都是坏的。
 * 判定结论一旦得出就是设备的固件属性(MUZO/HiVi 播实时转码流恒回 RelTime=0),
 * 不会随时间变化,所以落库一次即可:重启后首次 seek 就直接走重投流。 */
function unreliableSeekKey(deviceId: string): string {
  return `dlna.seek.unreliable.${deviceId}`;
}

/** 该设备的 SOAP Seek 是否已被判定为无效(内存标记 + 持久化,二者取或)。 */
function isSeekUnreliable(deviceId: string): boolean {
  const rt = runtimeOf(deviceId);
  if (rt.unreliableSeek) return true;
  try {
    if (getSetting(unreliableSeekKey(deviceId), "0") === "1") {
      rt.unreliableSeek = true;   // 回填内存,后续不再查库
      return true;
    }
  } catch { /* 设置不可读时退化为纯内存判定 */ }
  return false;
}

// ==================== Public API ====================

/** 正在进行的扫描：并发触发（定时器 / REST / WS 补扫）共享同一次结果，避免重复扫。 */
let refreshInFlight: Promise<DlnaDevice[]> | null = null;

export async function refreshDevices(timeoutMs = 4000): Promise<DlnaDevice[]> {
  // MA 模式:设备由 MA 发现(services/ma/devices.ts),这里绝不能再发 SSDP 扫描 ——
  // 两套发现会把对方刚写入的设备判离线。
  if (isMaBackend()) return cachedDevices;
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = doRefreshDevices(timeoutMs).finally(() => { refreshInFlight = null; });
  return refreshInFlight;
}

async function doRefreshDevices(timeoutMs: number): Promise<DlnaDevice[]> {
  const discovered = await discoverDlnaDevices(timeoutMs);
  lastDiscovery = Date.now();
  const live = new Set(discovered.map(d => d.id));
  // Upsert discovered devices into the cache + DB (online).
  for (const d of discovered) {
    const idx = cachedDevices.findIndex(x => x.id === d.id);
    if (idx >= 0) {
      cachedDevices[idx] = { ...cachedDevices[idx], ...d, available: true };
      upsertDeviceRow(cachedDevices[idx]);
    } else {
      cachedDevices.push({ ...d, available: true });
      upsertDeviceRow(cachedDevices[cachedDevices.length - 1]);
    }
  }
  // Devices that vanished → keep them listed but mark unavailable (offline).
  // Offline devices stay visible so the user can manage (rename/delete) them.
  //
  // ⚠️ 判离线前必须过三道闸 —— 每一道都对应一种「设备其实活着」的证据。缺了它们
  // 就会出现「歌在放、播放器却从列表消失」（用户报的现象：三端都 .filter(available)
  // 一剪，设备直接不见了）。三道都不过才真的判离线。
  const nowMs = Date.now();
  if (lastScanWasErrored()) {
    // ④ 消毒：本轮扫描 socket 出错、提前返回空集 —— 结果不可信，整轮不做离线判定，
    // 否则一次瞬时错误就把全网设备打成离线。
    log.warn("[discovery] 本轮扫描 socket 出错（结果不可信）→ 跳过离线判定");
  } else {
    for (const d of cachedDevices) {
      if (live.has(d.id) || !d.available) continue;
      // ① 正在拉我们的流 ⇒ 活着（最强的存活证据），仅续 lastSeen。
      if (peerActiveWithin(`dlna:${d.id}`, ACTIVE_STREAM_GRACE_MS)) {
        d.lastSeen = nowMs;
        log.debug(`[discovery] ${d.id} 本轮未回应 M-SEARCH，但正在出流 → 保持在线`);
        continue;
      }
      // ② 抖动宽限：最近刚看到过它，单轮漏报不判离线。
      if (nowMs - d.lastSeen < OFFLINE_GRACE_MS) continue;
      // ③ 定向补探：location 已知就直接拉 description.xml，**不依赖 SSDP**
      //    （部分 MUZO/Linkplay 固件在播放/上电窗口内根本不回 M-SEARCH）。
      if (d.location) {
        const probed = await fetchDeviceAtLocation(d.location);
        if (probed?.avTransportUrl) {
          const idx = cachedDevices.indexOf(d);
          if (idx >= 0) {
            cachedDevices[idx] = { ...d, ...probed, available: true };
            upsertDeviceRow(cachedDevices[idx]);
          }
          log.info(`[discovery] ${d.id} 未回应 M-SEARCH，但 HTTP 补探成功 → 保持在线`);
          continue;
        }
      }
      log.info(`[discovery] ${d.id} 判离线（SSDP 无回应 + HTTP 补探失败，距上次成功 ${Math.round((nowMs - d.lastSeen) / 1000)}s）`);
      d.available = false;
      markDeviceOfflineInDb(d.id);
    }
  }
  // Prune per-device runtime state for devices that are no longer in the
  // discovered list, so the in-memory `runtimes` map doesn't grow without
  // bound on long-running servers. Unconditional id-based sweep (no size
  // comparison): a device that went offline while another came online keeps
  // the count equal but must still be evicted.
  for (const [deviceId] of runtimes) {
    if (!live.has(deviceId)) runtimes.delete(deviceId);
  }
  // 同样清掉已经不在缓存里的出流活跃登记（设备被删除/禁用后不再需要）。
  for (const key of peerActivityAt.keys()) {
    const id = key.startsWith("dlna:") ? key.slice(5) : "";
    if (id && !cachedDevices.some((x) => x.id === id)) peerActivityAt.delete(key);
  }
  // Notify subscribers (WS layer) that the device list may have changed.
  getEventManager().emitDeviceListChanged(cachedDevices.length);
  return cachedDevices;
}

// ==================== 设备持久化(dlna_devices) ====================
// 设备记录持久化到 DB:离线设备不删除,供「播放器」页管理(重命名/删除)。
// alias 由用户设置;发现流程只更新原始字段,不覆盖 alias / first_seen。

function isoNow(): string { return new Date().toISOString(); }

function upsertDeviceRow(d: DlnaDevice): void {
  const now = isoNow();
  const existing = sqlite.prepare("SELECT alias, first_seen, disabled FROM dlna_devices WHERE id = ?").get(d.id) as any;
  const alias = existing?.alias || d.alias || "";
  const firstSeen = existing?.first_seen || now;
  sqlite.prepare(`
    INSERT INTO dlna_devices (id, name, alias, manufacturer, model, first_seen, last_seen, available, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      manufacturer = excluded.manufacturer,
      model = excluded.model,
      last_seen = excluded.last_seen,
      available = 1,
      updated_at = excluded.updated_at
  `).run(d.id, d.name, alias, d.manufacturer || "", d.model || "", firstSeen, now, now);
  // Re-attach the preserved alias + disabled flag to the in-memory device.
  // 发现流程永不覆盖 disabled(用户手动禁用的设备,SSDP 重发现/重启后依然禁用)。
  d.alias = alias || undefined;
  d.disabled = !!existing?.disabled;
}

function markDeviceOfflineInDb(deviceId: string): void {
  sqlite.prepare("UPDATE dlna_devices SET available = 0, updated_at = ? WHERE id = ?").run(isoNow(), deviceId);
}

// 设置用户自定义显示名(alias)。空串 = 恢复使用原始名。同步 DB + 内存缓存,
// 并通过 device_list_changed 广播触发 peer reconcile(播放控件/HA 卡片显示名更新)。
// 返回更新后的设备(找不到返回 undefined)。
// 从 DB 读回一条设备并构造成 DlnaDevice(供仅存于 DB、尚未进缓存的写操作返回最新状态)。
// 与 loadPersistedDevices 同构图,保证缓存缺失场景下"写后读回"的对象与发现流程加载的一致。
function readDlnaDeviceRow(id: string): DlnaDevice | undefined {
  const row = sqlite.prepare(
    "SELECT id, name, alias, manufacturer, model, last_seen, disabled FROM dlna_devices WHERE id = ?"
  ).get(id) as any;
  if (!row) return undefined;
  return {
    id: row.id,
    name: row.name || "未知设备",
    alias: row.alias || undefined,
    location: "",
    manufacturer: row.manufacturer || undefined,
    model: row.model || undefined,
    lastSeen: row.last_seen ? Date.parse(row.last_seen) || 0 : 0,
    available: false,
    disabled: !!row.disabled,
  };
}

export function setDeviceAlias(deviceId: string, alias: string): DlnaDevice | undefined {
  if (!cachedDevices.some(d => d.id === deviceId) &&
      !sqlite.prepare("SELECT 1 FROM dlna_devices WHERE id = ?").get(deviceId)) return undefined;
  sqlite.prepare("UPDATE dlna_devices SET alias = ?, updated_at = ? WHERE id = ?")
    .run(alias, isoNow(), deviceId);
  const dev = cachedDevices.find(d => d.id === deviceId);
  if (dev) dev.alias = alias || undefined;  // 缓存命中:就地更新显示名
  getEventManager().emitDeviceListChanged(cachedDevices.length);
  // 缓存命中直接返回;仅存于 DB(尚未被 loadPersistedDevices 加载进缓存)的设备写库已成功,
  // 但缓存里没有 → 从 DB 读回最新状态返回,否则调用方拿到 undefined 会按"找不到设备"返回 404
  // (改个名却 404 是反直觉的;DB-only 常见于离线/禁用后仅留记录的设备)。
  return dev ?? readDlnaDeviceRow(deviceId);
}

// 禁用/启用 DLNA 设备:写 DB + 内存缓存,并通过 device_list_changed 广播触发
// peer reconcile(禁用 → 移除 peer,启用 → 重新注册)。返回更新后的设备(找不到返回 undefined)。
// 注意:禁用只负责状态与广播;停止播放/清队列/移除群组成员由路由层(setDisabled 端点)处理。
export function setDeviceDisabled(deviceId: string, disabled: boolean): DlnaDevice | undefined {
  if (!cachedDevices.some(d => d.id === deviceId) &&
      !sqlite.prepare("SELECT 1 FROM dlna_devices WHERE id = ?").get(deviceId)) return undefined;
  const now = isoNow();
  // UPSERT:DB 已有行只改 disabled/updated_at(不动 name/alias 等);无行则补一行
  // (边界:设备仅在内存缓存、尚未被发现流程持久化时,禁用动作也必须落库)。
  sqlite.prepare(`
    INSERT INTO dlna_devices (id, name, alias, manufacturer, model, first_seen, last_seen, available, disabled, updated_at)
    VALUES (?, '', '', '', '', ?, ?, 0, ?, ?)
    ON CONFLICT(id) DO UPDATE SET disabled = excluded.disabled, updated_at = excluded.updated_at
  `).run(deviceId, now, now, disabled ? 1 : 0, now);
  const dev = cachedDevices.find(d => d.id === deviceId);
  if (dev) dev.disabled = disabled;
  getEventManager().emitDeviceListChanged(cachedDevices.length);
  // 同 setDeviceAlias:DB-only 设备写库成功后从 DB 读回返回,避免返回 undefined 被调用方误判 404。
  return dev ?? readDlnaDeviceRow(deviceId);
}

// 设备是否被禁用(内存缓存优先,DB 兜底——用于 cast/控制链路的防绕过校验)。
export function isDeviceDisabled(deviceId: string): boolean {
  const dev = cachedDevices.find(d => d.id === deviceId);
  if (dev) return !!dev.disabled;
  const row = sqlite.prepare("SELECT disabled FROM dlna_devices WHERE id = ?").get(deviceId) as any;
  return !!row?.disabled;
}

// 彻底删除设备:DB 行 + 内存缓存 + runtimes。队列/peer/群组成员由路由层处理。
// 返回设备之前是否存在。
export function deleteDeviceRecord(deviceId: string): boolean {
  const existed = cachedDevices.some(d => d.id === deviceId) ||
    !!sqlite.prepare("SELECT 1 FROM dlna_devices WHERE id = ?").get(deviceId);
  const idx = cachedDevices.findIndex(d => d.id === deviceId);
  if (idx >= 0) cachedDevices.splice(idx, 1);
  runtimes.delete(deviceId);
  sqlite.prepare("DELETE FROM dlna_devices WHERE id = ?").run(deviceId);
  return existed;
}

// 启动时从 DB 恢复持久化设备(离线设备也在列表中,用户可手动管理)。
// 注意:恢复的设备没有 description 缓存(无 location/control URL),无法立即播放,
// 因此一律按离线处理;等首次 M-SEARCH 扫描或 SSDP alive 到达后再置为在线。
export function loadPersistedDevices(): void {
  const rows = sqlite.prepare(
    "SELECT id, name, alias, manufacturer, model, last_seen, disabled FROM dlna_devices"
  ).all() as any[];
  for (const r of rows) {
    if (cachedDevices.some(d => d.id === r.id)) continue;
    cachedDevices.push({
      id: r.id,
      name: r.name || "未知设备",
      alias: r.alias || undefined,
      location: "",
      manufacturer: r.manufacturer || undefined,
      model: r.model || undefined,
      lastSeen: r.last_seen ? Date.parse(r.last_seen) || 0 : 0,
      available: false,
      disabled: !!r.disabled,
    });
  }
}

// 设备显示名:alias || name(播放控件 / HA 卡片 / 群组页统一用它)。
export function deviceDisplayName(d: DlnaDevice): string {
  return (d.alias || d.name || d.id).trim();
}


/** MA 模式下的设备来源：用 MA `players/all` 的结果驱动同一份 DLNA 设备缓存 + 表。
 *
 * id 已在 MA 适配层归一（去掉 `uuid:`），与 SSDP 解析一致，因此既有行（别名/禁用）
 * 会被复用而不是分裂成两条。MA 模式没有 location / 控制地址 —— 播放由 MA 执行，
 * 这里只需要「设备台账 + 在线状态」。本轮未出现的设备置离线并保留。 */
export interface DlnaDiscoveredDevice {
  deviceId: string;
  name: string;
  available: boolean;
  manufacturer?: string;
  model?: string;
}

export function syncDlnaDevicesFromMa(list: readonly DlnaDiscoveredDevice[]): void {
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
  getEventManager().emitDeviceListChanged(cachedDevices.length);
}

// ==================== Real-time SSDP wiring ====================
// The passive SSDP listener (discovery.ts) sees ssdp:alive / ssdp:byebye the
// moment a device comes online / goes offline. Without this wiring those
// announcements only landed in the listener's internal map and the cache was
// refreshed solely by the 5-min M-SEARCH sweep — so a device that had just
// powered on stayed invisible to clients (Web/App/HA card) for minutes.
// Here we: fetch its description immediately, upsert the cache, and emit
// device_list_changed → peer reconcile → WS peer_registered/peer_available →
// the HA card / Web switcher show (or dim) the device in real time.
/** 实时 alive 的 description 抓取退避（首次立即，其后 0.8s / 2s / 5s，总跨度 ≈7.8s）。
 *
 * 设备刚上电 / 刚被第三方 App 拉起时，SSDP 通告常常早于它内嵌 HTTP 服务就绪，
 * 首次抓 description 极易失败（240 真机实测 HiVi 在播放窗口内持续 `fetch failed`）。
 * 单次失败就放弃 ⇒ 这次上线事件被白扔，用户要等下一轮扫描才看到设备（实测 85s）。
 * 用一小段退避重试把「设备已宣告、服务还没起来」的窗口覆盖掉。 */
const ALIVE_FETCH_BACKOFF_MS = [0, 800, 2000, 5000];
const aliveRetryWait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function fetchAliveDevice(location: string): Promise<DlnaDevice | null> {
  for (let i = 0; i < ALIVE_FETCH_BACKOFF_MS.length; i++) {
    if (ALIVE_FETCH_BACKOFF_MS[i] > 0) await aliveRetryWait(ALIVE_FETCH_BACKOFF_MS[i]);
    const d = await fetchDeviceAtLocation(location);
    if (d) return d;
  }
  return null;
}

let ssdpRealtimeWired = false;
export function wireSsdpRealtime(): void {
  if (ssdpRealtimeWired) return;
  ssdpRealtimeWired = true;
  onSsdpEvent(async (e) => {
    try {
      if (e.type === "alive") {
        const d = await fetchAliveDevice(e.location);
        if (!d) {
          // 重试全部失败 → 放开去抖，让设备后续通告 / 下一轮扫描立刻接管，
          // 而不是白等一个 60s 去抖周期（旧行为：这一次上线窗口直接作废）。
          clearAliveEmit(e.location);
          log.debug(`[SSDP] alive 拉取 description 失败（已重试 ${ALIVE_FETCH_BACKOFF_MS.length - 1} 次）：${e.location}`);
          return;
        }
        const idx = cachedDevices.findIndex((x) => x.id === d.id);
        const wasAvailable = idx >= 0 ? cachedDevices[idx].available : false;
        if (idx >= 0) {
          cachedDevices[idx] = { ...cachedDevices[idx], ...d, available: true };
          upsertDeviceRow(cachedDevices[idx]);
        } else {
          cachedDevices.push(d);
          upsertDeviceRow(d);
        }
        // 只在「新设备」或「离线→上线」时广播,避免周期性通告反复刷屏。
        if (idx < 0 || !wasAvailable) getEventManager().emitDeviceListChanged(cachedDevices.length);
      } else {
        // byebye:设备明确下线——标记离线并保留在列表/DB(供「播放器」页管理),
        // 不再从缓存移除。USN 首段即 UDN,与设备 id 一致。
        const dev = cachedDevices.find((x) => x.id === e.udn);
        if (dev && dev.available) {
          dev.available = false;
          markDeviceOfflineInDb(dev.id);
          getEventManager().emitDeviceListChanged(cachedDevices.length);
        }
      }
    } catch { /* realtime update failures are non-fatal */ }
  });
}

export function shouldRefreshDevices(): boolean {
  return Date.now() - lastDiscovery > DISCOVERY_CACHE_TTL_MS;
}

export function getDevice(deviceId: string): DlnaDevice | undefined {
  return cachedDevices.find(d => d.id === deviceId);
}

/**
 * 该设备此刻是否在**发现缓存**里(有可用的 AVTransport 控制地址)。
 *
 * 与 `isDeviceAvailable` 不是一回事,别互相替代:`isDeviceAvailable` 读的是 `runtimes`
 * 里的 `available` 位,而且**对未知设备乐观返回 true**(它服务的是"要不要重投/续播"),
 * 而这里服务的是"我到底有没有这台设备的真实读数"。`getDeviceStatus` 的早退分支正是用
 * `!device?.avTransportUrl` 冒充 `STOPPED`,所以出流侧要区分「设备真停了」与「我还没发现它」,
 * 判据只能是这一个。
 *
 * `devices` 可注入(缺省用模块的发现缓存)—— 让这条判定能被单测直接钉住,不必去 mock
 * 整条 SOAP/发现链路。
 */
export function isDeviceKnown(deviceId: string, devices: DlnaDevice[] = cachedDevices): boolean {
  return !!devices.find(d => d.id === deviceId)?.avTransportUrl;
}

// Create a token-auth-free stream URL for DLNA renderer to pull.
// The URL points at this server; the caller passes the server's LAN base URL.
// Returns expiresAt so callers (e.g. the /v1/dlna/stream-url API) can surface a TTL.
// ⚠️ 同 (songId, deviceId) 的未过期会话**复用 token、仅续期** —— 对齐 MA 的
// 「同一队列项流 URL 恒定」:MA 的 resolve_stream_url 对同一 queue item 永远给
// 同一个 URL,seek 重建流只改 timeOffset 查询参数,不换标识。若每次投流都 mint
// 新 token,同歌 seek 重投(Stop→SetAVTransportURI)后设备 TrackURI 必变,
// PlaybackTracker 的「PLAYING 且 uri 变 = native gapless 换歌」判据会把同歌重投
// 误判成换歌 → 自动 advance 切下一首(240 真机实锤:4 次拖拽 2 次中招,HA 卡片与
// 客户端同病)。sendspin 的 mediaUri 复用本函数(见 protocolPlayer.ts),此处修复
// 同时覆盖 DLNA 与 sendspin 两条链。
export function createCastSession(songId: string, deviceId: string, baseUrl: string): { token: string; streamUrl: string; expiresAt: number } {
  const now = Date.now();
  for (const s of sessions.values()) {
    if (s.songId === songId && s.deviceId === deviceId && s.expiresAt > now) {
      s.expiresAt = now + SESSION_TTL_MS;
      return { token: s.token, streamUrl: `${baseUrl}/rest/dlna/stream/${s.token}`, expiresAt: s.expiresAt };
    }
  }
  const token = randomBytes(16).toString("hex");
  const expiresAt = now + SESSION_TTL_MS;
  sessions.set(token, { token, songId, deviceId, createdAt: now, expiresAt });
  // Clean expired sessions opportunistically.
  if (sessions.size > 50) {
    for (const [k, v] of sessions) if (v.expiresAt < now) sessions.delete(k);
  }
  return { token, streamUrl: `${baseUrl}/rest/dlna/stream/${token}`, expiresAt };
}

export function resolveCastToken(token: string): string | null {
  return resolveCastSession(token)?.songId ?? null;
}

/**
 * cast token 的完整会话（P3-5）：出流路由需要 `deviceId` 才能拿到该设备的**权威队列**
 * —— 队列连续拼接（flow mode）就是"从当前首往后接着拼"，没有 deviceId 就无从取后续曲目。
 * 与 `resolveCastToken` 同一份会话表，只是多带一个字段（token 里的 deviceId 一直在，
 * 之前只是没往外暴露）。
 */
export function resolveCastSession(token: string): { songId: string; deviceId: string } | null {
  const s = sessions.get(token);
  if (!s || s.expiresAt < Date.now()) {
    if (s) sessions.delete(token);
    return null;
  }
  return { songId: s.songId, deviceId: s.deviceId };
}

// ==================== 内部 ffmpeg 回环取流(2026-09-19 事故沉淀) ====================
// ffmpeg 子进程吃外部 URL 有两个结构性坑:
//   ① ffmpeg-static 是 glibc 静态构建,在 Alpine(musl) 容器里 NSS/DNS 不可用,
//      任何带域名的输入(含跟随 302 跳出的 CDN 域名)一律 "Failed to resolve hostname";
//   ② ffmpeg 跟随 302 时会把 Authorization 头原样带给跳转目标(openlist Basic →
//      天翼 OBS 直接 400 InvalidAuthType);curl/fetch 跨主机跳转会自动剥头,ffmpeg 不会。
// 硬性契约:**ffmpeg 的输入只能是回环 token URL 或本地文件路径**(详见 SPEC §1.8)。
// 鉴权/302/播放优选全部由 Node 在 /rest/dlna/stream/:token?raw=1 内完成。
// songs 表内歌曲走 createCastSession;插件直链等虚拟行走下面的 raw-stream 注册表。
// ⚠️ 注册表必须落 SQLite(raw_stream_tokens 表),不能用进程内存:Sendspin 生产默认
// fork 模式,streamEngine 在**子进程**里 mint,而 /rest/dlna/stream 路由由**主进程**
// 处理 —— 内存 Map 跨进程不可见,ffmpeg 恒收 403 "Invalid or expired cast token"
// (2026-09-19 事故;vitest 恒 in-proc 所以测试发现不了,见 SPEC §1.8)。
const RAW_STREAM_TTL_MS = 30 * 60 * 1000;

/** 为一条任意直链(无需存在于 songs 表)注册回环取流凭证,返回 token。跨进程安全。 */
export function mintRawStreamToken(url: string, headers?: Record<string, string>): string {
  const token = randomBytes(16).toString("hex");
  const now = Date.now();
  sqlite.prepare("DELETE FROM raw_stream_tokens WHERE exp < ?").run(now);
  sqlite
    .prepare("INSERT INTO raw_stream_tokens (token, url, headers_json, exp) VALUES (?, ?, ?, ?)")
    .run(token, url, headers ? JSON.stringify(headers) : "", now + RAW_STREAM_TTL_MS);
  return token;
}

export function resolveRawStreamToken(token: string): { url: string; headers?: Record<string, string> } | null {
  const row = sqlite
    .prepare("SELECT url, headers_json, exp FROM raw_stream_tokens WHERE token = ?")
    .get(token) as { url: string; headers_json: string; exp: number } | undefined;
  if (!row) return null;
  if (row.exp < Date.now()) {
    sqlite.prepare("DELETE FROM raw_stream_tokens WHERE token = ?").run(token);
    return null;
  }
  let headers: Record<string, string> | undefined;
  if (row.headers_json) {
    try { headers = JSON.parse(row.headers_json); } catch { /* 坏行按无头直取 */ }
  }
  return { url: row.url, headers };
}

let runtimePort: number | undefined;
/** 进程实际监听端口(入口 listen 后回填;测试起在随机端口也必须回填,否则回环流打不通)。 */
export function setRuntimePort(port: number): void { runtimePort = port; }

/** 本服务回环 base(ffmpeg 与本进程同容器;优先运行时实际端口,再退 env/默认)。 */
export function loopbackBase(): string {
  return `http://127.0.0.1:${runtimePort ?? process.env.PORT ?? CURRENT_PORT}`;
}

/** 任意直链的回环取流 URL(raw=1 直透原始字节,不嗅探不转码)。
 *
 *  `songId`(可选,2026-11-18):只是**预取命中提示** —— 主进程的 raw 分支据 `sid`
 *  实时查 prefetchCache 的 membuf,命中则整曲字节已在内存、ffmpeg 零回源
 *  (240 实测:天翼网盘 FLAC 切歌回源 6.4s ⇒ AirPlay 桥补 1.555s 静音)。
 *  未传 / 未命中 / 条目已回收时一律落回 proxyRawRange,与改前逐字节一致。
 *  ⚠️ 不传 songId 时生成的 URL 与旧实现完全相同(契约测试 controlPure 锁定)。 */
export function loopbackRawStreamUrl(
  url: string,
  headers?: Record<string, string>,
  songId?: string,
): string {
  const token = mintRawStreamToken(url, headers);
  const sid = typeof songId === "string" && songId ? `&sid=${encodeURIComponent(songId)}` : "";
  return `${loopbackBase()}/rest/dlna/stream/${token}?raw=1${sid}`;
}

export interface CastOptions {
  songId: string;
  title: string;
  artist?: string;
  album?: string;
  mime: string;
  deviceId: string;
  baseUrl: string;
  coverArt?: string;   // song.coverArt — turned into an absolute albumArtUri
  /** 起播位置(秒)。>0 时编进流 URL(`timeOffset=N`),让设备**从该秒开始拉一条
   *  新流** —— 这是 MA `play_index(seek_position=N)` 在 DLNA 侧的等价实现。
   *  用于 SOAP Seek 无效的设备(实时管道上 REL_TIME Seek 不会生效)。 */
  timeOffset?: number;
  /**
   * 风暴合并检查点:返回 true 表示已有更新的重投,本次应立即中止(不再发 SOAP)。
   * 连续拖动会产生背靠背重投(Stop/SetURI/wait/Play),小设备 HTTP 栈扛不住
   * 直接失联(240 真机:5 连拖后全 500)。调用方 reseekByRecast 负责世代号。
   */
  shouldAbort?: () => boolean;
  /** 倍速(2026-11-14;0.75~2)。缺省读注册表;组内扇出时由组 player 显式传入
   *  —— 组内所有成员必须同速(见 ProtocolPlayer.playMedia opts.speed)。 */
  speed?: number;
}

/** 本次重投已被更新的重投取代(哨兵错误,不记为失败;新重投会给出最终结果)。 */
export class SeekSupersededError extends Error {
  constructor() { super("superseded by newer recast"); this.name = "SeekSupersededError"; }
}

// ==================== 重投风暴串行化 ====================
// 同设备重投排队串行 + settle 收敛:新重投到达时若有在途,不立即开新流程,
// 等 400ms 让连续拖动收敛到最新目标再跑一次。旧重投在每步检查点退出。
const recastChains = new Map<string, Promise<void>>();
const recastGens = new Map<string, number>();
const RECAST_SETTLE_MS = 400;

function recastAborted(deviceId: string, gen: number): boolean {
  return recastGens.get(deviceId) !== gen;
}

// Probe whether a device supports SetNextAVTransportURI by fetching its
// AVTransport SCPD (service description) once and caching the result.
// MA does the same via async_upnp_client's action introspection.
async function probeEnqueueSupport(device: DlnaDevice): Promise<boolean> {
  const rt = runtimeOf(device.id);
  if (rt.supportsEnqueue !== undefined) return rt.supportsEnqueue;
  rt.supportsEnqueue = false; // assume not supported until proven otherwise
  if (!device.avTransportUrl) return false;
  try {
    // The SCPD URL is derived from the service's SCPDURL in description.xml,
    // but we only kept the absolute control URL. Re-fetch description.xml to
    // get the SCPDURL, then fetch the SCPD and look for the action name.
    const descResp = await fetch(device.location, { signal: AbortSignal.timeout(5000) });
    const descXml = await descResp.text();
    // Find the AVTransport <service> block and extract its SCPDURL.
    const serviceRegex = /<service\b[^>]*>([\s\S]*?)<\/service>/gi;
    let sm: RegExpExecArray | null;
    let scpdUrl: string | undefined;
    while ((sm = serviceRegex.exec(descXml)) !== null) {
      const block = sm[1];
      if (/AVTransport/i.test(block.match(/<serviceType[^>]*>([^<]*)<\/serviceType>/i)?.[1] || "")) {
        scpdUrl = block.match(/<SCPDURL[^>]*>([^<]*)<\/SCPDURL>/i)?.[1].trim();
        break;
      }
    }
    if (!scpdUrl) return false;
    const absScpdUrl = new URL(scpdUrl, device.location).href;
    const scpdResp = await fetch(absScpdUrl, { signal: AbortSignal.timeout(5000) });
    const scpdXml = await scpdResp.text();
    rt.supportsEnqueue = /<name>SetNextAVTransportURI<\/name>/i.test(scpdXml);
  } catch {
    rt.supportsEnqueue = false;
  }
  return rt.supportsEnqueue;
}

// Wait until the device's AVTransport is ready to Play.对照 MA async_wait_for_can_play:
// 检查 CurrentTransportActions 含 "play"(而非只 != TRANSITIONING),并主动 poll 兜底。
async function waitForCanPlay(device: DlnaDevice, budgetMs = 10000): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    try {
      const xml = await soapCall(device.avTransportUrl!, AV_TRANSPORT, "GetTransportInfo", { InstanceID: "0" });
      const st = xml.match(/<CurrentTransportState>([^<]*)<\/CurrentTransportState>/i)?.[1].trim() || "";
      const actions = xml.match(/<CurrentTransportActions>([^<]*)<\/CurrentTransportActions>/i)?.[1].trim() || "";
      // MA: 检查 CurrentTransportActions 含 "play";空值时乐观返回 true(设备漏报)
      if (st !== "TRANSITIONING" && (actions === "" || /play/i.test(actions))) return;
    } catch { return; }
    await new Promise(r => setTimeout(r, 250));
  }
  log.info(`[cast] ${device.id}: waitForCanPlay 超时(10s),继续尝试 Play`);
}

// Mark a SOAP failure on the device runtime so the poller knows to keep
// polling (forcePoll) and so we don't repeatedly hammer a dead device.
function markFailed(deviceId: string, action: string, err: Error) {
  const rt = runtimeOf(deviceId);
  rt.forcePoll = true;
  rt.available = false;
  // Suppress noisy logs for the expected "Pause on a stopped transport" fault.
  if (!/70[0-9]|transport/i.test(err.message)) {
    log.error(`${action} failed on ${deviceId}: ${err.message}`);
  }
}

function markOk(deviceId: string) {
  const rt = runtimeOf(deviceId);
  rt.available = true;
  rt.lastSeen = Date.now();
}

// Cast a song to a DLNA renderer.
// Flow: Stop (tolerate errors) → SetAVTransportURI → wait_for_can_play → Play.
// Also kicks off GENA event subscription (best-effort) so we get push-based
// state updates instead of relying solely on polling.
export async function castToDevice(opts: CastOptions): Promise<{ mediaUri: string }> {
  // 禁用设备不可投屏(防绕过:不仅是 UI 不可见,直接调 API 也拒绝)。
  if (isDeviceDisabled(opts.deviceId)) throw new Error("设备已禁用");
  const device = getDevice(opts.deviceId);
  if (!device?.avTransportUrl) throw new Error("设备未找到或不可用");
  // ===== 双协议互斥(同 host 的 AirPlay 会话先行停止) =====
  // Linkplay/HiVi 类设备同时暴露 DLNA + AirPlay,音频输入互斥:若 AirPlay RAOP 会话
  // 残留(未 TEARDOWN 或 ffmpeg 卡死),DLNA SetAVTransportURI+Play 后设备"显示在播"
  // 但音频被 AirPlay 通道占用 → 无声且进度走。动态 import 避免 dlna↔airplay 循环依赖。
  try {
    const apHost = new URL(device.location).hostname;
    const { stopAirPlaySessionsForHost } = await import("../airplay/control.js");
    await stopAirPlaySessionsForHost(apHost);
  } catch (e: any) {
    log.warn("[cast] 双协议互斥:停止同 host AirPlay 会话失败(忽略)", { deviceId: opts.deviceId, err: e?.message || e });
  }
  const { token, streamUrl: castUrl } = createCastSession(opts.songId, opts.deviceId, opts.baseUrl);
  // 倍速(2026-11-14):出流由 ffmpeg 的 atempo 生成,1.5x 时 60s 内容只占 40s 输出流。
  // 因此 **URL 里的 timeOffset 必须换成输出流秒**(内容秒 / 倍速),否则 1.5x 下
  // 从 60s 起播会落到内容 90s(越界/直接结束)。设备侧看到的仍是它自己的流时间轴。
  const speed = normalizePlaybackSpeed(opts.speed ?? getPlaybackSpeed(opts.deviceId));
  // 记账本次**实际出流**的倍速:进度换算/seek 用它,而不是用"偏好"(可能已改)。
  runtimeOf(opts.deviceId).castSpeed = speed;
  // MA 语义:起播位置直接编码进流 URL,让设备**从新起点拉一条新流**,而不是
  // 「先播到一半再 Seek」—— 后者在实时转码管道上永远不会生效(见 CastOptions.timeOffset)。
  const streamOffsetSec = contentToStreamSec(Math.max(0, Number(opts.timeOffset) || 0), speed);
  const streamUrl =
    streamOffsetSec > 0
      ? `${castUrl}${castUrl.includes("?") ? "&" : "?"}timeOffset=${Math.round(streamOffsetSec)}`
      : castUrl;
  const albumArtUri = opts.coverArt ? `${opts.baseUrl}/rest/getCoverArt?id=${encodeURIComponent(opts.coverArt)}&size=500` : undefined;
  const metadata = buildDidlLite({ title: opts.title, artist: opts.artist, album: opts.album, uri: streamUrl, mime: opts.mime, albumArtUri });

  log.info(`[cast] ${opts.deviceId}: BEGIN songId=${opts.songId} title="${opts.title}" seek=${Math.max(0, Math.round(Number(opts.timeOffset) || 0))}s`);
  // Reset the "next enqueued" flag — a fresh SetAVTransportURI clears the device's next slot.
  runtimeOf(opts.deviceId).nextEnqueued = false;
  // 记住本次投屏参数(剥离 timeOffset,它只对这一次起播有效),供后续 seek 重建流复用。
  runtimeOf(opts.deviceId).lastCastOptions = { ...opts, timeOffset: undefined };

  // Step 1: Stop (tolerate errors). 对照 MA play_media: always clear queue (by sending stop) first.
  try {
    await soapCall(device.avTransportUrl, AV_TRANSPORT, "Stop", { InstanceID: "0" });
  } catch (e: any) {
    log.info(`[cast] ${opts.deviceId}: Step 1 Stop failed (ignored): ${e?.message || e}`);
  }
  if (opts.shouldAbort?.()) throw new SeekSupersededError();

  // 注:MA 在 stop 与 SetAVTransportURI 之间无固定 sleep,依赖 wait_for_can_play 等设备就绪。

  // Step 2: SetAVTransportURI.
  log.info(`[cast] ${opts.deviceId}: Step 2 SetAVTransportURI`);
  await soapCall(device.avTransportUrl, AV_TRANSPORT, "SetAVTransportURI", {
    InstanceID: "0",
    CurrentURI: streamUrl,
    CurrentURIMetaData: metadata,
  });
  log.info(`[cast] ${opts.deviceId}: Step 2 SetAVTransportURI OK`);
  if (opts.shouldAbort?.()) throw new SeekSupersededError();

  // Step 3: wait_for_can_play — 检查 CurrentTransportActions 含 play。对照 MA 10s budget。
  log.info(`[cast] ${opts.deviceId}: Step 3 waitForCanPlay`);
  await waitForCanPlay(device);
  log.info(`[cast] ${opts.deviceId}: Step 3 waitForCanPlay OK`);
  if (opts.shouldAbort?.()) throw new SeekSupersededError();

  // Step 4: Play.
  log.info(`[cast] ${opts.deviceId}: Step 4 Play`);
  await soapCall(device.avTransportUrl, AV_TRANSPORT, "Play", { InstanceID: "0", Speed: "1" });
  log.info(`[cast] ${opts.deviceId}: Step 4 Play OK`);
  markOk(opts.deviceId);

  // Record the currently-loaded media so getDeviceStatus / WS pushes can
  // report title/artist/album/coverArt without a fresh SOAP round-trip.
  const rt = runtimeOf(opts.deviceId);
  rt.currentMedia = {
    songId: opts.songId,
    title: opts.title,
    artist: opts.artist,
    album: opts.album,
    coverArt: opts.coverArt,
  };
  getEventManager().emit("media_changed", opts.deviceId, rt.currentMedia);
  // 起播信号:让 HA 卡片等客户端立即强制拉取最新状态(不依赖 GENA 事件/轮询周期)。
  getEventManager().emit("player_refresh", opts.deviceId, { reason: "play_started" });
  // 新歌开始即重置位置基线为「起播锚点」:pos=0 / at=现在 / dur=歌曲时长。
  // 某些设备(MUZO 固件)播放实时转码 chunked 流时 GetPositionInfo 恒回
  // RelTime=0/TrackDuration=0,若基线只允许从「设备可信采样(>0)」起步,
  // 外推永不启动,前端每 2s 轮询把进度打回 0(表现:进度条在前几秒反复回滚)。
  // 以起播时刻为锚点,设备不报位置也能按墙上时钟单调外推;正常设备上报
  // 真实 position 后仍以设备采样为准(见 getDeviceStatus)。
  const castDuration = (() => {
    try {
      const row = sqlite.prepare("SELECT duration FROM songs WHERE id = ?").get(opts.songId) as any;
      return Math.max(0, Math.round(Number(row?.duration) || 0));
    } catch { return 0; }
  })();
  mediaDuration.set(opts.deviceId, castDuration);
  // 起播锚点 = timeOffset(流转/带进度起播)与 0(普通起播)。基线若不带上这个偏移,
  // 设备又不报 RelTime(HiVi/MUZO 恒回 0)时,进度会从 0 重新爬 —— 用户看到
  // 「流转后在播 17 秒外的音频,进度条却从 0 开始」。
  const startOffsetSec = Math.max(0, Math.round(Number(opts.timeOffset) || 0));
  // 设备 RelTime 轴 = 本次 URI 起点（0 起）。换算对外内容位置时要补上这个偏移，
  // 否则「变速重投 / 流转带进度起播」后进度从 0 重新爬（2026-11-14 230 实测）。
  runtimeOf(opts.deviceId).castContentOffsetSec = startOffsetSec;
  positionEstimates.set(opts.deviceId, {
    pos: startOffsetSec,
    at: Date.now(),
    dur: castDuration,
    trackUri: streamUrl,
  });
  // ⚠️ 必须同步记下 songId,否则这次刚播下的基线会被 getDeviceStatus 的
  // 「换歌检测」当成上一首的残留直接删掉(curSong=新歌 vs lastSong=旧歌 → delete)。
  // 实测后果:不报 TrackDuration 的设备(HiVi)基线里 dur 恒为 0 → 外推永不封顶
  // → 进度无限涨、设备又不报结束 → 卡死在结尾永不切歌。
  positionEstimateSong.set(opts.deviceId, opts.songId);
  // 换歌时清掉上一首残留的 seek 保护窗/代际:窗是"针对某个播放位置"的,
  // 跨到新曲后目标秒数已无意义,留着会误挡新曲的合法读数(表现为新曲进度卡住)。
  // 但重投流重建(opts.timeOffset 有值)不换歌——窗是 reseekByRecast 刚开的、专门
  // 覆盖这场重投间隙 STOPPED 样本的,必须保留;否则 castToDevice 返回瞬间窗消失,
  // getDeviceStatus 读不到窗会误删 reseekByRecast 刚改锚的基线(240 实锤:170s 重投后进度从头重爬)。
  // 判定:timeOffset === undefined 才是真换歌;重投永远带 timeOffset(含 0)。
  if (opts.timeOffset === undefined) {
    seekGuards.delete(opts.deviceId);
    seekGeneration.delete(opts.deviceId);
  }

  // 起播成功 → 事件缓存同步置 PLAYING。
  // 为什么必须写:GENA 缓存里的旧 STOPPED(上一次 Stop 留下的)会在 /status 里
  // 盖掉刚拿到的 SOAP PLAYING,表现是「设备在播、接口说已停」(230 实测:
  // mock 的 relTime 与服务端 position 一致,唯独 state 一个 PLAYING 一个 STOPPED)。
  getEventManager().setTransportState(opts.deviceId, "PLAYING");
  // Best-effort: subscribe to GENA events so we get push updates. If it
  // fails we silently fall back to polling (forcePoll stays true).
  getEventManager().subscribe(device).catch(() => {});
  log.info(`[cast] ${opts.deviceId}: END songId=${opts.songId}`);
  return { mediaUri: streamUrl };
}

/** 在设备上直接播放任意外部 URL(不经过 cast session / 曲库)。
 *
 *  castToDevice 强绑 songId —— 它要先 createCastSession 换一个本地流地址。
 *  播报(TTS)放的是 HA 生成的外链,库里没有对应歌曲,所以单开这条路径。
 *  刻意不写 runtimeOf().currentMedia:播报是瞬时插播,不该污染"正在播放"的
 *  曲目信息,否则播报期间 HA/前端会把 TTS 显示成当前歌曲。 */
export async function playUriOnDevice(
  deviceId: string,
  uri: string,
  opts: { title?: string; mime?: string } = {},
): Promise<void> {
  const device = getDevice(deviceId);
  if (!device?.avTransportUrl) throw new Error("设备未找到或不可用");
  const metadata = buildDidlLite({
    title: opts.title || "Announcement",
    uri,
    mime: opts.mime || "audio/mpeg",
  });
  try { await soapCall(device.avTransportUrl, AV_TRANSPORT, "Stop", { InstanceID: "0" }); } catch {}
  await soapCall(device.avTransportUrl, AV_TRANSPORT, "SetAVTransportURI", {
    InstanceID: "0",
    CurrentURI: uri,
    CurrentURIMetaData: metadata,
  });
  await waitForCanPlay(device);
  await soapCall(device.avTransportUrl, AV_TRANSPORT, "Play", { InstanceID: "0", Speed: "1" });
  markOk(deviceId);
}

/** 轮询设备传输状态,直到不再处于 PLAYING/TRANSITIONING(即播完)或超时。
 *  播报时长未知(TTS 长度取决于文本),所以只能轮询收敛。 */
export async function waitUntilStopped(deviceId: string, budgetMs = 300000): Promise<void> {
  const device = getDevice(deviceId);
  if (!device?.avTransportUrl) return;
  const deadline = Date.now() + budgetMs;
  // 起播本身要时间,先给 1.5s 缓冲再开始判定,否则会立刻读到尚未变成 PLAYING
  // 的旧状态,误判成"已经播完"。
  await new Promise(r => setTimeout(r, 1500));
  while (Date.now() < deadline) {
    try {
      const xml = await soapCall(device.avTransportUrl, AV_TRANSPORT, "GetTransportInfo", { InstanceID: "0" });
      const st = xml.match(/<CurrentTransportState>([^<]*)<\/CurrentTransportState>/i)?.[1].trim();
      if (st && st !== "PLAYING" && st !== "TRANSITIONING") return;
    } catch {
      return; // 设备失联,别把调用方永远吊着
    }
    await new Promise(r => setTimeout(r, 1000));
  }
}

/** Read the media currently loaded on a device (set by castToDevice). */
export function getCurrentMedia(deviceId: string): CurrentMedia | undefined {
  return runtimes.get(deviceId)?.currentMedia;
}

/** Clear the currently-loaded media (e.g. when the queue is cleared). */
export function clearCurrentMedia(deviceId: string): void {
  const rt = runtimes.get(deviceId);
  if (rt) {
    rt.currentMedia = undefined;
    // 倍速(2026-11-14):本次 cast 的音频已经结束/让出 ⇒ 必须清掉"实际出流倍速"。
    // 否则设备被别的 App 接管后，poll 仍按上一次的 1.5x 换算它的 RelTime，
    // 表现为「外部播放时进度条也快 1.5 倍」——这类跨场景串味极难排查。
    rt.castSpeed = 1;
  rt.castContentOffsetSec = 0;
  }
}

/** 停止设备的当前播放(SOAP Stop + 清内存态 + 通知客户端刷新)。
 *  用于双协议互斥:同一物理设备(同 host)的 AirPlay 起播前,先让 DLNA 让出音频输入。 */
export async function stopDevicePlayback(deviceId: string): Promise<void> {
  const device = getDevice(deviceId);
  if (!device?.avTransportUrl) return;
  try {
    await soapCall(device.avTransportUrl, AV_TRANSPORT, "Stop", { InstanceID: "0" });
  } catch (e: any) {
    log.info(`[stopDevicePlayback] ${deviceId}: Stop failed (ignored): ${e?.message || e}`);
  }
  clearCurrentMedia(deviceId);
  getEventManager().emit("player_refresh", deviceId, { reason: "stopped" });
}

/**
 * 轻量读一次 transport state(只发 GetTransportInfo,不查位置/音量)。
 * 供「AirPlay 起播前等同 host DLNA 真正停稳」的轮询使用 —— 不能用
 * getDeviceStatus(它还会发 GetPositionInfo/GetVolume,在设备切输入期间反而添乱)。
 * 失败返回 null(调用方按「读不到就别再等」处理,绝不无限轮询)。
 */
export async function getTransportState(deviceId: string): Promise<string | null> {
  const device = getDevice(deviceId);
  if (!device?.avTransportUrl) return null;
  try {
    const xml = await soapCall(device.avTransportUrl, AV_TRANSPORT, "GetTransportInfo", { InstanceID: "0" });
    const m = xml.match(/<CurrentTransportState>([^<]*)<\/CurrentTransportState>/i);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

// Preload the next track on the device via SetNextAVTransportURI so the
// device can switch to it gaplessly when the current track ends.
// Only call this if probeEnqueueSupport returned true and we haven't already
// enqueued a next track for the current song.
export async function enqueueNextTrack(opts: CastOptions): Promise<boolean> {
  const device = getDevice(opts.deviceId);
  if (!device?.avTransportUrl) return false;
  const rt = runtimeOf(opts.deviceId);
  if (!await probeEnqueueSupport(device)) return false;
  if (rt.nextEnqueued) return true; // already preloaded
  const { token, streamUrl } = createCastSession(opts.songId, opts.deviceId, opts.baseUrl);
  const albumArtUri = opts.coverArt ? `${opts.baseUrl}/rest/getCoverArt?id=${encodeURIComponent(opts.coverArt)}&size=500` : undefined;
  const metadata = buildDidlLite({ title: opts.title, artist: opts.artist, album: opts.album, uri: streamUrl, mime: opts.mime, albumArtUri });
  try {
    await soapCall(device.avTransportUrl, AV_TRANSPORT, "SetNextAVTransportURI", {
      InstanceID: "0",
      NextURI: streamUrl,
      NextURIMetaData: metadata,
    });
    rt.nextEnqueued = true;
    markOk(opts.deviceId);
    return true;
  } catch (e: any) {
    rt.supportsEnqueue = false; // device lied or is misbehaving — don't retry
    markFailed(opts.deviceId, "SetNextAVTransportURI", e);
    return false;
  }
}

// Called by the state poller / event handler when the device finishes a
// track (PLAYING → STOPPED with a new TrackURI, or a NextAVTransportURI
// transition). Resets the enqueue flag so the caller can preload the next.
export function notifyTrackChanged(deviceId: string) {
  const rt = runtimeOf(deviceId);
  rt.nextEnqueued = false;
}

export function isDeviceAvailable(deviceId: string): boolean {
  const rt = runtimes.get(deviceId);
  if (!rt) return true; // unknown device → optimistic
  return rt.available;
}

export function shouldPollDevice(deviceId: string): boolean {
  const rt = runtimes.get(deviceId);
  if (!rt) return true;
  // Poll when: no GENA subscription, or subscription failed (forcePoll),
  // or the device went unavailable. MA uses the same logic.
  return rt.forcePoll || !getEventManager().isSubscribed(deviceId);
}

export async function playDevice(deviceId: string): Promise<void> {
  const device = getDevice(deviceId);
  if (!device?.avTransportUrl) throw new Error("设备未找到");
  log.debug(`[DLNA][Play] ${deviceId} 发起`);
  try {
    await soapCall(device.avTransportUrl, AV_TRANSPORT, "Play", { InstanceID: "0", Speed: "1" });
    markOk(deviceId);
    // 立刻把新传输状态写进事件缓存并推 WS,HA 侧无需等轮询即可同步(双向同步)。
    getEventManager().setTransportState(deviceId, "PLAYING");
    log.debug(`[DLNA][Play] ${deviceId} 成功`);
  } catch (e: any) {
    log.debug(`[DLNA][Play] ${deviceId} 失败 err=${e?.message || e}`);
    markFailed(deviceId, "Play", e);
    throw e;
  }
}

export async function pauseDevice(deviceId: string): Promise<void> {
  const device = getDevice(deviceId);
  if (!device?.avTransportUrl) throw new Error("设备未找到");
  log.debug(`[DLNA][Pause] ${deviceId} 发起`);
  try {
    await soapCall(device.avTransportUrl, AV_TRANSPORT, "Pause", { InstanceID: "0" });
    markOk(deviceId);
    // 立刻把新传输状态写进事件缓存并推 WS,HA 侧无需等轮询即可同步(双向同步)。
    getEventManager().setTransportState(deviceId, "PAUSED_PLAYBACK");
    log.debug(`[DLNA][Pause] ${deviceId} 成功`);
  } catch (e: any) {
    log.debug(`[DLNA][Pause] ${deviceId} 失败 err=${e?.message || e}`);
    markFailed(deviceId, "Pause", e);
    throw e;
  }
}

export async function stopDevice(deviceId: string): Promise<void> {
  const device = getDevice(deviceId);
  if (!device?.avTransportUrl) throw new Error("设备未找到");
  const rt = runtimeOf(deviceId);
  rt.nextEnqueued = false;

  // ★ 同 host 的 AirPlay 会话正在播时,**绝不能**再下发 DLNA Stop:
  //   Linkplay/HiVi 的 DLNA Stop 会连带停掉同一台设备的 AirPlay 输出。
  //   2026-10-22 真机现场:流转到 HiVi 后,客户端立刻 reset 源端「主卧」,
  //   reset → stopDevice → 设备收到 DLNA Stop ⇒ AirPlay 刚出声就静音,
  //   而服务端进度继续走(用户观感「有进度无声,拖一下进度又有声」)。
  //   此时只做本地收尾(标记 STOPPED),设备传输交给 AirPlay 会话。
  let siblingAirPlay = false;
  try {
    // host 取 `avTransportUrl`(必存在,前面已校验):`location` 在部分缓存/持久化
    // 记录里可能缺失,用它算 host 会得到空串 → 守卫静默失效。
    const host = new URL(device.avTransportUrl).hostname;
    const { hasActiveAirPlaySessionForHost } = await import("../airplay/control.js");
    siblingAirPlay = hasActiveAirPlaySessionForHost(host);
  } catch { /* 判定失败按旧口径停 */ }
  if (siblingAirPlay) {
    log.info(`[DLNA][Stop] ${deviceId} 同 host AirPlay 会话在播 → 跳过设备 Stop(防误杀 AirPlay 输出)`);
    getEventManager().setTransportState(deviceId, "STOPPED");
    return;
  }

  log.debug(`[DLNA][Stop] ${deviceId} 发起`);
  try {
    await soapCall(device.avTransportUrl, AV_TRANSPORT, "Stop", { InstanceID: "0" });
    markOk(deviceId);
    // 立刻把新传输状态写进事件缓存并推 WS,HA 侧无需等轮询即可同步(双向同步)。
    getEventManager().setTransportState(deviceId, "STOPPED");
    log.debug(`[DLNA][Stop] ${deviceId} 成功`);
  } catch (e: any) {
    log.debug(`[DLNA][Stop] ${deviceId} 失败 err=${e?.message || e}`);
    markFailed(deviceId, "Stop", e);
    throw e;
  }
}

// Seek to a position (seconds). Uses REL_TIME format HH:MM:SS.
// `opts.verify === false` 只给「落位校验失败后的重发」用:重发不得再派生新校验。
/**
 * MA 语义的 DLNA 跳转:**用新起点重建整条流**(等价 `play_index(seek_position=N)`)。
 *
 * 为什么需要它:MUZO/HiVi 固件播放实时转码流时 `GetPositionInfo` 恒回 `RelTime=0`,
 * SOAP `Seek(REL_TIME)` 在这类管道上**静默失效**(管道忽略 Range、伪造 12h
 * Content-Length,设备无处可跳)。后果是位置基线被锚到 target 而设备实际没跳 →
 * 纯墙钟外推 → ① 进度条比真实时间快;② 外推越过时长后被判「播完」→ 提前切歌。
 *
 * 反复重试 SOAP 永远不会落位,所以改为重投一个 `timeOffset=N` 的新流:
 * 设备从新位置起播,位置基线才真正与设备对齐。
 */
async function reseekByRecast(deviceId: string, seconds: number): Promise<void> {
  const rt = runtimeOf(deviceId);
  const prev = rt.lastCastOptions;
  if (!prev) throw new Error("无投屏上下文,无法重投流");
  const target = Math.max(0, Math.round(seconds));
  // 风暴串行化:同设备同时只跑一个重投;新到达者先等 settle 窗收敛连续拖动,
  // 若等到期间又有更新者,自己直接退出(新者会给出最终结果)。
  const gen = (recastGens.get(deviceId) ?? 0) + 1;
  recastGens.set(deviceId, gen);
  const prevChain = recastChains.get(deviceId) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => { release = r; });
  recastChains.set(deviceId, prevChain.catch(() => {}).then(() => mine));
  await prevChain.catch(() => {});
  await new Promise((r) => setTimeout(r, RECAST_SETTLE_MS));
  if (recastAborted(deviceId, gen)) {
    log.info(`[DLNA][seek] ${deviceId} settle 窗内被更新的 seek 取代(target=${target}s),跳过本次重投`);
    release();
    return;
  }
  const t0 = Date.now();
  log.info(`[DLNA][seek] ${deviceId} SOAP Seek 不可靠 → 重投流重建(timeOffset=${target}s)`);
  // 开保护窗:重投间隙的 STOPPED/TRANSITIONING-0 样本不得删基线/回填 0,
  // 否则 PLAYING rawPos=0 时只能就地播种 0 → 进度从头重爬(240 实锤)。
  // 与 SOAP 路径同窗同语义(见 seekGuard.ts),只少代际校验(重投是同步等完成的)。
  seekGuards.set(deviceId, { target, at: Date.now() });
  try {
    await castToDevice({ ...prev, timeOffset: target, shouldAbort: () => recastAborted(deviceId, gen) });
  } catch (e: any) {
    if (e instanceof SeekSupersededError || recastAborted(deviceId, gen)) {
      log.info(`[DLNA][seek] ${deviceId} 重投中途被更新的 seek 取代(target=${target}s),中止`);
      return;
    }
    throw e;
  } finally {
    release();
  }
  // 位置基线改锚到目标:此刻设备是真的从 target 起播,而不是"声称跳了但没跳"。
  const prevBase = positionEstimates.get(deviceId);
  positionEstimates.set(deviceId, {
    pos: target,
    at: Date.now(),
    dur: (prevBase && prevBase.dur > 0) ? prevBase.dur : (mediaDuration.get(deviceId) || 0),
    trackUri: prevBase?.trackUri,
  });
  getEventManager().setPosition(deviceId, target);
  getEventManager().emit("player_refresh", deviceId, { reason: "seek_recast" });
  log.info(`[DLNA][seek] ${deviceId} 重投流完成 timeOffset=${target}s ${Date.now() - t0}ms`);
}

export async function seekDevice(deviceId: string, seconds: number, opts?: { verify?: boolean }): Promise<void> {
  const device = getDevice(deviceId);
  if (!device?.avTransportUrl) throw new Error("设备未找到");
  // MA 语义:设备已被证实「SOAP Seek 无效」(见 verifySeekLanding)→ 不再反复重试
  // SOAP(对实时管道永远不会落位),直接**用新起点重建流**。
  // `verify:false` 是校验失败后的单次重发,必须仍走 SOAP,否则会与校验链递归。
  const rtSeek = runtimeOf(deviceId);
  if (isSeekUnreliable(deviceId) && rtSeek.lastCastOptions && opts?.verify !== false) {
    try {
      await reseekByRecast(deviceId, seconds);
      return;
    } catch (e: any) {
      log.warn(`[DLNA][seek] ${deviceId} 重投流失败,回退 SOAP Seek: ${e?.message || e}`);
    }
  }
  // SOAP Seek 的 REL_TIME 是**设备流时间轴**：倍速下必须换成输出流秒(内容秒/speed)，
  // 否则 1.5x 拖到 60s 会让设备真的跳到内容 90s（甚至直接越过曲尾）。
  const seekStreamSec = contentToStreamSec(seconds, runtimeOf(deviceId).castSpeed ?? getPlaybackSpeed(deviceId));
  const h = Math.floor(seekStreamSec / 3600);
  const m = Math.floor((seekStreamSec % 3600) / 60);
  const s = Math.floor(seekStreamSec % 60);
  const target = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  // debug:SOAP Seek 的实际下发与往返耗时。连续拖动时的并发重投在这里看得最清楚
  // (同一设备短时间内多条 seek 起点、耗时参差,就是重投风暴的现场)。
  const t0 = Date.now();
  log.debug(`[DLNA][seek] ${deviceId} 发起 REL_TIME=${target}(入参 ${seconds}s,流 ${seekStreamSec.toFixed(1)}s)`);
  try {
    await soapCall(device.avTransportUrl, AV_TRANSPORT, "Seek", { InstanceID: "0", Unit: "REL_TIME", Target: target });
    markOk(deviceId);
    // ---- seek 后必须同时做三件事,缺任何一件都会出现"进度跳回" ----
    // ① 事件缓存(推 WS/HA 用);② 外推基线(轮询用);③ 落位保护窗(挡陈旧采样)。
    // 早先只做了 ①,于是 ②③ 缺失 → 下一次采样把 seek 前的位置写回基线 → 进度跳回。
    getEventManager().setPosition(deviceId, seconds);
    // ② 基线改锚到目标。trackUri/dur 沿用既有基线的 —— 只改"位置锚点"这一件事,
    //    不能让 trackUri 变化触发上面的换歌检测(那会把刚设的锚点又删掉)。
    const prevBase = positionEstimates.get(deviceId);
    const dur = prevBase && prevBase.dur > 0 ? prevBase.dur : (mediaDuration.get(deviceId) || 0);
    positionEstimates.set(deviceId, { pos: seconds, at: Date.now(), dur, trackUri: prevBase?.trackUri });
    // SOAP Seek 生效后设备的 RelTime 轴已与内容轴对齐(目标即内容秒),旧起播偏移作废,
    // 否则「补偏移」会把 seek 后的读数整体抬高一个偏移量(进度跳变)。
    runtimeOf(deviceId).castContentOffsetSec = 0;
    // ③ 开保护窗 + 递增代际(让上一次 seek 派出的校验协程作废)。
    seekGuards.set(deviceId, { target: seconds, at: Date.now() });
    const gen = (seekGeneration.get(deviceId) ?? 0) + 1;
    seekGeneration.set(deviceId, gen);
    log.debug(`[DLNA][seek] ${deviceId} 成功 REL_TIME=${target} ${Date.now() - t0}ms(基线/护栏已改锚到 ${seconds}s, gen=${gen})`);
    // 落位校验:不阻塞调用方(HTTP 要尽快返回,否则手感变卡)。
    // 设备不报位置时校验无从进行,函数内部会自行放弃(见 readRawPosition)。
    // ⚠️ `verify:false` 用于「校验失败后的重发」:若重发也派生新校验,gen 会每次自增,
    // 老 gen 的 `seekGeneration !== gen` 检查永远挡不住 → 递归成千次 seek 风暴(实测)。
    if (opts?.verify !== false) void verifySeekLanding(deviceId, seconds, gen);
  } catch (e: any) {
    log.debug(`[DLNA][seek] ${deviceId} 失败 REL_TIME=${target} ${Date.now() - t0}ms err=${e?.message || e}`);
    markFailed(deviceId, "Seek", e);
    throw e;
  }
}

/** 读**未经保护窗/外推改写**的 SOAP 原始位置。校验落位必须用原始值 ——
 *  用 getDeviceStatus 会读到被保护窗外推出来的"目标位置",得到"已落位"的假阳性。 */
async function readRawPosition(deviceId: string): Promise<number | null> {
  const device = getDevice(deviceId);
  if (!device?.avTransportUrl) return null;
  try {
    const xml = await soapCall(device.avTransportUrl, AV_TRANSPORT, "GetPositionInfo", { InstanceID: "0" });
    const rel = xml.match(/<RelTime>([^<]*)<\/RelTime>/i)?.[1].trim();
    if (!rel || rel === "NOT_IMPLEMENTED") return null; // 不报位置的设备:无从校验
    return parseHms(rel);
  } catch {
    return null;
  }
}

/**
 * seek 落位校验(异步、不阻塞用户):等待生效后读一次原始位置,明显不符则**重发一次**。
 *
 * 解决的场景是「有时不落位」:部分渲染器在 STOPPED / TRANSITIONING / 刚 SetAVTransportURI
 * 后收到 Seek 会**静默丢弃**(不报错、不生效),HA 集成侧靠"先起播再 seek"规避,
 * 后端此前是发完就完。这里补一次单发重试 —— 等 1.2s 让设备进入可 seek 态后再补一枪。
 *
 * 三重自我保护:①代际号变了就作废(用户又拖了);②设备不报位置直接放弃(无法判定);
 * ③只重试一次,不做循环(避免和设备的真实播放进度打架)。
 */
async function verifySeekLanding(deviceId: string, target: number, gen: number): Promise<void> {
  try {
    await sleep(1200);
    if (seekGeneration.get(deviceId) !== gen) return; // 已被更新的 seek 取代
    const raw = await readRawPosition(deviceId);
    if (raw === null) return;
    // 倍速(2026-11-14):设备报的是输出流秒,目标(内容秒)必须换算到同一轴再比,
    // 否则 1.5x 下「目标 60s / 设备报 40s」会被判成未落位,进而无限重发 seek。
    const targetStream = contentToStreamSec(target, runtimeOf(deviceId).castSpeed ?? getPlaybackSpeed(deviceId));
    // ---- 设备不报位置 → 落位校验**无从进行**,必须在此放弃 ----
    // HiVi/MUZO 播转码 chunked 流时 RelTime 恒为 0。若把 0 当"未落位"处理,重发会派生
    // 新的 gen 校验,新校验又失败再重发 …… 形成每秒一次的无限 seek 风暴;更糟的是
    // 每次重发都重设 `seekGuards`,护栏永不失效 → 位置恒被 `seekExpectedPosition`
    // 顶成"目标+已过时间(≈0)" → 用户观感「拖动后进度卡住不再前进」(240 真机实测)。
    // 判据只用 `<= 0`:设备真在 0s 时 seek 到 60s 本来就该判未落位,但那种情况
    // 下面几行的正常分支会处理;恒 0 才是"不支持上报"。
    if (raw <= 0) {
      // 设备不报位置 → 本次**无从校验**。连续多次如此即说明 SOAP Seek 对该设备无效
      // (MUZO/HiVi 播实时转码流恒回 RelTime=0),此后 seek 改走「重投流重建」。
      const rtv = runtimeOf(deviceId);
      rtv.seekNoReportCount = (rtv.seekNoReportCount ?? 0) + 1;
      if (rtv.seekNoReportCount >= 2 && !rtv.unreliableSeek) {
        rtv.unreliableSeek = true;
        try { setSetting(unreliableSeekKey(deviceId), "1"); } catch { /* 落库失败不影响本次判定 */ }
        log.info(
          `[DLNA][seek-verify] ${deviceId} 连续 ${rtv.seekNoReportCount} 次不报位置 → 判定 SOAP Seek 无效,` +
          "后续 seek 改走「重投流重建」(MA play_index(seek_position) 语义)",
        );
      }
      log.debug(`[DLNA][seek-verify] ${deviceId} 设备恒报 0(不报位置)→ 放弃落位校验(目标 ${Math.round(target)}s)`);
      return;
    }
    if (raw >= targetStream - 3 && raw <= targetStream + 6) {
      // 设备确实报了位置且落在目标附近 → Seek 是可靠的,清掉"不报位置"计数。
      runtimeOf(deviceId).seekNoReportCount = 0;
      log.debug(`[DLNA][seek-verify] ${deviceId} 已落位:目标 ${Math.round(targetStream)}s(内容 ${Math.round(target)}s),设备报 ${Math.round(raw)}s`);
      return;
    }
    log.warn(`[DLNA][seek-verify] ${deviceId} 未落位:目标 ${Math.round(targetStream)}s(内容 ${Math.round(target)}s),设备报 ${Math.round(raw)}s → 重发一次`);
    if (seekGeneration.get(deviceId) !== gen) return;
    // 重发**恰好一次**:关闭 seekDevice 自身的校验派生,链条到此终止。
    await seekDevice(deviceId, target, { verify: false });
  } catch (e: any) {
    log.debug(`[DLNA][seek-verify] ${deviceId} 校验异常(忽略): ${e?.message || e}`);
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface AlignOpts {
  tries?: number;
  intervalMs?: number;
  toleranceSec?: number;
  settleTries?: number;
  settleIntervalMs?: number;
  /** 每次 seek 前取实时目标位置(默认用固定 targetSec)。加入对齐时传 leader 的实时位置,
   *  避免 settle 等待期间 leader 继续前进导致目标过期。 */
  getTargetSec?: () => number | Promise<number>;
}

// 一次性"校准 seek":部分渲染器在 SetAVTransportURI/Play 后立刻接收 Seek 会静默失效
// (实测 HiVi:cast→立即 seek 不生效,已进入稳定 PLAYING 后手动 seek 正常)。于是先等设备
// 进入"正在播放且位置前进"的稳定态(默认最多 ~10s),再 seek+轮询设备位置收敛到目标。
// 仅在"新成员加入对齐 / 离线恢复续播"这类一次性对齐场景使用(纯 MA 忠实,无周期校正)。
export async function alignDeviceToPosition(
  deviceId: string,
  targetSec: number,
  opts?: AlignOpts,
): Promise<number> {
  const tries = opts?.tries ?? 3;
  const intervalMs = opts?.intervalMs ?? 1000;
  const toleranceSec = opts?.toleranceSec ?? 3;
  // 等设备进入稳定 PLAYING(位置开始前进)再 seek;超过 settle 上限也继续(尽力而为)。
  const settleTries = opts?.settleTries ?? 10;
  const settleIntervalMs = opts?.settleIntervalMs ?? 1000;
  for (let i = 0; i < settleTries; i++) {
    try {
      const s = await getDeviceStatus(deviceId);
      if (s.state === "PLAYING" && (s.position ?? 0) > 0) break;
    } catch {}
    await sleep(settleIntervalMs);
  }
  let lastPos = 0;
  for (let i = 0; i < tries; i++) {
    const target = opts?.getTargetSec ? await opts.getTargetSec() : targetSec;
    try {
      // debug:校准 seek 每一轮的目标与设备回报位置。多次尝试仍不收敛即为
      // "设备不支持 seek"或"seek 被后续 Play/SetURI 重置"(拖动后回退的典型现场)。
      log.debug(`[DLNA][align] ${deviceId} 第 ${i + 1}/${tries} 轮 seek→${Math.round(target)}s`);
      await seekDevice(deviceId, target);
      await sleep(intervalMs);
      const s = await getDeviceStatus(deviceId);
      lastPos = s.position ?? 0;
      log.debug(`[DLNA][align] ${deviceId} 第 ${i + 1} 轮后设备位置=${Math.round(lastPos)}s(容差 ${toleranceSec}s)`);
      if (Math.abs(lastPos - target) <= toleranceSec) break;
    } catch (e: any) {
      // 设备偶发抖动(如 seek 期间 transport 被重置),继续重试。
      log.debug(`[DLNA][align] ${deviceId} 第 ${i + 1} 轮异常(继续重试): ${e?.message || e}`);
    }
  }
  const finalTarget = opts?.getTargetSec ? await opts.getTargetSec() : targetSec;
  if (Math.abs(lastPos - finalTarget) > toleranceSec) {
    log.warn(`[align] ${deviceId} 目标 ${Math.round(finalTarget)}s,校准后仍在 ${lastPos}s(设备可能不支持 seek)`);
  }
  return lastPos;
}

// Set volume (0-100). Requires RenderingControl service.
//
// 音量**只发送、不对账**:SOAP SetVolume 发出即返回(实时生效),不做 GetVolume
// 回读校验 / 延迟对账 / 重发 / 代际锁。事件缓存同步更新,HA / WS 侧即时可见。
export async function setDeviceVolume(deviceId: string, volume: number): Promise<void> {
  const vol = Math.max(0, Math.min(100, Math.round(volume)));
  // [MA-Only 2026-12-09] MA 渲染器模式下设备表的 renderingControlUrl 恒空(设备由 MA 发现,
  // 本进程不再做 SSDP),原 SOAP 路径只会抛「设备不支持音量控制」。音量真相在 MA player 上:
  // 写 players/cmd/volume_set(MA music_assistant/controllers/players/volume.py:55-57,
  // 与 ma/playerVolume.ts 同源),成功后照原生分支同一收尾写事件缓存 + 推 WS —— 这样
  // /status 的 evt 合并、HA 与 WS 侧都不必区分后端。失败抛错,绝不返回假成功。
  if (isMaBackend()) {
    if (!(await setMaPlayerVolume("dlna", deviceId, vol))) throw new Error("MA 未连接，无法设置音量");
    getEventManager().setVolume(deviceId, vol);
    return;
  }
  const device = getDevice(deviceId);
  if (!device?.renderingControlUrl) throw new Error("设备不支持音量控制");
  try {
    await soapCall(device.renderingControlUrl, RENDERING_CONTROL, "SetVolume", {
      InstanceID: "0",
      Channel: "Master",
      DesiredVolume: String(vol),
    });
    markOk(deviceId);
    // 立刻把新音量写进事件缓存并推 WS,HA 侧无需等轮询即可同步(双向同步)。
    getEventManager().setVolume(deviceId, vol);
  } catch (e: any) { markFailed(deviceId, "SetVolume", e); throw e; }
}

/** 读取设备当前音量(0-100)。设备不支持 RenderingControl 或响应异常时抛错。
 *  供音流 volume 节点做「发送后自动对账」回读。 */
export async function getDeviceVolume(deviceId: string): Promise<number> {
  const device = getDevice(deviceId);
  if (!device?.renderingControlUrl) throw new Error("设备不支持音量控制");
  const xml = await soapCall(device.renderingControlUrl, RENDERING_CONTROL, "GetVolume", {
    InstanceID: "0",
    Channel: "Master",
  });
  const m = xml.match(/<CurrentVolume>([^<]*)<\/CurrentVolume>/i);
  if (!m) throw new Error("GetVolume 响应缺少 CurrentVolume");
  const v = parseInt(m[1].trim(), 10);
  if (Number.isNaN(v)) throw new Error(`GetVolume 响应非数字:${m[1]}`);
  return v;
}

/** 静音开关(RenderingControl SetMute)。与音量相互独立:静音不改变 Volume 值,
 *  取消静音后设备恢复原音量,所以不能用 "音量设 0" 来冒充静音。 */
export async function setDeviceMute(deviceId: string, muted: boolean): Promise<void> {
  // [MA-Only 2026-12-09] 同 setDeviceVolume:静音改发 players/cmd/volume_mute
  // (MA music_assistant/controllers/players/volume.py:198),再写事件缓存推 WS。
  if (isMaBackend()) {
    if (!(await setMaPlayerMute("dlna", deviceId, muted))) throw new Error("MA 未连接，无法设置静音");
    getEventManager().setMuted(deviceId, muted);
    return;
  }
  const device = getDevice(deviceId);
  if (!device?.renderingControlUrl) throw new Error("设备不支持静音控制");
  try {
    await soapCall(device.renderingControlUrl, RENDERING_CONTROL, "SetMute", {
      InstanceID: "0",
      Channel: "Master",
      DesiredMute: muted ? "1" : "0",
    });
    markOk(deviceId);
    getEventManager().setMuted(deviceId, muted);
  } catch (e: any) { markFailed(deviceId, "SetMute", e); throw e; }
}

export interface DeviceStatus {
  state: string;      // PLAYING / PAUSED_PLAYBACK / STOPPED / TRANSITIONING / NO_MEDIA_PRESENT
  position: number;   // seconds
  duration: number;   // seconds
  volume: number;     // 0-100
  muted: boolean;     // RenderingControl Mute
  media?: CurrentMedia; // currently loaded track (set by castToDevice)
  trackUri?: string;   // 当前 TrackURI(来自 GetPositionInfo),供 poll 路径 track_changed 检测
  updatedAt: number;  // ms epoch,本次 position 采样的时刻(供 HA 插值对齐)
}

// Monotonic position estimate per device. Some DLNA renderers don't report
// RelTime on every GetPositionInfo (or return 0 / "NOT_IMPLEMENTED"), which
// would make the Web/HA progress bar snap back to 0 on each 2s poll. We cache
// the last credible SOAP sample and, while PLAYING, advance it by wall-clock
// elapsed so the reported position keeps increasing smoothly between polls.
const positionEstimates = new Map<string, { pos: number; at: number; dur: number; trackUri?: string; pausedAt?: number }>();
const POSITION_ESTIMATE_MAX_AGE_MS = 30_000; // 超过此时长不再外推,避免暂停久后跳变

/**
 * 用户 seek 的「落位保护窗」(每设备)。**这是「拖完进度又跳回原位」的服务端根治点。**
 *
 * 病根:DLNA Seek 是"尽力而为"的异步命令 —— 设备接受后不会立刻改 GetPositionInfo 的
 * 读数(实测 MUZO/HiVi 类固件要 1s 以上),而 `getDeviceStatus` 的 PLAYING 分支见
 * `position > 0` 就把读数当作"可信新基线"(见下方 `positionEstimates.set`)。于是:
 *
 *   拖到 300s → SOAP Seek 成功 → 下一次采样(2~5s 后)设备仍报旧值 120s
 *             → 基线被写成 120 → 若设备随后报 0(MUZO 播转码 chunked 流时恒如此)
 *             → 从 120 继续外推 → 前端进度条被拽回拖动前的位置。
 *
 * 后端四个客户端(Web / HA 集成 / HA 卡片 / 客户端)各自有一段 6~8s 的乐观护栏,
 * 但它们都只挡"上报 vs 手指值",挡不住**服务端自己**把错基线喂回来 —— 护栏一过期
 * 就被服务端读数覆盖,表现就是"拖完过两秒又跳回去"。
 *
 * 所以权威护栏必须建在这里:窗口内只接受「与预期位置相符」的读数
 * (预期 = 目标 + 已过时间),其余一律视为 seek 前的陈旧采样并丢弃,外推基线
 * 保持为 seek 目标。判定逻辑本身在 `seekGuard.ts`(纯函数,CI 单测锁定)。
 */
const seekGuards = new Map<string, SeekGuard>();
/**
 * 每设备 seek 代际号。用于让**异步落位校验**知道"我发的那次 seek 是否还是最后一次":
 * 用户连拖时后一次 seek 会顶掉前一次,前一次派出的校验协程必须自行作废,
 * 否则它会拿旧目标重发,和用户新拖的位置打架(表现为"松手后又自己跳回去")。
 */
const seekGeneration = new Map<string, number>();

// 记录每台设备"当前已加载曲目"的 songId,用于在不依赖 TrackURI 的情况下检测换歌,
// 从而重置上面的单调位置基线(某些 DLNA 设备 GetPositionInfo 不回传 TrackURI,
// 导致下面的 TrackURI 分支永不触发,position 会跨歌累加)。currentMedia 在
// castToDevice 加载新歌时即更新,对比上一首即可精准重置。
const positionEstimateSong = new Map<string, string | undefined>();

/**
 * 当前曲的时长提示(秒),由 castToDevice 从曲库写入。
 *
 * 独立于 `positionEstimates` 基线存在:基线会因「换歌检测」(songId / TrackURI
 * 变化)被整条删掉,而 TrackURI 分支在设备回传的 URI 与我们的 streamUrl 不一致
 * (重定向、设备改写)时就会触发 —— 一旦触发,外推立刻失去封顶,dur 变 0。
 * 这里单独留一份,getDeviceStatus 在基线缺失时仍能用它给外推封顶。
 */
const mediaDuration = new Map<string, number>();

/**
 * 每台设备**原生上报**的播放位置（秒）与采样时刻：只认 `GetPositionInfo` 的 RelTime，
 * 不参与下面的单调外推/封顶。flow 连续流把它当"可听时钟"的原料 —— 流是一条不间断的
 * 内容时间轴，设备报出的位置就是**已经从流起点播出的秒数**，正好与 flow 的
 * `itemStartSec`（同样以流起点为 0）对齐。
 *
 * 设备恒回 `RelTime=0`（MUZO/HiVi 播实时转码流）时不会登记 ⇒ 调用方退回
 * 「编码器已出流位置」，保持旧行为，不回归。
 */
const lastReportedPosition = new Map<string, { sec: number; at: number }>();

/** 取设备最近一次**真实上报**的播放位置；超过 maxAgeMs 未刷新、或设备不报位置时返回 null。 */
export function getLastReportedPlaybackSec(deviceId: string, maxAgeMs = 10_000): { sec: number; at: number } | null {
  const e = lastReportedPosition.get(deviceId);
  if (!e) return null;
  if (Date.now() - e.at > maxAgeMs) return null;
  return e;
}

/**
 * 每台设备最后一次**成功**读到的 transport state。
 *
 * GetTransportInfo 失败时 `state.state` 会留在初值 `"STOPPED"`,而
 * `getDeviceStatus` 对外不抛错 —— 于是「一次 SOAP 抖动」被当成「歌曲播完了」
 * 上报成 IDLE,PlaybackTracker 随即 advance → 歌没播完就切下一首(实测 271s
 * 的歌在 200s 被切)。这里在失败时沿用最近一次成功读数,让"不知道"不至于
 * 被翻译成"已停止"。缓存只在短窗口内有效,过窗即回落 STOPPED(真停了的
 * 场景由 tracker 的时长判据兜底,不会因此卡死)。
 */
const lastTransportState = new Map<string, { state: string; at: number }>();
const TRANSPORT_STATE_CACHE_MS = 15_000;

/** 单个状态 SOAP 的硬上限(ms)。HA 轮询预算 1s,而离线设备每个 SOAP 都要等到
 *  网络超时;三个调用串行实测 9.4~18.2s。并发 + 1.2s 硬顶后最坏 ~1.2s。 */
const STATUS_SOAP_CAP_MS = 1_200;

/** SOAP 状态查询硬顶:超时按失败处理(沿用 lastTransportState / 默认值)。 */
function cappedStatusSoap<T>(p: Promise<T>, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`status-soap-timeout(${label}, ${STATUS_SOAP_CAP_MS}ms)`)), STATUS_SOAP_CAP_MS);
    timer.unref?.();
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

// Query current transport state + position + volume via SOAP.
// Returns a default STOPPED status when the device is not in cache (e.g.
// right after a server restart, before background discovery repopulates it)
// instead of throwing — the frontend polls this every few seconds and a 500
// would spam the logs and break the cast UI.
export async function getDeviceStatus(deviceId: string): Promise<DeviceStatus> {
  // P2: MA 模式（avTransportUrl 恒空，原 SOAP 路径只会早返回 STOPPED/0）改从 MA 读真实状态。
  // 读不到一律回落原 SOAP 路径（同样 STOPPED/0），不改变调用方契约。
  if (isMaBackend()) {
    try {
      const target = await resolvePlayerId("dlna", deviceId);
      const ps = await readMaPlayerStatus({ playerId: `dlna:${deviceId}`, resolveTarget: () => target });
      if (!ps.unavailable) {
        // 音量/静音同样取 MA player 真相(players/get 的 volume_level / volume_muted),
        // 顺带刷新同步镜像供 peek 调用方用。读不到退 0/false —— 音量读失败不该把整条
        // 状态判成不可用(位置与播放态仍然有效)。
        const mv = await readMaPlayerVolume("dlna", deviceId);
        return {
          state: ps.playbackState === PlaybackState.PLAYING ? "PLAYING"
            : ps.playbackState === PlaybackState.PAUSED ? "PAUSED_PLAYBACK"
            : ps.playbackState === PlaybackState.BUFFERING ? "TRANSITIONING" : "STOPPED",
          position: ps.position,
          duration: ps.duration,
          volume: mv?.volume ?? 0,
          muted: mv?.muted ?? false,
          // media 仍是 MF 自己 cast 时写入的台账（MA 不提供 songId/title）。
          media: getCurrentMedia(deviceId),
          ...(ps.mediaUri ? { trackUri: ps.mediaUri } : {}),
          updatedAt: ps.updatedAt,
        };
      }
    } catch {
      /* MA 读不到状态 → 回落原 SOAP 路径（STOPPED/0），不冒充 IDLE。 */
    }
  }
  const device = getDevice(deviceId);
  const sampledAt = Date.now();
  // 闭包(并发任务)里 TS 不再保留 device 的可选链收窄,先取本地常量。
  const avTransportUrl = device?.avTransportUrl;
  const renderingControlUrl = device?.renderingControlUrl;
  if (!avTransportUrl) return { state: "STOPPED", position: 0, duration: 0, volume: 0, muted: false, media: getCurrentMedia(deviceId), updatedAt: sampledAt };
  const state: DeviceStatus = { state: "STOPPED", position: 0, duration: 0, volume: 0, muted: false, media: getCurrentMedia(deviceId), updatedAt: sampledAt };
  // 倍速换算系数（见 playbackSpeed.ts）：设备时间轴 ↔ 内容时间轴。
  // 读**实际出流**倍速（castSpeed），而不是偏好注册表 —— 见 DeviceRuntime.castSpeed。
  const speed = runtimeOf(deviceId).castSpeed ?? getPlaybackSpeed(deviceId);
  // 本次 cast 的内容秒起播偏移（见 DeviceRuntime.castContentOffsetSec）。
  const castContentOffsetSec = runtimeOf(deviceId).castContentOffsetSec ?? 0;
  // 设备**原始**输出流位置（秒）。flow 的可听时钟必须吃这个值（与 itemStartSec 同轴），
  // 而对外 state.position 是内容秒，两者不可混用。
  let rawStreamPos = 0;
  // 设备是否**真的**报了一个正位置。MUZO/Linkplay 播转码流恒回 RelTime=0；
  // 此时 state.position 只由 castContentOffsetSec 贡献，绝不能当可信读数。
  let devicePosReported = false;

  // 三个查询互不依赖 → 并发 + 各自 1.2s 硬顶。串行时一台离线设备会把每次
  // HA 轮询拖到 9.4~18.2s(2026-11-04 240 实测,/status 预算 1s)。
  const transportTask = (async () => {
    // GetTransportInfo — state.
    try {
      const xml = await cappedStatusSoap(soapCall(avTransportUrl, AV_TRANSPORT, "GetTransportInfo", { InstanceID: "0" }), "GetTransportInfo");
      const sm = xml.match(/<CurrentTransportState>([^<]*)<\/CurrentTransportState>/i);
      if (sm) {
        state.state = sm[1].trim();
        lastTransportState.set(deviceId, { state: state.state, at: sampledAt });
      }
      markOk(deviceId);
    } catch (e: any) {
      markFailed(deviceId, "GetTransportInfo", e);
      // 抖动 ≠ 已停止:沿用最近一次成功读数(详见 lastTransportState 注释)。
      const cached = lastTransportState.get(deviceId);
      if (cached && sampledAt - cached.at <= TRANSPORT_STATE_CACHE_MS) {
        state.state = cached.state;
        log.warn(`[dlna] ${deviceId}: GetTransportInfo 失败,沿用 ${cached.state}(${Math.round((sampledAt - cached.at) / 1000)}s 前的读数)`);
      }
    }
  })();

  const positionTask = (async () => {
    // GetPositionInfo — position + duration + TrackURI(供 poll 路径 track_changed 检测)。
    try {
      const xml = await cappedStatusSoap(soapCall(avTransportUrl, AV_TRANSPORT, "GetPositionInfo", { InstanceID: "0" }), "GetPositionInfo");
      const relTime = xml.match(/<RelTime>([^<]*)<\/RelTime>/i)?.[1].trim();
      const trackDur = xml.match(/<TrackDuration>([^<]*)<\/TrackDuration>/i)?.[1].trim();
      const trackUri = xml.match(/<TrackURI>([^<]*)<\/TrackURI>/i)?.[1].trim();
      // 设备上报的是**输出流时间轴**(RelTime / TrackDuration)。倍速下必须换算回
      // 内容时间再参与任何判断：1.5x 时 60s 歌的 TrackDuration 只有 40s。
      if (relTime && relTime !== "NOT_IMPLEMENTED") {
        rawStreamPos = parseHms(relTime);
        if (rawStreamPos > 0) devicePosReported = true;
        // RelTime 是**本次 URI 起点**的相对秒 ⇒ 内容位置 = 起播偏移 + 流秒×倍速。
        state.position = castContentOffsetSec + streamToContentSec(rawStreamPos, speed);
      }
      if (trackDur && trackDur !== "NOT_IMPLEMENTED") {
        state.duration = streamToContentSec(parseHms(trackDur), speed);
      }
      if (trackUri && trackUri !== "") state.trackUri = trackUri;
    } catch {}
  })();

  const volumeTask = renderingControlUrl
    ? (async () => {
        // GetVolume — RenderingControl。
        await Promise.allSettled([
          (async () => {
            try {
              const xml = await cappedStatusSoap(soapCall(renderingControlUrl, RENDERING_CONTROL, "GetVolume", { InstanceID: "0", Channel: "Master" }), "GetVolume");
              const vm = xml.match(/<CurrentVolume>([^<]*)<\/CurrentVolume>/i);
              if (vm) state.volume = parseInt(vm[1].trim(), 10) || 0;
            } catch {}
          })(),
          // GetMute —— 单独一次调用。部分设备实现了 GetVolume 却没实现 GetMute,
          // 所以独立 try,失败只当作"未静音",不影响音量读数。
          (async () => {
            try {
              const xml = await cappedStatusSoap(soapCall(renderingControlUrl, RENDERING_CONTROL, "GetMute", { InstanceID: "0", Channel: "Master" }), "GetMute");
              const mm = xml.match(/<CurrentMute>([^<]*)<\/CurrentMute>/i);
              if (mm) {
                const v = mm[1].trim().toLowerCase();
                state.muted = v === "1" || v === "true" || v === "yes";
              }
            } catch {}
          })(),
        ]);
      })()
    : Promise.resolve();

  await Promise.all([transportTask, positionTask, volumeTask]);

  // ---- 换歌检测:用 currentMedia.songId 兜底重置位置基线 ----
  // 比 TrackURI 更可靠——部分设备 GetPositionInfo 不回传 TrackURI,导致下面的
  // TrackURI 分支永不触发,position 会跨歌累加。currentMedia 在 castToDevice
  // 加载新歌时即更新,这里对比上一首即可精准重置(详见 positionEstimateSong)。
  const curSong = getCurrentMedia(deviceId)?.songId;
  const lastSong = positionEstimateSong.get(deviceId);
  if (curSong && lastSong && curSong !== lastSong) {
    positionEstimates.delete(deviceId);
  }
  positionEstimateSong.set(deviceId, curSong);

  // ---- 单调位置估计(修 DLNA 进度不前进/反复回滚) ----
  // debug 用:记住 SOAP 原始读数(下面的外推/封顶会改写 state.position)。
  const rawPos = state.position;
  const rawDur = state.duration;
  // flow 可听时钟原料：只登记设备**真的报过**的正位置（0 表示"不报"，见 lastReportedPosition）。
  // ⚠️ 必须用**输出流**位置（rawStreamPos），不能用手上已换算成内容秒的 rawPos ——
  // flow 会话的 itemStartSec / streamSec 都在输出流时间轴上，混轴会让倍速下的
  // 队列推进提前 speed 倍（1.5x 时第 1 首播到 2/3 就被判成第 2 首）。
  if (state.state === "PLAYING" && rawStreamPos > 0) {
    lastReportedPosition.set(deviceId, { sec: rawStreamPos, at: sampledAt });
  }
  // 切歌(TrackURI 变化)则重置基线,避免用上一首的进度外推。
  const cachedBaseline = positionEstimates.get(deviceId);
  if (cachedBaseline && state.trackUri && cachedBaseline.trackUri && cachedBaseline.trackUri !== state.trackUri) {
    positionEstimates.delete(deviceId);
  }
  const base = positionEstimates.get(deviceId);
  // 封顶用时长:优先基线里的(设备可信采样记下的),基线被换歌检测清掉时退到
  // castToDevice 写入的曲库时长(见 mediaDuration 注释)。
  const durCap = base && base.dur > 0 ? base.dur : (mediaDuration.get(deviceId) || 0);

  // ---- seek 落位保护窗:丢弃"seek 之前采样"的读数 ----
  // 这一步必须放在状态分支**之前**:播放态、暂停态都会踩同一个坑 ——
  // 拖动后设备回的还是旧位置,PLAYING 分支会把它当可信基线,暂停分支会把它当冻结值。
  // 判据:预期位置 = 目标 + 已过时间(仅播放态推进);偏离超过容差即视为陈旧采样,
  // 直接用预期值回填 state.position,让后续逻辑看到的就是"应当处于的位置"。
  const guard = seekGuards.get(deviceId);
  if (guard) {
    const ageMs = sampledAt - guard.at;
    if (seekGuardExpired(guard, sampledAt)) {
      seekGuards.delete(deviceId);
      log.debug(`[DLNA][seek-guard] ${deviceId} 保护窗到期(目标 ${Math.round(guard.target)}s),恢复采纳设备读数`);
    } else if (isSeekReadingStale(guard, sampledAt, state.position, state.state === "PLAYING", undefined, speed)) {
      const expected = seekExpectedPosition(guard, sampledAt, state.state === "PLAYING", speed);
      log.debug(
        `[DLNA][seek-guard] ${deviceId} 丢弃陈旧读数 reported=${Math.round(state.position)}s`
        + ` vs 预期=${Math.round(expected)}s(目标 ${Math.round(guard.target)}s,窗内剩 ${Math.round(SEEK_GUARD_MS - ageMs)}ms)`,
      );
      state.position = expected;
    }
  }

  if (state.state === "PLAYING") {
    if (devicePosReported && state.position > 0) {
      // 本次 SOAP 采样可信 -> 作为新基线(顺带记下 duration 用于封顶/兜底)。
      positionEstimates.set(deviceId, { pos: state.position, at: sampledAt, dur: state.duration || durCap, trackUri: state.trackUri });
    } else if (base) {
      // 设备本次未上报 position(返回 0/未实现,MUZO 播转码 chunked 流时恒如此)
      // -> 用基线 + 墙上时钟外推。基线允许 pos=0(起播锚点)。
      if (base.pausedAt || Date.now() - base.at >= POSITION_ESTIMATE_MAX_AGE_MS) {
        // 暂停后恢复 / 基线过老:从冻结读数重新起算,避免把暂停时长算进进度。
        positionEstimates.set(deviceId, { pos: base.pos, at: sampledAt, dur: base.dur || durCap, trackUri: base.trackUri });
        state.position = base.pos;
      } else {
        // 外推按**内容时间**走：设备不报位置时，墙钟每过 1s 内容前进 speed 秒
        // （1.5x 下 60s 的歌 40s 播完；不乘 speed 会让进度条比声音慢 1/speed）。
        let adv = base.pos + ((sampledAt - base.at) / 1000) * speed;
        // 封顶到已知时长:不报位置的设备(实测 HiVi)全靠外推,不封顶就会
        // 无限涨(631s / 346s 的歌),前端进度离谱且永远等不到结束。
        if (durCap > 0) adv = Math.min(adv, durCap);
        state.position = adv;
        // 刷新基线时间戳,让外推持续前进(下一次若仍 0 继续接力)。
        positionEstimates.set(deviceId, { pos: adv, at: sampledAt, dur: base.dur, trackUri: base.trackUri });
      }
    } else {
      // 从未有过基线(非 castToDevice 起播,如设备自播/播报):就地播种,
      // 让进度至少开始单调前进,而不是永远卡 0。
      // 有起播偏移(重投/seek)时以偏移为锚，否则重投后又会冻在偏移值上。
      positionEstimates.set(deviceId, { pos: Math.max(0, state.position), at: sampledAt, dur: state.duration || durCap, trackUri: state.trackUri });
    }
    // duration 缺失(设备不报 TrackDuration)时用已知时长兜底,
    // 否则前端 tickTimer 因 duration<=0 不本地插值,进度只能靠 2s 轮询跳进。
    if (state.duration <= 0 && durCap > 0) state.duration = durCap;
  } else if (state.state === "PAUSED_PLAYBACK" || state.state === "TRANSITIONING") {
    // 暂停/缓冲:冻结基线而不是清除 —— 设备在这些态常回 0,若清基线,
    // 恢复播放后外推从 0 重爬,前端表现为进度反复回滚到前几秒。
    if (base && !base.pausedAt && state.position <= 0) {
      // 进入暂停:把当前外推读数冻结为基线。
      let frozen = base.pos + ((sampledAt - base.at) / 1000) * speed;
      if (durCap > 0) frozen = Math.min(frozen, durCap);
      positionEstimates.set(deviceId, { pos: frozen, at: sampledAt, dur: base.dur || durCap, trackUri: base.trackUri, pausedAt: sampledAt });
      state.position = frozen;
    } else if (base && state.position <= 0) {
      // 暂停持续中:回读冻结读数,不推进。
      state.position = base.pos;
    }
    if (state.duration <= 0 && durCap > 0) state.duration = durCap;
  } else {
    // 真正停止:清掉基线,下次播放从 0 重新起算。
    // 例外:seek 重投间隙的瞬态 STOPPED(Stop 已发、Play 未生效)绝不能清 ——
    // 240 实锤:170s 重投后 STOPPED 样本把 170 锚点删掉,随后 PLAYING rawPos=0
    // 只能就地播种 0 → 进度/歌词从头重爬(用户观感"回到同一首歌重新开始",
    // 声音其实从 170s 播)。保护窗内保留基线并回填预期位置。
    const recastGuard = seekGuards.get(deviceId);
    if (recastGuard && !seekGuardExpired(recastGuard, sampledAt)) {
      const expected = seekExpectedPosition(recastGuard, sampledAt, false, speed);
      log.debug(`[DLNA][seek-guard] ${deviceId} 重投间隙 STOPPED,保留基线并回填预期 ${Math.round(expected)}s`);
      state.position = expected;
    } else {
      positionEstimates.delete(deviceId);
    }
  }

  // debug:设备侧真相的完整落地结果。raw=SOAP 原始读数,pos/dur=经外推·封顶·兜底后的
  // 最终值(两者不同即"设备不报位置,走了本地估计");前端进度再与之对不上就是上层的事了。
  // flow(2026-11-14):连续流不会在换曲时把 RelTime 归零 ⇒ 对外位置必须减去
  // **当前曲在流里的起点**（起点由 flow 会话按编码器实际产出登记，见
  // services/player/flowProgress.ts）。放在这里而不是协议 player 的 pollState：
  // `/api/v1/peers/:id/status` 直接调本函数，那条路才是 Web/客户端/HA 的读数来源。
  if (state.state === "PLAYING") {
    const fp = getFlowProgress(deviceId);
    if (fp) {
      const rel = flowRelativeContentSec(fp, state.position);
      if (rel !== null) state.position = rel;
    }
  }
  log.debug(`[DLNA][status] ${deviceId} state=${state.state} rawPos=${rawPos} pos=${Math.round(state.position)} rawDur=${rawDur} dur=${Math.round(state.duration)} uri=${state.trackUri ? "y" : "n"}`);
  return state;
}

function parseHms(hms: string): number {
  const m = hms.match(/(\d+):(\d+):(\d+)/);
  if (!m) return 0;
  return parseInt(m[1]) * 3600 + parseInt(m[2]) * 60 + parseInt(m[3]);
}

// ==================== ProtocolPlayer 适配(供 UniversalPlayer 绑定)====================

/** 把 DLNA 设备状态映射为 PlayerState(PlaybackState)。对照 MA _get_playback_state。 */
function mapTransportState(state: string): PlaybackState {
  // TRANSITIONING → BUFFERING(屏蔽瞬态,但 PlayerController 乐观窗口已处理)
  if (state === "PLAYING") return PlaybackState.PLAYING;
  if (state === "PAUSED_PLAYBACK") return PlaybackState.PAUSED;
  if (state === "TRANSITIONING") return PlaybackState.BUFFERING;
  return PlaybackState.IDLE; // STOPPED / NO_MEDIA_PRESENT / 其他
}

/** 创建 DLNA 协议 player 适配器(实现 ProtocolPlayer 接口)。 */
export function createDlnaProtocolPlayer(deviceId: string): ProtocolPlayer {
  const playerId = `dlna:${deviceId}`;
  return {
    playerId,
    async playMedia(item: QueueItem, baseUrlArg: string | PlayContext, startMsArg = 0, _bridge?: PlayBridge, optsArg?: PlayMediaOptions) {
      // 契约 v1/v2 归一(阶段 5.3):字符串形态与 PlayContext 形态都落到同一份参数。
      const { baseUrl, startMs, opts } = normalizePlayContext(baseUrlArg, startMsArg, _bridge, optsArg);
      // ★ 起播即落位:QueueController 传的是**毫秒**起点(流转 / 带进度起播),
      //   必须编进流 URL 的 timeOffset(秒),否则设备从 0 秒拉流 ——
      //   真机表现就是「从 AirPlay 流转回主卧后,歌从头开始 / 进度回到 0」。
      //   与 AirPlay 的 playMedia(startMs) 同语义,不再依赖起播后二次 seek。
      const startSec = Math.max(0, Math.round(Number(startMs) || 0) / 1000);
      const { mediaUri } = await castToDevice({
        songId: item.songId, title: item.title, artist: item.artist, album: item.album,
        mime: item.mime, deviceId, baseUrl, coverArt: item.coverArt,
        ...(startSec > 0 ? { timeOffset: startSec } : {}),
        // 组内扇出显式传组倍速;单机不传 = castToDevice 读本设备偏好(见 CastOptions.speed)。
        ...(opts?.speed ? { speed: opts.speed } : {}),
      });
      return { mediaUri };
    },
    async stop() { await stopDevice(deviceId); },
    async pause() { await pauseDevice(deviceId); },
    async resume() { await playDevice(deviceId); },
    async seek(s: number) { await seekDevice(deviceId, s); },
    async setVolume(v: number) { await setDeviceVolume(deviceId, v); },
    /** 设备是否还在发现缓存里且可用(见 ProtocolPlayer.isAvailable 注释)。 */
    isAvailable() { return isDeviceAvailable(deviceId); },
    async pollState(): Promise<PlayerState> {
      const st = await getDeviceStatus(deviceId);
      // ⚠️ 设备不在发现缓存时 `getDeviceStatus` 会**冒充 STOPPED**(见其 `!device?.avTransportUrl`
      // 早退分支):容器重启 / 重新发现窗口期里这台设备还没进 `cachedDevices`,读数就恒为
      // 「STOPPED pos=0」→ tracker 读成"设备真的停了" → 连续 2 次判卡死后**放行切歌**
      // (真机复现:重启后 35s,DLNA 队列凭空少一首、位置归零,极易被误判成 seek bug)。
      // 与 sendspin 侧 `unavailable` 同一条纪律:**读不到真实状态就不许冒充** —— 标上标记后
      // QueueController 不喂 tracker、不计数,等设备重新发现再走恢复续播(见 noteLinkLost)。
      // 注意判据必须是「是否在发现缓存里」(isDeviceKnown)而不是 `isDeviceAvailable`
      // (runtimes 的 available 位,对未知设备乐观返回 true),后者在这里会漏判。
      const unknownDevice = !isDeviceKnown(deviceId);
      // flow(2026-11-14):连续流不会在换曲时把 RelTime 归零 ⇒ 对外位置必须减去
      // **当前曲在流里的起点**（起点由 flow 会话按编码器实际产出登记，见
      // services/player/flowProgress.ts）。不换算时 1.5x 下第 2 首一开始就显示 25s，
      // 进度条直接越过 duration。
      const position = st.position;
      return {
        playerId,
        playbackState: mapTransportState(st.state),
        position,
        duration: st.duration,
        mediaUri: st.trackUri, // 来自 GetPositionInfo 的 TrackURI,供 track_changed 检测
        updatedAt: Date.now(),
        speed: getPlaybackSpeed(deviceId),
        ...(unknownDevice ? { unavailable: true } : {}),
      };
    },
  };
}
