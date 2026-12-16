// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import { db, sqlite, initDatabase, encryptPassword } from "../../src/db/index.js";
import { users, plugins, playlists } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { authMiddleware } from "../../src/middleware/auth.js";
import { apiRoutes, clearRecommendCache } from "../../src/routes/api/index.js";
import { __resetRecommendRefreshStateForTest } from "../../src/routes/api/recommend.js";
import { registerPlugin, unregisterPlugin } from "../../src/plugins/registry.js";

// 能力路由测试:GET /rest/api/v1/recommend 经 capability("recommend") 查插件、
// 透传 channels、补全远程封面 URL、标注 imported、5min 缓存。核心不写死插件名。
const app = new Hono();
app.use("/rest/api/*", authMiddleware);
app.route("/rest/api", apiRoutes);

const PLAIN = "hunter2";
const CLIENT_SALT = "clientsalt123";
const authQS = () => `u=alice&t=${md5(PLAIN + CLIENT_SALT)}&s=${CLIENT_SALT}`;

const FAKE_ID = "fake-recommend";
const fakeManifest = {
  id: FAKE_ID,
  name: "Fake Recommend",
  version: "1.0.0",
  type: "source",
  description: "test only",
  capabilities: ["recommend"],
  recommendPrefix: "gmdl://", // 声明推荐歌单 sourceUrl 前缀,使 findRecommendPlaylist 能匹配已入库歌单
  platforms: ["netease", "qq"],
  configSchema: [
    { key: "baseUrl", label: "服务地址", type: "url", required: true },
    { key: "homeCount", label: "平台首页每平台歌单数", type: "number" },
  ],
};

let fakeCalls = 0;
const fakeImpl = {
  manifest: fakeManifest,
  async recommend(_config: any) {
    fakeCalls++;
    return {
      channels: [
        {
          source: "netease",
          name: "网易云",
          count: 2,
          playlists: [
            { id: "pl-1", source: "netease", name: "歌单一", creator: "a", cover: "/cover/1.jpg", trackCount: "100", link: "/music/playlist?source=netease&id=pl-1" },
            { id: "pl-2", source: "netease", name: "歌单二", creator: "b", cover: "http://cdn.example.com/2.jpg", trackCount: "50", link: "" },
          ],
        },
      ],
    };
  },
};

function seedUser() {
  if (db.select().from(users).where(eq(users.username, "alice")).get()) return;
  db.insert(users).values({ id: "u1", username: "alice", password: "", salt: "salt", subsonicSalt: "subsalt", passEnc: encryptPassword(PLAIN), isAdmin: 1, isActive: 1, email: "a@b.c" }).run();
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  seedUser();
});

beforeEach(() => {
  fakeCalls = 0;
  clearRecommendCache(); // 路由缓存跨用例残留会导致后续用例命中旧数据
  // 聚合缓存 write-through 的 settings 行跨用例残留会被 DB 回灌命中 → 必须一并清
  sqlite.prepare("DELETE FROM settings WHERE key LIKE 'recommend.aggCache.%'").run();
  __resetRecommendRefreshStateForTest(); // 清失败退避/在途刷新表,用例间隔离
  db.delete(plugins).where(eq(plugins.name, FAKE_ID)).run();
  unregisterPlugin(FAKE_ID);
  registerPlugin(fakeManifest as any, fakeImpl as any);
});

async function getRecommend() {
  const res = await app.request(`/rest/api/v1/recommend?${authQS()}`);
  return { res, body: await res.json().catch(() => null) };
}

/** 让后台首拉(纯微任务链)跑完:setTimeout 宏任务前微任务队列必清空。 */
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("GET /rest/api/v1/recommend (capability-driven)", () => {
  it("returns empty channels when no enabled recommend plugin", async () => {
    unregisterPlugin(FAKE_ID);
    const { body } = await getRecommend();
    expect(body.success).toBe(true);
    expect(body.channels).toEqual([]);
    expect(body.providerId).toBe("");
  });

  it("resolves the enabled recommend plugin and returns its channels", async () => {
    db.insert(plugins).values({ name: FAKE_ID, enabled: 1, config: JSON.stringify({ baseUrl: "http://gmdl:8080", homeCount: 3 }) }).run();
    // 已入库本地歌单(与插件返回的 pl-1 通过 sourceUrl 前缀匹配),songCount 即数据库中真实数量
    db.insert(playlists).values({ id: "local-pl-1", name: "歌单一", ownerId: "u1", sourceUrl: "gmdl://pl-1", songCount: 58 }).run();
    const first = await getRecommend();
    expect(first.body).toMatchObject({ success: true, pending: true, channels: [] }); // 冷启动
    await settle(); // 后台首拉写缓存
    const { body } = await getRecommend();
    expect(body.success).toBe(true);
    expect(body.providerId).toBe(FAKE_ID);
    expect(body.channels).toHaveLength(1);
    const pl = body.channels[0].playlists;
    expect(pl).toHaveLength(2);
    // 相对封面路径用插件 baseUrl 补全为完整 URL
    expect(pl[0].cover).toBe("http://gmdl:8080/cover/1.jpg");
    // 绝对 URL 原样透传
    expect(pl[1].cover).toBe("http://cdn.example.com/2.jpg");
    // 已入库歌单:imported=true,曲目数量取本地库真实 songCount
    expect(pl[0].imported).toBe(true);
    expect(pl[0].trackCount).toBe("58");
    // 未入库歌单:不取插件 trackCount(无本地候补)
    expect(pl[1].imported).toBe(false);
    expect(pl[1].trackCount).toBe("");
  });

  it("fallback: matches an imported playlist via externalId + platform when sourceUrl does not match", async () => {
    db.insert(plugins).values({ name: FAKE_ID, enabled: 1, config: JSON.stringify({ baseUrl: "http://gmdl:8080" }) }).run();
    // sourceUrl 不是 "gmdl://94123"(故意错开),迫使走 externalId+平台 命中
    db.insert(playlists).values({ id: "local-ext", name: "外部歌单", ownerId: "u1", sourceUrl: "http://import/94123", externalId: "94123", sourcePlatform: "netease", songCount: 77 }).run();
    const custom = {
      manifest: fakeManifest,
      async recommend() {
        return {
          channels: [{ source: "netease", name: "网易云", count: 1, playlists: [
            { id: "94123", source: "netease", name: "外部歌单", creator: "a", cover: "", trackCount: "999", link: "" },
          ] }],
        };
      },
    };
    unregisterPlugin(FAKE_ID);
    registerPlugin(fakeManifest as any, custom as any);
    const first = await getRecommend();
    expect(first.body?.pending).toBe(true); // 冷启动
    await settle();
    const { body } = await getRecommend();
    const pl = body.channels[0].playlists[0];
    expect(pl.imported).toBe(true);
    expect(pl.trackCount).toBe("77"); // 取本地库真实数量,而非插件 trackCount
  });

  it("fallback: matches an imported playlist by name + platform when no platform id is alignable", async () => {
    db.insert(plugins).values({ name: FAKE_ID, enabled: 1, config: JSON.stringify({ baseUrl: "http://gmdl:8080" }) }).run();
    // URL/搜索导入:sourceUrl 为整份 URL、externalId 为 URL,无法按 id 对齐,仅剩歌名
    db.insert(playlists).values({ id: "local-nm", name: "深夜民谣电台", ownerId: "u1", sourceUrl: "http://import/y.d.f.3", externalId: "http://import/y.d.f.3", sourcePlatform: "netease", songCount: 33 }).run();
    const custom = {
      manifest: fakeManifest,
      async recommend() {
        return {
          channels: [{ source: "netease", name: "网易云", count: 1, playlists: [
            { id: "y.d.f.3", source: "netease", name: "深夜民谣电台", creator: "a", cover: "", trackCount: "999", link: "" },
          ] }],
        };
      },
    };
    unregisterPlugin(FAKE_ID);
    registerPlugin(fakeManifest as any, custom as any);
    const first = await getRecommend();
    expect(first.body?.pending).toBe(true); // 冷启动
    await settle();
    const { body } = await getRecommend();
    const pl = body.channels[0].playlists[0];
    expect(pl.imported).toBe(true);
    expect(pl.trackCount).toBe("33");
  });

  it("caches the result for 5min (second call does not hit the plugin again)", async () => {
    db.insert(plugins).values({ name: FAKE_ID, enabled: 1, config: JSON.stringify({ baseUrl: "http://gmdl:8080" }) }).run();
    const first = await getRecommend();
    expect(first.body?.pending).toBe(true); // 冷启动:先回 pending,后台首拉
    await settle();
    expect(fakeCalls).toBe(1);
    const { body } = await getRecommend();
    expect(fakeCalls).toBe(1); // cache hit
    expect(body.channels).toHaveLength(1);
  });

  it("degrades to empty channels when the plugin throws", async () => {
    db.insert(plugins).values({ name: FAKE_ID, enabled: 1, config: "{}" }).run();
    const throwing = { manifest: fakeManifest, async recommend() { throw new Error("boom"); } };
    unregisterPlugin(FAKE_ID);
    registerPlugin(fakeManifest as any, throwing as any);
    // 冷启动:不阻塞,立即 pending 空频道(错误不再回传 error 字段,只记日志 + 60s 退避)
    const first = await getRecommend();
    expect(first.body).toMatchObject({ success: true, channels: [], providerId: FAKE_ID, pending: true });
    await settle(); // 后台首拉失败 → 记入退避表
    const { body } = await getRecommend();
    expect(body.success).toBe(true);
    expect(body.channels).toEqual([]);
    expect(body.pending).toBe(true); // 退避内重试仍是 pending 空频道
    expect(body.error).toBeUndefined();
  });

  it("manifest.recommendDisabledWhen 命中:同步返回 disabled 空频道,不调插件、不返回 pending", async () => {
    const manifestOff = {
      ...fakeManifest,
      recommendDisabledWhen: { key: "recommendPlatforms", values: ["__off__"] },
    };
    db.insert(plugins).values({
      name: FAKE_ID,
      enabled: 1,
      config: JSON.stringify({ baseUrl: "http://gmdl:8080", recommendPlatforms: ["__off__"] }),
    }).run();
    const disabledImpl = {
      manifest: manifestOff,
      async recommend() {
        fakeCalls++;
        return { channels: [] };
      },
    };
    unregisterPlugin(FAKE_ID);
    registerPlugin(manifestOff as any, disabledImpl as any);
    const first = await getRecommend();
    expect(first.res.status).toBe(200);
    expect(first.body).toEqual({ success: true, channels: [], providerId: FAKE_ID, disabled: true });
    expect(first.body.pending).toBeUndefined();
    expect(fakeCalls).toBe(0); // 命中配置声明:连沙箱 recommend() 都不调用
    await settle(); // 后台刷新确认关闭并写入 disabled 缓存
    // 第二次命中 disabled 缓存,仍为稳态 disabled
    const second = await getRecommend();
    expect(second.body).toEqual({ success: true, channels: [], providerId: FAKE_ID, disabled: true });
    expect(fakeCalls).toBe(0);
  });

  it("主插件关闭首页推荐 + recommendPlaylist 插件无实际 recommend 实现(门面返回 undefined):仍判定 disabled", async () => {
    const manifestOff = {
      ...fakeManifest,
      recommendDisabledWhen: { key: "recommendPlatforms", values: ["__off__"] },
    };
    db.insert(plugins).values({
      name: FAKE_ID,
      enabled: 1,
      config: JSON.stringify({ baseUrl: "http://gmdl:8080", recommendPlatforms: ["__off__"] }),
    }).run();
    const disabledImpl = { manifest: manifestOff, async recommend() { fakeCalls++; return { channels: [] }; } };
    unregisterPlugin(FAKE_ID);
    registerPlugin(manifestOff as any, disabledImpl as any);
    // 模拟懒加载门面:capability 有 recommendPlaylist 但插件脚本未实现 recommend()
    const phantomManifest = { ...fakeManifest, id: "phantom-rec-list", capabilities: ["recommendPlaylist"] };
    registerPlugin(phantomManifest as any, { async recommend() { return undefined; } } as any);
    try {
      const first = await getRecommend();
      expect(first.body).toMatchObject({ success: true, channels: [], providerId: FAKE_ID, disabled: true });
      await settle();
      const second = await getRecommend();
      expect(second.body).toEqual({ success: true, channels: [], providerId: FAKE_ID, disabled: true });
      expect(fakeCalls).toBe(0);
    } finally {
      unregisterPlugin("phantom-rec-list");
    }
  });

  it("清缓存(插件配置变更)后重新开启首页推荐:恢复拉取并返回频道", async () => {
    const manifestOff = {
      ...fakeManifest,
      recommendDisabledWhen: { key: "recommendPlatforms", values: ["__off__"] },
    };
    db.insert(plugins).values({
      name: FAKE_ID,
      enabled: 1,
      config: JSON.stringify({ baseUrl: "http://gmdl:8080", recommendPlatforms: ["__off__"] }),
    }).run();
    const impl = {
      manifest: manifestOff,
      async recommend(_cfg: any) {
        fakeCalls++;
        return { channels: [{ source: "netease", name: "网易云", count: 1, playlists: [] }] };
      },
    };
    unregisterPlugin(FAKE_ID);
    registerPlugin(manifestOff as any, impl as any);
    expect((await getRecommend()).body).toMatchObject({ disabled: true, channels: [] });
    // 模拟 PUT /v1/plugins/:id 保存配置:重新开启 + 清缓存
    db.update(plugins).set({ config: JSON.stringify({ baseUrl: "http://gmdl:8080", recommendPlatforms: ["netease"] }) })
      .where(eq(plugins.name, FAKE_ID)).run();
    clearRecommendCache();
    const first = await getRecommend();
    expect(first.body.pending).toBe(true); // 重新启用后走冷启动
    await settle();
    const second = await getRecommend();
    expect(second.body.disabled).toBeUndefined();
    expect(second.body.channels).toHaveLength(1);
    expect(fakeCalls).toBe(1);
  });

  it("插件运行时返回 disabled:true:后台落 disabled 缓存,后续返回 disabled 且无 pending/退避", async () => {
    db.insert(plugins).values({ name: FAKE_ID, enabled: 1, config: "{}" }).run();
    const runtimeOff = {
      manifest: fakeManifest,
      async recommend() {
        fakeCalls++;
        return { channels: [], disabled: true };
      },
    };
    unregisterPlugin(FAKE_ID);
    registerPlugin(fakeManifest as any, runtimeOff as any);
    const first = await getRecommend();
    expect(first.body.pending).toBe(true); // manifest 未声明规则:冷启动首拉先 pending
    await settle();
    const second = await getRecommend();
    expect(second.body).toEqual({ success: true, channels: [], providerId: FAKE_ID, disabled: true });
    expect(fakeCalls).toBe(1);
  });
});
