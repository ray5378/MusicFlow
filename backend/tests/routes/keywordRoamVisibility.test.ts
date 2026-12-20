// MUST be the first import: redirects DATA_DIR to an isolated temp dir.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import { initDatabase, encryptPassword, sqlite } from "../../src/db/index.js";
import { authMiddleware } from "../../src/middleware/auth.js";
import { apiRoutes } from "../../src/routes/api/index.js";
import { restRoutes } from "../../src/routes/rest/index.js";
import { registerBuiltinPlugins } from "../../src/plugins/builtins.js";
import { buildPlaylistPool, __resetPlaylistPoolForTest } from "../../src/routes/api/playlists.js";
import {
  KEYWORD_ROAM_PLUGIN_ID,
  keywordIdFor,
  roamPlaylistIdFor,
} from "../../src/services/plugin/keywordRoam.js";

const apiApp = new Hono();
apiApp.use("/rest/api/*", authMiddleware);
apiApp.route("/rest/api", apiRoutes);

const restApp = new Hono();
restApp.use("/rest/*", authMiddleware);
restApp.route("/rest", restRoutes);

const PLAIN = "hunter2";
const SALT = "clientsalt123";
const authQS = () => `u=alice&t=${md5(PLAIN + SALT)}&s=${SALT}`;

async function apiGet(path: string) {
  const res = await apiApp.request(`/rest/api${path}${path.includes("?") ? "&" : "?"}${authQS()}`);
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: res.status, body, text };
}

async function restGet(path: string) {
  const res = await restApp.request(`/rest${path}${path.includes("?") ? "&" : "?"}${authQS()}`);
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

const sr = (r: any) => r?.body?.["subsonic-response"] ?? null;

let roamId = "";

beforeAll(async () => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  registerBuiltinPlugins();
  const now = new Date().toISOString();
  sqlite
    .prepare(
      "INSERT INTO users (id, username, password, salt, subsonic_salt, pass_enc, is_admin, is_active, email, created_at, updated_at) VALUES ('u1','alice','','s',?,?,1,1,'a@b.c',?,?)",
    )
    .run(SALT, encryptPassword(PLAIN), now, now);
  sqlite
    .prepare(
      "INSERT INTO songs (id, title, artist, album, duration, path, suffix, type, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    )
    .run("s1", "Song One", "Artist", "Album", 180, "l:src:/tmp/one.mp3", "mp3", "local", now);
  sqlite
    .prepare(
      "INSERT INTO songs (id, title, artist, album, duration, path, suffix, type, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
    )
    .run("s2", "Song Two", "Artist", "Album", 200, "l:src:/tmp/two.mp3", "mp3", "local", now);
  sqlite
    .prepare(
      `INSERT INTO playlists (id, name, owner_id, is_public, comment, cover_art, source_url, source_platform, source_plugin, external_id, sync_enabled, kind, created_at, updated_at)
       VALUES ('p1', '抖音金曲', 'u1', 1, '', NULL, NULL, '', NULL, NULL, 0, 'music', ?, ?)`,
    )
    .run(now, now);
  sqlite
    .prepare("INSERT INTO playlist_songs (playlist_id, song_id, position, playable, created_at) VALUES (?,?,?,1,?)")
    .run("p1", "s1", 0, now);
  sqlite
    .prepare("INSERT INTO playlist_songs (playlist_id, song_id, position, playable, created_at) VALUES (?,?,?,1,?)")
    .run("p1", "s2", 1, now);
  sqlite.prepare("UPDATE playlists SET song_count = 2 WHERE id = 'p1'").run();
  sqlite
    .prepare("UPDATE plugins SET enabled = 1, config = ? WHERE name = ?")
    .run(JSON.stringify({ keywords: ["抖音"] }), KEYWORD_ROAM_PLUGIN_ID);

  // 触发关键词列表 → 懒生成当日动态漫游歌单
  const res = await apiGet("/v1/keywords");
  expect(res.status).toBe(200);
  roamId = res.body.items[0].roamPlaylistId;
  expect(roamId).toBe(roamPlaylistIdFor(keywordIdFor("抖音")));
});

describe("关键词漫游动态歌单:普通列表/搜索隐藏,详情可用", () => {
  it("动态漫游歌单已生成且真实存在", () => {
    const row = sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(roamId) as any;
    expect(row).toBeTruthy();
    expect(row.name).toBe("抖音·漫游");
    expect(row.source_plugin).toBe("keyword-roam");
    expect(row.song_count).toBe(2);
  });

  it("GET /v1/playlists(buildPlaylistsPage):不含动态歌单,搜索也不返回", async () => {
    const all = await apiGet("/v1/playlists?pageSize=200");
    expect(all.status).toBe(200);
    const ids = all.body.items.map((p: any) => p.id);
    expect(ids).toContain("p1");
    expect(ids).not.toContain(roamId);
    expect(all.body.total).toBe(1);

    const q = await apiGet("/v1/playlists?query=%E6%BC%AB%E6%B8%B8"); // 漫游
    expect(q.body.total).toBe(0);
    expect(q.body.items).toEqual([]);
  });

  it("GET /playlist(Navidrome 兼容):不含动态歌单", async () => {
    const res = await apiGet("/playlist");
    expect(res.status).toBe(200);
    const ids = (Array.isArray(res.body) ? res.body : res.body.items || []).map((p: any) => p.id);
    expect(ids).toContain("p1");
    expect(ids).not.toContain(roamId);
  });

  it("export-all 不导出动态歌单", async () => {
    const res = await apiGet("/v1/playlists/export-all");
    expect(res.status).toBe(200);
    const names = (res.body.playlists || []).map((p: any) => p.name);
    expect(names).not.toContain("抖音·漫游");
  });

  it("首页歌单池 buildPlaylistPool 不含动态歌单", () => {
    __resetPlaylistPoolForTest();
    const pool = buildPlaylistPool({ id: "u1", isAdmin: true });
    const ids = pool.items.map((p: any) => p.id);
    expect(ids).toContain("p1");
    expect(ids).not.toContain(roamId);
  });

  it("REST getPlaylists:不含动态歌单;getPlaylist 详情仍可访问", async () => {
    const list = await restGet("/getPlaylists");
    const ids = (sr(list)?.playlists?.playlist || []).map((p: any) => p.id);
    expect(ids).toContain("p1");
    expect(ids).not.toContain(roamId);

    const detail = await restGet(`/getPlaylist?id=${roamId}`);
    expect(sr(detail)?.status).toBe("ok");
    const detailIds = (sr(detail)?.playlist?.entry || []).map((e: any) => e.id);
    expect(new Set(detailIds)).toEqual(new Set(["s1", "s2"]));

    const tracks = await apiGet(`/v1/playlists/${roamId}/tracks`);
    expect(tracks.status).toBe(200);
    const trackIds = (tracks.body.items || tracks.body.tracks || []).map((t: any) => t.id);
    expect(new Set(trackIds)).toEqual(new Set(["s1", "s2"]));
  });
});
