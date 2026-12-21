// 任务文档 line 487：三端消费路径(Web Home/Keywords/Genres、Flutter style/keyword detail、
// HA 首页/详情/播放)在类合逻辑 id 下行为不变(页面零改动的后端契约守卫)。
// MUST be the first import: 隔离 DATA_DIR 后再加载后端模块。
import "../plugins/_env.js";

import { describe, it, expect, beforeAll } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import { initDatabase, encryptPassword, sqlite } from "../../src/db/index.js";
import { authMiddleware } from "../../src/middleware/auth.js";
import { apiRoutes } from "../../src/routes/api/index.js";
import { restRoutes } from "../../src/routes/rest/index.js";
import { registerBuiltinPlugins } from "../../src/plugins/builtins.js";
import {
  KEYWORD_ROAM_PLUGIN_ID,
  keywordIdFor,
  roamPlaylistIdFor,
  roamPhysicalPlaylistIdFor,
  syncKeywordsFromConfig,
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
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, body: json, text };
}

const sr = (r: any) => r?.body?.["subsonic-response"] ?? null;

function seedUser(id: string, username: string, admin: number) {
  const now = new Date().toISOString();
  sqlite
    .prepare(
      "INSERT INTO users (id, username, password, salt, subsonic_salt, pass_enc, is_admin, is_active, email, created_at, updated_at, last_active_at) VALUES (?,?,'','s',?,?,?,1,'a@b.c',?,?,?)",
    )
    .run(id, username, SALT, encryptPassword(PLAIN), admin, now, now, now);
}

let logicalId = "";
let physicalId = "";

async function ensureCopy(username = "alice") {
  const r = await apiReq("GET", `/v1/playlists/${logicalId}/tracks`, username);
  expect(r.status, r.text).toBe(200);
  return r;
}

const hasNoPhysical = (r: { text: string }) => {
  expect(r.text).not.toContain(physicalId);
  expect(r.text).not.toContain(encodeURIComponent(physicalId));
};

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  registerBuiltinPlugins();
  seedUser("u1", "alice", 1);
  seedUser("u2", "bob", 0);
  seedUser("u3", "carol", 0);
  const now = new Date().toISOString();
  const insSong = sqlite.prepare(
    "INSERT INTO songs (id, title, artist, album, duration, path, suffix, type, genre, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
  );
  insSong.run("s1", "Song One", "Artist", "Album", 180, "l:src:/tmp/one.mp3", "mp3", "local", "Pop", now);
  insSong.run("s2", "Song Two", "Artist", "Album", 200, "l:src:/tmp/two.mp3", "mp3", "local", "Pop", now);
  sqlite
    .prepare(
      `INSERT INTO playlists (id, name, owner_id, is_public, comment, cover_art, source_url, source_platform, source_plugin, external_id, sync_enabled, kind, created_at, updated_at)
       VALUES ('p1', '抖音金曲', 'u1', 1, '', NULL, NULL, '', NULL, NULL, 0, 'music', ?, ?)`,
    )
    .run(now, now);
  const insPS = sqlite.prepare(
    "INSERT INTO playlist_songs (playlist_id, song_id, position, playable, created_at) VALUES (?,?,?,1,?)",
  );
  insPS.run("p1", "s1", 0, now);
  insPS.run("p1", "s2", 1, now);
  sqlite.prepare("UPDATE playlists SET song_count = 2 WHERE id = 'p1'").run();

  // 只保留 keyword-roam 参与推荐/关键词链路,避免其它插件(每日/本地/随机/平台推荐)干扰。
  sqlite
    .prepare(
      "UPDATE plugins SET enabled = 0 WHERE name IN ('daily-roam','daily-recommend','local-recommend','random-songs','local-random-recommend')",
    )
    .run();
  sqlite
    .prepare("UPDATE plugins SET enabled = 1, config = ? WHERE name = ?")
    .run(JSON.stringify({ keywords: ["抖音"] }), KEYWORD_ROAM_PLUGIN_ID);
  // 关键词行必须先落库(真实运行由每日任务/列表接口同步),否则逻辑 id 无法经身份注册表识别。
  syncKeywordsFromConfig();

  logicalId = roamPlaylistIdFor(keywordIdFor("抖音"));
  physicalId = roamPhysicalPlaylistIdFor(keywordIdFor("抖音"), "u1");
});

describe("Web Home / Keywords / Genres(逻辑 id 下行为不变)", () => {
  it("Web Home: /v1/local-recommend 类合频道卡片返回逻辑 id,列表读取不懒生成", async () => {
    const res = await apiReq("GET", "/v1/local-recommend", "bob");
    expect(res.status, res.text).toBe(200);
    const ch = (res.body.channels || []).find((c: any) => c.source === "keyword");
    expect(ch).toBeTruthy();
    expect(ch.name).toBe("类合歌单");
    expect(ch.playlists).toHaveLength(1);
    expect(ch.playlists[0]).toMatchObject({
      id: logicalId,
      name: "抖音",
      kind: "keyword",
      imported: true,
      songCount: 2,
      playlistCount: 1,
    });
    hasNoPhysical(res);
    // 列表/首页路径不生成用户副本
    expect(sqlite.prepare("SELECT id FROM playlists WHERE owner_id = 'u2' AND plugin_logical_id IS NOT NULL").get()).toBeUndefined();
  });

  it("Web Home: /v1/home/recommend-section 与 /v1/recommend/home-cards 契约不变且不泄漏副本", async () => {
    const section = await apiReq("GET", "/v1/home/recommend-section", "bob");
    expect(section.status, section.text).toBe(200);
    expect(section.body).toHaveProperty("success");
    expect(section.body).toHaveProperty("hourBucket");
    expect(Array.isArray(section.body.fixed)).toBe(true);
    expect(Array.isArray(section.body.random)).toBe(true);
    // 随机补位池不得出现类合副本/逻辑 id(非固定卡)
    expect((section.body.random || []).map((c: any) => c.id)).not.toContain(logicalId);
    hasNoPhysical(section);

    const cards = await apiReq("GET", "/v1/recommend/home-cards", "bob");
    expect(cards.status, cards.text).toBe(200);
    expect(Array.isArray(cards.body.cards)).toBe(true);
    hasNoPhysical(cards);
  });

  it("Web Keywords/Genres: /v1/keywords、详情命中歌单、/v1/genres 契约不变且返回逻辑 id", async () => {
    const kw = await apiReq("GET", "/v1/keywords", "bob");
    expect(kw.status, kw.text).toBe(200);
    expect(kw.body.success).toBe(true);
    expect(kw.body.items).toHaveLength(1);
    expect(kw.body.items[0]).toMatchObject({
      id: keywordIdFor("抖音"),
      name: "抖音",
      playlistCount: 1,
      songCount: 2,
      roamPlaylistId: logicalId,
    });
    hasNoPhysical(kw);

    const detail = await apiReq("GET", `/v1/keywords/${keywordIdFor("抖音")}/playlists`, "bob");
    expect(detail.status, detail.text).toBe(200);
    expect(detail.body.keyword.roamPlaylistId).toBe(logicalId);
    expect(detail.body.items.map((p: any) => p.id)).toEqual(["p1"]);
    expect(Object.keys(detail.body.items[0]).sort()).toEqual(
      ["coverArt", "duration", "id", "name", "public", "songCount", "sourcePlatform", "updatedAt"].sort(),
    );
    hasNoPhysical(detail);

    const genres = await apiReq("GET", "/v1/genres", "bob");
    expect(genres.status, genres.text).toBe(200);
    expect(genres.body.items.map((g: any) => g.name)).toContain("Pop");
    hasNoPhysical(genres);

    // 搜索/列表读取不触发懒生成
    const list = await apiReq("GET", "/v1/playlists?pageSize=200&query=%E6%BC%AB%E6%B8%B8", "bob");
    expect(list.status, list.text).toBe(200);
    expect(list.body.items.map((p: any) => p.id)).not.toContain(logicalId);
    hasNoPhysical(list);
    expect(sqlite.prepare("SELECT id FROM playlists WHERE owner_id = 'u2' AND plugin_logical_id IS NOT NULL").get()).toBeUndefined();
  });
});

describe("Flutter style / keyword detail(逻辑 id 下行为不变)", () => {
  it("风格页全量频道 /v1/local-recommend/channel 返回逻辑 id 与共享计数,不生成副本", async () => {
    const res = await apiReq(
      "GET",
      `/v1/local-recommend/channel?pluginId=${KEYWORD_ROAM_PLUGIN_ID}&source=keyword`,
      "bob",
    );
    expect(res.status, res.text).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.channel).toBeTruthy();
    expect(res.body.channel.source).toBe("keyword");
    expect(res.body.channel.playlists).toHaveLength(1);
    expect(res.body.channel.playlists[0]).toMatchObject({
      id: logicalId,
      name: "抖音",
      kind: "keyword",
      songCount: 2,
      playlistCount: 1,
    });
    hasNoPhysical(res);
    expect(sqlite.prepare("SELECT id FROM playlists WHERE owner_id = 'u2' AND plugin_logical_id IS NOT NULL").get()).toBeUndefined();
  });

  it("关键词详情 tracks:逻辑 id 按 actor 懒生成本人副本,对外统一逻辑 id(不暴露物理 id)", async () => {
    const r = await ensureCopy("alice");
    expect(r.body.playlist.id).toBe(logicalId);
    const ids = (r.body.items || r.body.tracks || []).map((t: any) => t.id);
    expect(new Set(ids)).toEqual(new Set(["s1", "s2"]));
    hasNoPhysical(r);
    // 物理副本落库但对外不可见
    const row = sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(physicalId) as any;
    expect(row).toBeTruthy();
    expect(row.plugin_logical_id).toBe(logicalId);
    expect(row.owner_id).toBe("u1");
    expect(row.is_public).toBe(0);
    expect(row.source_url).toBeNull();

    // 另一用户按逻辑 id 读取得到自己的副本,互不串用
    const carol = await ensureCopy("carol");
    expect(carol.body.playlist.id).toBe(logicalId);
    const carolPhys = roamPhysicalPlaylistIdFor(keywordIdFor("抖音"), "u3");
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(carolPhys)).toBeTruthy();
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(physicalId)).toBeTruthy();
  });

  it("REST/Navidrome: getPlaylists/getPlaylist 返回逻辑 id,条目契约不变", async () => {
    await ensureCopy("alice");
    const list = await restGet("/getPlaylists", "alice");
    expect(list.status).toBe(200);
    const ids = (sr(list)?.playlists?.playlist || []).map((p: any) => p.id);
    expect(ids).toContain(logicalId);
    expect(ids).not.toContain(physicalId);
    hasNoPhysical(list);

    const detail = await restGet(`/getPlaylist?id=${logicalId}`, "alice");
    expect(detail.status).toBe(200);
    expect(sr(detail)?.status).toBe("ok");
    expect(sr(detail)?.playlist?.id).toBe(logicalId);
    const entryIds = (sr(detail)?.playlist?.entry || []).map((e: any) => e.id);
    expect(new Set(entryIds)).toEqual(new Set(["s1", "s2"]));
    hasNoPhysical(detail);
  });
});

describe("HA 首页/详情/播放(逻辑 id 下行为不变)", () => {
  it("HA 首页分区清单与导出/池排除副本", async () => {
    const sections = await restGet("/api/v1/home/sections", "alice");
    expect(sections.status, sections.text).toBe(200);
    const keys = (sr(sections)?.homeSections?.sections || []).map((s: any) => s.key);
    expect(keys).toEqual(["random-songs", "recent-playlists", "home-recommend", "local-recommend", "platform-recommend"]);
    hasNoPhysical(sections);

    await ensureCopy("alice");
    const exported = await apiReq("GET", "/v1/playlists/export-all", "alice");
    expect(exported.status, exported.text).toBe(200);
    expect((exported.body.playlists || []).map((p: any) => p.name)).not.toContain("抖音·漫游");
    hasNoPhysical(exported);

    // 副本存在后:首页推荐分区随机池与 home-cards 仍排除副本(不泄漏逻辑/物理 id)
    const section = await apiReq("GET", "/v1/home/recommend-section", "alice");
    expect(section.status, section.text).toBe(200);
    expect((section.body.random || []).map((c: any) => c.id)).not.toContain(logicalId);
    hasNoPhysical(section);
    const cards = await apiReq("GET", "/v1/recommend/home-cards", "alice");
    expect(cards.status, cards.text).toBe(200);
    expect((cards.body.cards || []).map((c: any) => c.id)).not.toContain(logicalId);
    hasNoPhysical(cards);
  });

  it("HA 播放:POST /v1/play playlist + shuffle + 逻辑 id → 按 actor 解析副本并成功起播", async () => {
    await ensureCopy("alice");
    const reg = await apiReq("POST", "/v1/peers/register", "alice", {
      name: "HA 播放器",
      clientId: "ha-card-client-1",
      platform: "android",
    });
    expect(reg.status, reg.text).toBe(200);
    const peerId = reg.body?.peer?.peerId as string;
    expect(typeof peerId).toBe("string");
    expect(peerId.startsWith("local:")).toBe(true);

    const play = await apiReq("POST", "/v1/play", "alice", {
      peerId,
      type: "playlist",
      id: logicalId,
      playMode: "shuffle",
    });
    expect(play.status, play.text).toBe(200);
    expect(play.body.success).toBe(true);
    expect(play.body.id).toBe(logicalId);
    expect(play.body.name).toBe("抖音·漫游");
    expect(play.body.queued).toBe(2);
    hasNoPhysical(play);

    // 队列来源落逻辑 id(客户端正在播放匹配/HA 逻辑 id 契约),模式透传 shuffle
    const row = sqlite.prepare("SELECT source_playlist_id, play_mode FROM local_queues WHERE user_id = 'u1'").get() as any;
    expect(row).toBeTruthy();
    expect(row.source_playlist_id).toBe(logicalId);
    expect(row.play_mode).toBe("shuffle");
  });

  it("stub 不入队端到端:含未匹配条目的歌单起播只入可播曲,不设占位", async () => {
    const now = new Date().toISOString();
    sqlite
      .prepare(
        `INSERT INTO playlists (id, name, owner_id, is_public, comment, cover_art, source_url, source_platform, source_plugin, external_id, sync_enabled, kind, created_at, updated_at)
         VALUES ('p-stub', '含待匹配', 'u3', 0, '', NULL, NULL, '', NULL, NULL, 0, 'music', ?, ?)`,
      )
      .run(now, now);
    const insPS = sqlite.prepare(
      "INSERT INTO playlist_songs (playlist_id, song_id, position, playable, external_title, created_at) VALUES (?,?,?,?,?,?)",
    );
    insPS.run("p-stub", "s1", 0, 1, null, now);
    insPS.run("p-stub", null, 1, 0, "未匹配占位", now);

    const reg = await apiReq("POST", "/v1/peers/register", "carol", {
      name: "Carol 本机",
      clientId: "carol-client-1",
      platform: "android",
    });
    expect(reg.status, reg.text).toBe(200);
    const peerId = reg.body?.peer?.peerId as string;
    const play = await apiReq("POST", "/v1/play", "carol", {
      peerId,
      type: "playlist",
      id: "p-stub",
      playMode: "shuffle",
    });
    expect(play.status, play.text).toBe(200);
    expect(play.body.success).toBe(true);
    expect(play.body.queued).toBe(1);

    const q = sqlite.prepare("SELECT items_json FROM local_queues WHERE user_id = 'u3'").get() as any;
    expect(q).toBeTruthy();
    const items = JSON.parse(q.items_json);
    expect(items).toHaveLength(1);
    expect(items[0].songId).toBe("s1");
  });
});

describe("停用端到端:类合停用冻结保留、不再懒生成、列表隐藏、重新启用恢复", () => {
  it("已有副本可读且受保护;无副本用户逻辑 id 404;推荐/关键词隐藏;启用后恢复", async () => {
    await ensureCopy("alice");
    sqlite.prepare("UPDATE plugins SET enabled = 0 WHERE name = ?").run(KEYWORD_ROAM_PLUGIN_ID);
    try {
      // 已有副本冻结可读,对外仍回显逻辑 id
      const frozen = await apiReq("GET", `/v1/playlists/${logicalId}/tracks`, "alice");
      expect(frozen.status, frozen.text).toBe(200);
      expect(frozen.body.playlist.id).toBe(logicalId);
      hasNoPhysical(frozen);
      // 副本不可删除/改名(固定保护 + 副本禁改)
      const del = await apiReq("DELETE", `/playlist/${logicalId}`, "alice");
      expect(del.status).toBe(400);
      // 无副本用户按逻辑 id 读取 404,不懒生成
      const bob = await apiReq("GET", `/v1/playlists/${logicalId}/tracks`, "bob");
      expect(bob.status).toBe(404);
      expect(sqlite.prepare("SELECT id FROM playlists WHERE owner_id = 'u2' AND plugin_logical_id IS NOT NULL").get()).toBeUndefined();
      // 关键词/推荐入口隐藏
      const kw = await apiReq("GET", "/v1/keywords", "alice");
      expect(kw.status, kw.text).toBe(200);
      expect(kw.body.items || []).toHaveLength(0);
      const rec = await apiReq("GET", "/v1/local-recommend", "alice");
      expect(rec.status, rec.text).toBe(200);
      expect((rec.body.channels || []).find((c: any) => c.source === "keyword")).toBeFalsy();
    } finally {
      sqlite.prepare("UPDATE plugins SET enabled = 1 WHERE name = ?").run(KEYWORD_ROAM_PLUGIN_ID);
    }
    // 重新启用后恢复入口与懒生成能力
    const kw2 = await apiReq("GET", "/v1/keywords", "alice");
    expect(kw2.status, kw2.text).toBe(200);
    expect(kw2.body.items).toHaveLength(1);
    const rec2 = await apiReq("GET", "/v1/local-recommend", "alice");
    expect((rec2.body.channels || []).find((c: any) => c.source === "keyword")).toBeTruthy();
  });
});
