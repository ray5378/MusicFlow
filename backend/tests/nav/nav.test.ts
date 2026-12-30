// 可插拔导航 + HAOS 全局开关门控(2026-12-30):
//   /v1/nav 只下发「启用中 + 开关打开」的插件条目;用户顺序按 user_id 隔离保存;
//   开关关闭时 /v1/haos/* 一律 403 HAOS_DISABLED;恢复默认配置后开关回到默认关闭。
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import { db, initDatabase, sqlite } from "../../src/db/index.js";
import { users } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { authMiddleware } from "../../src/middleware/auth.js";
import { apiRoutes } from "../../src/routes/api/index.js";
import { registerBuiltinPlugins } from "../../src/plugins/builtins.js";
import { invalidatePluginCatalog } from "../../src/plugins/registry.js";
import { generateToken } from "../../src/utils/auth.js";
import { HAOS_ENABLED_CONFIG_KEY, HAOS_PLUGIN_ID } from "../../src/services/plugin/core/haos.js";
import { isHaosEnabled } from "../../src/services/haos/enabled.js";

const app = new Hono();
app.use("/rest/api/*", authMiddleware);
app.route("/rest/api", apiRoutes);

const ADMIN_ID = "u-nav-admin";
const USER_ID = "u-nav-user";

function seedUsers() {
  const existing = db.select().from(users).where(eq(users.id, ADMIN_ID)).get();
  if (!existing) {
    db.insert(users).values({
      id: ADMIN_ID, username: "navadmin", password: md5("x"), salt: "s", subsonicSalt: "ss",
      isAdmin: 1, isActive: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }).run();
  }
  const existingUser = db.select().from(users).where(eq(users.id, USER_ID)).get();
  if (!existingUser) {
    db.insert(users).values({
      id: USER_ID, username: "navuser", password: md5("x"), salt: "s", subsonicSalt: "ss",
      isAdmin: 0, isActive: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }).run();
  }
}

const adminToken = () => generateToken(ADMIN_ID, "navadmin", true);
const userToken = () => generateToken(USER_ID, "navuser", false);
const authHeaders = (token: string) => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });

async function setHaosConfig(cfg: Record<string, any> | null) {
  const raw = cfg === null ? "{}" : JSON.stringify(cfg);
  sqlite.prepare("UPDATE plugins SET config = ?, enabled = 1 WHERE name = ?").run(raw, HAOS_PLUGIN_ID);
  invalidatePluginCatalog();
}

async function getNav(token: string) {
  const res = await app.request("/rest/api/v1/nav", { headers: { Authorization: `Bearer ${token}` } });
  return { status: res.status, body: (await res.json()) as any };
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  registerBuiltinPlugins();
  seedUsers();
});

beforeEach(() => {
  sqlite.prepare("DELETE FROM user_nav_order").run();
  setHaosConfig({});
});

describe("HAOS 全局开关门控", () => {
  it("默认关闭:isHaosEnabled()=false,/v1/nav 不出现 HAOS 条目,/v1/haos/status 返回 403 HAOS_DISABLED", async () => {
    expect(isHaosEnabled()).toBe(false);
    const nav = await getNav(userToken());
    expect(nav.status).toBe(200);
    expect(nav.body.entries).toEqual([]);
    const res = await app.request("/rest/api/v1/haos/status", { headers: { Authorization: `Bearer ${userToken()}` } });
    expect(res.status).toBe(403);
    const body = (await res.json()) as any;
    expect(body.success).toBe(false);
    expect(body.code).toBe("HAOS_DISABLED");
  });

  it("打开开关:isHaosEnabled()=true,/v1/nav 下发 HAOS 条目(标题/图标/路由来自 manifest),/v1/haos/status 放行", async () => {
    setHaosConfig({ [HAOS_ENABLED_CONFIG_KEY]: true });
    expect(isHaosEnabled()).toBe(true);
    const nav = await getNav(userToken());
    expect(nav.status).toBe(200);
    expect(nav.body.entries).toEqual([
      { id: HAOS_PLUGIN_ID, path: "/haos", icon: "HomeAssistant", title: "HAOS", titleEn: "HAOS", order: 150 },
    ]);
    const res = await app.request("/rest/api/v1/haos/status", { headers: { Authorization: `Bearer ${userToken()}` } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.success).toBe(true);
  });

  it("开关关闭后接口立即恢复 403,条目消失", async () => {
    setHaosConfig({ [HAOS_ENABLED_CONFIG_KEY]: true });
    expect((await getNav(userToken())).body.entries.length).toBe(1);
    setHaosConfig({ [HAOS_ENABLED_CONFIG_KEY]: false });
    expect((await getNav(userToken())).body.entries).toEqual([]);
    const res = await app.request("/rest/api/v1/haos/status", { headers: { Authorization: `Bearer ${userToken()}` } });
    expect(res.status).toBe(403);
  });

  it("管理端恢复默认配置后开关回到默认关闭(nav 条目消失)", async () => {
    setHaosConfig({ [HAOS_ENABLED_CONFIG_KEY]: true });
    expect((await getNav(userToken())).body.entries.length).toBe(1);
    const res = await app.request(`/rest/api/v1/plugins/${HAOS_PLUGIN_ID}/reset-config`, {
      method: "PUT",
      headers: authHeaders(adminToken()),
      body: "{}",
    });
    expect(res.status).toBe(200);
    expect(isHaosEnabled()).toBe(false);
    expect((await getNav(userToken())).body.entries).toEqual([]);
  });

  it("未登录访问 /v1/nav 返回 401", async () => {
    const res = await app.request("/rest/api/v1/nav");
    expect(res.status).toBe(401);
  });
});

describe("用户导航顺序(user_nav_order)", () => {
  it("按用户隔离保存与读取;空数组=恢复默认(删除记录)", async () => {
    const put = (token: string, body: any) =>
      app.request("/rest/api/v1/nav/order", { method: "PUT", headers: authHeaders(token), body: JSON.stringify(body) });

    let res = await put(userToken(), { order: ["settings", "songs", "home"] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).order).toEqual(["settings", "songs", "home"]);

    // 本人读回顺序
    expect((await getNav(userToken())).body.order).toEqual(["settings", "songs", "home"]);
    // 其他用户不受影响
    expect((await getNav(adminToken())).body.order).toEqual([]);

    // 重复 id 去重
    res = await put(userToken(), { order: ["home", "home", "songs"] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).order).toEqual(["home", "songs"]);

    // 空数组 → 恢复默认
    res = await put(userToken(), { order: [] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).order).toEqual([]);
    expect((await getNav(userToken())).body.order).toEqual([]);
    const row = sqlite.prepare("SELECT COUNT(*) AS n FROM user_nav_order WHERE user_id = ?").get(USER_ID) as any;
    expect(row.n).toBe(0);
  });

  it("非法载荷被 400 拒绝且不落库", async () => {
    const put = (body: any) =>
      app.request("/rest/api/v1/nav/order", { method: "PUT", headers: authHeaders(userToken()), body: JSON.stringify(body) });
    expect((await put({ order: "home" })).status).toBe(400);
    expect((await put({ order: [1, 2] })).status).toBe(400);
    expect((await put({ order: ["ok", ""] })).status).toBe(400);
    expect((await put({ order: Array.from({ length: 201 }, (_, i) => `x${i}`) })).status).toBe(400);
    expect((await getNav(userToken())).body.order).toEqual([]);
  });
});
