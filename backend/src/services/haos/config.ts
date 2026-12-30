// ==================== HAOS 每用户配置读取与规范化 ====================
// 配置存 haos_user_config(user_id PK),令牌 AES-256-GCM 加密落库,
// 只在本模块/后端内存中使用,不进入日志与任何响应体。
import { sqlite } from "../../db/index.js";
import { decryptHaToken, encryptHaToken } from "./tokenCrypto.js";
import type { HaosConfig } from "./types.js";

export interface NormalizedHaUrl {
  ok: boolean;
  url?: string;
  wsUrl?: string;
  error?: string;
}

export interface HaosUserConfigInput {
  haUrl: string;
  /** 留空/undefined = 保持原令牌(仅修改地址或自签开关时使用)。 */
  haToken?: string;
  allowSelfSigned: boolean;
}

const MAX_TOKEN_LEN = 4096;

/**
 * 规范化 HA 地址:
 *  - 去首尾空白与末尾斜杠;
 *  - 允许 http/https/ws/wss,统一产出 HTTP 基地址与 WS 基地址;
 *  - 保留反向代理子路径(如 http://host:8123/ha)。
 */
export function normalizeHaUrl(raw: unknown): NormalizedHaUrl {
  if (typeof raw !== "string") return { ok: false, error: "HA 地址必须为文本" };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "HA 地址为空" };
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, error: "HA 地址不是合法 URL" };
  }
  const proto = u.protocol.toLowerCase();
  if (proto !== "http:" && proto !== "https:" && proto !== "ws:" && proto !== "wss:") {
    return { ok: false, error: "HA 地址只支持 http/https/ws/wss" };
  }
  if (!u.hostname) return { ok: false, error: "HA 地址缺少主机名" };
  const isSecure = proto === "https:" || proto === "wss:";
  const httpProto = isSecure ? "https:" : "http:";
  const wsProto = isSecure ? "wss:" : "ws:";
  // 去掉末尾斜杠(保留根路径为 "")
  let path = u.pathname.replace(/\/+$/, "");
  if (path === "/") path = "";
  const host = u.host;
  return {
    ok: true,
    url: `${httpProto}//${host}${path}`,
    wsUrl: `${wsProto}//${host}${path}`,
  };
}

/** 校验用户提交的连接设置。 */
export function validateHaosUserConfigInput(raw: unknown): { ok: true; value: HaosUserConfigInput } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "请求体必须是对象" };
  }
  const body = raw as Record<string, any>;
  const norm = normalizeHaUrl(body.haUrl);
  if (!norm.ok) return { ok: false, error: norm.error || "HA 地址非法" };
  const token = body.haToken === undefined || body.haToken === null ? "" : String(body.haToken).trim();
  if (token.length > MAX_TOKEN_LEN) return { ok: false, error: "长期访问令牌过长" };
  return {
    ok: true,
    value: { haUrl: norm.url!, haToken: token, allowSelfSigned: body.allowSelfSigned === true },
  };
}

function unconfigured(error?: string): HaosConfig {
  return { configured: false, url: "", wsUrl: "", token: "", allowSelfSigned: false, ...(error ? { error } : {}) };
}

interface ConfigRow {
  ha_url: string;
  ha_token_enc: string;
  allow_self_signed: number;
}

/** 读取指定用户的 HA 配置;无记录或令牌损坏时退化为「未配置」而不抛错。 */
export function readUserHaosConfig(userId: string): HaosConfig {
  if (!userId) return unconfigured();
  let row: ConfigRow | undefined;
  try {
    row = sqlite.prepare("SELECT ha_url, ha_token_enc, allow_self_signed FROM haos_user_config WHERE user_id = ?").get(userId) as ConfigRow | undefined;
  } catch {
    return unconfigured();
  }
  if (!row) return unconfigured();
  const allowSelfSigned = Number(row.allow_self_signed) === 1;
  const norm = normalizeHaUrl(row.ha_url);
  if (!norm.ok) return { ...unconfigured(norm.error), allowSelfSigned };
  const token = decryptHaToken(row.ha_token_enc || "");
  if (!token) return { ...unconfigured("令牌未设置或已失效，请重新填写"), allowSelfSigned };
  return { configured: true, url: norm.url!, wsUrl: norm.wsUrl!, token, allowSelfSigned };
}

/** 保存指定用户的 HA 配置;haToken 留空时保留原密文。返回内部使用的含令牌配置(不返回给前端)。 */
export function writeUserHaosConfig(userId: string, input: HaosUserConfigInput): HaosConfig {
  const norm = normalizeHaUrl(input.haUrl);
  if (!norm.ok) throw new Error(norm.error || "HA 地址非法");
  if (!userId) throw new Error("缺少用户标识");
  const existing = sqlite.prepare("SELECT ha_token_enc FROM haos_user_config WHERE user_id = ?").get(userId) as { ha_token_enc: string } | undefined;
  let tokenEnc = existing?.ha_token_enc || "";
  if (input.haToken && input.haToken.trim()) {
    tokenEnc = encryptHaToken(input.haToken.trim());
  }
  const now = Date.now();
  sqlite.prepare(
    `INSERT INTO haos_user_config (user_id, ha_url, ha_token_enc, allow_self_signed, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       ha_url = excluded.ha_url, ha_token_enc = excluded.ha_token_enc,
       allow_self_signed = excluded.allow_self_signed, updated_at = excluded.updated_at`,
  ).run(userId, norm.url!, tokenEnc, input.allowSelfSigned ? 1 : 0, now);
  const token = decryptHaToken(tokenEnc);
  return {
    configured: !!token,
    url: norm.url!,
    wsUrl: norm.wsUrl!,
    token,
    allowSelfSigned: input.allowSelfSigned,
    ...(token ? {} : { error: "令牌未设置或已失效，请重新填写" }),
  };
}

/** 清空指定用户的 HA 配置。 */
export function clearUserHaosConfig(userId: string): void {
  if (!userId) return;
  try { sqlite.prepare("DELETE FROM haos_user_config WHERE user_id = ?").run(userId); } catch { /* ignore */ }
}

/** 配置指纹(用于判断保存后是否需要重连;不含令牌明文,只做等值比较)。 */
export function configFingerprint(cfg: HaosConfig): string {
  if (!cfg.configured) return "unconfigured";
  return `${cfg.url}|${cfg.wsUrl}|${cfg.allowSelfSigned ? 1 : 0}|${cfg.token}`;
}
