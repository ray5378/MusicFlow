// ==================== 通知数据源中立注册表（B1 边界）====================
//
// 渲染器插件化边界 B1 要求：核心（services/notifications.ts 等）不得静态引用
// 具体协议实现（原 services/airplay/*，v5.1.0 已整树删除）。通知模块只需要一样东西：
//   - AirPlay 设备列表（测试连接/设备下拉/报文）。
// 这里只定义中立契约与注册点；真正实现由启动装配 index.ts（B1 永久豁免）注入。
//
// 2026-12-09（MA-Only 收口）：播放器掉线自动判定已整条摘除 —— 周期扫描、
// 可用性快照（桥侧 A/B/C + 链路探活 D）与对应通知事件都不再存在，
// 因此这里的契约只剩「设备列表」一项。webhook 框架（hook 增删改、测试发送、
// 投递记录）保留不变。
//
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

export interface NotifySources {
  listDevices(): NotifyDeviceSource[];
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
