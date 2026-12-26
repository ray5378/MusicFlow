// ==================== core-prefetch / core-content-judge 内置插件:播种 / 强制启用 / 旧配置迁移 ====================
// 判官已从 core-prefetch 拆成独立内置插件 core-content-judge（播放/下载/洗版统一生效）。
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { db, initDatabase, sqlite } from "../../src/db/index.js";
import { plugins } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { registerBuiltinPlugins, seedPluginRows } from "../../src/plugins/builtins.js";
import { getPluginConfig, invalidatePluginCatalog } from "../../src/plugins/registry.js";
import { prefetchManifest, PREFETCH_PLUGIN_ID } from "../../src/services/plugin/core/prefetch.js";
import {
  contentJudgeManifest,
  CONTENT_JUDGE_PLUGIN_ID,
} from "../../src/services/plugin/core/contentJudge.js";
import { getPrefetchSettings, PREFETCH_SETTINGS_KEY } from "../../src/services/source/prefetchConfig.js";
import { getContentJudgeSettings } from "../../src/services/contentJudge/config.js";

const LEGACY_KEY = PREFETCH_SETTINGS_KEY;
const FLAG_KEY = "plugin.prefetch.migrated.v1";
const JUDGE_FLAG_KEY = "plugin.contentJudge.migrated.v1";

function rowOf(id: string): any {
  return db.select().from(plugins).where(eq(plugins.name, id)).get();
}

function resetPluginSeedState(): void {
  sqlite.prepare("DELETE FROM settings WHERE key IN (?, ?, ?)").run(LEGACY_KEY, FLAG_KEY, JUDGE_FLAG_KEY);
  sqlite.prepare("DELETE FROM plugins WHERE name IN (?, ?)").run(PREFETCH_PLUGIN_ID, CONTENT_JUDGE_PLUGIN_ID);
  invalidatePluginCatalog();
  seedPluginRows(); // 种出默认行(此调用会顺手写迁移标记)
  sqlite.prepare("DELETE FROM settings WHERE key IN (?, ?)").run(FLAG_KEY, JUDGE_FLAG_KEY);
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
  it("manifest:core 类型 / prefetchJudge 能力 / 6 个预取配置字段", () => {
    expect(prefetchManifest.id).toBe("core-prefetch");
    expect(prefetchManifest.type).toBe("core");
    expect(prefetchManifest.capabilities).toContain("prefetchJudge");
    expect(prefetchManifest.defaultEnabled).toBe(true);
    const schema = prefetchManifest.configSchema;
    expect(schema).toHaveLength(6);
    const byKey = Object.fromEntries(schema.map((f) => [f.key, f]));
    expect(byKey.deadlineSec).toBeUndefined();
    expect(byKey.integrityEnabled).toBeUndefined();
    expect(byKey.integrityDeltaSec).toBeUndefined();
    expect(byKey.integrityBitrateDeltaSec).toBeUndefined();
    expect(byKey.minAudioKB).toBeUndefined();
    expect(byKey.precheckWaitMs).toBeUndefined();
    expect(prefetchManifest.i18n?.en?.fields).toBeTruthy();
  });

  it("seed 后插件行 enabled=1,config 为空(缺省走 env/默认),生效值为 manifest 默认", () => {
    const row = rowOf(PREFETCH_PLUGIN_ID);
    expect(row).toBeTruthy();
    expect(row.enabled).toBe(1);
    expect(JSON.parse(row.config)).toEqual({});
    const s = getPrefetchSettings();
    for (const f of prefetchManifest.configSchema) {
      expect((s as any)[f.key], f.key).toEqual(f.default);
    }
  });
});

describe("core-content-judge manifest 与默认配置", () => {
  it("manifest:core 类型 / contentJudge 能力 / 7 个判官配置字段(含无标签开关默认关闭) / 默认 3s-10s", () => {
    expect(contentJudgeManifest.id).toBe("core-content-judge");
    expect(contentJudgeManifest.type).toBe("core");
    expect(contentJudgeManifest.capabilities).toContain("contentJudge");
    expect(contentJudgeManifest.defaultEnabled).toBe(true);
    const schema = contentJudgeManifest.configSchema;
    expect(schema).toHaveLength(7);
    const byKey = Object.fromEntries(schema.map((f) => [f.key, f]));
    expect(byKey.enabled.type).toBe("switch");
    expect(byKey.enabled.default).toBe(true);
    expect(byKey.allowTaglessPlayback.type).toBe("switch");
    expect(byKey.allowTaglessPlayback.default).toBe(false);
    expect(byKey.allowTaglessPlayback.help).toContain("无标签");
    expect(byKey.allowTaglessDownload.type).toBe("switch");
    expect(byKey.allowTaglessDownload.default).toBe(false);
    expect(byKey.allowTaglessDownload.help).toContain("无标签");
    expect(byKey.durationDeltaSec.default).toBe(3);
    expect(byKey.bitrateDeltaSec.default).toBe(10);
    expect(byKey.minAudioKB.default).toBe(64);
    expect(byKey.precheckWaitMs.default).toBe(3000);
    expect(contentJudgeManifest.i18n?.en?.fields).toBeTruthy();
    expect(contentJudgeManifest.i18n?.en?.fields?.allowTaglessPlayback).toBeTruthy();
    expect(contentJudgeManifest.i18n?.en?.fields?.allowTaglessDownload).toBeTruthy();
  });

  it("seed 后插件行 enabled=1,config 为空,生效值为 manifest 默认", () => {
    const row = rowOf(CONTENT_JUDGE_PLUGIN_ID);
    expect(row).toBeTruthy();
    expect(row.enabled).toBe(1);
    expect(JSON.parse(row.config)).toEqual({});
    const s = getContentJudgeSettings();
    expect(s.enabled).toBe(true);
    expect(s.allowTaglessPlayback).toBe(false);
    expect(s.allowTaglessDownload).toBe(false);
    expect(s.durationDeltaSec).toBe(3);
    expect(s.bitrateDeltaSec).toBe(10);
    expect(s.minAudioKB).toBe(64);
    expect(s.precheckWaitMs).toBe(3000);
  });
});

describe("强制启用(不可停用)", () => {
  it("历史行 enabled=0 ⇒ seedPluginRows 拉回 1（预取与判官两个插件）", () => {
    for (const id of [PREFETCH_PLUGIN_ID, CONTENT_JUDGE_PLUGIN_ID]) {
      db.update(plugins).set({ enabled: 0 }).where(eq(plugins.name, id)).run();
      expect(rowOf(id).enabled).toBe(0);
    }
    seedPluginRows();
    expect(rowOf(PREFETCH_PLUGIN_ID).enabled).toBe(1);
    expect(rowOf(CONTENT_JUDGE_PLUGIN_ID).enabled).toBe(1);
  });

  it("手工写库关闭后,不因重复 seed 丢失用户 config(只拉 enabled)", () => {
    const cur = JSON.parse(rowOf(CONTENT_JUDGE_PLUGIN_ID).config);
    db.update(plugins)
      .set({ enabled: 0, config: JSON.stringify({ ...cur, durationDeltaSec: 12 }) })
      .where(eq(plugins.name, CONTENT_JUDGE_PLUGIN_ID))
      .run();
    seedPluginRows();
    const row = rowOf(CONTENT_JUDGE_PLUGIN_ID);
    expect(row.enabled).toBe(1);
    expect(JSON.parse(row.config).durationDeltaSec).toBe(12);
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
    integrityEnabled: false,
    integrityDeltaSec: 30,
    integrityBitrateDeltaSec: 80,
    minAudioKB: 2048,
    precheckWaitMs: 1500,
  };

  it("预取字段进 core-prefetch，判官字段映射进 core-content-judge，旧判官键从预取配置移除", () => {
    sqlite
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?,?,?)")
      .run(LEGACY_KEY, JSON.stringify(LEGACY), new Date().toISOString());
    sqlite.prepare("DELETE FROM plugins WHERE name IN (?, ?)").run(PREFETCH_PLUGIN_ID, CONTENT_JUDGE_PLUGIN_ID);
    invalidatePluginCatalog();
    seedPluginRows();
    const prefetchCfg = JSON.parse(rowOf(PREFETCH_PLUGIN_ID).config);
    expect(prefetchCfg.lookahead).toBe(2);
    expect(prefetchCfg.maxAltSources).toBe(4);
    expect(prefetchCfg.integrityEnabled).toBeUndefined();
    expect(prefetchCfg.integrityDeltaSec).toBeUndefined();
    expect(prefetchCfg.precheckWaitMs).toBeUndefined();

    const judgeCfg = JSON.parse(rowOf(CONTENT_JUDGE_PLUGIN_ID).config);
    expect(judgeCfg.enabled).toBe(false);
    expect(judgeCfg.durationDeltaSec).toBe(30);
    expect(judgeCfg.bitrateDeltaSec).toBe(80);
    expect(judgeCfg.minAudioKB).toBe(2048);
    expect(judgeCfg.precheckWaitMs).toBe(1500);

    const js = getContentJudgeSettings();
    expect(js.enabled).toBe(false);
    expect(js.durationDeltaSec).toBe(30);
    expect(js.bitrateDeltaSec).toBe(80);
    expect(js.minAudioKB).toBe(2048);
    expect(js.precheckWaitMs).toBe(1500);

    // 旧 settings 键里的判官字段同步清理(预取字段保留,不误删)。
    const legacyLeft = JSON.parse((sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(LEGACY_KEY) as any)?.value || "{}");
    expect(legacyLeft.integrityEnabled).toBeUndefined();
    expect(legacyLeft.integrityDeltaSec).toBeUndefined();
    expect(legacyLeft.integrityBitrateDeltaSec).toBeUndefined();
    expect(legacyLeft.minAudioKB).toBeUndefined();
    expect(legacyLeft.precheckWaitMs).toBeUndefined();
    expect(legacyLeft.lookahead).toBe(2);

    expect((sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(FLAG_KEY) as any)?.value).toBe("1");
    expect((sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(JUDGE_FLAG_KEY) as any)?.value).toBe("1");
  });

  it("只迁移一次:迁移后用户改成 8/15,后续 seed/重启不再被旧 settings 覆盖", () => {
    sqlite
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?,?,?)")
      .run(LEGACY_KEY, JSON.stringify(LEGACY), new Date().toISOString());
    sqlite.prepare("DELETE FROM plugins WHERE name IN (?, ?)").run(PREFETCH_PLUGIN_ID, CONTENT_JUDGE_PLUGIN_ID);
    seedPluginRows();
    const cur = JSON.parse(rowOf(CONTENT_JUDGE_PLUGIN_ID).config);
    db.update(plugins)
      .set({ config: JSON.stringify({ ...cur, durationDeltaSec: 8, bitrateDeltaSec: 15 }) })
      .where(eq(plugins.name, CONTENT_JUDGE_PLUGIN_ID))
      .run();
    invalidatePluginCatalog();
    seedPluginRows();
    expect(JSON.parse(rowOf(CONTENT_JUDGE_PLUGIN_ID).config).durationDeltaSec).toBe(8);
    db.delete(plugins).where(eq(plugins.name, CONTENT_JUDGE_PLUGIN_ID)).run();
    seedPluginRows();
    const eff = getContentJudgeSettings();
    expect(eff.durationDeltaSec).toBe(3);
    expect(eff.bitrateDeltaSec).toBe(10);
  });

  it("旧 settings 坏 JSON ⇒ 忽略,保持插件默认(3/10),仍写迁移标记", () => {
    sqlite
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?,?,?)")
      .run(LEGACY_KEY, "{bad-json", new Date().toISOString());
    sqlite.prepare("DELETE FROM plugins WHERE name IN (?, ?)").run(PREFETCH_PLUGIN_ID, CONTENT_JUDGE_PLUGIN_ID);
    invalidatePluginCatalog();
    seedPluginRows();
    const eff = getContentJudgeSettings();
    expect(eff.durationDeltaSec).toBe(3);
    expect(eff.bitrateDeltaSec).toBe(10);
    expect((sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(JUDGE_FLAG_KEY) as any)?.value).toBe("1");
  });
});

describe("getPluginConfig 读取的是插件行 config", () => {
  it("写入 config 后 getPluginConfig 返回新值", () => {
    const cur = JSON.parse(rowOf(PREFETCH_PLUGIN_ID).config);
    db.update(plugins)
      .set({ config: JSON.stringify({ ...cur, lookahead: 5 }) })
      .where(eq(plugins.name, PREFETCH_PLUGIN_ID))
      .run();
    invalidatePluginCatalog();
    expect(getPluginConfig(PREFETCH_PLUGIN_ID)?.lookahead).toBe(5);
  });
});
