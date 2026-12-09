// 内部 cast 使用的 LAN base URL 解析（P0 从 dlna/control.ts 平移，零行为变化）。
// 解析优先级：DLNA_BASE_URL 环境变量 > 最近 HTTP Host 推导 > 自动探测本机 LAN IP。
import os from "os";

export const CURRENT_PORT = "46400";

/** localhost / 0.0.0.0 / 127.x 等设备永远拉不到的主机名。 */
const LOOPBACK_RE = /^(localhost|0\.0\.0\.0|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|\[::1\])$/i;

/**
 * 主机名是否为「局域网可达」地址——即 DLNA 设备能在同一 LAN 内解析回连的地址。
 * 覆盖:私有 IPv4(10/172.16-31/192.168/169.254)、IPv6 ULA/链路本地(fc/fd/fe8)、
 * 以及 .local mDNS 主机名。公网域名(如 music.example.com)返回 false。
 * 这是「通过公网域名访问时仍推局域网地址给 DLNA 设备」的关键判定。
 */
export function isPrivateLanHostname(hostname: string): boolean {
  if (!hostname) return false;
  const h = hostname.replace(/^\[/, "").replace(/\]$/, "").trim().toLowerCase();
  if (!h || LOOPBACK_RE.test(h)) return false;
  // 私有 IPv4 段
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  // 私有/链路本地 IPv6
  if (/^(fc|fd|fe[89ab])/.test(h)) return true;
  // mDNS 本地主机名
  if (h.endsWith(".local")) return true;
  return false;
}

/** 记录最近一次由 HTTP 请求(Host 头)推导出的 base URL,供内部 cast 复用。 */
let lastSeenBaseUrl: string | undefined;
export function recordBaseUrl(baseUrl: string): void {
  if (!baseUrl) return;
  const hostname = baseUrl.replace(/^https?:\/\//i, "").split(":")[0];
  // 只缓存「局域网可达」地址(私有 IP / .local)。公网域名与回环地址设备拉不到流,
  // 丢弃不记,让内部 cast 走自动探测的 LAN IP;否则公网域名会被缓存进 lastSeenBaseUrl,
  // 毒害后续自动切歌/卡死重试等内部投屏(设备收到公网域名永远拉不到流)。
  if (!isPrivateLanHostname(hostname)) return;
  lastSeenBaseUrl = baseUrl.replace(/\/+$/, "");
}

/** 自动探测本机 LAN IPv4(优先真实网卡,跳过 docker0/br-* 等桥接地址)。 */
function autoDetectBaseUrl(): string {
  const port = process.env.PORT || CURRENT_PORT;
  const candidates: { name: string; addr: string }[] = [];
  for (const [name, ifs] of Object.entries(os.networkInterfaces())) {
    for (const i of ifs || []) {
      if (i.family === "IPv4" && !i.internal) candidates.push({ name, addr: i.address });
    }
  }
  const unroutableIf = /^(lo|docker\d*|br-|veth|virbr|tun|tap|tailscale)/i;
  const pick = candidates.find((c) => !unroutableIf.test(c.name)) || candidates[0];
  if (!pick) return `http://0.0.0.0:${port}`;
  return `http://${pick.addr}:${port}`;
}

/** 内部 cast(handleDecision / stalled 重试 / resumeActive)使用的 LAN base URL。 */
export function getEffectiveBaseUrl(): string {
  const envBase = process.env.DLNA_BASE_URL;
  if (envBase) return envBase.replace(/\/+$/, "");
  if (lastSeenBaseUrl) return lastSeenBaseUrl;
  return autoDetectBaseUrl();
}
