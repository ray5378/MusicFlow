// ==================== MA sidecar 配置 ====================
//
// 配置只来自 Web 插件页（内置插件 id `ma-renderer`）：
//   plugins 表 → configStore.refreshMaConfig() → applyMaConfig(raw) → 本文件内存缓存。
//
// 本文件**不读环境变量、不读数据库、不连网络**：`loadMaConfig()` / `isMaBackend()`
// 是同步热路径（组、看门狗、播放器工厂等约 20 处调用），每次查库会把热路径拖垮，
// 因此只返回内存缓存；缓存由启动装配层与插件保存路由显式刷新。
import type { MaConfig, MaControlMode, TransportBackendMode } from "./types.js";

const DEFAULTS = {
  url: "http://127.0.0.1:8095",
  token: "",
  control: "on" as MaControlMode,
  apiMin: "",
  apiMax: "",
  connectTimeoutMs: 10_000,
  commandTimeoutMs: 30_000,
  reconnectMs: 2_000,
};

function readString(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

function readEnum<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  const v = readString(raw).toLowerCase();
  return (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

function readPositiveInt(raw: unknown, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** 插件页 switch 值归一：真布尔 / 字符串 / 数字都兼容；缺省 false。 */
function readBool(raw: unknown, fallback = false): boolean {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw !== 0;
  if (typeof raw === "string") {
    return ["1", "true", "on", "yes"].includes(raw.trim().toLowerCase());
  }
  return fallback;
}

function readAllowlist(raw: unknown): readonly string[] {
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof raw !== "string" || !raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 把插件页保存的 config（任意 JSON）归一成稳定的 MaConfig。
 *
 *  判定口径：baseUrl 与 token 都非空、且控制模式不是 off，才算「已配置 MA」；
 *  此时 backend = "ma"，否则为 "none"（没有渲染后端：不启动任何 MA 运行时，
 *  播放器页保持为空，由插件页提示用户去配置）。v5.1.1 起 native 已整树删除，
 *  "none" 是终点态而不是降级态 —— 不得在此分支恢复 MF 自建出流。 */
export function normalizeMaConfig(raw: unknown): MaConfig {
  const source = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const baseUrl = readString(source.baseUrl);
  const token = readString(source.token);
  const control = readEnum(source.control, ["off", "observe", "on"], DEFAULTS.control);
  const configured = baseUrl.length > 0 && token.length > 0 && control !== "off";
  return {
    backend: (configured ? "ma" : "none") as TransportBackendMode,
    url: baseUrl || DEFAULTS.url,
    token,
    control,
    allowlist: readAllowlist(source.allowlist),
    apiMin: DEFAULTS.apiMin,
    apiMax: DEFAULTS.apiMax,
    connectTimeoutMs: readPositiveInt(source.connectTimeoutMs, DEFAULTS.connectTimeoutMs),
    commandTimeoutMs: readPositiveInt(source.commandTimeoutMs, DEFAULTS.commandTimeoutMs),
    reconnectMs: readPositiveInt(source.reconnectMs, DEFAULTS.reconnectMs),
    // A 方案：显式指定承载 MF 歌曲的 MA 侧 opensubsonic 实例（空 = 自动匹配）。
    opensubsonicProvider: readString(source.opensubsonicProvider),
    // 自动建源时写入 MA 的 MF 地址（空 = http://127.0.0.1:46400）。
    mfSourceUrl: readString(source.mfSourceUrl),
    // 同步/导入开关：MA 默认全 true，这里默认全 false（不勾选）。
    librarySync: {
      artists: readBool(source.library_sync_artists),
      albums: readBool(source.library_sync_albums),
      tracks: readBool(source.library_sync_tracks),
      playlists: readBool(source.library_sync_playlists),
      podcasts: readBool(source.library_sync_podcasts),
      radios: readBool(source.library_sync_radios),
      back: readBool(source.library_sync_back),
    },
  };
}

let current: MaConfig = normalizeMaConfig({});

/** 覆盖内存缓存（启动装配层 / 插件保存路由调用）。 */
export function applyMaConfig(raw: unknown): MaConfig {
  current = normalizeMaConfig(raw);
  return current;
}

/** 读当前生效配置（纯内存，可在任意同步热路径调用）。 */
export function loadMaConfig(): MaConfig {
  return current;
}

/** 是否启用 MA 后端（已配置且控制模式非 off）。 */
export function isMaBackend(): boolean {
  return current.backend === "ma";
}
