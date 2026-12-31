// 安全响应头(2027-01-01 安全加固)。
// 反代层(如 gately)若未统一注入,由应用兜底给出最小可用集合:
//   - X-Content-Type-Options: nosniff    防 MIME 嗅探
//   - X-Frame-Options: SAMEORIGIN        防点击劫持(不允跨站 iframe 嵌入后台)
//   - Referrer-Policy: no-referrer       防 URL(含查询参数)经 Referer 外泄
//   - Strict-Transport-Security          仅 HTTPS 生效(HTTP 下浏览器忽略),经反代 TLS 时补齐
// 不启用严格 CSP:SPA 大量内联样式/脚本与插件 iframe 与严格 CSP 冲突,交由反代按需配置。
import type { Context, Next } from "hono";

const HSTS_VALUE = "max-age=31536000; includeSubDomains";

export async function securityHeadersMiddleware(c: Context, next: Next) {
  await next();
  try {
    const h = c.res.headers;
    if (!h.has("X-Content-Type-Options")) h.set("X-Content-Type-Options", "nosniff");
    if (!h.has("X-Frame-Options")) h.set("X-Frame-Options", "SAMEORIGIN");
    if (!h.has("Referrer-Policy")) h.set("Referrer-Policy", "no-referrer");
    if (!h.has("Strict-Transport-Security")) h.set("Strict-Transport-Security", HSTS_VALUE);
  } catch { /* 响应头只读/已提交时忽略 */ }
}
