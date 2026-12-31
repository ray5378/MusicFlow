import type { IncomingMessage } from "node:http";

/** 从 WebSocket 升级请求提取会话凭据:优先 `?token=`(原生客户端/HA 集成),
 *  否则读取同源 HttpOnly 会话 cookie `mf_token`(浏览器 WebSocket API 无法自定义
 *  请求头,但同源 upgrade 请求会自动携带 cookie)。
 *  单独成模块:测试常用 vi.mock 替换 services/ws/auth.js(仅需 authenticateWsToken),
 *  凭据提取不依赖鉴权实现,不应被 mock 掉。 */
export function extractWsToken(req: Pick<IncomingMessage, "headers">, url: URL): string {
  const q = url.searchParams.get("token") || "";
  if (q) return q;
  const raw = String(req.headers?.cookie || "");
  const m = raw.match(/(?:^|;\s*)mf_token=([^;]*)/);
  if (!m) return "";
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}
