// ==================== RAOP 加密模式(纯类型/解析) ====================
//
// P2 D03:RAOP 是否启用 RSA/AES 此前只由 mDNS TXT `et` 自动判定,个别设备
// `et` 缺失但实际支持 RSA 时无法强制加密(反之排障时也无法强制关)。
// 用户设置 auto|on|off 映射到同一个判定点;本文件零依赖,供主进程/子进程/API 共用。
export type AirPlayEncryptionMode = "auto" | "on" | "off";

/** 任意输入 → 合法模式(缺省/非法一律 auto,绝不因坏配置阻断投播)。 */
export function parseEncryptionMode(v: unknown): AirPlayEncryptionMode {
  return v === "on" || v === "off" ? v : "auto";
}
