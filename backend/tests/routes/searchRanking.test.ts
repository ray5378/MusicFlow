// ==================== 搜索相关度排序(2026-12-02) ====================
// 240 实测:搜「泪海」命中 53 首,旧排序按标题字面序返回,专辑名叫《泪海》但歌名
// 无关的曲目霸占前 14 条,真正的《泪海》排第 15 —— 客户端本地搜索只取 12 条时
// 完全看不到原唱。这里锁定新排序:完全命中 > 前缀 > 包含,并覆盖专辑/歌手/歌单。
import "../plugins/_env.js";

import { describe, it, expect, beforeAll } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import { db, initDatabase, sqlite, encryptPassword } from "../../src/db/index.js";
import { users } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { authMiddleware } from "../../src/middleware/auth.js";
import { apiRoutes } from "../../src/routes/api/index.js";

const app = new Hono();
app.use("/rest/api/*", authMiddleware);
app.route("/rest/api", apiRoutes);

const PLAIN = "hunter2";
const SALT = "clientsalt123";
const authQS = () => "u=alice&t=" + md5(PLAIN + SALT) + "&s=" + SALT;

async function call(path: string) {
  const sep = path.includes("?") ? "&" : "?";
  const res = await app.request("/rest/api" + path + sep + authQS());
  const text = await res.text();
  try { return JSON.parse(text); } catch { return null; }
}

const TAG = "rk";
const Q = "泪海";

beforeAll(() => {
  initDatabase();
  if (!db.select().from(users).where(eq(users.username, "alice")).get()) {
    db.insert(users).values({
      id: "u1", username: "alice", password: "", salt: "salt",
      subsonicSalt: "subsalt", passEnc: encryptPassword(PLAIN),
      isAdmin: 1, isActive: 1, email: "a@b.c",
    }).run();
  }
  const now = "2026-12-02T00:00:00.000Z";

  // 歌手:完全命中 / 前缀 / 包含
  const insArtist = sqlite.prepare("INSERT INTO artists (id, name, created_at) VALUES (?, ?, ?)");
  insArtist.run(`${TAG}-ar1`, Q, now);
  insArtist.run(`${TAG}-ar2`, `${Q}乐队`, now);
  insArtist.run(`${TAG}-ar3`, `谁的${Q}`, now);

  // 专辑:完全命中 / 歌手完全命中 / 名称前缀
  const insAlbum = sqlite.prepare("INSERT INTO albums (id, name, artist, created_at) VALUES (?, ?, ?, ?)");
  insAlbum.run(`${TAG}-al1`, Q, "许茹芸", now);
  insAlbum.run(`${TAG}-al2`, `其他专辑`, Q, now);
  insAlbum.run(`${TAG}-al3`, `${Q} (Deluxe)`, "许茹芸", now);
  insAlbum.run(`${TAG}-al4`, `${Q}精选`, "群星", now);

  // 歌曲:
  //  s1 歌名完全命中(必须第一)
  //  s2 歌手完全命中
  //  s3/s4 歌名前缀
  //  s5/s6 只有专辑命中(旧排序会排到前面)
  const insSong = sqlite.prepare(
    `INSERT INTO songs (id, title, artist, album, duration, path, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  insSong.run(`${TAG}-s1`, Q, "许茹芸", Q, 290, `${TAG}:p1`, now);
  insSong.run(`${TAG}-s2`, "独角戏", Q, "其他", 260, `${TAG}:p2`, now);
  insSong.run(`${TAG}-s3`, `${Q} (Live)`, "许茹芸", Q, 300, `${TAG}:p3`, now);
  insSong.run(`${TAG}-s4`, `${Q}伴奏`, "群星", "其他", 280, `${TAG}:p4`, now);
  insSong.run(`${TAG}-s5`, "不要用我的爱来伤害我", "许茹芸", Q, 270, `${TAG}:p5`, now);
  insSong.run(`${TAG}-s6`, "八月一日加减法", "许茹芸", Q, 250, `${TAG}:p6`, now);

  // 歌单:完全命中 / 前缀 / 包含
  const insPl = sqlite.prepare(
    `INSERT INTO playlists (id, name, owner_id, is_public, kind, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'music', ?, ?)`,
  );
  insPl.run(`${TAG}-pl1`, Q, "u1", 1, now, now);
  insPl.run(`${TAG}-pl2`, `${Q}收藏`, "u1", 1, now, now);
  insPl.run(`${TAG}-pl3`, `我的${Q}`, "u1", 1, now, now);
});

describe("搜索相关度排序", () => {
  it("歌曲:歌名完全命中排第一,专辑命中的排在其后", async () => {
    const body = await call(`/v1/songs?query=${encodeURIComponent(Q)}&pageSize=50`);
    const titles: string[] = body.items.map((x: any) => x.title);
    expect(titles[0]).toBe(Q);
    const exact = titles.indexOf(Q);
    const artistExact = titles.indexOf("独角戏");
    const albumOnly1 = titles.indexOf("不要用我的爱来伤害我");
    const albumOnly2 = titles.indexOf("八月一日加减法");
    expect(artistExact).toBeGreaterThan(exact);
    expect(albumOnly1).toBeGreaterThan(artistExact);
    expect(albumOnly2).toBeGreaterThan(artistExact);
    // 前缀命中的两首必须早于「只有专辑命中」的两首
    expect(titles.indexOf(`${Q} (Live)`)).toBeLessThan(albumOnly1);
    expect(titles.indexOf(`${Q}伴奏`)).toBeLessThan(albumOnly1);
  });

  it("专辑:名称完全命中排第一", async () => {
    const body = await call(`/v1/albums?query=${encodeURIComponent(Q)}&pageSize=50`);
    const names: string[] = body.items.map((x: any) => x.name);
    expect(names[0]).toBe(Q);
    expect(names.indexOf(`其他专辑`)).toBeGreaterThan(0);
    expect(names.indexOf(`${Q} (Deluxe)`)).toBeGreaterThan(names.indexOf(`其他专辑`));
  });

  it("歌手:名称完全命中排第一", async () => {
    const body = await call(`/v1/artists?query=${encodeURIComponent(Q)}&pageSize=50`);
    const names: string[] = body.items.map((x: any) => x.name);
    expect(names[0]).toBe(Q);
    expect(names.indexOf(`${Q}乐队`)).toBeGreaterThan(0);
  });

  it("歌单:名称完全命中排第一", async () => {
    const body = await call(`/v1/playlists?query=${encodeURIComponent(Q)}&pageSize=50`);
    const names: string[] = body.items.map((x: any) => x.name);
    expect(names[0]).toBe(Q);
    expect(names.indexOf(`${Q}收藏`)).toBeGreaterThan(0);
    expect(names.indexOf(`我的${Q}`)).toBeGreaterThan(names.indexOf(`${Q}收藏`));
  });

  it("显式 sortField 仍然生效(不被相关度覆盖)", async () => {
    const body = await call(`/v1/songs?query=${encodeURIComponent(Q)}&pageSize=50&sortField=name&order=desc`);
    const titles: string[] = body.items.map((x: any) => x.title);
    const sorted = [...titles].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    expect(titles).toEqual(sorted);
  });
});
