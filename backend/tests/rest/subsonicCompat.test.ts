// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import { db, initDatabase, encryptPassword } from "../../src/db/index.js";
import { users, artists, albums, songs } from "../../src/db/schema.js";
import { authMiddleware } from "../../src/middleware/auth.js";
import { subsonicCompat } from "../../src/middleware/subsonicCompat.js";
import { restRoutes } from "../../src/routes/rest/index.js";

// 真实链路:`subsonicCompat`(入口归一化)+ `authMiddleware` + `restRoutes`。
// 验证的是 OpenSubsonic 互操作里最容易漏的一条契约:
//   · 参数放在**表单体**里的 POST 必须能用(MA 的 opensubsonic provider 走的
//     就是 libopensonic 的 POST form data,过去只会 404);
//   · 客户端默认带 `.view` 后缀时,GET 与 POST 都必须落到真实端点;
//   · `/rest/api/*` 是 MF 自有 JSON API,兼容层不得插手(JSON body 原样到达)。
const app = new Hono();
// 探针:注册在鉴权**之前**,用来证明 JSON POST 没有被兼容层改写成 GET。
app.post("/rest/api/echo", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  return c.json({ method: c.req.method, body, query: c.req.query("id") ?? null });
});
app.use("/rest/*", subsonicCompat(app));
app.use("/rest/*", authMiddleware);
app.route("/rest", restRoutes);

const PLAIN = "hunter2";
const CLIENT_SALT = "clientsalt123";
const TOKEN_QS = `u=alice&t=${md5(PLAIN + CLIENT_SALT)}&s=${CLIENT_SALT}`;
const LEGACY_QS = `u=alice&p=enc:${Buffer.from(PLAIN, "utf8").toString("hex")}`;
const SONG_ID = "sc1";

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";

  initDatabase();
  db.insert(users).values({
    id: "u1", username: "alice", password: "", salt: "salt",
    subsonicSalt: "subsalt", passEnc: encryptPassword(PLAIN),
    isAdmin: 1, isActive: 1, email: "a@b.c",
  }).run();
  db.insert(artists).values({ id: "ar1", name: "Compat Artist" }).run();
  db.insert(albums).values({ id: "al1", name: "Compat Album", artistId: "ar1", artist: "Compat Artist", year: 2021 }).run();
  db.insert(songs).values({
    id: SONG_ID, title: "Compat Song", artist: "Compat Artist", artistId: "ar1",
    album: "Compat Album", albumId: "al1", duration: 3, path: "l:src:/dev/null",
    suffix: "flac", bitRate: 900, genre: "Test", kind: "music", type: "local",
  }).run();
});

describe("subsonicCompat", () => {
  it("GET 正常 + `.view` 后缀(既有行为不回归)", async () => {
    for (const p of ["getSong", "getSong.view"]) {
      const res = await app.request(`/rest/${p}?id=${SONG_ID}&${TOKEN_QS}`);
      expect(res.status).toBe(200);
      const body = await res.json() as any;
      expect(body["subsonic-response"].status).toBe("ok");
      expect(body["subsonic-response"].song.title).toBe("Compat Song");
    }
  });

  it("表单 POST + `.view`(libopensonic 的真实姿势)能取到 Track", async () => {
    const res = await app.request("/rest/getSong.view", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ id: SONG_ID, ...Object.fromEntries(new URLSearchParams(LEGACY_QS)) }).toString(),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body["subsonic-response"].status).toBe("ok");
    // 曲名/歌手/封面引用三件套 —— 正是 MA 当年拿不到、退化成一串 base64 的东西。
    expect(body["subsonic-response"].song.title).toBe("Compat Song");
    expect(body["subsonic-response"].song.artist).toBe("Compat Artist");
    expect(body["subsonic-response"].song.album).toBe("Compat Album");
  });

  it("表单 POST 无 `.view` 也能通(凭据只在 body,不进 query)", async () => {
    const res = await app.request("/rest/getSong", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ id: SONG_ID, ...Object.fromEntries(new URLSearchParams(TOKEN_QS)) }).toString(),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body["subsonic-response"].song.id).toBe(SONG_ID);
  });

  it("表单 POST 的 multipart 变体同样可用(客户端表单实现差异)", async () => {
    const form = new FormData();
    form.set("id", SONG_ID);
    for (const [k, v] of new URLSearchParams(LEGACY_QS)) form.set(k, v);
    const res = await app.request("/rest/getSong.view", { method: "POST", body: form });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body["subsonic-response"].song.title).toBe("Compat Song");
  });

  it("`/rest/api/*` 的 JSON POST 不被兼容层改写", async () => {
    const res = await app.request("/rest/api/echo", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hello: "world" }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.method).toBe("POST");
    expect(body.body).toEqual({ hello: "world" });
  });
});
