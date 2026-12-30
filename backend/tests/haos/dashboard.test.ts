// HAOS 仪表板存储/校验/并发 + 按用户隔离路由 + 动作接口集成测试。
import "../plugins/_env.js";
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { v4 as uuidv4 } from "uuid";
import { db, initDatabase, encryptPassword, sqlite } from "../../src/db/index.js";
import { users, userPermissions } from "../../src/db/schema.js";
import { authMiddleware } from "../../src/middleware/auth.js";
import { apiRoutes } from "../../src/routes/api/index.js";
import { generateToken } from "../../src/utils/auth.js";
import { invalidateAccessCaches, PERM, PERMISSION_CATALOG } from "../../src/services/access.js";
import {
  clearHaosDashboardForTest,
  getHaosDashboard,
  HaosDashboardConflictError,
  HaosDashboardValidationError,
  saveHaosDashboard,
  validateHaosDashboard,
} from "../../src/services/haos/dashboard.js";
import { stopHaosRuntime } from "../../src/services/haos/runtime.js";
import { __setHaosTestClientFactory, getOrCreateHaosSession } from "../../src/services/haos/session.js";

const app = new Hono();
app.use("/rest/api/*", authMiddleware);
app.route("/rest/api", apiRoutes);

function seedUser(over: Record<string, unknown> = {}) {
  const id = uuidv4();
  db.insert(users).values({
    id,
    username: `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    password: "",
    salt: "salt",
    subsonicSalt: "subsalt",
    passEnc: encryptPassword("pw"),
    isAdmin: 0,
    isActive: 1,
    email: "",
    ...over,
  }).run();
  return id;
}

function headersFor(uid: string) {
  const token = generateToken(uid, "tester", false);
  return { Authorization: `Bearer ${token}`, "content-type": "application/json" };
}

const validDashboard = {
  views: [
    {
      id: "v_1",
      title: "总览",
      cards: [
        { id: "c_tile", type: "tile", title: "客厅灯", icon: "mdi:lightbulb", entities: ["light.living_room"], rows: { "light.living_room": { name: "主灯", icon: "mdi:ceiling-light" } } },
        { id: "c_list", type: "entities", title: "开关", entities: ["switch.a", "switch.b"], rows: {} },
        { id: "c_head", type: "heading", title: "客厅" },
        { id: "c_btn", type: "button", entities: ["scene.movie"] },
        { id: "c_cam", type: "camera", entities: ["camera.front"] },
      ],
    },
  ],
  entityOverrides: { "light.living_room": { name: "客厅主灯", icon: "mdi:ceiling-light" } },
};

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
});

beforeEach(() => {
  invalidateAccessCaches();
  db.delete(userPermissions).run();
  db.delete(users).run();
  clearHaosDashboardForTest();
  sqlite.prepare("DELETE FROM haos_user_config").run();
  stopHaosRuntime();
  __setHaosTestClientFactory(() => ({ callService: async () => ({}), start: () => {}, stop: () => {}, getCameraStreamUrl: async () => "" }));
});

afterEach(() => {
  stopHaosRuntime();
  __setHaosTestClientFactory(null);
});

describe("HAOS 权限目录", () => {
  it("已废弃 haos.use / haos.manage,所有登录用户无需授权", () => {
    expect(PERMISSION_CATALOG.some((p) => p.key === "haos.use" || p.key === "haos.manage")).toBe(false);
    expect((PERM as Record<string, unknown>).HAOS_USE).toBeUndefined();
    expect((PERM as Record<string, unknown>).HAOS_MANAGE).toBeUndefined();
  });
});

describe("validateHaosDashboard", () => {
  it("接受合法仪表板", () => {
    expect(validateHaosDashboard(validDashboard)).toBeNull();
  });

  it("拒绝非法结构/边界/未知字段/非法图标", () => {
    expect(validateHaosDashboard(null)).toMatch(/必须是对象/);
    expect(validateHaosDashboard({ views: "x" })).toMatch(/views 必须是数组/);
    expect(validateHaosDashboard({ views: [], extra: 1 })).toMatch(/未知字段/);
    const withCard = (card: any, viewExtra: any = {}) => ({ views: [{ id: "v", title: "", cards: [card], ...viewExtra }] });
    expect(validateHaosDashboard(withCard({ id: "c", type: "nope" }))).toMatch(/type/);
    // 自由网格已删除(D49):x/y/w/h 不再接受(旧前端字段/旧数据写入被拒)
    expect(validateHaosDashboard(withCard({ id: "c", type: "heading", x: 0, y: 0, w: 1, h: 1 }))).toMatch(/未知字段/);
    expect(validateHaosDashboard(withCard({ id: "c", type: "tile", entities: ["light.a"], w: 1 }))).toMatch(/未知字段/);
    expect(validateHaosDashboard(withCard({ id: "c", type: "heading", icon: "home" }))).toMatch(/mdi:/);
    expect(validateHaosDashboard(withCard({ id: "c", type: "tile", entities: [] }))).toMatch(/1 个实体/);
    expect(validateHaosDashboard(withCard({ id: "c", type: "tile", entities: ["light.a", "light.b"] }))).toMatch(/1 个实体/);
    expect(validateHaosDashboard(withCard({ id: "c", type: "entities", entities: ["bad id"] }))).toMatch(/entity_id/);
    expect(validateHaosDashboard(withCard({ id: "c", type: "heading", entities: ["light.a"] }))).toMatch(/heading/);
    expect(validateHaosDashboard(withCard({ id: "c", type: "tile", entities: ["light.a"], unknown: 1 }))).toMatch(/未知字段/);
    expect(validateHaosDashboard({ views: [{ id: "v1", title: "", cards: [] }, { id: "v1", title: "", cards: [] }] })).toMatch(/重复/);
    expect(validateHaosDashboard({ views: [], entityOverrides: { "bad": { name: "x" } } })).toMatch(/entity_id/);
    expect(validateHaosDashboard({ views: [], entityOverrides: { "light.a": { foo: 1 } } })).toMatch(/未知字段/);
  });
});

describe("validateHaosDashboard: HA 原生对齐字段(D25-D36)", () => {
  const base = () => ({
    views: [
      {
        id: "v_wall",
        title: "图标墙",
        columns: 4,
        cards: [
          { id: "c_sw", type: "tile", entities: ["switch.a"], showName: true, showState: false, showIcon: true, iconHeight: 40, color: "state" },
          { id: "c_amber", type: "button", entities: ["scene.x"], color: "#FFAA00" },
        ],
      },
    ],
  });

  it("接受合法图标墙视图与卡片显示项(无 x/y/w/h 坐标)", () => {
    expect(validateHaosDashboard(base())).toBeNull();
    expect(validateHaosDashboard({ views: [{ id: "v", title: "", cards: [], columns: null }] })).toBeNull();
    expect(validateHaosDashboard({ views: [{ id: "v", title: "", cards: [], columns: 12 }] })).toBeNull();
    for (const color of ["state", "none", "amber", "red", "orange", "green", "blue", "purple", "cyan", "#0011ff"]) {
      expect(validateHaosDashboard({ views: [{ id: "v", title: "", cards: [{ id: "c", type: "tile", entities: ["switch.a"], color }] }] })).toBeNull();
    }
  });

  it("拒绝旧自由网格字段(mode/square/x/y/w/h)/非法 columns/显示项/颜色", () => {
    const v = (extra: any) => ({ views: [{ id: "v", title: "", cards: [], ...extra }] });
    const c = (extra: any) => ({ views: [{ id: "v", title: "", cards: [{ id: "c", type: "tile", entities: ["switch.a"], ...extra }] }] });
    // 旧 mode/square 字段(D49 删除自由网格)不再被接受
    expect(validateHaosDashboard(v({ mode: "free" }))).toMatch(/未知字段/);
    expect(validateHaosDashboard(v({ square: true }))).toMatch(/未知字段/);
    expect(validateHaosDashboard(v({ columns: 0 }))).toMatch(/columns 必须在 1-12/);
    expect(validateHaosDashboard(v({ columns: 13 }))).toMatch(/columns 必须在 1-12/);
    expect(validateHaosDashboard(v({ columns: 4.5 }))).toMatch(/columns 必须是整数/);
    // 卡片旧坐标字段被拒
    expect(validateHaosDashboard(c({ x: 0 }))).toMatch(/未知字段/);
    expect(validateHaosDashboard(c({ y: 0 }))).toMatch(/未知字段/);
    expect(validateHaosDashboard(c({ w: 1 }))).toMatch(/未知字段/);
    expect(validateHaosDashboard(c({ h: 1 }))).toMatch(/未知字段/);
    expect(validateHaosDashboard(c({ showName: 1 }))).toMatch(/showName 必须是布尔值/);
    expect(validateHaosDashboard(c({ showState: "no" }))).toMatch(/showState 必须是布尔值/);
    expect(validateHaosDashboard(c({ showIcon: null }))).toMatch(/showIcon 必须是布尔值/);
    expect(validateHaosDashboard(c({ iconHeight: 27 }))).toMatch(/iconHeight 必须在 28-64/);
    expect(validateHaosDashboard(c({ iconHeight: 65 }))).toMatch(/iconHeight 必须在 28-64/);
    expect(validateHaosDashboard(c({ color: "rainbow" }))).toMatch(/不是合法颜色/);
    expect(validateHaosDashboard(c({ color: "#GGG000" }))).toMatch(/不是合法颜色/);
  });

  it("前端现格式(无 mode/square/x/y/w/h)随 PUT 落库并读回,409 冲突机制不变", async () => {
    const uid = seedUser();
    const headers = headersFor(uid);
    const res = await app.request("/rest/api/v1/haos/dashboard", {
      method: "PUT", headers, body: JSON.stringify({ baseVersion: 0, dashboard: base() }),
    });
    expect(res.status).toBe(200);
    const read = await app.request("/rest/api/v1/haos/dashboard", { headers });
    const body = await read.json();
    expect(body.dashboard.views[0]).toMatchObject({ id: "v_wall", columns: 4 });
    expect(body.dashboard.views[0].mode).toBeUndefined();
    expect(body.dashboard.views[0].square).toBeUndefined();
    expect(body.dashboard.views[0].cards[0]).toMatchObject({ showName: true, showState: false, showIcon: true, iconHeight: 40, color: "state" });
    expect(body.dashboard.views[0].cards[0].x).toBeUndefined();
    const conflict = await app.request("/rest/api/v1/haos/dashboard", {
      method: "PUT", headers, body: JSON.stringify({ baseVersion: 0, dashboard: base() }),
    });
    expect(conflict.status).toBe(409);
  });

  it("回归:带 x/y/w/h 的旧载荷 PUT 返回 400 且不落库(修复 P0 保存失败)", async () => {
    const uid = seedUser();
    const headers = headersFor(uid);
    const legacy = { views: [{ id: "v1", title: "", cards: [{ id: "c1", type: "tile", entities: ["switch.a"], x: 0, y: 0, w: 1, h: 1 }] }] };
    const res = await app.request("/rest/api/v1/haos/dashboard", {
      method: "PUT", headers, body: JSON.stringify({ baseVersion: 0, dashboard: legacy }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/未知字段/);
    expect(getHaosDashboard(uid).version).toBe(0);
    // 去掉坐标后同样内容可保存
    const ok = { views: [{ id: "v1", title: "", cards: [{ id: "c1", type: "tile", entities: ["switch.a"] }] }] };
    const res2 = await app.request("/rest/api/v1/haos/dashboard", {
      method: "PUT", headers, body: JSON.stringify({ baseVersion: 0, dashboard: ok }),
    });
    expect(res2.status).toBe(200);
  });
});

describe("仪表板存储与并发(按用户)", () => {
  it("默认空;首次写入 version=1;连续保存递增;过期 baseVersion 冲突;用户间互不影响", () => {
    const a = seedUser();
    const b = seedUser();
    expect(getHaosDashboard(a)).toEqual({ version: 0, dashboard: { views: [] } });
    const v1 = saveHaosDashboard(a, 0, validDashboard, a);
    expect(v1).toBe(1);
    expect(getHaosDashboard(a).version).toBe(1);
    expect(getHaosDashboard(a).dashboard.views[0].id).toBe("v_1");
    expect(getHaosDashboard(b)).toEqual({ version: 0, dashboard: { views: [] } });
    expect(() => saveHaosDashboard(a, 0, validDashboard, a)).toThrow(HaosDashboardConflictError);
    const v2 = saveHaosDashboard(a, 1, { views: [] }, a);
    expect(v2).toBe(2);
    expect(getHaosDashboard(a)).toEqual({ version: 2, dashboard: { views: [] } });
    expect(() => saveHaosDashboard(a, -1, { views: [] })).toThrow(HaosDashboardValidationError);
    expect(() => saveHaosDashboard(a, 2, { views: "bad" })).toThrow(HaosDashboardValidationError);
  });
});

describe("HAOS 路由(所有登录用户开放+按用户隔离)", () => {
  it("普通用户无需授权即可读写自己的仪表板,409 冲突带 currentVersion", async () => {
    const user = seedUser();
    const other = seedUser();
    const headers = headersFor(user);
    let res = await app.request("/rest/api/v1/haos/status", { headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, configured: false, state: "unconfigured" });

    res = await app.request("/rest/api/v1/haos/dashboard", { headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, version: 0, dashboard: { views: [] } });

    res = await app.request("/rest/api/v1/haos/dashboard", {
      method: "PUT", headers, body: JSON.stringify({ baseVersion: 0, dashboard: validDashboard }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, version: 1 });

    res = await app.request("/rest/api/v1/haos/dashboard", { headers: headersFor(other) });
    expect(await res.json()).toMatchObject({ version: 0, dashboard: { views: [] } });

    res = await app.request("/rest/api/v1/haos/dashboard", {
      method: "PUT", headers, body: JSON.stringify({ baseVersion: 0, dashboard: validDashboard }),
    });
    expect(res.status).toBe(409);
    const conflict = await res.json();
    expect(conflict.code).toBe("HAOS_DASHBOARD_CONFLICT");
    expect(conflict.currentVersion).toBe(1);

    res = await app.request("/rest/api/v1/haos/dashboard", {
      method: "PUT", headers, body: JSON.stringify({ baseVersion: 1, dashboard: { views: "bad" } }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_PARAM");
  });

  it("连接设置加密落库、响应不含令牌、留空保持原令牌、跨用户隔离", async () => {
    const a = seedUser();
    const b = seedUser();
    const ha = headersFor(a);
    const hb = headersFor(b);

    let res = await app.request("/rest/api/v1/haos/config", {
      method: "PUT", headers: ha, body: JSON.stringify({ haUrl: "http://127.0.0.1:8123/", haToken: "SECRET_TOKEN_A", allowSelfSigned: false }),
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain("SECRET_TOKEN_A");
    expect(JSON.parse(body)).toMatchObject({ success: true, configured: true, state: "connecting" });

    const row = sqlite.prepare("SELECT ha_url, ha_token_enc FROM haos_user_config WHERE user_id = ?").get(a) as any;
    expect(row.ha_url).toBe("http://127.0.0.1:8123");
    expect(row.ha_token_enc).toMatch(/^enc:v1:/);
    expect(row.ha_token_enc).not.toContain("SECRET_TOKEN_A");

    expect(await (await app.request("/rest/api/v1/haos/status", { headers: hb })).json())
      .toMatchObject({ configured: false, state: "unconfigured" });

    // 留空令牌保持原令牌
    res = await app.request("/rest/api/v1/haos/config", {
      method: "PUT", headers: ha, body: JSON.stringify({ haUrl: "http://127.0.0.1:8124", allowSelfSigned: true }),
    });
    expect(res.status).toBe(200);
    const row2 = sqlite.prepare("SELECT ha_url, ha_token_enc, allow_self_signed FROM haos_user_config WHERE user_id = ?").get(a) as any;
    expect(row2.ha_url).toBe("http://127.0.0.1:8124");
    expect(row2.ha_token_enc).toBe(row.ha_token_enc);
    expect(row2.allow_self_signed).toBe(1);

    // 非法地址/缺令牌拒绝
    res = await app.request("/rest/api/v1/haos/config", {
      method: "PUT", headers: hb, body: JSON.stringify({ haUrl: "file:///etc/passwd", haToken: "x", allowSelfSigned: false }),
    });
    expect(res.status).toBe(400);
    res = await app.request("/rest/api/v1/haos/config", {
      method: "PUT", headers: hb, body: JSON.stringify({ haUrl: "http://127.0.0.1:8123", allowSelfSigned: false }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).configured).toBe(false);

    // 清空
    res = await app.request("/rest/api/v1/haos/config", { method: "DELETE", headers: ha });
    expect(res.status).toBe(200);
    expect((await res.json()).configured).toBe(false);
    expect(sqlite.prepare("SELECT * FROM haos_user_config WHERE user_id = ?").get(a)).toBeUndefined();
  });

  it("动作接口:未连接 503;未知实体/非法动作 400;上游失败 502;成功调用当前用户的 HA 服务", async () => {
    const a = seedUser();
    const b = seedUser();
    const callService = vi.fn(async () => ({}));
    __setHaosTestClientFactory(() => ({ callService, getCameraStreamUrl: async () => "/api/hls/x/master.m3u8" }));
    await app.request("/rest/api/v1/haos/config", {
      method: "PUT", headers: headersFor(a), body: JSON.stringify({ haUrl: "http://127.0.0.1:8123", haToken: "TOKEN_A", allowSelfSigned: false }),
    });
    const ha = headersFor(a);
    const hb = headersFor(b);

    // 未连接
    let res = await app.request("/rest/api/v1/haos/entities/switch.a/actions", {
      method: "POST", headers: ha, body: JSON.stringify({ action: "turn_on" }),
    });
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("HAOS_HA_UNAVAILABLE");

    // 注入 A 的实体快照
    const sessionA = getOrCreateHaosSession(a);
    sessionA.store.setHaosConnection({ configured: true, connected: true, state: "connected" });
    sessionA.store.applyHaosSnapshot({
      states: [
        { entity_id: "switch.a", state: "off", attributes: { friendly_name: "A" } },
        { entity_id: "light.b", state: "on", attributes: {} },
      ],
      services: { switch: { turn_on: {} }, light: { turn_on: {} } },
      haVersion: "2025.1.0",
    });

    res = await app.request("/rest/api/v1/haos/entities/switch.missing/actions", {
      method: "POST", headers: ha, body: JSON.stringify({ action: "turn_on" }),
    });
    expect(res.status).toBe(400);
    res = await app.request("/rest/api/v1/haos/entities/switch.a/actions", {
      method: "POST", headers: ha, body: JSON.stringify({ action: "explode" }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("HAOS_ACTION_UNSUPPORTED");

    // B 看不到 A 的实体,也调不通
    res = await app.request("/rest/api/v1/haos/entities/switch.a/actions", {
      method: "POST", headers: hb, body: JSON.stringify({ action: "turn_on" }),
    });
    expect(res.status).toBe(503);
    const stB = await (await app.request("/rest/api/v1/haos/status", { headers: hb })).json();
    expect(stB.entityCount).toBe(0);

    res = await app.request("/rest/api/v1/haos/entities/switch.a/actions", {
      method: "POST", headers: ha, body: JSON.stringify({ action: "turn_on" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, ok: true });
    expect(callService).toHaveBeenCalledWith("switch", "turn_on", { entity_id: "switch.a" });

    callService.mockRejectedValueOnce(Object.assign(new Error("boom"), { code: "HAOS_HA_ERROR" }));
    res = await app.request("/rest/api/v1/haos/entities/switch.a/actions", {
      method: "POST", headers: ha, body: JSON.stringify({ action: "turn_on" }),
    });
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe("HAOS_HA_ERROR");

    const stA = await (await app.request("/rest/api/v1/haos/status", { headers: ha })).json();
    expect(stA).toMatchObject({ success: true, configured: true, connected: true, haVersion: "2025.1.0" });
    expect(stA.entityCount).toBe(2);
  });
});
