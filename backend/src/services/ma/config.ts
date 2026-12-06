// ==================== MA sidecar 配置 ====================
//
// 只负责把环境变量解析成稳定配置；不读数据库、不连网络。
// `native` 是默认值，保证没有 MA 的部署行为与 v4.18.24 完全一致。
import type { MaConfig, MaControlMode, TransportBackendMode } from "./types.js";

const DEFAULTS = {
  backend: "native" as TransportBackendMode,
  url: "http://127.0.0.1:8095",
  token: "",
  control: "on" as MaControlMode,
  apiMin: "",
  apiMax: "",
  connectTimeoutMs: 10_000,
  commandTimeoutMs: 30_000,
  reconnectMs: 2_000,
  // MA Sendspin provider 默认端口；`ma` 模式下由 MusicFlow 代发 `_sendspin-server._tcp`。
  sendspinPort: 8927,
};

function readEnum<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  fallback: T,
): T {
  const v = (raw ?? "").trim().toLowerCase();
  return (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

function readPositiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function readAllowlist(raw: string | undefined): readonly string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 从环境变量解析 MA 配置；传参便于测试，不依赖全局 process.env。 */
export function loadMaConfig(env: NodeJS.ProcessEnv = process.env): MaConfig {
  return {
    backend: readEnum(env.MF_TRANSPORT_BACKEND, ["native", "ma"], DEFAULTS.backend),
    url: (env.MF_MA_URL || DEFAULTS.url).trim(),
    token: env.MF_MA_TOKEN ?? DEFAULTS.token,
    control: readEnum(env.MF_MA_CONTROL, ["off", "observe", "on"], DEFAULTS.control),
    allowlist: readAllowlist(env.MF_DEVICE_ALLOWLIST),
    apiMin: (env.MF_MA_API_MIN || DEFAULTS.apiMin).trim(),
    apiMax: (env.MF_MA_API_MAX || DEFAULTS.apiMax).trim(),
    connectTimeoutMs: readPositiveInt(env.MF_MA_CONNECT_TIMEOUT_MS, DEFAULTS.connectTimeoutMs),
    commandTimeoutMs: readPositiveInt(env.MF_MA_COMMAND_TIMEOUT_MS, DEFAULTS.commandTimeoutMs),
    reconnectMs: readPositiveInt(env.MF_MA_RECONNECT_MS, DEFAULTS.reconnectMs),
    sendspinPort: readPositiveInt(env.MF_MA_SENDSPIN_PORT, DEFAULTS.sendspinPort),
  };
}

/** 是否启用 MA 后端（T2 之后用于启动装配；T1 只提供判定）。 */
export function isMaBackend(env: NodeJS.ProcessEnv = process.env): boolean {
  return loadMaConfig(env).backend === "ma";
}
