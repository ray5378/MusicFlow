// ==================== Plugin Registry (runtime) ====================
//
// Single source of truth for which plugins are loaded. The core queries this
// registry by *capability* / *type* — never by a concrete plugin name. Plugins
// are registered at boot (built-ins) and, in Phase 3, from data/plugins/*.

// NOTE: this module must NOT import ./builtins.js. The built-in catalog pulls in
// the actual plugin implementations, and those implementations import *this*
// registry (capability lookups) — importing builtins here would close the cycle
// `registry -> builtins -> impl -> registry` and leave half-initialised ESM
// bindings at load time. Registration + DB seeding therefore live in builtins.ts.

import { sqlite } from "../db/index.js";
import type { PluginManifest, PluginType, PluginCapability, LyricSongInput } from "./types.js";
import { withScheduleFields, withBatchParallelField } from "../services/plugin/scheduleFields.js";
import { registerPipelineChannel, unregisterPipelineChannel } from "../services/audio/pipelineChannels.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("plugin-registry");

/** 渲染器插件的 init/unload 钩子(阶段 5.4)。未实现 = 零调用,异常只记日志。 */
function fireRendererPluginHook(manifest: PluginManifest, impl: any, hook: "init" | "unload"): void {
  if (manifest.type !== "renderer") return;
  const fn = impl?.[hook];
  if (typeof fn !== "function") return;
  try {
    Promise.resolve(fn.call(impl)).catch((e: any) => {
      log.warn(`${manifest.id} ${hook} failed`, { err: e?.message || e });
    });
  } catch (e: any) {
    log.warn(`${manifest.id} ${hook} threw synchronously`, { err: e?.message || e });
  }
}

export interface RegisteredPlugin {
  manifest: PluginManifest;
  impl: any;
}

const registry = new Map<string, RegisteredPlugin>();

/** Register a plugin (built-in or discovered). Safe to call multiple times.
 *
 *  这里是内置与外置(沙箱)插件注册的**唯一漏斗**:凡声明了歌单调度相关能力
 *  (SCHEDULED_CAPS)的插件,在此统一注入「参与每日定时同步 / 容器启动补拉」两个
 *  开关到 configSchema(幂等);凡参与批量任务队列(SCHEDULED_CAPS 能力或声明
 *  longRunning)的插件,统一注入「允许并行执行」开关(默认关,见 withBatchParallelField)。
 *  这样任何新增/第三方插件只要声明了对应能力,配置页就自动出现对应开关,无需逐个插件手写。 */
export function registerPlugin(manifest: PluginManifest, impl: any) {
  const normalized = withBatchParallelField(withScheduleFields(manifest));
  registry.set(manifest.id, { manifest: normalized, impl });
  // 阶段 5.4:插件注册即加载。未实现 init 的插件零调用。
  fireRendererPluginHook(normalized, impl, "init");
  // 音频管道通道由插件自述,注册时登记到聚合表(§20.2 B6)。
  if (impl?.pipelineChannel) registerPipelineChannel(impl.pipelineChannel);
}

/** Remove a plugin from the in-memory registry (used when uninstalling an
 *  external plugin). Callers must guard against removing built-ins. */
export function unregisterPlugin(id: string): void {
  const entry = registry.get(id);
  // 阶段 5.4:插件反注册即卸载。未实现 unload 的插件零调用。
  if (entry) fireRendererPluginHook(entry.manifest, entry.impl, "unload");
  registry.delete(id);
  const key = entry?.impl?.pipelineChannel?.key;
  if (key && ![...registry.values()].some((p) => p.impl?.pipelineChannel?.key === key)) {
    unregisterPipelineChannel(key);
  }
}

/** Compat shim: an OnlineProvider carries its manifest, so registering it is
 *  just registering (manifest, impl). */
export function registerOnlineProvider(p: { manifest: PluginManifest; [k: string]: any }) {
  registerPlugin(p.manifest, p);
}

export function getPlugin(id: string): RegisteredPlugin | undefined {
  return registry.get(id);
}
export function getPluginImpl(id: string): any | undefined {
  return registry.get(id)?.impl;
}
/** Back-compat: an "online provider" is just the registered impl. */
export function getOnlineProvider(id: string): any | undefined {
  return registry.get(id)?.impl;
}
export function listOnlineProviders(): any[] {
  return listRegistered().map((p) => p.impl);
}
export function getPluginManifest(id: string): PluginManifest | undefined {
  return registry.get(id)?.manifest;
}
export function listRegistered(): RegisteredPlugin[] {
  return [...registry.values()];
}

/** Whether a plugin declares a capability (without requiring it to be enabled). */
export function getCapabilities(id: string): PluginCapability[] {
  return registry.get(id)?.manifest.capabilities ?? [];
}

// getEnabledPlugins/getEnabledByCapability 是导入/匹配/选源的高频入口。原实现用
// drizzle `db.select().from(plugins)` 拉整表(含 manifest/config 大 JSON 列)。这里
// 只投影 name 列并在 DB 侧过滤 enabled=1,避免反复读出大字段却只用到一行 name。
//
// 2026-12-16(性能):刮削/导入/播放链路每首会调 getEnabledPlugins / getPluginConfig
// 数十次(240 采样 getEnabledPlugins 142ms/5%、getPluginConfig 56.6ms/2%)。现加
// 「连接级写版本探针」缓存:每次读取先用 `SELECT total_changes()`(SQLite 内置计数,
// 单次连接内任何 INSERT/UPDATE/DELETE — 含测试里的直写 SQL — 都会使其递增)判断
// 是否有写发生;未变化且未超 5s TTL 时直接复用内存快照。这样既省掉重复的
// prepare+扫描,又保持「直接写库后下一次读取立即可见」的写后可见契约;跨连接写库
// 由 5s TTL 兜底,显式写点也可调用 invalidatePluginCatalog() 立即失效。
const ENABLED_SQL = "SELECT name FROM plugins WHERE enabled = 1";
const CATALOG_TTL_MS = 5_000;
let catalogVersion = 0;
let changesStmt: { get(): unknown } | null = null;

function dbChangeCount(): number {
  try {
    if (!changesStmt) changesStmt = sqlite.prepare("SELECT total_changes() AS n") as unknown as { get(): unknown };
    return Number((changesStmt.get() as { n?: number } | undefined)?.n) || 0;
  } catch {
    changesStmt = null;
    return -1;
  }
}

/** 插件目录版本令牌（内存版本 + 当前连接写版本）：供上层结果缓存判断是否可复用。 */
export function pluginCatalogToken(): string {
  return `${catalogVersion}:${dbChangeCount()}`;
}

/** 立即失效插件清单/配置缓存(插件启停、改配置等写点可显式调用;写版本探针已自动覆盖同连接写)。 */
export function invalidatePluginCatalog(): void {
  catalogVersion++;
  enabledSnap = null;
  configCache.clear();
}

interface EnabledSnapshot {
  version: number;
  changes: number;
  at: number;
  names: Set<string>;
}
let enabledSnap: EnabledSnapshot | null = null;

function enabledNames(): Set<string> {
  const now = Date.now();
  const changes = dbChangeCount();
  if (
    enabledSnap &&
    enabledSnap.version === catalogVersion &&
    enabledSnap.changes === changes &&
    now - enabledSnap.at < CATALOG_TTL_MS
  ) {
    return enabledSnap.names;
  }
  const names = new Set((sqlite.prepare(ENABLED_SQL).all() as { name: string }[]).map((r) => r.name));
  enabledSnap = { version: catalogVersion, changes, at: now, names };
  return names;
}

/** Plugins that are both registered in code AND enabled in the DB. */
export function getEnabledPlugins(type?: PluginType): RegisteredPlugin[] {
  const enabledIds = enabledNames();
  return listRegistered().filter(
    (p) => (type ? p.manifest.type === type : true) && enabledIds.has(p.manifest.id),
  );
}

export function getEnabledSourcePlugins(): RegisteredPlugin[] {
  return getEnabledPlugins("source");
}

/** Enabled plugins declaring `cap`, in registration order.
 *
 *  This is THE lookup the core should use. Anything that used to hardcode a
 *  plugin id ("go-music-dl", the QQ/NetEase if-chain, ...) becomes "give me the
 *  enabled plugins that can do X". */
export function getEnabledByCapability(cap: PluginCapability): RegisteredPlugin[] {
  return getEnabledPlugins().filter((p) => p.manifest.capabilities.includes(cap));
}

/** First enabled plugin declaring `cap`, or undefined. */
export function firstEnabledByCapability(cap: PluginCapability): RegisteredPlugin | undefined {
  return getEnabledByCapability(cap)[0];
}

/** 是否有「已启用」插件声明该能力(核心行为开关,如 songGroup / playPreference)。
 *  高频调用点(序列化/流播)用它做常量级判断,不拉插件实例。 */
export function isCapabilityEnabled(cap: PluginCapability): boolean {
  return getEnabledByCapability(cap).length > 0;
}

/** Read the stored config JSON for a plugin id (from the DB `plugins` row).
 *  只投影 name/enabled/config,避开 manifest 大 JSON 列;缓存策略同 enabledNames
 *  (total_changes 写版本探针 + 5s TTL)。getPluginConfig 每次返回新解析的对象,
 *  调用方修改返回值不会污染缓存。 */
const CONFIG_SQL = "SELECT name, enabled, config FROM plugins WHERE name = ?";

interface ConfigSnapshot {
  version: number;
  changes: number;
  at: number;
  enabled: boolean;
  raw: string;
}
const configCache = new Map<string, ConfigSnapshot>();

/** 缓存后的原始 config JSON 串;插件未启用/不存在返回 null。 */
export function getPluginConfigRaw(id: string): string | null {
  const now = Date.now();
  const changes = dbChangeCount();
  const c = configCache.get(id);
  if (
    c &&
    c.version === catalogVersion &&
    c.changes === changes &&
    now - c.at < CATALOG_TTL_MS
  ) {
    return c.enabled ? c.raw : null;
  }
  const p = sqlite.prepare(CONFIG_SQL).get(id) as { enabled: number; config: string | null } | undefined;
  const enabled = Boolean(p?.enabled);
  const raw = p?.config || "{}";
  configCache.set(id, { version: catalogVersion, changes, at: now, enabled, raw });
  return enabled ? raw : null;
}

export function getPluginConfig(id: string): Record<string, any> | null {
  const raw = getPluginConfigRaw(id);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
