// HAOS 仪表板存储/校验/并发 + 路由权限 + 动作接口集成测试。
import "../plugins/_env.js";
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { v4 as uuidv4 } from "uuid";
import { db, initDatabase, encryptPassword } from "../../src/db/index.js";
import { users, userPermissions } from "../../src/db/schema.js";
import { authMiddleware } from "../../src/middleware/auth.js";
import { apiRoutes } from "../../src/routes/api/index.js";
import { generateToken } from "../../src/utils/auth.js";
import { hasPerm, invalidateAccessCaches, PERM, PERMISSION_CATALOG } from "../../src/services/access.js";
import {
  clearHaosDashboardForTest,
  getHaosDashboard,
  HaosDashboardConflictError,
  HaosDashboardValidationError,
  saveHaosDashboard,
  validateHaosDashboard,
} from "../../src/services/haos/dashboard.js";
import {
  applyHaosSnapshot,
  resetHaosStoreForTest,
  setHaosConnection,
} from "../../src/services/haos/store.js";
import {
  __resetHaosRuntimeForTest,
  __setHaosTestOverrides,
} from "../../src/services/haos/runtime.js";
import type { HaosConfig } from "../../src/services/haos/types.js";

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

function grantHaos(uid: string, use = true, manage = false) {
  for (const [key, granted] of [[PERM.HAOS_USE, use], [PERM.HAOS_MANAGE, manage]] as const) {
    db.insert(userPermissions).values({ userId: uid, permKey: key, granted: granted ? 1 : 0, updatedAt: new Date().toISOString() })
      .onConflictDoUpdate({ target: [userPermissions.userId, userPermissions.permKey], set: { granted: granted ? 1 : 0 } })
      .run();
  }
  invalidateAccessCaches(uid);
}

const validDashboard = {
  views: [
    {
      id: "v_1",
      title: "总览",
      cards: [
        { id: "c_tile", type: "tile", x: 0, y: 0, w: 4, h: 2, title: "客厅灯", icon: "mdi:lightbulb", entities: ["light.living_room"], rows: { "light.living_room": { name: "主灯", icon: "mdi:ceiling-light" } } },
        { id: "c_list", type: "entities", x: 4, y: 0, w: 8, h: 4, title: "开关", entities: ["switch.a", "switch.b"], rows: {} },
        { id: "c_head", type: "heading", x: 0, y: 2, w: 12, h: 1, title: "客厅" },
        { id: "c_btn", type: "button", x: 0, y: 3, w: 3, h: 2, entities: ["scene.movie"] },
        { id: "c_cam", type: "camera", x: 3, y: 3, w: 6, h: 4, entities: ["camera.front"] },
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
  resetHaosStoreForTest();
  __resetHaosRuntimeForTest();
});

afterEach(() => {
  __resetHaosRuntimeForTest();
});

describe("HAOS 权限目录", () => {
  it("包含 haos.use / haos.manage 且默认不授予", () => {
    const use = PERMISSION_CATALOG.find((p) => p.key === PERM.HAOS_USE);
    const manage = PERMISSION_CATALOG.find((p) => p.key === PERM.HAOS_MANAGE);
    expect(use).toMatchObject({ category: "haos", defaultGranted: false });
    expect(manage).toMatchObject({ category: "haos", defaultGranted: false });
    const uid = seedUser();
    expect(hasPerm(uid, false, PERM.HAOS_USE)).toBe(false);
    expect(hasPerm(uid, true, PERM.HAOS_USE)).toBe(true); // 管理员直通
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
    expect(validateHaosDashboard(withCard({ id: "c", type: "nope", x: 0, y: 0, w: 1, h: 1 }))).toMatch(/type/);
    expect(validateHaosDashboard(withCard({ id: "c", type: "heading", x: 9, y: 0, w: 4, h: 1 }))).toMatch(/x \+ w/);
    expect(validateHaosDashboard(withCard({ id: "c", type: "heading", x: 0, y: 0, w: 0, h: 1 }))).toMatch(/w 必须/);
    expect(validateHaosDashboard(withCard({ id: "c", type: "heading", x: 0, y: 0, w: 1, h: 1, icon: "home" }))).toMatch(/mdi:/);
    expect(validateHaosDashboard(withCard({ id: "c", type: "tile", x: 0, y: 0, w: 1, h: 1, entities: [] }))).toMatch(/1 个实体/);
    expect(validateHaosDashboard(withCard({ id: "c", type: "tile", x: 0, y: 0, w: 1, h: 1, entities: ["light.a", "light.b"] }))).toMatch(/1 个实体/);
    expect(validateHaosDashboard(withCard({ id: "c", type: "entities", x: 0, y: 0, w: 1, h: 1, entities: ["bad id"] }))).toMatch(/entity_id/);
    expect(validateHaosDashboard(withCard({ id: "c", type: "heading", x: 0, y: 0, w: 1, h: 1, entities: ["light.a"] }))).toMatch(/heading/);
    expect(validateHaosDashboard(withCard({ id: "c", type: "tile", x: 0, y: 0, w: 1, h: 1, entities: ["light.a"], unknown: 1 }))).toMatch(/未知字段/);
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
        mode: "icon-wall",
        columns: 4,
        square: true,
        cards: [
          { id: "c_sw", type: "tile", x: 0, y: 0, w: 4, h: 2, entities: ["switch.a"], showName: true, showState: false, showIcon: true, iconHeight: 40, color: "state" },
          { id: "c_amber", type: "button", x: 0, y: 2, w: 3, h: 2, entities: ["scene.x"], color: "#FFAA00" },
        ],
      },
    ],
  });

  it("接受合法图标墙视图与卡片显示项", () => {
    expect(validateHaosDashboard(base())).toBeNull();
    expect(validateHaosDashboard({ views: [{ id: "v", title: "", cards: [], mode: "free", columns: null, square: false }] })).toBeNull();
    expect(validateHaosDashboard({ views: [{ id: "v", title: "", cards: [], columns: 12 }] })).toBeNull();
    for (const color of ["state", "none", "amber", "red", "orange", "green", "blue", "purple", "cyan", "#0011ff"]) {
      expect(validateHaosDashboard({ views: [{ id: "v", title: "", cards: [{ id: "c", type: "tile", x: 0, y: 0, w: 1, h: 1, entities: ["switch.a"], color }] }] })).toBeNull();
    }
  });

  it("拒绝非法 mode / columns / square / 显示项 / 颜色", () => {
    const v = (extra: any) => ({ views: [{ id: "v", title: "", cards: [], ...extra }] });
    const c = (extra: any) => ({ views: [{ id: "v", title: "", cards: [{ id: "c", type: "tile", x: 0, y: 0, w: 1, h: 1, entities: ["switch.a"], ...extra }] }] });
    expect(validateHaosDashboard(v({ mode: "grid" }))).toMatch(/mode/);
    expect(validateHaosDashboard(v({ columns: 0 }))).toMatch(/columns 必须在 1-12/);
    expect(validateHaosDashboard(v({ columns: 13 }))).toMatch(/columns 必须在 1-12/);
    expect(validateHaosDashboard(v({ columns: 4.5 }))).toMatch(/columns 必须是整数/);
    expect(validateHaosDashboard(v({ square: "yes" }))).toMatch(/square 必须是布尔值/);
    expect(validateHaosDashboard(c({ showName: 1 }))).toMatch(/showName 必须是布尔值/);
    expect(validateHaosDashboard(c({ showState: "no" }))).toMatch(/showState 必须是布尔值/);
    expect(validateHaosDashboard(c({ showIcon: null }))).toMatch(/showIcon 必须是布尔值/);
    expect(validateHaosDashboard(c({ iconHeight: 27 }))).toMatch(/iconHeight 必须在 28-64/);
    expect(validateHaosDashboard(c({ iconHeight: 65 }))).toMatch(/iconHeight 必须在 28-64/);
    expect(validateHaosDashboard(c({ color: "rainbow" }))).toMatch(/不是合法颜色/);
    expect(validateHaosDashboard(c({ color: "#GGG000" }))).toMatch(/不是合法颜色/);
  });

  it("新字段随 PUT 落库并原样读回,409 冲突机制不变", () => {
    const uid = seedUser({ isAdmin: 1 });
    const headers = headersFor(uid);
    let res = app.request("/rest/api/v1/haos/dashboard", {
      method: "PUT", headers, body: JSON.stringify({ baseVersion: 0, dashboard: base() }),
    });
    return res.then(async (r) => {
      expect(r.status).toBe(200);
      const read = await app.request("/rest/api/v1/haos/dashboard", { headers });
      const body = await read.json();
      expect(body.dashboard.views[0]).toMatchObject({ mode: "icon-wall", columns: 4, square: true });
      expect(body.dashboard.views[0].cards[0]).toMatchObject({ showName: true, showState: false, showIcon: true, iconHeight: 40, color: "state" });
      const conflict = await app.request("/rest/api/v1/haos/dashboard", {
        method: "PUT", headers, body: JSON.stringify({ baseVersion: 0, dashboard: base() }),
      });
      expect(conflict.status).toBe(409);
    });
  });
});

describe("仪表板存储与并发", () => {
  it("默认空;首次写入 version=1;连续保存递增;过期 baseVersion 冲突", () => {
    expect(getHaosDashboard()).toEqual({ version: 0, dashboard: { views: [] } });
    const v1 = saveHaosDashboard(0, validDashboard, "admin");
    expect(v1).toBe(1);
    expect(getHaosDashboard().version).toBe(1);
    expect(getHaosDashboard().dashboard.views[0].id).toBe("v_1");
    expect(() => saveHaosDashboard(0, validDashboard, "admin")).toThrow(HaosDashboardConflictError);
    const v2 = saveHaosDashboard(1, { views: [] }, "admin");
    expect(v2).toBe(2);
    expect(getHaosDashboard()).toEqual({ version: 2, dashboard: { views: [] } });
    expect(() => saveHaosDashboard(-1, { views: [] })).toThrow(HaosDashboardValidationError);
    expect(() => saveHaosDashboard(2, { views: "bad" })).toThrow(HaosDashboardValidationError);
  });
});

describe("HAOS 路由", () => {
  it("权限门禁:无 haos.use 403;haos.use 可读不可写;haos.manage 可写;管理员直通", async () => {
    const admin = seedUser({ isAdmin: 1 });
    const user = seedUser();
    const viewer = seedUser();
    grantHaos(viewer, true, false);
    const manager = seedUser();
    grantHaos(manager, true, true);

    // 无权限
    let res = await app.request("/rest/api/v1/haos/status", { headers: headersFor(user) });
    expect(res.status).toBe(403);
    res = await app.request("/rest/api/v1/haos/dashboard", { headers: headersFor(user) });
    expect(res.status).toBe(403);

    // 只读
    res = await app.request("/rest/api/v1/haos/dashboard", { headers: headersFor(viewer) });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, version: 0, dashboard: { views: [] } });
    res = await app.request("/rest/api/v1/haos/dashboard", {
      method: "PUT", headers: headersFor(viewer), body: JSON.stringify({ baseVersion: 0, dashboard: validDashboard }),
    });
    expect(res.status).toBe(403);

    // haos.manage 可写
    res = await app.request("/rest/api/v1/haos/dashboard", {
      method: "PUT", headers: headersFor(manager), body: JSON.stringify({ baseVersion: 0, dashboard: validDashboard }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, version: 1 });

    // 冲突 409 带 currentVersion
    res = await app.request("/rest/api/v1/haos/dashboard", {
      method: "PUT", headers: headersFor(manager), body: JSON.stringify({ baseVersion: 0, dashboard: validDashboard }),
    });
    expect(res.status).toBe(409);
    const conflict = await res.json();
    expect(conflict.code).toBe("HAOS_DASHBOARD_CONFLICT");
    expect(conflict.currentVersion).toBe(1);

    // 非法 JSON / 非法结构 400
    res = await app.request("/rest/api/v1/haos/dashboard", {
      method: "PUT", headers: headersFor(manager), body: JSON.stringify({ baseVersion: 1, dashboard: { views: "bad" } }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("INVALID_PARAM");

    // 管理员直通
    res = await app.request("/rest/api/v1/haos/status", { headers: headersFor(admin) });
    expect(res.status).toBe(200);
    expect((await res.json()).success).toBe(true);
  });

  it("动作接口:未连接 503;未知实体/非法动作 400;上游失败 502;成功 200 并调用映射后的服务", async () => {
    const admin = seedUser({ isAdmin: 1 });
    const cfg: HaosConfig = { configured: true, url: "http://127.0.0.1:1", wsUrl: "ws://127.0.0.1:1", token: "t", allowSelfSigned: false };
    const callService = vi.fn(async () => ({}));
    __setHaosTestOverrides({
      config: () => cfg,
      client: { callService, getCameraStreamUrl: async () => "/api/hls/x/master.m3u8" },
    });
    const headers = { ...headersFor(admin), "content-type": "application/json" };

    // 未连接
    let res = await app.request("/rest/api/v1/haos/entities/switch.a/actions", {
      method: "POST", headers, body: JSON.stringify({ action: "turn_on" }),
    });
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("HAOS_HA_UNAVAILABLE");

    // 已连接 + 实体快照
    setHaosConnection({ configured: true, connected: true, state: "connected" });
    applyHaosSnapshot({
      states: [
        { entity_id: "switch.a", state: "off", attributes: { friendly_name: "A" } },
        { entity_id: "light.b", state: "on", attributes: {} },
      ],
      services: { switch: { turn_on: {} }, light: { turn_on: {} } },
      haVersion: "2025.1.0",
    });

    res = await app.request("/rest/api/v1/haos/entities/switch.missing/actions", {
      method: "POST", headers, body: JSON.stringify({ action: "turn_on" }),
    });
    expect(res.status).toBe(400);

    res = await app.request("/rest/api/v1/haos/entities/switch.a/actions", {
      method: "POST", headers, body: JSON.stringify({ action: "explode" }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("HAOS_ACTION_UNSUPPORTED");

    res = await app.request("/rest/api/v1/haos/entities/switch.a/actions", {
      method: "POST", headers, body: JSON.stringify({ action: "turn_on" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, ok: true });
    expect(callService).toHaveBeenCalledWith("switch", "turn_on", { entity_id: "switch.a" });

    // 上游失败 502
    callService.mockRejectedValueOnce(Object.assign(new Error("boom"), { code: "HAOS_HA_ERROR" }));
    res = await app.request("/rest/api/v1/haos/entities/switch.a/actions", {
      method: "POST", headers, body: JSON.stringify({ action: "turn_on" }),
    });
    expect(res.status).toBe(502);
    expect((await res.json()).code).toBe("HAOS_HA_ERROR");

    // 状态接口含实体计数
    res = await app.request("/rest/api/v1/haos/status", { headers: headersFor(admin) });
    const status = await res.json();
    expect(status).toMatchObject({ success: true, configured: true, connected: true, haVersion: "2025.1.0" });
    expect(status.entityCount).toBe(2);
  });
});
