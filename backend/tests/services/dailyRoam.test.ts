// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { initDatabase, sqlite } from "../../src/db/index.js";
import { registerBuiltinPlugins } from "../../src/plugins/builtins.js";
import {
  generateRoamPlaylistForUser,
  migrateLegacySharedRoam,
  dailyRoamPlugin,
  ROAM_PLAYLIST_ID,
  ROAM_TAG,
  DAILY_ROAM_PLUGIN_ID,
} from "../../src/services/plugin/dailyRoam.js";
import { resetDailyCoverClaims } from "../../src/services/playlistCover.js";
import { physicalPlaylistId } from "../../src/services/smartShuffle/userPlaylists.js";
import {
  KEYWORD_ROAM_PLUGIN_ID,
  keywordIdFor,
  syncKeywordsFromConfig,
  roamPlaylistIdFor,
} from "../../src/services/plugin/keywordRoam.js";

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
  sqlite.prepare("DELETE FROM keyword_roam_user_state").run();
  sqlite.prepare("DELETE FROM plugin_playlist_user_state WHERE logical_id LIKE 'pl-kw-%'").run();
  sqlite.prepare("DELETE FROM playlists WHERE id IN (?, ?, ?, ?)").run(ROAM_PHYS, TODAY_PHYS, LOCAL_PHYS, "pl-x");
  sqlite.prepare("DELETE FROM playlists WHERE id LIKE 'pl-kw-%' OR id IN ('pl-douyin','pl-rock')").run();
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

  it("配置 count 生效、状态写入 target_count,且变更后当天自动重建", async () => {
    onlySongs(["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"]);
    seedUserCopy(TODAY_PHYS, "每日推荐", "pl-daily-today", 0, 8);
    setRoamConfig({ sourcePlaylists: ["pl-daily-today"], count: 3 });
    const r = await generateRoamPlaylistForUser(UID, { force: true });
    expect(r.skipped).toBe(false);
    expect(r.total).toBe(3);
    expect(roamSongIds()).toHaveLength(3);
    const st = sqlite.prepare("SELECT target_count FROM plugin_playlist_user_state WHERE logical_id = ? AND user_id = ?").get(ROAM_PLAYLIST_ID, UID) as any;
    expect(st.target_count).toBe(3);
    // 当天已生成后把 count 调为 5:无需 force 也自动重建
    setRoamConfig({ sourcePlaylists: ["pl-daily-today"], count: 5 });
    const r2 = await generateRoamPlaylistForUser(UID);
    expect(r2.skipped).toBe(false);
    expect(r2.total).toBe(5);
  });

  it("补足链第2/3级:优先类合与全部类合均经身份钩子 ensure 到本人副本", async () => {
    onlySongs(["s0", "s1", "s2"]);
    const now = new Date().toISOString();
    // 两个源歌单(名称命中关键词),外加一个空普通来源用于让第 1 级不贡献内容
    sqlite.prepare("INSERT INTO playlists (id, name, owner_id, is_public, comment, created_at, updated_at) VALUES (?,?,?,0,?,?,?)")
      .run("pl-x", "空来源", UID, "", now, now);
    for (const [pid, name, ids] of [
      ["pl-douyin", "抖音金曲", ["s0", "s1"]],
      ["pl-rock", "摇滚精选", ["s2"]],
    ] as const) {
      sqlite.prepare("INSERT INTO playlists (id, name, owner_id, is_public, comment, created_at, updated_at) VALUES (?,?,?,1,?,?,?)")
        .run(pid, name, "u2", "", now, now);
      const ins = sqlite.prepare("INSERT INTO playlist_songs (playlist_id, song_id, position, playable, created_at) VALUES (?,?,?,1,?)");
      ids.forEach((sid, i) => ins.run(pid, sid, i, now));
    }
    sqlite.prepare("UPDATE plugins SET enabled = 1, config = ? WHERE name = ?").run(
      JSON.stringify({ keywords: ["抖音|短视频", "摇滚"] }),
      KEYWORD_ROAM_PLUGIN_ID,
    );
    syncKeywordsFromConfig();
    setRoamConfig({ sourcePlaylists: ["pl-x"] });
    try {
      const r = await generateRoamPlaylistForUser(UID, { force: true });
      expect(r.skipped).toBe(false);
      expect(r.total).toBe(3);
      expect(new Set(roamSongIds())).toEqual(new Set(["s0", "s1", "s2"]));
      // 第 2/3 级确实经 ensureUserPlaylist 生成了本人关键词副本
      const kwPhys = physicalPlaylistId(roamPlaylistIdFor(keywordIdFor("抖音|短视频")), UID);
      const kwRow = sqlite.prepare("SELECT owner_id, plugin_logical_id FROM playlists WHERE id = ?").get(kwPhys) as any;
      expect(kwRow).toMatchObject({ owner_id: UID, plugin_logical_id: roamPlaylistIdFor(keywordIdFor("抖音|短视频")) });
      const rockPhys = physicalPlaylistId(roamPlaylistIdFor(keywordIdFor("摇滚")), UID);
      expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(rockPhys)).toBeTruthy();
    } finally {
      sqlite.prepare("UPDATE plugins SET config = ? WHERE name = ?").run(JSON.stringify({ keywords: [] }), KEYWORD_ROAM_PLUGIN_ID);
      sqlite.prepare("DELETE FROM keywords").run();
      sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id LIKE 'pl-kw-%' OR playlist_id IN ('pl-douyin','pl-rock','pl-x')").run();
      sqlite.prepare("DELETE FROM playlists WHERE id LIKE 'pl-kw-%' OR id IN ('pl-douyin','pl-rock','pl-x')").run();
    }
  });

  it("依赖插件停用时跳过该级补足,不读取冻结副本", async () => {
    onlySongs(["s0", "s1", "s2"]);
    const now = new Date().toISOString();
    sqlite.prepare("INSERT INTO playlists (id, name, owner_id, is_public, comment, created_at, updated_at) VALUES (?,?,?,1,?,?,?)")
      .run("pl-douyin", "抖音金曲", "u2", "", now, now);
    sqlite.prepare("INSERT INTO playlist_songs (playlist_id, song_id, position, playable, created_at) VALUES (?,?,0,1,?)")
      .run("pl-douyin", "s0", now);
    sqlite.prepare("UPDATE plugins SET enabled = 1, config = ? WHERE name = ?").run(
      JSON.stringify({ keywords: ["抖音|短视频"] }),
      KEYWORD_ROAM_PLUGIN_ID,
    );
    syncKeywordsFromConfig();
    try {
      // 先生成本人关键词副本(含 s0),再停用 keyword-roam
      await generateRoamPlaylistForUser(UID, { force: true });
      sqlite.prepare("UPDATE plugins SET enabled = 0 WHERE name = ?").run(KEYWORD_ROAM_PLUGIN_ID);
      setRoamConfig({ sourcePlaylists: ["pl-missing-empty"] });
      // 用无关键词命中的普通空来源触发;此时只应走第 4 级全库随机
      const r = await generateRoamPlaylistForUser(UID, { force: true });
      expect(r.skipped).toBe(false);
      const row = sqlite.prepare("SELECT comment FROM playlists WHERE id = ?").get(ROAM_PHYS) as any;
      expect(String(row.comment || "")).not.toContain("抖音");
    } finally {
      sqlite.prepare("UPDATE plugins SET enabled = 1, config = ? WHERE name = ?").run(JSON.stringify({ keywords: [] }), KEYWORD_ROAM_PLUGIN_ID);
      sqlite.prepare("DELETE FROM keywords").run();
      sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id LIKE 'pl-kw-%' OR playlist_id = 'pl-douyin'").run();
      sqlite.prepare("DELETE FROM playlists WHERE id LIKE 'pl-kw-%' OR id = 'pl-douyin'").run();
    }
  });

  it("来源配置指向自身(依赖环)不递归死循环,标记 partial 后继续兜底", async () => {
    onlySongs(["s0", "s1"]);
    setRoamConfig({ sourcePlaylists: [ROAM_PLAYLIST_ID] });
    const r = await generateRoamPlaylistForUser(UID, { force: true });
    expect(r.skipped).toBe(false);
    expect(r.partial).toBe(true);
    expect(new Set(roamSongIds())).toEqual(new Set(["s0", "s1"]));
  });

  it("全库随机补足只收可播放音乐(path/suffix 非空且 kind=music)", async () => {
    onlySongs(["s0"]);
    const now = new Date().toISOString();
    const ins = sqlite.prepare(
      "INSERT INTO songs (id, title, artist, album, duration, path, suffix, type, kind, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    );
    ins.run("s-study", "学习音频", "A", "B", 100, "l:src:/tmp/study.mp3", "mp3", "local", "study", now);
    ins.run("s-nosuffix", "无后缀", "A", "B", 100, "l:src:/tmp/nosuffix", null, "local", "music", now);
    setRoamConfig({ sourcePlaylists: [] });
    const r = await generateRoamPlaylistForUser(UID, { force: true });
    expect(r.skipped).toBe(false);
    expect(roamSongIds()).toEqual(["s0"]);
  });

  it("读路径自愈:源歌单当天更新/封面撞车 → isUserPlaylistFresh 立即判定不新鲜", async () => {
    onlySongs(["s0", "s1"]);
    seedUserCopy(TODAY_PHYS, "每日推荐", "pl-daily-today", 0, 2);
    setRoamConfig({ sourcePlaylists: ["pl-daily-today"] });
    await generateRoamPlaylistForUser(UID, { force: true });
    expect(dailyRoamPlugin.isUserPlaylistFresh!(ROAM_PLAYLIST_ID, UID)).toBe(true);

    // 源歌单 updated_at 变新 → 读路径立即不新鲜(ensure 会触发 generateForUser 自愈)
    sqlite.prepare("UPDATE playlists SET updated_at = ? WHERE id = ?").run(new Date(Date.now() + 1000).toISOString(), TODAY_PHYS);
    expect(dailyRoamPlugin.isUserPlaylistFresh!(ROAM_PLAYLIST_ID, UID)).toBe(false);
    // 源恢复较旧 → 重新判定新鲜
    sqlite.prepare("UPDATE playlists SET updated_at = ? WHERE id = ?").run("2020-01-01T00:00:00.000Z", TODAY_PHYS);
    expect(dailyRoamPlugin.isUserPlaylistFresh!(ROAM_PLAYLIST_ID, UID)).toBe(true);

    // 封面撞车 → 不新鲜
    sqlite.prepare("UPDATE playlists SET cover_art = 'cover-same' WHERE id IN (?, ?)").run(ROAM_PHYS, TODAY_PHYS);
    expect(dailyRoamPlugin.isUserPlaylistFresh!(ROAM_PLAYLIST_ID, UID)).toBe(false);
  });

  it("deadline 预算耗尽时跳过后续补足并返回生成中状态", async () => {
    onlySongs(["s0", "s1"]);
    seedUserCopy(TODAY_PHYS, "每日推荐", "pl-daily-today", 0, 2);
    const r = await generateRoamPlaylistForUser(UID, { force: true, deadline: Date.now() - 1 });
    expect(r.skipped).toBe(true);
    expect(r.partial).toBe(true);
  });

  it("手动 force 重建覆盖全部活跃用户(不新增单用户公开接口)", async () => {
    onlySongs(["s0", "s1"]);
    await dailyRoamPlugin.runDailyJob({ force: true });
    for (const uid of ["u1", "u2"]) {
      const phys = physicalPlaylistId(ROAM_PLAYLIST_ID, uid);
      const row = sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(phys);
      expect(row).toBeTruthy();
    }
  });

  it("启动迁移旧共享 pl-daily-roam:已有当天副本的用户跳过,其余活跃用户补建,最后删除旧行", async () => {
    onlySongs(["s0", "s1"]);
    seedUserCopy(TODAY_PHYS, "每日推荐", "pl-daily-today", 0, 2);
    await generateRoamPlaylistForUser(UID, { force: true });
    const now = new Date().toISOString();
    sqlite
      .prepare("INSERT INTO playlists (id, name, owner_id, is_public, comment, created_at, updated_at) VALUES (?,?,?,1,?,?,?)")
      .run(ROAM_PLAYLIST_ID, "今日漫游", UID, "", now, now);
    sqlite
      .prepare("INSERT INTO playlist_songs (playlist_id, song_id, position, playable, created_at) VALUES (?,?,?,1,?)")
      .run(ROAM_PLAYLIST_ID, "s0", 0, now);
    const r = await migrateLegacySharedRoam();
    expect(r.removed).toBe(true);
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(ROAM_PLAYLIST_ID)).toBeUndefined();
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(ROAM_PHYS)).toBeTruthy();
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(physicalPlaylistId(ROAM_PLAYLIST_ID, "u2"))).toBeTruthy();
    // 再跑一次幂等：无旧行直接返回
    await expect(migrateLegacySharedRoam()).resolves.toEqual({ migrated: 0, removed: false });
  });
});
