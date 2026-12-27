// ==================== 预取调度配置(prefetchConfig)回归守卫 ====================
// 预取调度配置真源 = plugins 表 core-prefetch 行 config；内容判官配置已拆到
// core-content-judge（见 tests/contentJudge/contentJudgeConfig.test.ts）。
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { sqlite } from "../../src/db/index.js";
import { invalidatePluginCatalog } from "../../src/plugins/registry.js";
import { PREFETCH_PLUGIN_ID } from "../../src/services/plugin/core/prefetch.js";
import {
  PREFETCH_NUM_SPECS,
  getPrefetchSettings,
  resetPrefetchSettings,
  setPrefetchSettings,
} from "../../src/services/source/prefetchConfig.js";

function writePluginConfig(config: Record<string, unknown> | string, enabled = 1): void {
  const raw = typeof config === "string" ? config : JSON.stringify(config);
  const now = new Date().toISOString();
  sqlite.prepare("DELETE FROM plugins WHERE name = ?").run(PREFETCH_PLUGIN_ID);
  sqlite
    .prepare(
      `INSERT INTO plugins (id, name, version, description, manifest, enabled, config, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(PREFETCH_PLUGIN_ID, PREFETCH_PLUGIN_ID, "1.0.0", "", "{}", enabled, raw, now, now);
  invalidatePluginCatalog();
}

function pluginRow(): { enabled: number; config: string } | undefined {
  return sqlite
    .prepare("SELECT enabled, config FROM plugins WHERE name = ?")
    .get(PREFETCH_PLUGIN_ID) as any;
}

function clearConfig(): void {
  sqlite.prepare("DELETE FROM plugins WHERE name = ?").run(PREFETCH_PLUGIN_ID);
  invalidatePluginCatalog();
}

beforeEach(() => {
  clearConfig();
});

afterEach(() => {
  clearConfig();
});

describe("prefetchConfig 读优先级与钳制(core-prefetch 插件配置)", () => {
  it("① 无插件行:全部回落模块默认", () => {
    const s = getPrefetchSettings();
    expect(s.lookahead).toBe(2);
    expect(s.concurrency).toBe(2);
    expect(s.budgetRatio).toBe(0.5);
    expect(s.deadlineSec).toBe(120);
    expect(s.stallSec).toBe(30);
    expect(s.entryTtlSec).toBe(1800);
    expect(s.maxAltSources).toBe(3);
  });

  it("② 插件配置优先且越界值 clamp 到范围端(单字段坏不掉整包)", () => {
    const s = setPrefetchSettings({
      lookahead: 99,
      concurrency: 0,
      budgetRatio: 2,
      deadlineSec: -5,
      stallSec: 9999,
      entryTtlSec: 1,
      maxAltSources: 100,
    });
    expect(s.lookahead).toBe(5);
    expect(s.concurrency).toBe(2);
    expect(s.budgetRatio).toBe(1);
    expect(s.deadlineSec).toBe(10);
    expect(s.stallSec).toBe(300);
    expect(s.entryTtlSec).toBe(1800);
    expect(s.maxAltSources).toBe(8);
  });

  it("②b 预取首数/并发数禁止设为 1(下限 2),预取缓存有效期范围 1800-7200", () => {
    const low = setPrefetchSettings({ lookahead: 1, concurrency: 1, entryTtlSec: 60 });
    expect(low.lookahead).toBe(2);
    expect(low.concurrency).toBe(2);
    expect(low.entryTtlSec).toBe(1800);
    const high = setPrefetchSettings({ lookahead: 6, concurrency: 6, entryTtlSec: 7201 });
    expect(high.lookahead).toBe(5);
    expect(high.concurrency).toBe(5);
    expect(high.entryTtlSec).toBe(7200);
    // 边界值原样保留
    const mid = setPrefetchSettings({ lookahead: 3, concurrency: 4, entryTtlSec: 3600 });
    expect(mid.lookahead).toBe(3);
    expect(mid.concurrency).toBe(4);
    expect(mid.entryTtlSec).toBe(3600);
  });

  it("③ 合并语义:只改带上来的字段,其余保持现值,且落库 plugins 表即时生效", () => {
    setPrefetchSettings({ lookahead: 3 });
    const s = setPrefetchSettings({ stallSec: 90 });
    expect(s.lookahead).toBe(3);
    expect(s.stallSec).toBe(90);
    expect(getPrefetchSettings()).toEqual(s);
    const row = pluginRow()!;
    expect(row.enabled).toBe(1);
    const stored = JSON.parse(row.config);
    expect(stored.lookahead).toBe(3);
    expect(stored.stallSec).toBe(90);
  });

  it("④ 插件 config 坏 JSON 回落默认(不抛、不坏包)", () => {
    setPrefetchSettings({ lookahead: 3 });
    writePluginConfig("{not-json");
    expect(getPrefetchSettings().lookahead).toBe(2);
  });

  it("⑤ 非数值字段被忽略(不写进 next,不污染别的字段)", () => {
    const s = setPrefetchSettings({ lookahead: 2, stallSec: "abc" as any });
    expect(s.lookahead).toBe(2);
    expect(s.stallSec).toBe(30);
  });

  it("⑥ 恢复默认:清空插件 config ⇒ 回落默认", () => {
    setPrefetchSettings({ lookahead: 4 });
    const s = resetPrefetchSettings();
    expect(s.lookahead).toBe(2);
    expect(s.concurrency).toBe(2);
    expect(JSON.parse(pluginRow()!.config)).toEqual({});
  });

  it("⑦ 范围规格表自洽:min ≤ def ≤ max", () => {
    for (const [k, spec] of Object.entries(PREFETCH_NUM_SPECS)) {
      expect(spec.min, k).toBeLessThanOrEqual(spec.def);
      expect(spec.def, k).toBeLessThanOrEqual(spec.max);
    }
  });

  it("⑧ 插件配置值为非有限数/空字符串 ⇒ 回落默认", () => {
    writePluginConfig(JSON.stringify({ lookahead: "abc", stallSec: "" }));
    const s = getPrefetchSettings();
    expect(s.lookahead).toBe(2);
    expect(s.stallSec).toBe(30);
  });

  it("⑨ setPrefetchSettings(null/undefined/非对象) ⇒ 当作空 patch,现值不改", () => {
    setPrefetchSettings({ lookahead: 3, stallSec: 90 });
    for (const bad of [null, undefined, 42, "x", [] as any]) {
      const s = setPrefetchSettings(bad as any);
      expect(s.lookahead).toBe(3);
      expect(s.stallSec).toBe(90);
    }
  });

  it("⑩ 写入时强制插件行 enabled=1(不可停用)", () => {
    writePluginConfig({}, 0);
    expect(pluginRow()!.enabled).toBe(0);
    setPrefetchSettings({ lookahead: 2 });
    expect(pluginRow()!.enabled).toBe(1);
    expect(getPrefetchSettings().lookahead).toBe(2);
  });

  it("⑪ 保留插件 config 里未来新增的未知字段(向前兼容)", () => {
    writePluginConfig({ futureField: "keep-me", lookahead: 3 });
    setPrefetchSettings({ stallSec: 45 });
    const stored = JSON.parse(pluginRow()!.config);
    expect(stored.futureField).toBe("keep-me");
    expect(stored.lookahead).toBe(3);
    expect(stored.stallSec).toBe(45);
  });
});
