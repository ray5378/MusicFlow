// ==================== 按设备 24bit hires 偏好 ====================
//
// settings(key = `airplay.hires.<deviceId>`,值 1|0)。
// 缺省 = false —— 24bit ALAC 单包 2120B > 1500 MTU 会分片,按 MA 惯例默认关闭。
// 旧全局 env `MUSICFLOW_AP2_HIRES=1` 保留为「未显式配置时」的缺省值(兼容既有部署),
// 显式写入的设备值优先。
//
// 能力判定(是否 ap2-realtime + 已配对)在 control.ts::isAirPlayHiresEligible ——
// 本文件只碰 settings,避免与 control 形成循环依赖。
import { getSetting, setSetting } from "../settings.js";

export const HIRES_SETTING_PREFIX = "airplay.hires.";

function envDefault(): boolean {
  const v = (process.env.MUSICFLOW_AP2_HIRES ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "on";
}

/** 该设备是否开启 24bit hires(缺省回落 env/关闭)。 */
export function getAirPlayHires(deviceId: string): boolean {
  try {
    const raw = getSetting(HIRES_SETTING_PREFIX + deviceId, "").trim().toLowerCase();
    if (raw === "1" || raw === "true" || raw === "on") return true;
    if (raw === "0" || raw === "false" || raw === "off") return false;
    return envDefault();
  } catch {
    return envDefault(); // settings 表未就绪
  }
}

export function setAirPlayHires(deviceId: string, enabled: boolean): void {
  setSetting(HIRES_SETTING_PREFIX + deviceId, enabled ? "1" : "0");
}
