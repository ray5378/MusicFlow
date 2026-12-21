// 阶段 3 路由/访问控制/停用语义回归(任务文档 line 465/469/470/472)。
// MUST be the first import: redirects DATA_DIR to an isolated temp dir.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll } from "vitest";
import fs from "fs";
import path from "path";
import sharp from "sharp";
import { Hono } from "hono";
import md5 from "md5";
import { initDatabase, encryptPassword, sqlite } from "../../src/db/index.js";
import { authMiddleware } from "../../src/middleware/auth.js";
import { apiRoutes } from "../../src/routes/api/index.js";
import { restRoutes } from "../../src/routes/rest/index.js";
import { registerBuiltinPlugins } from "../../src/plugins/builtins.js";
import { getDataDir } from "../../src/utils/env.js";
import { RANDOM_PLAYLIST_ID } from "../../src/services/plugin/randomSongs.js";
import { DAILY_ROAM_PLUGIN_ID, ROAM_PLAYLIST_ID } from "../../src/services/plugin/dailyRoam.js";
import { markUserPlaylistState, physicalPlaylistId } from "../../src/services/smartShuffle/userPlaylists.js";

const apiApp = new Hono();
apiApp.use("/rest/api/*", authMiddleware);
apiApp.route("/rest/api", apiRoutes);

const restApp = new Hono();
restApp.use("/rest/*", authMiddleware);
restApp.route("/rest", restRoutes);

const PLAIN = "hunter2";
const SALT = "clientsalt123";
const authQS = (username = "alice") => `u=${username}&t=${md5(PLAIN + SALT)}&s=${SALT}`;

async function apiReq(method: string, p: string, username = "alice", body?: any) {
  const res = await apiApp.request(`/rest/api${p}${p.includes("?") ? "&" : "?"}${authQS(username)}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, body: json, text };
}

async function restGet(p: string, username = "alice") {
  const res = await restApp.request(`/rest${p}${p.includes("?") ? "&" : "?"}${authQS(username)}`);
  return { status: res.status, headers: res.headers, body: await res.text() };
}

function seedUser(id: string, username: string, admin: number) {
  const now = new Date().toISOString();
  sqlite
    .prepare(
      "INSERT INTO users (id, username, password, salt, subsonic_salt, pass_enc, is_admin, is_active, email, created_at, updated_at, last_active_at) VALUES (?,?,'','s',?,?,?,1,'a@b.c',?,?,?)",
    )
    .run(id, username, SALT, encryptPassword(PLAIN), admin, now, now, now);
}

const U1_COPY = physicalPlaylistId(ROAM_PLAYLIST_ID, "u1");

beforeAll(async () => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  registerBuiltinPlugins();
  seedUser("u1", "alice", 1);
  seedUser("u2", "bob", 0);
  seedUser("u3", "carol", 1);
  const now = new Date().toISOString();
  const insSong = sqlite.prepare(
    "INSERT INTO songs (id, title, artist, album, duration, path, suffix, type, kind, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
  );
  for (let i = 1; i <= 4; i++) {
    insSong.run(`s${i}`, `Song ${i}`, "Artist", "Album", 180, `l:src:/tmp/s${i}.mp3`, "mp3", "local", "music", now);
  }
  // 造一张真实封面文件用于封面访问控制断言
  const dir = path.join(getDataDir(), "covers");
  fs.mkdirSync(dir, { recursive: true });
  const buf = await sharp({
    create: { width: 64, height: 64, channels: 3, background: { r: 12, g: 34, b: 56 } },
  })
    .jpeg()
    .toBuffer();
  fs.writeFileSync(path.join(dir, "stage3-cover.jpg"), buf);

  // u1 的「今日漫游」副本(含封面),用于读取/保护/停用冻结断言。
  // 预置 ready 状态避免读取时触发生成,保证副本内容冻结可断言。
  sqlite
    .prepare(
      `INSERT INTO playlists (id, name, owner_id, is_public, comment, cover_art, source_url, source_platform, source_plugin, plugin_logical_id, sync_enabled, kind, created_at, updated_at)
       VALUES (?,?,?,0,'',?,NULL,'',?,?,0,'music',?,?)`,
    )
    .run(U1_COPY, "今日漫游", "u1", "stage3-cover.jpg", DAILY_ROAM_PLUGIN_ID, ROAM_PLAYLIST_ID, now, now);
  const insPS = sqlite.prepare("INSERT INTO playlist_songs (playlist_id, song_id, position, playable, created_at) VALUES (?,?,?,1,?)");
  insPS.run(U1_COPY, "s1", 0, now);
  insPS.run(U1_COPY, "s2", 1, now);
  sqlite.prepare("UPDATE playlists SET song_count = 2 WHERE id = ?").run(U1_COPY);
  markUserPlaylistState(ROAM_PLAYLIST_ID, "u1", {
    status: "ready",
    startedAt: now,
    completedAt: now,
    lastGeneratedAt: now,
    targetCount: 500,
    partial: false,
  });
});

describe("阶段3:配置归一/访问控制/停用语义", () => {
  it("sourcePlaylists 保存归一:物理副本 id 与带空白值统一归一为逻辑 id", async () => {
    for (const pluginName of ["daily-roam", "local-recommend"]) {
      const row = sqlite.prepare("SELECT id FROM plugins WHERE name = ?").get(pluginName) as any;
      expect(row).toBeTruthy();
      const put = await apiReq("PUT", `/v1/plugins/${row.id}`, "alice", {
        config: {
          showOnHome: false,
          homePosition: 0,
          sourcePlaylists: ["pl-daily-today:u1", "  pl-daily-local  ", "pl-random-songs:u1", "", 123],
        },
      });
      expect(put.status, put.text).toBe(200);
      const after = sqlite.prepare("SELECT config FROM plugins WHERE id = ?").get(row.id) as any;
      const cfg = JSON.parse(after.config || "{}");
      expect(cfg.sourcePlaylists).toEqual(["pl-daily-today", "pl-daily-local", "pl-random-songs"]);
    }
  });

  it("物理副本访问控制:本人/管理员只读可读,其他用户 404;封面同样不跨用户泄露", async () => {
    const physEnc = encodeURIComponent(U1_COPY);
    const own = await apiReq("GET", `/v1/playlists/${physEnc}/tracks`, "alice");
    expect(own.status).toBe(200);
    const admin = await apiReq("GET", `/v1/playlists/${physEnc}/tracks`, "carol");
    expect(admin.status).toBe(200);
    const other = await apiReq("GET", `/v1/playlists/${physEnc}/tracks`, "bob");
    expect(other.status).toBe(404);

    const coverId = `pl-${encodeURIComponent(U1_COPY)}`;
    const ownCover = await restGet(`/getCoverArt?id=${coverId}&size=64`, "alice");
    expect(ownCover.status).toBe(200);
    expect((ownCover.headers.get("content-type") || "").toLowerCase()).toContain("image/jpeg");
    const adminCover = await restGet(`/getCoverArt?id=${coverId}&size=64`, "carol");
    expect(adminCover.status).toBe(200);
    expect((adminCover.headers.get("content-type") || "").toLowerCase()).toContain("image/jpeg");
    const otherCover = await restGet(`/getCoverArt?id=${coverId}&size=64`, "bob");
    expect(otherCover.status).toBe(200);
    expect((otherCover.headers.get("content-type") || "").toLowerCase()).toContain("image/svg+xml");
  });

  it("停用插件:首页卡隐藏、已有副本冻结可读、逻辑 id 不再懒生成、保护仍生效;重新启用恢复", async () => {
    // 今日漫游打开首页卡,来源设为随机歌单(重新启用后 bob 懒生成走本地曲库,不触网)
    sqlite
      .prepare("UPDATE plugins SET enabled = 1, config = ? WHERE name = ?")
      .run(JSON.stringify({ sourcePlaylists: [RANDOM_PLAYLIST_ID], showOnHome: true, homePosition: 5 }), DAILY_ROAM_PLUGIN_ID);
    try {
      const cardsOn = await apiReq("GET", "/v1/recommend/home-cards", "alice");
      expect(cardsOn.status).toBe(200);
      expect((cardsOn.body?.cards || []).map((c: any) => c.playlistId)).toContain(ROAM_PLAYLIST_ID);

      sqlite.prepare("UPDATE plugins SET enabled = 0 WHERE name = ?").run(DAILY_ROAM_PLUGIN_ID);

      const cardsOff = await apiReq("GET", "/v1/recommend/home-cards", "alice");
      expect(cardsOff.status).toBe(200);
      expect((cardsOff.body?.cards || []).map((c: any) => c.playlistId)).not.toContain(ROAM_PLAYLIST_ID);

      // 已有副本冻结可读(逻辑 id 解析到已有行,内容未变)
      const frozen = await apiReq("GET", `/v1/playlists/${ROAM_PLAYLIST_ID}/tracks`, "alice");
      expect(frozen.status).toBe(200);
      const frozenIds = (frozen.body.items || frozen.body.tracks || []).map((t: any) => t.id);
      expect(new Set(frozenIds)).toEqual(new Set(["s1", "s2"]));

      // 缺失副本的用户不再懒生成
      const bobRead = await apiReq("GET", `/v1/playlists/${ROAM_PLAYLIST_ID}/tracks`, "bob");
      expect(bobRead.status).toBe(404);
      expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(physicalPlaylistId(ROAM_PLAYLIST_ID, "u2"))).toBeUndefined();

      // 固定保护仍生效(删除/改名被拒),数据未被删除
      const del = await apiReq("DELETE", `/playlist/${encodeURIComponent(U1_COPY)}`, "alice");
      expect(del.status, del.text).toBe(400);
      const rename = await apiReq("PUT", `/v1/playlists/${encodeURIComponent(U1_COPY)}`, "alice", { name: "改名" });
      expect(rename.status).toBe(400);
      expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(U1_COPY)).toBeTruthy();
      expect((sqlite.prepare("SELECT COUNT(*) AS n FROM playlist_songs WHERE playlist_id = ?").get(U1_COPY) as any).n).toBe(2);

      // 重新启用:首页卡恢复,懒生成恢复
      sqlite.prepare("UPDATE plugins SET enabled = 1 WHERE name = ?").run(DAILY_ROAM_PLUGIN_ID);
      const cardsBack = await apiReq("GET", "/v1/recommend/home-cards", "alice");
      expect((cardsBack.body?.cards || []).map((c: any) => c.playlistId)).toContain(ROAM_PLAYLIST_ID);
      const bobBack = await apiReq("GET", `/v1/playlists/${ROAM_PLAYLIST_ID}/tracks`, "bob");
      expect(bobBack.status).toBe(200);
      expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(physicalPlaylistId(ROAM_PLAYLIST_ID, "u2"))).toBeTruthy();
    } finally {
      sqlite.prepare("UPDATE plugins SET enabled = 1 WHERE name = ?").run(DAILY_ROAM_PLUGIN_ID);
    }
  });
});
