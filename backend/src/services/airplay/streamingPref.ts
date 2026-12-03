// ==================== 按设备桥协议偏好 ====================
//
// settings(key = `airplay.streaming_mode.<deviceId>`,值 auto|raop|ap2-realtime|ap2-compat)。
// auto = 沿用既有判据;强制值只在设备满足前提时生效(见 selectAirPlayBridgeProtocol),
// 否则记 WARN 并回落 raop —— 坏配置绝不把设备投成无声。
import { getSetting, setSetting } from "../settings.js";
import { parseStreamingMode, type AirPlayStreamingMode } from "./streamingMode.js";

export const STREAMING_MODE_SETTING_PREFIX = "airplay.streaming_mode.";

export function getAirPlayStreamingMode(deviceId: string): AirPlayStreamingMode {
  try {
    return parseStreamingMode(getSetting(STREAMING_MODE_SETTING_PREFIX + deviceId));
  } catch {
    return "auto";
  }
}

export function setAirPlayStreamingMode(deviceId: string, mode: AirPlayStreamingMode): void {
  setSetting(STREAMING_MODE_SETTING_PREFIX + deviceId, parseStreamingMode(mode));
}
