// services/ws/auth.ts 补测。
//
// WS 握手不复用 Hono 的 authMiddleware(它绑在 Hono 上,raw upgrade 请求跑不动),
// 这里镜像了一份 JWT 判定。长期 API Key(明文比对 users.api_key)已于 2027-01-01
// 移除,握手只认 JWT;旧式 `mf_...` 字符串与伪造/过期 JWT 一律拒绝。
// 用例全部打在真实 SQLite 与真实 jwt.verify 上。
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { initDatabase, sqlite } from "../../src/db/index.js";
import jwt from "jsonwebtoken";
import { getJwtSecret } from "../../src/utils/env.js";
import { authenticateWsToken } from "../../src/services/ws/auth.js";

function makeUser(o: { id: string; username?: string; isAdmin?: 0 | 1; isActive?: 0 | 1 }) {
  sqlite.prepare(
    `INSERT OR REPLACE INTO users (id, username, password, salt, subsonic_salt,
        is_admin, is_active, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  ).run(
    o.id,
    o.username ?? o.id,
    "x",
    "x",
    "x",
    o.isAdmin ?? 0,
    o.isActive ?? 1,
    new Date().toISOString(),
    new Date().toISOString(),
  );
}

const tokenFor = (uid: string) => jwt.sign({ uid }, getJwtSecret(), { expiresIn: "1h", issuer: "ND" });
const subTokenFor = (sub: string) => jwt.sign({ sub }, getJwtSecret(), { expiresIn: "1h", issuer: "ND" });

beforeAll(() => {
  initDatabase();
});

beforeEach(() => {
  sqlite.prepare("DELETE FROM users WHERE id LIKE 'u-wsa-%'").run();
});

describe("authenticateWsToken: JWT 分支", () => {
  it("空 token 直接拒绝,不查库", () => {
    expect(authenticateWsToken("")).toBeNull();
    expect(authenticateWsToken("   ")).toBeNull();
  });

  it("有效 JWT ⇒ 返回用户(带 username 与 isAdmin)", () => {
    makeUser({ id: "u-wsa-1", username: "alice", isAdmin: 1 });
    const u = authenticateWsToken(tokenFor("u-wsa-1"));
    expect(u).toMatchObject({ id: "u-wsa-1", username: "alice", isAdmin: true });
  });

  it("非 admin 用户 isAdmin 为 false,不是 undefined", () => {
    makeUser({ id: "u-wsa-2" });
    expect(authenticateWsToken(tokenFor("u-wsa-2"))).toMatchObject({ id: "u-wsa-2", isAdmin: false });
  });

  it("payload 里只有 sub 时也能取到用户", () => {
    makeUser({ id: "u-wsa-3" });
    expect(authenticateWsToken(subTokenFor("u-wsa-3"))).toMatchObject({ id: "u-wsa-3" });
  });

  it("JWT 有效但用户已停用 ⇒ 拒绝", () => {
    makeUser({ id: "u-wsa-4", isActive: 0 });
    expect(authenticateWsToken(tokenFor("u-wsa-4"))).toBeNull();
  });

  it("JWT 签名不对 ⇒ 拒绝且不抛错", () => {
    makeUser({ id: "u-wsa-5" });
    const forged = jwt.sign({ uid: "u-wsa-5" }, "wrong-secret", { expiresIn: "1h" });
    expect(authenticateWsToken(forged)).toBeNull();
  });

  it("JWT 过期 ⇒ 拒绝", () => {
    makeUser({ id: "u-wsa-6" });
    const expired = jwt.sign({ uid: "u-wsa-6" }, getJwtSecret(), { expiresIn: "-10s" });
    expect(authenticateWsToken(expired)).toBeNull();
  });
});

describe("authenticateWsToken: 长期 API Key 已移除", () => {
  it("旧式 mf_ 字符串 ⇒ 拒绝(即使密码为空也不放行)", () => {
    makeUser({ id: "u-wsa-7" });
    expect(authenticateWsToken("mf_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")).toBeNull();
    expect(authenticateWsToken("key-7")).toBeNull();
  });

  it("看似 JWT 的三段式随机串 ⇒ 拒绝,不抛错", () => {
    makeUser({ id: "u-wsa-8" });
    expect(authenticateWsToken("aaa.bbb.ccc")).toBeNull();
  });
});
