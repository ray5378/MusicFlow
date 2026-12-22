import "../plugins/_env.js";
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import fs from "node:fs";
import { initDatabase, sqlite } from "../../src/db/index.js";
import { _resetSettingsCacheForTest } from "../../src/services/settings.js";
import {
  HEAP_LIMIT_DEFAULT_MB,
  HEAP_LIMIT_FILE_NAME,
  HEAP_LIMIT_SETTING_KEY,
  effectiveHeapLimitMB,
  getHeapLimitMB,
  heapLimitFilePath,
  parseHeapLimitMB,
  setHeapLimitMB,
  syncHeapLimitFileOnBoot,
  writeHeapLimitFile,
} from "../../src/services/system/heapLimit.js";

beforeAll(() => {
  initDatabase();
});

beforeEach(() => {
  try {
    fs.rmSync(heapLimitFilePath(), { force: true });
  } catch {
    /* ignore */
  }
  sqlite.prepare("DELETE FROM settings WHERE key = ?").run(HEAP_LIMIT_SETTING_KEY);
  _resetSettingsCacheForTest();
});

describe("主进程堆上限设置(设置页可配 + data/heap-limit.txt + entrypoint 读取)", () => {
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
    expect(heapLimitFilePath().endsWith(HEAP_LIMIT_FILE_NAME)).toBe(true);
  });

  it("保存:落 settings 表 + 原子写 data/heap-limit.txt;非法输入 fail-closed", () => {
    const ok = setHeapLimitMB(320);
    expect(ok).toEqual({ ok: true, heapLimitMB: 320 });
    expect(getHeapLimitMB()).toBe(320);
    expect(fs.readFileSync(heapLimitFilePath(), "utf8")).toBe("320\n");

    const bad = setHeapLimitMB(0);
    expect(bad.ok).toBe(false);
    // 非法值不改设置、不覆盖文件
    _resetSettingsCacheForTest();
    expect(getHeapLimitMB()).toBe(320);
    expect(fs.readFileSync(heapLimitFilePath(), "utf8")).toBe("320\n");

    // 设置表里存了非法值(手改/旧数据)也回退默认,不崩溃
    sqlite
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)")
      .run(HEAP_LIMIT_SETTING_KEY, "99999", new Date().toISOString());
    _resetSettingsCacheForTest();
    expect(getHeapLimitMB()).toBe(256);
  });

  it("syncHeapLimitFileOnBoot:文件缺失/漂移时按 settings 真源补齐", () => {
    setHeapLimitMB(384);
    fs.rmSync(heapLimitFilePath(), { force: true });
    syncHeapLimitFileOnBoot();
    expect(fs.readFileSync(heapLimitFilePath(), "utf8")).toBe("384\n");

    writeHeapLimitFile(128);
    expect(fs.readFileSync(heapLimitFilePath(), "utf8")).toBe("128\n");
    syncHeapLimitFileOnBoot();
    expect(fs.readFileSync(heapLimitFilePath(), "utf8")).toBe("384\n");
  });

  it("effectiveHeapLimitMB:返回当前进程 V8 堆上限(>0)", () => {
    expect(effectiveHeapLimitMB()).toBeGreaterThan(0);
  });
});
