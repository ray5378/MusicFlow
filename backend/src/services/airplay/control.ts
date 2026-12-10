// AirPlay 设备视图（MA-Only）。
//
// 2026-12-10 L3-b-2：本文件原先承担「native 会话编排」—— RAOP/RTSP 握手 + 加密 RTP
// 推流 + ffmpeg 解码 + DACP 音量回写 + 桥接路由 prepare/reentry/降级 + 关停 TEARDOWN。
// 这些都随 MA-Only 改造整块删除：实际播放由 MA 的 airplay provider 承担（cliairplay
// 直接拉本进程的 /rest/airplay/stream 与 /rest/membuf），MF 侧只保留「管源」需要的
// 读面与准入判定：
//   · 设备列表与能力（listAirPlayDevices）—— 选择器/群组候选的唯一数据源；
//   · 状态回显（getAirPlayStatus / getAirPlayPeerStatus）—— 音量/静音取持久库值，
//     播放态由 MA 读面（services/ma/airplayPeerStatus.ts）优先提供；
//   · AP2 配对（pairAirPlayDevice 及 controller id）；
//   · 准入（getAirPlayCastGateError / isAirPlayMemberSelectable）；
//   · 服务启停（startAirPlayService / stopAirPlayService）—— 只管发现与 peer 注册。
import { randomBytes } from "node:crypto";
import { PlaybackState } from "../player/types.js";
import {
  addPersistedAirPlayDevice,
  getAirPlayDevice,
  getAirPlayDevices,
  removeAirPlayDevice,
  setAirPlayPersist,
  startAirPlayDiscovery,
  stopAirPlayDiscovery,
  type AirPlayDevice,
} from "./discovery.js";
import { deleteAirPlayVolumeState, getAirPlayVolumeState } from "./deviceState.js";
import { setAirPlayDeviceAccess, setAirPlayRuntimeCleanup } from "../deviceRegistry/airplayRecords.js";
import { defaultVolumeForDevice } from "./volumeDefault.js";
import { getAirPlayHires } from "./hiresPref.js";
import { getAirPlayEncryptionMode } from "./encryptionPref.js";
import { getAirPlayRaopPassword } from "./raopPasswordPref.js";
import { getAirPlayStreamingMode } from "./streamingPref.js";
import { TIMING_CAPABILITY_SETTING_PREFIX } from "./ipcProtocol.js";
import { AP2_PAIR_TIMEOUT_MS, ap2LatencyMsToFrames, type BridgeProtocol } from "./rates.js";
import { activeRemoteForDevice } from "./dacp.js";
import { getSetting, setSetting } from "../settings.js";
import { getHapCredentials } from "./ap2/hapCredentials.js";
import { recordPairSetupSuccess } from "./ap2/pairingContract.js";
import { pairNewDevice, type HapCredsHex } from "./ap2/ap2Session.js";
import { sqlite } from "../../db/index.js";
import { createLogger } from "../../utils/logger.js";

// 解码/缓冲层仍被本地播放链路（services/audio/flow.ts 的 killDecoder）使用，
// 因此继续从本模块透出 —— 但 control.ts 自身不再引用 decoder 的编排路径。
export { makeProducer, killDecoder } from "./decoder.js";

const log = createLogger("AIRPLAY");

// 设备最近可达 IP 的 settings 前缀：唯一定义在 notifySources.ts（避免与通知链漂移），
// 本文件只做 re-export 保住历史 import 路径（tests/services/notifications.test.ts 等）。
import { DEVICE_LAST_IP_SETTING_PREFIX } from "../notifySources.js";
export { DEVICE_LAST_IP_SETTING_PREFIX };

/** AirPlay 服务是否在运行(插件启用 = startAirPlayService 已调用)。 */
let airPlayServiceActive = false;

const volumeState = new Map<string, { volume: number; muted: boolean; supportsRsa: boolean }>();

/** 音量权威:内存优先,缺省回落到持久库值(停用服务期间不读库,回缺省)。 */
function volumeStateOf(deviceId: string, supportsRsa: boolean) {
  const hit = volumeState.get(deviceId);
  if (hit) return hit;
  const saved = airPlayServiceActive ? getAirPlayVolumeState(deviceId) : null;
  const st = {
    volume: saved?.volume ?? defaultVolumeForDevice(getAirPlayDevice(deviceId)),
    muted: saved?.muted ?? false,
    supportsRsa,
  };
  volumeState.set(deviceId, st);
  return st;
}

// ==================== 设备台账接线（deviceRegistry/airplayRecords）====================
// 台账模块位于 deviceRegistry（中立层），按 B1 边界守卫 §4.2b 不允许反查 airplay
// 协议子树，所以「发现流程的内存 map + 持久化 hook」只能由本文件单向注入。
// 一律用 thunk 包裹：属性在**调用时**才被读取，partial mock（只替换 discovery 的
// 部分导出）不会在 import 期就炸；真被调用时缺口依旧会抛错，不遮蔽问题。
setAirPlayDeviceAccess({
  get: (id) => getAirPlayDevice(id),
  addPersisted: (dev) => addPersistedAirPlayDevice(dev),
  remove: (id) => removeAirPlayDevice(id),
  setPersist: (fn) => setAirPlayPersist(fn),
});

// 永久删除 = 这台设备从没配置过：内存音量态与持久音量一并清掉，避免设备重新被
// 发现时带着旧设置"复活"（与 sendspin 解绑清整行同语义）。
setAirPlayRuntimeCleanup((deviceId) => {
  volumeState.delete(deviceId);
  deleteAirPlayVolumeState(deviceId);
});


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

// ==================== AP2 配对链路(controller id / PIN 配对 / 可选判据)====================
//
// 用户规则(2026-10-27 拍板,不得更改):
//   1. **未配对的 AP2 设备:不得加入群组、不得出现在「可选择播放器」**;
//   2. **凭据失效不摘出已有的组**:播放回落 AP1 并标「需重新配对」;只有「新加入」严格禁止;
//   3. AP1-only 设备(`supportsAp2=false`,例如 HiVi)**完全不受影响**;
//   4. 群组允许 airplay(AP1) + airplay(AP2) + sendspin 混合 —— 协议**逐成员**选,不是组级;
//   5. 不新增 `ap2:` 命名空间(成员 id 仍是 `airplay:<deviceId>`)。
//
// 本段的三个出口:
//   - getAirPlayControllerId:HAP 控制端 pairing id(写 settings,首次生成后稳定);
//   - pairAirPlayDevice:播放器页「配对」按钮的唯一实现(PIN = 设备屏幕 4 位码);
//   - isAirPlayMemberSelectable:「可选」判据的**唯一出口**(选择器候选 / 群组准入 / cast 准入)。

/** settings 键:AP2 controller pairing id(HAP 控制端标识)。 */
export const AP2_CONTROLLER_ID_SETTING_KEY = "airplay.controllerId";

/** 合法形态:16 位**大写** hex(HAP deviceid 口径)。 */
const AP2_CONTROLLER_ID_RE = /^[0-9A-F]{16}$/;

/** PIN 位数:设备屏幕上显示的 4 位码。 */
export const AP2_PAIR_PIN_LENGTH = 4;

/** HAP PIN 配对固定走 AirPlay 服务端口 7000。
 *  RAOP 设备的 `dev.port` 常是 5000，拿它做 pair-pin-start 会超时。 */
const AP2_PAIR_PORT = 7000;

/** 严格 4 位数字(PIN 只认这个形态,不做宽松解析)。 */
const AP2_PIN_RE = new RegExp(`^\\d{${AP2_PAIR_PIN_LENGTH}}$`);

/** controller pairing id 的进程内缓存(settings 读失败时的兜底,也是热路径快照)。 */
let cachedControllerId: string | null = null;

/** 生成一个新的 16 位大写 hex pairing id。 */
function generateControllerId(): string {
  return randomBytes(8).toString("hex").toUpperCase();
}

/**
 * 取 AP2 controller pairing id(16 位大写 hex);首次调用生成并写库。
 *
 * ⚠️ **pairing id 一变,库里 hap_credentials 全失效** —— HAP 长期密钥是
 * (controller pairing id, accessory) 绑定的:换 id 等同于换了一个控制端,
 * 所有已配对设备都必须重新走 PIN 配对。所以这个值一旦生成就必须稳定持久,
 * **不得**随进程重启 / 设备重扫重新生成;非法值(被手改坏/长度不对)才重新生成。
 *
 * 失败策略(**绝不向上抛**):settings 读抛异常 ⇒ 用进程内临时 id 并 warn。
 * 宁可本进程这轮配对在重启后重来,也不能因为一个设置项读失败就让设备列表/配对按钮 500。
 */
export function getAirPlayControllerId(): string {
  if (cachedControllerId) return cachedControllerId;
  let stored = "";
  try {
    stored = getSetting(AP2_CONTROLLER_ID_SETTING_KEY, "");
  } catch (e: any) {
    // getSetting 自身已吞数据库错误,这里兜的是更外层的意外(例如实现变更)。
    log.warn(`[ap2] 读 ${AP2_CONTROLLER_ID_SETTING_KEY} 失败,本轮用进程内临时 id: ${e?.message || e}`);
    cachedControllerId = generateControllerId();
    return cachedControllerId;
  }
  const normalized = (stored || "").trim().toUpperCase();
  if (AP2_CONTROLLER_ID_RE.test(normalized)) {
    cachedControllerId = normalized;
    return cachedControllerId;
  }
  if (normalized) {
    // 不打印原值(可能是被误写到该键的别的配置),只报长度便于排障。
    log.warn(`[ap2] ${AP2_CONTROLLER_ID_SETTING_KEY} 格式非法(长度 ${normalized.length},应为 16 位 hex),重新生成`);
  }
  const next = generateControllerId();
  try {
    setSetting(AP2_CONTROLLER_ID_SETTING_KEY, next);
  } catch (e: any) {
    log.warn(`[ap2] 写 ${AP2_CONTROLLER_ID_SETTING_KEY} 失败(本次仅进程内生效): ${e?.message || e}`);
  }
  cachedControllerId = next;
  return cachedControllerId;
}

/** Test-only:清 pairing id 进程内缓存(用例间隔离,避免顺序耦合)。 */
export function _resetAirPlayControllerIdCacheForTest(): void {
  cachedControllerId = null;
}

/** 「可选」判据的**唯一定义处**(全仓只此一份,禁止另写一套):
 *  - 禁用设备永远不可选(与既有 disabled 语义一致);
 *  - AP2 capable 设备**必须已完成配对**(库里有 hap_credentials)才可选;
 *  - AP1-only 设备(`supportsAp2=false`)不受影响 —— 这就是「AP1 设备完全不改行为」的落点。
 *
 *  消费方:`listAirPlayDevices`(设备视图的 `selectable` 字段)、`isAirPlayMemberSelectable`
 *  (群组准入 / cast 准入 / 前端选择器过滤的唯一后端判据)。 */
function selectableOf(disabled: boolean, ap2Capable: boolean, ap2Paired: boolean, ap2Only = false, passwordRequired = false, passwordConfigured = false): boolean {
  // [P1-02] 纯 AP2(无 RAOP)设备本仓无 buffered/PTP 路由 ⇒ 明确不可选,
  // 而不是先让用户选中再静默失败(差距清单允许的降级路径)。
  if (ap2Only) return false;
  // [B08] 需要访问密码的设备:未配置密码前不可选;配置后走 Digest 认证正常放行。
  if (passwordRequired && !passwordConfigured) return false;
  return !disabled && (!ap2Capable || ap2Paired);
}

/** [P1-02] 设备不可选的**用户可读原因**(无则 undefined)。 */
export const AIRPLAY_AP2_ONLY_REASON =
  "该设备仅提供 AirPlay 2(无 RAOP),当前版本暂不支持 buffered/PTP 音频";

/** [B08] 需要访问密码但尚未配置:明确告知原因(不在握手超时里猜)。 */
export const AIRPLAY_PASSWORD_REASON =
  "该设备要求 AirPlay 访问密码;请在播放器页为它设置访问密码后重试";

export function getAirPlayUnsupportedReason(deviceId: string): string | undefined {
  const d = getAirPlayDevice(deviceId);
  if (!d) return undefined;
  if (d.ap2Only) return AIRPLAY_AP2_ONLY_REASON;
  if (d.passwordRequired && !getAirPlayRaopPassword(deviceId)) return AIRPLAY_PASSWORD_REASON;
  return undefined;
}

/** 该 AirPlay 设备当前是否「可选」(能进组、能出现在「可选择播放器」里)。
 *  未配对 AP2 ⇒ false;AP1-only 或已配对 AP2 ⇒ 取决于 disabled。 */
export function isAirPlayMemberSelectable(deviceId: string): boolean {
  const d = getAirPlayDevice(deviceId);
  if (!d) return false;
  const ap2Capable = !!d.supportsAp2;
  // 只有 AP2 capable 才查凭据列:AP1-only 设备(绝大多数)不付出任何额外 DB 查询。
  return selectableOf(
    !!d.disabled,
    ap2Capable,
    ap2Capable && getHapCredentials(deviceId) !== null,
    !!d.ap2Only,
    !!d.passwordRequired,
    !!d.passwordRequired && !!getAirPlayRaopPassword(deviceId),
  );
}

// ==================== 桥协议选择(唯一落点,Phase 6b · T01) ====================

/** 桥协议总闸:只有**显式** `MUSICFLOW_AIRPLAY_AP2=0` 才关(默认开)。
 *  关掉 = 全仓回到 AP1/RAOP 逐字节旧行为(排障/回滚开关)。 */
const AP2_BRIDGE_FLAG_KEY = "MUSICFLOW_AIRPLAY_AP2";

/** 该设备这次进桥该用哪个协议(`raop` / `ap2-realtime`)——**唯一选择点**。
 *
 *  判据(按序短路,只用有实测支撑的事实,**绝不**猜测设备能力):
 *   ① 旗标 `MUSICFLOW_AIRPLAY_AP2=0` ⇒ raop;
 *   ② 设备不存在 / `supportsAp2 !== true` ⇒ raop
 *      (`supportsAp2` = 同时广播 `_airplay._tcp` 且 **`protovers ≥ 1.1`** —— 这是本仓
 *       唯一有真机实测支撑的 AP2 能力判据);
 *   ③ `getHapCredentials(deviceId) === null`(未配对)⇒ raop
 *      (没有 pair-verify 凭据就建不了加密 RTSP,AP2 realtime 无从谈起);
 *   ④ 否则 ⇒ `ap2-realtime`(48k 直通 + ChaCha,`PROTOCOL_CAPS` 同源)。
 *
 *  **为什么不看 features / et / 设备类型**:`features` 是位图,各家实现报得极不一致
 *  (缺失位并不代表不支持,报了位也不代表这条路走得通),`et` 只说明 RAOP 是否
 *  RSA 加密,`am`/model 是厂商字符串 —— 三者在本仓都没有任何实测样本支撑,
 *  按它们分流等于拿用户设备试错。`protovers ≥ 1.1` 已被发现层与配对链路消化过一圈
 *  (设备视图 ap2Capable / 未配对禁止入组),信噪比最高。
 *
 *  **ap2-compat**:cliairplay 的 compat 流 = libraop RAOP 传输 + `et∋4` 时的
 *  MFi auth-setup(见 libraop `rtspcl_auth_setup`),不是独立传输层。本仓 `raop`
 *  路径已按 `et` 自动执行 auth-setup ⇒ compat 直接映射为 `raop`,保留它只为让
 *  用户按 MA 习惯显式钉住「不要走 native AP2」。
 *  **为什么禁选 ap2-buffered**:仓内**没有**它的实现(streamType 103 + PTP 时钟),
 *  选中即无声。
 *
 *  契约:**纯查表、无副作用、绝不抛异常**(任何异常一律回落 `raop`)。
 *  [L3-b-2 2026-12-10] 桥路由已删除；本函数现在只回答「该设备该走哪个协议」，
 *  调用点是 isAirPlayHiresEligible、streamingPref 与 MA 播放器的输出协议选择。
 */
export function selectAirPlayBridgeProtocol(deviceId: string): BridgeProtocol {
  try {
    // env 总闸仍最高优先级:全局关 AP2 时任何 per-device 强制都不生效。
    if (process.env[AP2_BRIDGE_FLAG_KEY] === "0") return "raop";
    // P2 C02:按设备偏好。强制值只在前提满足时生效,否则 WARN 并回落 raop。
    const mode = getAirPlayStreamingMode(deviceId);
    if (mode === "raop") return "raop";
    // [C03] compat = RAOP 传输( auth-setup 由 raop.ts 按 TXT et∋4 自动执行 );
    // 放在 AP2 能力/凭据检查之前 —— compat 的目的正是绕开 native AP2。
    if (mode === "ap2-compat") return "raop";
    const dev = getAirPlayDevice(deviceId);
    if (!dev || dev.supportsAp2 !== true) {
      if (mode === "ap2-realtime") log.warn(`[ap2] streaming_mode=ap2-realtime 但设备无 AP2 能力,回落 raop(device=${deviceId})`);
      return "raop";
    }
    // [P1-02] 纯 AP2 设备实际需要 buffered/PTP;本仓未实现 ⇒ 不选 realtime,
    // 由准入层(selectable / prepare 前置检查)给出明确不可用原因。
    if (dev.ap2Only) {
      if (mode === "ap2-realtime") log.warn(`[ap2] streaming_mode=ap2-realtime 但设备为 AP2-only(buffered/PTP 未实现),回落 raop(device=${deviceId})`);
      return "raop";
    }
    if (getHapCredentials(deviceId) === null) {
      if (mode === "ap2-realtime") log.warn(`[ap2] streaming_mode=ap2-realtime 但设备未配对,回落 raop(device=${deviceId})`);
      return "raop";
    }
    return "ap2-realtime";
  } catch (e: any) {
    // 选择器不能成为新的故障面:DB/发现层任何异常 ⇒ 退回原来的 AP1 行为。
    log.warn(`[ap2] 协议选择失败,回落 raop(device=${deviceId}): ${e?.message || e}`);
    return "raop";
  }
}

/** [C04 后续] 该设备是否具备 24bit hires 的**全部前置**:
 *  - AP2 能力(supportsAp2)且非 AP2-only;
 *  - 已配对(有 HAP 凭据);
 *  - 当前桥协议选择确为 `ap2-realtime`(用户强制 raop/ap2-compat 时 hires 无意义)。
 *  纯查表、无副作用、绝不抛异常。 */
export function isAirPlayHiresEligible(deviceId: string): boolean {
  try {
    const dev = getAirPlayDevice(deviceId);
    if (!dev || dev.supportsAp2 !== true || dev.ap2Only) return false;
    if (getHapCredentials(deviceId) === null) return false;
    return selectAirPlayBridgeProtocol(deviceId) === "ap2-realtime";
  } catch {
    return false;
  }
}

/** AP2 PIN 配对失败的分类码(路由层按它映射 HTTP 状态)。 */
export type AirPlayPairErrorCode =
  | "ap2-unsupported"
  | "ap2-pin"
  | "ap2-timeout"
  | "ap2-persist"
  | "ap2-fail";

/** 配对结果:**成功不自动起播**(配对是设备管理动作,不是播放动作)。 */
export type AirPlayPairResult = { ok: true } | { ok: false; code: AirPlayPairErrorCode; message: string };

/** 面向用户的配对文案(可直接展示;路由层原样回传,无需新增 i18n key)。 */
export const AP2_PAIR_MESSAGES = {
  /** 设备不存在(可能已被删除 / 还没被 mDNS 发现)。 */
  unknownDevice: "设备不存在或已被移除,请刷新设备列表后重试",
  /** 不支持 AP2(AP1-only 设备无需配对)。 */
  unsupported: "该设备不支持 AirPlay 2(未广播 _airplay._tcp),无需配对",
  /** PIN 形态非法(不是 4 位数字)。 */
  pinInvalid: "PIN 必须是设备屏幕上显示的 4 位数字",
  /** PIN 错误(M4 server proof / M6 签名校验失败)。 */
  pinWrong: "PIN 不正确,请重新输入设备屏幕上显示的 4 位码",
  /** 超时(设备不响应 / 没进配对态)。 */
  timeout: "设备配对超时,请确认设备屏幕上正显示 4 位码(重新进入配对状态)后重试",
  /** 配对通过但凭据写库失败 —— 不得宣称成功。 */
  persist: "配对已通过但凭据写入失败,该设备仍需重新配对,请检查存储空间后重试",
  /** 其他失败(协议异常 / 网络不可达 / 设备拒绝)。 */
  fail: "AirPlay 2 配对失败,请重试或重启设备",
} as const;

/** PIN 是否为合法 4 位数字(路由层入参校验与配对主流程共用同一判据)。 */
export function isValidAirPlayPin(pin: unknown): pin is string {
  return typeof pin === "string" && AP2_PIN_RE.test(pin.trim());
}

/** 把底层异常分类成对用户有意义的配对错误码。
 *  - `HapPairingError.kind === "auth"`:M4 server proof / M6 签名校验失败 ⇒ PIN 错;
 *  - 超时(`RtspError` 的「超时」文案 / Node `ETIMEDOUT`) ⇒ ap2-timeout;
 *  - 其余(协议异常 / ECONNREFUSED / 设备拒绝) ⇒ ap2-fail。
 *  ⚠️ 只做分类,不把异常原文透给用户(可能含内部细节),原文只进日志。 */
function classifyPairError(e: unknown): AirPlayPairErrorCode {
  const err = e as { message?: unknown; name?: unknown; kind?: unknown; code?: unknown } | null;
  const message = typeof err?.message === "string" ? err.message : String(e ?? "");
  const name = typeof err?.name === "string" ? err.name : "";
  const code = typeof err?.code === "string" ? err.code : "";
  if (err?.kind === "auth") return "ap2-pin";
  if (code === "ETIMEDOUT" || name === "TimeoutError" || /超时|timeout|timed out/i.test(message)) {
    return "ap2-timeout";
  }
  return "ap2-fail";
}

/** 错误码 → 用户文案。 */
function pairMessageOf(code: AirPlayPairErrorCode): string {
  switch (code) {
    case "ap2-unsupported":
      return AP2_PAIR_MESSAGES.unsupported;
    case "ap2-pin":
      return AP2_PAIR_MESSAGES.pinWrong;
    case "ap2-timeout":
      return AP2_PAIR_MESSAGES.timeout;
    case "ap2-persist":
      return AP2_PAIR_MESSAGES.persist;
    default:
      return AP2_PAIR_MESSAGES.fail;
  }
}

/**
 * 走 PIN 配对窗把一台 AP2 设备配上(`/pair-pin-start` → pair-setup M1-M6)。
 *
 * 流程与契约:
 *   1. 前置:设备存在、`supportsAp2=true`、host 已发现;PIN 必须是 4 位数字;
 *      配对连接固定走 `AP2_PAIR_PORT`(7000)，不跟随 RAOP 的 5000 端口;
 *   2. 调 `pairNewDevice`(6b 会话编排),seed 回调里登记「本次新生成了 controller seed」;
 *   3. 成功返回后立刻经 `recordPairSetupSuccess` 走**唯一写入口**落库
 *      (写库失败 ⇒ `ap2-persist`,**绝不**向调用方宣称成功);
 *   4. 成功**不自动起播** —— 起播由用户/队列另行发起。
 *
 * ⚠️ PIN 只在本次调用内存在:**不落库、不进日志**(日志只记失败分类与设备 id)。
 * ⚠️ seed 回调只携带 controllerSeed(32B),而落库需要 accessoryLTPK + controllerLTSK
 *    这组完整凭据(M4 之后才齐),所以写库紧跟在 `pairNewDevice` 返回之后、同一个
 *    调用栈内完成 —— 语义仍是「seed 新生成 ⇒ 必须持久化,失败即配对失败」。
 */
export async function pairAirPlayDevice(deviceId: string, pin: string): Promise<AirPlayPairResult> {
  const dev = getAirPlayDevice(deviceId);
  if (!dev) {
    return { ok: false, code: "ap2-unsupported", message: AP2_PAIR_MESSAGES.unknownDevice };
  }
  if (!dev.supportsAp2) {
    return { ok: false, code: "ap2-unsupported", message: AP2_PAIR_MESSAGES.unsupported };
  }
  const pinText = typeof pin === "string" ? pin.trim() : "";
  if (!isValidAirPlayPin(pinText)) {
    return { ok: false, code: "ap2-pin", message: AP2_PAIR_MESSAGES.pinInvalid };
  }
  if (!dev.host || !dev.port) {
    return { ok: false, code: "ap2-fail", message: "设备地址未知(等 mDNS 发现完成后再试)" };
  }
  // seed 回调:登记「本次确实新生成 controller seed」(配对成功必须以它为前提)。
  let seedSeen = false;
  let creds: HapCredsHex;
  try {
    creds = await pairNewDevice({
      host: dev.host,
      port: AP2_PAIR_PORT,
      controllerId: getAirPlayControllerId(),
      // [A18] 每台设备稳定 Active-Remote（与播放会话一致），不再全设备同一常量。
      activeRemote: activeRemoteForDevice(deviceId),
      pin: pinText,
      timeoutMs: AP2_PAIR_TIMEOUT_MS,
      onNewControllerSeed: () => {
        seedSeen = true;
      },
    });
  } catch (e: any) {
    const code = classifyPairError(e);
    log.warn(`[ap2-pair] 设备 ${deviceId} 配对失败(${code}): ${e?.message || e}`);
    return { ok: false, code, message: pairMessageOf(code) };
  }
  if (!seedSeen) {
    // 理论上不会发生(无新 seed 就没有 6a 凭据);保守按失败处理,避免写入半截凭据。
    log.error(`[ap2-pair] 设备 ${deviceId} 配对未产生 controller seed,视为失败`);
    return { ok: false, code: "ap2-fail", message: AP2_PAIR_MESSAGES.fail };
  }
  // 唯一写入口:写库失败 ⇒ 配对失败(6a 契约:不得向对端/用户宣称成功)。
  const persisted = recordPairSetupSuccess(deviceId, creds.accessoryLTPK, creds.controllerLTSK);
  if (!persisted) {
    log.error(`[ap2-pair] 设备 ${deviceId} 凭据写库失败,配对未生效`);
    return { ok: false, code: "ap2-persist", message: AP2_PAIR_MESSAGES.persist };
  }
  log.info(`[ap2-pair] 设备 ${deviceId} 配对成功,凭据已入库(重启免 PIN)`);
  return { ok: true };
}

/**
 * cast 准入判定(**导出供单测**):返回需要提示的文案,null = 放行。
 *
 * 规则:
 *   - 未配对 AP2(`supportsAp2 && 无凭据`)且**不是既有群组成员** ⇒ 拒绝,文案要求先配对
 *     (**不静默回落 AP1** —— 否则用户以为在放 AP2);
 *   - 已经在该设备所属群组里播放的成员**放行**(用户规则 2:凭据失效不摘组,播放回落 AP1,
 *     由设备视图 `ap2Paired=false` 标「需重新配对」);
 *   - AP1-only / 已配对 / 未知设备 ⇒ 放行(未知设备交给后续「设备不存在」错误,不误伤)。
 */
export async function getAirPlayCastGateError(deviceId: string): Promise<string | null> {
  const dev = getAirPlayDevice(deviceId);
  if (!dev || !dev.supportsAp2) return null;
  if (getHapCredentials(deviceId)) return null;
  if (await isAirPlayGroupMember(deviceId)) return null;
  const name = (dev.alias || dev.name || deviceId).trim();
  return `AirPlay 设备 ${name} 需要先在播放器页完成 AirPlay 2 配对后才能播放`;
}

/** 该设备当前是否是某个群组的成员(cast 准入用:既有成员允许 AP1 回落)。
 *  动态 import 避免群组服务 ↔ airplay control 的静态循环依赖;查询失败按「非成员」处理。 */
async function isAirPlayGroupMember(deviceId: string): Promise<boolean> {
  try {
    const { getGroupManager } = await import("../group/index.js");
    return getGroupManager().groupsOfDevice(deviceId).length > 0;
  } catch (e: any) {
    log.warn(`[ap2] 查询设备 ${deviceId} 的群组归属失败(按非成员处理): ${e?.message || e}`);
    return false;
  }
}

// ==================== Public API ====================

export function listAirPlayDevices(): {
  id: string; name: string; alias: string; displayName: string;
  available: boolean; disabled: boolean; supportsRsa: boolean; am?: string;
  /** [A10] TXT manufacturer/model(卡片优先展示,缺省回落 am)。 */
  manufacturer?: string; deviceModel?: string;
  host: string; port: number;
  /** AP2 能力标记(E2):仅当设备同时广播 `_airplay._tcp` 且 protovers ≥ 1.1。
   *  **不改变投屏路径** —— E3~E5 落地前仍一律走 AP1。 */
  supportsAp2: boolean;
  /** AP2 能力标记的显式别名(选择器/群组候选读它,语义比 supportsAp2 更直白)。 */
  ap2Capable: boolean;
  /** AP2 凭据是否已入库(未配对 ⇒ false;AP1-only 设备恒 false,无意义)。 */
  ap2Paired: boolean;
  /** [P1-02] 纯 AP2(无 RAOP):当前无 buffered/PTP 路由 ⇒ 不可选。 */
  ap2Only: boolean;
  /** [P1-02] AP2 features bit 40/41(仅观测)。 */
  supportsBuffered: boolean;
  supportsPtp: boolean;
  /** [P1-02] 不可选的用户可读原因(ap2Only 时给出)。 */
  unsupportedReason?: string;
  /** 能否被选进「可选择播放器」/ 群组成员候选 —— 判据唯一出处是 selectableOf。
   *  **选择器与群组候选必须过滤 `selectable === true`**;未配对的 AP2 设备
   *  仍然出现在列表里(带 ap2Paired=false),以便用户在播放器页发起配对。 */
  selectable: boolean;
  /** AP2 TXT 原始能力(features/srcvers/protovers/gid/flags),供 E3 握手/加密读取。 */
  ap2?: { features?: string; srcvers?: string; protovers?: string; gid?: string; flags?: string; model?: string };
  /** [C-14/O-03] 按设备的 AP2 抖动缓冲深度(ms):0 = 自动;仅 AP2 capable 有值。 */
  ap2LatencyMs: number;
  /** [P2 D03] RAOP 加密模式:auto = 按 TXT et;on/off = 用户强制。 */
  encryption: "auto" | "on" | "off";
  /** [B08] 设备是否要求 AirPlay 访问密码(TXT pw)。 */
  passwordRequired: boolean;
  /** [B08] 是否已在播放器页为该设备配置访问密码(配置后即可选/可建桥)。 */
  passwordConfigured: boolean;
  /** [P2 C02/C03] 桥协议偏好:auto = 既有判据;raop/ap2-realtime/ap2-compat = 用户强制。 */
  streamingMode: "auto" | "raop" | "ap2-realtime" | "ap2-compat";
  /** [C04 后续] 桥 PCM 24bit hires 用户开关(缺省 false;仅 AP2 realtime 生效)。 */
  hires: boolean;
  /** [C04 后续] 是否具备 hires 前置(AP2 能力 + 已配对 + 当前协议 = ap2-realtime)。 */
  hiresSupported: boolean;
  /** 设备是否发 RAOP timing 心跳的持久化判定(settings;unknown = 尚未首次连接判定)。
   *  前端据此对「不发 timing 的 AP1 设备」长期显示「不兼容」提示。 */
  timingCapability: "unknown" | "capable" | "none";
}[] {
  return getAirPlayDevices().map((d) => {
    const ap2Capable = !!d.supportsAp2;
    // 只有 AP2 capable 才查凭据列:纯 AP1 部署(绝大多数)零额外查询。
    const ap2Paired = ap2Capable && getHapCredentials(d.id) !== null;
    // [C-14/O-03] 同上:仅 AP2 capable 查 buffer_depth,AP1-only 设备恒 0。
    const ap2LatencyMs = ap2Capable ? (getAirPlayVolumeState(d.id)?.ap2LatencyMs ?? 0) : 0;
    // [B08] 仅密码保护设备需要查设置(普通 AP1/AP2 部署零额外查询)。
    const passwordConfigured = !!d.passwordRequired && !!getAirPlayRaopPassword(d.id);
    // 首连后由 supervisor 落库的 timing 能力判定(缺省 = 尚未判定)。
    const storedTiming = getSetting(TIMING_CAPABILITY_SETTING_PREFIX + d.id);
    const timingCapability = storedTiming === "capable" || storedTiming === "none" ? storedTiming : "unknown";
    return {
      id: d.id, name: d.name, alias: d.alias || "",
      displayName: (d.alias || d.name).trim(),
      available: d.available, disabled: !!d.disabled,
      supportsRsa: d.supportsRsa, am: d.am,
      manufacturer: d.manufacturer, deviceModel: d.deviceModel,
      host: d.host, port: d.port,
      supportsAp2: !!d.supportsAp2, // 与 ap2Capable 同值(守卫钉住这一行,勿改表达式形态)
      ap2Capable,
      ap2Paired,
      ap2Only: !!d.ap2Only,
      supportsBuffered: !!d.supportsBuffered,
      supportsPtp: !!d.supportsPtp,
      unsupportedReason: d.ap2Only
        ? AIRPLAY_AP2_ONLY_REASON
        : d.passwordRequired && !passwordConfigured ? AIRPLAY_PASSWORD_REASON : undefined,
      selectable: selectableOf(!!d.disabled, ap2Capable, ap2Paired, !!d.ap2Only, !!d.passwordRequired, passwordConfigured),
      ap2: d.ap2
        ? { features: d.ap2.features, srcvers: d.ap2.srcvers, protovers: d.ap2.protovers, gid: d.ap2.gid, flags: d.ap2.flags, model: d.ap2.model }
        : undefined,
      ap2LatencyMs,
      encryption: getAirPlayEncryptionMode(d.id),
      passwordRequired: !!d.passwordRequired,
      passwordConfigured,
      streamingMode: getAirPlayStreamingMode(d.id),
      hires: getAirPlayHires(d.id),
      hiresSupported: isAirPlayHiresEligible(d.id),
      timingCapability,
    };
  });
}

export function hasAirPlayDevice(deviceId: string): boolean {
  return !!getAirPlayDevice(deviceId);
}

/** AirPlay renderer 插件是否启用(plugins 表 airplay-renderer 行)。 */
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
 *  MA-Only 下本进程不再持有播放会话（native 推流已删除），所以 playbackState 恒
 *  IDLE、position/duration 恒 0；**真正在播的状态由 MA 读面提供**（peers.ts 的
 *  airplay 分支先读 readMaAirPlayPeerStatus / getBridgePeerStatus）。这里保证的
 *  是「音量/静音/在线/能力」四项权威 —— 缺了它，播放器页与群组候选会读到 undefined。
 *
 *  音量必须回持久库值（而不是写死缺省）：重启后 volumeState 为空，若把缺省当权威
 *  回给客户端，重连回推就变成「强制音量」。
 */
export function getAirPlayStatus(deviceId: string): AirPlayDeviceStatus {
  const dev = getAirPlayDevice(deviceId);
  const vol = volumeStateOf(deviceId, !!dev?.supportsRsa);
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

/** 启动设备发现与事件接线。幂等（插件启用 / 启动装配调用）。
 *
 *  MA-Only 下不再订阅 alive/byebye 做「补桥/摘桥」：播放会话在 MA 侧，本进程
 *  既没有桥路由也没有 native 会话可摘，事件处理只会留一个空转回调。
 */
export function startAirPlayService(): void {
  airPlayServiceActive = true;
  startAirPlayDiscovery();
}

/** 关闭 AirPlay：停发现 + 清内存态 + 移除 peer + 注销 player。目标是零常驻资源。 */
export async function stopAirPlayService(): Promise<void> {
  airPlayServiceActive = false;
  volumeState.clear();
  try {
    const { getPeerManager } = await import("../peer.js");
    getPeerManager().removeAirPlayPeers();
  } catch { /* ignore */ }
  try {
    const { getQueueController } = await import("../player/index.js");
    getQueueController().unregisterAirPlayDevices();
  } catch { /* ignore */ }
  stopAirPlayDiscovery();
  for (const d of Array.from(getAirPlayDevices())) {
    try { removeAirPlayDevice(d.id); } catch { /* ignore */ }
  }
  log.info("AirPlay 服务已关闭(零常驻资源)");
}
