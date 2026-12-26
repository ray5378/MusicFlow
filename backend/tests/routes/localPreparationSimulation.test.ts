// 模拟验证：/v1/stream/probe prepare 走真实 prefetchCache 字节预取 + 完整性判官。
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { Hono } from "hono";

const f = vi.hoisted(() => ({
  ensurePlayableStream: vi.fn(async () => "https://sim.local/a.flac"),
  getCachedPlayability: vi.fn(() => null as string | null),
}));

vi.mock("../../src/services/source/online/streamFallback.js", async (io) => ({
  ...(await io<Record<string, unknown>>()),
  ensurePlayableStream: f.ensurePlayableStream,
  getCachedPlayability: f.getCachedPlayability,
}));
vi.mock("music-metadata", () => ({
  parseBuffer: async () => ({ format: { duration: 200, bitrate: 0, container: "flac" }, common: {} }),
}));

import { db, initDatabase } from "../../src/db/index.js";
import { users, songs } from "../../src/db/schema.js";
import { authMiddleware } from "../../src/middleware/auth.js";
import { generateToken } from "../../src/utils/auth.js";
import { registerStream } from "../../src/routes/api/stream.js";
import {
  bindLoopbackBase,
  prefetchHit,
  prefetchStats,
  releasePrefetchBucket,
  resetPrefetchForTest,
} from "../../src/services/source/prefetchCache.js";
import {
  resetContentJudgeSettings,
  setContentJudgeSettings,
} from "../../src/services/contentJudge/config.js";

const app = new Hono();
app.use("/v1/*", authMiddleware);
registerStream(app);
const PROBE = "/v1/stream/probe";
const auth = () => ({
  Authorization: `Bearer ${generateToken("u-sim-prep", "admin", true)}`,
  "content-type": "application/json",
});
const post = (body: unknown) => app.request(PROBE, { method: "POST", headers: auth(), body: JSON.stringify(body) });

let fetchCalls = 0;
function installFetchStub() {
  fetchCalls = 0;
  vi.stubGlobal("fetch", vi.fn(async () => {
    fetchCalls++;
    const head = Buffer.from("fLaC", "latin1");
    const body = Buffer.concat([head, Buffer.alloc(128 * 1024 - head.length, 0x20)]);
    let sent = false;
    return {
      status: 200,
      headers: { get: () => null },
      body: {
        getReader: () => ({
          read: async () => {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: body };
          },
          cancel: async () => {},
        }),
        cancel: async () => {},
      },
    };
  }));
}

async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("waitFor 超时");
    await new Promise((r) => setTimeout(r, 10));
  }
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  // 本文件 mock 音频无标签；准备机制用例默认允许无标签播放（无标签默认拒绝在判官单测覆盖）。
  resetContentJudgeSettings();
  setContentJudgeSettings({ allowTaglessPlayback: true });
  bindLoopbackBase(() => "http://127.0.0.1:1");
  db.insert(users)
    .values({
      id: "u-sim-prep", username: "sim-prep", password: "", salt: "s", subsonicSalt: "ss",
      passEnc: "", isAdmin: 1, isActive: 1, email: "",
    })
    .run();
  db.insert(songs)
    .values({
      id: "sim-web-1", title: "sim", path: "", artistId: null, albumId: null,
      type: "web", url: "https://sim.local/a.flac", cachePath: null, duration: 200, suffix: "flac",
    })
    .run();
});

afterAll(() => {
  resetContentJudgeSettings();
});

beforeEach(() => {
  resetPrefetchForTest();
  f.ensurePlayableStream.mockClear();
  f.getCachedPlayability.mockClear();
  installFetchStub();
});

describe("模拟验证：本机服务端提前准备", () => {
  it("probe prepare 触发真实整曲预取：先 preparing，字节落地后 ready=true 且不重复下载", async () => {
    const r1 = await (await post({
      songIds: ["sim-web-1"], peerId: "local:sim:c1", prepare: true,
    })).json();
    expect(r1.results[0]).toMatchObject({
      songId: "sim-web-1", verdict: "playable",
      prepared: true, ready: false, preparing: true,
    });
    await waitFor(() => prefetchHit("sim-web-1") !== null);

    const r2 = await (await post({
      songIds: ["sim-web-1"], peerId: "local:sim:c1", prepare: true,
    })).json();
    expect(r2.results[0]).toMatchObject({
      songId: "sim-web-1", verdict: "playable",
      prepared: true, ready: true, preparing: false,
    });
    expect(fetchCalls).toBe(1);
  });

  it("停止/清队列释放 bucket 后内存回收；多轮准备/释放无异常并记录 heap/RSS", async () => {
    const MB = 1024 * 1024;
    const before = process.memoryUsage();
    let released = { songs: 0, bytes: 0 };
    for (let i = 0; i < 10; i++) {
      const r = await (await post({
        songIds: ["sim-web-1"], peerId: "local:sim:cycle", prepare: true,
      })).json();
      expect(r.results[0]).toMatchObject({ prepared: true, preparing: true });
      await waitFor(() => prefetchHit("sim-web-1") !== null);
      released = releasePrefetchBucket("local:sim:cycle");
      expect(released.songs).toBe(1);
      expect(released.bytes).toBeGreaterThan(0);
      expect(prefetchHit("sim-web-1")).toBeNull();
    }
    const after = process.memoryUsage();
    expect(prefetchStats()).toMatchObject({ cached: 0, inflight: 0, queued: 0, running: 0 });
    console.log(
      `[sim] 10 轮 prepare/release 完成：heap ${Math.round(before.heapUsed / MB)}→${Math.round(after.heapUsed / MB)}MB，` +
      `rss=${Math.round(after.rss / MB)}MB，末轮释放=${released.bytes}B`,
    );
  });
});
