// 内置「歌单清理」插件(原外置 playlist-cleaner 收编)行为测试:
//   - manifest 契约(id/type/capabilities/defaultEnabled/schedules/配置项)
//   - runDailyJob 清理可删歌单、阈值与开关生效、白名单不可删对象(用户自建/副本/固定保护/他人)
import "../plugins/_env.js";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initDatabase, sqlite } from "../../src/db/index.js";
import { registerBuiltinPlugins, seedPluginRows } from "../../src/plugins/builtins.js";
import { invalidatePluginCatalog, registerPlugin } from "../../src/plugins/registry.js";
import {
  PLAYLIST_CLEANER_PLUGIN_ID,
  playlistCleanerManifest,
  playlistCleanerPlugin,
  runPlaylistCleanup,
} from "../../src/services/plugin/playlistCleaner.js";
import { systemOwnerId } from "../../src/services/plugin/shared.js";

const FIXED_PROTECTED_ID = "pl-fixed-clean";

function seedPlaylistRow(id: string, owner: string, extra: Record<string, any> = {}, songCount = 0) {
  const now = new Date().toISOString();
  sqlite
    .prepare(
      `INSERT INTO playlists (id, name, owner_id, is_public, comment, cover_art, source_url, source_platform, source_plugin, plugin_logical_id, external_id, sync_enabled, kind, song_count, created_at, updated_at)
       VALUES (?,?,?,1,'',NULL,?,?,?,?,NULL,0,'music',?,?,?)`,
    )
    .run(
      id,
      `PL ${id}`,
      owner,
      extra.sourceUrl ?? "https://example.com/chart",
      extra.sourcePlatform ?? "online",
      extra.sourcePlugin === null ? null : (extra.sourcePlugin ?? "chart-x"),
      extra.pluginLogicalId ?? null,
      songCount,
      now,
      now,
    );
}

function setCleanerConfig(cfg: Record<string, any>) {
  sqlite
    .prepare("UPDATE plugins SET enabled = 1, config = ? WHERE name = ?")
    .run(JSON.stringify(cfg), PLAYLIST_CLEANER_PLUGIN_ID);
  invalidatePluginCatalog();
}

function exists(id: string): boolean {
  return !!sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(id);
}

let adminId = "";

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  registerBuiltinPlugins();
  seedPluginRows();
  // 声明固定保护歌单的宿主插件(与 playlistGateway 的 findPlaylistDeclaration 对接)
  registerPlugin(
    {
      id: "test-fixed-host",
      name: "Test Fixed Host",
      version: "1.0.0",
      type: "recommender",
      capabilities: ["dailyPlaylist"],
      homePlaylistId: FIXED_PROTECTED_ID,
      configSchema: [],
    } as any,
    {} as any,
  );
  const now = new Date().toISOString();
  // initDatabase 已播种默认管理员(admin/admin),直接沿用其 id 作为 owner=system。
  adminId = systemOwnerId();
  expect(adminId).toBeTruthy();
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO users (id, username, password, salt, subsonic_salt, pass_enc, is_admin, is_active, email, created_at, updated_at) VALUES (?,?,'','s','ss','',0,1,'someone@example.com',?,?)",
    )
    .run("u-someone", "someone", now, now);
});

beforeEach(() => {
  vi.clearAllMocks();
  sqlite.prepare("DELETE FROM playlists").run();
  setCleanerConfig({ minSongs: 3, skipSourcePlaylists: false, skipRecommendPlaylists: false });
});

afterAll(() => {
  sqlite.prepare("DELETE FROM playlists").run();
  sqlite.prepare("UPDATE plugins SET enabled = 0 WHERE name = ?").run(PLAYLIST_CLEANER_PLUGIN_ID);
});

describe("内置歌单清理插件 manifest", () => {
  it("沿用外置插件 id 与契约(默认关闭、可定时、配置项齐全)", () => {
    expect(playlistCleanerManifest.id).toBe("playlist-cleaner");
    expect(playlistCleanerManifest.type).toBe("sync");
    expect(playlistCleanerManifest.capabilities).toEqual(["playlistCleanup"]);
    expect(playlistCleanerManifest.defaultEnabled).toBe(false);
    expect(playlistCleanerManifest.schedules).toBe(true);
    expect((playlistCleanerManifest.configSchema || []).map((f) => f.key)).toEqual(
      expect.arrayContaining(["minSongs", "skipSourcePlaylists", "skipRecommendPlaylists"]),
    );
    expect(typeof playlistCleanerPlugin.runDailyJob).toBe("function");
  });
});

describe("runDailyJob 清理行为", () => {
  it("删除阈值内可清理的插件共享歌单,保留超阈值/用户自建/副本/固定保护/他人歌单", async () => {
    seedPlaylistRow("pl-small-plugin", adminId, {}, 2);
    seedPlaylistRow("pl-big-plugin", adminId, {}, 10);
    seedPlaylistRow("pl-user-owned", adminId, { sourcePlugin: null }, 1);
    seedPlaylistRow("pl-copy-1", adminId, { pluginLogicalId: "pl-x", sourcePlugin: "chart-x" }, 1);
    seedPlaylistRow(FIXED_PROTECTED_ID, adminId, { sourcePlugin: "test-fixed-host" }, 1);
    seedPlaylistRow("pl-other-user", "u-someone", { sourcePlugin: "chart-x" }, 1);
    // 恰好等于阈值 → 删除(≤ 阈值)
    seedPlaylistRow("pl-threshold", adminId, {}, 3);

    const summary = await playlistCleanerPlugin.runDailyJob();

    expect(exists("pl-small-plugin")).toBe(false);
    expect(exists("pl-threshold")).toBe(false);
    expect(exists("pl-big-plugin")).toBe(true);
    expect(exists("pl-user-owned")).toBe(true);
    expect(exists("pl-copy-1")).toBe(true);
    expect(exists(FIXED_PROTECTED_ID)).toBe(true);
    expect(exists("pl-other-user")).toBe(true);
    expect(summary).toContain("删除 2 个");
  });

  it("skipSourcePlaylists=true 时全部平台同步歌单跳过(空操作)", async () => {
    seedPlaylistRow("pl-small-plugin", adminId, {}, 1);
    setCleanerConfig({ minSongs: 3, skipSourcePlaylists: true, skipRecommendPlaylists: true });
    const summary = await playlistCleanerPlugin.runDailyJob();
    expect(exists("pl-small-plugin")).toBe(true);
    expect(summary).toContain("删除 0 个");
  });

  it("minSongs 配置缺失/非法 → 回落默认 5", async () => {
    seedPlaylistRow("pl-five", adminId, {}, 5);
    seedPlaylistRow("pl-six", adminId, {}, 6);
    setCleanerConfig({ skipSourcePlaylists: false, skipRecommendPlaylists: false });
    await playlistCleanerPlugin.runDailyJob();
    expect(exists("pl-five")).toBe(false);
    expect(exists("pl-six")).toBe(true);
  });

  it("runPlaylistCleanup 直接调用同样执行白名单与阈值", () => {
    seedPlaylistRow("pl-direct", adminId, {}, 0);
    const summary = runPlaylistCleanup(0, false, false);
    expect(exists("pl-direct")).toBe(false);
    expect(summary).toContain("共检查 1 个插件歌单");
  });
});
