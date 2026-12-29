import "../plugins/_env.js";
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { initDatabase, sqlite } from "../../src/db/index.js";
import { _resetSettingsCacheForTest } from "../../src/services/settings.js";
import {
  HEAP_LIMIT_DEFAULT_MB,
  HEAP_LIMIT_SETTING_KEY,
  effectiveHeapLimitMB,
  getHeapLimitMB,
  parseHeapLimitMB,
  setHeapLimitMB,
} from "../../src/services/system/heapLimit.js";

beforeAll(() => {
  initDatabase();
});

beforeEach(() => {
  sqlite.prepare("DELETE FROM settings WHERE key = ?").run(HEAP_LIMIT_SETTING_KEY);
  _resetSettingsCacheForTest();
});

describe("主进程堆上限设置(设置页可配 + settings 真源 + entrypoint 直读 DB)", () => {
  it("parseHeapLimitMB:只接受 128–1024 的整数", () => {
    expect(parseHeapLimitMB(256)).toBe(256);
    expect(parseHeapLimitMB("512")).toBe(512);
    expect(parseHeapLimitMB(128)).toBe(128);
    expect(parseHeapLimitMB(1024)).toBe(1024);
    expect(parseHeapLimitMB(127)).toBeNull();
    expect(parseHeapLimitMB(1025)).toBeNull();
    expect(parseHeapLimitMB(256.5)).toBeNull();
    expect(parseHeapLimitMB("abc")).toBeNull();
    expect(parseHeapLimitMB("")).toBeNull();
    expect(parseHeapLimitMB(null)).toBeNull();
  });

  it("默认值 256MB(未配置/非法配置回退默认)", () => {
    expect(HEAP_LIMIT_DEFAULT_MB).toBe(256);
    expect(getHeapLimitMB()).toBe(256);
  });

  it("保存:只落 settings 表;非法输入 fail-closed", () => {
    const ok = setHeapLimitMB(320);
    expect(ok).toEqual({ ok: true, heapLimitMB: 320 });
    expect(getHeapLimitMB()).toBe(320);

    const bad = setHeapLimitMB(0);
    expect(bad.ok).toBe(false);
    _resetSettingsCacheForTest();
    expect(getHeapLimitMB()).toBe(320);

    // 设置表里存了非法值(手改/旧数据)也回退默认,不崩溃
    sqlite
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)")
      .run(HEAP_LIMIT_SETTING_KEY, "99999", new Date().toISOString());
    _resetSettingsCacheForTest();
    expect(getHeapLimitMB()).toBe(256);
  });

  it("entrypoint 只读脚本:直读 settings 表输出合法值,缺失/非法不输出", () => {
    const script = path.resolve(process.cwd(), "scripts/read-heap-limit.cjs");
    const run = () =>
      spawnSync(process.execPath, [script], {
        env: { ...process.env },
        encoding: "utf8",
      }).stdout.trim();

    setHeapLimitMB(384);
    expect(run()).toBe("384");

    sqlite
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)")
      .run(HEAP_LIMIT_SETTING_KEY, "abc", new Date().toISOString());
    expect(run()).toBe("");

    sqlite.prepare("DELETE FROM settings WHERE key = ?").run(HEAP_LIMIT_SETTING_KEY);
    expect(run()).toBe("");
  });

  it("effectiveHeapLimitMB:返回当前进程 V8 堆上限(>0)", () => {
    expect(effectiveHeapLimitMB()).toBeGreaterThan(0);
  });
});
