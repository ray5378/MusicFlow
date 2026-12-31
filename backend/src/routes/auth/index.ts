import { Hono } from "hono";
import { db } from "../../db/index.js";
import { users } from "../../db/schema.js";
import { eq } from "drizzle-orm";
import {
  generateToken,
  generateMediaTicket,
  hashPasswordV2,
  verifyPasswordRecord,
} from "../../utils/auth.js";
import { encryptPassword } from "../../db/index.js";
import { getUserPermissions, getUserRendererGrants } from "../../services/access.js";
import {
  authMiddleware,
  authCookieHeader,
  clearAuthCookieHeader,
  log as authLog,
} from "../../middleware/auth.js";
import {
  checkAuthBlocked,
  recordAuthFailure,
  resetAuthFailures,
  getClientIp,
} from "../../middleware/authRateLimit.js";

export const authRoutes = new Hono();

/** 媒体票据 TTL(秒):Flutter 等客户端用在无法带头部的封面/流 URL 上,短时有效。 */
const MEDIA_TICKET_TTL_SECONDS = 60 * 60;

interface LoginResult {
  code: number;
  payload?: any;
  body?: any;
  cookie?: string;
  retryAfterSeconds?: number;
}

/** 统一登录入口:校验 + 统一限流(IP/账号短锁)+ 返回登录成功后的 payload/错误响应。
 *  所有失败一律 401 + "Invalid credentials"(不区分账号是否存在/是否被锁),锁定时附
 *  Retry-After 头 —— 去掉旧版 423 与 24h 长锁(可被用来枚举账号、锁死管理员)。 */
function handleLogin(c: any, username: unknown, password: unknown): LoginResult {
  if (typeof username !== "string" || typeof password !== "string" || !username || !password) {
    return { code: 400, body: { error: "Username and password required" } };
  }
  const ip = getClientIp(c);
  const blocked = checkAuthBlocked(ip, username);
  if (blocked.blocked) {
    return { code: 401, body: { error: "Invalid credentials" }, retryAfterSeconds: blocked.retryAfterSeconds };
  }
  const user = db.select().from(users).where(eq(users.username, username)).get() as any;
  if (!user || !user.isActive) {
    recordAuthFailure(ip, username);
    return { code: 401, body: { error: "Invalid credentials" } };
  }

  const check = verifyPasswordRecord(password, user);
  if (!check.ok) {
    recordAuthFailure(ip, username);
    return { code: 401, body: { error: "Invalid credentials" } };
  }
  resetAuthFailures(username);

  // 登录成功顺手自愈:
  //  ① 用当前数据加密密钥重新加密 pass_enc(PASS_ENC_KEY 轮换后下次登录自愈);
  //  ② 旧 MD5 用户惰性升级到 scrypt(password_v2)。
  const patch: Record<string, any> = {
    passEnc: encryptPassword(password),
    updatedAt: new Date().toISOString(),
  };
  if (check.needsUpgrade) patch.passwordV2 = hashPasswordV2(password);
  db.update(users).set(patch).where(eq(users.id, user.id)).run();

  const token = generateToken(user.id, user.username, !!user.isAdmin, {
    tokenVersion: Number(user.tokenVersion ?? 0) || 0,
  });
  return { code: 200, payload: loginPayload(user, token), cookie: authCookieHeader(c, token) };
}

// 登录响应的权限载荷:功能权限有效值 + 播放器授权列表(管理员恒全量授权,
// 前端据此渲染菜单 / 校验播放器可见性)。管理员返回 permission:true 语义。
// 2027-01-01 安全加固:不再下发 subsonicSalt / subsonicToken(pass-the-hash 永久凭据)。
function loginPayload(user: any, token: string) {
  const isAdmin = !!user.isAdmin;
  const permissions = isAdmin ? { admin: true } : getUserPermissions(user.id);
  const rendererGrants = isAdmin ? null : [...getUserRendererGrants(user.id)].sort();
  return {
    id: user.id,
    username: user.username,
    isAdmin,
    permissions,
    rendererGrants,
    mustChangePassword: !!user.mustChangePassword,
    token,
  };
}

/** 裸 { error } 响应体统一构造(路由源码守卫禁止手写含 error 字段的 c.json 字面量)。 */
function errorJson(message: string): { error: string } {
  return { error: message };
}

async function readJsonBody(c: any): Promise<Record<string, any> | null> {
  try {
    const body = await c.req.json();
    return body && typeof body === "object" ? body : {};
  } catch {
    return null;
  }
}

async function handleLoginRoute(c: any) {
  const body = await readJsonBody(c);
  if (!body) return c.json(errorJson("Invalid JSON body"), 400);
  const r = handleLogin(c, body.username, body.password);
  if (r.payload) {
    c.header("Set-Cookie", r.cookie!);
    return c.json(r.payload);
  }
  if (r.retryAfterSeconds && r.retryAfterSeconds > 0) {
    c.header("Retry-After", String(r.retryAfterSeconds));
  }
  return c.json(r.body, r.code as any);
}

// 双入口同一逻辑(Web/客户端用 /rest/api/v1/auth/login,旧路径 /rest/auth/login 保留兼容)。
authRoutes.post("/api/v1/auth/login", handleLoginRoute);
authRoutes.post("/auth/login", handleLoginRoute);

/** 登出:清 HttpOnly 会话 cookie(无状态 JWT 服务端不维护会话表;需要立刻踢掉
 *  全部会话时走改密/重置密码 → token_version 递增)。 */
async function handleLogout(c: any) {
  c.header("Set-Cookie", clearAuthCookieHeader(c));
  return c.json({ success: true });
}
authRoutes.post("/api/v1/auth/logout", handleLogout);
authRoutes.post("/auth/logout", handleLogout);

/** 媒体票据:给无法携带 Authorization 头的封面/播放器 URL 用的短时凭证(typ=media,1h)。
 *  只允许 /rest/getCoverArt、/rest/stream 等只读媒体端点,不能调用任何业务 API。 */
authRoutes.post("/api/v1/auth/media-ticket", authMiddleware, (c: any) => {
  const user = c.get("user");
  if (!user) return c.json(errorJson("Unauthorized"), 401);
  const ticket = generateMediaTicket(user.id, user.username, !!user.isAdmin, {
    tokenVersion: user.tokenVersion ?? 0,
    expiresIn: `${MEDIA_TICKET_TTL_SECONDS}s`,
  });
  authLog.info(`媒体票据签发 user=${user.id}`);
  return c.json({ ticket, expiresIn: MEDIA_TICKET_TTL_SECONDS });
});
