// ==================== 桥协议用户偏好(纯类型/解析) ====================
//
// P2 C02/C03:auto 沿现有判据(AP2 能力 + 已配对 ⇒ ap2-realtime,否则 raop);
// raop / ap2-realtime / ap2-compat 允许按设备强制,用于排障与个例兼容。
// ap2-compat = AP2 的 RAOP 兼容流(RAOP 传输 + TXT `et∋4` 时的 auth-setup);
// 本仓映射到 raop 传输,MFi auth-setup 由 raop.ts 按 et 自动执行。
// 不提供 ap2-buffered —— 仓内无实现,选中即无声。
export type AirPlayStreamingMode = "auto" | "raop" | "ap2-realtime" | "ap2-compat";

export function parseStreamingMode(v: unknown): AirPlayStreamingMode {
  return v === "raop" || v === "ap2-realtime" || v === "ap2-compat" ? v : "auto";
}
