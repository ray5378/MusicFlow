// ==================== 搜索 FTS5 trigram + 短查询窄表预筛(2026-12-15/16) ====================
// 3 字及以上查询走 songs_fts 预筛，1~2 字走 song_search_text 窄表预筛；两者都保留原
// LIKE 条件二次校验，结果必须与纯 LIKE 一致。同时锁定写入(INSERT/UPDATE/DELETE)由触发器
// 同步索引；含 LIKE 通配符查询回退 LIKE。
import "../plugins/_env.js";

import { describe, it, expect, beforeAll } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import { db, initDatabase, sqlite, encryptPassword } from "../../src/db/index.js";
import { users } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { authMiddleware } from "../../src/middleware/auth.js";
import { apiRoutes } from "../../src/routes/api/index.js";
import { songsShortQueryCondition } from "../../src/utils/searchFts.js";

const app = new Hono();
app.use("/rest/api/*", authMiddleware);
app.route("/rest/api", apiRoutes);

const PLAIN = "hunter2";
const SALT = "clientsalt123";
const authQS = () => "u=alice&t=" + md5(PLAIN + SALT) + "&s=" + SALT;

async function call(path: string) {
  const sep = path.includes("?") ? "&" : "?";
  const res = await app.request("/rest/api" + path + sep + authQS());
  return JSON.parse(await res.text());
}

const TAG = "ftsx";
const Q3 = "量子猫之";

beforeAll(() => {
  initDatabase();
  if (!db.select().from(users).where(eq(users.username, "alice")).get()) {
    db.insert(users).values({
      id: "u1", username: "alice", password: "", salt: "salt",
      subsonicSalt: "subsalt", passEnc: encryptPassword(PLAIN),
      isAdmin: 1, isActive: 1, email: "a@b.c",
    }).run();
  }
  const ready = sqlite.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='songs_fts'").get();
  expect(ready).toBeTruthy();
  const shortReady = sqlite.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='song_search_text'").get();
  expect(shortReady).toBeTruthy();
  const marker = sqlite.prepare("SELECT value FROM settings WHERE key='db.song_search_text_v1'").get() as { value?: string } | undefined;
  expect(marker?.value).toBe("1");
  const ins = sqlite.prepare(
    "INSERT INTO songs (id, title, artist, album, path, kind, created_at) VALUES (?, ?, ?, ?, ?, 'music', ?)",
  );
  ins.run(`${TAG}-1`, "量子猫之歌", "测试歌手甲", "专辑子", `${TAG}:p1`, "2026-12-15T00:00:00.000Z");
  ins.run(`${TAG}-2`, "别的歌名", "量子猫", "其他专辑", `${TAG}:p2`, "2026-12-15T00:00:00.000Z");
  // 独立的一行专供 UPDATE/DELETE 用例(测试文件内顺序会被 vitest shuffle,不得依赖执行顺序)
  ins.run(`${TAG}-3`, "可修改的歌名", "测试歌手乙", "专辑丑", `${TAG}:p3`, "2026-12-15T00:00:00.000Z");
});

describe("搜索 FTS5 预筛", () => {
  it("3 字查询:标题/歌手命中都能返回(与 LIKE 语义一致)", async () => {
    const body = await call(`/v1/songs?query=${encodeURIComponent("量子猫")}&pageSize=50`);
    const ids: string[] = body.items.map((x: any) => x.id);
    expect(ids).toContain(`${TAG}-1`);
    expect(ids).toContain(`${TAG}-2`);
    const both = sqlite.prepare(
      "SELECT COUNT(*) AS n FROM songs WHERE kind='music' AND (title LIKE ? OR artist LIKE ? OR album LIKE ?)",
    ).get("%量子猫%", "%量子猫%", "%量子猫%") as { n: number };
    expect(body.total).toBe(both.n);
  });

  it("4 字查询只命中标题", async () => {
    const body = await call(`/v1/songs?query=${encodeURIComponent(Q3)}&pageSize=50`);
    const ids: string[] = body.items.map((x: any) => x.id);
    expect(ids).toContain(`${TAG}-1`);
    expect(ids).not.toContain(`${TAG}-2`);
  });

  it("UPDATE/DELETE 由触发器同步 FTS 与短查询索引", async () => {
    sqlite.prepare("UPDATE songs SET title = ? WHERE id = ?").run("更新之后的新标题", `${TAG}-3`);
    const oldBody = await call(`/v1/songs?query=${encodeURIComponent("可修改的")}&pageSize=50`);
    expect(oldBody.items.map((x: any) => x.id)).not.toContain(`${TAG}-3`);
    const newBody = await call(`/v1/songs?query=${encodeURIComponent("更新之后的")}&pageSize=50`);
    expect(newBody.items.map((x: any) => x.id)).toContain(`${TAG}-3`);
    const shortBody = await call(`/v1/songs?query=${encodeURIComponent("更新")}&pageSize=50`);
    expect(shortBody.items.map((x: any) => x.id)).toContain(`${TAG}-3`);

    sqlite.prepare("DELETE FROM songs WHERE id = ?").run(`${TAG}-3`);
    const afterDel = await call(`/v1/songs?query=${encodeURIComponent("更新之后的")}&pageSize=50`);
    expect(afterDel.items.map((x: any) => x.id)).not.toContain(`${TAG}-3`);
    const shortAfterDel = await call(`/v1/songs?query=${encodeURIComponent("更新")}&pageSize=50`);
    expect(shortAfterDel.items.map((x: any) => x.id)).not.toContain(`${TAG}-3`);
  });

  it("2 字查询走窄表预筛,结果与纯 LIKE 一致", async () => {
    expect(songsShortQueryCondition("量子")).not.toBeNull();
    const body = await call(`/v1/songs?query=${encodeURIComponent("量子")}&pageSize=50`);
    const ids = body.items.map((x: any) => x.id);
    expect(ids).toContain(`${TAG}-1`);
    expect(ids).toContain(`${TAG}-2`);
    const both = sqlite.prepare(
      "SELECT COUNT(*) AS n FROM songs WHERE kind='music' AND (title LIKE ? OR artist LIKE ? OR album LIKE ?)",
    ).get("%量子%", "%量子%", "%量子%") as { n: number };
    expect(body.total).toBe(both.n);
  });

  it("1 字查询走窄表预筛,结果与纯 LIKE 一致", async () => {
    const body = await call(`/v1/songs?query=${encodeURIComponent("量")}&pageSize=50`);
    expect(body.items.map((x: any) => x.id)).toContain(`${TAG}-1`);
    const both = sqlite.prepare(
      "SELECT COUNT(*) AS n FROM songs WHERE kind='music' AND (title LIKE ? OR artist LIKE ? OR album LIKE ?)",
    ).get("%量%", "%量%", "%量%") as { n: number };
    expect(body.total).toBe(both.n);
  });

  it("含 LIKE 通配符的查询回退 LIKE,不被 FTS 误筛", async () => {
    expect(songsShortQueryCondition("量%")).toBeNull();
    const body = await call(`/v1/songs?query=${encodeURIComponent("别的%歌名")}&pageSize=50`);
    expect(body.items.map((x: any) => x.id)).toContain(`${TAG}-2`);
  });
});
