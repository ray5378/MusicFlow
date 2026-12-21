// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { initDatabase, sqlite } from "../../src/db/index.js";
import { registerBuiltinPlugins } from "../../src/plugins/builtins.js";
import {
  generateRoamPlaylistForUser,
  ROAM_PLAYLIST_ID,
  ROAM_TAG,
  DAILY_ROAM_PLUGIN_ID,
} from "../../src/services/plugin/dailyRoam.js";
import { resetDailyCoverClaims } from "../../src/services/playlistCover.js";
import { physicalPlaylistId } from "../../src/services/smartShuffle/userPlaylists.js";

// daily-roam「今日漫游」每用户物理副本:配置来源 → 优先类合 → 全部类合 → 全库随机,
// 生成时经 smartShuffleApi().buildOrder 完整智能排序;当天幂等,force 重建。

const UID = "u1";
const ROAM_PHYS = physicalPlaylistId(ROAM_PLAYLIST_ID, UID);
const TODAY_PHYS = physicalPlaylistId("pl-daily-today", UID);
const LOCAL_PHYS = physicalPlaylistId("pl-daily-local", UID);

/** 清空全库歌曲,仅保留给定 id 的歌曲(控制“全库随机”兜底规模,便于精确断言)。 */
function onlySongs(ids: string[]) {
  sqlite.prepare("DELETE FROM playlist_songs").run();
  sqlite.prepare("DELETE FROM songs").run();
  const ins = sqlite.prepare(
    "INSERT INTO songs (id, title, artist, album, duration, path, suffix, type, kind, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
  );
  for (const id of ids) {
    ins.run(id, `Song ${id}`, `Artist-${id}`, "Album", 200, `l:src:/tmp/${id}.mp3`, "mp3", "local", "music", new Date().toISOString());
  }
}

function seedUserCopy(id: string, name: string, logicalId: string, from: number, to: number, playable = 1, uid = UID) {
  const now = new Date().toISOString();
  if (!sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(id)) {
    sqlite.prepare(
      "INSERT INTO playlists (id, name, owner_id, is_public, comment, created_at, updated_at, plugin_logical_id, source_plugin) VALUES (?,?,?,0,?,?,?,?,?)",
    ).run(id, name, uid, "", now, now, logicalId, "test-src");
  }
  sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id = ?").run(id);
  const ins = sqlite.prepare("INSERT INTO playlist_songs (playlist_id, song_id, position, playable, created_at) VALUES (?,?,?,?,?)");
  for (let i = from; i < to; i++) ins.run(id, `s${i}`, i - from, playable, now);
}

function setRoamConfig(cfg: Record<string, any>) {
  sqlite.prepare("UPDATE plugins SET config = ? WHERE name = ?").run(JSON.stringify(cfg), DAILY_ROAM_PLUGIN_ID);
}

function roamSongIds(pid = ROAM_PHYS): string[] {
  return (sqlite.prepare("SELECT song_id FROM playlist_songs WHERE playlist_id = ? ORDER BY position").all(pid) as any[]).map(
    (r) => r.song_id,
  );
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  registerBuiltinPlugins();
  const now = new Date().toISOString();
  for (const [id, name] of [["u1", "roam-u1"], ["u2", "roam-u2"]]) {
    if (!sqlite.prepare("SELECT id FROM users WHERE id = ?").get(id)) {
      sqlite.prepare(
        "INSERT INTO users (id, username, password, salt, subsonic_salt, pass_enc, is_admin, is_active, email, created_at, updated_at, last_active_at) VALUES (?,?,'','s','ss','',?,1,?,?,?,?)",
      ).run(id, name, id === "u1" ? 1 : 0, `${id}@b.c`, now, now, now);
    }
  }
});

beforeEach(() => {
  resetDailyCoverClaims();
  sqlite.prepare("DELETE FROM playlist_songs").run();
  sqlite.prepare("DELETE FROM playlists WHERE id IN (?, ?, ?, ?)").run(ROAM_PHYS, TODAY_PHYS, LOCAL_PHYS, "pl-x");
  sqlite.prepare("DELETE FROM playlists WHERE id = ? AND plugin_logical_id IS NULL").run(ROAM_PLAYLIST_ID);
  sqlite.prepare("DELETE FROM songs").run();
  setRoamConfig({});
});

describe("今日漫游每用户物理副本生成", () => {
  it("默认合并每日推荐+本地推荐(均按 actor 解析本人副本),跨源去重并智能排序", async () => {
    onlySongs(["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"]);
    seedUserCopy(TODAY_PHYS, "每日推荐", "pl-daily-today", 0, 5);
    seedUserCopy(LOCAL_PHYS, "本地推荐", "pl-daily-local", 3, 8);
    const r = await generateRoamPlaylistForUser(UID, { force: true });
    expect(r.skipped).toBe(false);
    expect(r.total).toBe(8);
    expect(r.playlistId).toBe(ROAM_PLAYLIST_ID);
    expect(r.userId).toBe(UID);
    const ids = roamSongIds();
    expect(new Set(ids)).toEqual(new Set(["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"]));
    expect(ids).toHaveLength(8);
    const row = sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(ROAM_PHYS) as any;
    expect(row.name).toBe("今日漫游");
    expect(row.owner_id).toBe(UID);
    expect(row.is_public).toBe(0);
    expect(row.plugin_logical_id).toBe(ROAM_PLAYLIST_ID);
    expect(row.source_url).toBeNull();
    expect(row.source_plugin).toBe(DAILY_ROAM_PLUGIN_ID);
    expect(row.song_count).toBe(8);
    expect((row.comment || "").includes(ROAM_TAG)).toBe(true);
  });

  it("只合并可播放音乐条目(playable=0 跳过)", async () => {
    onlySongs(["s0", "s1", "s2"]);
    seedUserCopy(TODAY_PHYS, "每日推荐", "pl-daily-today", 0, 3, 1);
    seedUserCopy(LOCAL_PHYS, "本地推荐", "pl-daily-local", 1, 3, 0);
    const r = await generateRoamPlaylistForUser(UID, { force: true });
    expect(r.total).toBe(3);
    expect(new Set(roamSongIds())).toEqual(new Set(["s0", "s1", "s2"]));
  });

  it("当天幂等:无 force 第二次 skipped=true;force 可重建", async () => {
    onlySongs(["s0", "s1", "s2"]);
    seedUserCopy(TODAY_PHYS, "每日推荐", "pl-daily-today", 0, 3);
    const r1 = await generateRoamPlaylistForUser(UID, { force: true });
    expect(r1.skipped).toBe(false);
    const r2 = await generateRoamPlaylistForUser(UID);
    expect(r2.skipped).toBe(true);
    const r3 = await generateRoamPlaylistForUser(UID, { force: true });
    expect(r3.skipped).toBe(false);
  });

  it("源歌单当天更新后漫游不再幂等跳过,跟随重建", async () => {
    onlySongs(["s0", "s1", "s2"]);
    seedUserCopy(TODAY_PHYS, "每日推荐", "pl-daily-today", 0, 3);
    await generateRoamPlaylistForUser(UID, { force: true });
    expect((await generateRoamPlaylistForUser(UID)).skipped).toBe(true);
    sqlite.prepare("UPDATE playlists SET updated_at = ? WHERE id = ?").run(new Date(Date.now() + 5000).toISOString(), TODAY_PHYS);
    expect((await generateRoamPlaylistForUser(UID)).skipped).toBe(false);
  });

  it("自定义普通歌单来源(owner=actor)生效", async () => {
    onlySongs(["s10", "s11"]);
    const now = new Date().toISOString();
    sqlite.prepare("INSERT INTO playlists (id, name, owner_id, is_public, comment, created_at, updated_at) VALUES (?,?,?,0,?,?,?)")
      .run("pl-x", "自定义源", UID, "", now, now);
    const ins = sqlite.prepare("INSERT INTO playlist_songs (playlist_id, song_id, position, playable, created_at) VALUES (?,?,?,1,?)");
    ins.run("pl-x", "s10", 0, now);
    ins.run("pl-x", "s11", 1, now);
    setRoamConfig({ sourcePlaylists: ["pl-x"] });
    const r = await generateRoamPlaylistForUser(UID, { force: true });
    expect(r.skipped).toBe(false);
    expect(r.total).toBe(2);
    expect(new Set(roamSongIds())).toEqual(new Set(["s10", "s11"]));
  });

  it("跨用户隔离:其他用户的私有普通歌单不会作为来源读取", async () => {
    onlySongs(["s20"]);
    const now = new Date().toISOString();
    sqlite.prepare("INSERT INTO playlists (id, name, owner_id, is_public, comment, created_at, updated_at) VALUES (?,?,?,0,?,?,?)")
      .run("pl-x", "u2私有", "u2", "", now, now);
    sqlite.prepare("INSERT INTO playlist_songs (playlist_id, song_id, position, playable, created_at) VALUES (?,?,0,1,?)").run("pl-x", "s20", now);
    setRoamConfig({ sourcePlaylists: ["pl-x"] });
    const r = await generateRoamPlaylistForUser(UID, { force: true });
    expect(r.total).toBe(1); // 仅全库随机兜底,未读取他人私有来源
    const row = sqlite.prepare("SELECT comment FROM playlists WHERE id = ?").get(ROAM_PHYS) as any;
    expect(row.comment).toContain("全库随机");
    expect(row.comment).not.toContain("u2私有");
  });

  it("每用户独立物理行:u2 的漫游与 u1 互不影响", async () => {
    onlySongs(["s0", "s1", "s2"]);
    seedUserCopy(TODAY_PHYS, "每日推荐", "pl-daily-today", 0, 3);
    const r1 = await generateRoamPlaylistForUser("u1", { force: true });
    const r2 = await generateRoamPlaylistForUser("u2", { force: true });
    expect(r1.skipped).toBe(false);
    expect(r2.skipped).toBe(false);
    const phys2 = physicalPlaylistId(ROAM_PLAYLIST_ID, "u2");
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(phys2)).toBeTruthy();
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(ROAM_PHYS)).toBeTruthy();
    const row2 = sqlite.prepare("SELECT owner_id, is_public, plugin_logical_id FROM playlists WHERE id = ?").get(phys2) as any;
    expect(row2).toEqual({ owner_id: "u2", is_public: 0, plugin_logical_id: ROAM_PLAYLIST_ID });
  });

  it("停用智能随机插件时回退原顺序,仍能生成且不漏歌", async () => {
    onlySongs(["s0", "s1", "s2", "s3"]);
    seedUserCopy(TODAY_PHYS, "每日推荐", "pl-daily-today", 0, 4);
    sqlite.prepare("UPDATE plugins SET enabled = 0 WHERE name = 'core-smart-shuffle'").run();
    try {
      const r = await generateRoamPlaylistForUser(UID, { force: true });
      expect(r.total).toBe(4);
      expect(new Set(roamSongIds())).toEqual(new Set(["s0", "s1", "s2", "s3"]));
    } finally {
      sqlite.prepare("UPDATE plugins SET enabled = 1 WHERE name = 'core-smart-shuffle'").run();
    }
  });

  it("生成状态写入 plugin_playlist_user_state", async () => {
    onlySongs(["s0", "s1"]);
    seedUserCopy(TODAY_PHYS, "每日推荐", "pl-daily-today", 0, 2);
    await generateRoamPlaylistForUser(UID, { force: true });
    const st = sqlite.prepare("SELECT * FROM plugin_playlist_user_state WHERE logical_id = ? AND user_id = ?").get(ROAM_PLAYLIST_ID, UID) as any;
    expect(st).toBeTruthy();
    expect(st.target_count).toBe(500);
    expect(["ready", "generating"]).toContain(st.status);
  });
});
