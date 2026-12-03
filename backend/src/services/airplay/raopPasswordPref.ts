// ==================== 按设备 RAOP 访问密码 ====================
//
// 存 settings(key = `airplay.raopPassword.<deviceId>`),与 encryption/streaming 一样是
// 「按设备」的协议参数,不需要 DB 迁移。
//
// 用途:设备在 mDNS TXT 里声明 `pw=true`(passwordRequired)时,RAOP 握手会对
// ANNOUNCE 等请求回 401 + WWW-Authenticate;本仓用这份密码做 Digest 认证。
// 空串 = 未配置 / 清除(等价于「没有密码」)。
import { getSetting, setSetting } from "../settings.js";

export const RAOP_PASSWORD_SETTING_PREFIX = "airplay.raopPassword.";

export function getAirPlayRaopPassword(deviceId: string): string {
  try {
    const v = getSetting(RAOP_PASSWORD_SETTING_PREFIX + deviceId);
    return typeof v === "string" ? v.trim() : "";
  } catch {
    return ""; // settings 表未就绪:按「未配置」处理
  }
}

/** 写入设备访问密码;trim 后为空串 = 清除。 */
export function setAirPlayRaopPassword(deviceId: string, password: string): void {
  const v = typeof password === "string" ? password.trim() : "";
  setSetting(RAOP_PASSWORD_SETTING_PREFIX + deviceId, v);
}
