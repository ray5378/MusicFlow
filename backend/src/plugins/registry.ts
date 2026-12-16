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
  catalogVersion++;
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
  catalogVersion++;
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
// 「plugins 表级写版本」缓存:首次读取时建 `plugin_catalog_meta` 元数据表 +
// `plugins` AFTER INSERT/UPDATE/DELETE 触发器递增版本号;每次读取只查这一行
// (≤5s TTL 内的同版本快照直接复用)。相比旧 `SELECT total_changes()`(任意表写入
// 都会令缓存失效,如 settings/播放记录),无关表写入不再触发插件目录/配置重查;
// 直接写 `plugins` 表(含测试直写 SQL)立即 bump 版本 → 下一次读取立即可见。
// 跨连接写库由 5s TTL 兜底,显式写点也可调用 invalidatePluginCatalog() 立即失效。
const ENABLED_SQL = "SELECT name FROM plugins WHERE enabled = 1";
const CATALOG_TTL_MS = 5_000;
let catalogVersion = 0;

const CATALOG_META_SQL = "SELECT value FROM plugin_catalog_meta WHERE key = 'plugins_version'";
let catalogMetaReady = false;
let catalogMetaStmt: { get(): unknown } | null = null;
let totalChangesStmt: { get(): unknown } | null = null;

/** 连接级写计数(极廉价,无表访问)。仅作「有没有发生任何写」的快速闸门:
 *  未变化 → 缓存必命中(0.1µs 级);变了 → 才去查 plugins 表级版本。 */
function totalChanges(): number {
  try {
    if (!totalChangesStmt) {
      totalChangesStmt = (sqlite.prepare("SELECT total_changes()") as any).pluck() as unknown as { get(): unknown };
    }
    const n = Number(totalChangesStmt.get());
    return Number.isFinite(n) ? n : -1;
  } catch {
    totalChangesStmt = null;
    return -1;
  }
}

/** 惰性建元数据表 + 触发器(幂等)。仅当 `plugins` 表已存在时成功;失败不缓存失败态,
 *  下次读取重试(返回 -1 时缓存仍受 5s TTL 约束,不会永久陈旧)。 */
function ensureCatalogMetaSchema(): boolean {
  if (catalogMetaReady) return true;
  try {
    sqlite.exec(
      "CREATE TABLE IF NOT EXISTS plugin_catalog_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);" +
        "INSERT OR IGNORE INTO plugin_catalog_meta (key, value) VALUES ('plugins_version', 1);" +
        "CREATE TRIGGER IF NOT EXISTS mf_plugins_catalog_ins AFTER INSERT ON plugins BEGIN " +
        "UPDATE plugin_catalog_meta SET value = value + 1 WHERE key = 'plugins_version'; END;" +
        "CREATE TRIGGER IF NOT EXISTS mf_plugins_catalog_upd AFTER UPDATE ON plugins BEGIN " +
        "UPDATE plugin_catalog_meta SET value = value + 1 WHERE key = 'plugins_version'; END;" +
        "CREATE TRIGGER IF NOT EXISTS mf_plugins_catalog_del AFTER DELETE ON plugins BEGIN " +
        "UPDATE plugin_catalog_meta SET value = value + 1 WHERE key = 'plugins_version'; END;",
    );
    catalogMetaReady = true;
    return true;
  } catch {
    catalogMetaStmt = null;
    return false;
  }
}

/** plugins 表写版本(跨连接不可见,由 TTL 兜底;失败返回 -1)。 */
function pluginTableVersion(): number {
  try {
    if (!ensureCatalogMetaSchema()) return -1;
    if (!catalogMetaStmt) catalogMetaStmt = sqlite.prepare(CATALOG_META_SQL) as unknown as { get(): unknown };
    const v = Number((catalogMetaStmt.get() as { value?: number } | undefined)?.value);
    return Number.isFinite(v) ? v : -1;
  } catch {
    catalogMetaStmt = null;
    return -1;
  }
}

/** 插件目录版本令牌（内存版本 + plugins 表写版本）：供上层结果缓存判断是否可复用。
 *  以 total_changes 作为快速闸门缓存令牌串:无任何写时直接返回缓存(不访问表);
 *  有写时再核对 plugins 表级版本(无关表写入不改变令牌值)。 */
let tokenCache: { mem: number; total: number; token: string } | null = null;
export function pluginCatalogToken(): string {
  const mem = catalogVersion;
  const total = totalChanges();
  if (tokenCache && tokenCache.mem === mem && tokenCache.total === total) return tokenCache.token;
  const token = `${mem}:${pluginTableVersion()}`;
  tokenCache = { mem, total, token };
  return token;
}

/** 立即失效插件清单/配置缓存(插件启停、改配置等写点可显式调用;表级写版本已自动覆盖同连接写)。 */
export function invalidatePluginCatalog(): void {
  catalogVersion++;
  tokenCache = null;
  catalogSnap = null;
  configCache.clear();
}

const EMPTY_PLUGIN_LIST: RegisteredPlugin[] = Object.freeze([]) as unknown as RegisteredPlugin[];
const EMPTY_CAP_LIST: RegisteredPlugin[] = Object.freeze([]) as unknown as RegisteredPlugin[];

interface CatalogSnapshot {
  memVersion: number;
  tableVersion: number;
  totalChanges: number;
  at: number;
  enabledIds: Set<string>;
  /** 全部启用插件(按注册顺序),key ""。 */
  all: RegisteredPlugin[];
  byType: Map<string, RegisteredPlugin[]>;
  byCap: Map<PluginCapability, RegisteredPlugin[]>;
}
let catalogSnap: CatalogSnapshot | null = null;

/** 取当前目录快照(启用集合 + type/capability 索引)。无任何写时用 total_changes 快挂命中;
 *  有写时核对 plugins 表级版本——无关表写入只刷新闸门与时间戳、复用索引;表有写或注册表
 *  变化才重建。返回数组全部 frozen(调用方只读,已核对全仓调用点无原地修改)。 */
function getCatalogSnapshot(): CatalogSnapshot {
  const mem = catalogVersion;
  const total = totalChanges();
  const now = Date.now();
  const hit = catalogSnap;
  if (hit && hit.memVersion === mem && hit.totalChanges === total && now - hit.at < CATALOG_TTL_MS) {
    return hit;
  }
  const table = pluginTableVersion();
  if (hit && hit.memVersion === mem && hit.tableVersion === table && now - hit.at < CATALOG_TTL_MS) {
    hit.totalChanges = total;
    hit.at = now;
    return hit;
  }
  const enabledIds = new Set((sqlite.prepare(ENABLED_SQL).all() as { name: string }[]).map((r) => r.name));
  const all: RegisteredPlugin[] = [];
  const byType = new Map<string, RegisteredPlugin[]>();
  const byCap = new Map<PluginCapability, RegisteredPlugin[]>();
  for (const p of registry.values()) {
    if (!enabledIds.has(p.manifest.id)) continue;
    all.push(p);
    let list = byType.get(p.manifest.type);
    if (!list) { list = []; byType.set(p.manifest.type, list); }
    list.push(p);
  }
  const frozenAll = Object.freeze(all) as unknown as RegisteredPlugin[];
  for (const [type, list] of byType) {
    byType.set(type, Object.freeze(list) as unknown as RegisteredPlugin[]);
  }
  byType.set("", frozenAll);
  for (const p of frozenAll) {
    for (const cap of p.manifest.capabilities || []) {
      let list = byCap.get(cap);
      if (!list) { list = []; byCap.set(cap, list); }
      list.push(p);
    }
  }
  for (const [cap, list] of byCap) {
    byCap.set(cap, Object.freeze(list) as unknown as RegisteredPlugin[]);
  }
  const snap: CatalogSnapshot = { memVersion: mem, tableVersion: table, totalChanges: total, at: now, enabledIds, all: frozenAll, byType, byCap };
  catalogSnap = snap;
  return snap;
}

/** Plugins that are both registered in code AND enabled in the DB. */
export function getEnabledPlugins(type?: PluginType): RegisteredPlugin[] {
  const snap = getCatalogSnapshot();
  if (!type) return snap.all;
  return snap.byType.get(type) || EMPTY_PLUGIN_LIST;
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
  return getCatalogSnapshot().byCap.get(cap) || EMPTY_CAP_LIST;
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
 *  只投影 name/enabled/config,避开 manifest 大 JSON 列;缓存策略同目录快照
 *  (plugins 表级写版本 + 5s TTL)。getPluginConfig 每次返回新解析的对象,
 *  调用方修改返回值不会污染缓存。 */
const CONFIG_SQL = "SELECT name, enabled, config FROM plugins WHERE name = ?";

interface ConfigSnapshot {
  memVersion: number;
  tableVersion: number;
  totalChanges: number;
  at: number;
  enabled: boolean;
  raw: string;
}
const configCache = new Map<string, ConfigSnapshot>();

/** 缓存后的原始 config JSON 串;插件未启用/不存在返回 null。 */
export function getPluginConfigRaw(id: string): string | null {
  const now = Date.now();
  const mem = catalogVersion;
  const total = totalChanges();
  const c = configCache.get(id);
  if (
    c &&
    c.memVersion === mem &&
    c.totalChanges === total &&
    now - c.at < CATALOG_TTL_MS
  ) {
    return c.enabled ? c.raw : null;
  }
  const table = pluginTableVersion();
  if (
    c &&
    c.memVersion === mem &&
    c.tableVersion === table &&
    now - c.at < CATALOG_TTL_MS
  ) {
    // 无关表写入:plugins 表版本未变,仅刷新闸门/时间戳,复用缓存。
    c.totalChanges = total;
    c.at = now;
    return c.enabled ? c.raw : null;
  }
  const p = sqlite.prepare(CONFIG_SQL).get(id) as { enabled: number; config: string | null } | undefined;
  const enabled = Boolean(p?.enabled);
  const raw = p?.config || "{}";
  configCache.set(id, { memVersion: mem, tableVersion: table, totalChanges: total, at: now, enabled, raw });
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
