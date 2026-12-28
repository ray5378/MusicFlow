// MUST be the first import: redirects DATA_DIR / DB to an isolated temp dir.
import "../plugins/_env.js";

// 内置插件永久启用（2026-12-29 用户裁决）：
//   - 启动播种每次把内置行 enabled 拉回 1（历史被关过的自动恢复），新建行一律 1；
//   - 外置插件仍按 manifest.defaultEnabled 初始化，播种不改写其既有启停状态；
//   - 旧「默认关闭清理插件」一次性迁移已移除。
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initDatabase, sqlite } from "../../src/db/index.js";
import { registerBuiltinPlugins, seedPluginRows } from "../../src/plugins/builtins.js";
import { registerPlugin, unregisterPlugin } from "../../src/plugins/registry.js";

const EXT_OFF = "fake-ext-default-off";
const EXT_ON = "fake-ext-default-on";

function enabled(name: string): boolean {
  const row = sqlite.prepare("SELECT enabled FROM plugins WHERE name = ?").get(name) as any;
  return row?.enabled === 1;
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  registerBuiltinPlugins();
  for (const id of [EXT_OFF, EXT_ON]) {
    sqlite.prepare("DELETE FROM plugins WHERE name = ?").run(id);
  }
  registerPlugin(
    {
      id: EXT_OFF,
      name: "Fake External Off",
      version: "1.0.0",
      type: "source",
      description: "测试用外置插件（默认关闭）",
      capabilities: [],
      defaultEnabled: false,
      configSchema: [],
    } as any,
    {} as any,
  );
  registerPlugin(
    {
      id: EXT_ON,
      name: "Fake External On",
      version: "1.0.0",
      type: "source",
      description: "测试用外置插件（默认开启）",
      capabilities: [],
      defaultEnabled: true,
      configSchema: [],
    } as any,
    {} as any,
  );
  seedPluginRows();
});

afterAll(() => {
  for (const id of [EXT_OFF, EXT_ON]) {
    unregisterPlugin(id);
    sqlite.prepare("DELETE FROM plugins WHERE name = ?").run(id);
  }
});

describe("内置插件永久启用（启动播种强制拉回）", () => {
  it("被关过的内置行在下次 seed 时拉回 enabled=1（含歌单清理）", () => {
    for (const id of ["core-smart-shuffle", "core-song-group", "playlist-cleaner", "daily-recommend"]) {
      sqlite.prepare("UPDATE plugins SET enabled = 0 WHERE name = ?").run(id);
      expect(enabled(id)).toBe(false);
    }
    seedPluginRows();
    for (const id of ["core-smart-shuffle", "core-song-group", "playlist-cleaner", "daily-recommend"]) {
      expect(enabled(id)).toBe(true);
    }
  });

  it("新建内置行一律 enabled=1（不再受 defaultEnabled=false 影响）", () => {
    // 删除内置行后重新播种：缺失行按 enabled=1 插入
    sqlite.prepare("DELETE FROM plugins WHERE name = ?").run("core-monitor");
    sqlite.prepare("DELETE FROM plugins WHERE name = ?").run("playlist-cleaner");
    seedPluginRows();
    expect(enabled("core-monitor")).toBe(true);
    expect(enabled("playlist-cleaner")).toBe(true);
  });

  it("外置插件仍按 manifest.defaultEnabled 初始化，播种不改写其启停状态", () => {
    expect(enabled(EXT_OFF)).toBe(false);
    expect(enabled(EXT_ON)).toBe(true);
    // 管理员把外置插件关掉后，seed 不会擅自拉回
    sqlite.prepare("UPDATE plugins SET enabled = 0 WHERE name = ?").run(EXT_ON);
    seedPluginRows();
    expect(enabled(EXT_ON)).toBe(false);
  });

  it("旧默认关闭迁移标记与迁移逻辑已移除：不写 plugin.default_off_cleanup_v1", () => {
    seedPluginRows();
    const row = sqlite.prepare("SELECT value FROM settings WHERE key = ?").get("plugin.default_off_cleanup_v1") as any;
    expect(row).toBeUndefined();
  });
});
