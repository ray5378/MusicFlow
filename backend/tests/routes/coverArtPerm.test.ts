// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, vi } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import { db, sqlite, initDatabase, encryptPassword } from "../../src/db/index.js";
import { users } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { authMiddleware } from "../../src/middleware/auth.js";
import { restRoutes } from "../../src/routes/rest/index.js";
import { PERM, setUserPermission } from "../../src/services/access.js";

vi.mock("../../src/services/covers.js", async (imp) => {
  const real: any = await imp();
  return { ...real, fetchCoverForSong: vi.fn(async () => null) };
});
import { fetchCoverForSong } from "../../src/services/covers.js";

// 封面回归(方案B):OpenSubsonic 规范要求 getCoverArt 鉴权,前端封面 <img> 用
// URL ?token= 携带凭据(与 /rest/stream 一致)。因此:
//  - 匿名无凭据 → 401
//  - 带鉴权 + 默认 cover.view → 200
//  - 撤销 cover.view → 403
// (复刻 index.ts 的 /rest/* 中间件:仅放行 dlna/stream,其余走 authMiddleware。)
const app = new Hono();
app.use("/rest/*", async (c, next) => {
  const p = c.req.path;
  if (p.includes("/dlna/stream/")) return next();
  return authMiddleware(c, next);
});
app.route("/rest", restRoutes);

const PW = { root: "rootpass", dave: "davepass" };
const SALT = "clientsalt123";
const authQS = (u: string) => "u=" + u + "&t=" + md5(PW[u] + SALT) + "&s=" + SALT;
const U = { root: "u-root", dave: "u-dave" };

function seedUser(id: string, username: string, isAdmin: number) {
  if (db.select().from(users).where(eq(users.username, username)).get()) return;
  db.insert(users).values({
    id, username, password: "", salt: "salt", subsonicSalt: "subsalt",
    passEnc: encryptPassword(PW[username]), isAdmin, isActive: 1, email: username + "@x.y",
  }).run();
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  seedUser(U.root, "root", 1);
  seedUser(U.dave, "dave", 0);
});

describe("getCoverArt 需鉴权(方案 B)+ COVER_VIEW 门禁", () => {
  it("无凭据匿名 <img> 请求被拒绝(401)", async () => {
    const res = await app.request("/rest/getCoverArt?id=al-no-such-album&size=300");
    expect(res.status).toBe(401);
  });

  it("带鉴权且保留 cover.view(默认授权)可正常取图", async () => {
    const res = await app.request("/rest/getCoverArt?id=al-no-such-album&size=300&" + authQS("dave"));
    expect(res.status).toBe(200);
    expect((res.headers.get("content-type") || "").toLowerCase()).toContain("image/");
  });

  it("管理员撤销 cover.view 后,该用户取封面被 403 拦截", async () => {
    setUserPermission(U.dave, PERM.COVER_VIEW, false);
    const res = await app.request("/rest/getCoverArt?id=al-no-such-album&size=300&" + authQS("dave"));
    expect(res.status).toBe(403);
    setUserPermission(U.dave, PERM.COVER_VIEW, true);
  });

  it("管理员始终可取图(不受 COVER_VIEW 限制)", async () => {
    const res = await app.request("/rest/getCoverArt?id=al-no-such-album&size=300&" + authQS("root"));
    expect(res.status).toBe(200);
  });

  it("其余 /rest/* 端点(如 getAlbumList)同样要求鉴权", async () => {
    const res = await app.request("/rest/getAlbumList?type=newest");
    expect(res.status).toBe(401);
  });
});

// 封面安全回归:路径穿越(裸 id 直接拼路径)与 SSRF(远程封面代理)必须被拦,
// 且拦截与「找不到封面」走同一占位图路径,不向调用方泄露内网/文件系统信息。
describe("getCoverArt 安全防护", () => {
  it("路径穿越:带 ../ 的裸 id 不返回目标文件内容,仅回落到占位图", async () => {
    const res = await app.request(
      "/rest/getCoverArt?id=../../../../etc/passwd&size=300&" + authQS("root"),
    );
    expect(res.status).toBe(200);
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    expect(ct).toContain("image/");
    const body = await res.text();
    expect(body).not.toContain("root:"); // 绝不泄露 /etc/passwd 内容
  });

  it("SSRF:代理请求内网地址被拦截(不产生到内网的出站请求)", async () => {
    const res = await app.request(
      "/rest/getCoverArt?id=http://127.0.0.1:9/secret&size=300&" + authQS("root"),
    );
    expect(res.status).toBe(200);
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    expect(ct).toContain("image/"); // 与代理失败一致回落到占位图
  });
});

describe("getCoverArt 按需补封面触发", () => {
  const WEB_ID = "00000000-0000-4000-8000-000000000545";
  beforeAll(() => {
    const now = new Date().toISOString();
    sqlite.prepare("DELETE FROM songs WHERE id = ?").run(WEB_ID);
    sqlite.prepare(
      "INSERT INTO songs (id, title, artist, album, duration, path, suffix, type, cover_art, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,NULL,?,?)",
    ).run(WEB_ID, "在线无封面", "歌手", "专辑", 180, "http://example.invalid/x", "mp3", "web", now, now);
  });

  it("裸 song UUID 请求按 so- 路径触发按需补封面", async () => {
    vi.mocked(fetchCoverForSong).mockClear();
    const res = await app.request(`/rest/getCoverArt?id=${WEB_ID}&size=300&` + authQS("root"));
    expect(res.status).toBe(200);
    expect(fetchCoverForSong).toHaveBeenCalledTimes(1);
    expect((vi.mocked(fetchCoverForSong).mock.calls[0][0] as any).id).toBe(WEB_ID);
  });

  it("web 歌曲缺封面时 /rest/getSong 返回 so-<id>，让客户端请求 getCoverArt", async () => {
    const res = await app.request(`/rest/getSong?id=${WEB_ID}&` + authQS("root"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    const song = body?.["subsonic-response"]?.song || body?.song;
    expect(song?.coverArt).toBe(`so-${WEB_ID}`);
  });
});

// 2026-12-27:封面失效引用自愈。DB 里 cover_art 非空但文件不存在(如缓存目录迁移遗留)
// 时,getCoverArt 不能再被「cover_art 非空」挡住,应触发按需补封面并覆盖写回。
describe("getCoverArt 失效封面引用自愈", () => {
  const STALE_SONG = "00000000-0000-4000-8000-000000000546";
  const STALE_ALBUM = "00000000-0000-4000-8000-000000000547";
  const STALE_ARTIST = "00000000-0000-4000-8000-000000000548";
  beforeAll(() => {
    const now = new Date().toISOString();
    sqlite.prepare("DELETE FROM songs WHERE id = ?").run(STALE_SONG);
    sqlite.prepare("DELETE FROM albums WHERE id = ?").run(STALE_ALBUM);
    sqlite.prepare("DELETE FROM artists WHERE id = ?").run(STALE_ARTIST);
    sqlite.prepare("INSERT INTO artists (id,name,album_count,created_at,updated_at) VALUES (?,?,?,?,?)")
      .run(STALE_ARTIST, "失效封面歌手", 1, now, now);
    sqlite.prepare("INSERT INTO albums (id,name,artist_id,artist,year,genre,cover_art,song_count,duration,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run(STALE_ALBUM, "失效封面专辑", STALE_ARTIST, "失效封面歌手", 0, "", null, 1, 180, now, now);
    sqlite.prepare("INSERT INTO songs (id,title,artist,album,album_id,artist_id,duration,path,suffix,type,cover_art,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(STALE_SONG, "失效封面歌", "失效封面歌手", "失效封面专辑", STALE_ALBUM, STALE_ARTIST, 180, "w:s:/a.flac", "flac", "webdav", "stale-ref.jpg", now, now);
  });

  it("so- 请求:cover_art 非空但文件失效 → 仍触发按需补封面", async () => {
    vi.mocked(fetchCoverForSong).mockClear();
    const res = await app.request(`/rest/getCoverArt?id=so-${STALE_SONG}&size=300&` + authQS("root"));
    expect(res.status).toBe(200);
    expect(fetchCoverForSong).toHaveBeenCalledTimes(1);
  });

  it("al- 请求:专辑无封面且回退到失效 song 引用 → 触发按需补封面", async () => {
    vi.mocked(fetchCoverForSong).mockClear();
    const res = await app.request(`/rest/getCoverArt?id=al-${STALE_ALBUM}&size=300&` + authQS("root"));
    expect(res.status).toBe(200);
    expect(fetchCoverForSong).toHaveBeenCalledTimes(1);
  });
});
