// ==================== 按设备 RAOP 加密偏好 ====================
//
// 存 settings(key = `airplay.encryption.<deviceId>`,值 auto|on|off),
// 与 ap2_latency_ms 一样是「按设备」的协议开关,但不需要 DB 迁移。
// auto = 沿旧行为(et 含 1 ⇒ 加密)。
import { getSetting, setSetting } from "../settings.js";
import { parseEncryptionMode, type AirPlayEncryptionMode } from "./encryptionMode.js";

export const ENCRYPTION_SETTING_PREFIX = "airplay.encryption.";

export function getAirPlayEncryptionMode(deviceId: string): AirPlayEncryptionMode {
  try {
    return parseEncryptionMode(getSetting(ENCRYPTION_SETTING_PREFIX + deviceId));
  } catch {
    return "auto"; // settings 表未就绪:按旧行为
  }
}

export function setAirPlayEncryptionMode(deviceId: string, mode: AirPlayEncryptionMode): void {
  setSetting(ENCRYPTION_SETTING_PREFIX + deviceId, parseEncryptionMode(mode));
}
