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
  KEYWORD_ROAM_SOURCE_PLUGIN,
  keywordIdFor,
  roamPlaylistIdFor,
  roamPhysicalPlaylistIdFor,
} from "../../src/services/plugin/keywordRoam.js";

const apiApp = new Hono();
apiApp.use("/rest/api/*", authMiddleware);
apiApp.route("/rest/api", apiRoutes);

const restApp = new Hono();
restApp.use("/rest/*", authMiddleware);
restApp.route("/rest", restRoutes);

const PLAIN = "hunter2";
const SALT = "clientsalt123";
const authQS = (username = "alice") => `u=${username}&t=${md5(PLAIN + SALT)}&s=${SALT}`;

async function apiGet(path: string, username = "alice") {
  const res = await apiApp.request(`/rest/api${path}${path.includes("?") ? "&" : "?"}${authQS(username)}`);
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: res.status, body, text };
}

async function restGet(path: string, username = "alice") {
  const res = await restApp.request(`/rest${path}${path.includes("?") ? "&" : "?"}${authQS(username)}`);
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

const sr = (r: any) => r?.body?.["subsonic-response"] ?? null;

// vitest sequence.shuffle 会打乱文件内用例顺序:每个依赖「u1 已有副本」的用例先自行确保副本存在。
async function ensureCopy() {
  const phys = roamPhysicalPlaylistIdFor(keywordIdFor("抖音"), "u1");
  const row = sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(phys);
  if (!row) {
    const r = await apiGet(`/v1/playlists/${logicalId}/tracks`);
    expect(r.status).toBe(200);
  }
}

let logicalId = "";
let physicalId = "";

function seedUser(id: string, username: string, admin: number) {
  const now = new Date().toISOString();
  sqlite
    .prepare(
      "INSERT INTO users (id, username, password, salt, subsonic_salt, pass_enc, is_admin, is_active, email, created_at, updated_at, last_active_at) VALUES (?,?,'','s',?,?,?,1,'a@b.c',?,?,?)",
    )
    .run(id, username, SALT, encryptPassword(PLAIN), admin, now, now, now);
}

beforeAll(async () => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  registerBuiltinPlugins();
  const now = new Date().toISOString();
  seedUser("u1", "alice", 1); // 普通管理员(有自己副本)
  seedUser("u2", "bob", 0); // 普通用户(不可见 u1 私有副本)
  seedUser("u3", "carol", 1); // 另一管理员(仅自己副本,不应见 u1 副本)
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

  // GET /v1/keywords 只返回逻辑 id 与共享元数据,不批量生成用户副本
  const res = await apiGet("/v1/keywords");
  expect(res.status).toBe(200);
  logicalId = res.body.items[0].roamPlaylistId;
  physicalId = roamPhysicalPlaylistIdFor(keywordIdFor("抖音"), "u1");
  expect(logicalId).toBe(roamPlaylistIdFor(keywordIdFor("抖音")));
  expect(sqlite.prepare("SELECT id FROM playlists WHERE plugin_logical_id = ?").get(logicalId)).toBeUndefined();
});

describe("类合歌单每用户副本:按 actor 懒生成、对外逻辑 id", () => {
  it("逻辑 id 读取 tracks 按当前用户懒生成本人私有副本(字段正确)", async () => {
    const tracks = await apiGet(`/v1/playlists/${logicalId}/tracks`);
    expect(tracks.status).toBe(200);
    const trackIds = (tracks.body.items || tracks.body.tracks || []).map((t: any) => t.id);
    expect(new Set(trackIds)).toEqual(new Set(["s1", "s2"]));
    // 响应对外统一逻辑 id
    expect(tracks.body.playlist.id).toBe(logicalId);

    const row = sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(physicalId) as any;
    expect(row).toBeTruthy();
    expect(row.name).toBe("抖音·漫游");
    expect(row.owner_id).toBe("u1");
    expect(row.is_public).toBe(0);
    expect(row.source_plugin).toBe(KEYWORD_ROAM_SOURCE_PLUGIN);
    expect(row.source_url).toBeNull();
    expect(row.plugin_logical_id).toBe(logicalId);
    expect(row.song_count).toBe(2);
    // 旧全局共享行不存在
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(logicalId)).toBeUndefined();
  });

  it("本人列表/搜索可见(与自建混排平铺,返回逻辑 id);他人与管理员的他人副本不可见", async () => {
    await ensureCopy();
    const all = await apiGet("/v1/playlists?pageSize=200");
    expect(all.status).toBe(200);
    const ids = all.body.items.map((p: any) => p.id);
    expect(ids).toContain("p1");
    expect(ids).toContain(logicalId);
    expect(ids).not.toContain(physicalId); // 对外不暴露物理 id
    expect(all.body.total).toBe(2);

    const q = await apiGet("/v1/playlists?query=%E6%BC%AB%E6%B8%B8"); // 漫游
    expect(q.body.total).toBe(1);
    expect(q.body.items[0].id).toBe(logicalId);

    // 普通用户 u2:不可见 u1 的私有副本
    const bob = await apiGet("/v1/playlists?pageSize=200", "bob");
    const bobIds = bob.body.items.map((p: any) => p.id);
    expect(bobIds).toContain("p1");
    expect(bobIds).not.toContain(logicalId);

    // 另一管理员 u3:仅自己副本 + 非副本歌单(管理员列表不再全量暴露他人副本)
    const carol = await apiGet("/v1/playlists?pageSize=200", "carol");
    const carolIds = carol.body.items.map((p: any) => p.id);
    expect(carolIds).toContain("p1");
    expect(carolIds).not.toContain(logicalId);

    // GET /playlist(Navidrome 兼容):本人可见逻辑 id,他人不可见
    const nav = await apiGet("/playlist");
    expect(nav.status).toBe(200);
    const navIds = (Array.isArray(nav.body) ? nav.body : nav.body.items || []).map((p: any) => p.id);
    expect(navIds).toContain("p1");
    expect(navIds).toContain(logicalId);
    expect(navIds).not.toContain(physicalId);
    const navBob = await apiGet("/playlist", "bob");
    const navBobIds = (Array.isArray(navBob.body) ? navBob.body : navBob.body.items || []).map((p: any) => p.id);
    expect(navBobIds).not.toContain(logicalId);
  });

  it("export-all 与首页歌单池排除插件托管用户副本", async () => {
    await ensureCopy();
    const exported = await apiGet("/v1/playlists/export-all");
    expect(exported.status).toBe(200);
    const names = (exported.body.playlists || []).map((p: any) => p.name);
    expect(names).not.toContain("抖音·漫游");

    __resetPlaylistPoolForTest();
    const pool = buildPlaylistPool({ id: "u1", isAdmin: true });
    const ids = pool.items.map((p: any) => p.id);
    expect(ids).toContain("p1");
    expect(ids).not.toContain(logicalId);
    expect(ids).not.toContain(physicalId);
  });

  it("REST getPlaylists:本人可见逻辑 id;管理员他人副本不可见;getPlaylist 逻辑 id 可读且回逻辑 id", async () => {
    await ensureCopy();
    const list = await restGet("/getPlaylists");
    const ids = (sr(list)?.playlists?.playlist || []).map((p: any) => p.id);
    expect(ids).toContain("p1");
    expect(ids).toContain(logicalId);
    expect(ids).not.toContain(physicalId);

    const carolList = await restGet("/getPlaylists", "carol");
    const carolIds = (sr(carolList)?.playlists?.playlist || []).map((p: any) => p.id);
    expect(carolIds).toContain("p1");
    expect(carolIds).not.toContain(logicalId);

    const detail = await restGet(`/getPlaylist?id=${logicalId}`);
    expect(sr(detail)?.status).toBe("ok");
    expect(sr(detail)?.playlist?.id).toBe(logicalId);
    const detailIds = (sr(detail)?.playlist?.entry || []).map((e: any) => e.id);
    expect(new Set(detailIds)).toEqual(new Set(["s1", "s2"]));

    // 他人用物理 id 越权读取被拒(私有)
    const forbidden = await restGet(`/getPlaylist?id=${encodeURIComponent(physicalId)}`, "bob");
    expect(sr(forbidden)?.status).toBe("failed");
    const forbiddenApi = await apiGet(`/v1/playlists/${encodeURIComponent(physicalId)}/tracks`, "bob");
    expect(forbiddenApi.status).toBe(404);
  });

  it("副本禁改 name/isPublic/syncEnabled(仅允许曲目增删)", async () => {
    await ensureCopy();
    const put = await apiApp.request(
      `/rest/api/v1/playlists/${encodeURIComponent(physicalId)}?${authQS("alice")}`,
      { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "改名" }) },
    );
    expect(put.status).toBe(400);
    const row = sqlite.prepare("SELECT name FROM playlists WHERE id = ?").get(physicalId) as any;
    expect(row.name).toBe("抖音·漫游");

    // 曲目增删仍可用(不改名/公开/同步的 PUT 放行)
    const okPut = await apiApp.request(
      `/rest/api/v1/playlists/${encodeURIComponent(physicalId)}?${authQS("alice")}`,
      { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({}) },
    );
    expect(okPut.status).toBe(200);
  });
});
