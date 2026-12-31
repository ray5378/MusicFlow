// ==================== `/rest/*` 全局鉴权豁免清单(单一真源) ====================
//
// index.ts 的 `/rest/*` 门禁对下列**取流端**放行,理由只有一个:调用方带不上任何
// 鉴权请求头,而它们各自持有一枚随机、短时效、绑定单曲的 token —— **token 即凭证**,
// 由对应 handler 自行校验(清单里的每一条都在 routes/rest 里有对应 handler 内的
// `resolveXxx(token)` → 失败即 403 分支)。
//
//   - `/dlna/stream/`    DLNA/MA 渲染端回连拉流(services/castSession.ts 签发)
//   - `/membuf/`         整曲内存缓冲的回环取流端(services/source/bufferedFetch.ts)
//   - `/smbstream/`      SMB 回环出流端(services/source/smbStream.ts):ffmpeg/DLNA
//                        读不了 SMB,只能拿到本机回环 URL,同样带不上请求头
//
// ⚠️ 这是一份**安全白名单**,不是性能开关:新增一项 = 让一条真实路径绕过全局鉴权。
// 准入必须同时满足两条 —— ①调用方结构上无法携带凭据;②该路由 handler 内自带
// token 校验且失败拒绝。两条都满足才允许进清单,否则应当走 authMiddleware。
//
// 匹配口径沿用既有实现(`includes`,与 dlna/membuf 完全一致),不引入更严的前缀匹配,
// 以免同样写法在不同条目上出现语义分叉。`/rest/api/*` 之下另有一道独立门禁
// (index.ts 的 `app.use("/rest/api/*", authMiddleware)`),故此处放松不会穿透到 API 面。
//
// 双向锁定:单测 tests/middleware/restExempt.test.ts 穷举判定。
export const REST_AUTH_EXEMPT_MARKERS = [
  "/dlna/stream/",
  "/membuf/",
  "/smbstream/",
] as const;

// 匹配口径(2027-01-01 安全加固):由 `includes` 收紧为「/rest + marker 前缀」。
// 旧写法任何包含 `/membuf/` 的路径都会放行(如 `/rest/foo/membuf/x`);
// 现在只认 `/rest` 之后紧跟白名单前缀的路径(忽略查询串),其余一律走鉴权。
export function isRestAuthExemptPath(path: string): boolean {
  const p = String(path || "").split("?")[0];
  if (!p.startsWith("/rest/")) return false;
  const rest = p.slice("/rest".length);
  return REST_AUTH_EXEMPT_MARKERS.some((marker) => rest.startsWith(marker));
}
