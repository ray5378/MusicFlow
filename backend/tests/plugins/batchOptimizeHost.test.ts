// 批量刷新/导入链路优化(宿主层真实 DB 回归):
//   - completeFromSources: source/remoteId 指纹直查短路 + 平台歌曲 id 负缓存(force 绕过)
//   - upsertPluginPlaylist: 增量 diff 保留已绑定 song_id + 命中行保留 external_song_id +
//     skipAutoMatch 不再触发同轮后台 auto-match
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import { db, sqlite } from "../../src/db/index.js";
import { users, songs, playlists, playlistSongs, plugins } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { discoverExternalPlugins } from "../../src/plugins/discovery.js";
import { getPlugin, registerPlugin, unregisterPlugin } from "../../src/plugins/registry.js";
import { resetSearchNegativeCache } from "../../src/services/source/online/searchNegativeCache.js";
import { TMP_DATA_DIR } from "../plugins/_env.js";

const SRC_ID = "opt-src";
const PLUGIN_ID = "opt-test";
const PLUGIN_DIR = path.join(TMP_DATA_DIR, "plugins", PLUGIN_ID);

let searchCalls: any[] = [];
let searchFn: (config: any, params: any) => any = () => ({ songs: [] });

beforeAll(async () => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "dev";
  // admin owner
  if (!db.select().from(users).where(eq(users.username, "adminopt")).get()) {
    db.insert(users).values({ id: "u-admin-opt", username: "adminopt", password: "", salt: "", subsonicSalt: "", isAdmin: 1, isActive: 1 }).run();
  }
  // 指纹直查用歌曲
  sqlite.prepare("DELETE FROM songs WHERE id = ?").run("s-fp");
  sqlite
    .prepare("INSERT INTO songs (id, title, artist, path, fingerprint) VALUES (?,?,?,?,?)")
    .run("s-fp", "指纹曲", "指纹人", "/x/s-fp.mp3", `${SRC_ID}:qq:remote-1`);
  // 增量 upsert 用歌曲
  for (const id of ["s1", "s2", "s-bound"]) {
    sqlite.prepare("DELETE FROM songs WHERE id = ?").run(id);
    sqlite.prepare("INSERT INTO songs (id, title, artist, path) VALUES (?,?,?,?)").run(id, `曲-${id}`, "人", `/x/${id}.mp3`);
  }

  // mock 在线源
  registerPlugin({
    id: SRC_ID,
    name: SRC_ID,
    version: "1.0.0",
    type: "source",
    capabilities: ["search"],
    platforms: ["qq"],
    configSchema: [],
    permissions: ["net"],
  } as any, {
    async search(config: any, params: any) {
      searchCalls.push({ config, params });
      return await searchFn(config, params);
    },
    streamUrl() { return "http://w/x.mp3"; },
  } as any);
  db.delete(plugins).where(eq(plugins.name, SRC_ID)).run();
  db.insert(plugins).values({ id: SRC_ID, name: SRC_ID, enabled: 1, config: JSON.stringify({ baseUrl: "http://gm:18080" }) }).run();

  fs.mkdirSync(PLUGIN_DIR, { recursive: true });
  fs.writeFileSync(path.join(PLUGIN_DIR, "index.js"), `
    globalThis.__mfPlugin = {
      manifest: {
        id: "${PLUGIN_ID}", name: "Opt Test", version: "1.0.0", type: "recommender",
        capabilities: ["dailyPlaylist"], playlistPolicy: "shared-source", configSchema: [],
        permissions: ["net","storage","songs:read","songs:write","playlists:write"],
      },
      create(host) {
        return {
          async runDailyJob(opts) {
            if (opts && opts.mode === "complete") return await host.sources.complete(opts.complete);
            if (opts && opts.mode === "completeBatch") return await host.sources.completeBatch(opts.batch);
            if (opts && opts.mode === "upsert") return await host.playlists.upsert(opts.playlistId, opts.upsert);
            return null;
          }
        };
      }
    };`, "utf8");
  fs.writeFileSync(path.join(PLUGIN_DIR, "plugin.json"), JSON.stringify({
    id: PLUGIN_ID, name: "Opt Test", version: "1.0.0", type: "recommender",
    capabilities: ["dailyPlaylist"], playlistPolicy: "shared-source", configSchema: [],
    permissions: ["net", "storage", "songs:read", "songs:write", "playlists:write"],
  }), "utf8");

  await discoverExternalPlugins(process.env.APP_VERSION || "dev");
});

beforeEach(() => {
  searchCalls = [];
  searchFn = () => ({ songs: [] });
  resetSearchNegativeCache();
});

afterAll(() => {
  try { unregisterPlugin(SRC_ID); } catch { /* ignore */ }
  try { db.delete(plugins).where(eq(plugins.name, SRC_ID)).run(); } catch { /* ignore */ }
  try { fs.rmSync(PLUGIN_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe("completeFromSources 批量优化", () => {
  it("source/remoteId 指纹已在库 → 直接返回 songId,不触发在线搜索", async () => {
    const reg = getPlugin(PLUGIN_ID);
    expect(reg).toBeTruthy();
    const r = await reg.impl.runDailyJob({
      mode: "complete",
      complete: {
        artist: "指纹人", title: "指纹曲", album: "", duration: 200,
        sourceId: SRC_ID, source: "qq", remoteId: "remote-1",
      },
    });
    expect(r).toEqual({ songId: "s-fp" });
    expect(searchCalls.length).toBe(0);
  });

  it("同一平台歌曲 id 搜索无命中 → 负缓存跳过重复搜索;force 可绕过重搜", async () => {
    const reg = getPlugin(PLUGIN_ID);
    const payload = {
      artist: "负缓存人", title: "负缓存曲", album: "",
      duration: 200, sourceId: SRC_ID, source: "qq", remoteId: "neg-99",
    };
    const r1 = await reg.impl.runDailyJob({ mode: "complete", complete: payload });
    expect(r1).toEqual({ songId: null });
    expect(searchCalls.length).toBe(1);

    const r2 = await reg.impl.runDailyJob({ mode: "complete", complete: payload });
    expect(r2).toEqual({ songId: null });
    expect(searchCalls.length).toBe(1); // 负缓存命中,不再打在线源

    const r3 = await reg.impl.runDailyJob({ mode: "complete", complete: { ...payload, force: true } });
    expect(r3).toEqual({ songId: null });
    expect(searchCalls.length).toBe(2);
  });

  it("未传 source/remoteId 的旧调用不受负缓存影响(每次仍可搜索)", async () => {
    const reg = getPlugin(PLUGIN_ID);
    const payload = { artist: "旧调用", title: "旧调用曲", album: "", duration: 100, sourceId: SRC_ID };
    await reg.impl.runDailyJob({ mode: "complete", complete: payload });
    await reg.impl.runDailyJob({ mode: "complete", complete: payload });
    expect(searchCalls.length).toBe(2);
  });
});

describe("completeBatch 批量补全", () => {
  it("指纹命中/搜索命中/无命中按入参顺序返回;无命中写负缓存,二次调用不再搜索", async () => {
    const reg = getPlugin(PLUGIN_ID);
    expect(reg).toBeTruthy();
    searchFn = (_config, params) => {
      if (String(params?.query || "").includes("批量命中曲")) {
        return { songs: [{ id: "batch-q1", source: "qq", name: "批量命中曲", artist: "批量人", album: "批量专辑", duration: 200 }] };
      }
      return { songs: [] };
    };
    const batch = [
      { artist: "指纹人", title: "指纹曲", album: "", duration: 200, sourceId: SRC_ID, source: "qq", remoteId: "remote-1" },
      { artist: "批量人", title: "批量命中曲", album: "批量专辑", duration: 200, sourceId: SRC_ID, source: "qq", remoteId: "batch-q1" },
      { artist: "批量人", title: "批量无命中曲", album: "批量专辑", duration: 200, sourceId: SRC_ID, source: "qq", remoteId: "batch-miss-1" },
    ];
    const r1 = await reg.impl.runDailyJob({ mode: "completeBatch", batch });
    expect(Array.isArray(r1)).toBe(true);
    expect(r1.length).toBe(3);
    expect(r1[0]).toEqual({ songId: "s-fp" }); // 指纹直查,不搜索
    expect(r1[1]?.songId).toBeTruthy(); // 搜索命中并批量入库
    expect(r1[2]).toEqual({ songId: null });
    expect(searchCalls.length).toBe(2); // 指纹命中不搜;另两条各搜一次

    // 入库结果可查询,且 song 行只落一条
    const row = sqlite.prepare("SELECT id, title, artist FROM songs WHERE id = ?").get(r1[1].songId) as any;
    expect(row?.title).toBe("批量命中曲");
    expect(row?.artist).toBe("批量人");

    // 二次调用:无命中条目命中负缓存,不再触发搜索
    const r2 = await reg.impl.runDailyJob({ mode: "completeBatch", batch });
    expect(r2[0]).toEqual({ songId: "s-fp" });
    expect(r2[1]?.songId).toBe(r1[1]?.songId); // 指纹直查复用已入库行
    expect(r2[2]).toEqual({ songId: null });
    expect(searchCalls.length).toBe(2);
  });

  it("搜索连续抛错 → 熔断跳过剩余条目且不写负缓存", async () => {
    const reg = getPlugin(PLUGIN_ID);
    let calls = 0;
    searchFn = () => { calls++; throw new Error("upstream down"); };
    const batch = Array.from({ length: 10 }, (_, i) => ({
      artist: `熔断人${i}`, title: `熔断曲${i}`, album: "", duration: 100,
      sourceId: SRC_ID, source: "qq", remoteId: `circuit-${i}`,
    }));
    const r1 = await reg.impl.runDailyJob({ mode: "completeBatch", batch });
    expect(r1).toHaveLength(10);
    expect(r1.every((x: any) => x.songId === null)).toBe(true);
    expect(calls).toBe(5); // 串行搜索,连续 5 次失败后熔断

    // 第二轮:熔断状态不跨 batch,也不应因写负缓存而跳过全部搜索
    calls = 0;
    const r2 = await reg.impl.runDailyJob({ mode: "completeBatch", batch });
    expect(r2.every((x: any) => x.songId === null)).toBe(true);
    expect(calls).toBe(5);
  });

  it("空数组/空条目返回等长 null,不触发搜索", async () => {
    const reg = getPlugin(PLUGIN_ID);
    expect(await reg.impl.runDailyJob({ mode: "completeBatch", batch: [] })).toEqual([]);
    const r = await reg.impl.runDailyJob({ mode: "completeBatch", batch: [{}, { artist: " ", title: "" }] });
    expect(r).toEqual([{ songId: null }, { songId: null }]);
    expect(searchCalls.length).toBe(0);
  });
});

describe("upsertPluginPlaylist 增量更新与绑定保留", () => {
  it("按 external_song_id 增量更新:保留已绑定 song_id、命中行保留外部键、skipAutoMatch 不触发后台匹配", async () => {
    const reg = getPlugin(PLUGIN_ID);
    const entries = [
      { songId: "s1", externalSongId: "qq:c1", externalTitle: "本地曲", externalArtist: "本地人" },
      { externalSongId: "qq:e1", externalTitle: "外部曲", externalArtist: "外部人", externalDuration: 123000 },
    ];
    await reg.impl.runDailyJob({
      mode: "upsert", playlistId: "pl-opt",
      upsert: { name: "T", entries, skipAutoMatch: true },
    });
    let rows = db.select().from(playlistSongs).where(eq(playlistSongs.playlistId, "pl-opt")).all() as any[];
    expect(rows.length).toBe(2);
    const loc = rows.find((e) => e.externalSongId === "qq:c1");
    expect(loc?.songId).toBe("s1");
    expect(loc?.playable).toBe(1);
    const ext = rows.find((e) => e.externalSongId === "qq:e1");
    expect(ext?.playable).toBe(0);
    expect(ext?.externalDuration).toBe(123000);

    // 模拟上一轮 auto-match 已把外部占位绑定到本地行
    sqlite.prepare("UPDATE playlist_songs SET song_id = ?, playable = 1 WHERE id = ?").run("s-bound", ext.id);

    // 第二轮刷新:插件仍给出同一外部占位(未命中本地),宿主应保留上轮绑定而不是覆盖回占位
    await reg.impl.runDailyJob({
      mode: "upsert", playlistId: "pl-opt",
      upsert: { name: "T", entries, skipAutoMatch: true },
    });
    rows = db.select().from(playlistSongs).where(eq(playlistSongs.playlistId, "pl-opt")).all() as any[];
    expect(rows.length).toBe(2);
    const ext2 = rows.find((e) => e.externalSongId === "qq:e1");
    expect(ext2?.id).toBe(ext.id); // 未被 DELETE+重插,行 id 保持稳定
    expect(ext2?.songId).toBe("s-bound");
    expect(ext2?.playable).toBe(1);
    expect(rows.find((e) => e.externalSongId === "qq:c1")?.id).toBe(loc.id);

    // 第三轮:条目减少 + 新增一首
    await reg.impl.runDailyJob({
      mode: "upsert", playlistId: "pl-opt",
      upsert: {
        name: "T", skipAutoMatch: true,
        entries: [{ songId: "s2", externalSongId: "qq:c2", externalTitle: "新曲", externalArtist: "新人" }],
      },
    });
    rows = db.select().from(playlistSongs).where(eq(playlistSongs.playlistId, "pl-opt")).all() as any[];
    expect(rows.length).toBe(1);
    expect(rows[0].songId).toBe("s2");
    expect(rows[0].externalSongId).toBe("qq:c2");
    expect(rows[0].position).toBe(0);

    // skipAutoMatch=true:即使存在外部占位也不应触发后台在线搜索
    await new Promise((r) => setTimeout(r, 150));
    expect(searchCalls.length).toBe(0);
  });

  it("旧式 {songId} 条目仍按 song_id 增量复用,兼容旧插件", async () => {
    const reg = getPlugin(PLUGIN_ID);
    await reg.impl.runDailyJob({
      mode: "upsert", playlistId: "pl-opt-legacy",
      upsert: { name: "L", skipAutoMatch: true, entries: [{ songId: "s1" }, { songId: "s2" }] },
    });
    const r1 = db.select().from(playlistSongs).where(eq(playlistSongs.playlistId, "pl-opt-legacy")).all() as any[];
    await reg.impl.runDailyJob({
      mode: "upsert", playlistId: "pl-opt-legacy",
      upsert: { name: "L", skipAutoMatch: true, entries: [{ songId: "s1" }] },
    });
    const r2 = db.select().from(playlistSongs).where(eq(playlistSongs.playlistId, "pl-opt-legacy")).all() as any[];
    expect(r1.length).toBe(2);
    expect(r2.length).toBe(1);
    expect(r2[0].songId).toBe("s1");
    expect(r2[0].id).toBe(r1.find((e) => e.songId === "s1").id);
    // 歌单计数同步刷新
    const p = db.select().from(playlists).where(eq(playlists.id, "pl-opt-legacy")).get() as any;
    expect(p.songCount).toBe(1);
  });
});
