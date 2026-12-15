// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "../plugins/_env.js";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initDatabase, sqlite } from "../../src/db/index.js";
import {
  registerBuiltinPlugins,
  runDefaultOffCleanupPluginMigration,
  seedPluginRows,
} from "../../src/plugins/builtins.js";
import { registerPlugin, unregisterPlugin } from "../../src/plugins/registry.js";

const ID = "fake-default-off-cleaner";
const KEY = "plugin.default_off_cleanup_v1";

function clearMarker(): void {
  sqlite.prepare("DELETE FROM settings WHERE key = ?").run(KEY);
}
function marker(): string | undefined {
  return (sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(KEY) as any)?.value;
}
function enabled(): boolean {
  const row = sqlite.prepare("SELECT enabled FROM plugins WHERE name = ?").get(ID) as any;
  return row?.enabled === 1;
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  registerBuiltinPlugins();
  sqlite.prepare("DELETE FROM plugins WHERE name = ?").run(ID);
  registerPlugin(
    {
      id: ID,
      name: "Fake Cleaner",
      version: "1.0.0",
      type: "source",
      description: "测试用清理插件",
      capabilities: ["playlistCleanup"],
      defaultEnabled: false,
      configSchema: [],
    } as any,
    {} as any,
  );
  seedPluginRows();
});

afterAll(() => {
  unregisterPlugin(ID);
  sqlite.prepare("DELETE FROM plugins WHERE name = ?").run(ID);
  clearMarker();
});

describe("A4 defaultOff 清理插件一次性迁移", () => {
  it("seedPluginRows 不提前迁移；外置插件登记后显式迁移只执行一次", () => {
    clearMarker();
    // 模拟历史版本：已安装且被用户以 enabled=1 写入库
    sqlite.prepare("UPDATE plugins SET enabled = 1 WHERE name = ?").run(ID);

    // 1) 内置行播种（及外置尚未登记时）不得提前迁移/写标记，否则会漏掉外置清理插件
    seedPluginRows();
    expect(enabled()).toBe(true);
    expect(marker()).toBeUndefined();

    // 2) 外置插件登记后显式迁移：关闭 enabled=1 的清理插件并写标记
    runDefaultOffCleanupPluginMigration();
    expect(enabled()).toBe(false);
    expect(marker()).toBe("1");

    // 3) 管理员手动重新启用后，再次调用迁移不覆盖（一次性）
    sqlite.prepare("UPDATE plugins SET enabled = 1 WHERE name = ?").run(ID);
    runDefaultOffCleanupPluginMigration();
    expect(enabled()).toBe(true);
  });
});
