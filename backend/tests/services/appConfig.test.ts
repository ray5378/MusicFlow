import { describe, it, expect, beforeEach } from "vitest";
import { sqlite } from "../../src/db/index.js";
import { _resetSettingsCacheForTest } from "../../src/services/settings.js";
import { CORS_ORIGINS_KEY, corsOrigins, saveAppConfig } from "../../src/services/appConfig.js";

// 应用级可运营配置：设置表优先 + 环境变量兜底。每个测试文件自带独立库（setup.ts）。
// 播放历史保留天数已迁至 core-smart-shuffle 插件配置（见 services/smartShuffle/config.ts）。
describe("appConfig（设置表优先 + env 兜底）", () => {
  beforeEach(() => {
    sqlite.prepare("DELETE FROM settings WHERE key IN (?, ?)").run(CORS_ORIGINS_KEY, "app.playHistoryRetentionDays");
    _resetSettingsCacheForTest();
  });

  it("corsOrigins：设置值为 JSON 数组串时解析并 trim/filter", () => {
    sqlite.prepare("INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)")
      .run(CORS_ORIGINS_KEY, JSON.stringify([" https://a.com ", "", "https://b.com"]), new Date().toISOString());
    _resetSettingsCacheForTest();
    expect(corsOrigins()).toEqual(["https://a.com", "https://b.com"]);
  });

  it("corsOrigins：历史值逗号串回落", () => {
    sqlite.prepare("INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)")
      .run(CORS_ORIGINS_KEY, "https://a.com, https://b.com ,", new Date().toISOString());
    _resetSettingsCacheForTest();
    expect(corsOrigins()).toEqual(["https://a.com", "https://b.com"]);
  });

  it("corsOrigins：非数组 JSON 也按逗号串处理", () => {
    sqlite.prepare("INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)")
      .run(CORS_ORIGINS_KEY, "123", new Date().toISOString());
    _resetSettingsCacheForTest();
    expect(corsOrigins()).toEqual(["123"]);
  });

  it("saveAppConfig：corsOrigins 白名单只收 * 与 http(s)，去重", () => {
    const out = saveAppConfig({ corsOrigins: ["https://a.com", "*", "ftp://bad", "javascript:x", " https://a.com "] });
    expect(out.corsOrigins).toEqual(["https://a.com", "*"]);
    expect(corsOrigins()).toEqual(["https://a.com", "*"]);
  });

  it("saveAppConfig：corsOrigins 字符串按换行/逗号切分", () => {
    const out = saveAppConfig({ corsOrigins: "https://a.com\nhttps://b.com, *" });
    expect(out.corsOrigins).toEqual(["https://a.com", "https://b.com", "*"]);
  });

  it("saveAppConfig：旧 playHistoryRetentionDays 补丁被忽略，不写 settings 键", () => {
    const out = saveAppConfig({ playHistoryRetentionDays: 30 }) as Record<string, unknown>;
    expect(out.corsOrigins).toEqual(corsOrigins());
    expect("playHistoryRetentionDays" in out).toBe(false);
    const row = sqlite.prepare("SELECT value FROM settings WHERE key = ?").get("app.playHistoryRetentionDays") as
      | { value: string }
      | undefined;
    expect(row).toBeUndefined();
  });

  it("saveAppConfig：空补丁回读当前值，不写库", () => {
    const before = corsOrigins();
    const out = saveAppConfig({});
    expect(out.corsOrigins).toEqual(before);
  });
});
