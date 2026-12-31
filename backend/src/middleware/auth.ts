import { Context, Next } from "hono";
import jwt from "jsonwebtoken";
import md5 from "md5";
import { db } from "../db/index.js";
import { users } from "../db/schema.js";
import { eq } from "drizzle-orm";
import { decryptPassword } from "../db/index.js";
import { getJwtSecret } from "../utils/env.js";
import { createLogger } from "../utils/logger.js";

export const log = createLogger("auth");
// 细粒度权限判定中间件与判定函数,集中放在 services/access.ts,这里只做转发
// (路由层既有的 `import { adminMiddleware } from middleware/auth` 习惯不变)。
export { permMiddleware, rendererGrantParamMiddleware, hasPerm, canUseRenderer, canControlPeer, peerToDeviceKey, filterPeersByAccess } from "../services/access.js";

export interface AuthUser {
  id: string;
  username: string;
  isAdmin: boolean;
}

declare module "hono" {
  interface ContextVariableMap {
    user: AuthUser;
    mergedParams?: Record<string, any>;
  }
}

// ==================== 鉴权缓存(避免每请求查库) ====================
// 用户缓存: userId → AuthUser + isActive,短 TTL(60s),替代 JWT 每请求查库。
// 失效: 用户管理写操作后调用 invalidateAuthCaches()(见 api/index.ts 各端点)。
const USER_CACHE_TTL_MS = 60_000;
const userCache = new Map<string, { user: AuthUser; isActive: boolean; at: number }>();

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
function authSuccess(c: Context, user: AuthUser, next: Next): Promise<void> | void {
  c.set("user", user);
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

export async function authMiddleware(c: Context, next: Next) {
  // Bearer token: JWT only. 长期 API Key(X-API-Key 头、Bearer / ?token= 里的
  // apiKey 回落)已于 2027-01-01 整体移除 —— Web、HA 集成/卡片、Flutter 客户端
  // 均已改用用户名+密码登录换取 JWT。
  const authHeader = c.req.header("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    const token = authHeader.substring(7);
    let user: AuthUser | null = null;
    try {
      const payload = jwt.verify(token, getJwtSecret()) as any;
      user = await getUserById(payload.uid || payload.sub);
    } catch {
      // Not a valid JWT.
    }
    if (user) { return authSuccess(c, user, next); }
  }

  // mf_token cookie:封面等 <img> 请求无法自带 Authorization 头,登录后前端把 JWT
  // 同步到该 cookie(2026-11-09)。这样封面 URL 可以不带 token —— URL 保持稳定,
  // 浏览器缓存可跨会话复用。纯增量来源:没有该 cookie 时行为与之前完全一致。
  const cookieToken = (c.req.header("cookie") || "").match(/(?:^|;\s*)mf_token=([^;]+)/)?.[1];
  if (cookieToken) {
    let user: AuthUser | null = null;
    try {
      const payload = jwt.verify(decodeURIComponent(cookieToken), getJwtSecret()) as any;
      user = await getUserById(payload.uid || payload.sub);
    } catch {}
    if (user) { return authSuccess(c, user, next); }
  }

  const ndAuth = c.req.header("X-ND-Authorization");
  if (ndAuth?.startsWith("Bearer ")) {
    const token = ndAuth.substring(7);
    let user: AuthUser | null = null;
    try {
      const payload = jwt.verify(token, getJwtSecret()) as any;
      user = await getUserById(payload.uid || payload.sub);
    } catch {}
    if (user) { return authSuccess(c, user, next); }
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
  if (u && t && s) {
    const user = await authenticateOpenSubsonic(u, t, s);
    if (user) { return authSuccess(c, user, next); }
  }
  if (u && p) {
    const user = await authenticateLegacy(u, p);
    if (user) { return authSuccess(c, user, next); }
  }

  // HTTP Basic (RFC 7617): `Authorization: Basic base64(user:pass)`。
  // 此前**完全不解析** Basic —— 老牌 Subsonic 客户端、curl、以及部分 Home Assistant
  // 集成默认就走这一条,拿到的永远是 401(而且日志只印「认证失败,请检查账号密码」,
  // 看不出是哪种凭据没被认,排查成本极高)。
  // 位置放在最后:它只是补上这条缺口,既有六条凭据分支的优先级一字不动。
  if (authHeader?.startsWith("Basic ")) {
    let decoded = "";
    try {
      decoded = Buffer.from(authHeader.substring(6), "base64").toString("utf8");
    } catch {
      // 不是合法 base64 ⇒ 当作没带,继续走后面的分支
    }
    // 只按**第一个**冒号切分:密码本身可能带 `:`(如 `enc:...` 或用户自己设的复杂口令),
    // 用 `split(":")` 会把密码截掉后半截,那种口令永远认证不过。
    const sep = decoded.indexOf(":");
    if (sep > 0) {
      const user = await authenticateLegacy(decoded.slice(0, sep), decoded.slice(sep + 1));
      if (user) { return authSuccess(c, user, next); }
    }
  }

  // token via query param (for audio streaming). Accepts a JWT only — same
  // contract as the WebSocket upgrade (?token=<jwt>). Needed because播放器/
  // HA media_source 只能把凭据带在 URL 里(不能加请求头)。
  const tokenParam = getParam("token");
  if (tokenParam) {
    try {
      const payload = jwt.verify(tokenParam, getJwtSecret()) as any;
      const user = await getUserById(payload.uid || payload.sub);
      if (user) { return authSuccess(c, user, next); }
    } catch {}
  }

  // D26:落一条**可诊断**的现场,密钥/口令一律不落日志。
  // 此前这里只有一句固定中文提示「认证失败,请检查账号密码」,线上根本分不清是
  // 「客户端用的是 Basic 而后端不认」「key 在服务端被重置过」「压根没带凭据」
  // 「用户被停用」中的哪一种 —— 实际排查要靠抓包 + 翻库,成本极高。
  log.warn("认证失败", credentialsProfile(c, getParam));
  return c.json({ "subsonic-response": { status: "failed", error: { code: 40, message: "Unauthorized" }, version: "1.16.1", type: "MusicFlow" } }, 401);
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

async function getUserById(id: string): Promise<AuthUser | null> {
  const now = Date.now();
  const cached = userCache.get(id);
  if (cached && now - cached.at < USER_CACHE_TTL_MS) {
    return cached.isActive ? cached.user : null;
  }
  const result = db.select().from(users).where(eq(users.id, id)).get();
  if (!result) return null;
  const entry = {
    user: { id: result.id, username: result.username, isAdmin: !!result.isAdmin },
    isActive: !!result.isActive,
    at: now,
  };
  userCache.set(id, entry);
  return entry.isActive ? entry.user : null;
}

// OpenSubsonic standard: token = md5(plaintext_password + clientSalt)
async function authenticateOpenSubsonic(username: string, token: string, salt: string): Promise<AuthUser | null> {
  const result = db.select().from(users).where(eq(users.username, username)).get();
  if (!result || !result.isActive) return null;
  // Verify against the decrypted plaintext password (stored encrypted, like Navidrome)
  const plain = decryptPassword(result.passEnc);
  if (plain) {
    if (md5(plain + salt) === token) return { id: result.id, username: result.username, isAdmin: !!result.isAdmin };
  }
  // Fallbacks for users created before pass_enc existed
  const valid1 = md5(result.password + salt) === token;
  const valid2 = md5(md5(result.password) + salt) === token;
  if (valid1 || valid2) return { id: result.id, username: result.username, isAdmin: !!result.isAdmin };
  return null;
}

// Legacy: p = plaintext or enc:hex(password)
async function authenticateLegacy(username: string, p: string): Promise<AuthUser | null> {
  const result = db.select().from(users).where(eq(users.username, username)).get();
  if (!result || !result.isActive) return null;
  let pass = p;
  if (pass.startsWith("enc:")) {
    try { pass = Buffer.from(pass.slice(4), "hex").toString("utf8"); } catch { return null; }
  }
  const plain = decryptPassword(result.passEnc);
  if (plain && plain === pass) return { id: result.id, username: result.username, isAdmin: !!result.isAdmin };
  if (result.password === md5(pass + result.subsonicSalt)) return { id: result.id, username: result.username, isAdmin: !!result.isAdmin };
  return null;
}

export async function adminMiddleware(c: Context, next: Next) {
  const user = c.get("user");
  if (!user?.isAdmin) {
    return c.json({ "subsonic-response": { status: "failed", error: { code: 50, message: "Admin required" }, version: "1.16.1", type: "MusicFlow" } }, 403);
  }
  return next();
}
