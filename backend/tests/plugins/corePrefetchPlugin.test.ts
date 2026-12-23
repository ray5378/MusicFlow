// ==================== core-prefetch 内置插件:播种 / 强制启用 / 旧配置迁移 ====================
// 2026-12-20 用户拍板:整张「预取与判官」卡片搬进 core-prefetch(config-only);
//   - 插件行强制启用(不可停用,seed 把历史被关过的行拉回 1);
//   - 旧 settings 键 prefetch.settings 一次性迁入插件 config,保留旧值;
//   - manifest configSchema 11 字段默认值 = 文档默认(判官 8s/15s);预取宽限已迁至「媒体获取」页设置。
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { db, initDatabase, sqlite } from "../../src/db/index.js";
import { plugins } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { registerBuiltinPlugins, seedPluginRows } from "../../src/plugins/builtins.js";
import { getPluginConfig, invalidatePluginCatalog } from "../../src/plugins/registry.js";
import { prefetchManifest, PREFETCH_PLUGIN_ID } from "../../src/services/plugin/core/prefetch.js";
import { getPrefetchSettings, PREFETCH_SETTINGS_KEY } from "../../src/services/source/prefetchConfig.js";

const LEGACY_KEY = PREFETCH_SETTINGS_KEY;
const FLAG_KEY = "plugin.prefetch.migrated.v1";

function coreRow(): any {
  return db.select().from(plugins).where(eq(plugins.name, PREFETCH_PLUGIN_ID)).get();
}

function resetPluginSeedState(): void {
  sqlite.prepare("DELETE FROM settings WHERE key IN (?, ?)").run(LEGACY_KEY, FLAG_KEY);
  sqlite.prepare("DELETE FROM plugins WHERE name = ?").run(PREFETCH_PLUGIN_ID);
  invalidatePluginCatalog();
  seedPluginRows(); // 种出默认 core-prefetch 行(此调用会顺手写迁移标记)
  sqlite.prepare("DELETE FROM settings WHERE key = ?").run(FLAG_KEY); // 让每个用例都可独立验证迁移
  invalidatePluginCatalog();
}

beforeAll(() => {
  registerBuiltinPlugins();
  initDatabase();
});

beforeEach(() => {
  resetPluginSeedState();
});

describe("core-prefetch manifest 与默认配置", () => {
  it("manifest:core 类型 / prefetchJudge 能力 / 11 个配置字段 / 默认 8s-15s", () => {
    expect(prefetchManifest.id).toBe("core-prefetch");
    expect(prefetchManifest.type).toBe("core");
    expect(prefetchManifest.capabilities).toContain("prefetchJudge");
    expect(prefetchManifest.defaultEnabled).toBe(true);
    const schema = prefetchManifest.configSchema;
    expect(schema).toHaveLength(11);
    const byKey = Object.fromEntries(schema.map((f) => [f.key, f]));
    expect(byKey.deadlineSec).toBeUndefined(); // 已迁至「媒体获取」页「预取宽限等待」
    expect(byKey.integrityEnabled.type).toBe("switch");
    expect(byKey.integrityEnabled.default).toBe(true);
    expect(byKey.integrityDeltaSec.default).toBe(8);
    expect(byKey.integrityBitrateDeltaSec.default).toBe(15);
    expect(byKey.minAudioKB.default).toBe(64);
    expect(byKey.precheckWaitMs.default).toBe(3000);
    expect(prefetchManifest.i18n?.en?.fields).toBeTruthy();
  });

  it("seed 后插件行 enabled=1,config 为空(缺省走 env/默认),生效值为 11 字段默认", () => {
    const row = coreRow();
    expect(row).toBeTruthy();
    expect(row.enabled).toBe(1);
    expect(JSON.parse(row.manifest).capabilities).toContain("prefetchJudge");
    // 空配置播种:保留 env 覆盖能力(否则默认值被写成显式配置会盖掉 env)。
    expect(JSON.parse(row.config)).toEqual({});
    const s = getPrefetchSettings();
    for (const f of prefetchManifest.configSchema) {
      expect((s as any)[f.key], f.key).toEqual(f.default);
    }
    expect(s.integrityDeltaSec).toBe(8);
    expect(s.integrityBitrateDeltaSec).toBe(15);
  });
});

describe("core-prefetch 强制启用(不可停用)", () => {
  it("历史行 enabled=0 ⇒ seedPluginRows 拉回 1", () => {
    db.update(plugins).set({ enabled: 0 }).where(eq(plugins.name, PREFETCH_PLUGIN_ID)).run();
    expect(coreRow().enabled).toBe(0);
    seedPluginRows();
    expect(coreRow().enabled).toBe(1);
  });

  it("手工写库关闭后,不因重复 seed 丢失用户 config(只拉 enabled)", () => {
    db.update(plugins)
      .set({ enabled: 0, config: JSON.stringify({ ...JSON.parse(coreRow().config), lookahead: 4 }) })
      .where(eq(plugins.name, PREFETCH_PLUGIN_ID))
      .run();
    seedPluginRows();
    const row = coreRow();
    expect(row.enabled).toBe(1);
    expect(JSON.parse(row.config).lookahead).toBe(4);
  });
});

describe("旧 settings 键 prefetch.settings 一次性迁移", () => {
  const LEGACY = {
    lookahead: 2,
    concurrency: 2,
    budgetRatio: 0.4,
    deadlineSec: 90,
    stallSec: 20,
    entryTtlSec: 300,
    maxAltSources: 4,
    integrityEnabled: true,
    integrityDeltaSec: 30,
    integrityBitrateDeltaSec: 80,
    minAudioKB: 2048,
    precheckWaitMs: 1500,
  };

  it("迁移保留旧值(不悄悄回默认),并写入 plugins 表 core-prefetch config", () => {
    sqlite
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?,?,?)")
      .run(LEGACY_KEY, JSON.stringify(LEGACY), new Date().toISOString());
    sqlite.prepare("DELETE FROM plugins WHERE name = ?").run(PREFETCH_PLUGIN_ID);
    invalidatePluginCatalog();
    seedPluginRows();
    const row = coreRow();
    expect(row.enabled).toBe(1);
    const cfg = JSON.parse(row.config);
    for (const [k, v] of Object.entries(LEGACY)) expect(cfg[k], k).toEqual(v);
    // 判官入口读到的也是旧值(240 迁移后需手动改 8/15 的场景)。
    const s = getPrefetchSettings();
    expect(s.integrityDeltaSec).toBe(30);
    expect(s.integrityBitrateDeltaSec).toBe(80);
    expect(s.minAudioKB).toBe(2048);
    // 迁移标记已写入 ⇒ 不再重复迁移。
    const flag = sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(FLAG_KEY) as any;
    expect(flag?.value).toBe("1");
  });

  it("只迁移一次:迁移后用户改成 8/15,后续 seed/重启不再被旧 settings 覆盖", () => {
    sqlite
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?,?,?)")
      .run(LEGACY_KEY, JSON.stringify(LEGACY), new Date().toISOString());
    sqlite.prepare("DELETE FROM plugins WHERE name = ?").run(PREFETCH_PLUGIN_ID);
    seedPluginRows(); // 触发迁移,标记置 1
    // 240 手动改 8/15(旧 settings 仍留在库里)
    const cur = JSON.parse(coreRow().config);
    db.update(plugins)
      .set({ config: JSON.stringify({ ...cur, integrityDeltaSec: 8, integrityBitrateDeltaSec: 15 }) })
      .where(eq(plugins.name, PREFETCH_PLUGIN_ID))
      .run();
    invalidatePluginCatalog();
    // 再次 seed(模拟重启):已有行保留配置;即使删行重种,标记也阻止旧值回灌
    seedPluginRows();
    expect(JSON.parse(coreRow().config).integrityDeltaSec).toBe(8);
    db.delete(plugins).where(eq(plugins.name, PREFETCH_PLUGIN_ID)).run();
    seedPluginRows();
    // 空配置播种 ⇒ 生效值回落默认 8/15(旧 settings 不再回灌)
    const eff = getPrefetchSettings();
    expect(eff.integrityDeltaSec).toBe(8);
    expect(eff.integrityBitrateDeltaSec).toBe(15);
  });

  it("旧 settings 坏 JSON ⇒ 忽略,保持插件默认(8/15),仍写迁移标记", () => {
    sqlite
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?,?,?)")
      .run(LEGACY_KEY, "{bad-json", new Date().toISOString());
    sqlite.prepare("DELETE FROM plugins WHERE name = ?").run(PREFETCH_PLUGIN_ID);
    invalidatePluginCatalog();
    seedPluginRows();
    const eff = getPrefetchSettings();
    expect(eff.integrityDeltaSec).toBe(8);
    expect(eff.integrityBitrateDeltaSec).toBe(15);
    const flag = sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(FLAG_KEY) as any;
    expect(flag?.value).toBe("1");
  });
});

describe("getPluginConfig 读取的是插件行 config", () => {
  it("写入 config 后 getPluginConfig 返回新值", () => {
    const cur = JSON.parse(coreRow().config);
    db.update(plugins)
      .set({ config: JSON.stringify({ ...cur, lookahead: 5 }) })
      .where(eq(plugins.name, PREFETCH_PLUGIN_ID))
      .run();
    invalidatePluginCatalog();
    expect(getPluginConfig(PREFETCH_PLUGIN_ID)?.lookahead).toBe(5);
  });
});
