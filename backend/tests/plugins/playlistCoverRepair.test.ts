// 歌单封面修复插件(services/plugin/playlistCoverRepair.ts)的回归测试。
//
// 覆盖:
//   ① parsePlaylistSource 对真实链接 / gmdl 伪链接 / go-music-dl:// / apple / huawei / lb 的解析;
//   ② 经 playlistSearch 插件(模拟 go-music-dl)按歌单名搜索并精确匹配 id 后取封面(含相对 URL 补全);
//   ③ 真实分享链接经导入插件 fetchCover 取封面;
//   ④ 源取不到 / 无封面 / 下载失败 → 从歌单内可播歌曲封面随机兜底(复制为 pl-<id>.<ext>);
//   ⑤ 默认跳过已有有效封面、失效封面文件会被修、overwriteExisting 强制重刷;
//   ⑥ 无可用歌曲封面 → failed 计数且不写库;重复执行幂等;runDailyJob 摘要。
//
// MUST be the first import: redirects DATA_DIR to an isolated temp dir.
import "./_env.js";

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import { initDatabase, sqlite } from "../../src/db/index.js";
import { getDataDir } from "../../src/utils/env.js";
import { clearCoverResolveCache, getPlaylistCover, resolveCoverFile } from "../../src/services/playlistCover.js";
import { registerPlugin, unregisterPlugin, invalidatePluginCatalog } from "../../src/plugins/registry.js";
import {
  parsePlaylistSource,
  repairPlaylistCovers,
  PLAYLIST_COVER_REPAIR_PLUGIN_ID,
  playlistCoverRepairPlugin,
} from "../../src/services/plugin/playlistCoverRepair.js";

const NOW = "2026-12-27T00:00:00.000Z";
const ONLINE = () => path.join(getDataDir(), "online-covers");
const COVERS = () => path.join(getDataDir(), "covers");
const BYTES = Buffer.from(Array(256).fill(0xbb));
const realFetch = globalThis.fetch;
const U = Math.random().toString(36).slice(2, 8);
let owner = "";

const registeredIds: string[] = [];
const pluginRowIds: string[] = [];

function write(dir: string, name: string, content: string | Buffer = "x") {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), content);
}

function seedPlaylist(
  id: string,
  opts: {
    name?: string;
    coverArt?: string | null;
    sourceUrl?: string | null;
    sourcePlatform?: string | null;
    externalId?: string | null;
  } = {},
) {
  sqlite
    .prepare(
      `INSERT INTO playlists (id, name, owner_id, is_public, comment, cover_art, source_url, source_platform, external_id, created_at, updated_at)
       VALUES (?,?,?,1,'',?,?,?,?,?,?)`,
    )
    .run(
      id,
      opts.name ?? id,
      owner,
      opts.coverArt ?? null,
      opts.sourceUrl ?? null,
      opts.sourcePlatform ?? null,
      opts.externalId ?? null,
      NOW,
      NOW,
    );
}

function seedSong(id: string, coverArt: string | null) {
  sqlite
    .prepare(
      "INSERT INTO songs (id, title, artist, album, album_id, duration, path, suffix, type, cover_art, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    )
    .run(id, id, "A", "Al", null, 100, `l:src:/tmp/${id}.mp3`, "mp3", "local", coverArt, NOW);
}

function addPlaylistSong(playlistId: string, songId: string, position: number, playable = 1) {
  sqlite
    .prepare("INSERT INTO playlist_songs (playlist_id, song_id, position, playable, created_at) VALUES (?,?,?,?,?)")
    .run(playlistId, songId, position, playable, NOW);
}

function seedPluginRow(id: string, config: Record<string, any> = {}) {
  sqlite
    .prepare(
      "INSERT INTO plugins (id, name, version, description, manifest, enabled, config, created_at, updated_at) VALUES (?,?,?,?,?,1,?,?,?)",
    )
    .run(id, id, "1.0.0", "", "{}", JSON.stringify(config), NOW, NOW);
  pluginRowIds.push(id);
  invalidatePluginCatalog();
}

function registerFake(id: string, manifest: any, impl: any) {
  registerPlugin({ ...manifest, id }, impl);
  registeredIds.push(id);
  seedPluginRow(id);
}

/** 注册一个假的 playlistSearch 插件(模拟 go-music-dl)。 */
function registerFakeSearchProvider(
  searchPlaylists: (config: any, params: any) => Promise<any>,
  platforms: string[] = ["netease", "qq", "kugou", "kuwo", "soda"],
) {
  const id = `fake-gmdl-${U}`;
  registerFake(
    id,
    {
      name: id,
      version: "1.0.0",
      type: "source",
      capabilities: ["playlistSearch"],
      platforms,
      configSchema: [],
    },
    { searchPlaylists },
  );
  return id;
}

/** 注册一个假的导入插件(模拟 QQ/网易云 importer)。 */
function registerFakeImporter(canHandle: (url: string) => boolean, fetchCover: (url: string) => Promise<string | null>) {
  const id = `fake-imp-${U}`;
  registerFake(
    id,
    {
      name: id,
      version: "1.0.0",
      type: "importer",
      capabilities: ["playlistImport"],
      platforms: ["qq"],
      configSchema: [],
    },
    {
      canHandle,
      fetchPlaylist: async () => ({ name: "", platform: "qq", tracks: [] }),
      fetchCover,
    },
  );
  return id;
}

function coverOf(id: string): string | null {
  const r = sqlite.prepare("SELECT cover_art FROM playlists WHERE id = ?").get(id) as any;
  return r?.cover_art ?? null;
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  const admin = sqlite.prepare("SELECT id FROM users WHERE is_admin = 1 LIMIT 1").get() as any;
  if (admin) {
    owner = admin.id;
  } else {
    sqlite
      .prepare(
        "INSERT INTO users (id, username, password, salt, subsonic_salt, pass_enc, is_admin, is_active, email, created_at, updated_at) VALUES ('u1','admin','','s','ss','',1,1,'a@b.c',?,?)",
      )
      .run(NOW, NOW);
    owner = "u1";
  }
});

beforeEach(() => {
  sqlite.prepare("DELETE FROM playlist_songs").run();
  sqlite.prepare("DELETE FROM playlists").run();
  sqlite.prepare("DELETE FROM songs").run();
  sqlite.prepare("DELETE FROM albums").run();
  clearCoverResolveCache();
  fs.rmSync(COVERS(), { recursive: true, force: true });
  fs.rmSync(ONLINE(), { recursive: true, force: true });
  // 清掉上一用例遗留的假插件行(真插件行不参与本测试文件)。
  for (const id of pluginRowIds.splice(0)) {
    sqlite.prepare("DELETE FROM plugins WHERE id = ?").run(id);
  }
  invalidatePluginCatalog();
});

afterEach(() => {
  for (const id of registeredIds.splice(0)) unregisterPlugin(id);
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

describe("parsePlaylistSource", () => {
  it("真实 http(s) 分享链接 → url", () => {
    expect(parsePlaylistSource({ sourceUrl: "https://y.qq.com/n/ryqq/toplist/52" })).toEqual({
      kind: "url",
      url: "https://y.qq.com/n/ryqq/toplist/52",
    });
  });

  it("gmdl://keyword|mine|chart/<platform>/<id> 解析出平台与 id,chart 标记榜单", () => {
    expect(parsePlaylistSource({ sourceUrl: "gmdl://keyword/netease/5162568381" })).toEqual({
      kind: "platform", platform: "netease", id: "5162568381", chart: false,
    });
    expect(parsePlaylistSource({ sourceUrl: "gmdl://mine/qq/9357612944" })).toEqual({
      kind: "platform", platform: "qq", id: "9357612944", chart: false,
    });
    expect(parsePlaylistSource({ sourceUrl: "gmdl://chart/qq/26" })).toEqual({
      kind: "platform", platform: "qq", id: "26", chart: true,
    });
  });

  it("gmdl://recommend/<id> 用 source_platform/external_id 补平台", () => {
    expect(
      parsePlaylistSource({ sourceUrl: "gmdl://recommend/768047050", sourcePlatform: "netease", externalId: "768047050" }),
    ).toEqual({ kind: "platform", platform: "netease", id: "768047050" });
  });

  it("go-music-dl:// / apple-music:// / huawei-chart:// 解析出平台与 id", () => {
    expect(parsePlaylistSource({ sourceUrl: "go-music-dl://soda/7390696293825626147" })).toEqual({
      kind: "platform", platform: "soda", id: "7390696293825626147",
    });
    expect(parsePlaylistSource({ sourceUrl: "apple-music://apple/pl.abc123" })).toEqual({
      kind: "platform", platform: "apple", id: "pl.abc123",
    });
    expect(parsePlaylistSource({ sourceUrl: "huawei-chart://huawei/u.OsSvPS" })).toEqual({
      kind: "platform", platform: "huawei", id: "u.OsSvPS",
    });
  });

  it("lb:// 等无平台+id 的链接 → none", () => {
    expect(parsePlaylistSource({ sourceUrl: "lb://pl-gmdl-mine-netease-18210600835" })).toEqual({ kind: "none" });
    expect(parsePlaylistSource({ sourceUrl: null, sourcePlatform: null, externalId: null })).toEqual({ kind: "none" });
  });

  it("未知 scheme 但有 source_platform + external_id → 按平台歌单处理", () => {
    expect(parsePlaylistSource({ sourceUrl: "foo://x", sourcePlatform: "netease", externalId: "42" })).toEqual({
      kind: "platform", platform: "netease", id: "42",
    });
  });
});

describe("repairPlaylistCovers:按原导入来源修复", () => {
  it("gmdl 伪链接 → 调 playlistSearch 精确匹配 id → 下载封面写入 pl-<id>.jpg", async () => {
    const calls: any[] = [];
    const providerId = registerFakeSearchProvider(async (config, params) => {
      calls.push({ config, params });
      return {
        playlists: [
          { id: "999", source: "netease", name: "同名不同 id", cover: "/cover/wrong.jpg" },
          { id: "5162568381", source: "netease", name: "P1", cover: "/cover/right.jpg" },
        ],
      };
    });
    // provider 的 baseUrl 用于补全相对封面地址。
    sqlite.prepare("UPDATE plugins SET config = ? WHERE id = ?").run(JSON.stringify({ baseUrl: "http://gmdl.local" }), providerId);
    invalidatePluginCatalog();

    const fetched: string[] = [];
    globalThis.fetch = (async (input: any) => {
      fetched.push(String(input));
      return { ok: true, arrayBuffer: async () => BYTES };
    }) as any;

    seedPlaylist("pl-kw-1", {
      name: "2026抖音热门",
      sourceUrl: "gmdl://keyword/netease/5162568381",
      sourcePlatform: "netease",
      externalId: "5162568381",
    });

    const stats = await repairPlaylistCovers({ concurrency: 2 });
    expect(stats).toMatchObject({
      scanned: 1, candidates: 1, skippedExisting: 0,
      sourceRestored: 1, randomFallback: 0, failed: 0, aborted: false,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].params).toEqual({ query: "2026抖音热门", sources: ["netease"] });
    expect(fetched).toEqual(["http://gmdl.local/cover/right.jpg"]);
    expect(coverOf("pl-kw-1")).toBe("pl-pl-kw-1.jpg");
    expect(fs.readFileSync(path.join(ONLINE(), "pl-pl-kw-1.jpg")).equals(BYTES)).toBe(true);
    expect(getPlaylistCover("pl-kw-1")).toEqual({ file: "pl-pl-kw-1.jpg", mime: "image/jpeg" });
  });

  it("真实分享链接 → 经导入插件 fetchCover 取封面,不调 playlistSearch", async () => {
    const fetchCoverCalls: string[] = [];
    registerFakeImporter(
      (url) => /y\.qq\.com/.test(url),
      async (url) => {
        fetchCoverCalls.push(url);
        return "https://img.test/qq-cover.jpg";
      },
    );
    const search = vi.fn(async () => ({ playlists: [] }));
    registerFakeSearchProvider(search);

    const fetched: string[] = [];
    globalThis.fetch = (async (input: any) => {
      fetched.push(String(input));
      return { ok: true, arrayBuffer: async () => BYTES };
    }) as any;

    seedPlaylist("pl-url-1", {
      name: "QQ 榜单",
      sourceUrl: "https://y.qq.com/n/ryqq/toplist/52",
      sourcePlatform: "qq",
    });

    const stats = await repairPlaylistCovers({ concurrency: 1 });
    expect(stats.sourceRestored).toBe(1);
    expect(fetchCoverCalls).toEqual(["https://y.qq.com/n/ryqq/toplist/52"]);
    expect(search).not.toHaveBeenCalled();
    expect(fetched).toEqual(["https://img.test/qq-cover.jpg"]);
    expect(coverOf("pl-url-1")).toBe("pl-pl-url-1.jpg");
  });

  it("网易云伪链接走内置导入插件反查(platform+id 拼标准链接)", async () => {
    const fetchCoverCalls: string[] = [];
    registerFakeImporter(
      (url) => /music\.163\.com/.test(url),
      async (url) => {
        fetchCoverCalls.push(url);
        return "https://img.test/ne-cover.jpg";
      },
    );
    globalThis.fetch = (async () => ({ ok: true, arrayBuffer: async () => BYTES })) as any;

    seedPlaylist("pl-ne-1", {
      name: "网易云歌单",
      sourceUrl: "gmdl://recommend/768047050",
      sourcePlatform: "netease",
      externalId: "768047050",
    });

    const stats = await repairPlaylistCovers({ concurrency: 1 });
    expect(stats.sourceRestored).toBe(1);
    expect(fetchCoverCalls).toEqual(["https://music.163.com/playlist?id=768047050"]);
    expect(coverOf("pl-ne-1")).toBe("pl-pl-ne-1.jpg");
  });
});

describe("repairPlaylistCovers:随机兜底", () => {
  it("搜索不到匹配 id → 从歌单内可播且有封面的歌曲随机抽一张复制为 pl-<id>.<ext>", async () => {
    registerFakeSearchProvider(async () => ({
      playlists: [{ id: "other", source: "netease", name: "别的歌单", cover: "https://img.test/x.jpg" }],
    }));
    // 任何网络下载都不应发生(走本地复制)。
    const f = vi.fn(async () => ({ ok: true, arrayBuffer: async () => BYTES }));
    globalThis.fetch = f as any;

    write(ONLINE(), "song-cover.png", Buffer.from("PNGDATA-".repeat(30)));
    seedSong("s1", "song-cover.png");
    seedPlaylist("pl-fb-1", {
      name: "取不到原封面",
      sourceUrl: "gmdl://keyword/netease/123",
      sourcePlatform: "netease",
      externalId: "123",
    });
    addPlaylistSong("pl-fb-1", "s1", 1, 1);

    const stats = await repairPlaylistCovers({ concurrency: 1 });
    expect(stats).toMatchObject({ sourceRestored: 0, randomFallback: 1, failed: 0 });
    expect(f).not.toHaveBeenCalled();
    expect(coverOf("pl-fb-1")).toBe("pl-pl-fb-1.png");
    const copied = path.join(ONLINE(), "pl-pl-fb-1.png");
    expect(fs.readFileSync(copied).equals(fs.readFileSync(path.join(ONLINE(), "song-cover.png")))).toBe(true);
    expect(resolveCoverFile("pl-pl-fb-1.png")).toBe(copied);
  });

  it("搜索命中但封面为空 → 随机兜底", async () => {
    registerFakeSearchProvider(async () => ({
      playlists: [{ id: "123", source: "qq", name: "P", cover: "" }],
    }));
    write(ONLINE(), "s2.jpg", BYTES);
    seedSong("s2", "s2.jpg");
    seedPlaylist("pl-fb-2", {
      name: "无封面歌单",
      sourceUrl: "gmdl://keyword/qq/123",
      sourcePlatform: "qq",
      externalId: "123",
    });
    addPlaylistSong("pl-fb-2", "s2", 1, 1);

    const stats = await repairPlaylistCovers({ concurrency: 1 });
    expect(stats).toMatchObject({ sourceRestored: 0, randomFallback: 1, failed: 0 });
    expect(coverOf("pl-fb-2")).toBe("pl-pl-fb-2.jpg");
  });

  it("源封面下载失败(非 2xx)→ 回退随机兜底", async () => {
    registerFakeSearchProvider(async () => ({
      playlists: [{ id: "123", source: "netease", name: "P", cover: "https://img.test/bad.jpg" }],
    }));
    globalThis.fetch = (async () => ({ ok: false, status: 404, arrayBuffer: async () => BYTES })) as any;
    write(ONLINE(), "s3.jpg", BYTES);
    seedSong("s3", "s3.jpg");
    seedPlaylist("pl-fb-3", {
      name: "下载失败",
      sourceUrl: "gmdl://keyword/netease/123",
      sourcePlatform: "netease",
      externalId: "123",
    });
    addPlaylistSong("pl-fb-3", "s3", 1, 1);

    const stats = await repairPlaylistCovers({ concurrency: 1 });
    expect(stats).toMatchObject({ sourceRestored: 0, randomFallback: 1, failed: 0 });
    expect(coverOf("pl-fb-3")).toBe("pl-pl-fb-3.jpg");
  });

  it("playlistSearch 插件抛错 → 不拖垮整批,回退随机兜底", async () => {
    registerFakeSearchProvider(async () => {
      throw new Error("gmdl timeout");
    });
    write(ONLINE(), "s4.jpg", BYTES);
    seedSong("s4", "s4.jpg");
    seedPlaylist("pl-fb-4", {
      name: "搜索异常",
      sourceUrl: "gmdl://keyword/kugou/555",
      sourcePlatform: "kugou",
      externalId: "555",
    });
    addPlaylistSong("pl-fb-4", "s4", 1, 1);

    const stats = await repairPlaylistCovers({ concurrency: 1 });
    expect(stats).toMatchObject({ sourceRestored: 0, randomFallback: 1, failed: 0 });
    expect(coverOf("pl-fb-4")).toBe("pl-pl-fb-4.jpg");
  });

  it("前 50 首都没封面、第 55 首才有封面 → 全量扫描后随机兜底成功", async () => {
    registerFakeSearchProvider(async () => ({ playlists: [] }));
    write(ONLINE(), "late-cover.jpg", BYTES);
    seedSong("late-song", "late-cover.jpg");
    seedPlaylist("pl-late-1", {
      name: "长歌单",
      sourceUrl: "gmdl://keyword/kugou/999",
      sourcePlatform: "kugou",
      externalId: "999",
    });
    for (let i = 1; i <= 54; i++) {
      const sid = `late-none-${i}`;
      seedSong(sid, null);
      addPlaylistSong("pl-late-1", sid, i, 1);
    }
    addPlaylistSong("pl-late-1", "late-song", 55, 1);

    const stats = await repairPlaylistCovers({ concurrency: 1 });
    expect(stats).toMatchObject({ sourceRestored: 0, randomFallback: 1, failed: 0 });
    expect(coverOf("pl-late-1")).toBe("pl-pl-late-1.jpg");
  });

  it("歌单内没有任何带封面的可播歌曲 → 计入 failed 且不写库", async () => {
    registerFakeSearchProvider(async () => ({ playlists: [] }));
    seedSong("s5", null);
    seedPlaylist("pl-fail-1", {
      name: "彻底没封面",
      sourceUrl: "gmdl://keyword/netease/777",
      sourcePlatform: "netease",
      externalId: "777",
    });
    addPlaylistSong("pl-fail-1", "s5", 1, 1);

    const stats = await repairPlaylistCovers({ concurrency: 1 });
    expect(stats).toMatchObject({ sourceRestored: 0, randomFallback: 0, failed: 1 });
    expect(coverOf("pl-fail-1")).toBeNull();
  });
});

describe("repairPlaylistCovers:幂等与覆盖开关", () => {
  it("已有有效封面的歌单默认跳过;失效封面文件会纳入修复", async () => {
    const search = vi.fn(async (_cfg: any, params: any) => ({
      playlists: [{ id: params.query === "stale" ? "222" : "111", source: "netease", name: "P", cover: "https://img.test/c.jpg" }],
    }));
    registerFakeSearchProvider(search);
    globalThis.fetch = (async () => ({ ok: true, arrayBuffer: async () => BYTES })) as any;

    write(COVERS(), "existing.jpg", BYTES);
    seedPlaylist("pl-keep", { name: "keep", coverArt: "existing.jpg" });
    seedPlaylist("pl-stale", {
      name: "stale",
      coverArt: "missing-file.jpg",
      sourceUrl: "gmdl://keyword/netease/222",
      sourcePlatform: "netease",
      externalId: "222",
    });

    const stats = await repairPlaylistCovers({ concurrency: 1 });
    expect(stats).toMatchObject({
      scanned: 2, candidates: 1, skippedExisting: 1, sourceRestored: 1, randomFallback: 0, failed: 0,
    });
    expect(coverOf("pl-keep")).toBe("existing.jpg");
    expect(coverOf("pl-stale")).toBe("pl-pl-stale.jpg");
    expect(search).toHaveBeenCalledTimes(1);

    // 再跑一次:已修好的也跳过 → 幂等。
    const again = await repairPlaylistCovers({ concurrency: 1 });
    expect(again).toMatchObject({ scanned: 2, candidates: 0, skippedExisting: 2 });
    expect(search).toHaveBeenCalledTimes(1);
  });

  it("overwriteExisting=true → 已有有效封面也重刷并覆盖", async () => {
    const search = vi.fn(async () => ({
      playlists: [{ id: "111", source: "netease", name: "P", cover: "https://img.test/new.jpg" }],
    }));
    registerFakeSearchProvider(search);
    const fetched: string[] = [];
    globalThis.fetch = (async (input: any) => {
      fetched.push(String(input));
      return { ok: true, arrayBuffer: async () => BYTES };
    }) as any;

    write(COVERS(), "existing.jpg", BYTES);
    seedPlaylist("pl-ov", {
      name: "overwrite",
      coverArt: "existing.jpg",
      sourceUrl: "gmdl://keyword/netease/111",
      sourcePlatform: "netease",
      externalId: "111",
    });

    const stats = await repairPlaylistCovers({ overwriteExisting: true, concurrency: 1 });
    expect(stats).toMatchObject({ scanned: 1, candidates: 1, skippedExisting: 0, sourceRestored: 1 });
    expect(search).toHaveBeenCalledTimes(1);
    expect(fetched).toEqual(["https://img.test/new.jpg"]);
    expect(coverOf("pl-ov")).toBe("pl-pl-ov.jpg");
  });
});

describe("playlistCoverRepairPlugin.runDailyJob", () => {
  it("读取插件配置执行修复并返回统计摘要", async () => {
    seedPluginRow(PLAYLIST_COVER_REPAIR_PLUGIN_ID, { overwriteExisting: false, concurrency: 1 });
    registerFakeSearchProvider(async () => ({ playlists: [] }));
    write(ONLINE(), "s6.jpg", BYTES);
    seedSong("s6", "s6.jpg");
    seedPlaylist("pl-job-1", {
      name: "job",
      sourceUrl: "gmdl://keyword/netease/888",
      sourcePlatform: "netease",
      externalId: "888",
    });
    addPlaylistSong("pl-job-1", "s6", 1, 1);

    const summary = await playlistCoverRepairPlugin.runDailyJob();
    expect(summary).toContain("扫描 1 个歌单");
    expect(summary).toContain("缺封面 1 个");
    expect(summary).toContain("随机兜底 1");
    expect(coverOf("pl-job-1")).toBe("pl-pl-job-1.jpg");
  });
});
