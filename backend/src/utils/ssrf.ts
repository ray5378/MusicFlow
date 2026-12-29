// SSRF 防护工具:校验「后端代理抓取」的 URL 是否允许请求。
//
// 背景:getCoverArt 会把前端传回的完整 http(s) URL 当作远程封面直链代理取图
// (客户端 cover_art_image.dart 将 trusted-url: 包装的 URL 原样传给服务端)。
// 若不设防,登录用户可让服务端访问内网服务(云元数据 169.254.169.254、内网
// 管理后台、其它容器的地址等),形成 SSRF。
//
// 策略(默认从严,可配置放行):
//   - 仅允许 http/https scheme;
//   - 域名解析成 IP 后,回环/私网/链路本地/组播/保留地址一律拦截;
//   - DNS rebinding:以「解析结果 IP」而非「域名文本」判定(域名可指向任意 IP);
//   - 解析失败视为不可信,保守拦截;
//   - 放行通道:COVER_PROXY_ALLOW_HOSTS(逗号分隔的精确 hostname 白名单)或
//     COVER_PROXY_ALLOW_PRIVATE=1(整体放行内网,部署在纯内网环境时使用)。
import { lookup } from "node:dns/promises";
import net from "node:net";

/** IP 是否属于回环/私网/链路本地/组播/保留地址(应拦截)。 */
export function isBlockedIp(ip: string): boolean {
  const v4 = net.isIPv4(ip);
  if (v4) {
    const p = ip.split(".").map(Number);
    const [a, b] = p;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 私网
    if (a === 127) return true; // 回环
    if (a === 169 && b === 254) return true; // 链路本地(含云元数据)
    if (a === 172 && b >= 16 && b <= 31) return true; // 私网
    if (a === 192 && b === 168) return true; // 私网
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a === 198 && (b === 18 || b === 19)) return true; // 基准测试 198.18/15
    if (a === 198 && b === 51 && p[2] === 100) return true; // 文档 198.51.100.0/24
    if (a === 203 && b === 0 && p[2] === 113) return true; // 文档 203.0.113.0/24
    if (a >= 224) return true; // 组播/保留
    return false;
  }
  if (net.isIPv6(ip)) {
    const h = ip.toLowerCase();
    if (h === "::" || h === "::1") return true; // 未指定/回环
    if (h.startsWith("::ffff:")) return isBlockedIp(h.slice("::ffff:".length)); // IPv4 映射
    if (h.startsWith("fc") || h.startsWith("fd")) return true; // ULA
    if (/^fe[89ab]/.test(h)) return true; // 链路本地 fe80::/10
    if (h.startsWith("64:ff9b:")) return true; // NAT64
    if (h.startsWith("2001:db8:")) return true; // 文档
    return false;
  }
  // 无法识别的地址形态 → 保守拦截
  return true;
}

/** 校验「允许本项目访问的内网服务」条目：只接受「IP:端口」（IPv4:port 或 [IPv6]:port）。
 *  CIDR、通配域、域名、不带端口条目一律视为非法。 */
export function isValidTrustedHostEntry(raw: unknown): boolean {
  const s = String(raw ?? "").trim();
  if (!s) return false;
  let host: string;
  let port: string;
  if (s.startsWith("[")) {
    const m = /^\[([^\]]+)\]:(\d{1,5})$/.exec(s);
    if (!m) return false;
    host = m[1];
    port = m[2];
    if (!net.isIPv6(host)) return false;
  } else {
    const m = /^([^:\s/]+):(\d{1,5})$/.exec(s);
    if (!m) return false;
    host = m[1];
    port = m[2];
    if (!net.isIPv4(host)) return false;
  }
  const n = Number(port);
  return n >= 1 && n <= 65535;
}

/** hostname 是否命中精确白名单(COVER_PROXY_ALLOW_HOSTS,逗号分隔,大小写不敏感)。 */
export function isAllowedCoverProxyHost(hostname: string): boolean {
  const allow = (process.env.COVER_PROXY_ALLOW_HOSTS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (allow.length === 0) return false;
  return allow.includes(hostname.toLowerCase());
}

/**
 * 判定一个待代理抓取的封面 URL 是否应被拦截。
 * @returns true = 拦截(不得发起请求);false = 放行。
 */
export async function isBlockedCoverProxyUrl(rawUrl: string): Promise<boolean> {
  if (process.env.COVER_PROXY_ALLOW_PRIVATE === "1") return false;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return true; // 非法 URL → 拦截
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return true;

  // 去掉 IPv6 字面量包裹的方括号:new URL("http://[::1]/").hostname === "[::1]"
  let hostname = url.hostname.replace(/^\[/, "").replace(/\]$/, "");
  if (!hostname) return true;
  if (isAllowedCoverProxyHost(hostname)) return false;

  // 端口不做限制:拦截面是「私网/回环/保留 IP」而非端口,公网任意端口的正常
  // 封面直链不受影响(那不属于 SSRF)。
  try {
    // 以解析后的 IP 判定(DNS rebinding 防护);解析失败 → 拦截。
    const { address } = await lookup(hostname, { verbatim: false });
    return isBlockedIp(address);
  } catch {
    return true;
  }
}

// ==================== 插件出网守卫（与「允许本项目访问的内网服务」同源） ====================
// 背景:插件 host.http / host.net / host.ws 过去直接出网(host.http 只走 proxyFetch,
// host.net/ws 直连 socket),未经过「允许本项目访问的内网服务」校验;被挟持/恶意的
// 插件可绕过核心下载器的 SSRF 边界扫描 192.168.10.0/24 或访问云元数据。
//
// 策略与核心下载器一致:
//   - 协议仅允许 http/https(ws/wss 用于 host.ws);
//   - 目标命中「允许本项目访问的内网服务」(严格 IP:端口 精确匹配)→ 放行;
//   - 其余按 DNS 解析后的全部 IP 判定:回环/私网/链路本地/组播/保留一律拦截;
//   - 解析失败/空结果 → 保守拦截;以解析结果而非域名字面量判定(阻止域名解析到内网 IP)。

export interface OutboundGuardResult {
  allowed: boolean;
  reason?: string;
}

/** 解析单条可信内网主机条目(`IP:端口` / `[IPv6]:端口`)。非法返回 null。 */
export function parseTrustedHostEntry(raw: unknown): { host: string; port: string } | null {
  const s = String(raw ?? "").trim();
  if (!isValidTrustedHostEntry(s)) return null;
  if (s.startsWith("[")) {
    const m = /^\[([^\]]+)\]:(\d{1,5})$/.exec(s)!;
    return { host: m[1].toLowerCase(), port: m[2] };
  }
  const i = s.lastIndexOf(":");
  return { host: s.slice(0, i).toLowerCase(), port: s.slice(i + 1) };
}

/** hostname+port 是否命中可信内网主机列表(严格 IP:端口 精确匹配,不做域名通配)。 */
export function matchTrustedHost(hostname: string, port: string | number, trustedHosts: string[]): boolean {
  const h = String(hostname ?? "").trim().replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  const p = String(port ?? "").trim();
  if (!h || !p) return false;
  for (const raw of trustedHosts || []) {
    const e = parseTrustedHostEntry(raw);
    if (e && e.host === h && e.port === p) return true;
  }
  return false;
}

/** 检查 host:port 目标是否允许插件访问。 */
export async function checkOutboundHostAllowed(
  host: string,
  port: number | string,
  trustedHosts: string[],
): Promise<OutboundGuardResult> {
  const h = String(host ?? "").trim().replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  const pNum = Number(port);
  if (!h || !Number.isInteger(pNum) || pNum < 1 || pNum > 65535) {
    return { allowed: false, reason: "目标地址或端口非法" };
  }
  if (matchTrustedHost(h, pNum, trustedHosts)) return { allowed: true };
  if (net.isIP(h)) {
    if (isBlockedIp(h)) return { allowed: false, reason: `目标地址 ${h}:${pNum} 属于内网/保留网段` };
    return { allowed: true };
  }
  let addrs: Array<{ address: string }>;
  try {
    addrs = await lookup(h, { all: true, verbatim: false });
  } catch (e) {
    return { allowed: false, reason: `域名 ${h} 解析失败: ${(e as Error).message}` };
  }
  if (!addrs || addrs.length === 0) return { allowed: false, reason: `域名 ${h} 解析结果为空` };
  for (const a of addrs) {
    if (isBlockedIp(a.address)) {
      return { allowed: false, reason: `域名 ${h} 解析到内网/保留地址 ${a.address}` };
    }
  }
  return { allowed: true };
}

/** 检查 URL 目标是否允许插件访问(默认 http/https;host.ws 传 ["ws:", "wss:"])。 */
export async function checkOutboundUrlAllowed(
  rawUrl: string,
  trustedHosts: string[],
  opts?: { protocols?: string[] },
): Promise<OutboundGuardResult> {
  let url: URL;
  try {
    url = new URL(String(rawUrl ?? ""));
  } catch {
    return { allowed: false, reason: "非法 URL" };
  }
  const protos = opts?.protocols || ["http:", "https:"];
  if (!protos.includes(url.protocol)) return { allowed: false, reason: `不支持的协议 ${url.protocol}` };
  const host = url.hostname.replace(/^\[/, "").replace(/\]$/, "");
  if (!host) return { allowed: false, reason: "URL 缺少主机名" };
  const port = url.port || (url.protocol === "https:" || url.protocol === "wss:" ? "443" : "80");
  return checkOutboundHostAllowed(host, port, trustedHosts);
}

// ==================== 重定向逐跳守卫（host.http 用） ====================
// Node fetch 默认自动跟随 3xx:若只校验首个 URL,公网地址 302 到内网即可绕过出网
// 守卫。这里改为手动跟随:每一跳目标都重新过 checkOutboundUrlAllowed;跨源跳转
// 剥离 Authorization/Cookie(与浏览器 fetch 语义一致);并限制跳数防重定向环。

export const MAX_GUARDED_REDIRECTS = 5;

export type GuardedFetchResult =
  | { blocked: false; res: Response; finalUrl: string }
  | { blocked: true; reason: string };

function stripHeaders(headers: any, names: Set<string>): any {
  if (!headers) return headers;
  if (Array.isArray(headers)) {
    return headers.filter((pair: any) => !names.has(String(pair?.[0] || "").toLowerCase()));
  }
  if (typeof headers === "object" && typeof headers.entries !== "function") {
    const out: any = {};
    for (const [k, v] of Object.entries(headers)) {
      if (!names.has(k.toLowerCase())) out[k] = v;
    }
    return out;
  }
  return headers;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/**
 * 带逐跳出网守卫的 fetch。
 * - init.redirect = "follow"(默认)时由本函数手动跟随,每跳重查可信表;
 * - "manual" / "error" 原样交给 fetchImpl(插件自己再请求会重新过守卫);
 * - 跨源跳转剥离敏感头;301/302 的 POST 与 303 改写为 GET 并移除 body/内容头;
 * - 最多 MAX_GUARDED_REDIRECTS 跳。
 */
export async function guardedFetch(
  rawUrl: string,
  init: any,
  opts: {
    trustedHosts: string[];
    signal?: AbortSignal;
    fetchImpl: (url: string, init: any) => Promise<any>;
  },
): Promise<GuardedFetchResult> {
  const baseInit = init || {};
  const mode = baseInit.redirect ?? "follow";
  if (mode !== "follow") {
    const res = await opts.fetchImpl(rawUrl, { ...baseInit, signal: opts.signal ?? baseInit.signal });
    return { blocked: false, res, finalUrl: rawUrl };
  }
  let url = rawUrl;
  let method = String(baseInit.method || "GET").toUpperCase();
  let body = baseInit.body;
  let headers = baseInit.headers && typeof baseInit.headers === "object" && !Array.isArray(baseInit.headers)
    ? { ...baseInit.headers }
    : baseInit.headers;
  for (let hop = 0; ; hop++) {
    const res = await opts.fetchImpl(url, {
      ...baseInit,
      method,
      body,
      headers,
      redirect: "manual",
      signal: opts.signal ?? baseInit.signal,
    });
    const status = Number(res?.status || 0);
    const location = isRedirectStatus(status) ? res.headers?.get?.("location") : null;
    if (!location) return { blocked: false, res, finalUrl: url };
    try { await res.body?.cancel?.(); } catch { /* ignore */ }
    if (hop >= MAX_GUARDED_REDIRECTS) {
      return { blocked: true, reason: `重定向次数超过上限(${MAX_GUARDED_REDIRECTS})` };
    }
    let nextUrl: string;
    try {
      nextUrl = new URL(String(location), url).toString();
    } catch {
      return { blocked: true, reason: "重定向 Location 非法" };
    }
    const g = await checkOutboundUrlAllowed(nextUrl, opts.trustedHosts);
    if (!g.allowed) {
      return { blocked: true, reason: `重定向目标 ${nextUrl} 不可访问(${g.reason || "内网/保留地址"})` };
    }
    if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
      if (method !== "GET" && method !== "HEAD") {
        method = "GET";
        body = undefined;
        headers = stripHeaders(headers, new Set(["content-type", "content-length", "content-encoding"]));
      }
    }
    let crossOrigin = true;
    try { crossOrigin = new URL(url).origin !== new URL(nextUrl).origin; } catch { /* keep strip */ }
    if (crossOrigin) {
      headers = stripHeaders(headers, new Set(["authorization", "cookie", "proxy-authorization"]));
    }
    url = nextUrl;
  }
}
