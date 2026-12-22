// POST /v1/stream/probe 准备模式补测（prepare + peerId）。
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { Hono } from "hono";

const f = vi.hoisted(() => ({
  ensurePlayableStream: vi.fn(),
  getCachedPlayability: vi.fn(),
  prefetchSong: vi.fn(async () => {}),
  prefetchHit: vi.fn(() => null as string | null),
  getPrefetchSettings: vi.fn(() => ({ lookahead: 1 })),
}));

vi.mock("../../src/services/source/online/streamFallback.js", async (io) => ({
  ...(await io<Record<string, unknown>>()),
  ensurePlayableStream: f.ensurePlayableStream,
  getCachedPlayability: f.getCachedPlayability,
}));
vi.mock("../../src/services/source/prefetchCache.js", async (io) => ({
  ...(await io<Record<string, unknown>>()),
  prefetchSong: f.prefetchSong,
  prefetchHit: f.prefetchHit,
}));
vi.mock("../../src/services/source/prefetchConfig.js", async (io) => ({
  ...(await io<Record<string, unknown>>()),
  getPrefetchSettings: f.getPrefetchSettings,
}));

import { db, initDatabase } from "../../src/db/index.js";
import { users, songs } from "../../src/db/schema.js";
import { authMiddleware } from "../../src/middleware/auth.js";
import { generateToken } from "../../src/utils/auth.js";
import { registerStream } from "../../src/routes/api/stream.js";

const app = new Hono();
app.use("/v1/*", authMiddleware);
registerStream(app);

const PROBE = "/v1/stream/probe";
const adminHeaders = () => ({
  Authorization: `Bearer ${generateToken("u-probe-prepare", "admin", true)}`,
  "content-type": "application/json",
});

function post(body: unknown) {
  return app.request(PROBE, {
    method: "POST",
    headers: adminHeaders(),
    body: JSON.stringify(body),
  });
}

function seedSong(id: string, extra: any = {}) {
  db.insert(songs)
    .values({
      id,
      title: `t-${id}`,
      path: "",
      artistId: null,
      albumId: null,
      type: "local",
      url: null,
      cachePath: null,
      ...extra,
    })
    .run();
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  db.insert(users)
    .values({
      id: "u-probe-prepare",
      username: "probe-prepare",
      password: "",
      salt: "s",
      subsonicSalt: "ss",
      passEnc: "",
      isAdmin: 1,
      isActive: 1,
      email: "",
    })
    .run();
  seedSong("prep-local-1");
  seedSong("prep-local-2");
  seedSong("prep-web-ok", { type: "web", url: "https://example.com/ok.mp3" });
  seedSong("prep-web-dead", { type: "web", url: "" });
});

beforeEach(() => {
  f.ensurePlayableStream.mockReset();
  f.getCachedPlayability.mockReset();
  f.prefetchSong.mockClear();
  f.prefetchHit.mockReset();
  f.prefetchHit.mockReturnValue(null);
  f.getPrefetchSettings.mockReturnValue({ lookahead: 1 });
});

describe("probe prepare 模式", () => {
  it("旧请求体不带 prepare 时保持原字段，不触发预取", async () => {
    const res = await post({ songIds: ["prep-local-1"] });
    const env = await res.json();
    expect(env.results[0]).toMatchObject({
      songId: "prep-local-1", ok: true, local: true, verdict: "playable",
    });
    expect(env.results[0].prepared).toBeUndefined();
    expect(f.prefetchSong).not.toHaveBeenCalled();
  });

  it("prepare + peerId 对可播本地歌曲触发 prefetchSong，并返回准备态", async () => {
    const res = await post({
      songIds: ["prep-local-1"], peerId: "local:u1:c1", prepare: true,
    });
    const env = await res.json();
    expect(env.results[0]).toMatchObject({
      songId: "prep-local-1", verdict: "playable",
      prepared: true, ready: false, preparing: true,
    });
    expect(f.prefetchSong).toHaveBeenCalledWith("prep-local-1", "local:u1:c1");
  });

  it("prepare 遵守 core-prefetch.lookahead 上限（lookahead=1 只准备第一首）", async () => {
    const res = await post({
      songIds: ["prep-local-1", "prep-local-2"], peerId: "local:u1:c1", prepare: true,
    });
    const env = await res.json();
    expect(env.results[0].prepared).toBe(true);
    expect(env.results[1]).toMatchObject({ prepared: false });
    expect(f.prefetchSong).toHaveBeenCalledTimes(1);
  });

  it("已命中预取缓存时返回 ready=true 且不重复下载", async () => {
    f.prefetchHit.mockReturnValue("/rest/membuf/token");
    const res = await post({
      songIds: ["prep-local-1"], peerId: "local:u1:c1", prepare: true,
    });
    const env = await res.json();
    expect(env.results[0]).toMatchObject({ prepared: true, ready: true, preparing: false });
    expect(f.prefetchSong).not.toHaveBeenCalled();
  });

  it("web 可播歌曲 prepare 也触发预取", async () => {
    f.ensurePlayableStream.mockResolvedValue("https://example.com/ok.mp3");
    const res = await post({
      songIds: ["prep-web-ok"], peerId: "local:u1:c1", prepare: true,
    });
    const env = await res.json();
    expect(env.results[0]).toMatchObject({ verdict: "playable", prepared: true });
    expect(f.prefetchSong).toHaveBeenCalledWith("prep-web-ok", "local:u1:c1");
  });

  it("不可播歌曲不触发预取", async () => {
    f.ensurePlayableStream.mockResolvedValue(null);
    f.getCachedPlayability.mockReturnValue("unplayable");
    const res = await post({
      songIds: ["prep-web-dead"], peerId: "local:u1:c1", prepare: true,
    });
    const env = await res.json();
    expect(env.results[0]).toMatchObject({ verdict: "unplayable" });
    expect(f.prefetchSong).not.toHaveBeenCalled();
  });

  it("缺少 peerId 时安全落到 default 桶", async () => {
    const res = await post({ songIds: ["prep-local-1"], prepare: true });
    const env = await res.json();
    expect(env.results[0].prepared).toBe(true);
    expect(f.prefetchSong).toHaveBeenCalledWith("prep-local-1", "default");
  });
});
