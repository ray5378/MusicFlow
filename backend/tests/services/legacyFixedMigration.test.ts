// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { sqlite, initDatabase } from "../../src/db/index.js";
import { registerPlugin, unregisterPlugin } from "../../src/plugins/registry.js";
import { registerBuiltinPlugins } from "../../src/plugins/builtins.js";
import {
  migrateLegacySharedFixedRow,
  migrateLegacySharedFixedRows,
  legacyFixedCandidateIds,
} from "../../src/services/smartShuffle/legacyMigration.js";
import { readSnapshot } from "../../src/services/smartShuffle/snapshots.js";
import { localDateStr, physicalPlaylistId } from "../../src/services/smartShuffle/userPlaylists.js";
import { generateDailyForUser, FIXED_TODAY_ID } from "../../src/services/plugin/dailyRecommend.js";
import { systemOwnerId } from "../../src/services/plugin/shared.js";

const TODAY = localDateStr();
const YESTERDAY = localDateStr(new Date(Date.now() - 24 * 3600 * 1000));

function sql(q: string, ...p: any[]) {
  const st = sqlite.prepare(q);
  const placeholders = (q.match(/\?/g) || []).length;
  if (p.length > 0 || placeholders === 0) return st.run(...p);
  return { run: (...args: any[]) => st.run(...args) };
}
function get(q: string, ...p: any[]) {
  return sqlite.prepare(q).get(...p) as any;
}

function activateUsers(...ids: string[]) {
  sql("UPDATE users SET is_active = 0");
  for (const id of ids) {
    sql("UPDATE users SET is_active = 1, last_active_at = ?, created_at = ? WHERE id = ?").run(
      new Date().toISOString(),
      new Date().toISOString(),
      id,
    );
  }
}

function seedLegacy(logicalId: string, opts: { updatedAt?: string; items?: Array<{ songId?: string; extTitle?: string }> } = {}) {
  const now = opts.updatedAt || new Date().toISOString();
  const owner = systemOwnerId() || "u-admin";
  sql(
    `INSERT INTO playlists (id, name, owner_id, is_public, comment, cover_art, source_url, source_platform,
       source_plugin, external_id, sync_enabled, favorite, plugin_logical_id, kind, created_at, updated_at)
     VALUES (?, ?, ?, 1, ?, NULL, NULL, '', NULL, NULL, 0, 0, NULL, 'music', ?, ?)`,
  ).run(logicalId, `旧-${logicalId}`, owner, `[daily-recommend] ${localDateStr(new Date(now))}`, now, now);
  const items = opts.items || [{ songId: "s-1" }, { extTitle: "未匹配外部曲" }];
  items.forEach((it, i) => {
    sql(
      `INSERT INTO playlist_songs (playlist_id, song_id, position, playable, external_song_id, external_title,
         external_artist, external_album, external_duration, unavailable_reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      logicalId,
      it.songId ?? null,
      i,
      it.songId ? 1 : 0,
      it.songId ? null : "ext-1",
      it.songId ? null : it.extTitle || "x",
      it.songId ? null : "外部歌手",
      it.songId ? null : "外部专辑",
      it.songId ? null : 180000,
      it.songId ? null : "曲库中未找到",
      now,
    );
  });
}

beforeAll(() => {
  initDatabase();
  registerBuiltinPlugins();
  const ts = new Date().toISOString();
  sql("INSERT INTO users (id, username, password, salt, subsonic_salt, pass_enc, is_admin, is_active, created_at, updated_at) VALUES ('u-admin','uadmin','','s','ss','',1,1,?,?)", ts, ts);
  sql("INSERT INTO users (id, username, password, salt, subsonic_salt, pass_enc, is_admin, is_active, created_at, updated_at) VALUES ('u-a','ua','','s','ss','',0,1,?,?)", ts, ts);
  sql("INSERT INTO users (id, username, password, salt, subsonic_salt, pass_enc, is_admin, is_active, created_at, updated_at) VALUES ('u-b','ub','','s','ss','',0,1,?,?)", ts, ts);
  sql("INSERT INTO songs (id, title, path, artist, album, duration) VALUES ('s-1','测试歌曲','/tmp/s1.mp3','歌手A','专辑A',200)");
});

beforeEach(() => {
  activateUsers("u-a");
  for (const id of [FIXED_TODAY_ID, "pl-daily-local", "pl-random-songs", "pl-daily-rec-netease-today"]) {
    sql("DELETE FROM playlist_songs WHERE playlist_id = ? OR playlist_id LIKE ?").run(id, `${id}:%`);
    sql("DELETE FROM playlists WHERE id = ? OR id LIKE ?").run(id, `${id}:%`);
    sql("DELETE FROM plugin_playlist_snapshots WHERE logical_id = ?").run(id);
    sql("DELETE FROM plugin_playlist_user_state WHERE logical_id = ?").run(id);
    sql("DELETE FROM plugin_auto_match_jobs WHERE playlist_id = ? OR playlist_id LIKE ?").run(id, `${id}:%`);
  }
});

afterEach(() => {
  for (const id of ["f-ext-6"]) {
    unregisterPlugin(id);
    sql("DELETE FROM plugins WHERE name = ?").run(id);
  }
});

describe("旧共享固定推荐行迁移", () => {
  it("每日推荐旧行:播种快照 + 活跃用户物理副本(字段归零/条目保留/待匹配入队/状态) + 删除旧行", () => {
    seedLegacy(FIXED_TODAY_ID);
    const r = migrateLegacySharedFixedRow(FIXED_TODAY_ID);
    expect(r).toEqual({ logicalId: FIXED_TODAY_ID, migrated: 1, removed: true });

    // 旧行与曲目全部删除
    expect(get("SELECT id FROM playlists WHERE id = ?", FIXED_TODAY_ID)).toBeUndefined();
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM playlist_songs WHERE playlist_id = ?").get(FIXED_TODAY_ID)).toEqual({ n: 0 });

    // 快照播种
    const snap = readSnapshot(FIXED_TODAY_ID)!;
    expect(snap).toBeTruthy();
    expect(snap.items.length).toBe(2);
    expect(snap.snapshotDate).toBe(TODAY);
    expect(snap.name).toBe(`旧-${FIXED_TODAY_ID}`);

    // 物理副本字段
    const pid = physicalPlaylistId(FIXED_TODAY_ID, "u-a");
    const row = get("SELECT * FROM playlists WHERE id = ?", pid);
    expect(row).toBeTruthy();
    expect(row.owner_id).toBe("u-a");
    expect(row.is_public).toBe(0);
    expect(row.plugin_logical_id).toBe(FIXED_TODAY_ID);
    expect(row.source_url).toBeNull();
    expect(row.source_platform).toBe("");
    expect(row.sync_enabled).toBe(0);
    expect(row.favorite).toBe(0);
    const entries = sqlite.prepare("SELECT song_id, playable, external_title FROM playlist_songs WHERE playlist_id = ? ORDER BY position").all(pid) as any[];
    expect(entries.length).toBe(2);
    expect(entries.map((e) => e.song_id).sort()).toEqual([null, "s-1"].sort());
    expect(entries.find((e) => !e.song_id)?.playable).toBe(0);

    // 待匹配标记 + 用户状态
    expect(get("SELECT * FROM plugin_auto_match_jobs WHERE playlist_id = ?", pid)).toBeTruthy();
    const st = get("SELECT * FROM plugin_playlist_user_state WHERE logical_id = ? AND user_id = ?", FIXED_TODAY_ID, "u-a");
    expect(st.status).toBe("ready");
    expect(localDateStr(new Date(st.last_generated_at))).toBe(TODAY);

    // 幂等:再次迁移无旧行可迁
    expect(migrateLegacySharedFixedRows()).toEqual([]);
  });

  it("外置声明 homePlaylistIds(user-scoped)旧行同样迁移(含 6 张中的示例)", () => {
    const ID = "pl-daily-rec-netease-today";
    registerPlugin(
      {
        id: "f-ext-6",
        name: "外置六张",
        version: "1.0.0",
        type: "recommender",
        capabilities: ["recommendPlaylist"],
        playlistPolicy: "user-scoped",
        homePlaylistIds: [{ id: ID }, { id: "pl-daily-rec-qq-today" }],
        configSchema: [],
      } as any,
      { async runDailyJob() { return null; } } as any,
    );
    sql(
      "INSERT INTO plugins (id, name, version, description, manifest, enabled, config, created_at, updated_at) VALUES ('f-ext-6','f-ext-6','1.0.0','','{}',1,'{}',?,?)",
    ).run(new Date().toISOString(), new Date().toISOString());
    expect(legacyFixedCandidateIds()).toContain(ID);

    seedLegacy(ID);
    activateUsers("u-a", "u-b");
    const r = migrateLegacySharedFixedRow(ID);
    expect(r).toEqual({ logicalId: ID, migrated: 2, removed: true });
    expect(get("SELECT id FROM playlists WHERE id = ?", ID)).toBeUndefined();
    expect(get("SELECT id FROM playlists WHERE id = ?", physicalPlaylistId(ID, "u-a"))).toBeTruthy();
    expect(get("SELECT id FROM playlists WHERE id = ?", physicalPlaylistId(ID, "u-b"))).toBeTruthy();
    expect(readSnapshot(ID)?.snapshotDate).toBe(TODAY);
  });

  it("旧行非当天内容:快照日期记旧日期,副本状态也落旧日期(由后续生成覆盖而非误判新鲜)", () => {
    seedLegacy(FIXED_TODAY_ID, { updatedAt: `${YESTERDAY}T03:00:00.000Z` });
    const r = migrateLegacySharedFixedRow(FIXED_TODAY_ID);
    expect(r?.migrated).toBe(1);
    const snap = readSnapshot(FIXED_TODAY_ID)!;
    expect(snap.snapshotDate).toBe(YESTERDAY);
    const st = get("SELECT * FROM plugin_playlist_user_state WHERE logical_id = ? AND user_id = ?", FIXED_TODAY_ID, "u-a");
    expect(localDateStr(new Date(st.last_generated_at))).toBe(YESTERDAY);
  });

  it("复制后当天每日推荐生成幂等跳过(不重抓远程,保留旧行内容)", async () => {
    seedLegacy(FIXED_TODAY_ID);
    migrateLegacySharedFixedRow(FIXED_TODAY_ID);
    const r = await generateDailyForUser("u-a");
    expect(r.skipped).toBe(true);
    const pid = physicalPlaylistId(FIXED_TODAY_ID, "u-a");
    const n = (sqlite.prepare("SELECT COUNT(*) AS n FROM playlist_songs WHERE playlist_id = ?").get(pid) as any).n;
    expect(n).toBe(2);
  });

  it("无活跃用户:快照播种但无副本,旧行仍删除", () => {
    seedLegacy(FIXED_TODAY_ID);
    activateUsers();
    const r = migrateLegacySharedFixedRow(FIXED_TODAY_ID);
    expect(r).toEqual({ logicalId: FIXED_TODAY_ID, migrated: 0, removed: true });
    expect(readSnapshot(FIXED_TODAY_ID)).toBeTruthy();
    expect(get("SELECT id FROM playlists WHERE id = ?", FIXED_TODAY_ID)).toBeUndefined();
  });

  it("已有 plugin_logical_id 的副本行不被当作旧共享行", () => {
    const pid = physicalPlaylistId(FIXED_TODAY_ID, "u-a");
    sql(
      "INSERT INTO playlists (id, name, owner_id, is_public, comment, plugin_logical_id, kind, created_at, updated_at) VALUES (?, '副本', 'u-a', 0, '', ?, 'music', ?, ?)",
    ).run(pid, FIXED_TODAY_ID, new Date().toISOString(), new Date().toISOString());
    expect(migrateLegacySharedFixedRow(FIXED_TODAY_ID)).toBeNull();
    expect(get("SELECT id FROM playlists WHERE id = ?", pid)).toBeTruthy();
  });

  it("普通歌单(非声明逻辑 id)不被迁移", () => {
    seedLegacy("user-playlist-xyz");
    const r = migrateLegacySharedFixedRows();
    expect(r.some((x) => x.logicalId === "user-playlist-xyz")).toBe(false);
    expect(get("SELECT id FROM playlists WHERE id = ?", "user-playlist-xyz")).toBeTruthy();
  });
});
