// 设备台账公共类型（P1 从 dlna/discovery.ts 平移；结构相同、TS 兼容）。
// P4 删除 dlna 子树后，本文件为唯一真源。
export interface DlnaDevice {
  id: string;            // UDN (uuid)
  name: string;          // friendlyName
  alias?: string;        // 用户自定义显示名(持久化于 dlna_devices.alias),空则用 name
  location: string;      // description.xml URL
  manufacturer?: string;
  model?: string;
  avTransportUrl?: string;
  renderingControlUrl?: string;
  lastSeen: number;      // ms epoch — updated on every SSDP message from this device
  available: boolean;    // false when byebye received or staleness exceeded
  disabled?: boolean;    // 用户手动禁用(持久化于 dlna_devices.disabled):不出现在任何流转播放的入口,不可投屏
}
