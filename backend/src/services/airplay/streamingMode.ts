// ==================== 桥协议用户偏好(纯类型/解析) ====================
//
// P2 C02:auto 沿现有判据(AP2 能力 + 已配对 ⇒ ap2-realtime,否则 raop);
// raop / ap2-realtime 允许按设备强制,用于排障与个例兼容。
// 不提供 ap2-compat / ap2-buffered —— 仓内无实现,选中即无声。
export type AirPlayStreamingMode = "auto" | "raop" | "ap2-realtime";

export function parseStreamingMode(v: unknown): AirPlayStreamingMode {
  return v === "raop" || v === "ap2-realtime" ? v : "auto";
}
