// 登录防爆破限流测试(内存实现,2027-01-01 安全加固后口径):
//   - 连续 5 次口令错误后,账号短锁 15 分钟;对外一律 401 Invalid credentials
//     + Retry-After 头(不再返回可枚举/可被用来锁死管理员的 423 / 24h 长锁)
//   - 锁定期内即使口令正确也拒绝
//   - 计数/锁定保存在进程内 Map(非持久化),服务器重启即清零 —— 另用不同账号验证
//     "账号维度隔离"的行为。
import "../plugins/_env.js";
import { describe, it, expect, beforeAll } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import { v4 as uuidv4 } from "uuid";
import { db, encryptPassword } from "../../src/db/index.js";
import { users } from "../../src/db/schema.js";
import { authRoutes } from "../../src/routes/auth/index.js";

describe("login lockout (in-memory)", () => {
  let app: Hono;
  const password = "correct-pw";

  function seedUser() {
    const uid = uuidv4();
    const username = `lock-${uid.slice(0, 8)}`;
    db.insert(users)
      .values({
        id: uid,
        username,
        password: md5(password + "subsalt"),
        salt: "salt",
        subsonicSalt: "subsalt",
        passEnc: encryptPassword(password),
        isAdmin: 0,
        isActive: 1,
        email: "",
      })
      .run();
    return username;
  }

  function login(username: string, pw: string) {
    return app.request(`/rest/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password: pw }),
    });
  }

  beforeAll(async () => {
    await import("../../src/db/index.js");
    if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
    app = new Hono();
    app.route("/rest", authRoutes);
  });

  it("连续 5 次错误口令后第 6 次被限流:401 + Retry-After(约 15 分钟短锁)", async () => {
    const username = seedUser();
    for (let i = 0; i < 5; i++) await login(username, "wrong");
    const res = await login(username, "wrong");
    const body = await res.json();
    expect(res.status).toBe(401);
    expect(body.error).toBe("Invalid credentials");
    const retryAfter = Number(res.headers.get("retry-after") || "0");
    // 短锁 15 分钟 = 900 秒(允许 ±2 秒取整误差)。
    expect(Math.abs(retryAfter - 900)).toBeLessThanOrEqual(2);
  });

  it("锁定期内即便口令正确也拒绝(401 + Retry-After)", async () => {
    const username = seedUser();
    for (let i = 0; i < 5; i++) await login(username, "wrong");
    const res = await login(username, password);
    expect(res.status).toBe(401);
    expect(Number(res.headers.get("retry-after") || "0")).toBeGreaterThan(0);
  });

  it("正确口令成功登录(未触发锁定时)见 username 维度独立", async () => {
    // 不同账号互不影响:锁定的账号不会波及其它账号(内存 Map 按账号隔离)。
    const a = seedUser();
    const b = seedUser();
    for (let i = 0; i < 5; i++) await login(a, "wrong");
    const resB = await login(b, password);
    expect(resB.status).toBe(200);
  });
});