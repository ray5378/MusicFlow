// AirPlay 设备表（中立层，MA 供给）
//
// 2026-12-10 native 整树删除（阶段二 A3）：设备表原先长在 `services/airplay/discovery.ts`
// 里，与 mDNS 浏览（bonjour）、AP2 能力解析、桥存活兜底（bridgeHealth）耦合在一起。
// MA-Only 之后设备来源只剩一条 —— `index.ts` 的 MA `players/all` 同步回调
// （`setMaDeviceSinks({ airplay })`）；本进程**从不启动 mDNS 浏览器**，所以 discovery.ts
// 里除「表 + 访问器 + 事件 + 持久化 hook」之外的部分全部随子树删除。
//
// 依赖方向（守卫 `check-renderer-plugin-boundary` B1）：本模块位于 deviceRegistry
// 中立层，不得引用任何协议子树；只需 settings + logger + 同层的 airplayRecords。
import { getSetting, setSetting } from "../settings.js";
import { createLogger } from "../../utils/logger.js";
import { setAirPlayDeviceAccess, setAirPlayRuntimeCleanup } from "./airplayRecords.js";
import { deleteAirPlayVolumeState } from "./airplayVolumeState.js";

const log = createLogger("AIRPLAY");

/** AP2 侧 TXT 能力快照（MA 模式下恒空；保留字段只为设备视图/旧前端不炸）。 */
export interface AirPlayAp2Info {
  features?: string;
  srcvers?: string;
  protovers?: string;
  flags?: string;
  gid?: string;
  model?: string;
  lastSeen: number;
}

/** 设备在 set/pair 中的可观测归属（MA 不提供，保留类型兼容）。 */
export interface AirPlaySetMembership {
  id: string;
  kind: "home-theater" | "stereo-pair";
  role: "carrier" | "speaker";
  carrierId: string;
  endpoints: string[];
  silentMemberId?: string;
  rendersAudio: boolean;
  roomName?: string;
}

export interface AirPlayDevice {
  id: string;
  name: string;
  alias?: string;
  disabled?: boolean;
  host: string;
  port: number;
  pk?: string;
  et?: string;
  am?: string;
  manufacturer?: string;
  deviceModel?: string;
  md?: string;
  passwordRequired?: boolean;
  psgid?: string;
  psgtp?: string;
  pgmid?: string;
  psgsz?: string;
  gpn?: string;
  tsid?: string;
  set?: AirPlaySetMembership;
  supportsBuffered?: boolean;
  supportsPtp?: boolean;
  ap2Only?: boolean;
  flags?: string;
  supportsRsa: boolean;
  supportsAp2: boolean;
  ap2?: AirPlayAp2Info;
  lastSeen: number;
  available: boolean;
}

/** 没有任何刷新超过该时长 ⇒ 置离线（MA 每轮同步会刷新 lastSeen）。 */
const STALENESS_MS = 90 * 1000;

const devices = new Map<string, AirPlayDevice>();

export type AirPlayEvent =
  | { type: "alive"; device: AirPlayDevice }
  | { type: "byebye"; id: string };
const listeners = new Set<(e: AirPlayEvent) => void>();

export function onAirPlayEvent(cb: (e: AirPlayEvent) => void): void {
  listeners.add(cb);
}

function emit(e: AirPlayEvent): void {
  for (const cb of listeners) {
    try {
      cb(e);
    } catch (err) {
      log.warn("airplay 事件订阅者异常", { err: (err as Error)?.message || err });
    }
  }
}

/** 持久化 hook（由 airplayRecords.wireAirPlayPersistence 注入）。 */
type PersistFn = (d: AirPlayDevice, online: boolean) => AirPlayDevice;
let persist: PersistFn | null = null;
export function setAirPlayPersist(fn: PersistFn | null): void {
  persist = fn;
}

/** 归一设备标识：`86:bc:3f:fb:a3:08` / `86BC3FFBA308` / `86-bc-…` → 同一键。
 *  MA 的 player_id 与台账里历史行的口径不一致时必须靠它对齐（原 discovery 同款）。 */
export function normalizeAp2DeviceId(raw: string): string {
  const t = (raw || "").trim();
  if (!t) return "";
  const hex = t.replace(/[^0-9a-fA-F]/g, "");
  return hex.length === 12 && /^[0-9a-fA-F:\-\s]+$/.test(t) ? hex.toUpperCase() : t;
}

// ---------------------------------------------------------------------------
// 已知地址持久化：持久化行不含 host/port，重启后回填上次已知地址（原 discovery 同款）。
// MA 模式下行内地址只用于展示/日志，不参与任何探测。
// ---------------------------------------------------------------------------
const AIRPLAY_ADDR_SETTING_PREFIX = "airplay_addr:";
const addrMemo = new Map<string, string>();

function persistDeviceAddr(d: AirPlayDevice): void {
  if (!d.host || !d.port) return;
  const addr = `${d.host}:${d.port}`;
  if (addrMemo.get(d.id) === addr) return;
  try {
    setSetting(AIRPLAY_ADDR_SETTING_PREFIX + d.id, addr);
    addrMemo.set(d.id, addr);
  } catch {
    /* 落库失败不阻塞发现 */
  }
}

function hydrateDeviceAddr(dev: AirPlayDevice): void {
  if (dev.host && dev.port) return;
  try {
    const addr = getSetting(AIRPLAY_ADDR_SETTING_PREFIX + dev.id);
    if (!addr) return;
    const i = addr.lastIndexOf(":");
    if (i <= 0) return;
    const host = addr.slice(0, i);
    const port = Number(addr.slice(i + 1));
    if (!host || !Number.isFinite(port) || port <= 0) return;
    dev.host = host;
    dev.port = port;
  } catch {
    /* 读失败保持原样 */
  }
}

// ---------------------------------------------------------------------------
// 访问器
// ---------------------------------------------------------------------------

/** 当前设备列表（读取时套用 90s 陈旧判定）。 */
export function getAirPlayDevices(): AirPlayDevice[] {
  const now = Date.now();
  for (const d of devices.values()) {
    if (now - d.lastSeen > STALENESS_MS) d.available = false;
  }
  return Array.from(devices.values());
}

export function getAirPlayDevice(id: string): AirPlayDevice | undefined {
  const d = devices.get(id);
  if (!d) return undefined;
  if (Date.now() - d.lastSeen > STALENESS_MS) d.available = false;
  return d;
}

/** 从 DB 恢复的离线行入列（等 MA 下一轮同步置在线）。 */
export function addPersistedAirPlayDevice(dev: AirPlayDevice): void {
  hydrateDeviceAddr(dev);
  devices.set(dev.id, dev);
}

/** 永久删除（用户显式移除设备）。 */
export function removeAirPlayDevice(id: string): void {
  devices.delete(id);
}

/** 清空整表（停用 AirPlay 服务时用；不触碰 DB 台账）。 */
export function clearAirPlayDevices(): void {
  devices.clear();
}

// ---------------------------------------------------------------------------
// MA 同步（唯一写入源）
// ---------------------------------------------------------------------------
export interface AirPlayDiscoveredDevice {
  deviceId: string;
  name: string;
  available: boolean;
}

/** MA 模式下的设备来源：用 MA `players/all` 的结果驱动同一份内存设备表。
 *
 *  - 已存在设备只更新 name/available，不覆盖用户配置；
 *  - 在线状态变化才发 alive/byebye（与旧 mDNS 同口径，QueueController 靠它注册播放器）；
 *  - 本轮未出现的设备置离线并保留，用户仍可在播放器页管理；
 *  - 禁用的设备保持在表里，由 peer reconcile 统一过滤。 */
export function syncAirPlayDevicesFromMa(list: readonly AirPlayDiscoveredDevice[]): void {
  const now = Date.now();
  const seen = new Set<string>();
  for (const item of list) {
    const id = normalizeAp2DeviceId(item.deviceId);
    if (!id) continue;
    seen.add(id);
    const existing = devices.get(id);
    const wasKnown = !!existing;
    const wasAvailable = !!existing?.available;
    const dev: AirPlayDevice = existing ?? {
      id,
      name: item.name || id,
      host: "",
      port: 0,
      supportsRsa: false,
      supportsAp2: false,
      lastSeen: now,
      available: false,
    };
    dev.name = item.name || dev.name;
    dev.available = item.available;
    if (item.available) dev.lastSeen = now;
    if (persist) {
      const merged = persist(dev, item.available);
      if (merged) {
        dev.alias = merged.alias;
        dev.disabled = merged.disabled;
      }
    }
    devices.set(id, dev);
    if (dev.available && (!wasKnown || !wasAvailable)) emit({ type: "alive", device: dev });
    else if (!dev.available && wasAvailable) emit({ type: "byebye", id });
  }
  for (const d of Array.from(devices.values())) {
    if (seen.has(d.id) || !d.available) continue;
    d.available = false;
    if (persist) persist(d, false);
    emit({ type: "byebye", id: d.id });
  }
}

// 台账接线：原 control.ts 在模块初始化时注入，现随整树删除搬到本模块（同层单向）。
setAirPlayDeviceAccess({
  get: (id) => getAirPlayDevice(id),
  addPersisted: (dev) => addPersistedAirPlayDevice(dev),
  remove: (id) => removeAirPlayDevice(id),
  setPersist: (fn) => setAirPlayPersist(fn),
});

// 永久删除设备时清掉它的持久化音量行：删除语义 = 「这台设备从没被配置过」。
setAirPlayRuntimeCleanup((deviceId) => {
  deleteAirPlayVolumeState(deviceId);
});

export { persistDeviceAddr };
