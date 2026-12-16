// ==================== Plugin Host context (`host.*`) ====================
//
// The controlled surface a plugin receives instead of reaching into backend
// internals. This mirrors songloft's `songloft.*` SDK: a plugin NEVER imports
// core modules — it only calls what the host hands it.
//
// 运行时边界(2026-12 起):外置插件运行在 QuickJS/WASM 沙箱中(无 Node 能力),
// `host.*` 由 sandbox.ts 注入并按权限在调用点强制校验。本文件定义 in-process
// 基础 host(createPluginHost,供内置 twist/ scrobbler 等实现复用);外置插件的
// 完整 host 面(含 songs/playlists/fallback/sources/plugin/crypto/fs/command/
// net/ws/jsenv/notify)以 sandbox.ts 的 `SandboxHostEnv` 为类型真相源,文档见
// docs/PLUGIN_DEV.md §6。
//
// 完整 `host.*` 命名空间:
//   host.log(...)            namespaced logging (perm: log)
//   host.config              the plugin's current stored config
//   host.version             running app version
//   host.storage             scoped JSON KV (perm: storage)
//   host.http(input, init)   fetch (perm: net)
//   host.comm                inter-plugin messaging (perm: inter-plugin)
//   host.notify              plugin_notices upsert/clear (perm: notify)
//   host.songs               read-only library queries (perm: songs:read)
//   host.playlists           controlled playlist writes (perm: playlists:read/write)
//   host.sources             online source completion (perm: songs:write)
//   host.plugin              host url / network addresses (no perm)
//   host.crypto              md5/sha/aes/rsa/base64 helpers (perm: crypto)
//   host.fallback            soft-empty result helper (no perm)
//   host.fs                  plugin files/ dir (perm: fs, symlink-safe)
//   host.command             exec/spawn control (perm: command)
//   host.net                 raw UDP/TCP sockets (perm: net)
//   host.ws                  WebSocket client (perm: websocket)
//   host.jsenv               nested QuickJS sub-environments (perm: jsenv)

import type { PluginManifest } from "./types.js";
import { makeScopedStorage, type PluginStorage } from "./storage.js";
import { createComm, type CommTarget } from "./comm.js";
import { upsertPluginNotice, clearPluginNotice, type PluginNoticeInput } from "./notices.js";
import { proxyFetch } from "../services/proxy.js";
import { createLogger } from "../utils/logger.js";

/** 内置 in-process 插件的基础 host 面(createPluginHost 构造)。
 *  外置沙箱插件的扩展 host 面(host.songs/playlists/fs/command/net/ws/jsenv/crypto/
 *  fallback/sources/plugin)由 sandbox.ts 按权限注入,类型见 `SandboxHostEnv`。 */
export interface PluginHost {
  pluginId: string;
  version: string;
  permissions: string[];
  config: Record<string, any>;
  log: (...args: any[]) => void;
  storage: PluginStorage;
  http: (input: any, init?: any) => Promise<any>;
  comm: CommTarget;
  /** 用户可见提醒(权限 notify):同一 key 幂等更新,clear 删除。 */
  notify: {
    upsert(input: PluginNoticeInput): Promise<void>;
    clear(key: string): Promise<void>;
  };
}

/** All permissions MusicFlow understands. A plugin declaring an unknown
 *  permission at manifest-validation time is rejected. Prefix wildcards
 *  (`songs.*`) are allowed and match any `<ns>.<sub>` permission. */
export const KNOWN_PERMISSIONS: string[] = [
  "log",
  "storage",
  "net",
  "command",
  "fs",
  "fs:music",
  "fs:external",
  "websocket",
  "jsenv",
  "songs:read",
  "songs:write",
  "playlists:read",
  "playlists:write",
  "inter-plugin",
  "crypto",
  "notify",
];

/** Namespaces a plugin may wildcard with `<ns>.*` (e.g. `songs.*` grants both
 *  `songs:read` and `songs:write`). Derived from KNOWN_PERMISSIONS so the two
 *  never drift apart. */
const KNOWN_NAMESPACES = Array.from(
  new Set(KNOWN_PERMISSIONS.flatMap((p) => (p.includes(":") ? [p.split(":")[0]] : []))),
);

/** Validate a manifest's `permissions` array. Returns an error string, or null
 *  when valid. Pure. Missing/empty permissions is allowed (no capabilities
 *  that need gating). Accepts exact perms (`net`), namespace wildcards
 *  (`songs.*`) and the global grant (`*`). */
export function validatePermissions(perms: any): string | null {
  if (perms === undefined || perms === null) return null;
  if (!Array.isArray(perms)) return "permissions 必须是数组";
  for (const p of perms) {
    if (typeof p !== "string") return "permissions 含非字符串项";
    if (KNOWN_PERMISSIONS.includes(p)) continue;
    if (p === "*") continue; // global grant (trust decision — we are in-process)
    if (p.endsWith(".*") && KNOWN_NAMESPACES.includes(p.slice(0, -2))) continue;
    return `未知权限: ${p}`;
  }
  return null;
}

export function hasPermission(host: PluginHost, perm: string): boolean {
  if (host.permissions.includes(perm)) return true;
  const [ns] = perm.split(":");
  if (host.permissions.includes(`${ns}.*`)) return true;
  if (host.permissions.includes("*")) return true;
  return false;
}

export function requirePermission(host: PluginHost, perm: string): void {
  if (!hasPermission(host, perm)) {
    throw new Error(`插件 ${host.pluginId} 缺少权限: ${perm}`);
  }
}

/** Build a fresh host context for a plugin. Call this per-invocation (not
 *  cached) so `host.config` always reflects the latest stored config. */
export function createPluginHost(
  manifest: PluginManifest,
  config: Record<string, any>,
  appVersion: string,
): PluginHost {
  const permissions = manifest.permissions || [];
  const storage = makeScopedStorage(manifest.id);
  const pluginLog = createLogger(`PLUGIN:${manifest.id}`);
  const host: PluginHost = {
    pluginId: manifest.id,
    version: appVersion,
    permissions,
    config: config || {},
    log: (...args: any[]) => pluginLog.info(args.map((a) => String(a)).join(" ")),
    storage,
    http: async (input: any, init?: any) => {
      requirePermission(host, "net");
      // 走系统「网络代理」（启用时经 dispatcher 出网），未配置则直连：
      // 容器/受限网络里第三方 API（如 musicbrainz.org）常需代理才可达。
      return proxyFetch(input, init);
    },
    comm: createComm(manifest.id, permissions),
    notify: {
      async upsert(input: PluginNoticeInput) {
        requirePermission(host, "notify");
        upsertPluginNotice(manifest.id, input);
      },
      async clear(key: string) {
        requirePermission(host, "notify");
        clearPluginNotice(manifest.id, key);
      },
    },
  };
  return host;
}
