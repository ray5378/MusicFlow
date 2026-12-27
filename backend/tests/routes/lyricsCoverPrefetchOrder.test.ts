// 回归：歌词路由的封面预取必须排在歌词获取之后。
// 背景：tag-provider 的 QQ 请求共用一条串行节流队列，若封面预取与歌词搜索并发，
// 会互相排队把歌词请求顶到 10s 单源预算（v5.4.8 慢请求治理）。
// MUST be the first import: redirects DATA_DIR to an isolated temp dir.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, vi } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import { db, sqlite, initDatabase, encryptPassword } from "../../src/db/index.js";
import { users } from "../../src/db/schema.js";
import { authMiddleware } from "../../src/middleware/auth.js";
import { restRoutes } from "../../src/routes/rest/index.js";

const H = vi.hoisted(() => ({
  events: [] as string[],
  releaseLyrics: null as null | (() => void),
}));

vi.mock("../../src/services/lyrics.js", async (imp) => {
  const real: any = await imp();
  const waitLyrics = async () => {
    H.events.push("lyrics-start");
    await new Promise<void>((r) => {
      H.releaseLyrics = r;
    });
    H.events.push("lyrics-done");
    return [{ time: 0, text: "line" }];
  };
  return {
    ...real,
    getLyricsForSong: waitLyrics,
    getLyricsForSongId: waitLyrics,
  };
});

vi.mock("../../src/services/covers.js", async (imp) => {
  const real: any = await imp();
  return {
    ...real,
    prefetchCoverForSong: () => {
      H.events.push("prefetch-cover");
    },
  };
});

const app = new Hono();
app.use("/rest/*", authMiddleware);
app.route("/rest", restRoutes);

const PW = "hunter2";
const SALT = "clientsalt123";
const authQS = () => `u=alice&t=${md5(PW + SALT)}&s=${SALT}`;
const SONG_ID = "00000000-0000-4000-8000-000000000581";

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  db.insert(users).values({
    id: "u-order",
    username: "alice",
    password: "",
    salt: "salt",
    subsonicSalt: "subsalt",
    passEnc: encryptPassword(PW),
    isAdmin: 1,
    isActive: 1,
    email: "a@b.c",
  }).run();
  const now = new Date().toISOString();
  sqlite.prepare("DELETE FROM songs WHERE id = ?").run(SONG_ID);
  sqlite.prepare(
    "INSERT INTO songs (id, title, artist, album, duration, path, suffix, type, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
  ).run(SONG_ID, "在线歌", "歌手", "专辑", 180, "http://example.invalid/x", "mp3", "web", now, now);
});

async function waitForLyricsStart() {
  for (let i = 0; i < 100 && !H.releaseLyrics; i++) {
    await new Promise((r) => setTimeout(r, 2));
  }
  expect(H.releaseLyrics).not.toBeNull();
}

describe("getLyrics 路由：歌词完成后再触发封面预取", () => {
  it("getLyricsBySongId：歌词返回前不触发封面预取，完成后才触发", async () => {
    H.events.length = 0;
    H.releaseLyrics = null;
    const pending = app.request(`/rest/getLyricsBySongId?id=${SONG_ID}&${authQS()}`);
    await waitForLyricsStart();
    // 歌词仍在途时不得触发封面预取（避免并发抢 QQ 串行队列）。
    expect(H.events).toEqual(["lyrics-start"]);
    H.releaseLyrics?.();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(H.events).toEqual(["lyrics-start", "lyrics-done", "prefetch-cover"]);
  });

  it("getLyrics：同样在歌词完成后才触发封面预取", async () => {
    H.events.length = 0;
    H.releaseLyrics = null;
    const qs = `title=${encodeURIComponent("在线歌")}&artist=${encodeURIComponent("歌手")}&${authQS()}`;
    const pending = app.request(`/rest/getLyrics?${qs}`);
    await waitForLyricsStart();
    expect(H.events).toEqual(["lyrics-start"]);
    H.releaseLyrics?.();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(H.events).toEqual(["lyrics-start", "lyrics-done", "prefetch-cover"]);
  });
});
