// ==================== 通知数据源中立注册表（B1 边界）====================
//
// 渲染器插件化边界 B1 要求：核心（services/notifications.ts 等）不得静态引用
// services/airplay/* 的非类型导出。通知模块只需要两样东西：
//   - AirPlay 设备列表（测试连接/设备下拉/报文）；
//   - 桥设备可用性快照（通知状态机判据）。
// 这里只定义中立契约与注册点；真正实现由启动装配 index.ts（B1 永久豁免）注入。
// 常量与 control.ts 同源：`DEVICE_LAST_IP_SETTING_PREFIX` 唯一定义在这里，
// 由 control.ts 反向引用，避免两侧漂移。

/** 设备最近可达 IP 的 settings 前缀（control.ts 建桥/通知解析共用）。 */
export const DEVICE_LAST_IP_SETTING_PREFIX = "device.last_ip.";

/** 设备列表的最小字段集（与 listAirPlayDevices 的返回结构兼容）。 */
export interface NotifyDeviceSource {
  id: string;
  name?: string;
  displayName?: string;
  host?: string;
  port?: number;
  available?: boolean;
}

/** 可用性快照行（与 bridgeHealth.BridgeAvailabilityRow 的结构兼容）。 */
export interface NotifyAvailabilityRow {
  availability: "ok" | "unavailable";
  unavailableSinceMs?: number;
  recoveredAtMs: number;
  healthyForMs: number;
}

export interface NotifySources {
  listDevices(): NotifyDeviceSource[];
  availability(): Record<string, NotifyAvailabilityRow>;
}

let sources: NotifySources | null = null;

/** 启动装配注入真实数据源（index.ts；重复调用以后者为准）。 */
export function registerNotifySources(next: NotifySources): void {
  sources = next;
}

/** 当前设备列表（未注入时返回空数组，服务仍可启动）。 */
export function notifyDeviceList(): NotifyDeviceSource[] {
  return sources ? sources.listDevices() : [];
}

/** 当前可用性快照（未注入时返回空对象）。 */
export function notifyAvailability(): Record<string, NotifyAvailabilityRow> {
  return sources ? sources.availability() : {};
}
