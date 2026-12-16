// Unit tests for the plugin registry caches (2026-12 性能改造):
//  - plugins 表级写版本(元数据表 + 触发器):无关表写入不再令缓存失效;
//  - 直接写 plugins 表(启用/配置)下一次读取立即可见;
//  - capability / type 索引快照按版本复用,返回只读数组;
//  - registerPlugin/unregisterPlugin 与 invalidatePluginCatalog 即时失效。
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import { initDatabase, sqlite } from "../../src/db/index.js";
import {
  registerPlugin,
  unregisterPlugin,
  getEnabledPlugins,
  getEnabledByCapability,
  firstEnabledByCapability,
  isCapabilityEnabled,
  getPluginConfig,
  getPluginConfigRaw,
  pluginCatalogToken,
  invalidatePluginCatalog,
} from "../../src/plugins/registry.js";

beforeAll(() => {
  initDatabase();
  // 预热元数据表 + 触发器(首次读取时惰性创建)。
  pluginCatalogToken();
});

const U = Math.random().toString(36).slice(2, 8);
const mkId = (s: string) => `cache-${s}-${U}`;

function insertPluginRow(id: string, enabled: 0 | 1, config: string) {
  const now = new Date().toISOString();
  sqlite
    .prepare(
      "INSERT OR REPLACE INTO plugins (id, name, version, description, manifest, enabled, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(id, id, "1.0.0", "", "{}", enabled, config, now, now);
}

function updatePluginRow(id: string, enabled: 0 | 1, config: string) {
  sqlite.prepare("UPDATE plugins SET enabled = ?, config = ? WHERE name = ?").run(enabled, config, id);
}

function deletePluginRow(id: string) {
  sqlite.prepare("DELETE FROM plugins WHERE name = ?").run(id);
}

function manifest(id: string, extra: Record<string, any> = {}) {
  return {
    id,
    name: id,
    version: "1.0.0",
    type: "source",
    capabilities: ["search"],
    configSchema: [],
    permissions: [],
    ...extra,
  } as any;
}

const cleanupIds: string[] = [];
afterEach(() => {
  for (const id of cleanupIds.splice(0)) {
    try { unregisterPlugin(id); } catch { /* ignore */ }
    try { deletePluginRow(id); } catch { /* ignore */ }
  }
});

describe("registry 表级写版本缓存", () => {
  it("无关表(settings)写入不会令目录令牌变化", () => {
    pluginCatalogToken(); // warm
    const before = pluginCatalogToken();
    sqlite.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(`cache_probe_${U}`, String(Date.now()));
    const after = pluginCatalogToken();
    sqlite.prepare("DELETE FROM settings WHERE key = ?").run(`cache_probe_${U}`);
    expect(after).toBe(before);
  });

  it("直接 UPDATE plugins 表立即 bump 令牌,启用查询立即可见", () => {
    const id = mkId("row");
    cleanupIds.push(id);
    insertPluginRow(id, 0, "{}");
    registerPlugin(manifest(id), {});
    expect(getEnabledByCapability("search").some((p) => p.manifest.id === id)).toBe(false);
    const token0 = pluginCatalogToken();

    updatePluginRow(id, 1, "{}");
    const token1 = pluginCatalogToken();
    expect(token1).not.toBe(token0);
    expect(getEnabledByCapability("search").some((p) => p.manifest.id === id)).toBe(true);

    updatePluginRow(id, 0, "{}");
    expect(getEnabledByCapability("search").some((p) => p.manifest.id === id)).toBe(false);
  });

  it("配置写入后 getPluginConfig/Raw 下一次读取立即反映,且每次解析新对象", () => {
    const id = mkId("cfg");
    cleanupIds.push(id);
    insertPluginRow(id, 1, JSON.stringify({ token: "v1" }));
    registerPlugin(manifest(id), {});

    const c1 = getPluginConfig(id);
    expect(c1).toEqual({ token: "v1" });
    c1!.token = "mutated"; // 调用方改返回值不污染缓存
    expect(getPluginConfig(id)).toEqual({ token: "v1" });
    expect(getPluginConfigRaw(id)).toBe(JSON.stringify({ token: "v1" }));

    updatePluginRow(id, 1, JSON.stringify({ token: "v2" }));
    expect(getPluginConfigRaw(id)).toBe(JSON.stringify({ token: "v2" }));
    expect(getPluginConfig(id)).toEqual({ token: "v2" });

    updatePluginRow(id, 0, JSON.stringify({ token: "v2" }));
    expect(getPluginConfig(id)).toBeNull();
    expect(getPluginConfigRaw(id)).toBeNull();
  });

  it("capability 索引命中缓存复用同一只读数组,注册/反注册即时重建", () => {
    const id = mkId("reg");
    cleanupIds.push(id);
    insertPluginRow(id, 1, "{}");

    const list0 = getEnabledByCapability("search");
    expect(Object.isFrozen(list0)).toBe(true);
    expect(getEnabledByCapability("search")).toBe(list0); // TTL 内同版本同引用

    registerPlugin(manifest(id), {});
    const list1 = getEnabledByCapability("search");
    expect(list1).not.toBe(list0);
    expect(list1.some((p) => p.manifest.id === id)).toBe(true);
    expect(Object.isFrozen(list1)).toBe(true);
    expect(firstEnabledByCapability("search")?.manifest.id).toBeTruthy();
    expect(isCapabilityEnabled("search")).toBe(true);

    const byType = getEnabledPlugins("source");
    expect(Object.isFrozen(byType)).toBe(true);
    expect(byType.some((p) => p.manifest.id === id)).toBe(true);

    unregisterPlugin(id);
    const list2 = getEnabledByCapability("search");
    expect(list2.some((p) => p.manifest.id === id)).toBe(false);
    expect(getEnabledPlugins("source")).toBe(getEnabledPlugins("source"));
  });

  it("invalidatePluginCatalog 立即失效(内存版本递增,令牌变化)", () => {
    const id = mkId("inv");
    cleanupIds.push(id);
    insertPluginRow(id, 1, JSON.stringify({ a: 1 }));
    registerPlugin(manifest(id), {});
    const list0 = getEnabledByCapability("search");
    expect(list0.some((p) => p.manifest.id === id)).toBe(true);
    const token0 = pluginCatalogToken();

    invalidatePluginCatalog();
    const token1 = pluginCatalogToken();
    expect(token1).not.toBe(token0);
    const list1 = getEnabledByCapability("search");
    expect(list1).not.toBe(list0);
    expect(list1.some((p) => p.manifest.id === id)).toBe(true);
    expect(getPluginConfig(id)).toEqual({ a: 1 });
  });

  it("未知 type/capability 返回空只读数组,不抛错", () => {
    expect(getEnabledPlugins("nonexistent-type" as any)).toEqual([]);
    expect(getEnabledByCapability("nonexistent-cap" as any)).toEqual([]);
    expect(Object.isFrozen(getEnabledByCapability("nonexistent-cap" as any))).toBe(true);
  });
});
