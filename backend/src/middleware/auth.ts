import { Context, Next } from "hono";
import md5 from "md5";
import { db } from "../db/index.js";
import { users } from "../db/schema.js";
import { eq } from "drizzle-orm";
import { decryptPassword } from "../db/index.js";
import { verifyJwt, safeEqual } from "../utils/auth.js";
import { createLogger } from "../utils/logger.js";
import {
  checkAccountBlocked,
  recordAccountFailure,
} from "./authRateLimit.js";

export const log = createLogger("auth");
// 细粒度权限判定中间件与判定函数,集中放在 services/access.ts,这里只做转发
// (路由层既有的 `import { adminMiddleware } from middleware/auth` 习惯不变)。
export { permMiddleware, rendererGrantParamMiddleware, hasPerm, canUseRenderer, canControlPeer, peerToDeviceKey, filterPeersByAccess } from "../services/access.js";

export interface AuthUser {
  id: string;
  username: string;
  isAdmin: boolean;
  /** 是否强制改密(服务端强制:为 true 时除改密/me/登出外一律 403)。 */
  mustChangePassword: boolean;
  /** users.token_version:签发 JWT 时写入 tv,校验时与库/缓存比对实现吊销。 */
  tokenVersion: number;
}

/** 认证来源:仅用于审计/调试(c.set("authMethod", ...))。 */
export type AuthMethod = "bearer" | "cookie" | "nd-header" | "subsonic" | "legacy" | "basic" | "query-token" | "media-ticket";

declare module "hono" {
  interface ContextVariableMap {
    user: AuthUser;
    mergedParams?: Record<string, any>;
    authMethod?: AuthMethod;
  }
}

/** 会话 Cookie 名:HttpOnly,由服务端登录接口下发;封面/流媒体 <img>/<audio> 靠它鉴权。 */
export const AUTH_COOKIE_NAME = "mf_token";
const AUTH_COOKIE_MAX_AGE = 24 * 60 * 60; // 与 JWT 24h 对齐

// ==================== 鉴权缓存(避免每请求查库) ====================
// 用户缓存: userId → AuthUser + isActive + tokenVersion,短 TTL(60s),替代 JWT 每请求查库。
// 失效: 用户管理写操作后调用 invalidateAuthCaches()(见 api/index.ts 各端点)。
const USER_CACHE_TTL_MS = 60_000;
const userCache = new Map<string, { user: AuthUser; isActive: boolean; tokenVersion: number; at: number }>();

// 用户缓存 TTL 清扫:TTL 只在读取时惰性校验,不扫的话被删/改名过的用户会一直
// 留在 map 里(users 行数少,影响极小,但保持有界)。
const userCacheSweep = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of userCache) {
    if (now - v.at >= USER_CACHE_TTL_MS) userCache.delete(k);
  }
}, USER_CACHE_TTL_MS);
(userCacheSweep as any).unref?.();

/** 用户资料变更后调用:清用户缓存。 */
export function invalidateAuthCaches(): void {
  userCache.clear();
}

/** 认证成功统一收口:set user + 节流更新 last_active_at(用户活跃度,供每日任务活跃用户过滤)。
 *  同一用户 1 小时最多写一次 DB;写失败绝不阻断认证;不缓存失败(下小时还能重试)。 */
const LAST_ACTIVE_UPDATE_MS = 60 * 60 * 1000;
const lastActiveStamp = new Map<string, number>();
function authSuccess(c: Context, user: AuthUser, method: AuthMethod, next: Next): Promise<any> | any {
  c.set("user", user);
  c.set("authMethod", method);
  // 服务端强制改密(M7):must_change_password=1 时只放行改密、/users/me、登出。
  // 以前该标志只由前端提示,直接调接口可绕过。
  if (user.mustChangePassword && !isMustChangeAllowedPath(c.req.path)) {
    return c.json(
      { success: false, code: "MUST_CHANGE_PASSWORD", error: "Password change required" },
      403,
    );
  }
  try {
    const now = Date.now();
    const last = lastActiveStamp.get(user.id) ?? 0;
    if (now - last >= LAST_ACTIVE_UPDATE_MS) {
      lastActiveStamp.set(user.id, now);
      db.update(users).set({ lastActiveAt: new Date(now).toISOString() }).where(eq(users.id, user.id)).run();
    }
  } catch { /* 活跃度更新失败不影响认证 */ }
  return next();
}

function isMustChangeAllowedPath(path: string): boolean {
  const p = String(path || "").split("?")[0];
  return (
    p === "/rest/api/v1/users/me" ||
    /^\/rest\/api\/v1\/users\/[^/]+\/password$/.test(p) ||
    p === "/rest/api/v1/auth/logout" ||
    p === "/rest/api/v1/auth/login" ||
    p === "/rest/auth/logout" ||
    p === "/rest/auth/login"
  );
}

// ==================== Cookie 会话与 CSRF 边界 ====================
// 浏览器封面 <img>/音频 <audio>/WS 无法带 Authorization 头,依赖 HttpOnly cookie。
// cookie 会被浏览器自动携带 → 必须防 CSRF:
//   1) `/rest/api/*`、`/api/*`:要求自定义头 `X-MF-Requested-With: web`(网页端 axios
//      统一附加)。跨站页面无法在不触发 CORS 预检的情况下伪造该头,而 CORS 又不放行
//      任意外部源,故跨站 CSRF 拿不到有效响应。
//   2) `/rest/*` Subsonic 兼容面:cookie 只用于只读方法(GET/HEAD)且不在「有副作用
//      的 Subsonic 接口」名单内;第三方客户端(MA 等)用 u/t/s 或 Basic,不依赖 cookie。
const MUTATING_SUBSONIC_ENDPOINTS = new Set([
  "star", "unstar", "setrating", "createplaylist", "updateplaylist", "deleteplaylist",
  "saveplayqueue", "scrobble", "juxeboxcontrol", "jukeboxcontrol", "setsharing",
  "createshare", "updateshare", "deleteshare", "setequalizer", "starenpoints",
]);

export function isCookieAuthAllowed(c: Context): boolean {
  const p = String(c.req.path || "").split("?")[0];
  const m = String(c.req.method || "GET").toUpperCase();
  if (p.startsWith("/rest/api/") || p.startsWith("/api/")) {
    return String(c.req.header("x-mf-requested-with") || "").toLowerCase() === "web";
  }
  if (p === "/rest" || p.startsWith("/rest/")) {
    if (m !== "GET" && m !== "HEAD") return false;
    const sub = p.slice("/rest/".length);
    const ep = sub.split("/")[0].replace(/\.view$/i, "").toLowerCase();
    if (MUTATING_SUBSONIC_ENDPOINTS.has(ep)) return false;
    return true;
  }
  return true;
}

/** 读取请求 cookie(不引入额外依赖的极简解析)。 */
export function getCookieValue(c: Context, name: string): string {
  const raw = c.req.header("cookie") || "";
  const re = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`);
  const m = raw.match(re);
  if (!m) return "";
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}

function isHttpsRequest(c: Context): boolean {
  const xfProto = String(c.req.header("x-forwarded-proto") || "").split(",")[0].trim().toLowerCase();
  if (xfProto === "https") return true;
  return String(c.req.url || "").startsWith("https://");
}

/** 生成会话 cookie 的 Set-Cookie 值(HttpOnly + SameSite=Lax;HTTPS 时加 Secure)。 */
export function authCookieHeader(c: Context, token: string, maxAgeSeconds = AUTH_COOKIE_MAX_AGE): string {
  const secure = isHttpsRequest(c) ? "; Secure" : "";
  return `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

/** 清除会话 cookie 的 Set-Cookie 值。 */
export function clearAuthCookieHeader(c: Context): string {
  const secure = isHttpsRequest(c) ? "; Secure" : "";
  return `${AUTH_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`;
}

/** 媒体票据允许访问的只读端点(前缀,忽略查询串):封面/头像/音频流/下载/远程流/HAOS 摄像头流。 */
const MEDIA_TICKET_PREFIXES = [
  "/rest/stream",
  "/rest/download",
  "/rest/getCoverArt",
  "/rest/getAvatar",
  "/rest/getLyrics",
  // HAOS 摄像头 HLS/MJPEG 代理:<img> 标签无法携带 X-MF-Requested-With 头,
  // 前端用 media-ticket(typ=media,1h,只读)以 query token 访问,与会话令牌隔离。
  "/rest/api/v1/haos/camera",
];
export function isMediaTicketPath(path: string): boolean {
  const p = String(path || "").split("?")[0];
  return MEDIA_TICKET_PREFIXES.some((pre) => p === pre || p.startsWith(`${pre}.`) || p.startsWith(`${pre}/`));
}

function rejectUnauthorized(c: Context, retryAfterSeconds?: number): Response {
  const headers: Record<string, string> = {};
  if (retryAfterSeconds && retryAfterSeconds > 0) headers["Retry-After"] = String(retryAfterSeconds);
  return c.json(
    { "subsonic-response": { status: "failed", error: { code: 40, message: "Unauthorized" }, version: "1.16.1", type: "MusicFlow" } },
    401,
    headers,
  );
}

export async function authMiddleware(c: Context, next: Next) {
  // 注意:IP 维度登录限流只在登录口(handleLogin)检查与计数;这里只对「用户名+口令」
  // 类凭据失败做账号维度限流(防绕过登录口爆破 Subsonic/Basic 口令),缺凭据 401 不计数。

  // 1) Bearer token:会话 JWT only(长期 API Key 已于 2027-01-01 整体移除;媒体票据
  //    typ=media 不得当作会话凭据用在请求头/cookie 上)。
  const authHeader = c.req.header("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    const token = authHeader.substring(7);
    const payload = verifyJwt(token);
    if (payload && (payload.typ === undefined || payload.typ === "session")) {
      const user = await resolveUserFromPayload(payload);
      if (user) return authSuccess(c, user, "bearer", next);
    }
  }

  // 2) mf_token cookie(HttpOnly,登录接口下发):仅按路径/方法规则放行(见 isCookieAuthAllowed)。
  const cookieBlockedByCsrf = !!getCookieValue(c, AUTH_COOKIE_NAME) && !isCookieAuthAllowed(c);
  if (!cookieBlockedByCsrf) {
    const cookieToken = getCookieValue(c, AUTH_COOKIE_NAME);
    if (cookieToken) {
      const payload = verifyJwt(cookieToken);
      if (payload && (payload.typ === undefined || payload.typ === "session")) {
        const user = await resolveUserFromPayload(payload);
        if (user) return authSuccess(c, user, "cookie", next);
      }
    }
  }

  // 3) X-ND-Authorization: Bearer <会话 JWT>(兼容旧导航/集成)。
  const ndAuth = c.req.header("X-ND-Authorization");
  if (ndAuth?.startsWith("Bearer ")) {
    const payload = verifyJwt(ndAuth.substring(7));
    if (payload && (payload.typ === undefined || payload.typ === "session")) {
      const user = await resolveUserFromPayload(payload);
      if (user) return authSuccess(c, user, "nd-header", next);
    }
  }

  // Read OpenSubsonic auth params from query string OR form body (MA/libopensonic POSTs form data)
  const body = await c.req.parseBody().catch(() => ({})) as Record<string, string | File | undefined>;
  const q = c.req.queries();
  const getParam = (name: string): string | undefined => {
    return c.req.query(name) || (typeof body[name] === "string" ? body[name] as string : undefined) || (q[name]?.[0]);
  };
  const u = getParam("u");
  const t = getParam("t");
  const s = getParam("s");
  const p = getParam("p");
  if (u) {
    const accountBlock = checkAccountBlocked(u);
    if (accountBlock.blocked) {
      log.warn("认证限流命中(账号)", { path: c.req.path, user: u, retryAfterSeconds: accountBlock.retryAfterSeconds });
      return rejectUnauthorized(c, accountBlock.retryAfterSeconds);
    }
  }
  let passwordAuthFailedUser: string | null = null;
  if (u && t && s) {
    const user = await authenticateOpenSubsonic(u, t, s);
    if (user) return authSuccess(c, user, "subsonic", next);
    passwordAuthFailedUser = u;
  }
  if (u && p) {
    const user = await authenticateLegacy(u, p);
    if (user) return authSuccess(c, user, "legacy", next);
    passwordAuthFailedUser = u;
  }

  // HTTP Basic (RFC 7617): `Authorization: Basic base64(user:pass)`。
  let basicUsername: string | null = null;
  if (authHeader?.startsWith("Basic ")) {
    let decoded = "";
    try {
      decoded = Buffer.from(authHeader.substring(6), "base64").toString("utf8");
    } catch {
      // 不是合法 base64 ⇒ 当作没带,继续走后面的分支
    }
    const sep = decoded.indexOf(":");
    if (sep > 0) {
      basicUsername = decoded.slice(0, sep);
      const accountBlock = checkAccountBlocked(basicUsername);
      if (accountBlock.blocked) return rejectUnauthorized(c, accountBlock.retryAfterSeconds);
      const user = await authenticateLegacy(basicUsername, decoded.slice(sep + 1));
      if (user) return authSuccess(c, user, "basic", next);
      passwordAuthFailedUser = basicUsername;
    }
  }

  // 4) token via query param(播放器 / HA media_source 只能把凭据带在 URL 里)。
  //    - 会话 JWT(typ 缺省/session):任意受保护路径可用(兼容既有播放器 URL);
  //    - 媒体票据(typ=media,1h):只允许只读媒体端点(isMediaTicketPath)。
  const tokenParam = getParam("token");
  if (tokenParam) {
    const payload = verifyJwt(tokenParam);
    if (payload) {
      if (payload.typ === "media") {
        if (isMediaTicketPath(c.req.path)) {
          const user = await resolveUserFromPayload(payload);
          if (user) return authSuccess(c, user, "media-ticket", next);
        }
      } else if (payload.typ === undefined || payload.typ === "session") {
        const user = await resolveUserFromPayload(payload);
        if (user) return authSuccess(c, user, "query-token", next);
      }
    }
  }

  // D26:落一条**可诊断**的现场,密钥/口令一律不落日志。
  // 仅「用户名+口令凭据错误」计入账号维度限流;缺凭据/失效 JWT 的 401 不计数(见上)。
  if (passwordAuthFailedUser) recordAccountFailure(passwordAuthFailedUser);
  log.warn("认证失败", credentialsProfile(c, getParam));
  return rejectUnauthorized(c);
}

/**
 * 401 现场画像(脱敏):只回答「这次请求带了哪种凭据」,不记录任何密钥/口令原文。
 * `scheme` 能直接区分「客户端走了 Basic」与「客户端走了 Bearer/无」——
 * 这正是 HA 集成 401 时最需要知道的第一件事。
 */
export function credentialsProfile(c: Context, getParam: (name: string) => string | undefined) {
  const auth = c.req.header("authorization");
  return {
    scheme: auth ? (auth.split(" ")[0]?.toLowerCase() ?? "none") : "none",
    // 长期 API Key 已移除;仅保留「请求是否还带 X-API-Key」供 401 排查旧客户端,不再参与鉴权。
    apiKeyHeader: !!c.req.header("x-api-key"),
    queryToken: !!getParam("token"),
    subsonicUser: getParam("u") ?? null,
    hasSubsonicToken: !!getParam("t"),
    hasSubsonicSalt: !!getParam("s"),
    hasSubsonicPassword: !!getParam("p"),
    path: c.req.path,
  };
}

/** 按 JWT 载荷解析用户:校验 isActive + tokenVersion(改密/重置后 tv 递增 → 旧 token 失效)。 */
async function resolveUserFromPayload(payload: any): Promise<AuthUser | null> {
  if (!payload || typeof payload !== "object") return null;
  const uid = payload.uid || payload.sub;
  if (typeof uid !== "string" || !uid) return null;
  const rec = getAuthRecord(uid);
  if (!rec || !rec.isActive) return null;
  const tv = typeof payload.tv === "number" ? payload.tv : 0;
  if (tv !== (rec.tokenVersion ?? 0)) return null;
  return rec.user;
}

function getAuthRecord(id: string): { user: AuthUser; isActive: boolean; tokenVersion: number; at: number } | null {
  const now = Date.now();
  const cached = userCache.get(id);
  if (cached && now - cached.at < USER_CACHE_TTL_MS) return cached;
  const result = db.select().from(users).where(eq(users.id, id)).get() as any;
  if (!result) return null;
  const tv = Number(result.tokenVersion ?? 0) || 0;
  const entry = {
    user: {
      id: result.id,
      username: result.username,
      isAdmin: !!result.isAdmin,
      mustChangePassword: !!result.mustChangePassword,
      tokenVersion: tv,
    },
    isActive: !!result.isActive,
    tokenVersion: tv,
    at: now,
  };
  userCache.set(id, entry);
  return entry;
}

// OpenSubsonic standard: token = md5(plaintext_password + clientSalt)
async function authenticateOpenSubsonic(username: string, token: string, salt: string): Promise<AuthUser | null> {
  const result = db.select().from(users).where(eq(users.username, username)).get() as any;
  if (!result || !result.isActive) return null;
  const authUser = buildAuthUser(result);
  // Verify against the decrypted plaintext password (stored encrypted, like Navidrome)
  const plain = decryptPassword(result.passEnc);
  if (plain) {
    if (safeEqual(md5(plain + salt), token)) return authUser;
  }
  // 仅保留旧式双重 MD5 客户端回退(t = md5(md5(plain)+salt))。
  // 旧 valid1(md5(存储的 password 哈希 + salt))已于 2027-01-01 删除:它等价于
  // pass-the-hash —— 登录响应曾下发 md5(password+subsonicSalt) 使该哈希可被直接重放。
  const valid2 = safeEqual(md5(md5(result.password) + salt), token);
  if (valid2) return authUser;
  return null;
}

// Legacy: p = plaintext or enc:hex(password)
async function authenticateLegacy(username: string, p: string): Promise<AuthUser | null> {
  const result = db.select().from(users).where(eq(users.username, username)).get() as any;
  if (!result || !result.isActive) return null;
  let pass = p;
  if (pass.startsWith("enc:")) {
    try { pass = Buffer.from(pass.slice(4), "hex").toString("utf8"); } catch { return null; }
  }
  const plain = decryptPassword(result.passEnc);
  if (plain && safeEqual(plain, pass)) return buildAuthUser(result);
  if (safeEqual(result.password || "", md5(pass + result.subsonicSalt))) return buildAuthUser(result);
  return null;
}

function buildAuthUser(row: any): AuthUser {
  return {
    id: row.id,
    username: row.username,
    isAdmin: !!row.isAdmin,
    mustChangePassword: !!row.mustChangePassword,
    tokenVersion: Number(row.tokenVersion ?? 0) || 0,
  };
}

export async function adminMiddleware(c: Context, next: Next) {
  const user = c.get("user");
  if (!user?.isAdmin) {
    return c.json({ "subsonic-response": { status: "failed", error: { code: 50, message: "Admin required" }, version: "1.16.1", type: "MusicFlow" } }, 403);
  }
  return next();
}
