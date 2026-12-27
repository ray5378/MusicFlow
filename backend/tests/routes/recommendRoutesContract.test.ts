// recommend 域路由层契约测试 —— src/routes/api/recommend.ts(7 条路由)。
//
// 这一域的核心契约是「能力驱动、不写死插件名」:核心只按 capabilities 遍历插件、
// 合并频道、按 sortOrder 排序,并做缓存。测试锁定的是这些聚合与兜底规则,
// 以及手动刷新入口的六道前置校验(404/400/503/500/502/202)。
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({
  firstEnabledByCapability: vi.fn(),
  getEnabledByCapability: vi.fn(() => [] as any[]),
  getPlugin: vi.fn(),
  getPluginConfig: vi.fn(() => ({}) as any),
  listHomeCardPlugins: vi.fn(() => [] as any[]),
  dailyRecommendHomeCount: vi.fn(() => 8),
  findLocalRemotePlaylist: vi.fn(() => undefined as any),
  dailyApi: vi.fn(() => ({} as any)),
  localApi: vi.fn(() => ({ generateLocalDailyPlaylist: () => undefined } as any)),
  comboApi: vi.fn(() => ({ generateComboPlaylist: () => undefined } as any)),
  runPluginJob: vi.fn(() => ({ started: true, alreadyRunning: false }) as any),
  startAsyncTask: vi.fn(() => ({ started: true, taskId: "task-1" }) as any),
  touch: vi.fn(),
  // 首页固定卡要查歌单行;换成可控的假 sqlite,两个分支(有行/无行)都能精确构造。
  // run 供聚合缓存 write-through 落 settings 表(无状态 → 等价于落库失败被吞掉)。
  sqlite: { prepare: vi.fn(() => ({ get: () => undefined as any, run: () => undefined as any })) },
}));

vi.mock("../../src/routes/api/shared.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const { overrides } = await import("./_sharedFakes.js");
  return { ...actual, ...overrides, ...f };
});

import { clearProviderRecommendCache } from "../../src/routes/api/shared.js";
import { registerRecommend, __resetRecommendRefreshStateForTest } from "../../src/routes/api/recommend.js";

type Any = any;

const app = new Hono();
app.use("*", async (c: Any, next: Any) => {
  c.set("user", { id: "u1", username: "ray", isAdmin: true });
  await next();
});
registerRecommend(app as Any);

const get = (p: string) => app.request("http://x" + p);
const post = (p: string, body?: Any) =>
  app.request("http://x" + p, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const json = async (r: Response) => (await r.json()) as Any;

/** 造一个「能力插件」形状。 */
const cap = (id: string, impl?: Any, capabilities: string[] = []) => ({
  manifest: { id, capabilities }, impl,
});

beforeEach(() => {
  clearProviderRecommendCache();
  __resetRecommendRefreshStateForTest(); // 清失败退避/在途刷新表,用例间隔离
  f.firstEnabledByCapability.mockReset().mockReturnValue(undefined);
  f.getEnabledByCapability.mockReset().mockReturnValue([]);
  f.getPlugin.mockReset().mockReturnValue(undefined);
  f.getPluginConfig.mockReset().mockReturnValue({});
  f.listHomeCardPlugins.mockReset().mockReturnValue([]);
  f.dailyRecommendHomeCount.mockReset().mockReturnValue(8);
  f.findLocalRemotePlaylist.mockReset().mockReturnValue(undefined);
  f.dailyApi.mockReset().mockReturnValue({});
  f.localApi.mockReset().mockReturnValue({ generateLocalDailyPlaylist: () => undefined });
  f.comboApi.mockReset().mockReturnValue({ generateComboPlaylist: () => undefined });
  f.runPluginJob.mockReset().mockReturnValue({ started: true, alreadyRunning: false });
  f.startAsyncTask.mockReset().mockReturnValue({ started: true, taskId: "task-1" });
  f.sqlite.prepare.mockReset().mockReturnValue({ get: () => undefined, run: () => undefined });
});

// ==================== GET /v1/local-recommend ====================

describe("GET /v1/local-recommend", () => {
  it("无提供方 → 空频道", async () => {
    expect(await json(await get("/v1/local-recommend"))).toEqual({ success: true, channels: [] });
  });

  it("无 recommendLocal 实现的提供方被跳过", async () => {
    f.getEnabledByCapability.mockReturnValue([cap("x", {})]);
    expect((await json(await get("/v1/local-recommend"))).channels).toEqual([]);
  });

  it("本地歌单字段透传:coverArt/songCount 缺省兜底,imported 恒 true", async () => {
    f.getEnabledByCapability.mockReturnValue([cap("local-random", {
      recommendLocal: async () => ({
        channels: [{
          source: "qq", subtag: "每日更新", tagline: "从你的歌单随机",
          playlists: [{ id: "pl-a", name: "早间", coverArt: "pl-pl-a", songCount: 12 }, {}],
        }],
      }),
    })]);
    const ch = (await json(await get("/v1/local-recommend"))).channels[0];
    expect(ch.name).toBe("qq");
    expect(ch.sortOrder).toBe(99);
    expect(ch.subtag).toBe("每日更新");
    expect(ch.tagline).toBe("从你的歌单随机");
    expect(ch.playlists[0]).toEqual({ id: "pl-a", name: "早间", coverArt: "pl-pl-a", songCount: 12, imported: true });
    expect(ch.playlists[1]).toEqual({ id: "", name: "", coverArt: null, songCount: 0, imported: true });
  });

  it("subtag/tagline 非字符串视为未提供(不原样透传)", async () => {
    f.getEnabledByCapability.mockReturnValue([cap("x", {
      recommendLocal: async () => ({ channels: [{ source: "s", subtag: 123, tagline: null, playlists: [] }] }),
    })]);
    const ch = (await json(await get("/v1/local-recommend"))).channels[0];
    expect(ch.subtag).toBeUndefined();
    expect(ch.tagline).toBeUndefined();
  });

  it("单个提供方抛错只吞自己,不 500;多提供方结果合并后排序", async () => {
    f.getEnabledByCapability.mockReturnValue([
      cap("bad", { recommendLocal: async () => { throw new Error("boom"); } }),
      cap("b", { recommendLocal: async () => ({ channels: [{ source: "second", sortOrder: 2, playlists: [] }] }) }),
      cap("a", { recommendLocal: async () => ({ channels: [{ source: "first", sortOrder: 1, playlists: [] }] }) }),
    ]);
    const b = await json(await get("/v1/local-recommend"));
    expect(b.channels.map((c: Any) => c.source)).toEqual(["first", "second"]);
  });

  it("P1-1:manifest 声明 recommendCacheTtlSeconds 的 provider 结果 TTL 内复用;未声明者每次重算", async () => {
    const cached = vi.fn(async () => ({ channels: [{ source: "chart", sortOrder: 1, playlists: [] }] }));
    const plain = vi.fn(async () => ({ channels: [{ source: "local", sortOrder: 2, playlists: [] }] }));
    f.getEnabledByCapability.mockReturnValue([
      { manifest: { id: "chart-x", capabilities: ["localPlatformRecommend"], recommendCacheTtlSeconds: 120 }, impl: { recommendLocal: cached } },
      { manifest: { id: "local-x", capabilities: ["localPlatformRecommend"] }, impl: { recommendLocal: plain } },
    ]);
    await get("/v1/local-recommend");
    await get("/v1/local-recommend");
    expect(cached).toHaveBeenCalledTimes(1); // 命中结果缓存
    expect(plain).toHaveBeenCalledTimes(2);  // 未声明 → 每次重算
  });
});

// ==================== GET /v1/home/playlist-count ====================

describe("GET /v1/home/playlist-count", () => {
  it("透传每日推荐插件的 homeCount(核心不写死插件名)", async () => {
    f.dailyRecommendHomeCount.mockReturnValue(12);
    expect(await json(await get("/v1/home/playlist-count"))).toEqual({ success: true, count: 12 });
  });
});

// ==================== GET /v1/recommend/home-cards ====================

describe("GET /v1/recommend/home-cards", () => {
  const card = (pluginId: string, over: Any = {}) => ({
    pluginId, name: `卡-${pluginId}`, playlistId: `pl-${pluginId}`,
    position: 0, capabilities: ["recommendPlaylist"], showOnHome: false, ...over,
  });

  it("默认只返回 showOnHome 的卡;?all=1 返回全部", async () => {
    f.listHomeCardPlugins.mockReturnValue([
      card("a", { showOnHome: true }),
      card("b", { showOnHome: false }),
    ]);
    expect((await json(await get("/v1/recommend/home-cards"))).cards.map((c: Any) => c.pluginId)).toEqual(["a"]);
    expect((await json(await get("/v1/recommend/home-cards?all=1"))).cards.map((c: Any) => c.pluginId)).toEqual(["a", "b"]);
  });

  it("排序:位次升序,未固定(position 0)排最后,同位次按 pluginId 字典序", async () => {
    f.listHomeCardPlugins.mockReturnValue([
      card("z", { position: 0, showOnHome: true }),
      card("c", { position: 2, showOnHome: true }),
      card("b", { position: 1, showOnHome: true }),
      card("a", { position: 1, showOnHome: true }),
    ]);
    const b = await json(await get("/v1/recommend/home-cards"));
    expect(b.cards.map((c: Any) => c.pluginId)).toEqual(["a", "b", "c", "z"]);
  });

  it("歌单行存在 → 回填名称/曲目数,封面用标准逻辑 ref pl-<playlistId>", async () => {
    f.listHomeCardPlugins.mockReturnValue([card("a", { showOnHome: true, capabilities: ["recommendPlaylist", "comboPlaylist"] })]);
    f.sqlite.prepare.mockReturnValue({ get: () => ({ id: "pl-a", name: "每日推荐", song_count: 31, cover_art: "pl-pl-a.jpg" }) });
    const c = (await json(await get("/v1/recommend/home-cards"))).cards[0];
    expect(c.playlistName).toBe("每日推荐");
    expect(c.songCount).toBe(31);
    expect(c.isCombo).toBe(true);
    // 必须是标准 ref,而不是 DB 里的原始 cover_art(否则 getCoverArt 查表失败 → 无封面)
    expect(c.coverArt).toBe("pl-pl-a");
  });

  it("歌单行不存在 → 名称空、曲目 0、封面 null(卡片照常给出)", async () => {
    f.listHomeCardPlugins.mockReturnValue([card("ghost", { showOnHome: true })]);
    f.sqlite.prepare.mockReturnValue({ get: () => undefined });
    const c = (await json(await get("/v1/recommend/home-cards"))).cards[0];
    expect(c.playlistName).toBe("");
    expect(c.songCount).toBe(0);
    expect(c.coverArt).toBeNull();
    expect(c.isCombo).toBe(false);
  });
});

// ==================== POST /v1/recommend/refresh ====================

describe("POST /v1/recommend/refresh", () => {
  it("未指定 pluginId:三个目标的同步前置校验,任一能力缺失即 503", async () => {
    f.dailyApi.mockReturnValue(null);
    expect((await post("/v1/recommend/refresh", {})).status).toBe(503);
    f.dailyApi.mockReturnValue({});

    f.localApi.mockReturnValue(null);
    expect((await post("/v1/recommend/refresh", {})).status).toBe(503);
    f.localApi.mockReturnValue({ generateLocalDailyPlaylist: () => undefined });

    f.comboApi.mockReturnValue({});
    expect((await post("/v1/recommend/refresh", {})).status).toBe(503);
  });

  it("只校验被点名的 target(只刷 daily 时 local/roam 能力缺失不影响)", async () => {
    f.localApi.mockReturnValue(null);
    f.comboApi.mockReturnValue(null);
    const r = await post("/v1/recommend/refresh", { targets: ["daily"] });
    expect(r.status).toBe(202);
    expect(f.startAsyncTask).toHaveBeenCalledWith("recommend-refresh", "targets:daily", expect.anything());
  });

  it("全部能力就绪 → 202 + taskId + seedSalt,并标记活动", async () => {
    const r = await post("/v1/recommend/refresh", {});
    expect(r.status).toBe(202);
    const b = await json(r);
    expect(b.started).toBe(true);
    expect(b.taskId).toBe("task-1");
    expect(typeof b.seedSalt).toBe("number");
    expect(f.touch).toHaveBeenCalled();
    expect(f.startAsyncTask).toHaveBeenCalledWith("recommend-refresh", "targets:daily,local,roam", expect.anything());
  });

  it("任务已在跑 → 仍 202,但 started:false + alreadyRunning:true(带上已有 taskId)", async () => {
    f.startAsyncTask.mockReturnValue({ started: false, taskId: "task-running" });
    const r = await post("/v1/recommend/refresh", {});
    expect(r.status).toBe(202);
    expect(await json(r)).toMatchObject({ success: true, started: false, alreadyRunning: true, taskId: "task-running" });
  });

  it("单插件刷新:未知插件 → 404", async () => {
    f.getPlugin.mockReturnValue(undefined);
    const r = await post("/v1/recommend/refresh", { pluginId: "nope" });
    expect(r.status).toBe(404);
    expect((await json(r)).code).toBe("NOT_FOUND");
  });

  it("单插件刷新:能力不含任何可刷新类 → 400", async () => {
    f.getPlugin.mockReturnValue(cap("p1", {}, ["scrobble"]));
    const r = await post("/v1/recommend/refresh", { pluginId: "p1" });
    expect(r.status).toBe(400);
    expect((await json(r)).code).toBe("INVALID_PARAM");
  });

  it.each(["dailyPlaylist", "localPlaylist", "comboPlaylist", "recommendPlaylist", "localPlatformRecommend", "playlistCleanup"])(
    "单插件刷新:能力 %s 属于可刷新类",
    async (capability) => {
      f.getPlugin.mockReturnValue(cap("p1", { runDailyJob: () => undefined }, [capability]));
      expect((await post("/v1/recommend/refresh", { pluginId: "p1" })).status).toBe(202);
    },
  );

  it("单插件刷新:未启用(config 为 null) → 503", async () => {
    f.getPlugin.mockReturnValue(cap("p1", { runDailyJob: () => undefined }, ["dailyPlaylist"]));
    f.getPluginConfig.mockReturnValue(null);
    const r = await post("/v1/recommend/refresh", { pluginId: "p1" });
    expect(r.status).toBe(503);
    expect((await json(r)).code).toBe("UNAVAILABLE");
  });

  it("单插件刷新:插件没有 runDailyJob → 500", async () => {
    f.getPlugin.mockReturnValue(cap("p1", {}, ["dailyPlaylist"]));
    const r = await post("/v1/recommend/refresh", { pluginId: "p1" });
    expect(r.status).toBe(500);
    expect((await json(r)).code).toBe("INTERNAL");
  });

  it("单插件刷新:已在跑 → 200 alreadyRunning(不重复起任务)", async () => {
    f.getPlugin.mockReturnValue(cap("p1", { runDailyJob: () => undefined }, ["dailyPlaylist"]));
    f.runPluginJob.mockReturnValue({ started: false, alreadyRunning: true });
    const r = await post("/v1/recommend/refresh", { pluginId: "p1" });
    expect(r.status).toBe(200);
    expect(await json(r)).toMatchObject({ success: true, alreadyRunning: true, pluginId: "p1" });
  });

  it("单插件刷新:起任务失败(既未 started 也非 alreadyRunning)→ 502", async () => {
    f.getPlugin.mockReturnValue(cap("p1", { runDailyJob: () => undefined }, ["dailyPlaylist"]));
    f.runPluginJob.mockReturnValue({ started: false, alreadyRunning: false });
    const r = await post("/v1/recommend/refresh", { pluginId: "p1" });
    expect(r.status).toBe(502);
    expect((await json(r)).code).toBe("UPSTREAM_ERROR");
  });

  it("单插件刷新:成功 → 202 并透传 force / keywordOnly", async () => {
    f.getPlugin.mockReturnValue(cap("p1", { runDailyJob: () => undefined }, ["dailyPlaylist"]));
    const r = await post("/v1/recommend/refresh", { pluginId: "p1", keywordOnly: true });
    expect(r.status).toBe(202);
    expect(f.runPluginJob).toHaveBeenCalledWith("p1", "runDailyJob", { force: true, keywordOnly: true });
    expect(await json(r)).toMatchObject({ success: true, pluginId: "p1", started: true });
  });

  it("body 非法 JSON → 按空对象处理(等价全量刷新)", async () => {
    const r = await app.request("http://x/v1/recommend/refresh", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{{{",
    });
    expect(r.status).toBe(202);
  });

  it("targets 非数组 → 回落默认三目标", async () => {
    await post("/v1/recommend/refresh", { targets: "daily" });
    expect(f.startAsyncTask).toHaveBeenCalledWith("recommend-refresh", "targets:daily,local,roam", expect.anything());
  });
});


// ==================== GET /v1/local-recommend/channel ====================

describe("GET /v1/local-recommend/channel —— 频道全量歌单", () => {
  it("缺 pluginId / source → 400", async () => {
    const r1 = await get("/v1/local-recommend/channel");
    expect(r1.status).toBe(400);
    expect((await json(r1)).success).toBe(false);
    const r2 = await get("/v1/local-recommend/channel?pluginId=qq-chart");
    expect(r2.status).toBe(400);
  });

  it("插件未启用 / 无 recommendLocal → 404", async () => {
    f.getEnabledByCapability.mockReturnValue([
      cap("x-chart", {}, ["localPlatformRecommend"]),
    ]);
    const r = await get("/v1/local-recommend/channel?pluginId=x-chart&source=qq");
    expect(r.status).toBe(404);
    expect((await json(r)).success).toBe(false);
  });

  it("全量模式:传 full:true + source + 不截断 homeCount;返回对应 source 的映射 channel 与 playlistCount", async () => {
    const calls: any[] = [];
    f.getPluginConfig.mockReturnValue({ chartIds: ["1", "2", "3"], homeCount: 2 });
    f.getEnabledByCapability.mockReturnValue([
      {
        manifest: { id: "qq-chart", capabilities: ["localPlatformRecommend"] },
        impl: {
          recommendLocal: async (cfg: any) => {
            calls.push(cfg);
            return {
              channels: [
                {
                  source: "qq", name: "QQ音乐榜单", count: 3, sortOrder: 3, subtag: "每日更新",
                  playlists: [
                    { id: "pl-a", name: "榜1", coverArt: "pl-pl-a", songCount: 10, playlistCount: 4, kind: "keyword" },
                    { id: "pl-b", name: "榜2", coverArt: null, songCount: 20 },
                    { id: "pl-c", name: "榜3", coverArt: null, songCount: 30 },
                  ],
                },
                { source: "other", name: "别的", playlists: [] },
              ],
            };
          },
        },
      },
    ]);
    const r = await get("/v1/local-recommend/channel?pluginId=qq-chart&source=qq");
    expect(r.status).toBe(200);
    const b = await json(r);
    expect(b.success).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ chartIds: ["1", "2", "3"], full: true, source: "qq" });
    expect(calls[0].homeCount).toBeGreaterThan(3);
    expect(b.channel).toMatchObject({
      source: "qq", name: "QQ音乐榜单", count: 3, sortOrder: 3, subtag: "每日更新", pluginId: "qq-chart",
    });
    // 全量:3 个歌单一个不截断
    expect(b.channel.playlists.map((p: any) => p.id)).toEqual(["pl-a", "pl-b", "pl-c"]);
    expect(b.channel.playlists[0]).toMatchObject({
      id: "pl-a", name: "榜1", coverArt: "pl-pl-a", songCount: 10, imported: true, kind: "keyword", playlistCount: 4,
    });
    // 未提供 playlistCount 的歌单不落该键(契约稳定)
    expect(b.channel.playlists[1].playlistCount).toBeUndefined();
    expect(b.channel.playlists[1].kind).toBeUndefined();
  });

  it("provider 返回无该 source 频道 → success + channel:null", async () => {
    f.getEnabledByCapability.mockReturnValue([
      { manifest: { id: "qq-chart" }, impl: { recommendLocal: async () => ({ channels: [{ source: "kugou", playlists: [] }] }) } },
    ]);
    const b = await json(await get("/v1/local-recommend/channel?pluginId=qq-chart&source=qq"));
    expect(b).toEqual({ success: true, channel: null });
  });

  it("声明 TTL 的 provider:结果 TTL 内复用(第二次不再调用插件)", async () => {
    const fn = vi.fn(async () => ({ channels: [{ source: "qq", count: 1, playlists: [{ id: "p1", name: "a", songCount: 1 }] }] }));
    f.getEnabledByCapability.mockReturnValue([
      { manifest: { id: "ttl-chart", recommendCacheTtlSeconds: 120 }, impl: { recommendLocal: fn } },
    ]);
    const a = await json(await get("/v1/local-recommend/channel?pluginId=ttl-chart&source=qq"));
    const b = await json(await get("/v1/local-recommend/channel?pluginId=ttl-chart&source=qq"));
    expect(a.channel.playlists[0].id).toBe("p1");
    expect(b.channel.playlists[0].id).toBe("p1");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("provider 抛错 → 502 + success:false(不 500 裸抛)", async () => {
    f.getEnabledByCapability.mockReturnValue([
      { manifest: { id: "bad" }, impl: { recommendLocal: async () => { throw new Error("boom"); } } },
    ]);
    const r = await get("/v1/local-recommend/channel?pluginId=bad&source=qq");
    expect(r.status).toBe(502);
    expect((await json(r)).success).toBe(false);
  });

  it("/v1/local-recommend 频道附 pluginId 标识归属插件", async () => {
    f.getEnabledByCapability.mockReturnValue([
      cap("qq-chart", { recommendLocal: async () => ({ channels: [{ source: "qq", playlists: [] }] }) }),
      cap("local-random-recommend", { recommendLocal: async () => ({ channels: [{ source: "qq", sortOrder: 80, playlists: [] }] }) }),
    ]);
    const chs = (await json(await get("/v1/local-recommend"))).channels;
    const byPlugin = chs.map((c: Any) => `${c.source}:${c.pluginId}`).sort();
    expect(byPlugin).toEqual(["qq:local-random-recommend", "qq:qq-chart"]);
  });
});
