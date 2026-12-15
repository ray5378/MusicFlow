// getArtists 条件 GET(ETag/304)回归:收藏艺人会让 artistToID3 的 starred 时间戳
// 每次请求变化,ETag 必须归一化该时间戳,否则重复请求永远命中不了 304。
import "../plugins/_env.js";

import { describe, it, expect, beforeAll } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import { eq } from "drizzle-orm";
import { db, initDatabase, encryptPassword } from "../../src/db/index.js";
import { users, artists, userFavoriteArtists } from "../../src/db/schema.js";
import { authMiddleware } from "../../src/middleware/auth.js";
import { restRoutes } from "../../src/routes/rest/index.js";

const app = new Hono();
app.use("/rest/*", authMiddleware);
app.route("/rest", restRoutes);

const PLAIN = "hunter2";
const CLIENT_SALT = "clientsalt123";
const authQS = () => `u=alice&t=${md5(PLAIN + CLIENT_SALT)}&s=${CLIENT_SALT}`;
function get(path: string, headers: Record<string, string> = {}) {
  return app.request(`${path}${path.includes("?") ? "&" : "?"}${authQS()}`, { headers });
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  db.insert(users).values({
    id: "u1", username: "alice", password: "", salt: "salt", subsonicSalt: "subsalt",
    passEnc: encryptPassword(PLAIN), isAdmin: 1, isActive: 1, email: "a@b.c",
  }).run();
  db.insert(artists).values([
    { id: "ar1", name: "Alpha", albumCount: 2 },
    { id: "ar2", name: "Beta", albumCount: 1 },
  ]).run();
  db.insert(userFavoriteArtists).values({ userId: "u1", artistId: "ar1" }).run();
});

describe("GET /rest/getArtists ETag 条件请求", () => {
  it("含收藏艺人时连续两次请求 ETag 稳定且一致", async () => {
    const r1 = await get("/rest/getArtists?f=json");
    const r2 = await get("/rest/getArtists?f=json");
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const e1 = r1.headers.get("etag");
    const e2 = r2.headers.get("etag");
    expect(e1).toBeTruthy();
    expect(e1).toBe(e2);
    const body = await r1.json();
    const items = body["subsonic-response"].artists.index.flatMap((g: any) => g.artist);
    expect(items.find((a: any) => a.id === "ar1")?.starred).toBeTruthy();
  });

  it("If-None-Match 命中返回 304 空体,收藏变化后 ETag 改变并回到 200", async () => {
    const r1 = await get("/rest/getArtists?f=json");
    const etag = r1.headers.get("etag")!;
    const r304 = await get("/rest/getArtists?f=json", { "If-None-Match": etag });
    expect(r304.status).toBe(304);
    expect(await r304.text()).toBe("");

    // 用新增收藏 ar2 触发变化并在结束时还原,避免影响其他用例/随机顺序。
    db.delete(userFavoriteArtists).where(eq(userFavoriteArtists.artistId, "ar2")).run();
    db.insert(userFavoriteArtists).values({ userId: "u1", artistId: "ar2" }).run();
    const rChanged = await get("/rest/getArtists?f=json", { "If-None-Match": etag });
    expect(rChanged.status).toBe(200);
    expect(rChanged.headers.get("etag")).not.toBe(etag);
    db.delete(userFavoriteArtists).where(eq(userFavoriteArtists.artistId, "ar2")).run();
  });
});
