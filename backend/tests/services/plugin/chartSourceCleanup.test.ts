// 历史榜单平台自身来源 web 歌曲清理 → 歌单条目转未命中占位。
import "../../plugins/_env.js";

import { describe, it, expect, beforeEach } from "vitest";
import { sqlite } from "../../../src/db/index.js";
import { runChartRecommenderSourceCleanup } from "../../../src/services/plugin/chartSourceCleanup.js";

const CHART_ID = "test-clean-chart";

function seed() {
  sqlite.prepare("DELETE FROM settings WHERE key = 'plugin.chart-recommender-source.cleanup.v2'").run();
  sqlite.prepare(
    "INSERT OR IGNORE INTO users (id, username, password, salt, subsonic_salt, is_admin) VALUES (?,?,?,?,?,0)",
  ).run("u-clean", "clean-user", "x", "x", "x");
  for (const id of ["fake-chart-song", "normal-gmdl-song"]) {
    sqlite.prepare("DELETE FROM playlist_songs WHERE song_id = ?").run(id);
    sqlite.prepare("DELETE FROM user_favorite_songs WHERE song_id = ?").run(id);
    sqlite.prepare("DELETE FROM play_history WHERE song_id = ?").run(id);
    sqlite.prepare("DELETE FROM study_progress WHERE song_id = ?").run(id);
    sqlite.prepare("DELETE FROM study_playlist_progress WHERE song_id = ?").run(id);
    sqlite.prepare("DELETE FROM user_ratings WHERE item_type = 'song' AND item_id = ?").run(id);
    sqlite.prepare("DELETE FROM songs WHERE id = ?").run(id);
  }
  sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id = 'pl-clean-1'").run();
  sqlite.prepare("DELETE FROM playlists WHERE id = 'pl-clean-1'").run();

  sqlite.prepare(
    `INSERT INTO songs (id, title, artist, album, duration, path, type, fingerprint, source_data, plugin_entry)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    "fake-chart-song", "失控", "圈圈", "失控2024", 213, "web:fake", "web",
    "test-clean-chart:apple:123",
    JSON.stringify({ provider: "test-clean-chart", source: "apple", remoteId: "123" }),
    "test-clean-chart",
  );
  sqlite.prepare(
    `INSERT INTO songs (id, title, artist, album, duration, path, type, fingerprint, source_data, plugin_entry)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    "normal-gmdl-song", "正常曲", "歌手", "专辑", 200, "web:normal", "web",
    "go-music-dl:netease:999",
    JSON.stringify({ provider: "go-music-dl", source: "netease", remoteId: "999" }),
    "go-music-dl",
  );
  sqlite.prepare(
    "INSERT INTO playlists (id, name, owner_id, is_public, sync_enabled, created_at, updated_at) VALUES (?,?,?,0,0,?,?)",
  ).run("pl-clean-1", "导入榜单", "u-clean", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z");
  sqlite.prepare(
    `INSERT INTO playlist_songs (playlist_id, song_id, position, playable, external_title)
     VALUES ('pl-clean-1', 'fake-chart-song', 0, 1, '旧名')`,
  ).run();
  sqlite.prepare(
    `INSERT INTO playlist_songs (playlist_id, song_id, position, playable, external_title)
     VALUES ('pl-clean-1', 'normal-gmdl-song', 1, 1, '正常曲')`,
  ).run();
  sqlite.prepare(
    `INSERT INTO playlist_songs (playlist_id, song_id, position, playable, external_title, external_artist, unavailable_reason)
     VALUES ('pl-clean-1', NULL, 2, 0, '旧占位', '旧歌手', NULL)`,
  ).run();
  sqlite.prepare("INSERT INTO user_favorite_songs (user_id, song_id) VALUES ('u-clean', 'fake-chart-song')").run();
  sqlite.prepare("INSERT INTO play_history (user_id, song_id, played_at) VALUES ('u-clean', 'fake-chart-song', '2026-01-01T00:00:00Z')").run();
  sqlite.prepare("INSERT INTO study_progress (user_id, song_id) VALUES ('u-clean', 'fake-chart-song')").run();
  sqlite.prepare("INSERT INTO user_ratings (user_id, item_type, item_id, rating) VALUES ('u-clean', 'song', 'fake-chart-song', 5)").run();
}

beforeEach(seed);

describe("runChartRecommenderSourceCleanup", () => {
  it("把榜单平台自身来源 web 歌曲转成歌单未命中占位并清理引用", () => {
    const r = runChartRecommenderSourceCleanup({ force: true, pluginIds: [CHART_ID] });
    expect(r.errors).toBe(0);
    expect(r.scanned).toBe(1);
    expect(r.cleanedSongs).toBe(1);
    expect(r.convertedEntries).toBe(1);
    expect(r.backfilledReasons).toBe(1);

    // 假来源歌曲行已删除,正常 gmdl web 歌曲保留
    expect(sqlite.prepare("SELECT id FROM songs WHERE id = 'fake-chart-song'").get()).toBeUndefined();
    expect(sqlite.prepare("SELECT id FROM songs WHERE id = 'normal-gmdl-song'").get()).toBeTruthy();

    const rows = sqlite.prepare(
      "SELECT song_id, playable, unavailable_reason, external_song_id, external_title, external_artist, external_album, external_duration FROM playlist_songs WHERE playlist_id = 'pl-clean-1' ORDER BY position",
    ).all() as any[];
    expect(rows[0]).toMatchObject({
      song_id: null,
      playable: 0,
      unavailable_reason: "曲库中未找到",
      external_song_id: "apple:123",
      external_title: "旧名",
      external_artist: "圈圈",
      external_album: "失控2024",
      external_duration: 213000,
    });
    expect(rows[1]).toMatchObject({ song_id: "normal-gmdl-song", playable: 1 });
    expect(rows[2]).toMatchObject({ song_id: null, playable: 0, unavailable_reason: "曲库中未找到" });

    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM user_favorite_songs WHERE song_id = 'fake-chart-song'").get()).toEqual({ n: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM play_history WHERE song_id = 'fake-chart-song'").get()).toEqual({ n: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM study_progress WHERE song_id = 'fake-chart-song'").get()).toEqual({ n: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM user_ratings WHERE item_type = 'song' AND item_id = 'fake-chart-song'").get()).toEqual({ n: 0 });
  });

  it("成功后写迁移标记,默认再次调用跳过;force 可重跑且幂等", () => {
    runChartRecommenderSourceCleanup({ force: true, pluginIds: [CHART_ID] });
    const second = runChartRecommenderSourceCleanup({ pluginIds: [CHART_ID] });
    expect(second.skipped).toBe(true);
    expect(second.cleanedSongs).toBe(0);
    const forced = runChartRecommenderSourceCleanup({ force: true, pluginIds: [CHART_ID] });
    expect(forced.scanned).toBe(0);
    expect(forced.cleanedSongs).toBe(0);
  });
});
