// WebSocket auth helper.
//
// auth.ts's authMiddleware is Hono-bound and can't run on a raw http.Server
// upgrade request, so this mirrors its JWT-only logic for the WS handshake.
// 长期 API Key(明文比对 users.api_key)已于 2027-01-01 移除,握手只认 JWT。
import jwt from "jsonwebtoken";
import { db } from "../../db/index.js";
import { users } from "../../db/schema.js";
import { eq } from "drizzle-orm";
import { getJwtSecret } from "../../utils/env.js";

export interface WsUser {
  id: string;
  username: string;
  isAdmin: boolean;
}

/** Validate a WS handshake token (JWT only). */
export function authenticateWsToken(token: string): WsUser | null {
  if (!token) return null;
  try {
    const payload = jwt.verify(token, getJwtSecret()) as any;
    return getUserById(payload.uid || payload.sub);
  } catch {
    // Not a valid JWT — reject (no long-lived API-key fallback).
    return null;
  }
}

function getUserById(id: string): WsUser | null {
  if (!id) return null;
  const row = db.select().from(users).where(eq(users.id, id)).get();
  if (!row || !row.isActive) return null;
  return { id: row.id, username: row.username, isAdmin: !!row.isAdmin };
}
