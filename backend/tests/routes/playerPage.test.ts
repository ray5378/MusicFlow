// 播放器页统一接口契约测试(§20.2 B7 / §20.6.4)。
//
// 直打真实路由 + 真实 DB:锁住「模块清单形状」「未知模块/选项 404」「扫描权限」。
// 行数据依赖真实播放端状态,这里只断言 DTO 形状与稳定字段,不依赖具体设备。
import "../plugins/_env.js";
import { describe, it, expect, beforeAll } from "vitest";
import { Hono } from "hono";
import md5 from "md5";

import { db, initDatabase, encryptPassword } from "../../src/db/index.js";
import { users } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { authMiddleware } from "../../src/middleware/auth.js";
import { apiRoutes } from "../../src/routes/api/index.js";

const app = new Hono();
app.use("/rest/api/*", authMiddleware);
app.route("/rest/api", apiRoutes);

const PLAIN = "hunter2";
const SALT = "clientsalt123";
const authQS = (u = "alice") => `u=${u}&t=${md5(PLAIN + SALT)}&s=${SALT}`;

async function call(method: string, path: string, user = "alice", body?: unknown) {
  const url = `/rest/api${path}${path.includes("?") ? "&" : "?"}${authQS(user)}`;
  const res = await app.request(url, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: res.status, body: parsed };
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  if (!db.select().from(users).where(eq(users.username, "alice")).get()) {
    db.insert(users).values({
      id: "u1", username: "alice", password: "", salt: "salt", subsonicSalt: "subsalt",
      passEnc: encryptPassword(PLAIN), isAdmin: 1, isActive: 1, email: "a@b.c",
    }).run();
  }
  // 无任何授权的普通用户:用于扫描权限断言(不会真的触发扫描)。
  if (!db.select().from(users).where(eq(users.username, "bob")).get()) {
    db.insert(users).values({
      id: "u2", username: "bob", password: "", salt: "salt2", subsonicSalt: "subsalt2",
      passEnc: encryptPassword(PLAIN), isAdmin: 0, isActive: 1, email: "b@b.c",
    }).run();
  }
});

describe("GET /v1/player-page/modules", () => {
  it("返回插件声明的模块:带 pluginId/rowsUrl、按 order 升序、客户端与群组都在", async () => {
    const r = await call("GET", "/v1/player-page/modules");
    expect(r.status).toBe(200);
    const mods = r.body.modules as any[];
    expect(Array.isArray(mods)).toBe(true);
    expect(mods.map((m) => m.id)).toContain("local");
    expect(mods.map((m) => m.id)).toContain("group");
    for (const m of mods) {
      expect(typeof m.pluginId).toBe("string");
      expect(typeof m.rowsUrl).toBe("string");
      expect(m.rowsUrl.startsWith("/v1/player-page/modules/")).toBe(true);
    }
    const orders = mods.map((m) => m.order);
    expect([...orders].sort((a, b) => a - b)).toEqual(orders);
  });

  it("未知模块的行 → 404(不泄露是否存在)", async () => {
    const r = await call("GET", "/v1/player-page/modules/does-not-exist/rows");
    expect(r.status).toBe(404);
  });

  it("未知动态选项 → 404", async () => {
    const r = await call("GET", "/v1/player-page/options/does-not-exist");
    expect(r.status).toBe(404);
  });

  it("群组成员候选 options 由插件认领(数组)", async () => {
    const r = await call("GET", "/v1/player-page/options/group-members");
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body.options)).toBe(true);
  });

  it("扫描需要 renderer.use:无授权用户 403", async () => {
    const r = await call("POST", "/v1/player-page/scan", "bob");
    expect(r.status).toBe(403);
  });
});

describe("播放器页手动排序偏好", () => {
  it("按用户保存分区顺序与分区内设备顺序,读回一致", async () => {
    const layout = {
      modules: ["group", "local", "dlna", "airplay", "sendspin"],
      rows: { local: ["local:b", "local:a"], group: ["g2", "g1"] },
    };
    const put = await call("PUT", "/v1/player-prefs/player-page-order", "alice", { layout });
    expect(put.status).toBe(200);
    expect(put.body.layout).toEqual(layout);

    const get = await call("GET", "/v1/player-prefs/player-page-order", "alice");
    expect(get.status).toBe(200);
    expect(get.body.layout).toEqual(layout);
  });

  it("脏数据被清洗:去重 / 去空 / 非字符串忽略,不报错", async () => {
    const put = await call("PUT", "/v1/player-prefs/player-page-order", "alice", {
      layout: { modules: ["group", "group", "", 3, "local"], rows: { local: ["a", "a", null, "b"], "": ["x"] } },
    });
    expect(put.status).toBe(200);
    expect(put.body.layout.modules).toEqual(["group", "local"]);
    expect(put.body.layout.rows).toEqual({ local: ["a", "b"] });
  });

  it("布局非法(request 里没有 layout 对象) → 400", async () => {
    const r = await call("PUT", "/v1/player-prefs/player-page-order", "alice", { layout: "nope" });
    expect(r.status).toBe(400);
  });

  it("无 renderer.use 的普通用户读写均 403", async () => {
    const g = await call("GET", "/v1/player-prefs/player-page-order", "bob");
    expect(g.status).toBe(403);
    const p = await call("PUT", "/v1/player-prefs/player-page-order", "bob", { layout: { modules: ["local"] } });
    expect(p.status).toBe(403);
  });
});
