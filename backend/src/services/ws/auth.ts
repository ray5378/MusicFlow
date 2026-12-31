// WebSocket auth helper.
//
// auth.ts's authMiddleware is Hono-bound and can't run on a raw http.Server
// upgrade request, so this mirrors its JWT-only logic for the WS handshake.
// 长期 API Key(明文比对 users.api_key)已于 2027-01-01 移除,握手只认 JWT。
// 2027-01-01 安全加固:
//   - 校验收敛到 utils/auth.ts 的 verifyJwt(固定 HS256 + issuer);
//   - 校验 users.token_version(改密/重置后旧 token 立即失效);
//   - 浏览器 WebSocket API 无法自定义请求头:除 `?token=<jwt>` 外,也接受
//     同源 HttpOnly 会话 cookie `mf_token`(浏览器自动随升级请求携带)。
import { db } from "../../db/index.js";
import { users } from "../../db/schema.js";
import { eq } from "drizzle-orm";
import { verifyJwt } from "../../utils/auth.js";

export interface WsUser {
  id: string;
  username: string;
  isAdmin: boolean;
}

/** Validate a WS handshake token (JWT only). */
export function authenticateWsToken(token: string): WsUser | null {
  if (!token) return null;
  const payload = verifyJwt(token);
  if (!payload) return null;
  // 媒体票据(typ=media)不能当会话凭据用于 WS;旧签发的无 typ token 视为会话。
  if (payload.typ !== undefined && payload.typ !== "session") return null;
  const tv = typeof payload.tv === "number" ? payload.tv : 0;
  return getUserById(payload.uid || payload.sub, tv);
}

function getUserById(id: string, tokenVersion = 0): WsUser | null {
  if (!id) return null;
  const row = db.select().from(users).where(eq(users.id, id)).get() as any;
  if (!row || !row.isActive) return null;
  if ((Number(row.tokenVersion ?? 0) || 0) !== tokenVersion) return null;
  return { id: row.id, username: row.username, isAdmin: !!row.isAdmin };
}
