// ==================== MA 物理设备聚合 ====================
// 同一台物理设备的 AirPlay / DLNA / Sendspin 多条记录按 maPlayerId 合并为一个
// 监控对象(缺失 maPlayerId 时按规范化名称兜底),告警只发一条「GGMM 掉线/恢复」。
// 用户禁用设备从「全部设备」与可选对象清单中排除,但保留在数据层。
import type { MaDiscoveredDevice } from "../ma/devices.js";

export interface PhysicalDevice {
  /** ma-device:<id> 的稳定 ID(优先 maPlayerId,缺失时 kind:deviceId)。 */
  id: string;
  name: string;
  /** 任一协议在线即视为在线;全部离线或不在 MA 清单即离线。 */
  available: boolean;
  records: MaDiscoveredDevice[];
  /** 参与聚合的协议集合,如 ["airplay", "dlna"]。 */
  kinds: string[];
  disabled: boolean;
}

export interface AggregateOptions {
  /** 用户禁用判定(真实装配层由设备表 isAirPlayDeviceDisabled / isDlnaDeviceDisabled 提供)。 */
  isDisabled?: (record: MaDiscoveredDevice) => boolean;
  /** 设备别名(优先于 MA display_name)。 */
  aliasOf?: (record: MaDiscoveredDevice) => string;
}

function normalizeName(s: string): string {
  return String(s || "").trim().toLowerCase().replace(/[\s_-]+/g, "");
}

/** 把 MA 清单聚合为物理设备列表(稳定排序)。 */
export function aggregatePhysicalDevices(
  devices: readonly MaDiscoveredDevice[],
  opts: AggregateOptions = {},
): PhysicalDevice[] {
  const groups = new Map<string, MaDiscoveredDevice[]>();
  for (const d of devices) {
    const key = d.maPlayerId
      ? `player:${d.maPlayerId}`
      : `name:${normalizeName(d.name) || `${d.kind}:${d.deviceId}`}`;
    const arr = groups.get(key);
    if (arr) arr.push(d);
    else groups.set(key, [d]);
  }
  const out: PhysicalDevice[] = [];
  for (const records of groups.values()) {
    const primary = records[0];
    const alias = records.map((r) => opts.aliasOf?.(r) || "").find(Boolean) || "";
    const name = alias || primary.name || primary.deviceId;
    const maPlayerId = primary.maPlayerId || "";
    const id = maPlayerId || `${records[0].kind}:${records[0].deviceId}`;
    // 任一协议 available=true 即在线。
    const available = records.some((r) => r.available !== false);
    const disabled = records.some((r) => opts.isDisabled?.(r) === true);
    out.push({
      id,
      name,
      available,
      records,
      kinds: [...new Set(records.map((r) => r.kind))].sort(),
      disabled,
    });
  }
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
  return out;
}

/** 订阅目标 ID 校验:物理设备 ID 优先取 maPlayerId。 */
export function physicalDeviceTargetId(device: PhysicalDevice): string {
  return `ma-device:${device.id}`;
}
