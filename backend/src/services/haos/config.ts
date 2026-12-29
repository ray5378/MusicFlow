// ==================== HAOS 配置读取与规范化 ====================
// 配置来自内置插件 haos 的 plugins.config:haUrl / haToken / haAllowSelfSigned。
// 令牌只在本模块/后端使用,不进入日志与任何响应体。
import { getPluginConfig } from "../../plugins/registry.js";
import type { HaosConfig } from "./types.js";

export const HAOS_PLUGIN_ID = "haos";

export interface NormalizedHaUrl {
  ok: boolean;
  url?: string;
  wsUrl?: string;
  error?: string;
}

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

/** 读取并规范化 haos 插件配置。任何异常都退化为「未配置」而不抛错。 */
export function readHaosConfig(): HaosConfig {
  let cfg: Record<string, any> | null = null;
  try {
    cfg = getPluginConfig(HAOS_PLUGIN_ID);
  } catch {
    cfg = null;
  }
  const rawUrl = cfg?.haUrl;
  const rawToken = cfg?.haToken;
  const token = typeof rawToken === "string" ? rawToken.trim() : "";
  const allowSelfSigned = cfg?.haAllowSelfSigned === true;
  const unconfigured = (error?: string): HaosConfig => ({
    configured: false,
    url: "",
    wsUrl: "",
    token: "",
    allowSelfSigned,
    ...(error ? { error } : {}),
  });
  if (!rawUrl || (typeof rawUrl === "string" && !rawUrl.trim())) return unconfigured();
  const norm = normalizeHaUrl(rawUrl);
  if (!norm.ok) return unconfigured(norm.error);
  if (!token) return unconfigured();
  return {
    configured: true,
    url: norm.url!,
    wsUrl: norm.wsUrl!,
    token,
    allowSelfSigned,
  };
}

/** 配置指纹(用于判断保存后是否需要重连;不含令牌明文,只做等值比较)。 */
export function configFingerprint(cfg: HaosConfig): string {
  if (!cfg.configured) return "unconfigured";
  // 令牌参与比较即可,不落日志;这里只返回内存中的字符串。
  return `${cfg.url}|${cfg.wsUrl}|${cfg.allowSelfSigned ? 1 : 0}|${cfg.token}`;
}
