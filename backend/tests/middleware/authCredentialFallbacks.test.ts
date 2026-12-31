// MUST be the first import:隔离 DATA_DIR 后再加载后端模块。
import "../plugins/_env.js";

// middleware/auth.ts 的「凭据入口」补测。
//
// 长期 API Key(users.api_key、X-API-Key 头、Bearer/apiKey 回落)已于 2027-01-01 移除,
// Web / HA 集成与卡片 / 客户端统一用用户名+密码登录换取 JWT。这里钉两件事:
//   ① 旧式 `mf_...` 长期 key 从任何入口(X-API-Key、Bearer、?token=、X-ND-Authorization)
//      都不再被接受 —— 即使数据库里残留旧值也拿不到用户。
//   ② JWT 载荷只有 `sub` 没有 `uid`(外部签发 / 老版本 token)—— Bearer 与
//      X-ND-Authorization 两个头都必须认,不能只认 ?token= 那一条。
import { describe, it, expect, beforeEach, beforeAll, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { v4 as uuidv4 } from "uuid";
import jwt from "jsonwebtoken";
import { db } from "../../src/db/index.js";
import { users } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { authMiddleware, invalidateAuthCaches } from "../../src/middleware/auth.js";
import { generateToken } from "../../src/utils/auth.js";
import { getJwtSecret } from "../../src/utils/env.js";

type Any = any;

function makeApp() {
  const app = new Hono();
  app.use("*", authMiddleware);
  app.get("/ping", (c) => c.json({ ok: true, user: c.get("user") }));
  return app;
}

function insertUser(over: Record<string, unknown> = {}) {
  const id = uuidv4();
  db.insert(users)
    .values({
      id,
      username: `u-${uuidv4().slice(0, 8)}`,
      password: "",
      salt: "s",
      subsonicSalt: "ss",
      isAdmin: 0,
      isActive: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...over,
    })
    .run();
  return id;
}

const userRow = (id: string) => db.select().from(users).where(eq(users.id, id)).get() as Any;
const body = (res: Response) => res.json() as Promise<Any>;

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
});

beforeEach(() => {
  invalidateAuthCaches();
  db.delete(users).run();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ==================== 长期 API Key 已移除:任何入口都不再接受 ====================

describe("长期 API Key 不再作为凭据", () => {
  const legacyKey = () => `mf_${uuidv4().replace(/-/g, "")}`;

  it("X-API-Key 头 → 401", async () => {
    insertUser();
    const res = await makeApp().request("/ping", { headers: { "X-API-Key": legacyKey() } });
    expect(res.status).toBe(401);
  });

  it("Authorization: Bearer <旧 key>(不是 JWT) → 401", async () => {
    insertUser();
    const res = await makeApp().request("/ping", { headers: { Authorization: `Bearer ${legacyKey()}` } });
    expect(res.status).toBe(401);
  });

  it("?token=<旧 key> → 401", async () => {
    insertUser();
    const res = await makeApp().request(`/ping?token=${legacyKey()}`);
    expect(res.status).toBe(401);
  });

  it("X-ND-Authorization: Bearer <旧 key> → 401", async () => {
    insertUser();
    const res = await makeApp().request("/ping", { headers: { "X-ND-Authorization": `Bearer ${legacyKey()}` } });
    expect(res.status).toBe(401);
  });
});

// ==================== JWT 载荷只有 sub(无 uid) ====================

describe("JWT 载荷只有 sub", () => {
  it("Authorization: Bearer 的 sub-only token → 通过", async () => {
    const id = insertUser();
    const token = jwt.sign({ sub: id, username: "sub-only" }, getJwtSecret(), { issuer: "ND" });
    const res = await makeApp().request("/ping", { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    expect((await body(res)).user.id).toBe(id);
  });

  it("X-ND-Authorization 的 sub-only token → 通过(与 Bearer 头同一口径)", async () => {
    const id = insertUser();
    const token = jwt.sign({ sub: id, username: "nd-sub-only" }, getJwtSecret(), { issuer: "ND" });
    const res = await makeApp().request("/ping", { headers: { "X-ND-Authorization": `Bearer ${token}` } });
    expect(res.status).toBe(200);
    expect((await body(res)).user.id).toBe(id);
  });

  it("uid 与 sub 同时存在时以 uid 为准(sub 指向另一个用户也不认)", async () => {
    const real = insertUser();
    const other = insertUser();
    const token = jwt.sign({ uid: real, sub: other }, getJwtSecret(), { issuer: "ND" });
    const res = await makeApp().request("/ping", { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    expect((await body(res)).user.id).toBe(real);
  });
});

// ==================== 缓存与库的收敛边界 ====================

describe("用户缓存命中期间以缓存为准", () => {
  it("TTL 内改库禁用 → 缓存仍放行(证明没有每请求查库),invalidate 后立即收敛", async () => {
    const id = insertUser({ isActive: 1 });
    const token = generateToken(id, "x", false);
    const app = makeApp();

    expect((await app.request(`/ping?token=${token}`)).status).toBe(200);

    db.update(users).set({ isActive: 0 }).where(eq(users.id, id)).run();
    // 不 invalidate:TTL 内仍走缓存 → 200(这是设计取舍,不是漏判)
    expect((await app.request(`/ping?token=${token}`)).status).toBe(200);

    invalidateAuthCaches();
    expect((await app.request(`/ping?token=${token}`)).status).toBe(401);
  });
});
