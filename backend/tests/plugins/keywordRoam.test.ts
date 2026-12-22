// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import { initDatabase, sqlite } from "../../src/db/index.js";
import { registerBuiltinPlugins } from "../../src/plugins/builtins.js";
import { TMP_DATA_DIR } from "../plugins/_env.js";
import {
  KEYWORD_ROAM_PLUGIN_ID,
  KEYWORD_ROAM_SOURCE_PLUGIN,
  DEFAULT_KEYWORDS,
  parseKeywordRaw,
  normalizeKeywordList,
  keywordIdFor,
  roamPlaylistIdFor,
  isKeywordRoamPlaylistId,
  getKeywordRoamConfig,
  syncKeywordsFromConfig,
  listKeywordRows,
  queryMatchingPlaylists,
  refreshAllKeywordCounts,
  ensureKeywordRoam,
  getKeywordsForUser,
  getKeywordPlaylists,
  recommendLocalKeywords,
  recommendLocalKeywordsFull,
  keywordRoamPlugin,
  runKeywordRoamDailyJob,
  roamPhysicalPlaylistIdFor,
  keywordIdFromRoamId,
  getKeywordRoamUserState,
  migrateLegacySharedKeywordRoam,
  refreshKeywordSharedMeta,
} from "../../src/services/plugin/keywordRoam.js";
import { cleanupUserPluginCopies } from "../../src/services/smartShuffle/userPlaylists.js";
import { smartShuffleAdmin } from "../../src/services/pluginAccess.js";

const ADMIN_ID = "u-admin";
const USER_A = "u-alice";
const USER_B = "u-bob";

function setConfig(cfg: Record<string, any>, enabled = 1) {
  sqlite
    .prepare("UPDATE plugins SET config = ?, enabled = ? WHERE name = ?")
    .run(JSON.stringify(cfg), enabled, KEYWORD_ROAM_PLUGIN_ID);
}

function seedUsers() {
  for (const [id, name, admin] of [
    [ADMIN_ID, "kw-admin", 1],
    [USER_A, "kw-alice", 0],
    [USER_B, "kw-bob", 0],
  ] as const) {
    if (!sqlite.prepare("SELECT id FROM users WHERE id = ? OR username = ?").get(id, name)) {
      const now = new Date().toISOString();
      sqlite
        .prepare(
          "INSERT INTO users (id, username, password, salt, subsonic_salt, pass_enc, is_admin, is_active, email, created_at, updated_at, last_active_at) VALUES (?,?,'','s','ss','',?,1,'x@y.z',?,?,?)",
        )
        .run(id, name, admin, now, now, now);
    }
  }
}

function seedSong(id: string, coverArt: string | null = null, duration = 200) {
  const now = new Date().toISOString();
  sqlite
    .prepare(
      "INSERT INTO songs (id, title, artist, album, duration, path, suffix, type, cover_art, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    )
    .run(id, `Song ${id}`, "Artist", "Album", duration, `l:src:/tmp/${id}.mp3`, "mp3", "local", coverArt, now);
}

function seedPlaylist(opts: {
  id: string;
  name: string;
  owner?: string;
  isPublic?: number;
  kind?: string;
  sourceUrl?: string | null;
  sourcePlugin?: string | null;
  coverArt?: string | null;
  updatedAt?: string;
}) {
  const now = opts.updatedAt || new Date().toISOString();
  sqlite
    .prepare(
      `INSERT INTO playlists (id, name, owner_id, is_public, comment, cover_art, source_url, source_platform, source_plugin, external_id, sync_enabled, kind, created_at, updated_at)
       VALUES (?, ?, ?, ?, '', ?, ?, '', ?, NULL, 0, ?, ?, ?)`,
    )
    .run(
      opts.id,
      opts.name,
      opts.owner || ADMIN_ID,
      opts.isPublic ?? 0,
      opts.coverArt ?? null,
      opts.sourceUrl ?? null,
      opts.sourcePlugin ?? null,
      opts.kind || "music",
      now,
      now,
    );
}

function addPlaylistSongs(playlistId: string, songIds: string[], playable = 1) {
  const ins = sqlite.prepare(
    "INSERT INTO playlist_songs (playlist_id, song_id, position, playable, created_at) VALUES (?, ?, ?, ?, ?)",
  );
  const now = new Date().toISOString();
  songIds.forEach((sid, i) => ins.run(playlistId, sid, i, playable, now));
  sqlite.prepare("UPDATE playlists SET song_count = ? WHERE id = ?").run(songIds.length, playlistId);
}

function clearData() {
  sqlite.prepare("DELETE FROM playlist_songs").run();
  sqlite.prepare("DELETE FROM playlists").run();
  sqlite.prepare("DELETE FROM keywords").run();
  sqlite.prepare("DELETE FROM songs").run();
  sqlite.prepare("DELETE FROM keyword_roam_user_state").run();
  sqlite.prepare("DELETE FROM plugin_playlist_user_state").run();
  sqlite.prepare("DELETE FROM plugin_auto_match_jobs").run();
  sqlite.prepare("DELETE FROM recommend_pool").run();
  sqlite.prepare("DELETE FROM playlist_favorites").run();
  sqlite.prepare("DELETE FROM settings WHERE key LIKE 'keyword-roam:%'").run();
}

function writeCoverFile(name: string) {
  const dir = path.join(TMP_DATA_DIR, "covers");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  registerBuiltinPlugins();
});

beforeEach(() => {
  clearData();
  seedUsers();
  setConfig({}, 1);
  // 清理可能残留的内置插件行配置
  syncKeywordsFromConfig();
});

describe("关键词解析与稳定 id", () => {
  it("parseKeywordRaw: 别名 OR、首词为显示名、trim/空项/大小写去重", () => {
    const p = parseKeywordRaw(" 流行 | POP | pop |  ");
    expect(p).toBeTruthy();
    expect(p!.display).toBe("流行");
    expect(p!.aliases).toEqual(["流行", "POP"]);
    expect(p!.raw).toBe("流行|POP");

    expect(parseKeywordRaw("   ")).toBeNull();
    expect(parseKeywordRaw("| |")).toBeNull();
  });

  it("normalizeKeywordList: 支持数组/换行字符串,跳过空行与重复关键词", () => {
    const list = normalizeKeywordList(["抖音", "  ", "热歌|热歌", "\n经典\n粤语\n抖音"]);
    expect(list.map((k) => k.raw)).toEqual(["抖音", "热歌", "经典", "粤语"]);
    expect(normalizeKeywordList("DJ\r\n学习")).toHaveLength(2);
  });

  it("稳定 id:同 raw 幂等,roam id = pl-<keywordId>", () => {
    const id = keywordIdFor("流行|POP");
    expect(id).toMatch(/^kw-[0-9a-f]{10}$/);
    expect(keywordIdFor("流行|POP")).toBe(id);
    expect(roamPlaylistIdFor(id)).toBe(`pl-${id}`);
    expect(isKeywordRoamPlaylistId(`pl-${id}`)).toBe(true);
    // 物理副本 id = <逻辑 id>:<userId>;逻辑/物理均按前缀识别,并可反解 keywordId
    expect(roamPhysicalPlaylistIdFor(id, "u1")).toBe(`pl-${id}:u1`);
    expect(isKeywordRoamPlaylistId(`pl-${id}:u1`)).toBe(true);
    expect(keywordIdFromRoamId(`pl-${id}`)).toBe(id);
    expect(keywordIdFromRoamId(`pl-${id}:u1`)).toBe(id);
    expect(keywordIdFromRoamId("pl-daily-today")).toBeNull();
    expect(isKeywordRoamPlaylistId("pl-daily-today")).toBe(false);
    expect(isKeywordRoamPlaylistId("")).toBe(false);
  });
});

describe("配置同步", () => {
  it("默认类合歌单按配置顺序写入 keywords 表", () => {
    const rows = syncKeywordsFromConfig();
    expect(rows.map((r) => r.keyword_raw)).toEqual(DEFAULT_KEYWORDS);
    expect(rows.map((r) => r.sort_order)).toEqual(DEFAULT_KEYWORDS.map((_, i) => i));
    expect(rows[0].keyword_raw).toBe("抖音|短视频");
    expect(rows.find((r) => r.keyword_display === "流行")!.keyword_raw).toBe("流行|POP|国语");
    expect(rows).toHaveLength(DEFAULT_KEYWORDS.length);
  });

  it("删除关键词会清理 keywords 行与动态漫游歌单及曲目;顺序变化刷新 sort_order", () => {
    syncKeywordsFromConfig();
    seedSong("s1");
    seedPlaylist({ id: "p1", name: "抖音金曲", isPublic: 1 });
    addPlaylistSongs("p1", ["s1"]);
    const kwId = keywordIdFor(DEFAULT_KEYWORDS[0]);
    const logicalId = roamPlaylistIdFor(kwId);
    const physicalId = roamPhysicalPlaylistIdFor(kwId, USER_A);
    ensureKeywordRoam(kwId, USER_A, { force: true });
    ensureKeywordRoam(kwId, USER_B, { force: true });
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(physicalId)).toBeTruthy();
    expect(
      (sqlite.prepare("SELECT COUNT(*) AS n FROM playlist_songs WHERE playlist_id = ?").get(physicalId) as any).n,
    ).toBe(1);
    // 写入一个逻辑 id 覆盖,验证删关键词时同步清理 override 并重算保留期
    smartShuffleAdmin.setPlaylistOverride(logicalId, 3);

    setConfig({ keywords: ["热歌", "经典"] }, 1);
    const rows = syncKeywordsFromConfig();
    expect(rows.map((r) => r.keyword_raw)).toEqual(["热歌", "经典"]);
    expect(rows.map((r) => r.sort_order)).toEqual([0, 1]);
    expect(sqlite.prepare("SELECT id FROM keywords WHERE id = ?").get(kwId)).toBeUndefined();
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(physicalId)).toBeUndefined();
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(roamPhysicalPlaylistIdFor(kwId, USER_B))).toBeUndefined();
    expect(
      (sqlite.prepare("SELECT COUNT(*) AS n FROM playlist_songs WHERE playlist_id = ?").get(physicalId) as any).n,
    ).toBe(0);
    expect(
      (sqlite.prepare("SELECT COUNT(*) AS n FROM keyword_roam_user_state WHERE keyword_id = ?").get(kwId) as any).n,
    ).toBe(0);
    expect(
      (sqlite.prepare("SELECT COUNT(*) AS n FROM plugin_playlist_user_state WHERE logical_id = ?").get(logicalId) as any).n,
    ).toBe(0);
    const ssRow = sqlite.prepare("SELECT config FROM plugins WHERE name = 'core-smart-shuffle'").get() as any;
    const ssCfg = ssRow?.config ? JSON.parse(ssRow.config) : {};
    expect(ssCfg.playlistOverrides?.[logicalId]).toBeUndefined();
  });

  it("配置为空:同步后 keywords 表为空,不报错", () => {
    setConfig({ keywords: [] }, 1);
    expect(syncKeywordsFromConfig()).toEqual([]);
    expect(listKeywordRows()).toEqual([]);
  });
});

describe("命中过滤与可见性", () => {
  beforeEach(() => {
    setConfig({ keywords: ["抖音", "流行|POP"] }, 1);
    syncKeywordsFromConfig();
    seedSong("s1");
    seedPlaylist({ id: "p-public", name: "抖音热门", isPublic: 1 });
    seedPlaylist({ id: "p-imported", name: "抖音收藏", isPublic: 0, sourceUrl: "http://x/list" });
    seedPlaylist({ id: "p-alice-priv", name: "抖音私有", owner: USER_A, isPublic: 0 });
    seedPlaylist({ id: "p-bob-priv", name: "抖音小B", owner: USER_B, isPublic: 0 });
    seedPlaylist({ id: "p-study", name: "抖音学习", kind: "study", isPublic: 1 });
    seedPlaylist({ id: "pl-daily-today", name: "抖音·今日推荐", isPublic: 1 });
    seedPlaylist({ id: "pl-roam-x", name: "抖音·漫游", isPublic: 1, sourcePlugin: KEYWORD_ROAM_SOURCE_PLUGIN });
    seedPlaylist({ id: "p-pop", name: "POP金曲", isPublic: 1 });
    seedPlaylist({ id: "p-hot", name: "流行合集", isPublic: 0, sourceUrl: "http://x/2" });
  });

  it("sharedOnly: 公开 + 导入歌单;排除私有/他人私有/学习/系统歌单/漫游歌单", () => {
    const parsed = parseKeywordRaw("抖音")!;
    const ids = queryMatchingPlaylists(parsed, { sharedOnly: true }).map((r) => r.id);
    expect(new Set(ids)).toEqual(new Set(["p-public", "p-imported"]));
  });

  it("userId 视图叠加本人私有歌单,不泄露他人私有", () => {
    const parsed = parseKeywordRaw("抖音")!;
    const idsA = queryMatchingPlaylists(parsed, { userId: USER_A }).map((r) => r.id);
    expect(new Set(idsA)).toEqual(new Set(["p-public", "p-imported", "p-alice-priv"]));
    const idsB = queryMatchingPlaylists(parsed, { userId: USER_B }).map((r) => r.id);
    expect(new Set(idsB)).toEqual(new Set(["p-public", "p-imported", "p-bob-priv"]));
  });

  it("别名 OR 匹配且大小写不敏感", () => {
    const parsed = parseKeywordRaw("流行|POP")!;
    const ids = queryMatchingPlaylists(parsed, { sharedOnly: true }).map((r) => r.id);
    expect(new Set(ids)).toEqual(new Set(["p-pop", "p-hot"]));
    // 小写别名同样命中
    const lower = queryMatchingPlaylists(parseKeywordRaw("pop")!, { sharedOnly: true }).map((r) => r.id);
    expect(lower).toEqual(["p-pop"]);
  });

  it("LIKE 通配符按字面匹配", () => {
    seedPlaylist({ id: "p-pct", name: "100%流行", isPublic: 1 });
    seedPlaylist({ id: "p-plain", name: "100X流行", isPublic: 1 });
    const ids = queryMatchingPlaylists(parseKeywordRaw("100%")!, { sharedOnly: true }).map((r) => r.id);
    expect(ids).toEqual(["p-pct"]);
  });
});

describe("动态漫游歌单(每用户物理副本)", () => {
  it("跨歌单按 song_id 去重、每用户副本字段/当日幂等/force 重建", () => {
    setConfig({ keywords: ["抖音"] }, 1);
    syncKeywordsFromConfig();
    seedSong("s1");
    seedSong("s2");
    seedSong("s3");
    seedPlaylist({ id: "p1", name: "抖音一", isPublic: 1 });
    seedPlaylist({ id: "p2", name: "抖音二", isPublic: 1 });
    addPlaylistSongs("p1", ["s1", "s2", "s3"]);
    addPlaylistSongs("p2", ["s2", "s3"]);

    const kwId = keywordIdFor("抖音");
    const logicalId = roamPlaylistIdFor(kwId);
    const physicalId = roamPhysicalPlaylistIdFor(kwId, USER_A);
    const first = ensureKeywordRoam(kwId, USER_A, { force: true, dateStr: "2026-12-20" })!;
    expect(first.total).toBe(3);
    expect(first.matchedPlaylists).toBe(2);
    expect(first.playlistId).toBe(logicalId);
    expect(first.physicalId).toBe(physicalId);
    expect(first.userId).toBe(USER_A);

    // 旧全局共享行不再创建
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(logicalId)).toBeUndefined();
    const pl = sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(physicalId) as any;
    expect(pl.name).toBe("抖音·漫游");
    expect(pl.kind).toBe("music");
    expect(pl.owner_id).toBe(USER_A);
    expect(pl.is_public).toBe(0);
    expect(pl.source_plugin).toBe(KEYWORD_ROAM_SOURCE_PLUGIN);
    expect(pl.source_url).toBeNull();
    expect(pl.source_platform).toBe("");
    expect(pl.external_id).toBeNull();
    expect(pl.sync_enabled).toBe(0);
    expect(pl.favorite).toBe(0);
    expect(pl.plugin_logical_id).toBe(logicalId);
    expect(pl.song_count).toBe(3);
    expect(pl.comment).toContain("2026-12-20");
    const ids = (sqlite.prepare("SELECT song_id FROM playlist_songs WHERE playlist_id = ? ORDER BY position").all(physicalId) as any[]).map((r) => r.song_id);
    expect(new Set(ids)).toEqual(new Set(["s1", "s2", "s3"]));
    expect(ids).toHaveLength(3);

    // 同日重复调用幂等跳过(每用户状态表)
    const st = getKeywordRoamUserState(kwId, USER_A, "2026-12-20");
    expect(st?.generated_at).toBeTruthy();
    const second = ensureKeywordRoam(kwId, USER_A, { dateStr: "2026-12-20" })!;
    expect(second.skipped).toBe(true);
    expect(second.total).toBe(3);

    // force 重建不累积重复行
    addPlaylistSongs("p1", ["s1"]); // 追加一行重复引用
    const third = ensureKeywordRoam(kwId, USER_A, { force: true, dateStr: "2026-12-20" })!;
    expect(third.total).toBe(3);
    expect(
      (sqlite.prepare("SELECT COUNT(*) AS n FROM playlist_songs WHERE playlist_id = ?").get(physicalId) as any).n,
    ).toBe(3);

    // keywords 共享计数/封面日期同步
    const row = sqlite.prepare("SELECT * FROM keywords WHERE id = ?").get(kwId) as any;
    expect(row.playlist_count).toBe(2);
    expect(row.song_count).toBe(3);
    expect(row.cover_date).toBe("2026-12-20");
  });

  it("每用户隔离:不同用户各自独立副本,owner/私有/逻辑 id 正确", () => {
    setConfig({ keywords: ["抖音"] }, 1);
    syncKeywordsFromConfig();
    seedSong("s1");
    seedSong("s2");
    seedPlaylist({ id: "p1", name: "抖音一", isPublic: 1 });
    addPlaylistSongs("p1", ["s1", "s2"]);
    const kwId = keywordIdFor("抖音");
    const logicalId = roamPlaylistIdFor(kwId);
    const ra = ensureKeywordRoam(kwId, USER_A, { force: true, dateStr: "2026-12-20" })!;
    const rb = ensureKeywordRoam(kwId, USER_B, { force: true, dateStr: "2026-12-20" })!;
    expect(ra.physicalId).toBe(roamPhysicalPlaylistIdFor(kwId, USER_A));
    expect(rb.physicalId).toBe(roamPhysicalPlaylistIdFor(kwId, USER_B));
    expect(ra.physicalId).not.toBe(rb.physicalId);
    for (const [uid, pid] of [[USER_A, ra.physicalId!], [USER_B, rb.physicalId!]] as const) {
      const row = sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(pid) as any;
      expect(row.owner_id).toBe(uid);
      expect(row.is_public).toBe(0);
      expect(row.plugin_logical_id).toBe(logicalId);
      expect(row.song_count).toBe(2);
    }
    // 每用户独立幂等状态
    expect(getKeywordRoamUserState(kwId, USER_A, "2026-12-20")?.generated_at).toBeTruthy();
    expect(getKeywordRoamUserState(kwId, USER_B, "2026-12-20")?.generated_at).toBeTruthy();
    // 不同日期重新生成新副本内容(状态按 (keyword,user,date))
    const nextDay = ensureKeywordRoam(kwId, USER_A, { dateStr: "2026-12-21" })!;
    expect(nextDay.skipped).toBe(false);
  });

  it("默认超过 500 首截断为 500 首,配置 count 生效且变更触发重建", () => {
    setConfig({ keywords: ["抖音"] }, 1);
    syncKeywordsFromConfig();
    const songIds: string[] = [];
    for (let i = 0; i < 1005; i++) {
      seedSong(`bulk-${i}`);
      songIds.push(`bulk-${i}`);
    }
    seedPlaylist({ id: "p-big", name: "抖音大歌单", isPublic: 1 });
    addPlaylistSongs("p-big", songIds);
    const kwId = keywordIdFor("抖音");
    const r = ensureKeywordRoam(kwId, USER_A, { force: true, dateStr: "2026-12-20" })!;
    expect(r.total).toBe(500);
    const physicalId = roamPhysicalPlaylistIdFor(kwId, USER_A);
    expect(
      (sqlite.prepare("SELECT COUNT(*) AS n FROM playlist_songs WHERE playlist_id = ?").get(physicalId) as any).n,
    ).toBe(500);
    // 配置 count=3 → 当天即使已生成也按新数量重建
    setConfig({ keywords: ["抖音"], count: 3 }, 1);
    const r2 = ensureKeywordRoam(kwId, USER_A, { dateStr: "2026-12-20" })!;
    expect(r2.skipped).toBe(false);
    expect(r2.total).toBe(3);
  });

  it("0 命中:不生成用户副本,共享计数为 0", () => {
    setConfig({ keywords: ["无此关键词"] }, 1);
    syncKeywordsFromConfig();
    const kwId = keywordIdFor("无此关键词");
    const r = ensureKeywordRoam(kwId, USER_A, { force: true, dateStr: "2026-12-20" })!;
    expect(r.total).toBe(0);
    expect(
      sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(roamPhysicalPlaylistIdFor(kwId, USER_A)),
    ).toBeUndefined();
    const row = sqlite.prepare("SELECT * FROM keywords WHERE id = ?").get(kwId) as any;
    expect(row.playlist_count).toBe(0);
    expect(row.song_count).toBe(0);
    expect(row.cover_ref).toBeNull();
  });

  it("封面:优先抽命中歌单自身可解析封面,pl-<id> 作为 cover_ref,并镜像到各用户副本", () => {
    writeCoverFile("kw-cover-a.jpg");
    writeCoverFile("kw-cover-b.jpg");
    setConfig({ keywords: ["抖音"] }, 1);
    syncKeywordsFromConfig();
    seedSong("s1", "kw-cover-b.jpg");
    seedPlaylist({ id: "p1", name: "抖音一", isPublic: 1, coverArt: null });
    addPlaylistSongs("p1", ["s1"]);
    seedPlaylist({ id: "p2", name: "抖音二", isPublic: 1, coverArt: "kw-cover-a.jpg" });
    addPlaylistSongs("p2", ["s1"]);

    const kwId = keywordIdFor("抖音");
    ensureKeywordRoam(kwId, USER_A, { force: true, dateStr: "2026-12-20" });
    ensureKeywordRoam(kwId, USER_B, { force: true, dateStr: "2026-12-20" });
    const row = sqlite.prepare("SELECT * FROM keywords WHERE id = ?").get(kwId) as any;
    expect(row.cover_ref).toBe("pl-p2");
    expect(row.cover_playlist_id).toBe("p2");
    for (const uid of [USER_A, USER_B]) {
      const roam = sqlite
        .prepare("SELECT cover_art FROM playlists WHERE id = ?")
        .get(roamPhysicalPlaylistIdFor(kwId, uid)) as any;
      expect(roam.cover_art).toBe("kw-cover-a.jpg");
    }
  });

  it("封面:歌单无封面时回退首曲封面", () => {
    writeCoverFile("kw-song-cover.jpg");
    setConfig({ keywords: ["抖音"] }, 1);
    syncKeywordsFromConfig();
    seedSong("s1", "kw-song-cover.jpg");
    seedPlaylist({ id: "p1", name: "抖音一", isPublic: 1, coverArt: null });
    addPlaylistSongs("p1", ["s1"]);
    const kwId = keywordIdFor("抖音");
    ensureKeywordRoam(kwId, USER_A, { force: true, dateStr: "2026-12-20" });
    const row = sqlite.prepare("SELECT * FROM keywords WHERE id = ?").get(kwId) as any;
    expect(row.cover_ref).toBe("kw-song-cover.jpg");
    expect(row.cover_playlist_id).toBe("p1");
  });

  it("封面:都没有时回退 null", () => {
    setConfig({ keywords: ["抖音"] }, 1);
    syncKeywordsFromConfig();
    seedSong("s1", null);
    seedPlaylist({ id: "p1", name: "抖音一", isPublic: 1, coverArt: null });
    addPlaylistSongs("p1", ["s1"]);
    const kwId = keywordIdFor("抖音");
    ensureKeywordRoam(kwId, USER_A, { force: true, dateStr: "2026-12-20" });
    const row = sqlite.prepare("SELECT * FROM keywords WHERE id = ?").get(kwId) as any;
    expect(row.cover_ref).toBeNull();
    expect(row.cover_playlist_id).toBeNull();
  });

  it("旧全局共享 pl-kw-* 行迁移删除(无只读兜底),随后按用户懒生成", () => {
    setConfig({ keywords: ["抖音"] }, 1);
    syncKeywordsFromConfig();
    seedSong("s1");
    seedPlaylist({ id: "p1", name: "抖音一", isPublic: 1 });
    addPlaylistSongs("p1", ["s1"]);
    const kwId = keywordIdFor("抖音");
    const logicalId = roamPlaylistIdFor(kwId);
    // 旧共享行(source_plugin='keyword-roam', plugin_logical_id 为空)
    seedPlaylist({ id: logicalId, name: "抖音·漫游", isPublic: 1, sourcePlugin: KEYWORD_ROAM_SOURCE_PLUGIN });
    addPlaylistSongs(logicalId, ["s1"]);
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(logicalId)).toBeTruthy();

    expect(migrateLegacySharedKeywordRoam()).toBe(1);
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(logicalId)).toBeUndefined();
    expect(
      (sqlite.prepare("SELECT COUNT(*) AS n FROM playlist_songs WHERE playlist_id = ?").get(logicalId) as any).n,
    ).toBe(0);

    const r = ensureKeywordRoam(kwId, USER_A, { force: true, dateStr: "2026-12-20" })!;
    expect(r.total).toBe(1);
    expect(r.physicalId).toBe(roamPhysicalPlaylistIdFor(kwId, USER_A));
  });

  it("旧共享迁移不误删外置插件 pl-kw-* 歌单(go-music-dl 关键词入库)", () => {
    setConfig({ keywords: ["抖音"] }, 1);
    syncKeywordsFromConfig();
    seedSong("s1");
    seedPlaylist({
      id: "pl-kw-kugou-7690288",
      name: "抖音热歌",
      isPublic: 1,
      sourcePlugin: "go-music-dl",
      sourceUrl: "gmdl://keyword/kugou/7690288",
      coverArt: "cover.jpg",
    });
    addPlaylistSongs("pl-kw-kugou-7690288", ["s1"]);
    const kwId = keywordIdFor("抖音");
    const logicalId = roamPlaylistIdFor(kwId);
    seedPlaylist({ id: logicalId, name: "抖音·漫游", isPublic: 1, sourcePlugin: KEYWORD_ROAM_SOURCE_PLUGIN });
    addPlaylistSongs(logicalId, ["s1"]);

    expect(migrateLegacySharedKeywordRoam()).toBe(1);
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get("pl-kw-kugou-7690288")).toBeTruthy();
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(logicalId)).toBeUndefined();
  });

  it("同日封面指向的命中歌单被删:refresh 立即重抽可用封面", () => {
    setConfig({ keywords: ["抖音"] }, 1);
    syncKeywordsFromConfig();
    seedSong("s1");
    writeCoverFile("a.jpg");
    writeCoverFile("b.jpg");
    seedPlaylist({ id: "p1", name: "抖音一", isPublic: 1, coverArt: "a.jpg" });
    addPlaylistSongs("p1", ["s1"]);
    const kwId = keywordIdFor("抖音");
    const r1 = refreshKeywordSharedMeta(kwId, { dateStr: "2026-12-20", force: true })!;
    expect(r1.cover.playlistId).toBe("p1");

    sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id = 'p1'").run();
    sqlite.prepare("DELETE FROM playlists WHERE id = 'p1'").run();
    seedPlaylist({ id: "p2", name: "抖音二", isPublic: 1, coverArt: "b.jpg" });
    addPlaylistSongs("p2", ["s1"]);
    const r2 = refreshKeywordSharedMeta(kwId, { dateStr: "2026-12-20" })!;
    expect(r2.refreshed).toBe(true);
    expect(r2.cover.playlistId).toBe("p2");
    expect(r2.cover.ref).toBe("pl-p2");
    const row = sqlite.prepare("SELECT cover_playlist_id, cover_ref FROM keywords WHERE id = ?").get(kwId) as any;
    expect(row.cover_playlist_id).toBe("p2");
  });

  it("智能随机插件停用/异常时回退随机抽样顺序,不阻塞生成", () => {
    setConfig({ keywords: ["抖音"] }, 1);
    syncKeywordsFromConfig();
    seedSong("s1");
    seedSong("s2");
    seedPlaylist({ id: "p1", name: "抖音一", isPublic: 1 });
    addPlaylistSongs("p1", ["s1", "s2"]);
    const kwId = keywordIdFor("抖音");
    const orig = sqlite.prepare("SELECT enabled FROM plugins WHERE name = 'core-smart-shuffle'").get() as any;
    sqlite.prepare("UPDATE plugins SET enabled = 0 WHERE name = 'core-smart-shuffle'").run();
    try {
      const r = ensureKeywordRoam(kwId, USER_A, { force: true, dateStr: "2026-12-20" })!;
      expect(r.total).toBe(2);
      const ids = (sqlite.prepare("SELECT song_id FROM playlist_songs WHERE playlist_id = ?").all(r.physicalId!) as any[]).map((x) => x.song_id);
      expect(new Set(ids)).toEqual(new Set(["s1", "s2"]));
    } finally {
      sqlite.prepare("UPDATE plugins SET enabled = ? WHERE name = 'core-smart-shuffle'").run(orig?.enabled ?? 1);
    }
  });

  it("cleanupUserPluginCopies:删除用户全部类合副本/状态/待匹配任务,不影响其他用户", () => {
    setConfig({ keywords: ["抖音"] }, 1);
    syncKeywordsFromConfig();
    seedSong("s1");
    seedPlaylist({ id: "p1", name: "抖音一", isPublic: 1 });
    addPlaylistSongs("p1", ["s1"]);
    const kwId = keywordIdFor("抖音");
    const ra = ensureKeywordRoam(kwId, USER_A, { force: true, dateStr: "2026-12-20" })!;
    ensureKeywordRoam(kwId, USER_B, { force: true, dateStr: "2026-12-20" });
    sqlite.prepare("INSERT INTO plugin_auto_match_jobs (playlist_id, status, priority) VALUES (?, 'pending', 0)").run(ra.physicalId!);
    const res = cleanupUserPluginCopies(USER_A);
    expect(res.playlists).toBe(1);
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(ra.physicalId!)).toBeUndefined();
    expect(sqlite.prepare("SELECT playlist_id FROM plugin_auto_match_jobs WHERE playlist_id = ?").get(ra.physicalId!)).toBeUndefined();
    expect((sqlite.prepare("SELECT COUNT(*) AS n FROM keyword_roam_user_state WHERE user_id = ?").get(USER_A) as any).n).toBe(0);
    // USER_B 副本保留
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(roamPhysicalPlaylistIdFor(kwId, USER_B))).toBeTruthy();
  });
});

describe("对外视图 / 首页推荐 / 每日任务", () => {
  beforeEach(() => {
    setConfig({ keywords: ["抖音", "热歌", "经典"] }, 1);
    syncKeywordsFromConfig();
    seedSong("s1");
    seedSong("s2");
    seedPlaylist({ id: "p-douyin", name: "抖音神曲", isPublic: 1 });
    addPlaylistSongs("p-douyin", ["s1", "s2"]);
    seedPlaylist({ id: "p-hot", name: "热歌榜", isPublic: 1 });
    addPlaylistSongs("p-hot", ["s1"]);
    seedPlaylist({ id: "p-alice", name: "抖音私有", owner: USER_A, isPublic: 0 });
    addPlaylistSongs("p-alice", ["s2"]);
  });

  it("getKeywordsForUser: 含 0 命中关键词;私有歌单只计入本人视图", () => {
    const adminView = getKeywordsForUser(ADMIN_ID);
    expect(adminView.disabled).toBeUndefined();
    expect(adminView.items.map((k) => k.name)).toEqual(["抖音", "热歌", "经典"]);
    const dy = adminView.items[0];
    expect(dy.playlistCount).toBe(1);
    expect(dy.songCount).toBe(2);
    expect(dy.roamPlaylistId).toBe(roamPlaylistIdFor(keywordIdFor("抖音")));
    expect(adminView.items[2].playlistCount).toBe(0);
    expect(adminView.items[2].coverArt).toBeNull();

    const aliceView = getKeywordsForUser(USER_A);
    const dyA = aliceView.items[0];
    expect(dyA.playlistCount).toBe(2); // 共享 1 + 本人私有 1
    expect(dyA.songCount).toBe(2); // 去重后仍 2 首
    // 列表只返回逻辑 id 与共享元数据,不批量生成任何用户副本
    expect(
      (sqlite.prepare("SELECT COUNT(*) AS n FROM playlists WHERE COALESCE(plugin_logical_id, '') != ''").get() as any).n,
    ).toBe(0);
  });

  it("getKeywordsForUser: 插件停用返回空 + disabled", () => {
    setConfig({ keywords: ["抖音"] }, 0);
    const r = getKeywordsForUser(ADMIN_ID);
    expect(r.items).toEqual([]);
    expect(r.disabled).toBe(true);
  });

  it("getKeywordPlaylists: 只返回歌单字段、分页/query 过滤、排除系统歌单", () => {
    seedPlaylist({ id: "pl-daily-today", name: "抖音今日推荐", isPublic: 1 });
    seedPlaylist({ id: "p-douyin-2", name: "抖音合集", isPublic: 1 });
    const kwId = keywordIdFor("抖音");
    const r = getKeywordPlaylists(kwId, USER_A, { page: 1, pageSize: 1 })!;
    expect(r.total).toBe(3); // p-douyin + p-douyin-2(公开) + p-alice(私有);系统歌单排除
    expect(r.page).toBe(1);
    expect(r.pageSize).toBe(1);
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).not.toHaveProperty("songs");
    expect(Object.keys(r.items[0]).sort()).toEqual(
      ["coverArt", "duration", "id", "name", "public", "songCount", "sourcePlatform", "updatedAt"].sort(),
    );
    expect(r.keyword.name).toBe("抖音");

    const q = getKeywordPlaylists(kwId, USER_A, { query: "合集" })!;
    expect(q.total).toBe(1);
    expect(q.items[0].id).toBe("p-douyin-2");

    expect(getKeywordPlaylists("kw-nope", USER_A)).toBeNull();
  });

  it("recommendLocal: channel 形状、homeCount 限制、0 命中隐藏、配置顺序", () => {
    const res = recommendLocalKeywords();
    expect(res.channels).toHaveLength(1);
    const ch = res.channels[0];
    expect(ch.source).toBe("keyword");
    expect(ch.name).toBe("类合歌单");
    expect(ch.sortOrder).toBe(30);
    expect(ch.playlists.map((p) => p.name)).toEqual(["抖音", "热歌"]); // 经典 0 命中隐藏
    expect(ch.count).toBe(2);
    const card = ch.playlists[0];
    expect(card).toMatchObject({
      id: roamPlaylistIdFor(keywordIdFor("抖音")),
      name: "抖音",
      songCount: 2,
      imported: true,
      kind: "keyword",
    });
    expect(card.coverArt).toBeNull();

    setConfig({ keywords: ["抖音", "热歌", "经典"], homeCount: 1, sortOrder: 12 }, 1);
    const limited = recommendLocalKeywords();
    expect(limited.channels[0].playlists).toHaveLength(1);
    expect(limited.channels[0].sortOrder).toBe(12);

    // 顺序变化影响首页顺序
    setConfig({ keywords: ["热歌", "抖音"], homeCount: 6 }, 1);
    const ordered = recommendLocalKeywords();
    expect(ordered.channels[0].playlists.map((p) => p.name)).toEqual(["热歌", "抖音"]);

    setConfig({ keywords: [] }, 1);
    expect(recommendLocalKeywords().channels).toEqual([]);
  });

  it("recommendLocal: 插件停用返回空", () => {
    setConfig({ keywords: ["抖音"] }, 0);
    expect(recommendLocalKeywords().channels).toEqual([]);
  });


  it("recommendLocal(full): 返回全部类合歌单(不按 homeCount 截断、含 0 命中),附 playlistCount", async () => {
    setConfig({ keywords: ["抖音", "热歌", "经典"], homeCount: 1, sortOrder: 12 }, 1);
    refreshAllKeywordCounts();
    const res = recommendLocalKeywordsFull();
    expect(res.channels).toHaveLength(1);
    const ch = res.channels[0];
    expect(ch.source).toBe("keyword");
    expect(ch.name).toBe("类合歌单");
    expect(ch.sortOrder).toBe(12);
    expect(ch.playlists.map((p) => p.name)).toEqual(["抖音", "热歌", "经典"]);
    expect(ch.playlists[0]).toMatchObject({
      id: roamPlaylistIdFor(keywordIdFor("抖音")),
      playlistCount: 1,
      songCount: 2,
      imported: true,
      kind: "keyword",
    });
    // 0 命中仍展示(与 /v1/keywords 全量口径一致)
    expect(ch.playlists[2]).toMatchObject({ playlistCount: 0, songCount: 0 });
    // 首页模式仍按 homeCount 截断
    expect(recommendLocalKeywords().channels[0].playlists).toHaveLength(1);
    // 插件 full 模式走全量
    expect((await keywordRoamPlugin.recommendLocal({ full: true })).channels[0].playlists).toHaveLength(3);
    setConfig({ keywords: ["抖音"] }, 0);
    expect(recommendLocalKeywordsFull().channels).toEqual([]);
  });

  it("runDailyJob: 同步配置、重算计数并为活跃用户×关键词生成副本;停用返回 null", async () => {
    const summary = runKeywordRoamDailyJob({ force: true });
    expect(summary).toBeTruthy();
    expect(summary).toContain("3 个类合歌单");
    const rows = listKeywordRows();
    const dy = rows.find((r) => r.keyword_raw === "抖音")!;
    expect(dy.playlist_count).toBe(1);
    expect(dy.song_count).toBe(2);
    // 每个活跃用户都有独立物理副本(管理员/ALICE/BOB 均活跃)
    for (const uid of [ADMIN_ID, USER_A, USER_B]) {
      const pid = roamPhysicalPlaylistIdFor(dy.id, uid);
      const pl = sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(pid) as any;
      expect(pl, `user=${uid}`).toBeTruthy();
      expect(pl.owner_id).toBe(uid);
      expect(pl.plugin_logical_id).toBe(roamPlaylistIdFor(dy.id));
      expect(pl.is_public).toBe(0);
      expect(sqlite.prepare("SELECT COUNT(*) AS n FROM playlist_songs WHERE playlist_id = ?").get(pid)!.n).toBe(2);
    }
    // 旧全局共享行不生成
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ? AND COALESCE(plugin_logical_id, '') = ''").get(roamPlaylistIdFor(dy.id))).toBeUndefined();
    // 经典 0 命中不生成任何用户副本
    const jd = rows.find((r) => r.keyword_raw === "经典")!;
    expect(
      (sqlite.prepare("SELECT COUNT(*) AS n FROM playlists WHERE plugin_logical_id = ?").get(roamPlaylistIdFor(jd.id)) as any).n,
    ).toBe(0);

    setConfig({ keywords: ["抖音"] }, 0);
    expect(runKeywordRoamDailyJob()).toBe(null);
  });

  it("刷新计数缓存:歌单变化后 refreshAllKeywordCounts 更新计数", () => {
    refreshAllKeywordCounts();
    let row = sqlite.prepare("SELECT playlist_count, song_count FROM keywords WHERE id = ?").get(keywordIdFor("抖音")) as any;
    expect(row.playlist_count).toBe(1);
    seedPlaylist({ id: "p-new", name: "抖音新歌单", isPublic: 1 });
    addPlaylistSongs("p-new", ["s1"]);
    refreshAllKeywordCounts();
    row = sqlite.prepare("SELECT playlist_count, song_count FROM keywords WHERE id = ?").get(keywordIdFor("抖音")) as any;
    expect(row.playlist_count).toBe(2);
    expect(row.song_count).toBe(2);
  });

  it("getKeywordRoamConfig 默认值:homeCount 限制到 1~50、sortOrder 默认 30", () => {
    setConfig({ homeCount: 999, sortOrder: 0 }, 1);
    const cfg = getKeywordRoamConfig();
    expect(cfg.homeCount).toBe(50);
    expect(cfg.sortOrder).toBe(30);
    expect(cfg.enabled).toBe(true);
    expect(cfg.keywords).toHaveLength(DEFAULT_KEYWORDS.length);
  });
});
