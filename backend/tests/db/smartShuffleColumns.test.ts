// 老库升级:smartShuffleColumns 补列/补表/回填/推荐池唯一键迁移必须幂等。
// 用独立内存库模拟「历史库」,不依赖 setup 的 DATA_DIR。
import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { ensureSmartShuffleColumns } from "../../src/db/smartShuffleColumns.js";

function cols(sqlite: Database.Database, table: string): string[] {
  return (sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
}

function legacyDb(): Database.Database {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE playlists (id TEXT PRIMARY KEY, name TEXT, owner_id TEXT, is_public INTEGER DEFAULT 0,
      source_platform TEXT, external_id TEXT, sync_enabled INTEGER DEFAULT 0, favorite INTEGER DEFAULT 0);
    CREATE TABLE play_history (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, song_id TEXT, played_at TEXT);
    CREATE TABLE recommend_pool (id INTEGER PRIMARY KEY AUTOINCREMENT, source_type TEXT NOT NULL,
      source_id TEXT NOT NULL, source_name TEXT DEFAULT '', user_id TEXT NOT NULL, enabled INTEGER DEFAULT 1);
    CREATE TABLE device_queues (device_id TEXT PRIMARY KEY, items_json TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE local_queues (peer_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, items_json TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE group_queues (group_id TEXT PRIMARY KEY, items_json TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT DEFAULT '');
    CREATE UNIQUE INDEX idx_recommend_pool_unique ON recommend_pool(source_type, source_id);
  `);
  sqlite.exec(`
    INSERT INTO users (id, username, created_at, updated_at) VALUES
      ('u1', 'alice', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
      ('u2', 'bob',   '2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z');
    INSERT INTO play_history (user_id, song_id, played_at) VALUES
      ('u1', 's1', '2026-03-01T00:00:00.000Z'),
      ('u1', 's2', '2026-04-01T00:00:00.000Z');
    -- 已有的插件用户副本:id=<logical>:<owner>,且带了应归零的全局字段
    INSERT INTO playlists (id, name, owner_id, is_public, source_platform, external_id, sync_enabled, favorite)
      VALUES ('pl-daily-roam:u1', '今日漫游', 'u1', 0, 'mixed', 'ext-1', 1, 1),
             ('pl-daily-roam:u2', '今日漫游', 'u1', 0, 'mixed', 'ext-2', 1, 1);
    INSERT INTO recommend_pool (source_type, source_id, user_id) VALUES ('playlist', 'p1', 'u1');
  `);
  return sqlite;
}

describe("smartShuffleColumns 老库升级", () => {
  it("补列/补表 + last_active_at 回填 + 副本字段归零 + 推荐池唯一键迁移,且幂等", () => {
    const sqlite = legacyDb();
    ensureSmartShuffleColumns(sqlite as any);
    // 幂等:再跑一次不报错
    expect(() => ensureSmartShuffleColumns(sqlite as any)).not.toThrow();

    expect(cols(sqlite, "users")).toContain("last_active_at");
    expect(cols(sqlite, "playlists")).toContain("plugin_logical_id");
    for (const c of ["owner_user_id", "source_playlist_id", "shuffle_order_json", "shuffle_pos", "shuffle_len", "queue_rev"]) {
      expect(cols(sqlite, "device_queues")).toContain(c);
      expect(cols(sqlite, "group_queues")).toContain(c);
    }
    // local_queues 复用 user_id,不加 owner_user_id
    for (const c of ["source_playlist_id", "shuffle_order_json", "shuffle_pos", "shuffle_len", "queue_rev"]) {
      expect(cols(sqlite, "local_queues")).toContain(c);
    }
    expect(cols(sqlite, "local_queues")).not.toContain("owner_user_id");

    // 新表建出
    const tables = (sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]).map((r) => r.name);
    expect(tables).toEqual(
      expect.arrayContaining([
        "plugin_playlist_user_state",
        "plugin_auto_match_jobs",
        "plugin_playlist_snapshots",
        "keyword_roam_user_state",
      ]),
    );

    // last_active_at:u1 取 max(played_at),u2 无历史用 created_at
    const u1 = sqlite.prepare("SELECT last_active_at FROM users WHERE id='u1'").get() as any;
    const u2 = sqlite.prepare("SELECT last_active_at FROM users WHERE id='u2'").get() as any;
    expect(u1.last_active_at).toBe("2026-04-01T00:00:00.000Z");
    expect(u2.last_active_at).toBe("2026-02-01T00:00:00.000Z");

    // 副本回填 plugin_logical_id 且字段归零;owner 不匹配的不回填
    const copy = sqlite.prepare("SELECT * FROM playlists WHERE id='pl-daily-roam:u1'").get() as any;
    expect(copy.plugin_logical_id).toBe("pl-daily-roam");
    expect(copy.source_platform).toBeNull();
    expect(copy.external_id).toBeNull();
    expect(copy.sync_enabled).toBe(0);
    expect(copy.favorite).toBe(0);
    const mismatch = sqlite.prepare("SELECT plugin_logical_id FROM playlists WHERE id='pl-daily-roam:u2'").get() as any;
    expect(mismatch.plugin_logical_id).toBeNull();

    // 推荐池唯一键:(user_id, source_type, source_id),旧索引已移除,其他用户可加同一来源
    const idx = (sqlite.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as any[]).map((r) => r.name);
    expect(idx).not.toContain("idx_recommend_pool_unique");
    expect(idx).toContain("uq_recommend_pool_user_source");
    expect(() =>
      sqlite.prepare("INSERT INTO recommend_pool (source_type, source_id, user_id) VALUES ('playlist','p1','u2')").run(),
    ).not.toThrow();
    expect(() =>
      sqlite.prepare("INSERT INTO recommend_pool (source_type, source_id, user_id) VALUES ('playlist','p1','u1')").run(),
    ).toThrow();
  });

  it("回填标记只跑一次:已有 last_active_at 不被覆盖", () => {
    const sqlite = legacyDb();
    ensureSmartShuffleColumns(sqlite as any);
    sqlite.prepare("UPDATE users SET last_active_at = '2026-12-01T00:00:00.000Z' WHERE id = 'u1'").run();
    ensureSmartShuffleColumns(sqlite as any);
    const u1 = sqlite.prepare("SELECT last_active_at FROM users WHERE id='u1'").get() as any;
    expect(u1.last_active_at).toBe("2026-12-01T00:00:00.000Z");
  });
});
