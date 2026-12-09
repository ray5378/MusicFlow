// 中立设备台账（P1 平移）—— 定义脱离 dlna/ sendspin 子树。
// 原模块 dlna/control.ts、sendspin/deviceState.ts 均保留 re-export：
// 旧 import 路径与 vi.mock 目标全部继续可用，行为零变化。
import { sqlite } from "../../db/index.js";
import { createLogger } from "../../utils/logger.js";
import type { DlnaDevice } from "./types.js";

const log = createLogger("DeviceRegistry");

/** DLNA 设备台账。MA sink 与各发现路径共用同一份数组引用（无整体重新赋值）。 */
export const cachedDevices: DlnaDevice[] = [];

export function getCachedDevices(): DlnaDevice[] {
  return cachedDevices;
}

// 从 sendspin/deviceState.ts 平移：sendspin_device_state 底表即「设备存在过」的权威来源。
// 排除 disabled：禁用设备不出现在任何流转播放入口（与 DLNA/AirPlay 同语义）。
export function listKnownDeviceIds(): string[] {
  try {
    const rows = sqlite
      .prepare("SELECT client_id FROM sendspin_device_state WHERE disabled = 0")
      .all() as any[];
    return rows.map((r) => String(r.client_id)).filter(Boolean);
  } catch (e: any) {
    log.warn(`[device-state] 列已知设备失败: ${e?.message || e}`);
    return [];
  }
}
