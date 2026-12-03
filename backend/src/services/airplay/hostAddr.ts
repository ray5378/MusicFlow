// ==================== AirPlay 主机地址(IPv4/IPv6) ====================
//
// P2 A11:纯 IPv6 网络下投播。mDNS 的 AAAA 记录此前被 discovery 的 `ipv4Of` 丢掉,
// 纯 IPv6 设备根本进不了列表;即便拿到 IPv6,RTSP 请求行里的 host 段也必须按
// RFC 3986 加方括号,否则 `rtsp://fe80::1:5000/...` 无法解析。
//
// 本模块零依赖(仅 node:net),由 discovery / raop / ap2 共用同一份地址契约:
//   - selectRoutableAddress:IPv4 优先(现网基线零变化),无 IPv4 才用可路由 IPv6;
//   - rtspUrlHost:IPv6 字面量加方括号,IPv4/主机名原样。
import * as net from "node:net";

/** IP 字面量判定(区分「可直连 IP」与容器内解析不了的 `.local` 主机名)。 */
export function isIpLiteral(host: string): boolean {
  return net.isIP(String(host ?? "")) > 0;
}

/** 可用于投播的 IPv6:排除 loopback / 未指定 / link-local(容器内无 scope id 不可达)。 */
export function usableIpv6(addr: string): boolean {
  const a = String(addr ?? "").toLowerCase();
  if (net.isIP(a) !== 6) return false;
  if (a === "::" || a === "::1") return false;
  if (a.startsWith("fe80:")) return false;
  return true;
}

/** 从 mDNS addresses 里挑可路由地址:IPv4 优先(保持现网行为),无 IPv4 时取可用 IPv6。
 *  纯 `.local`/空集合返回 "" —— 调用方继续走「同主机缓存 / 等 A 记录」的旧逻辑。 */
export function selectRoutableAddress(addresses: readonly string[] | undefined): string {
  const list = addresses ?? [];
  const v4 = list.find((a) => net.isIP(String(a)) === 4);
  if (v4) return v4;
  return list.find((a) => usableIpv6(a)) ?? "";
}

/** RTSP URL 的 host 段:IPv6 字面量必须加方括号(RFC 3986),IPv4/主机名原样。 */
export function rtspUrlHost(host: string): string {
  const h = String(host ?? "");
  if (net.isIP(h) === 6) return `[${h}]`;
  return h;
}
