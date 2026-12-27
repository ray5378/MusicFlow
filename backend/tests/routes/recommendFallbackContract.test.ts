// MUST be the first import:隔离 DATA_DIR 后再加载后端模块。
import "../plugins/_env.js";

// recommend 域「插件返回值兜底」契约测试 —— src/routes/api/recommend.ts。
//
// 与 tests/routes/recommendRoutesContract.test.ts 的分工:那份锁定 /v1/local-recommend 与
// 手动刷新入口的主干契约;这一份锁定**插件返回脏数据时的兜底**,也就是路由里那几十个
// `x || ""` / `Array.isArray(...) ? ... : []` 的缺省分支 —— 它们此前一个都没被执行过
// (行覆盖 100% 但分支覆盖 82%)。
//
// 为什么这些分支必须钉住:推荐链路的输入**全部来自第三方插件**(go-music-dl / 各榜单
// 插件),它们返回的 channels / playlists / source / name 缺字段、类型写错是常态。
// 核心一旦在这里 `ch.name.trim()` 或 `for (const pl of ch.playlists)` 就会把
// **整个首页推荐整单 500**(不是少一个频道),因为 local-recommend 聚合只 catch 插件
// 调用本身、不 catch 字段映射。前端表现是「首页一片空白」,后端只有一行 TypeError。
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
  // 首页固定卡要查歌单行;换成可控的假 sqlite(本文件不测 home-cards)。
  // run 供聚合缓存 write-through 落 settings 表(无状态 → 等价于落库失败被吞掉)。
  sqlite: { prepare: vi.fn(() => ({ get: () => undefined as any, run: () => undefined as any })) },
}));

vi.mock("../../src/routes/api/shared.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const { overrides } = await import("./_sharedFakes.js");
  return { ...actual, ...overrides, ...f };
});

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
  manifest: { id, capabilities },
  impl,
});

beforeEach(() => {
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
  f.touch.mockReset();
  f.sqlite.prepare.mockReset().mockReturnValue({ get: () => undefined, run: () => undefined });
});

// ==================== GET /v1/local-recommend ====================

describe("GET /v1/local-recommend —— 提供方返回值兜底", () => {
  it("提供方没有配置行 → 按空配置调用,不 500", async () => {
    f.getPluginConfig.mockReturnValue(null);
    f.getEnabledByCapability.mockReturnValue([
      cap("local-random", {
        recommendLocal: async () => ({ channels: [{ source: "local", playlists: [] }] }),
      }),
    ]);

    const r = await get("/v1/local-recommend");
    expect(r.status).toBe(200);
    expect((await json(r)).channels[0]).toMatchObject({ source: "local", name: "local", sortOrder: 99 });
  });

  it("channels / playlists 非数组 → 该提供方不产出频道", async () => {
    f.getEnabledByCapability.mockReturnValue([
      cap("a", { recommendLocal: async () => null }),
      cap("b", { recommendLocal: async () => ({ channels: "nope" }) }),
      cap("c", { recommendLocal: async () => ({ channels: [{ source: "s", playlists: 42 }] }) }),
    ]);

    const b = await json(await get("/v1/local-recommend"));
    // c 的频道会被产出,但 playlists 兜底成空数组
    expect(b.channels).toHaveLength(1);
    expect(b.channels[0].playlists).toEqual([]);
  });

  it("频道缺 source / name → 兜底空串;歌单缺字段 → 空串 / null / 0,imported 恒 true", async () => {
    f.getEnabledByCapability.mockReturnValue([
      cap("x", { recommendLocal: async () => ({ channels: [{ playlists: [{}] }] }) }),
    ]);

    const ch = (await json(await get("/v1/local-recommend"))).channels[0];
    expect(ch.source).toBe("");
    expect(ch.name).toBe("");
    expect(ch.count).toBe(0);
    expect(ch.subtag).toBeUndefined();
    expect(ch.tagline).toBeUndefined();
    // 本地歌单:一律 imported=true(它本来就在本地库里)
    expect(ch.playlists[0]).toEqual({ id: "", name: "", coverArt: null, songCount: 0, imported: true });
  });

  it("提供方抛非 Error → 只吞自己,其它提供方照常出频道", async () => {
    f.getEnabledByCapability.mockReturnValue([
      cap("bad", { recommendLocal: async () => { throw { msg: "炸了" }; } }),
      cap("good", { recommendLocal: async () => ({ channels: [{ source: "ok", playlists: [] }] }) }),
    ]);

    const r = await get("/v1/local-recommend");
    expect(r.status).toBe(200);
    expect((await json(r)).channels.map((c: Any) => c.source)).toEqual(["ok"]);
  });

  it("sortOrder 非数字 → 视为 99(本地分区顺序不得因插件写错而抖动)", async () => {
    f.getEnabledByCapability.mockReturnValue([
      cap("a", { recommendLocal: async () => ({ channels: [{ source: "fixed", sortOrder: 0, playlists: [] }] }) }),
      cap("b", { recommendLocal: async () => ({ channels: [{ source: "str", sortOrder: "5", playlists: [] }] }) }),
    ]);

    expect((await json(await get("/v1/local-recommend"))).channels.map((c: Any) => c.source)).toEqual(["fixed", "str"]);
  });
});

// ==================== POST /v1/recommend/refresh ====================

describe("POST /v1/recommend/refresh —— manifest 形状兜底", () => {
  it("manifest 完全没有 capabilities 字段 → 视为不可刷新 → 400(不 500、不 500 地崩在 includes 上)", async () => {
    // 契约:老插件 / 手写的 manifest 可能不声明 capabilities。`|| []` 必须兜住,
    // 否则 `caps.includes` 抛 TypeError,刷新按钮变成 500 白屏。
    f.getPlugin.mockReturnValue({ manifest: { id: "legacy" }, impl: { runDailyJob: () => undefined } });

    const r = await post("/v1/recommend/refresh", { pluginId: "legacy" });
    expect(r.status).toBe(400);
    expect((await json(r)).code).toBe("INVALID_PARAM");
    expect(f.runPluginJob).not.toHaveBeenCalled();
  });
});
