// 阶段 5/6 回归:本地随机队列权威序列、显式增量接口、queue/play 快照 diff、
// 推荐池逻辑 id/可见性、管理员副本可见性、旧设置字段兼容。
import "../plugins/_env.js";

import { describe, it, expect, beforeAll } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import { initDatabase, encryptPassword, sqlite } from "../../src/db/index.js";
import { authMiddleware } from "../../src/middleware/auth.js";
import { apiRoutes } from "../../src/routes/api/index.js";
import { registerBuiltinPlugins } from "../../src/plugins/builtins.js";
import { roamPlaylistIdFor, keywordIdFor, syncKeywordsFromConfig, KEYWORD_ROAM_PLUGIN_ID } from "../../src/services/plugin/keywordRoam.js";

const app = new Hono();
app.use("/rest/api/*", authMiddleware);
app.route("/rest/api", apiRoutes);

const PLAIN = "hunter2";
const SALT = "st6salt";
const qs = (u = "alice") => `u=${u}&t=${md5(PLAIN + SALT)}&s=${SALT}&clientId=st6-client-1`;

async function req(method: string, p: string, username = "alice", body?: any) {
  const res = await app.request(`/rest/api${p}${p.includes("?") ? "&" : "?"}${qs(username)}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, body: json, text };
}

function seedUser(id: string, username: string, admin: number) {
  const now = new Date().toISOString();
  sqlite.prepare(
    "INSERT INTO users (id, username, password, salt, subsonic_salt, pass_enc, is_admin, is_active, email, created_at, updated_at, last_active_at) VALUES (?,?,'','s',?,?,?,1,'a@b.c',?,?,?)",
  ).run(id, username, SALT, encryptPassword(PLAIN), admin, now, now, now);
}

function seedSongs(n: number) {
  const now = new Date().toISOString();
  const ins = sqlite.prepare(
    "INSERT INTO songs (id, title, artist, album, duration, path, suffix, type, genre, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
  );
  for (let i = 1; i <= n; i++) {
    ins.run(`s${i}`, `Song ${i}`, i % 2 ? "Artist A" : "Artist B", "Album", 180, `l:src:/tmp/s${i}.mp3`, "mp3", "local", "Pop", now);
  }
}

function seedPlaylist(id: string, owner: string, songIds: string[], opts: { kind?: string; public?: number } = {}) {
  const now = new Date().toISOString();
  sqlite.prepare(
    `INSERT INTO playlists (id, name, owner_id, is_public, comment, cover_art, source_url, source_platform, source_plugin, external_id, sync_enabled, kind, created_at, updated_at)
     VALUES (?,?,?,?,'',NULL,NULL,'',NULL,NULL,0,?,?,?)`,
  ).run(id, `PL ${id}`, owner, opts.public ?? 1, opts.kind ?? "music", now, now);
  const ins = sqlite.prepare("INSERT INTO playlist_songs (playlist_id, song_id, position, playable, created_at) VALUES (?,?,?,1,?)");
  songIds.forEach((sid, i) => ins.run(id, sid, i, now));
  sqlite.prepare("UPDATE playlists SET song_count = ? WHERE id = ?").run(songIds.length, id);
}

async function registerPeer(username: string, clientId: string) {
  const r = await req("POST", "/v1/peers/register", username, { name: `${username} 本机`, clientId, platform: "android" });
  expect(r.status, r.text).toBe(200);
  return r.body.peer.peerId as string;
}

let peerId = "";
let logicalId = "";
let physicalId = "";

beforeAll(async () => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  registerBuiltinPlugins();
  seedUser("u1", "alice", 1);
  seedUser("u2", "bob", 0);
  seedUser("u3", "carol", 0);
  seedSongs(10);
  seedPlaylist("p-shuffle", "u1", ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10"]);
  seedPlaylist("p-private-bob", "u2", ["s1", "s2"], { public: 0 });
  seedPlaylist("p-douyin", "u1", ["s1", "s2"]);
  sqlite.prepare("UPDATE playlists SET name = '抖音精选' WHERE id = 'p-douyin'").run();
  // 类合逻辑歌单(用于管理员/推荐池/隔离测试)
  sqlite.prepare("UPDATE plugins SET enabled = 0 WHERE name IN ('daily-roam','local-recommend','random-songs','local-random-recommend')").run();
  sqlite.prepare("UPDATE plugins SET enabled = 1, config = ? WHERE name = ?").run(JSON.stringify({ keywords: ["抖音"] }), KEYWORD_ROAM_PLUGIN_ID);
  syncKeywordsFromConfig();
  logicalId = roamPlaylistIdFor(keywordIdFor("抖音"));
  physicalId = `${logicalId}:u1`;
  peerId = await registerPeer("alice", "st6-client-1");
});

describe("本地随机队列权威序列与显式增量接口", () => {
  it("POST /v1/play 本地 playlist+shuffle 返回 shuffleOrder/shufflePos/当前曲/queue_rev,起播落序列头", async () => {
    const r = await req("POST", "/v1/play", "alice", { peerId, type: "playlist", id: "p-shuffle", playMode: "shuffle" });
    expect(r.status, r.text).toBe(200);
    expect(r.body.success).toBe(true);
    expect(r.body.queued).toBe(10);
    expect(Array.isArray(r.body.shuffleOrder)).toBe(true);
    expect(r.body.shuffleOrder).toHaveLength(10);
    expect(new Set(r.body.shuffleOrder).size).toBe(10);
    expect(r.body.shufflePos).toBe(0);
    expect(Number(r.body.queueRev)).toBeGreaterThan(0);
    // 起播当前曲 = 序列头
    expect(r.body.songId).toBe(`s${r.body.shuffleOrder[0] + 1}`);

    const snap = await req("GET", `/v1/peers/${encodeURIComponent(peerId)}/queue`, "alice");
    expect(snap.status, snap.text).toBe(200);
    const q = snap.body;
    expect(q.currentIndex).toBe(r.body.shuffleOrder[0]);
    expect(q.shufflePos).toBe(0);
    expect(q.queueRev).toBe(r.body.queueRev);
    expect(q.items).toHaveLength(10);
    expect(q.items[0].entryKey).toBeTruthy();
  });

  it("增量接口按 entryKey 跳播/加歌/删歌/重排:只增量维护,不整体重洗", async () => {
    // 独立重建队列(测试可能乱序执行)
    const reset = await req("POST", "/v1/play", "alice", { peerId, type: "playlist", id: "p-shuffle", playMode: "shuffle" });
    expect(reset.status, reset.text).toBe(200);
    const snap0 = (await req("GET", `/v1/peers/${encodeURIComponent(peerId)}/queue`, "alice")).body;
    const keys: string[] = snap0.items.map((it: any) => it.entryKey);
    const order0: number[] = snap0.shuffleOrder.slice();
    const rev0 = snap0.queueRev;

    // jump:只定位游标,序列不变
    const j = await req("POST", `/v1/peers/${encodeURIComponent(peerId)}/queue/incremental`, "alice", { op: "jump", entryKey: keys[4] });
    expect(j.status, j.text).toBe(200);
    expect(j.body.currentEntryKey).toBe(keys[4]);
    expect(j.body.shuffleOrder).toEqual(order0);
    expect(j.body.shufflePos).toBe(order0.indexOf(4));
    expect(j.body.queueRev).toBe(rev0);

    // add:新曲只进剩余序列,既有下标不重映射
    const add = await req("POST", `/v1/peers/${encodeURIComponent(peerId)}/queue/incremental`, "alice", {
      op: "add",
      items: [{ songId: "s1", title: "Song 1", artist: "Artist A", duration: 180 }],
    });
    expect(add.status, add.text).toBe(200);
    expect(add.body.entryKeys).toHaveLength(11);
    const addedKey = add.body.entryKeys[10];
    expect(add.body.shuffleOrder).toHaveLength(11);
    // 既有 10 项相对顺序不变(仅新项插入)
    expect(add.body.shuffleOrder.filter((i: number) => i < 10)).toEqual(order0);

    // remove:按 entryKey 删除,剩余映射保持
    const rem = await req("POST", `/v1/peers/${encodeURIComponent(peerId)}/queue/incremental`, "alice", { op: "remove", entryKeys: [addedKey] });
    expect(rem.status, rem.text).toBe(200);
    expect(rem.body.entryKeys).toHaveLength(10);
    expect(rem.body.shuffleOrder).toEqual(order0);

    // reorder:完整排列拖拽,返回新条目序且序列仍为合法排列
    const reversed = rem.body.entryKeys.slice().reverse();
    const reo = await req("POST", `/v1/peers/${encodeURIComponent(peerId)}/queue/incremental`, "alice", { op: "reorder", entryKeys: reversed });
    expect(reo.status, reo.text).toBe(200);
    expect(reo.body.entryKeys).toEqual(reversed);
    expect(new Set(reo.body.shuffleOrder).size).toBe(10);

    // 非法排列拒绝
    const bad = await req("POST", `/v1/peers/${encodeURIComponent(peerId)}/queue/incremental`, "alice", { op: "reorder", entryKeys: reversed.slice(0, 3) });
    expect(bad.status).toBe(400);
  });

  it("增量 add 支持 afterEntryKey 插到锚点后;锚点不存在返回 400 且不落库", async () => {
    const reset = await req("POST", "/v1/play", "alice", { peerId, type: "playlist", id: "p-shuffle", playMode: "shuffle" });
    expect(reset.status, reset.text).toBe(200);
    const snap0 = (await req("GET", `/v1/peers/${encodeURIComponent(peerId)}/queue`, "alice")).body;
    const keys: string[] = snap0.items.map((it: any) => it.entryKey);

    const add = await req("POST", `/v1/peers/${encodeURIComponent(peerId)}/queue/incremental`, "alice", {
      op: "add",
      items: [{ songId: "s99", title: "Song 99", artist: "Artist Z", duration: 180, entryKey: "q:s99#0" }],
      afterEntryKey: keys[2],
    });
    expect(add.status, add.text).toBe(200);
    expect(add.body.entryKeys).toEqual([...keys.slice(0, 3), "q:s99#0", ...keys.slice(3)]);

    const bad = await req("POST", `/v1/peers/${encodeURIComponent(peerId)}/queue/incremental`, "alice", {
      op: "add",
      items: [{ songId: "s98", title: "Song 98", artist: "Artist Z", duration: 180, entryKey: "q:s98#0" }],
      afterEntryKey: "q:missing#0",
    });
    expect(bad.status).toBe(400);
    const snap1 = (await req("GET", `/v1/peers/${encodeURIComponent(peerId)}/queue`, "alice")).body;
    expect(snap1.items).toHaveLength(11);
    expect(snap1.items.some((it: any) => it.songId === "s98")).toBe(false);
  });

  it("queue/play 快照 diff:单次增歌/同集合重排增量维护 shuffleOrder 并递增 queueRev;换队列重建", async () => {
    // 独立重建队列(测试可能乱序执行)
    const reset = await req("POST", "/v1/play", "alice", { peerId, type: "playlist", id: "p-shuffle", playMode: "shuffle" });
    expect(reset.status, reset.text).toBe(200);
    const snap0 = (await req("GET", `/v1/peers/${encodeURIComponent(peerId)}/queue`, "alice")).body;
    const items0 = snap0.items;
    const keys0: string[] = items0.map((it: any) => it.entryKey);
    const order0: number[] = snap0.shuffleOrder.slice();
    const rev0 = snap0.queueRev;

    // 单次插入一首(保留 entryKey)
    const items1 = [...items0, { songId: "s2", title: "Song 2", artist: "Artist B", duration: 180 }];
    const p1 = await req("POST", `/v1/peers/${encodeURIComponent(peerId)}/queue/play`, "alice", { items: items1, startIndex: snap0.currentIndex });
    expect(p1.status, p1.text).toBe(200);
    const snap1 = (await req("GET", `/v1/peers/${encodeURIComponent(peerId)}/queue`, "alice")).body;
    expect(snap1.items).toHaveLength(11);
    expect(snap1.queueRev).toBe(rev0 + 1);
    // 旧键相对顺序保持(新项可插在游标后,不重排旧项)
    expect(snap1.shuffleOrder.filter((i: number) => i < 10)).toEqual(order0);

    // 同集合重排
    const items2 = snap1.items.slice().reverse();
    const p2 = await req("POST", `/v1/peers/${encodeURIComponent(peerId)}/queue/play`, "alice", { items: items2, startIndex: 0 });
    expect(p2.status, p2.text).toBe(200);
    const snap2 = (await req("GET", `/v1/peers/${encodeURIComponent(peerId)}/queue`, "alice")).body;
    expect(snap2.queueRev).toBe(snap1.queueRev + 1);
    expect(new Set(snap2.shuffleOrder).size).toBe(11);

    // 明显换队列 → 重置重建(queueRev 回 1)
    const items3 = [
      { songId: "s3", title: "Song 3", artist: "Artist A", duration: 180 },
      { songId: "s4", title: "Song 4", artist: "Artist B", duration: 180 },
      { songId: "s5", title: "Song 5", artist: "Artist A", duration: 180 },
    ];
    const p3 = await req("POST", `/v1/peers/${encodeURIComponent(peerId)}/queue/play`, "alice", { items: items3, startIndex: 0 });
    expect(p3.status, p3.text).toBe(200);
    const snap3 = (await req("GET", `/v1/peers/${encodeURIComponent(peerId)}/queue`, "alice")).body;
    expect(snap3.items).toHaveLength(3);
    expect(snap3.queueRev).toBe(1);
  });
});

describe("推荐池/管理员可见性/旧设置兼容", () => {
  it("推荐池:逻辑 id 解析本人副本、列表回显逻辑 id、私有他人歌单拒绝、按用户隔离", async () => {
    const add = await req("POST", `/v1/recommend-pool/playlist/${encodeURIComponent(logicalId)}`, "alice");
    expect(add.status, add.text).toBe(200);
    expect(add.body.success).toBe(true);
    expect(add.body.added).toBe(true);
    // 落库源为逻辑 id;副本已为 alice 生成
    const row = sqlite.prepare("SELECT * FROM recommend_pool WHERE source_type='playlist' AND source_id=?").get(logicalId) as any;
    expect(row).toBeTruthy();
    expect(row.user_id).toBe("u1");
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(physicalId)).toBeTruthy();

    const status = await req("GET", `/v1/recommend-pool/playlist/${encodeURIComponent(logicalId)}/status`, "alice");
    expect(status.body.inPool).toBe(true);
    // bob 看不到 alice 的池条目
    const bobStatus = await req("GET", `/v1/recommend-pool/playlist/${encodeURIComponent(logicalId)}/status`, "bob");
    expect(bobStatus.body.inPool).toBe(false);
    const list = await req("GET", "/v1/recommend-pool", "alice");
    expect(list.body.pool.map((e: any) => e.source_id)).toContain(logicalId);
    expect(JSON.stringify(list.body)).not.toContain(physicalId);
    const bobList = await req("GET", "/v1/recommend-pool", "bob");
    expect(bobList.body.pool || []).toHaveLength(0);
    // 跨用户传 alice 物理副本 id → 404(不能被归一化成 bob 自己副本)
    const bobAddPhysical = await req("POST", `/v1/recommend-pool/playlist/${encodeURIComponent(physicalId)}`, "bob");
    expect(bobAddPhysical.status, bobAddPhysical.text).toBe(404);

    // 私有他人歌单不可加入(普通用户 carol 看不到 bob 私有歌单)
    const priv = await req("POST", "/v1/recommend-pool/playlist/p-private-bob", "carol");
    expect(priv.status).toBe(404);

    const del = await req("DELETE", `/v1/recommend-pool/playlist/${encodeURIComponent(logicalId)}`, "alice");
    expect(del.body.removed).toBe(true);
  });

  it("管理员歌单列表只展示自己的副本;他人副本仅显式物理 id 只读审计", async () => {
    // 为 alice / bob 各生成副本
    const aliceTracks = await req("GET", `/v1/playlists/${encodeURIComponent(logicalId)}/tracks`, "alice");
    expect(aliceTracks.status, aliceTracks.text).toBe(200);
    const bobTracks = await req("GET", `/v1/playlists/${encodeURIComponent(logicalId)}/tracks`, "bob");
    expect(bobTracks.status, bobTracks.text).toBe(200);
    const bobPhys = `${logicalId}:u2`;
    // alice 管理员列表:包含自己的副本,不包含 bob 副本
    const aliceList = await req("GET", "/v1/playlists?pageSize=200", "alice");
    expect(aliceList.status, aliceList.text).toBe(200);
    const ids = (aliceList.body.items || []).map((p: any) => p.id);
    expect(ids).toContain(logicalId);
    expect(ids).not.toContain(bobPhys);
    expect(aliceList.text).not.toContain(bobPhys);
    // 显式物理 id 管理员可只读审计 tracks
    const audit = await req("GET", `/v1/playlists/${encodeURIComponent(bobPhys)}/tracks`, "alice");
    expect(audit.status, audit.text).toBe(200);
    expect(audit.body.playlist.id).toBe(logicalId);
    // 普通用户 bob 读取他人物理副本被拒
    const cross = await req("GET", `/v1/playlists/${encodeURIComponent(physicalId)}/tracks`, "bob");
    expect(cross.status).toBe(404);
  });

  it("旧设置 app.playHistoryRetentionDays 兼容:PUT 接受但忽略,保留期由智能随机配置推导", async () => {
    const before = await req("GET", "/v1/smart-shuffle/settings", "alice");
    expect(before.status, before.text).toBe(200);
    expect(before.body.retentionDays).toBe(7);
    const put = await req("PUT", "/v1/admin/app-settings", "alice", { corsOrigins: [], playHistoryRetentionDays: 99 });
    expect(put.status, put.text).toBe(200);
    const after = await req("GET", "/v1/smart-shuffle/settings", "alice");
    expect(after.body.retentionDays).toBe(7);
    // 旧字段不再出现在 admin settings 契约中
    const get = await req("GET", "/v1/admin/app-settings", "alice");
    expect(get.status, get.text).toBe(200);
    expect(get.body.playHistoryRetentionDays).toBeUndefined();
  });
});
