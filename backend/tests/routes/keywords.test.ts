// MUST be the first import: redirects DATA_DIR to an isolated temp dir.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import { db, initDatabase, encryptPassword, sqlite } from "../../src/db/index.js";
import { users, userPermissions } from "../../src/db/schema.js";
import { authMiddleware } from "../../src/middleware/auth.js";
import { apiRoutes } from "../../src/routes/api/index.js";
import { registerBuiltinPlugins } from "../../src/plugins/builtins.js";
import { invalidateAccessCaches } from "../../src/services/access.js";
import {
  KEYWORD_ROAM_PLUGIN_ID,
  DEFAULT_KEYWORDS,
  keywordIdFor,
  roamPlaylistIdFor,
} from "../../src/services/plugin/keywordRoam.js";

const app = new Hono();
app.use("/rest/api/*", authMiddleware);
app.route("/rest/api", apiRoutes);

const PLAIN = "hunter2";
const SALT = "clientsalt123";
const ADMIN_ID = "u-admin";
const USER_ID = "u-normal";
const authQS = (username: string) => `u=${username}&t=${md5(PLAIN + SALT)}&s=${SALT}`;

async function call(method: string, path: string, username = "kwadmin") {
  const res = await app.request(`/rest/api${path}${path.includes("?") ? "&" : "?"}${authQS(username)}`, {
    method,
    headers: { "content-type": "application/json" },
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: res.status, body, text };
}

function setConfig(cfg: Record<string, any>, enabled = 1) {
  sqlite
    .prepare("UPDATE plugins SET config = ?, enabled = ? WHERE name = ?")
    .run(JSON.stringify(cfg), enabled, KEYWORD_ROAM_PLUGIN_ID);
}

function seedUser(id: string, username: string, admin: number) {
  if (db.select().from(users).all().some((u: any) => u.id === id || u.username === username)) return;
  db.insert(users)
    .values({
      id,
      username,
      password: "",
      salt: "s",
      subsonicSalt: SALT,
      passEnc: encryptPassword(PLAIN),
      isAdmin: admin,
      isActive: 1,
      email: `${username}@x.y`,
    })
    .run();
}

function seedPlaylist(id: string, name: string, isPublic: number, owner = ADMIN_ID, songIds: string[] = []) {
  const now = new Date().toISOString();
  sqlite
    .prepare(
      `INSERT INTO playlists (id, name, owner_id, is_public, comment, cover_art, source_url, source_platform, source_plugin, external_id, sync_enabled, kind, created_at, updated_at)
       VALUES (?, ?, ?, ?, '', NULL, NULL, '', NULL, NULL, 0, 'music', ?, ?)`,
    )
    .run(id, name, owner, isPublic, now, now);
  const ins = sqlite.prepare(
    "INSERT INTO playlist_songs (playlist_id, song_id, position, playable, created_at) VALUES (?, ?, ?, 1, ?)",
  );
  songIds.forEach((sid, i) => ins.run(id, sid, i, now));
  sqlite.prepare("UPDATE playlists SET song_count = ? WHERE id = ?").run(songIds.length, id);
}

function seedSong(id: string) {
  const now = new Date().toISOString();
  sqlite
    .prepare(
      "INSERT INTO songs (id, title, artist, album, duration, path, suffix, type, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    )
    .run(id, `Song ${id}`, "Artist", "Album", 180, `l:src:/tmp/${id}.mp3`, "mp3", "local", now);
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  registerBuiltinPlugins();
  seedUser(ADMIN_ID, "kwadmin", 1);
  seedUser(USER_ID, "kwnormal", 0);
});

beforeEach(() => {
  sqlite.prepare("DELETE FROM playlist_songs").run();
  sqlite.prepare("DELETE FROM playlists").run();
  sqlite.prepare("DELETE FROM keywords").run();
  sqlite.prepare("DELETE FROM songs").run();
  sqlite.prepare("DELETE FROM user_permissions").run();
  sqlite.prepare("DELETE FROM settings WHERE key LIKE 'keyword-roam:%'").run();
  invalidateAccessCaches();
  setConfig({}, 1);
});

describe("GET /v1/keywords", () => {
  it("返回全部关键词(含 0 计数),计数按用户可见范围计算", async () => {
    seedSong("s1");
    seedSong("s2");
    seedPlaylist("p1", "抖音热歌", 1, ADMIN_ID, ["s1", "s2"]);
    seedPlaylist("p2", "抖音私有", 0, USER_ID, ["s2"]);
    const res = await call("GET", "/v1/keywords", "kwadmin");
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.items).toHaveLength(DEFAULT_KEYWORDS.length);
    expect(res.body.items.map((k: any) => k.name)).toEqual(DEFAULT_KEYWORDS.map((raw) => raw.split("|")[0]));
    const dy = res.body.items[0];
    expect(dy).toMatchObject({
      id: keywordIdFor(DEFAULT_KEYWORDS[0]),
      raw: DEFAULT_KEYWORDS[0],
      name: "抖音",
      playlistCount: 1,
      songCount: 2,
      roamPlaylistId: roamPlaylistIdFor(keywordIdFor(DEFAULT_KEYWORDS[0])),
    });
    expect(dy.coverArt).toBeNull();
    expect(res.body.items[2]).toMatchObject({ name: "经典", playlistCount: 0, songCount: 0 });

    // 普通用户视图:叠加自己的私有命中歌单
    const normal = await call("GET", "/v1/keywords", "kwnormal");
    expect(normal.status).toBe(200);
    expect(normal.body.items[0]).toMatchObject({ playlistCount: 2, songCount: 2 });
  });

  it("插件停用:返回空 items + disabled:true", async () => {
    setConfig({ keywords: ["抖音"] }, 0);
    const res = await call("GET", "/v1/keywords", "kwadmin");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, items: [], disabled: true });
  });

  it("权限:撤销 library.browse 的普通用户返回 403", async () => {
    db.insert(userPermissions).values({ userId: USER_ID, permKey: "library.browse", granted: 0, updatedAt: new Date().toISOString() }).run();
    invalidateAccessCaches(USER_ID);
    const res = await call("GET", "/v1/keywords", "kwnormal");
    expect(res.status).toBe(403);
  });
});

describe("GET /v1/keywords/:id/playlists", () => {
  it("返回关键词信息 + 命中歌单分页(只含歌单字段),支持 query 过滤", async () => {
    seedSong("s1");
    seedSong("s2");
    seedPlaylist("p1", "抖音热歌合集", 1, ADMIN_ID, ["s1", "s2"]);
    seedPlaylist("p2", "抖音精选", 1, ADMIN_ID, ["s1"]);
    seedPlaylist("p3", "抖音私有", 0, USER_ID, ["s2"]);
    seedPlaylist("pl-daily-today", "抖音今日推荐", 1, ADMIN_ID, ["s1"]);

    const kwId = keywordIdFor(DEFAULT_KEYWORDS[0]);
    const res = await call("GET", `/v1/keywords/${kwId}/playlists?page=1&pageSize=2`, "kwadmin");
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.keyword).toMatchObject({ id: kwId, raw: DEFAULT_KEYWORDS[0], name: "抖音", playlistCount: 2, songCount: 2 });
    expect(res.body.keyword.roamPlaylistId).toBe(roamPlaylistIdFor(kwId));
    expect(res.body.total).toBe(2); // 系统歌单排除
    expect(res.body.page).toBe(1);
    expect(res.body.pageSize).toBe(2);
    expect(res.body.items).toHaveLength(2);
    for (const item of res.body.items) {
      expect(item).not.toHaveProperty("songs");
      expect(item).not.toHaveProperty("tracks");
      expect(Object.keys(item).sort()).toEqual(
        ["coverArt", "duration", "id", "name", "public", "songCount", "sourcePlatform", "updatedAt"].sort(),
      );
    }

    const withPrivate = await call("GET", `/v1/keywords/${kwId}/playlists`, "kwnormal");
    expect(withPrivate.body.total).toBe(3);

    const q = await call("GET", `/v1/keywords/${kwId}/playlists?query=精选`, "kwadmin");
    expect(q.body.total).toBe(1);
    expect(q.body.items[0].id).toBe("p2");

    // pageSize 上限 100
    const capped = await call("GET", `/v1/keywords/${kwId}/playlists?pageSize=999`, "kwadmin");
    expect(capped.body.pageSize).toBe(100);
  });

  it("关键词不存在返回 404 success:false", async () => {
    const res = await call("GET", "/v1/keywords/kw-deadbeef00/playlists", "kwadmin");
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });

  it("插件停用时详情返回 404", async () => {
    seedSong("s1");
    seedPlaylist("p1", "抖音热歌", 1, ADMIN_ID, ["s1"]);
    const kwId = keywordIdFor("抖音");
    setConfig({ keywords: ["抖音"] }, 0);
    const res = await call("GET", `/v1/keywords/${kwId}/playlists`, "kwadmin");
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });
});

describe("GET /v1/local-recommend 透传关键词频道", () => {
  it("source=keyword 频道卡片带 kind:'keyword' 与动态歌单 id", async () => {
    seedSong("s1");
    seedPlaylist("p1", "抖音金曲", 1, ADMIN_ID, ["s1"]);
    seedPlaylist("p2", "经典老歌", 1, ADMIN_ID, ["s1"]);
    const res = await call("GET", "/v1/local-recommend", "kwadmin");
    expect(res.status).toBe(200);
    const ch = (res.body.channels || []).find((c: any) => c.source === "keyword");
    expect(ch).toBeTruthy();
    expect(ch.name).toBe("类合歌单");
    expect(ch.sortOrder).toBe(30);
    expect(ch.playlists.map((p: any) => p.name)).toEqual(["抖音", "经典"]);
    expect(ch.playlists[0]).toMatchObject({
      id: roamPlaylistIdFor(keywordIdFor(DEFAULT_KEYWORDS[0])),
      kind: "keyword",
      imported: true,
      songCount: 1,
    });
  });
});
