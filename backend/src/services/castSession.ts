// 投屏用的免鉴权出流 token 表（内存，进程级）。
//
// 历史：这份表原本长在 services/dlna/control.ts 里，与 DLNA 的 SOAP 传输混在一处。
// 但它与协议无关 —— 只做「songId + deviceId → 短期 token」的映射，出流端点
// `/rest/dlna/stream/:token` 靠它把 token 还原成歌曲。DLNA / Sendspin / 客户端投屏
// 三条链共用同一份表，故 2026-12-10 随 native DLNA 子树退役一起搬到这里。
//
// 语义保持原样：
//  - 同一 (songId, deviceId) 复用同一 token（PlaybackTracker 把「uri 变」判成换歌，
//    同歌重投若换 token 会被误判成 native gapless 换歌 → 自动 advance 切下一首）；
//  - TTL 6 小时，过期即失效；表超过 50 条时顺带清扫过期项。

import { randomBytes } from "node:crypto";

export interface CastSession {
  token: string;
  songId: string;
  deviceId: string;
  createdAt: number;
  expiresAt: number;
}

const sessions = new Map<string, CastSession>();
const SESSION_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

export function createCastSession(songId: string, deviceId: string, baseUrl: string): { token: string; streamUrl: string; expiresAt: number } {
  const now = Date.now();
  for (const s of sessions.values()) {
    if (s.songId === songId && s.deviceId === deviceId && s.expiresAt > now) {
      s.expiresAt = now + SESSION_TTL_MS;
      return { token: s.token, streamUrl: `${baseUrl}/rest/dlna/stream/${s.token}`, expiresAt: s.expiresAt };
    }
  }
  const token = randomBytes(16).toString("hex");
  const expiresAt = now + SESSION_TTL_MS;
  sessions.set(token, { token, songId, deviceId, createdAt: now, expiresAt });
  // Clean expired sessions opportunistically.
  if (sessions.size > 50) {
    for (const [k, v] of sessions) if (v.expiresAt < now) sessions.delete(k);
  }
  return { token, streamUrl: `${baseUrl}/rest/dlna/stream/${token}`, expiresAt };
}

export function resolveCastToken(token: string): string | null {
  return resolveCastSession(token)?.songId ?? null;
}

/**
 * cast token 的完整会话（P3-5）：出流路由需要 `deviceId` 才能拿到该设备的**权威队列**
 * —— 队列连续拼接（flow mode）就是"从当前首往后接着拼"，没有 deviceId 就无从取后续曲目。
 * 与 `resolveCastToken` 同一份会话表，只是多带一个字段。
 */
export function resolveCastSession(token: string): { songId: string; deviceId: string } | null {
  const s = sessions.get(token);
  if (!s || s.expiresAt < Date.now()) {
    if (s) sessions.delete(token);
    return null;
  }
  return { songId: s.songId, deviceId: s.deviceId };
}
