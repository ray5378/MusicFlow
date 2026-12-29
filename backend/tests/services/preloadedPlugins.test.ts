import "../plugins/_env.js";
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initDatabase, sqlite } from "../../src/db/index.js";
import { _resetSettingsCacheForTest } from "../../src/services/settings.js";
import {
  PRELOADED_PLUGINS_SEEDED_KEY,
  seedPreloadedPlugins,
} from "../../src/services/system/preloadedPlugins.js";
import { getDataDir } from "../../src/utils/env.js";

beforeAll(() => {
  initDatabase();
});

beforeEach(() => {
  sqlite.prepare("DELETE FROM settings WHERE key = ?").run(PRELOADED_PLUGINS_SEEDED_KEY);
  _resetSettingsCacheForTest();
  fs.rmSync(path.join(getDataDir(), "plugins"), { recursive: true, force: true });
});

function mkSrc(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-preload-src-"));
  fs.mkdirSync(path.join(root, "plug-a"), { recursive: true });
  fs.writeFileSync(path.join(root, "plug-a", "plugin.json"), "{}");
  fs.mkdirSync(path.join(root, "plug-b"), { recursive: true });
  fs.writeFileSync(path.join(root, "plug-b", "plugin.json"), "{}");
  return root;
}

describe("预装插件首次播种(settings.plugins.preloaded_seeded_v1)", () => {
  it("首次:复制镜像内缺失的预装插件到 data/plugins 并写 DB 标记", () => {
    const src = mkSrc();
    try {
      const r = seedPreloadedPlugins({ srcRoot: src });
      expect(r.seeded).toBe(true);
      expect(r.copied.sort()).toEqual(["plug-a", "plug-b"]);
      expect(fs.existsSync(path.join(getDataDir(), "plugins", "plug-a", "plugin.json"))).toBe(true);
      const row = sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(PRELOADED_PLUGINS_SEEDED_KEY) as any;
      expect(row?.value).toBe("1");
    } finally {
      fs.rmSync(src, { recursive: true, force: true });
    }
  });

  it("已置位后不再播种:用户卸载/升级过的插件不复活、不覆盖", () => {
    const src = mkSrc();
    try {
      seedPreloadedPlugins({ srcRoot: src });
      // 模拟用户删除 plug-a、升级 plug-b 内容
      fs.rmSync(path.join(getDataDir(), "plugins", "plug-a"), { recursive: true, force: true });
      fs.writeFileSync(path.join(getDataDir(), "plugins", "plug-b", "plugin.json"), '{"v":2}');
      const r2 = seedPreloadedPlugins({ srcRoot: src });
      expect(r2.seeded).toBe(false);
      expect(r2.copied).toEqual([]);
      expect(fs.existsSync(path.join(getDataDir(), "plugins", "plug-a"))).toBe(false);
      expect(fs.readFileSync(path.join(getDataDir(), "plugins", "plug-b", "plugin.json"), "utf8")).toBe('{"v":2}');
    } finally {
      fs.rmSync(src, { recursive: true, force: true });
    }
  });

  it("源目录不存在时直接跳过(不写标记,便于后续镜像新增预装插件)", () => {
    const r = seedPreloadedPlugins({ srcRoot: path.join(os.tmpdir(), "mf-no-such-preload-dir") });
    expect(r.seeded).toBe(false);
    const row = sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(PRELOADED_PLUGINS_SEEDED_KEY) as any;
    expect(row).toBeUndefined();
  });
});
