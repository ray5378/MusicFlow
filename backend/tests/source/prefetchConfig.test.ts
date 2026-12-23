// ==================== 预取/判官运行时配置(prefetchConfig)回归守卫 ====================
//
// 2026-12-20 用户拍板:原「插件管理 → 媒体获取」页手写的预取/判官卡片**整张搬进**
// 内置核心插件 core-prefetch(config-only)。配置真源 = plugins 表 core-prefetch 行
// config;旧 settings 表键 `prefetch.settings` 只在升级时一次性迁移(见 builtins.ts
// migrateLegacyPrefetchSettings,迁移测试在 tests/plugins/corePrefetchPlugin.test.ts)。
// 本文件锁:
//   ① 无插件行 ⇒ 回落 env/模块默认(默认值即文档值:8s/15s);
//   ② 无配置时 env 兜底(判官三项 env);
//   ③ 插件配置优先于 env;
//   ④ 越界/坏值 clamp(单字段坏不掉整包);
//   ⑤ PUT 合并语义 + 落库 plugins 表即时生效 + 强制启用;
//   ⑥ 坏 JSON / 非数值字段不坏包;
//   ⑦ 恢复默认 = 清空插件 config 回落 env/默认。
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
import { prefetchIntegrityConfig } from "../../src/services/source/prefetchCache.js";

/** 直接写 core-prefetch 插件行(模拟 UI / 迁移后的配置真源)。 */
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
  delete process.env.PREFETCH_INTEGRITY_DELTA_SEC;
  delete process.env.PREFETCH_INTEGRITY_DELTA_SEC_BITRATE;
  delete process.env.PREFETCH_INTEGRITY_OFF;
  clearConfig();
});

describe("prefetchConfig 读优先级与钳制(core-prefetch 插件配置)", () => {
  it("① 无插件行:全部回落模块默认(文档默认值,判官 8s / 15s)", () => {
    const s = getPrefetchSettings();
    expect(s.lookahead).toBe(1);
    expect(s.concurrency).toBe(1);
    expect(s.budgetRatio).toBe(0.5);
    expect(s.deadlineSec).toBe(120);
    expect(s.stallSec).toBe(30);
    expect(s.entryTtlSec).toBe(1800);
    expect(s.maxAltSources).toBe(3);
    expect(s.integrityEnabled).toBe(true);
    expect(s.integrityDeltaSec).toBe(8);
    expect(s.integrityBitrateDeltaSec).toBe(15);
    expect(s.minAudioKB).toBe(64);
    expect(s.precheckWaitMs).toBe(3000);
  });

  it("② 无配置时 env 兜底:判官三项 env 生效", () => {
    process.env.PREFETCH_INTEGRITY_OFF = "1";
    process.env.PREFETCH_INTEGRITY_DELTA_SEC = "30";
    process.env.PREFETCH_INTEGRITY_DELTA_SEC_BITRATE = "120";
    const s = getPrefetchSettings();
    expect(s.integrityEnabled).toBe(false);
    expect(s.integrityDeltaSec).toBe(30);
    expect(s.integrityBitrateDeltaSec).toBe(120);
    // 判官入口(prefetchCache)读到的就是这套值。
    expect(prefetchIntegrityConfig()).toEqual({
      enabled: false,
      deltaSec: 30,
      bitrateDeltaSec: 120,
    });
  });

  it("③ 插件配置优先于 env:UI 保存过后 env 不再覆盖", () => {
    process.env.PREFETCH_INTEGRITY_DELTA_SEC = "30";
    setPrefetchSettings({ integrityDeltaSec: 45 });
    expect(getPrefetchSettings().integrityDeltaSec).toBe(45);
    expect(prefetchIntegrityConfig().deltaSec).toBe(45);
    // 配置显式关了判官,即使 env 没设 OFF 也关闭。
    setPrefetchSettings({ integrityEnabled: false });
    expect(prefetchIntegrityConfig().enabled).toBe(false);
  });

  it("④ 越界值 clamp 到范围端(单字段坏不掉整包)", () => {
    const s = setPrefetchSettings({
      lookahead: 99, // > 5 ⇒ 5
      concurrency: 0, // < 1 ⇒ 1
      budgetRatio: 2, // > 1 ⇒ 1
      deadlineSec: -5, // < 10 ⇒ 10
      stallSec: 9999, // > 300 ⇒ 300
      entryTtlSec: 1, // < 60 ⇒ 60
      maxAltSources: 100, // > 8 ⇒ 8
      integrityDeltaSec: 0, // < 1 ⇒ 1
      integrityBitrateDeltaSec: 99999, // > 1800 ⇒ 1800
      minAudioKB: 1, // < 8 ⇒ 8
      precheckWaitMs: 99999, // > 9000 ⇒ 9000
    });
    expect(s.lookahead).toBe(5);
    expect(s.concurrency).toBe(1);
    expect(s.budgetRatio).toBe(1);
    expect(s.deadlineSec).toBe(10);
    expect(s.stallSec).toBe(300);
    expect(s.entryTtlSec).toBe(60);
    expect(s.maxAltSources).toBe(8);
    expect(s.integrityDeltaSec).toBe(1);
    expect(s.integrityBitrateDeltaSec).toBe(1800);
    expect(s.minAudioKB).toBe(8);
    expect(s.precheckWaitMs).toBe(9000);
    // 下界 0:precheckWaitMs=0 是允许的「关闭起播前预检」。
    expect(setPrefetchSettings({ precheckWaitMs: 0 }).precheckWaitMs).toBe(0);
  });

  it("⑤ 合并语义:只改带上来的字段,其余保持现值,且落库 plugins 表即时生效", () => {
    setPrefetchSettings({ lookahead: 3, integrityDeltaSec: 40 });
    const s = setPrefetchSettings({ stallSec: 90 });
    expect(s.lookahead).toBe(3); // 保持
    expect(s.integrityDeltaSec).toBe(40); // 保持
    expect(s.stallSec).toBe(90); // 新值
    expect(getPrefetchSettings()).toEqual(s); // 读回一致
    const row = pluginRow()!;
    expect(row.enabled).toBe(1);
    const stored = JSON.parse(row.config);
    expect(stored.lookahead).toBe(3);
    expect(stored.integrityDeltaSec).toBe(40);
    expect(stored.stallSec).toBe(90);
  });

  it("⑥ 插件 config 坏 JSON 回落 env/默认(不抛、不坏包)", () => {
    setPrefetchSettings({ lookahead: 2 });
    writePluginConfig("{not-json");
    expect(getPrefetchSettings().lookahead).toBe(1); // 回落默认
  });

  it("⑦ 非数值字段被忽略(不写进 next,不污染别的字段)", () => {
    const s = setPrefetchSettings({ lookahead: 2, stallSec: "abc" as any });
    expect(s.lookahead).toBe(2);
    expect(s.stallSec).toBe(30); // 默认,没被 "abc" 污染
  });

  it("⑧ 恢复默认:清空插件 config ⇒ 回落 env/默认", () => {
    process.env.PREFETCH_INTEGRITY_DELTA_SEC = "25";
    setPrefetchSettings({ lookahead: 4, integrityDeltaSec: 40 });
    const s = resetPrefetchSettings();
    expect(s.lookahead).toBe(1);
    expect(s.concurrency).toBe(1);
    expect(s.integrityDeltaSec).toBe(25); // env 兜底回来了
    expect(JSON.parse(pluginRow()!.config)).toEqual({});
  });

  it("⑨ 范围规格表自洽:min ≤ def ≤ max(前端同范围校验的依据)+ 新默认 8/15", () => {
    for (const [k, spec] of Object.entries(PREFETCH_NUM_SPECS)) {
      expect(spec.min, k).toBeLessThanOrEqual(spec.def);
      expect(spec.def, k).toBeLessThanOrEqual(spec.max);
    }
    expect(PREFETCH_NUM_SPECS.integrityDeltaSec.def).toBe(8);
    expect(PREFETCH_NUM_SPECS.integrityBitrateDeltaSec.def).toBe(15);
  });

  it("⑩ 插件配置值为非有限数(字符串/NaN) ⇒ 该字段回落 env,其余字段不受影响", () => {
    process.env.PREFETCH_INTEGRITY_DELTA_SEC = "30";
    writePluginConfig(JSON.stringify({ lookahead: 2, integrityDeltaSec: "abc" }));
    const s = getPrefetchSettings();
    expect(s.integrityDeltaSec).toBe(30); // 坏值 ⇒ env 兜底(不是 NaN、不是默认)
    expect(s.lookahead).toBe(2); // 同包里别的字段照常生效
  });

  it("⑪ env 值非有限数 ⇒ 回落模块默认(不让 NaN 漏进配置)", () => {
    process.env.PREFETCH_INTEGRITY_DELTA_SEC = "abc";
    process.env.PREFETCH_INTEGRITY_DELTA_SEC_BITRATE = "not-a-number";
    const s = getPrefetchSettings();
    expect(s.integrityDeltaSec).toBe(8);
    expect(s.integrityBitrateDeltaSec).toBe(15);
  });

  it("⑫ 插件配置值为空字符串 ⇒ 视为未设置,继续走 env/默认", () => {
    process.env.PREFETCH_INTEGRITY_DELTA_SEC = "30";
    writePluginConfig(JSON.stringify({ integrityDeltaSec: "" }));
    expect(getPrefetchSettings().integrityDeltaSec).toBe(30);
  });

  it("⑬ setPrefetchSettings(null/undefined/非对象) ⇒ 当作空 patch,现值一个字段都不改", () => {
    setPrefetchSettings({ lookahead: 3, stallSec: 90 });
    for (const bad of [null, undefined, 42, "x", [] as any]) {
      const s = setPrefetchSettings(bad as any);
      expect(s.lookahead).toBe(3);
      expect(s.stallSec).toBe(90);
    }
  });

  it("⑭ 非整数字段不做四舍五入(budgetRatio 保留原小数,只 clamp 不取整)", () => {
    expect(setPrefetchSettings({ budgetRatio: 0.37 }).budgetRatio).toBe(0.37);
    // 越界仍 clamp,且 clamp 结果同样不取整(不是 0.37→0 / 1.5→2)。
    expect(setPrefetchSettings({ budgetRatio: 1.5 }).budgetRatio).toBe(1);
    expect(setPrefetchSettings({ budgetRatio: 0.05 }).budgetRatio).toBe(0.1);
  });

  it("⑮ 写入时强制插件行 enabled=1(不可停用)", () => {
    writePluginConfig({}, 0);
    expect(pluginRow()!.enabled).toBe(0);
    setPrefetchSettings({ lookahead: 2 });
    expect(pluginRow()!.enabled).toBe(1);
    expect(getPrefetchSettings().lookahead).toBe(2);
  });

  it("⑯ 保留插件 config 里未来新增的未知字段(向前兼容)", () => {
    writePluginConfig({ futureField: "keep-me", lookahead: 3 });
    setPrefetchSettings({ stallSec: 45 });
    const stored = JSON.parse(pluginRow()!.config);
    expect(stored.futureField).toBe("keep-me");
    expect(stored.lookahead).toBe(3);
    expect(stored.stallSec).toBe(45);
  });
});
