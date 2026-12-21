// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import { db, initDatabase, encryptPassword } from "../../src/db/index.js";
import { users, artists, albums, songs, playlists, playlistSongs, playHistory, mediaSources } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { setSetting } from "../../src/services/settings.js";
import { authMiddleware } from "../../src/middleware/auth.js";
import { restRoutes } from "../../src/routes/rest/index.js";

// 真实链路:authMiddleware(/rest/* 的 OpenSubsonic u/t/s 认证) + restRoutes。
// 不走 index.ts,避免拉起整台服务器。
const app = new Hono();
app.use("/rest/*", authMiddleware);
app.route("/rest", restRoutes);

const PLAIN = "hunter2";
const CLIENT_SALT = "clientsalt123";
const authQS = () => `u=alice&t=${md5(PLAIN + CLIENT_SALT)}&s=${CLIENT_SALT}`;
const url = (path: string) => `${path}${path.includes("?") ? "&" : "?"}${authQS()}`;

async function get(path: string) {
  const res = await app.request(url(path));
  return { res, body: await res.json().catch(() => null) };
}
const sr = (r: any) => r?.body?.["subsonic-response"] ?? null;

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  // 单测不触网：测试进程会经 online/index 的副作用注册内置 lyricProvider，
  // getLyricsBySongId 的在线按需（默认开）会真实请求 QQ/网易云等平台，单请求 10s
  // 超时 → 本用例单跑 17s+、全量并发下突破 vitest 20s 上限。关掉后断言「无歌词」
  // 才与用例意图一致，且耗时降至毫秒级。
  setSetting("lyrics.onDemand", "false");
  db.insert(users).values({ id: "u1", username: "alice", password: "", salt: "salt", subsonicSalt: "subsalt", passEnc: encryptPassword(PLAIN), isAdmin: 1, isActive: 1, email: "a@b.c" }).run();
  db.insert(artists).values({ id: "ar1", name: "Test Artist" }).run();
  db.insert(albums).values({ id: "al1", name: "Test Album", artistId: "ar1", artist: "Test Artist", year: 2020, genre: "Rock" }).run();
  db.insert(songs).values([
    { id: "s1", title: "Song One", artist: "Test Artist", artistId: "ar1", album: "Test Album", albumId: "al1", duration: 180, path: "l:src:/tmp/one.mp3", suffix: "mp3", genre: "Rock", type: "local" },
    { id: "s2", title: "Song Two", artist: "Test Artist", artistId: "ar1", album: "Test Album", albumId: "al1", duration: 200, path: "l:src:/tmp/two.mp3", suffix: "mp3", genre: "Rock", type: "local" },
    // 混排多格式曲目：suffix 覆盖 mp3/wav/flac/ogg/m4a/opus/aac，供目录/搜索/排行等断言使用。
    { id: "s3", title: "Song Wav", artist: "Test Artist", artistId: "ar1", album: "Test Album", albumId: "al1", duration: 30, path: "l:src:/tmp/three.wav", suffix: "wav", genre: "Rock", type: "local" },
    { id: "s4", title: "Song Flac", artist: "Test Artist", artistId: "ar1", album: "Test Album", albumId: "al1", duration: 40, path: "l:src:/tmp/four.flac", suffix: "flac", genre: "Rock", type: "local" },
    // 扩展多格式覆盖：ogg/m4a/opus/aac 亦入库。
    { id: "s5", title: "Song Ogg", artist: "Test Artist", artistId: "ar1", album: "Test Album", albumId: "al1", duration: 20, path: "l:src:/tmp/five.ogg", suffix: "ogg", genre: "Rock", type: "local" },
    { id: "s6", title: "Song M4a", artist: "Test Artist", artistId: "ar1", album: "Test Album", albumId: "al1", duration: 25, path: "l:src:/tmp/six.m4a", suffix: "m4a", genre: "Rock", type: "local" },
    { id: "s7", title: "Song Opus", artist: "Test Artist", artistId: "ar1", album: "Test Album", albumId: "al1", duration: 28, path: "l:src:/tmp/seven.opus", suffix: "opus", genre: "Rock", type: "local" },
    { id: "s8", title: "Song Aac", artist: "Test Artist", artistId: "ar1", album: "Test Album", albumId: "al1", duration: 35, path: "l:src:/tmp/eight.aac", suffix: "aac", genre: "Rock", type: "local" },
  ]).run();
  db.insert(playlists).values({ id: "pl1", name: "My List", ownerId: "u1", isPublic: 0, songCount: 1, duration: 180 }).run();
  db.insert(playlistSongs).values({ playlistId: "pl1", songId: "s1", position: 0, playable: 1 }).run();
  db.insert(mediaSources).values({ id: "src", name: "Local", type: "local", enabled: 1, config: "{}" }).run();
});

describe("OpenSubsonic 基础合规", () => {
  it("ping 返回 ok / MusicFlow 品牌 / openSubsonic / 1.16.1", async () => {
    const r = await get("/rest/ping");
    expect(r.res.status).toBe(200);
    expect(sr(r)?.status).toBe("ok");
    expect(sr(r)?.type).toBe("MusicFlow");
    expect(sr(r)?.openSubsonic).toBe(true);
    expect(sr(r)?.version).toBe("1.16.1");
  });

  it(".view 别名与 POST 变体均可访问(兼容垫片)", async () => {
    const a = await get("/rest/ping.view");
    expect(sr(a)?.status).toBe("ok");
    const b = await app.request(url("/rest/ping"), { method: "POST" });
    expect((await b.json())["subsonic-response"]?.status).toBe("ok");
  });

  it("未认证请求返回 401 + status failed + code 40", async () => {
    const res = await app.request("/rest/getStarred");
    expect(res.status).toBe(401);
    const b = await res.json();
    expect(b["subsonic-response"]?.status).toBe("failed");
    expect(b["subsonic-response"]?.error?.code).toBe(40);
  });

  it("serverVersion 来自 APP_VERSION", async () => {
    const r = await get("/rest/ping");
    expect(sr(r)?.serverVersion).toBe(process.env.APP_VERSION);
  });

  it("扩展声明含 transcoding / songLyrics / formPost", async () => {
    const r = await get("/rest/getOpenSubsonicExtensions");
    const names = sr(r)?.openSubsonicExtensions?.map((e: any) => e.name) ?? [];
    expect(names).toContain("transcoding");
    expect(names).toContain("songLyrics");
    expect(names).toContain("formPost");
  });
});

describe("首页分区清单", () => {
  it("/api/v1/home/sections 返回有序分区清单,随机歌曲可见、插件推荐不可见", async () => {
    const r = await get("/rest/api/v1/home/sections");
    expect(r.res.status).toBe(200);
    expect(sr(r)?.status).toBe("ok");
    const sections = sr(r)?.homeSections?.sections ?? [];
    // 顺序按 sortOrder 升序;推荐两模块「平台推荐」(local-recommend,
    // 本地库)在「插件推荐」(platform-recommend,插件提供方)之前。
    expect(sections.map((s: any) => s.sortOrder)).toEqual([1, 2, 3, 4, 5]);
    expect(sections.map((s: any) => s.key)).toEqual([
      "random-songs",
      "recent-playlists",
      "home-recommend",
      "local-recommend",
      "platform-recommend",
    ]);
    // 推荐模块新定位:「平台推荐」= local-recommend,"插件推荐" =
    // platform-recommend(原「平台推荐」)。
    const byKey = new Map(sections.map((s: any) => [s.key, s]));
    expect(byKey.get("local-recommend").title).toBe("平台推荐");
    expect(byKey.get("platform-recommend").title).toBe("插件推荐");
    // 测试库有歌曲但无平台导入歌单(sourceUrl 为空)。
    expect(byKey.get("random-songs").visible).toBe(true);
    expect(byKey.get("home-recommend").visible).toBe(true);
    expect(byKey.get("platform-recommend").visible).toBe(false);
  });
});

describe("浏览与搜索", () => {
  it("getMusicFolders 恒含根目录 0", async () => {
    const r = await get("/rest/getMusicFolders");
    const folders = sr(r)?.musicFolders?.musicFolder ?? [];
    expect(folders[0]?.id).toBe(0);
  });

  it("getIndexes 按首字母分组", async () => {
    const r = await get("/rest/getIndexes");
    const indexes = sr(r)?.indexes?.index ?? [];
    expect(indexes.some((i: any) => i.name === "T" && i.artist.some((a: any) => a.name === "Test Artist"))).toBe(true);
  });

  it("getMusicDirectory 对专辑返回歌曲", async () => {
    const r = await get("/rest/getMusicDirectory?id=al1");
    expect(sr(r)?.directory?.child?.length).toBe(8);
  });

  it("search2 命中歌曲/专辑/歌手,支持空查询全量", async () => {
    const r = await get("/rest/search2?query=Test");
    const s2 = sr(r)?.searchResult2;
    expect(s2?.song?.map((x: any) => x.title)).toContain("Song One");
    expect(s2?.album?.map((x: any) => x.name)).toContain("Test Album");
    expect(s2?.artist?.map((x: any) => x.name)).toContain("Test Artist");
    const all = await get("/rest/search3?query=");
    expect((sr(all)?.searchResult3?.song ?? []).length).toBe(8);
  });

  it("search3 空查询:按标题 localeCompare 排序,songCount/songOffset 真分页", async () => {
    // hass-musicflow-card 的 getSongs() 依赖此契约:query= 翻全库 + offset/count 分页。
    // 锁两件事:① 排序是 localeCompare(标题字典序,非 DB 行序);② offset 真实生效。
    const page1 = await get("/rest/search3?query=&songCount=3&songOffset=0");
    const s1 = sr(page1)?.searchResult3?.song?.map((x: any) => x.title);
    expect(s1).toEqual(["Song Aac", "Song Flac", "Song M4a"]);
    const page2 = await get("/rest/search3?query=&songCount=3&songOffset=3");
    const s2 = sr(page2)?.searchResult3?.song?.map((x: any) => x.title);
    expect(s2).toEqual(["Song Ogg", "Song One", "Song Opus"]);
  });

  it("getSong 返回单曲", async () => {
    const r = await get("/rest/getSong?id=s1");
    expect(sr(r)?.song?.title).toBe("Song One");
  });

  it("getAlbumList2 按 newest 返回专辑", async () => {
    const r = await get("/rest/getAlbumList2?type=newest&size=10");
    expect(sr(r)?.albumList2?.album?.[0]?.name).toBe("Test Album");
  });

  it("getTopSongs 支持 artistId(OpenSubsonic 扩展)", async () => {
    const r = await get("/rest/getTopSongs?artistId=ar1&count=10");
    expect((sr(r)?.topSongs?.song ?? []).length).toBe(8);
  });

  it("getLyricsBySongId 无歌词时返回空 structuredLyrics 且 ok", async () => {
    const r = await get("/rest/getLyricsBySongId?id=s1");
    expect(sr(r)?.status).toBe("ok");
    expect(sr(r)?.lyricsList?.structuredLyrics).toEqual([]);
  });
});

describe("失败体合规(status failed + 错误码)", () => {
  const cases: [string, number][] = [
    ["/rest/getSong?id=nope", 70],
    ["/rest/getAlbum?id=nope", 70],
    ["/rest/getArtist?id=nope", 70],
    ["/rest/getPlaylist?id=nope", 70],
    ["/rest/getAvatar?username=ghost", 70],
    ["/rest/stream?id=nope", 70],
    ["/rest/setRating?id=nope&rating=3", 70],
  ];
  for (const [path, code] of cases) {
    it(`${path} → failed ${code}`, async () => {
      const r = await get(path);
      expect(sr(r)?.status).toBe("failed");
      expect(sr(r)?.error?.code).toBe(code);
    });
  }

  it("stream 本地文件缺失 → failed 70", async () => {
    const r = await get("/rest/stream?id=s1");
    expect(sr(r)?.status).toBe("failed");
    expect(sr(r)?.error?.code).toBe(70);
  });
});

describe("歌单 CRUD(OpenSubsonic 写操作)", () => {
  it("createPlaylist / updatePlaylist / deletePlaylist 闭环", async () => {
    const created = await get("/rest/createPlaylist?name=NewList&songId=s1,s2");
    const pid = sr(created)?.playlist?.id;
    expect(pid).toBeTruthy();

    const upd = await get(`/rest/updatePlaylist?playlistId=${pid}&songIdToAdd=s1&comment=hi`);
    expect(sr(upd)?.status).toBe("ok");

    const detail = await get(`/rest/getPlaylist?id=${pid}`);
    expect(sr(detail)?.playlist?.entry?.length).toBe(2);

    await get(`/rest/deletePlaylist?id=${pid}`);
    const gone = await get(`/rest/getPlaylist?id=${pid}`);
    expect(sr(gone)?.status).toBe("failed");
    expect(sr(gone)?.error?.code).toBe(70);
  });

  it("getPlaylists 仅返回可见歌单(owner 可见自己的私有歌单)", async () => {
    const r = await get("/rest/getPlaylists");
    const list = sr(r)?.playlists?.playlist ?? [];
    expect(list.map((p: any) => p.id)).toContain("pl1");
  });

  it("getPlaylist 返回可播放条目", async () => {
    const r = await get("/rest/getPlaylist?id=pl1");
    expect(sr(r)?.playlist?.entry?.[0]?.title).toBe("Song One");
    expect(sr(r)?.playlist?.songCount).toBe(1);
  });
});

describe("收藏与评分", () => {
  it("star / getStarred / unstar 闭环", async () => {
    await get("/rest/star?id=s1");
    let r = await get("/rest/getStarred");
    expect(sr(r)?.starred?.song?.map((x: any) => x.id)).toContain("s1");
    await get("/rest/unstar?id=s1");
    r = await get("/rest/getStarred");
    expect(sr(r)?.starred?.song ?? []).toHaveLength(0);
  });

  it("star album/artist 独立入库:getStarred2 三段各自返回,不连坐歌曲", async () => {
    await get("/rest/star?albumId=al1");
    await get("/rest/star?artistId=ar1");
    let r = await get("/rest/getStarred2");
    const s2 = sr(r)?.starred2;
    // 专辑/艺人收藏各自独立返回。
    expect(s2?.album?.map((x: any) => x.id)).toContain("al1");
    expect(s2?.artist?.map((x: any) => x.id)).toContain("ar1");
    // 收藏专辑/艺人不会把其下歌曲标记为歌曲收藏。
    expect(s2?.song ?? []).toHaveLength(0);
    expect(s2?.albumTotal).toBe(1);
    expect(s2?.artistTotal).toBe(1);
    // 专辑/艺人详情接口回填 starred 标记。
    r = await get("/rest/getAlbum?id=al1");
    expect(sr(r)?.album?.starred).toBeTruthy();
    r = await get("/rest/getArtist?id=ar1");
    expect(sr(r)?.artist?.starred).toBeTruthy();
    // getAlbumList type=starred 也按专辑收藏过滤。
    r = await get("/rest/getAlbumList2?type=starred");
    expect(sr(r)?.albumList2?.album?.map((x: any) => x.id)).toContain("al1");
    await get("/rest/unstar?albumId=al1");
    await get("/rest/unstar?artistId=ar1");
  });

  it("取消单曲收藏不影响专辑/艺人收藏;专辑/艺人收藏不污染歌曲收藏", async () => {
    await get("/rest/star?id=s1");
    await get("/rest/star?albumId=al1");
    await get("/rest/unstar?id=s1");
    let r = await get("/rest/getStarred2");
    const s2 = sr(r)?.starred2;
    // 取消歌曲收藏后,专辑收藏仍在。
    expect(s2?.album?.map((x: any) => x.id)).toContain("al1");
    expect(s2?.song ?? []).toHaveLength(0);
    // 专辑收藏不会让歌曲出现在歌曲收藏里。
    await get("/rest/star?albumId=al1");
    r = await get("/rest/getStarred2");
    expect(sr(r)?.starred2?.song ?? []).toHaveLength(0);
    await get("/rest/unstar?albumId=al1");
  });

  it("setRating 持久化并在 getSong/getAlbum 回填 userRating", async () => {
    await get("/rest/setRating?id=s1&rating=4");
    let r = await get("/rest/getSong?id=s1");
    expect(sr(r)?.song?.userRating).toBe(4);
    await get("/rest/setRating?id=al1&rating=5");
    r = await get("/rest/getAlbum?id=al1");
    expect(sr(r)?.album?.userRating).toBe(5);
    await get("/rest/setRating?id=s1&rating=0");
    r = await get("/rest/getSong?id=s1");
    expect(sr(r)?.song?.userRating).toBe(0);
  });
});

describe("scrobble 与播放队列", () => {
  it("scrobble 记历史(10 分钟内同曲去重):只刷新 played_at,playCount 仅新插入 +1", async () => {
    await get("/rest/scrobble?id=s1");
    await get("/rest/scrobble?id=s1");
    const hist = db.select().from(playHistory).all();
    expect(hist.length).toBe(1);
    const song = db.select().from(songs).where(eq(songs.id, "s1")).get();
    // 阶段 5:窗口内重复只刷新 played_at,playCount 不重复累加(修正旧实现每次 +1)。
    expect(song?.playCount).toBe(1);
  });

  it("savePlayQueue / getPlayQueue 持久化", async () => {
    await get("/rest/savePlayQueue?id=s1,s2&current=s1&position=0");
    const r = await get("/rest/getPlayQueue");
    expect(sr(r)?.playQueue?.entry?.length).toBe(2);
    expect(sr(r)?.playQueue?.current).toBe("s1");
    expect(sr(r)?.playQueue?.username).toBe("alice");
  });

  it("/rest/stream 出流即记历史(服务端出流,不采信设备上报);prefetch 预取不记", async () => {
    // 造一首有真实本地文件的歌,让出流链路真正走到 noteStreamPlay(确认有源才记)。
    const fs = await import("node:fs");
    const p = "/tmp/mf-stream-hist.mp3";
    fs.writeFileSync(p, Buffer.alloc(2048, 0xff));
    db.insert(songs).values({ id: "s-stream", title: "Stream Song", duration: 10, path: `l:src:${p}`, suffix: "mp3", type: "local" }).onConflictDoNothing().run();
    await db.delete(playHistory).run();

    // 服务端出流那一刻就知道「出了哪首歌给哪个用户」→ 按认证用户记,不看设备进度。
    await get("/rest/stream?id=s-stream&format=raw");
    const hist1 = db.select().from(playHistory).all() as any[];
    expect(hist1.length).toBe(1);
    expect(hist1[0].songId).toBe("s-stream");
    expect(hist1[0].userId).toBe("u1");
    // 同一首被重复出流(seek 重拉/投屏重投)→ 10min 窗口内只刷新,playCount 不重复 +1。
    await get("/rest/stream?id=s-stream&format=raw");
    expect((db.select().from(playHistory).all() as any[]).length).toBe(1);
    expect((db.select().from(songs).where(eq(songs.id, "s-stream")).get() as any).playCount).toBe(1);
    // 预取不算播放。
    await db.delete(playHistory).run();
    await get("/rest/stream?id=s-stream&format=raw&prefetch=1");
    expect((db.select().from(playHistory).all() as any[]).length).toBe(0);
    // 清理本用例造的歌曲,避免 sequence.shuffle 下污染 search3 全量计数等其它用例。
    await db.delete(playHistory).run();
    await db.delete(songs).where(eq(songs.id, "s-stream")).run();
    fs.unlinkSync(p);
  });
});

describe("头像", () => {
  it("getAvatar 返回 SVG 占位图", async () => {
    const res = await app.request(url("/rest/getAvatar?username=alice"));
    expect(res.status).toBe(200);
    expect((res.headers.get("content-type") || "").includes("image/svg+xml")).toBe(true);
  });
});


