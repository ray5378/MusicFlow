// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import { db, sqlite, initDatabase } from "../../src/db/index.js";
import { users, songs, playlists, playlistSongs, plugins } from "../../src/db/schema.js";
import { and, eq } from "drizzle-orm";
import { discoverExternalPlugins } from "../../src/plugins/discovery.js";
import { getPlugin, registerPlugin, unregisterPlugin } from "../../src/plugins/registry.js";
import { runAutoMatchWorkerOnce } from "../../src/services/smartShuffle/autoMatchQueue.js";
import { TMP_DATA_DIR } from "../plugins/_env.js";

// 验证外置插件经沙箱 host.playlists / host.sources 写歌单的「宿主实现层」
// (discovery.ts 的 upsertPluginPlaylist / completeFromSources / firstPlayableCoverFile /
// refreshPluginPlaylistCounts)——这部分是沙箱单测够不到的真实 DB 写入路径。
const PLUGIN_ID = "lb-test";
const PLUGIN_DIR = path.join(TMP_DATA_DIR, "plugins", PLUGIN_ID);

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "dev";
  initDatabase();
  // 一个 admin(upsertPluginPlaylist 的 owner 取首个 admin)
  if (!db.select().from(users).where(eq(users.username, "adminx")).get()) {
    db.insert(users).values({ id: "u-admin", username: "adminx", password: "", salt: "", subsonicSalt: "", isAdmin: 1, isActive: 1 }).run();
  }
  // 一首本地曲(供封面选取命中):coverArt="ca-1" 需在封面目录真实存在
  db.delete(songs).where(eq(songs.id, "s1")).run();
  db.insert(songs).values({ id: "s1", title: "本地曲", artist: "本地人", path: "/x/s1.mp3", coverArt: "ca-1" }).run();
  fs.mkdirSync(path.join(TMP_DATA_DIR, "covers"), { recursive: true });
  fs.writeFileSync(path.join(TMP_DATA_DIR, "covers", "ca-1"), "x");
  // 一首无封面本地曲(供「无封面 → 清空」路径)
  db.delete(songs).where(eq(songs.id, "s2")).run();
  db.insert(songs).values({ id: "s2", title: "无封面曲", artist: "本地人", path: "/x/s2.mp3", coverArt: null }).run();

  fs.mkdirSync(PLUGIN_DIR, { recursive: true });
  const indexJs = `
    globalThis.__mfPlugin = {
      manifest: {
        id: "lb-test", name: "LB Test", version: "1.0.0", type: "recommender",
        capabilities: ["dailyPlaylist"], playlistPolicy: "shared-source", configSchema: [],
        permissions: ["net","storage","songs:read","songs:write","playlists:write"],
      },
      create(host) {
        return {
          // 可选自检钩子:验证沙箱透传(1.7.33 起 makeImpl 无条件暴露 health)
          health() {
            return { status: "ok", message: "test-ok" };
          },
          async runDailyJob(opts) {
            // 无 search 类插件 → sources.complete 应优雅返回 { songId: null }
            const comp = await host.sources.complete({ artist: "X", title: "Y" });
            const entries = [
              { songId: "s1" },
              { externalSongId: "e1", externalTitle: "外部曲", externalArtist: "外部人", externalDuration: 123000 },
            ];
            if (comp && comp.songId) entries.push({ songId: comp.songId });
            await host.playlists.upsert("pl-test", { name: "T", entries, coverSongId: "s1" });
            return "ok:" + entries.length;
          }
        };
      }
    };`;
  fs.writeFileSync(path.join(PLUGIN_DIR, "index.js"), indexJs, "utf8");
  fs.writeFileSync(path.join(PLUGIN_DIR, "plugin.json"), JSON.stringify({
    id: "lb-test", name: "LB Test", version: "1.0.0", type: "recommender",
    capabilities: ["dailyPlaylist"], playlistPolicy: "shared-source", configSchema: [],
    permissions: ["net","storage","songs:read","songs:write","playlists:write"],
  }), "utf8");

  // 第二个测试插件:验证宿主「自动扫描自身条目取封面 / 无封面显式清空」。
  const PLUGIN_DIR2 = path.join(TMP_DATA_DIR, "plugins", "lb-test2");
  fs.mkdirSync(PLUGIN_DIR2, { recursive: true });
  fs.writeFileSync(path.join(PLUGIN_DIR2, "index.js"), `
    globalThis.__mfPlugin = {
      manifest: { id: "lb-test2", name: "LB Test2", version: "1.0.0", type: "recommender",
        capabilities: ["dailyPlaylist"], playlistPolicy: "shared-source", configSchema: [], permissions: ["playlists:write"] },
      create(host) {
        return {
          async runDailyJob() {
            // 未传 coverSongId → 宿主自动扫描:pl-test2 含 s1(有封面)→ so-s1
            await host.playlists.upsert("pl-test2", { name: "T2", entries: [{ songId: "s1" }] });
            // 全部无封面 → cover_art 显式清空(不再残留旧封面)
            await host.playlists.upsert("pl-test3", { name: "T3", entries: [{ songId: "s2" }] });
            return "ok";
          }
        };
      }
    };`, "utf8");
  fs.writeFileSync(path.join(PLUGIN_DIR2, "plugin.json"), JSON.stringify({
    id: "lb-test2", name: "LB Test2", version: "1.0.0", type: "recommender",
    capabilities: ["dailyPlaylist"], playlistPolicy: "shared-source", configSchema: [], permissions: ["playlists:write"],
  }), "utf8");
});

afterAll(() => {
  try { fs.rmSync(PLUGIN_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  try { fs.rmSync(path.join(TMP_DATA_DIR, "plugins", "lb-test2"), { recursive: true, force: true }); } catch { /* ignore */ }
});

describe("外置插件 host.playlists / host.sources 宿主实现(真实 DB)", () => {
  let loaded = 0;

  // 先发现并注册 lb-test / lb-test2 及其沙箱,其余用例直接 getPlugin,
  // 不再依赖"第一个用例先跑发现"的执行顺序(shuffle 时顺序不定)。
  beforeAll(async () => {
    loaded = await discoverExternalPlugins(process.env.APP_VERSION || "dev");
  });

  it("discover 后 runDailyJob 经 host.playlists.upsert 写入混合歌单", async () => {
    expect(loaded).toBeGreaterThanOrEqual(1);
    const reg = getPlugin("lb-test");
    expect(reg).toBeTruthy();
    // 隔离:其它用例(shuffle 顺序不定)可能已把 pl-test 的 e1 后台匹配成可播;
    // 本用例验证「首次 upsert 的混合条目」落库状态,先清掉旧歌单行。
    sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id IN ('pl-test','pl-test2','pl-test3')").run();
    sqlite.prepare("DELETE FROM playlists WHERE id IN ('pl-test','pl-test2','pl-test3')").run();

    const res = await reg.impl.runDailyJob({ force: true });
    expect(String(res)).toContain("ok:");

    // 歌单行已建,owner 为 admin,source 标记为 listenbrainz 风格插件
    const p = db.select().from(playlists).where(eq(playlists.id, "pl-test")).get() as any;
    expect(p).toBeTruthy();
    expect(p.name).toBe("T");
    // owner 取首个 admin(由 initDatabase 创建的默认 admin)
    const admin = db.select().from(users).where(eq(users.isAdmin, 1)).orderBy(users.id).limit(1).get() as any;
    expect(p.ownerId).toBe(admin.id);

    // 两条条目:本地可播(song_id=s1, playable=1) + 外部占位(playable=0)
    const entries = db.select().from(playlistSongs).where(eq(playlistSongs.playlistId, "pl-test")).all() as any[];
    expect(entries.length).toBe(2);
    const local = entries.find((e) => e.songId === "s1");
    const ext = entries.find((e) => e.externalTitle === "外部曲");
    expect(local).toBeTruthy();
    expect(local.playable).toBe(1);
    expect(ext).toBeTruthy();
    expect(ext.playable).toBe(0);
    expect(ext.externalDuration).toBe(123000);

    // 计数/时长已重算:2 首、外部 123000ms → 123s
    expect(p.songCount).toBe(2);
    expect(p.duration).toBe(123);
    // 封面:coverSongId=s1 命中本地曲 cover_art → 文件名 ca-1(共享 firstPlayableCoverFile)
    expect(p.coverArt).toBe("ca-1");
  });

  it("completeFromSources 无 search 插件时返回 { songId: null },不报错", async () => {
    const reg = getPlugin("lb-test");
    expect(reg).toBeTruthy();
    // 直接再跑一次(覆盖旧条目),验证 sources.complete 路径稳定
    const res = await reg.impl.runDailyJob({ force: true });
    expect(String(res)).toContain("ok:");
  });

  it("外置插件 health() 自检钩子经沙箱透传到宿主(ok→green)", async () => {
    const reg = getPlugin("lb-test");
    expect(reg).toBeTruthy();
    expect(typeof reg.impl.health).toBe("function");
    const r = await reg.impl.health();
    expect(r).toMatchObject({ status: "ok", message: "test-ok" });
  });

  it("宿主自动扫封面:未传 coverSongId 时取自身第一首有封面歌曲;全无封面则清空", async () => {
    const reg2 = getPlugin("lb-test2");
    expect(reg2).toBeTruthy();
    await reg2.impl.runDailyJob({ force: true });

    const p2 = db.select().from(playlists).where(eq(playlists.id, "pl-test2")).get() as any;
    expect(p2).toBeTruthy();
    expect(p2.coverArt).toBe("ca-1"); // 自动扫描命中 s1(有封面,文件名)

    const p3 = db.select().from(playlists).where(eq(playlists.id, "pl-test3")).get() as any;
    expect(p3).toBeTruthy();
    expect(p3.coverArt).toBeNull(); // 全无封面 → 显式清空
  });

  // 注册一个内存级 source 插件(mock 在线源):search 按 (config,{query}) 契约调用。
  async function withMockSource(searchImpl: (config: any, params: any) => any, fn: (searchCalls: any[]) => Promise<void>) {
    const searchCalls: any[] = [];
    const fSrc = {
      manifest: {
        id: "f-src", name: "F Src", version: "1.0.0", type: "source",
        capabilities: ["search"], platforms: ["netease"],
        configSchema: [{ key: "baseUrl", type: "url", label: "baseUrl" }],
      },
      impl: {
        async search(config: any, params: any) {
          searchCalls.push({ config, params });
          return await searchImpl(config, params);
        },
        streamUrl() { return "http://w/1.mp3"; },
      },
    };
    registerPlugin(fSrc.manifest as any, fSrc.impl as any);
    db.delete(plugins).where(eq(plugins.name, "f-src")).run();
    db.insert(plugins).values({ id: "f-src", name: "f-src", enabled: 1, config: JSON.stringify({ baseUrl: "http://gm:18080" }) }).run();
    try {
      await fn(searchCalls);
    } finally {
      unregisterPlugin("f-src");
      db.delete(plugins).where(eq(plugins.name, "f-src")).run();
    }
    return searchCalls;
  }

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("completeFromSources 按 (config,{query}) 契约调用在线源(此前单参传字符串导致补全恒失败)", async () => {
    const searchCalls = await withMockSource(
      // 导入命中门禁:候选须与期望(标题+歌手)全命中,按 query 回显对应候选。
      (_config: any, params: any) => {
        const q = String(params?.query || "");
        if (q.includes("Y")) return { songs: [{ id: "w-1", source: "netease", name: "Y", artist: "X", album: "外部专辑", duration: 200 }] };
        if (q.includes("外部曲")) return { songs: [{ id: "w-1b", source: "netease", name: "外部曲", artist: "外部人", album: "外部专辑", duration: 123 }] };
        return { songs: [] };
      },
      async (searchCalls) => {
        const reg = getPlugin("lb-test");
        expect(reg).toBeTruthy();
        const r = await reg.impl.runDailyJob({ force: true });
        expect(String(r)).toContain("ok:3"); // comp 成功 → entries 里多一条可播 songId
        // 等待本用例触发的后台补齐把外部条目(e1)补成可播(清场,避免 fire-and-forget
        // 泄漏到下一用例)。4.0.29 起有「本地曲库优先」短路:曲库里已有同名行时直接
        // 绑定旧行、不再消耗在线搜索 ⇒ 等待条件以「条目是否可播」为准,而不是在线
        // 搜索被调用了几次。
        for (let i = 0; i < 20; i++) {
          const e = db.select().from(playlistSongs)
            .where(and(eq(playlistSongs.playlistId, "pl-test"), eq(playlistSongs.externalSongId, "e1")))
            .get() as any;
          if (e && e.playable === 1 && e.songId) break;
          // 阶段 4B:upsert 只写待匹配 job,这里显式驱动一次 worker 消费(模拟主进程)。
          await runAutoMatchWorkerOnce();
          await sleep(250);
        }
      },
    );
    // search 收到的是「配置对象」而非字符串:baseUrl 可读,补全才可能成功
    const compCall = searchCalls.find((c) => c.params?.query && c.params.query.includes("X"));
    expect(compCall).toBeTruthy();
    expect(compCall.config).toBeTruthy();
    expect(compCall.config.baseUrl).toBe("http://gm:18080");
    expect(typeof compCall.params.query).toBe("string");
    // 生成时未补全的外部条目最终被补齐了(走在线导入,或库内短路直接绑定旧行)
    const done = db.select().from(playlistSongs)
      .where(and(eq(playlistSongs.playlistId, "pl-test"), eq(playlistSongs.externalSongId, "e1")))
      .get() as any;
    expect(done?.playable).toBe(1);
    expect(done?.songId).toBeTruthy();
  });

  it("upsert 后剩余外部条目自动后台匹配(生成时未补全的,后台再经在线源补一轮)", async () => {
    const searchCalls = await withMockSource(
      // 导入命中门禁:候选须与期望(标题+歌手)全命中,按 query 回显对应候选。
      (_config: any, params: any) => {
        const q = String(params?.query || "");
        if (q.includes("Y")) return { songs: [{ id: "w-2", source: "netease", name: "Y", artist: "X", duration: 200 }] };
        if (q.includes("外部曲")) return { songs: [{ id: "w-2b", source: "netease", name: "外部曲", artist: "外部人", duration: 123 }] };
        return { songs: [] };
      },
      async (searchCalls) => {
        const reg = getPlugin("lb-test");
        await reg.impl.runDailyJob({ force: true }); // 生成轮:complete(X Y) + upsert 后触发 auto-match
        // 等待后台 auto-match 把 external 条目(e1)更新为可播
        let updated = false;
        for (let i = 0; i < 20; i++) {
          const e = db.select().from(playlistSongs)
            .where(and(eq(playlistSongs.playlistId, "pl-test"), eq(playlistSongs.externalSongId, "e1")))
            .get() as any;
          if (e && e.playable === 1 && e.songId) { updated = true; break; }
          // 阶段 4B:upsert 只写待匹配 job,显式驱动 worker 消费。
          await runAutoMatchWorkerOnce();
          await sleep(250);
        }
        expect(updated).toBe(true); // 外部条目已被后台自动匹配为可播 web 歌曲
      },
    );
    // 在线源补齐默认先走「本地曲库优先」短路(4.0.29 起):同一条目第二轮补齐时,
    // 上一轮导入的同名行已在曲库里 ⇒ 直接绑定旧行、**不再消耗在线搜索**。故这里
    // 不再断言「auto-match 必然再打一次在线源」,只断言在线调用发生过且都带配置。
    expect(searchCalls.length).toBeGreaterThanOrEqual(1);
    expect(searchCalls.every((c) => c.config?.baseUrl === "http://gm:18080")).toBe(true);
    // 无论走短路还是在线导入,条目最终都必须是可播的,且绑到曲库里真实存在的一首歌。
    const eRow = db.select().from(playlistSongs)
      .where(and(eq(playlistSongs.playlistId, "pl-test"), eq(playlistSongs.externalSongId, "e1")))
      .get() as any;
    expect(eRow?.playable).toBe(1);
    expect(sqlite.prepare("select 1 from songs where id = ?").get(eRow?.songId)).toBeTruthy();
  });
});
