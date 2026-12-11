// ==================== Sendspin 按设备音量持久化 + 禁用态 ====================
//
// 表 sendspin_device_state(client_id PK, volume, muted, disabled, updated_at):
//   - 设备级全局(不跟用户):任何用户调完落同一行,重连/重启后自动恢复;
//   - 写收敛在 playerCore.setVolumeCore/setMutedCore(播控唯一咽喉),
//     announce 播报的临时双写不落库(见 persist 参数);
//   - 只在"删除播放器"时清行:解绑 unpair / 忘记拨号目标;断开/重启/停服务都不碰;
//   - disabled 与 DLNA `dlna_devices.disabled` 同语义:用户手动禁用,持久化,
//     禁用设备不注册为 peer、不出现在任何流转播放入口;
//   - ⚠️ **解绑 = 清掉这一整行**(含 disabled 与 6053 密钥/端口),见
//     purgeDeviceArtifacts —— 解绑的语义是「这台设备从没被配置过」,不是「只是不配对」。
//     若只解配对却留着禁用态/密钥,设备会带着旧设置「复活」,与用户预期相反;
//   - 主进程与子进程直写(WAL 多进程安全,与 readSendspinPluginConfig 同模式);
//   - 读失败一律回退(无行/null),绝不阻断播控热路径。
import { sqlite } from "../../db/index.js";
import { purgePeerPrefsAllOwners } from "../playerPrefs.js";
import { createLogger } from "../../utils/logger.js";
// P1 纯搬迁：已知设备 ID 读取已移到 services/deviceRegistry，此处 re-export 兼容。
import { listKnownDeviceIds } from "./index.js";
export { listKnownDeviceIds };

const log = createLogger("Sendspin");

export interface DeviceVolumeState {
  volume: number;
  muted: boolean;
}

function clampVol(v: unknown): number {
  const n = typeof v === "number" ? Math.round(v) : DEFAULT_SENDSPIN_VOLUME;
  return Math.min(100, Math.max(0, Number.isFinite(n) ? n : 100));
}

/** Sendspin 组音量的**出厂缺省值**(0-100)。
 *
 *  为什么不是 100:设备一重连,`SendspinGroup.add()` 就会把「组音量」当成输出级
 *  音量刷下去(设备宣告了 volume/mute ⇒ 音量大权交给设备输出级,见
 *  `SendspinGroup.offloadsVolume`)。组音量若停在出厂 100,用户「设备硬件音量 × 组
 *  音量」里的第二把旋钮就被顶到满 —— 2026-10-05 实测:esp32-player2 设备自重启后
 *  一上线服务端就推 volume=100,听感上「音量突然非常大声」(约 3 倍)。
 *  默认压到 20 后,「从没调过音量」的设备只会安静地小声起步,用户再往上推;
 *  真正设过音量的走 `getDeviceVolumeState` 播种,不会被默认值盖掉。 */
export const DEFAULT_SENDSPIN_VOLUME = 20;
/**
 *  读某设备持久音量:无行/读失败返回 null(调用方用缺省 DEFAULT_SENDSPIN_VOLUME/false)。
 */
export function getDeviceVolumeState(clientId: string): DeviceVolumeState | null {
  try {
    if (!clientId) return null;
    const row = sqlite
      .prepare("SELECT volume, muted FROM sendspin_device_state WHERE client_id = ?")
      .get(clientId) as any;
    if (!row) return null;
    return { volume: clampVol(row.volume), muted: row.muted === 1 };
  } catch (e: any) {
    log.warn(`[device-state] 读 ${clientId} 失败: ${e?.message || e}`);
    return null;
  }
}

/** 写某设备音量/静音(按字段合并,另一字段保持):播控热路径调用,失败只记日志。 */
export function saveDeviceVolumeState(
  clientId: string,
  patch: { volume?: number; muted?: boolean },
): void {
  try {
    if (!clientId) return;
    const cur = getDeviceVolumeState(clientId);
    const volume = patch.volume === undefined ? (cur?.volume ?? DEFAULT_SENDSPIN_VOLUME) : clampVol(patch.volume);
    const muted = patch.muted === undefined ? (cur?.muted ?? false) : !!patch.muted;
    sqlite
      .prepare(
        `INSERT INTO sendspin_device_state (client_id, volume, muted, updated_at)
         VALUES (?, ?, ?, ?) ON CONFLICT(client_id) DO UPDATE SET
         volume = excluded.volume, muted = excluded.muted, updated_at = excluded.updated_at`,
      )
      .run(clientId, volume, muted ? 1 : 0, new Date().toISOString());
  } catch (e: any) {
    log.warn(`[device-state] 写 ${clientId} 失败: ${e?.message || e}`);
  }
}

/** 列出所有被禁用设备的 clientId。
 *  用途:Sendspin 的可见列表是按连接派生的 —— 禁用会断开连接,设备随即从列表消失,
 *  用户就没有入口再启用它。故 /clients 需用本函数把「已禁用但当前离线」的设备补回列表
 *  (与 DLNA 的 loadPersistedDevices 把禁用设备恢复进缓存同效)。 */
export function listDisabledDeviceIds(): string[] {
  try {
    const rows = sqlite
      .prepare("SELECT client_id FROM sendspin_device_state WHERE disabled = 1")
      .all() as any[];
    return rows.map((r) => String(r.client_id)).filter(Boolean);
  } catch (e: any) {
    log.warn(`[device-state] 列禁用设备失败: ${e?.message || e}`);
    return [];
  }
}


/** 删某设备音量行(解绑/忘记设备时调)。 */
export function deleteDeviceVolumeState(clientId: string): void {
  try {
    if (!clientId) return;
    sqlite.prepare("DELETE FROM sendspin_device_state WHERE client_id = ?").run(clientId);
  } catch (e: any) {
    log.warn(`[device-state] 删 ${clientId} 失败: ${e?.message || e}`);
  }
}

/** 解绑一台 Sendspin 设备:清掉服务端为它保存过的**一切**。
 *
 *  与 deleteDeviceVolumeState(只删状态行)的区别 —— 这是「解绑」的完整语义:
 *  播放器行仍在(设备**保持在线**、连接不断),但「被配置过」的痕迹全部抹掉,
 *  等价于从没在这台设备上做过任何设置。
 *
 *  清理项:
 *    1. `sendspin_device_state` 行 —— 音量 / 静音 / 禁用 / 6053 密钥 / 6053 端口;
 *    2. 所有用户的改名覆盖(`player_name_overrides`,peer = `sendspin:<clientId>`);
 *    3. 所有用户的隐藏偏好(`player_prefs`,peer 同上)。
 *
 *  **刻意不清**(边界,别顺手加):
 *    - 播放队列(`device_queues`):那是播放**状态**不是配置,清掉会打断正在播的歌;
 *    - 群组成员关系:解绑后设备仍在线,从群组摘掉会破坏一个原本可用的配置 ——
 *      那是「删除设备」(如 DLNA 的 `DELETE /v1/dlna/devices/:id`)才做的事。
 *
 *  6053 桥接的解挂由调用方按 host 处理(本模块只认 clientId,不知道 host)。 */
export function purgeDeviceArtifacts(clientId: string): void {
  if (!clientId) return;
  deleteDeviceVolumeState(clientId);
  try {
    purgePeerPrefsAllOwners(`sendspin:${clientId}`);
  } catch (e: any) {
    log.warn(`[device-state] 清 ${clientId} 改名/隐藏偏好失败: ${e?.message || e}`);
  }
}

/** 读某设备是否被禁用:无行/读失败返回 false(缺省启用)。
 *  与 DLNA `isDeviceDisabled` 同语义 —— 禁用设备不出现在任何流转播放入口。 */
export function getDeviceDisabled(clientId: string): boolean {
  try {
    if (!clientId) return false;
    const row = sqlite
      .prepare("SELECT disabled FROM sendspin_device_state WHERE client_id = ?")
      .get(clientId) as any;
    return row?.disabled === 1;
  } catch (e: any) {
    log.warn(`[device-state] 读禁用态 ${clientId} 失败: ${e?.message || e}`);
    return false;
  }
}

/** [2026-12-05 设备身份自愈] 按 ESPHome 节点名(hostname)列出历史 clientId。
 *  重启/重装固件后 Sendspin clientId 会变(固件 2026.10 起随机串),hostname 稳定。
 *  **不能用 psk 认身份**:多台设备可共用同一把密钥,按 psk 会把两台设备误并成一台。 */
export function listClientIdsByHostname(hostname: string): string[] {
  const key = normalizeHostname(hostname);
  if (!key) return [];
  try {
    const rows = sqlite
      .prepare("SELECT client_id FROM sendspin_device_state WHERE hostname = ?")
      .all(key) as any[];
    return rows.map((r) => String(r.client_id ?? "")).filter(Boolean);
  } catch (e: any) {
    log.warn(`[device-state] 按 hostname 列设备失败: ${e?.message || e}`);
    return [];
  }
}

/** 写某设备禁用态(按字段合并,不动 volume/muted)。
 *  与 `saveDeviceVolumeState` 同款 UPSERT:无行则补一行(volume/muted 取缺省)。 */
/** 记下设备最后一次出现的 host。设备会换 DHCP、clientId 不会 —— 这个映射只作
 *  拨号守卫的近似依据(见 isHostOfDisabledDevice),不参与任何播放决策。
 *  子进程(设备连上时)写、主进程(discover / 音流)读,同一个 DB 文件(WAL 多进程安全)。
 *  只更新 last_host,**不动 disabled**(否则会把用户设的禁用态抹掉)。 */
export function saveDeviceHost(clientId: string, host: string): void {
  try {
    if (!clientId || !host) return;
    const cur = getDeviceVolumeState(clientId);
    sqlite
      .prepare(
        `INSERT INTO sendspin_device_state (client_id, volume, muted, disabled, last_host, updated_at)
         VALUES (?, ?, ?, 0, ?, ?) ON CONFLICT(client_id) DO UPDATE SET
         last_host = excluded.last_host, updated_at = excluded.updated_at`,
      )
      .run(
        clientId,
        cur?.volume ?? DEFAULT_SENDSPIN_VOLUME,
        (cur?.muted ?? false) ? 1 : 0,
        host,
        new Date().toISOString(),
      );
  } catch (e: any) {
    log.warn(`[device-state] 写 host ${clientId} 失败: ${e?.message || e}`);
  }
}

/** 读某设备最后一次出现的 host(无行/未记录 → 空串)。
 *  用途:「删除离线设备」时要把「记住的拨号目标」(dial_targets 按 host+port 存)
 *  一并遗忘 —— 否则删完这条记录,自动发现下一轮又会把同一台设备拨回来。 */
export function getDeviceLastHost(clientId: string): string {
  try {
    if (!clientId) return "";
    const row = sqlite
      .prepare("SELECT last_host FROM sendspin_device_state WHERE client_id = ?")
      .get(clientId) as any;
    return typeof row?.last_host === "string" ? row.last_host : "";
  } catch (e: any) {
    log.warn(`[device-state] 读 host ${clientId} 失败: ${e?.message || e}`);
    return "";
  }
}

/** 规范化 hostname:去空白 + 小写(ESPHome 节点名约束 [a-z0-9-],这里只做宽松
 *  规范,非法字符不判死 —— 锚点只在「同值相等」意义上使用)。空值返回空串。 */
export function normalizeHostname(raw: unknown): string {
  // mDNS 上报的是 `esp32-player2.local`,6053 上报的是 `esp32-player2` —— 同一个名字,
  // 统一去掉 `.local` 再比较,否则两条来源会各存一份对不上。
  return String(raw ?? "").trim().toLowerCase().replace(/\.local\.?$/, "").slice(0, 128);
}

/** 记下设备 hostname(6053 deviceInfo 上报的 ESPHome 节点名)。跨固件重装稳定 ——
 *  clientId 会断裂(固件 2026.10.0 起随机串),设备身份以 hostname + psk 认。
 *  同值重复写幂等;空值忽略。 */
export function saveDeviceHostname(clientId: string, hostname: string): void {
  try {
    const norm = normalizeHostname(hostname);
    if (!clientId || !norm) return;
    const cur = getDeviceVolumeState(clientId);
    sqlite
      .prepare(
        `INSERT INTO sendspin_device_state (client_id, volume, muted, disabled, hostname, updated_at)
         VALUES (?, ?, ?, 0, ?, ?) ON CONFLICT(client_id) DO UPDATE SET
         hostname = excluded.hostname, updated_at = excluded.updated_at`,
      )
      .run(
        clientId,
        cur?.volume ?? DEFAULT_SENDSPIN_VOLUME,
        (cur?.muted ?? false) ? 1 : 0,
        norm,
        new Date().toISOString(),
      );
  } catch (e: any) {
    log.warn(`[device-state] 写 hostname ${clientId} 失败: ${e?.message || e}`);
  }
}

/** 读设备 hostname(无行/未记录 → 空串)。 */
export function getDeviceHostname(clientId: string): string {
  try {
    if (!clientId) return "";
    const row = sqlite
      .prepare("SELECT hostname FROM sendspin_device_state WHERE client_id = ?")
      .get(clientId) as any;
    return typeof row?.hostname === "string" ? String(row.hostname) : "";
  } catch (e: any) {
    log.warn(`[device-state] 读 hostname ${clientId} 失败: ${e?.message || e}`);
    return "";
  }
}

// ==================== 设备身份 = hostname(不绑 clientId) ====================
//
// 为什么:clientId 会因固件重装断裂(ESPHome 2026.10.0 起改随机串),而 hostname 是
// 跨固件稳定的节点名 —— 设备身份理应跟着 hostname 走,不能跟着一次性的 clientId 走。
// 2026-10-24 真机教训:主卧/客厅两台设备曾经同 psk,任何「按凭据反查设备」的匹配
// 都会串台 ⇒ 这里只做单向:hostname → clientId,永不反查。

/** IP → hostname 短时映射(mDNS 发现时记,设备 WS 上线时用)。
 *  只在内存:发现与上线前后脚发生,重启丢一次不影响 —— 下一轮 mDNS 广播会补。
 *  6053 连上后 deviceInfo 会写权威 hostname,这层只是「提前知道」的桥。 */
const HOSTNAME_BY_IP_TTL_MS = 30 * 60_000;
const hostnameByIp = new Map<string, { hostname: string; at: number }>();

/** 记一条 IP → hostname(来自 mDNS 的 svc.host)。空值/非法忽略。 */
export function rememberHostnameByIp(ip: string, hostname: string): void {
  const key = String(ip ?? "").trim();
  const norm = normalizeHostname(hostname);
  if (!key || !norm) return;
  hostnameByIp.set(key, { hostname: norm, at: Date.now() });
  if (hostnameByIp.size > 64) {
    const now = Date.now();
    for (const [k, v] of hostnameByIp) {
      if (now - v.at > HOSTNAME_BY_IP_TTL_MS) hostnameByIp.delete(k);
    }
    while (hostnameByIp.size > 64) {
      const first = hostnameByIp.keys().next().value;
      if (first === undefined) break;
      hostnameByIp.delete(first);
    }
  }
}

/** 按 IP 取 hostname(未记录/过期 → 空串)。 */
export function getHostnameByIp(ip: string): string {
  const key = String(ip ?? "").trim();
  if (!key) return "";
  const e = hostnameByIp.get(key);
  if (!e) return "";
  if (Date.now() - e.at > HOSTNAME_BY_IP_TTL_MS) {
    hostnameByIp.delete(key);
    return "";
  }
  return e.hostname;
}

/** 该 host 是否属于**被用户禁用**的设备 —— 自动发现/拨号的守卫。
 *
 *  为什么要:用户禁用一台设备后它仍在广播 mDNS,自动发现(或音流的名单补枪)
 *  会按 host:port 又把它拨回来 —— 那条路只有地址,拿不到 clientId。
 *  这里用「最近一次已知 host」做近似:换过 IP 的设备查不到 ⇒ 放行(宁可多拨一次;
 *  连上后 registerServerPlayer 会因 disabled 不注册 peer,功能仍然正确,并且会
 *  顺带刷新 last_host,下一轮就不再拨它了)。 */
export function isHostOfDisabledDevice(host: string): boolean {
  try {
    if (!host) return false;
    const row = sqlite
      .prepare("SELECT 1 AS hit FROM sendspin_device_state WHERE disabled = 1 AND last_host = ? LIMIT 1")
      .get(host) as any;
    return !!row;
  } catch (e: any) {
    log.warn(`[device-state] 查禁用 host ${host} 失败: ${e?.message || e}`);
    return false;
  }
}

export function saveDeviceDisabled(clientId: string, disabled: boolean): void {
  try {
    if (!clientId) return;
    const cur = getDeviceVolumeState(clientId);
    sqlite
      .prepare(
        `INSERT INTO sendspin_device_state (client_id, volume, muted, disabled, updated_at)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT(client_id) DO UPDATE SET
         disabled = excluded.disabled, updated_at = excluded.updated_at`,
      )
      .run(
        clientId,
        cur?.volume ?? DEFAULT_SENDSPIN_VOLUME,
        (cur?.muted ?? false) ? 1 : 0,
        disabled ? 1 : 0,
        new Date().toISOString(),
      );
  } catch (e: any) {
    log.warn(`[device-state] 写禁用态 ${clientId} 失败: ${e?.message || e}`);
  }
}
