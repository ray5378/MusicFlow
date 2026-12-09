// AirPlay device discovery via mDNS — mirrors how Music Assistant finds
// RAOP endpoints (`_raop._tcp.local.`). Zero new dependencies: we browse with
// the same `bonjour-service` package the backend already ships.
//
// Notes:
//   - **设备表以 `_raop._tcp` 为主**(AP1 链路的行为基线,逐字不变)。
//     `_airplay._tcp` 在满足 AP2 条件(deviceid + protovers ≥1.1 + 可路由地址)时
//     可**单独建行**(纯 AP2 设备);若 `_raop` 后到,按归一 deviceid 合并。
//     纯 AP2 设备只有在 AP2 发送端可用时才有意义,因此不满足 protovers 的
//     `_airplay` 记录仍然只缓存能力、不建设备。
//   - AP2 判定不靠记忆里的某一个 features 位:以「同时广播 `_airplay._tcp` 且
//     `protovers ≥ 1.1`」为准,并把 `features/srcvers/protovers/gid/flags` 原样留存
//     给 E3 的握手/加密使用。位定义由 230 接收器实测反证,不凭猜。
//   - TXT fields we care about: `et` (encryption types, `1` = RSA supported),
//     `pk` (device RSA public key, base64), `am` (model name), `flags`, `vv`;
//     AP2 侧:`deviceid`(对齐键)/ `features` / `srcvers` / `protovers` / `gid`。
import { Bonjour, Service, Browser } from "bonjour-service";
import net from "node:net";
import { createLogger } from "../../utils/logger.js";
import { isMaBackend } from "../ma/config.js";
import { bridgeHealth } from "./bridgeHealth.js";
import { isIpLiteral, selectRoutableAddress } from "./hostAddr.js";
import { getSetting, setSetting } from "../settings.js";
import {
  deriveAirPlaySets,
  setForDevice,
  type AirPlaySetInfo,
  type AirPlaySetKind,
  type AirPlaySetRole,
} from "./sets.js";

const log = createLogger("AIRPLAY");

/** AP2 侧 TXT 能力快照(仅在设备同时广播 `_airplay._tcp` 时存在)。 */
export interface AirPlayAp2Info {
  features?: string;   // TXT features — 64 位能力位图(「0x低,0x高」)
  srcvers?: string;    // TXT srcvers — 设备固件版本
  protovers?: string;  // TXT protovers — 协议版本(≥ 1.1 才按 AP2 处理)
  flags?: string;
  gid?: string;        // TXT gid — 分组 id(AirPlay 2 多房间用,本课题不用)
  model?: string;
  lastSeen: number;    // ms epoch
}

/** [P1-10] 设备在 set/pair 中的可观测归属(供 UI/桥查端点,不改变设备表主键)。 */
export interface AirPlaySetMembership {
  id: string;
  kind: AirPlaySetKind;
  role: AirPlaySetRole;
  carrierId: string;
  endpoints: string[];
  silentMemberId?: string;
  rendersAudio: boolean;
  roomName?: string;
}

export interface AirPlayDevice {
  id: string;          // stable id (service-name token before `@`, else fqdn)
  name: string;        // friendly name from mDNS (@ 之后部分,剥离 ID 前缀)
  alias?: string;      // 用户自定义显示名(持久化于 airplay_devices.alias),空则用 name
  disabled?: boolean;  // 用户手动禁用(持久化于 airplay_devices.disabled):不出现在任何流转播放的入口
  host: string;        // routable host/IP
  port: number;        // RTSP port (4515 on LinkPlay devices, 5000 classic)
  pk?: string;         // TXT pk — device RSA public key (base64)
  et?: string;         // TXT et — "0,1" typical (1 = RSA-encrypted RAOP)
  am?: string;         // TXT am — model name
  /** [A10] TXT manufacturer — 厂商名(优先于 am 用于设备卡片)。 */
  manufacturer?: string;
  /** [A10] TXT model — 型号(优先于 am 用于设备卡片)。 */
  deviceModel?: string;
  /** TXT md — 元数据能力:「0」文本 /「1」封面 /「2」PROGRESS(RAOP,P1-06)。
   *  缺省 = 设备未广播;发送侧按全开处理(见 metadata.parseWantsMetadata)。 */
  md?: string;
  /** [B08] TXT pw — 设备要求 AirPlay 访问密码(true/1)。当前 RAOP 握手不支持
   *  Digest 密码认证 ⇒ 选择/建桥前置明确报错,不再以握手超时收场。 */
  passwordRequired?: boolean;
  // ---- [P1-10] Home Theater / Stereo Pair 稳定键(MA parse_set_membership 同源)----
  /** TXT psgid — Apple TV set id(稳定,不随会话变化)。 */
  psgid?: string;
  /** TXT psgtp — set 类型;"1" = Home Theater。 */
  psgtp?: string;
  /** TXT pgmid — set 内位置:0=carrier(Apple TV),>0=speaker。 */
  pgmid?: string;
  /** TXT psgsz — set 成员数量。 */
  psgsz?: string;
  /** TXT gpn — 房间名(播放器显示名优先)。 */
  gpn?: string;
  /** TXT tsid — Stereo Pair id。 */
  tsid?: string;
  /** 推导后的 set 归属(getAirPlayDevices 时刷新;不在 mDNS 层持久化)。 */
  set?: AirPlaySetMembership;
  // ---- [P1-02] AP2 能力面(仅观测,不据此切协议)----
  /** features bit 40(SupportsBufferedAudio)。 */
  supportsBuffered?: boolean;
  /** features bit 41(SupportsPTP)。 */
  supportsPtp?: boolean;
  /** 纯 AP2(没有任何 `_raop` 记录):本仓无 buffered/PTP 路由 ⇒ 明确不可选。 */
  ap2Only?: boolean;
  flags?: string;
  supportsRsa: boolean;// et contains "1"
  /** 该设备是否具备 AirPlay 2 能力(= 同时广播 `_airplay._tcp` 且 protovers ≥ 1.1)。
   *  **只是能力标记**:投屏仍走 AP1,直到 E3~E5 的发送端落地后才由 renderer 分流。 */
  supportsAp2: boolean;
  /** AP2 TXT 原始能力(没有 `_airplay._tcp` 记录时缺省)。 */
  ap2?: AirPlayAp2Info;
  lastSeen: number;    // ms epoch
  available: boolean;
}

const STALENESS_MS = 90 * 1000; // no mDNS refresh in 90s → mark unavailable

/** 桥会话存活新鲜度窗口(ms):桥每 2s 上报一次 bridgeStats,给 5 个周期余量。
 *  见 bridgeAliveDevices 注释:播放中的设备不能因为 mDNS 漏刷新被判离线。 */
const BRIDGE_ALIVE_FRESH_MS = 10_000;

/** 播放中设备「在线」兜底:桥会话存活且仍有投流余量 ⇒ 视为在线。
 *
 *  根因(240 2026-12-02):AirPlay 可用性此前只靠 `_raop._tcp` 的 90s 新鲜度 +
 *  30s 一次的单播重查;播放本身不会刷新 mDNS 记录,容器/接收端偶尔漏收一次应答
 *  就会翻成离线,下一次应答又翻回在线 —— 用户看到「明明正在播放,前端却显示离线」
 *  的来回抖动。桥(RAOP/AP2 会话)每 2s 都有真实 tick,是比 mDNS 更可信的在线证据。
 *
 *  只在「桥行新鲜且 availability=ok」时兜底;空闲无会话时桥行会自然过期,
 *  仍由 mDNS 的 90s 新鲜度决定,不影响「设备真的关机/断电」的离线判定。 */
function bridgeAliveDevices(): Record<string, boolean> {
  try {
    // 判据 = 桥 tick 新鲜 + 设备侧仍有余量(inQueue/lead>0),见 bridgeHealth.aliveIds。
    // 不用桥侧 availability 状态机:它对 timing=capable 判定失败的设备会误报 unavailable
    // (240 GGMM 实测:RAOP 正在出声、tick 每 2s 一条,availability 却是 unavailable)。
    // 该状态机已随通知链于 2026-12-09 摘除,结论留在此处防止重新引入。
    return bridgeHealth.aliveIds(BRIDGE_ALIVE_FRESH_MS);
  } catch {
    return {}; // 读失败不阻断列表
  }
}

function isBridgeAlive(alive: Record<string, boolean>, id: string): boolean {
  return alive[id] === true || alive[id.toUpperCase()] === true;
}

/** 主动可达性探测阈值(ms):超过该时长没有被 mDNS 刷新,就做一次 TCP 探测。
 *  90s 的判离线窗口里留两次探测机会。 */
const PROBE_AFTER_MS = 60_000;
const PROBE_TIMEOUT_MS = 1_500;
const probing = new Set<string>();

/** [2026-12-02] 对「久未收到 mDNS 通告」的设备做一次 TCP 可达性探测。
 *
 *  根因:部分接收端(H5MKII / GGMM 240A64FED051)对周期性 PTR/SRV 重查不回应,
 *  lastSeen 无法续期 ⇒ 90s 后前端无故显示离线,设备其实一直在网、也能直接投播。
 *  mDNS 是「广播发现」,不应作为唯一的在线判据;这里用投播端口做 TCP 连接,
 *  连上即证明设备在线并续 lastSeen(与 bridgeAlive 的播放中兜底互补:
 *  空闲时靠主动探测,播放时靠桥 tick)。
 *  只探测陈旧设备、每设备同时最多一个探测;失败不主动置离线(交给 90s 判据)。 */
function probeStaleDevices(): void {
  const alive = bridgeAliveDevices();
  const now = Date.now();
  for (const d of devices.values()) {
    if (now - d.lastSeen <= PROBE_AFTER_MS) continue;
    if (isBridgeAlive(alive, d.id)) {
      d.lastSeen = now;
      d.available = true;
      continue;
    }
    probeDevice(d);
  }
}

/** 单设备 TCP 可达性探测(已探测中/无地址则跳过)。 */
function probeDevice(d: AirPlayDevice): void {
  if (probing.has(d.id) || !d.host || !d.port) return;
  probing.add(d.id);
  let settled = false;
  const sock = net.connect({ host: d.host, port: d.port });
  const finish = (ok: boolean) => {
    if (settled) return;
    settled = true;
    probing.delete(d.id);
    try { sock.destroy(); } catch { /* ignore */ }
    if (!ok) return;
    const dev = devices.get(d.id);
    if (!dev) return;
    const wasAvailable = dev.available;
    dev.lastSeen = Date.now();
    dev.available = true;
    if (!wasAvailable) emit({ type: "alive", device: dev });
  };
  sock.setTimeout(PROBE_TIMEOUT_MS);
  sock.once("connect", () => finish(true));
  sock.once("timeout", () => finish(false));
  sock.once("error", () => finish(false));
}

// ---------------------------------------------------------------------------
// 已知地址持久化(2026-12-02)
//
// 根因:GMMM 这类接收端不响应周期性 mDNS 重查,重启后内存设备表只能从
// `airplay_devices` 恢复 —— 那一层**不含地址**,host 为空 ⇒ 设备被当成离线、
// 被组路由剔除,连 TCP 探测也无从下手(必须有 host/port 才能连)。结果就是
// 「重启后一直离线、明明通电在线,也进不了组」。
// 修法:发现到设备时把 host:port 落到 settings(变化才写),启动恢复持久化设备
// 时回填地址,并立刻做一次 TCP 探测确认在线。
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
  } catch { /* 落库失败不阻塞发现 */ }
}

/** 从 settings 读回上次已知地址并回填(仅当持久化行没有地址时)。 */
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
  } catch { /* 读失败保持原样 */ }
}

/** AP2 协议版本下限:低于 1.1 的 `_airplay._tcp` 广播不具备 AP2 会话语义。 */
const AP2_MIN_PROTOVERS: [number, number] = [1, 1];

let bonjour: Bonjour | null = null;
let browser: Browser | null = null;       // `_raop._tcp` — 设备表唯一来源
let ap2Browser: Browser | null = null;    // `_airplay._tcp` — 只提供能力标记
let tick: ReturnType<typeof setInterval> | null = null;
const devices = new Map<string, AirPlayDevice>();
/** 当前仍有 `_raop` 记录的归一 deviceid:用于区分「RAOP+AP2 双广播」与纯 AP2。 */
const raopIds = new Set<string>();
/** deviceid(归一后)→ AP2 能力。与 devices 分表:能力可以**先于** raop 记录到达。 */
const ap2Caps = new Map<string, AirPlayAp2Info>();

export type AirPlayEvent =
  | { type: "alive"; device: AirPlayDevice }
  | { type: "byebye"; id: string };
const listeners = new Set<(e: AirPlayEvent) => void>();
export function onAirPlayEvent(cb: (e: AirPlayEvent) => void): void {
  listeners.add(cb);
}
function emit(e: AirPlayEvent): void {
  for (const cb of listeners) {
    try { cb(e); } catch (err) { log.warn("airplay 事件订阅者异常", { err: (err as Error)?.message || err }); }
  }
}

/** Persistence hook, wired by control.ts (keeps discovery UI-free). Called with
 *  a discovered/offline device so its row is upserted (alias/disabled preserved).
 *  Returning a device lets discovery re-apply persisted alias/disabled. */
type PersistFn = (d: AirPlayDevice, online: boolean) => AirPlayDevice;
let persist: PersistFn | null = null;
export function setAirPlayPersist(fn: PersistFn | null): void {
  persist = fn;
}

function deviceIdOf(svc: Service): string {
  const name = svc.name || "";
  const at = name.indexOf("@");
  if (at > 0) return name.slice(0, at);
  return svc.fqdn || svc.host || `${svc.host}:${svc.port}`;
}

/** Friendly name from mDNS: strip the leading "<id>@" token, keep the rest
 *  ("00226CFFA0C0@HiVi H5MKII" → "HiVi H5MKII"). Falls back to the raw name
 *  when there is no "@" delimiter. */
function friendlyNameOf(svc: Service): string {
  const name = svc.name || "";
  const at = name.indexOf("@");
  if (at >= 0) return name.slice(at + 1).trim() || name;
  return name || deviceIdOf(svc);
}

/** 归一 mDNS 里的设备标识:`86:bc:3f:fb:a3:08` / `86BC3FFBA308` / `86-bc-…` → 同一键。
 *  `_raop` 记录把 MAC 写在服务名前缀(`<MAC>@<名字>`),`_airplay` 记录把它放在 TXT
 *  `deviceid` 里且**常带冒号** —— 不归一会导致两条记录永远对不上、AP2 能力标不上。 */
export function normalizeAp2DeviceId(raw: string): string {
  const t = (raw || "").trim();
  if (!t) return "";
  const hex = t.replace(/[^0-9a-fA-F]/g, "");
  // 只在「整串就是 12 位十六进制(可带 : - 分隔)」时归一;fqdn 之类的 id 保持原样。
  return hex.length === 12 && /^[0-9a-fA-F:\-\s]+$/.test(t) ? hex.toUpperCase() : t;
}

/** `protovers ≥ min`(缺省 / 解析不出 → false:宁可不认 AP2,也不要误判后投屏失败)。 */
export function protoversAtLeast(v: string | undefined, min: [number, number]): boolean {
  if (!v) return false;
  const m = /(\d+)\s*\.\s*(\d+)/.exec(v);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > min[0] || (major === min[0] && minor >= min[1]);
}

function txtOf(svc: Service): Record<string, string> {
  const txt: Record<string, string> = {};
  for (const k of Object.keys(svc.txt || {})) txt[k] = String(svc.txt[k]);
  return txt;
}

/** [B08] TXT `pw`(true/1)= 设备要求访问密码。 */
function requiresPassword(txt: Record<string, string>): boolean {
  const pw = (txt.pw || "").trim().toLowerCase();
  return pw === "true" || pw === "1";
}

/** 解析 AP2 `features`(TXT 形如 `0x低32位,0x高32位`)的单个能力位。
 *  bit 40 = SupportsBufferedAudio,bit 41 = SupportsPTP(pyatv/MA 同源位号)。 */
export function ap2FeatureBit(features: string | undefined, bit: number): boolean {
  if (!features) return false;
  const [loRaw, hiRaw] = features.split(",");
  const lo = Number.parseInt(loRaw || "", 16);
  const hi = Number.parseInt(hiRaw || "", 16);
  if (bit < 32) return Number.isFinite(lo) && ((lo >>> bit) & 1) === 1;
  if (bit < 64) return Number.isFinite(hi) && ((hi >>> (bit - 32)) & 1) === 1;
  return false;
}

/** 把 AP2 能力挂到设备上(唯一写 `supportsAp2` 的地方)。 */
function applyAp2(dev: AirPlayDevice): void {
  const info = ap2Caps.get(normalizeAp2DeviceId(dev.id));
  dev.ap2 = info;
  dev.supportsAp2 = !!info && protoversAtLeast(info.protovers, AP2_MIN_PROTOVERS);
  // [P1-02] 能力位只做观测/准入;纯 AP2(无 RAOP)在本仓没有 buffered/PTP 路由。
  dev.supportsBuffered = ap2FeatureBit(info?.features, 40);
  dev.supportsPtp = ap2FeatureBit(info?.features, 41);
  dev.ap2Only = dev.supportsAp2 && !raopIds.has(normalizeAp2DeviceId(dev.id));
}

function findDeviceByNormalizedId(id: string): AirPlayDevice | undefined {
  const target = normalizeAp2DeviceId(id);
  for (const d of devices.values()) if (normalizeAp2DeviceId(d.id) === target) return d;
  return undefined;
}

/** 处理一条 `_airplay._tcp` 记录:更新能力表,并在满足 AP2 条件时**单独建行**。
 *  - 已有设备(RAOP+AP2 双广播):只补/清 `supportsAp2`,可用性仍由 `_raop` 决定;
 *  - 纯 AP2 广播:deviceid + protovers ≥1.1 + 可路由地址齐备时建设备,后续 `_raop`
 *    到达会按归一 deviceid 合并覆盖;
 *  - 不满足 AP2 条件:只缓存能力,不建设备(避免 UI 出现点了报错的死设备)。 */
function upsertAp2(svc: Service): void {
  const txt = txtOf(svc);
  const rawId = txt.deviceid || txt.deviceId || "";
  const id = normalizeAp2DeviceId(rawId);
  if (!id) return; // 没有 deviceid 无法与 raop 记录对齐,忽略(不猜)
  const info: AirPlayAp2Info = {
    features: txt.features,
    srcvers: txt.srcvers,
    protovers: txt.protovers,
    flags: txt.flags,
    gid: txt.gid,
    model: txt.model,
    lastSeen: Date.now(),
  };
  ap2Caps.set(id, info);
  const dev = devices.get(id) || findDeviceByNormalizedId(id);
  if (dev) {
    const before = dev.supportsAp2;
    const wasAvailable = dev.available;
    applyAp2(dev);
    // 纯 AP2 设备的唯一在线证据就是 `_airplay` 记录本身;重新出现时恢复在线。
    if (!dev.available) {
      dev.available = true;
      dev.lastSeen = Date.now();
    }
    if (before !== dev.supportsAp2 || (wasAvailable === false && dev.available)) {
      emit({ type: "alive", device: dev });
    }
    return;
  }
  // 纯 AP2-only:只有具备 AP2 会话语义的记录才建行。
  if (!protoversAtLeast(info.protovers, AP2_MIN_PROTOVERS)) return;
  const addr = routableAddress(svc);
  if (!addr || !svc.port) return;
  const ap2Dev: AirPlayDevice = {
    id,
    name: friendlyNameOf(svc),
    host: addr,
    port: svc.port,
    pk: txt.pk || undefined,
    et: txt.et || undefined,
    am: txt.am || txt.model || undefined,
    manufacturer: txt.manufacturer || undefined,
    deviceModel: txt.model || undefined,
    flags: txt.flags !== undefined ? txt.flags : undefined,
    passwordRequired: requiresPassword(txt) || undefined,
    supportsRsa: (txt.et || "").includes("1"),
    supportsAp2: false, // 由 applyAp2 依 protovers 填
    lastSeen: Date.now(),
    available: true,
  };
  applyAp2(ap2Dev);
  if (persist) {
    const merged = persist(ap2Dev, true);
    if (merged) {
      ap2Dev.alias = merged.alias;
      ap2Dev.disabled = merged.disabled;
    }
  }
  devices.set(id, ap2Dev);
  persistDeviceAddr(ap2Dev);
  emit({ type: "alive", device: ap2Dev });
}

/** `_airplay._tcp` 记录下线:清掉能力。
 *  - 仍有 `_raop` 的合并设备:只翻回 supportsAp2=false,可用性不动;
 *  - 纯 AP2 设备:没有别的在线证据 ⇒ 标记离线并发 byebye(重新出现时 upsertAp2 恢复)。 */
function dropAp2(svc: Service): void {
  const txt = txtOf(svc);
  const id = normalizeAp2DeviceId(txt.deviceid || txt.deviceId || "");
  if (!id) return;
  ap2Caps.delete(id);
  const dev = devices.get(id) || findDeviceByNormalizedId(id);
  if (!dev) return;
  const before = dev.supportsAp2;
  applyAp2(dev);
  if (raopIds.has(id)) {
    if (before !== dev.supportsAp2) emit({ type: "alive", device: dev });
    return;
  }
  const wasAvailable = dev.available;
  dev.available = false;
  if (wasAvailable || before !== dev.supportsAp2) emit({ type: "byebye", id: dev.id });
}

/**
 * mDNS 主机名 → IPv4 的旁路表。
 *
 * 为什么需要:bonjour 偶尔只给出 SRV 的 `host`(形如 `xxx.local`)而 **A 记录为空**
 * (230 实测:同一台主机上两台 shairport,AP1 的记录带 IP、AP2 只带主机名)。
 * 直接把 hostname 当 `host` 存下去 → 投播时 `getaddrinfo` 在容器里解析不了 `.local`
 * (musl/Node 不查 mDNS)→ `cast FAILED: getaddrinfo ENOTFOUND`。
 * 这里用「同主机任一记录给出的 IPv4」回填,既拿到可路由地址,也不必在容器里装 nss-mdns。
 */
const hostIps = new Map<string, string>();

/** 取可路由地址:优先 SRV 的 addresses(IPv4 优先,纯 IPv6 网络回落可用 IPv6),
 *  其次同主机其它记录缓存,最后字面 IP。
 *  纯 `.local` 主机名不返回(容器内解析不了),交给 A/AAAA 记录或后续 srv-update。 */
function routableAddress(svc: Service): string {
  const ip = selectRoutableAddress(svc.addresses);
  const hostKey = String(svc.host || "").toLowerCase().replace(/\.$/, "");
  if (ip && hostKey) hostIps.set(hostKey, ip);
  const literal = String(svc.host || "");
  return ip || hostIps.get(hostKey) || (isIpLiteral(literal) ? literal : "");
}

function upsert(svc: Service, available = true): void {
  const txt: Record<string, string> = {};
  for (const k of Object.keys(svc.txt || {})) txt[k] = String(svc.txt[k]);
  const addr = routableAddress(svc);
  // 没有可路由地址(只有解不了的 `.local`)→ 不登记:宁可等 A 记录,
  // 也不要让一台「看起来在线、投播必 ENOTFOUND」的设备进列表。
  if (!addr || !svc.port) return;
  const id = deviceIdOf(svc);
  const et = txt.et || txt["et"] || "";
  const existing = devices.get(id);
  const dev: AirPlayDevice = {
    id,
    name: friendlyNameOf(svc),
    host: addr,
    port: svc.port,
    pk: txt.pk || undefined,
    et: et || undefined,
    am: txt.am || txt["am"] || undefined,
    manufacturer: txt.manufacturer || undefined,
    deviceModel: txt.model || undefined,
    md: txt.md || txt["md"] || undefined,
    passwordRequired: requiresPassword(txt) || undefined,
    psgid: txt.psgid || txt["psgid"] || undefined,
    psgtp: txt.psgtp || txt["psgtp"] || undefined,
    pgmid: txt.pgmid || txt["pgmid"] || undefined,
    psgsz: txt.psgsz || txt["psgsz"] || undefined,
    gpn: txt.gpn || txt["gpn"] || undefined,
    tsid: txt.tsid || txt["tsid"] || undefined,
    flags: txt.flags !== undefined ? txt.flags : undefined,
    supportsRsa: et.includes("1"),
    supportsAp2: false, // 由 applyAp2 填(取决于是否有 `_airplay._tcp` 能力)
    lastSeen: Date.now(),
    available,
  };
  // [P1-02] 先登记 RAOP 身份再算 AP2 归属:否则双广播设备会被短暂误判为纯 AP2。
  raopIds.add(normalizeAp2DeviceId(id));
  applyAp2(dev);
  // Re-apply persisted alias/disabled (survive restart + re-discovery).
  if (persist) {
    const merged = persist(dev, available);
    if (merged) {
      dev.alias = merged.alias;
      dev.disabled = merged.disabled;
    }
  }
  const first = !existing;
  devices.set(id, dev);
  // 记住可达地址:重启后即便 mDNS 不再通告,也能恢复 host/port 并主动探测。
  persistDeviceAddr(dev);
  if (first || !existing!.available || existing!.available !== available) {
    emit({ type: "alive", device: dev });
  }
}

/** Start continuous mDNS browsing for AirPlay receivers. Idempotent. */
export function startAirPlayDiscovery(): void {
  // MA 模式:设备由 MA 发现,本进程不再开 mDNS(见 services/ma/devices.ts)。
  if (isMaBackend()) return;
  if (browser) return;
  try {
    bonjour = new Bonjour();
  } catch (e: any) {
    log.warn("mDNS unavailable", { err: e?.message });
    return;
  }
  browser = bonjour.find({ type: "raop" }, (svc: Service) => {
    upsert(svc, true);
  }) as Browser;
  browser.on("up", (svc: Service) => upsert(svc, true));
  browser.on("down", (svc: Service) => {
    const id = deviceIdOf(svc);
    raopIds.delete(normalizeAp2DeviceId(id));
    const dev = devices.get(id);
    if (dev) {
      applyAp2(dev); // RAOP 消失 ⇒ 若仍有 _airplay,重算为纯 AP2(不可选)
    }
    if (dev) {
      // 播放中的设备:mDNS 的 down 可能是漏刷新/多播丢失,不得据此翻离线。
      if (isBridgeAlive(bridgeAliveDevices(), dev.id)) {
        dev.lastSeen = Date.now();
        dev.available = true;
        return;
      }
      dev.available = false;
      emit({ type: "byebye", id });
    }
  });
  browser.on("txt-update", (svc: Service) => upsert(svc, true));
  browser.on("srv-update", (svc: Service) => upsert(svc, true));
  // 第二条 browser 只认 `_airplay._tcp`:给已发现的 raop 设备补 AP2 能力标记。
  // 独立句柄(而不是合并成一次 find)是因为 bonjour-service 的 find 只接受单个 type。
  ap2Browser = bonjour.find({ type: "airplay" }, (svc: Service) => upsertAp2(svc)) as Browser;
  ap2Browser.on("up", (svc: Service) => upsertAp2(svc));
  ap2Browser.on("txt-update", (svc: Service) => upsertAp2(svc));
  ap2Browser.on("srv-update", (svc: Service) => upsertAp2(svc));
  // `_airplay` 记录消失 ⇒ 该设备不再具备 AP2 能力(但设备本身是否在线由 raop 决定)。
  ap2Browser.on("down", (svc: Service) => dropAp2(svc));
  // Some receivers (e.g. HiVi H5MKII) answer a brand-new PTR/SRV query but
  // silently ignore `browser.update()` re-queries on the same handle, so the
  // 90s staleness would mark them unavailable even though they are still on
  // the LAN. Work around it by periodically spinning a short-lived fresh
  // browser that only refreshes lastSeen (its query also reaches the
  // persistent browser, which handles alive/up/down events as usual).
  tick = setInterval(() => {
    spinQuery(3000, (svc: Service) => {
      const dev = devices.get(deviceIdOf(svc));
      if (dev) {
        const wasAvailable = dev.available;
        dev.lastSeen = Date.now();
        dev.available = true;
        // 离线→在线跳变必须发 alive:主进程据此把桥补挂到正在播放的组
        // (2026-11-12:此前只续 lastSeen 不发事件 ⇒ 设备上线后整曲无声)。
        if (!wasAvailable) emit({ type: "alive", device: dev });
      }
    });
    // AP2 能力同样需要续期:部分接收端的 `_airplay` 记录不会主动重发 TXT。
    spinQuery(3000, (svc: Service) => upsertAp2(svc), "airplay");
    // mDNS 重查对部分设备无效 ⇒ 4s 后(spinQuery 已回完)对仍陈旧的设备做 TCP 可达性探测。
    const probeTimer = setTimeout(() => probeStaleDevices(), 4_000);
    probeTimer.unref?.();
  }, 30_000);
  tick.unref?.();
  log.info("mDNS discovery started (_raop._tcp 设备表 + _airplay._tcp AP2 能力)");
}

/** 停止 mDNS 浏览:销毁 browser + bonjour + 周期刷新定时器,释放网络 socket 与 CPU。
 *  关闭 AirPlay 插件时调用(零常驻资源)。幂等。设备内存列表由调用方负责清空。 */
export function stopAirPlayDiscovery(): void {
  if (tick) { clearInterval(tick); tick = null; }
  try { browser?.stop(); } catch { /* ignore */ }
  try { ap2Browser?.stop(); } catch { /* ignore */ }
  try { bonjour?.destroy(); } catch { /* ignore */ }
  browser = null;
  ap2Browser = null;
  bonjour = null;
  ap2Caps.clear(); // 能力是 mDNS 的派生物:停掉发现就没有意义了(避免下次启动残留旧能力)
  raopIds.clear();
  log.info("mDNS discovery stopped (_raop._tcp + _airplay._tcp)");
}

/** 开一个**短命的新** browser 句柄发一次 PTR/SRV 查询,`lifeMs` 后收掉(见上面 tick 的注释:
 *  常驻句柄上的 `update()` 重查会被部分接收端忽略,所以每次「刷新」都得换新句柄)。
 *  `onHit` 决定命中后的处理:
 *    - 30s 续期只续 `lastSeen`(alive/up/down 仍由常驻 browser 负责);
 *    - 手动重扫走 upsert,刚上电、常驻 browser 还没捞到的接收端因此立刻出现。 */
function spinQuery(lifeMs: number, onHit: (svc: Service) => void, type: "raop" | "airplay" = "raop"): void {
  try {
    const b = bonjour?.find({ type }, onHit) as Browser | undefined;
    const stop = setTimeout(() => { try { b?.stop(); } catch { /* ignore */ } }, lifeMs);
    stop.unref?.();
  } catch { /* ignore */ }
}

/** 手动重扫:立刻再发一次 mDNS(_raop._tcp) 查询,收集 `windowMs` 后收掉句柄再 resolve。
 *
 *  与 30s 续期走同一条通路,区别只在命中后走 upsert(新增设备 + 落库 + 发 alive 事件),
 *  所以点完「扫描」马上能看到刚上电的接收端 —— 语义与 DLNA 的 `POST /v1/dlna/scan` 一致。
 *  discovery 未运行(插件关闭 / mDNS 不可用)时直接 resolve,由调用方回当前列表。 */
export function rescanAirPlayDevices(windowMs = 2500): Promise<void> {
  // MA 模式:扫描由 MA 负责;设备同步在后台每 60s 兜底刷新。
  if (isMaBackend()) return Promise.resolve();
  const bj = bonjour;
  if (!bj) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    let refresh: Browser;
    let refreshAp2: Browser | undefined;
    try {
      refresh = bj.find({ type: "raop" }, (svc: Service) => upsert(svc, true)) as Browser;
      // 手动重扫同样要重查 AP2 能力:设备可能刚升级/刚开启 AirPlay 2。
      refreshAp2 = bj.find({ type: "airplay" }, (svc: Service) => upsertAp2(svc)) as Browser;
    } catch (e: any) {
      log.warn("mDNS 重扫失败", { err: e?.message });
      finish();
      return;
    }
    // 这里刻意**不** unref:调用方就是在等这个窗口把本轮应答收完。
    setTimeout(() => {
      try { refresh.stop(); } catch { /* ignore */ }
      try { refreshAp2?.stop(); } catch { /* ignore */ }
      finish();
    }, windowMs);
  });
}

/** [P1-10] 把 set/pair 归属写到设备快照上(纯派生;每次读刷新,避免陈旧)。 */
function annotateSets(list: AirPlayDevice[]): AirPlayDevice[] {
  for (const d of list) d.set = undefined;
  for (const s of deriveAirPlaySets(list)) {
    for (const id of s.members) {
      const d = list.find((x) => x.id === id);
      if (!d) continue;
      d.set = {
        id: s.id,
        kind: s.kind,
        role: s.roles[id] ?? "speaker",
        carrierId: s.carrierId,
        endpoints: s.endpoints,
        silentMemberId: s.silentMemberId,
        rendersAudio: s.rendersAudio[id] !== false,
        roomName: s.roomName,
      };
    }
  }
  return list;
}

/** Current device list (with staleness applied at read time). */
export function getAirPlayDevices(): AirPlayDevice[] {
  const now = Date.now();
  const alive = bridgeAliveDevices();
  for (const d of devices.values()) {
    // 播放中(桥 tick 新鲜)优先于 mDNS 新鲜度:正在出声就一定在线。
    if (isBridgeAlive(alive, d.id)) {
      d.available = true;
      d.lastSeen = now;
      continue;
    }
    if (now - d.lastSeen > STALENESS_MS) d.available = false;
  }
  return annotateSets(Array.from(devices.values()));
}

export function getAirPlayDevice(id: string): AirPlayDevice | undefined {
  const d = devices.get(id);
  if (!d) return undefined;
  if (isBridgeAlive(bridgeAliveDevices(), d.id)) {
    d.available = true;
    d.lastSeen = Date.now();
  } else if (Date.now() - d.lastSeen > STALENESS_MS) {
    d.available = false;
  }
  return annotateSets(Array.from(devices.values())).find((x) => x.id === id);
}

/** [P1-10] 查设备所属 set/pair(Home Theater 优先;无归属返回 undefined)。 */
export function getAirPlaySetForDevice(id: string): AirPlaySetInfo | undefined {
  return setForDevice(Array.from(devices.values()), id);
}

/** [P1-10] 播放应落到哪些物理端点:
 *  - Home Theater carrier → speakers(Apple TV 不出声,silent_member 保留);
 *  - Stereo Pair → 两台;
 *  - 普通设备 → 自身。
 *  桥/组在具备真机 set 语义后可据此按 endpoint 建 transport。 */
export function resolveAirPlayEndpoints(id: string): string[] {
  const set = getAirPlaySetForDevice(id);
  if (set) return set.endpoints;
  return devices.has(id) ? [id] : [];
}

/** Insert a device restored from DB (offline until mDNS rediscovers it). */
export function addPersistedAirPlayDevice(dev: AirPlayDevice): void {
  // 持久化行不含地址:从 settings 回填上次已知 host/port(见 persistDeviceAddr)。
  hydrateDeviceAddr(dev);
  // 持久化行不含能力:统一交给 applyAp2 依当前能力表(通常为空)判定,避免两处各写一遍。
  applyAp2(dev);
  devices.set(dev.id, dev);
  // 有已知地址 ⇒ 立即做一次 TCP 探测,确认它到底在不在线(不依赖 mDNS 重发现)。
  if (dev.host && dev.port) {
    const t = setTimeout(() => probeDevice(dev), 800);
    t.unref?.();
  }
}

/** Remove a device (permanent user delete). */
export function removeAirPlayDevice(id: string): void {
  devices.delete(id);
  raopIds.delete(normalizeAp2DeviceId(id));
}

/** MA 模式下的设备来源：用 MA `players/all` 的结果驱动同一份内存设备表。
 *
 * 与 mDNS 路径共用设备行（host/port/能力、`airplay_devices` 里的别名/禁用状态）：
 *  - 已存在设备只更新 name/available，不覆盖用户配置；
 *  - 在线状态变化才发 alive/byebye（与 mDNS 同口径）；
 *  - 本轮未出现的设备置离线并保留，用户仍可在播放器页管理。
 * 禁用的设备保持在表里，由 peer reconcile 统一过滤（与 native 一致）。 */
export interface AirPlayDiscoveredDevice {
  deviceId: string;
  name: string;
  available: boolean;
}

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