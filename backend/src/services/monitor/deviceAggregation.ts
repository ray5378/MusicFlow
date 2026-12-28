// ==================== MA 物理设备聚合 ====================
// 同一台物理设备的 AirPlay / DLNA / Sendspin 多条记录按 maPlayerId 合并为一个
// 监控对象(缺失 maPlayerId 时按规范化名称兜底),告警只发一条「GGMM 掉线/恢复」。
// 禁用下沉到单条协议记录:先剔除被禁用的协议,用剩余协议合成物理设备;
// 仅当全部协议均被禁用时整台排除(避免单条协议禁用把整台在线设备踢出监控)。
import type { MaDiscoveredDevice } from "../ma/devices.js";

export interface PhysicalDevice {
  /** ma-device:<id> 的稳定 ID(优先 maPlayerId,缺失时 kind:deviceId)。 */
  id: string;
  name: string;
  /** 剩余未禁用协议中任一在线即视为在线;全部离线或不在 MA 清单即离线。 */
  available: boolean;
  /** 未禁用的协议记录;全部协议被禁用时为空。 */
  records: MaDiscoveredDevice[];
  /** 参与聚合的未禁用协议集合,如 ["airplay", "sendspin"]。 */
  kinds: string[];
  /** 全部协议记录均被禁用时为 true(不参与巡检与可选对象清单)。 */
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

export interface AggregatedDevices {
  /** 全部物理设备(含完全禁用),用于名称回退与禁用集合判定。 */
  all: PhysicalDevice[];
  /** 至少有一条未禁用协议的物理设备(可参与巡检与订阅清单)。 */
  active: PhysicalDevice[];
  /** 全部协议均被禁用的物理设备 ID 集合。 */
  disabledIds: Set<string>;
}

/** 把 MA 清单聚合为全部物理设备列表(稳定排序)。 */
export function aggregatePhysicalDevices(
  devices: readonly MaDiscoveredDevice[],
  opts: AggregateOptions = {},
): PhysicalDevice[] {
  return aggregateMonitorDevices(devices, opts).all;
}

/** 一次性返回可监控设备与完全禁用设备集合,保证巡检/目标清单/测试连接同源。 */
export function aggregateMonitorDevices(
  devices: readonly MaDiscoveredDevice[],
  opts: AggregateOptions = {},
): AggregatedDevices {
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
  for (const rawRecords of groups.values()) {
    const primary = rawRecords[0];
    const alias = rawRecords.map((r) => opts.aliasOf?.(r) || "").find(Boolean) || "";
    const name = alias || primary.name || primary.deviceId;
    const maPlayerId = primary.maPlayerId || "";
    const id = maPlayerId || `${rawRecords[0].kind}:${rawRecords[0].deviceId}`;
    // 禁用下沉到单条协议记录:先剔除被禁用的协议,剩余任一协议 available=true 即在线。
    const records = rawRecords.filter((r) => opts.isDisabled?.(r) !== true);
    const disabled = records.length === 0;
    const available = records.some((r) => r.available !== false);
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
  return {
    all: out,
    active: out.filter((d) => !d.disabled),
    disabledIds: new Set(out.filter((d) => d.disabled).map((d) => d.id)),
  };
}

/** 订阅目标 ID 校验:物理设备 ID 优先取 maPlayerId。 */
export function physicalDeviceTargetId(device: PhysicalDevice): string {
  return `ma-device:${device.id}`;
}
