// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { spawnSync } from "node:child_process";
import { db, initDatabase, encryptPassword } from "../../src/db/index.js";
import { users, artists, albums, songs, mediaSources } from "../../src/db/schema.js";
import { authMiddleware } from "../../src/middleware/auth.js";
import { restRoutes } from "../../src/routes/rest/index.js";
import { resolveFfmpeg, acquireTranscodeSlot, slotLimit } from "../../src/services/transcode.js";

// 真实链路:authMiddleware + restRoutes + 真实磁盘音频文件。
// 验证 OpenSubsonic `format=raw` 的**原样直出**契约:
//   · 字节必须与磁盘上原文件逐字节相同(证明没经过 ffmpeg 解码/重编码);
//   · 必须带 Content-Length 与 Accept-Ranges,并支持 Range/206(MA 的 ffmpeg seek 依赖它);
//   · **不能**占转码槽(raw 的定义就是不转码,占槽等于白烧一格并发额度);
//   · timeOffset 对 raw 无意义,必须仍出全量字节而不是被切成半首。
// 预取缓存的**命中开关**：A 方案下 MA 用 provider URI 回来要字节，走的正是
// `format=raw`，而 resolveTranscodeInput 的 ① 就是 `prefetchHit(songId)`。
// 这一条用例把「预取内存优先于磁盘」钉死（离线可跑，不依赖真机）。
const pfState = vi.hoisted(() => ({ url: "" as string }));
vi.mock("../../src/services/source/prefetchCache.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/services/source/prefetchCache.js")>();
  return {
    ...actual,
    prefetchHit: (id: string) => pfState.url || actual.prefetchHit(id),
  };
});

const app = new Hono();
app.use("/rest/*", authMiddleware);
app.route("/rest", restRoutes);

const PLAIN = "hunter2";
const CLIENT_SALT = "clientsalt123";
const authQS = () => `u=alice&t=${md5(PLAIN + CLIENT_SALT)}&s=${CLIENT_SALT}`;

const fixtureDir = path.join(os.tmpdir(), `mf-raw-fixture-${process.pid}`);
const wavPath = path.join(fixtureDir, "sine.wav");
let wavSize = 0;
let wavBytes: Buffer;

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";

  fs.mkdirSync(fixtureDir, { recursive: true });
  const r = spawnSync(resolveFfmpeg(), [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=4:sample_rate=44100",
    "-ac", "2", "-c:a", "pcm_s16le", wavPath,
  ], { encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`ffmpeg fixture 生成失败: ${r.stderr?.slice(0, 500)}`);
  }
  wavSize = fs.statSync(wavPath).size;
  wavBytes = fs.readFileSync(wavPath);

  initDatabase();
  db.insert(users).values({ id: "u1", username: "alice", password: "", salt: "salt", subsonicSalt: "subsalt", passEnc: encryptPassword(PLAIN), isAdmin: 1, isActive: 1, email: "a@b.c" }).run();
  db.insert(artists).values({ id: "ar1", name: "Test Artist" }).run();
  db.insert(albums).values({ id: "al1", name: "Test Album", artistId: "ar1", artist: "Test Artist", year: 2020, genre: "Test" }).run();
  db.insert(mediaSources).values({ id: "src", name: "Local", type: "local", enabled: 1, config: "{}" }).run();
  db.insert(songs).values([
    { id: "sw", title: "Sine", artist: "Test Artist", artistId: "ar1", album: "Test Album", albumId: "al1", duration: 4, path: `l:src:${wavPath}`, suffix: "wav", bitRate: 1411, genre: "Test", type: "local" },
  ]).run();
});

afterAll(() => {
  try { fs.rmSync(fixtureDir, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
});

async function rawStream(extraParams = "", headers: Record<string, string> = {}) {
  const q = extraParams ? `&${extraParams}` : "";
  const res = await app.request(`/rest/stream?id=sw&format=raw${q}&${authQS()}`, { headers });
  const buf = Buffer.from(await res.arrayBuffer());
  return { res, buf };
}

describe("OpenSubsonic /rest/stream format=raw 原样直出", () => {
  it("format=raw → 原始字节直出(与磁盘文件逐字节相同,无转码头)", async () => {
    const { res, buf } = await rawStream();
    expect(res.status).toBe(200);
    // 源格式 wav → audio/wav;不是管道输出的 audio/flac。
    expect(res.headers.get("content-type")).toBe("audio/wav");
    expect(res.headers.get("x-musicflow-raw")).toBe("1");
    // 转码标记必须缺席 —— 它是「走了 ffmpeg」的唯一外部信号。
    expect(res.headers.get("x-musicflow-transcoded")).toBeNull();
    // 直出知道总长 ⇒ Content-Length 必须给(管道流给不了)。
    expect(res.headers.get("content-length")).toBe(String(wavSize));
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    // 最硬的一条:逐字节相同 ⇒ 不可能经过解码/重编码。
    expect(buf.length).toBe(wavSize);
    expect(buf.equals(wavBytes)).toBe(true);
    // 顺带证明不是 FLAC 容器。
    expect(buf.subarray(0, 4).toString("ascii")).not.toBe("fLaC");
  }, 30000);

  it("format=raw 大小写不敏感（客户端可能发 RAW）", async () => {
    const res = await app.request(`/rest/stream?id=sw&format=RAW&${authQS()}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-musicflow-raw")).toBe("1");
    expect(Buffer.from(await res.arrayBuffer()).equals(wavBytes)).toBe(true);
  }, 30000);

  it("format=raw + Range → 206 切片,Content-Range 正确(MA 的 seek 靠它)", async () => {
    const { res, buf } = await rawStream("", { Range: "bytes=0-999" });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-length")).toBe("1000");
    expect(res.headers.get("content-range")).toBe(`bytes 0-999/${wavSize}`);
    expect(buf.length).toBe(1000);
    expect(buf.equals(wavBytes.subarray(0, 1000))).toBe(true);
  }, 30000);

  it("format=raw 中段 Range → 返回对应字节区间", async () => {
    const { res, buf } = await rawStream("", { Range: "bytes=1000-1999" });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes 1000-1999/${wavSize}`);
    expect(buf.equals(wavBytes.subarray(1000, 2000))).toBe(true);
  }, 30000);

  it("format=raw 越界 Range → 416 且带 bytes */total", async () => {
    const res = await app.request(`/rest/stream?id=sw&format=raw&${authQS()}`, {
      headers: { Range: `bytes=${wavSize + 10}-${wavSize + 20}` },
    });
    expect(res.status).toBe(416);
    expect(res.headers.get("content-range")).toBe(`bytes */${wavSize}`);
    await res.arrayBuffer();
  }, 30000);

  it("format=raw 不占转码槽（池占满仍 200:raw 的定义就是不转码）", async () => {
    const leases: Array<() => void> = [];
    try {
      const limit = slotLimit("pipeline");
      for (let i = 0; i < limit; i++) leases.push(await acquireTranscodeSlot("pipeline"));
      const { res, buf } = await rawStream();
      expect(res.status).toBe(200);
      expect(res.headers.get("x-musicflow-raw")).toBe("1");
      expect(buf.equals(wavBytes)).toBe(true);
    } finally {
      while (leases.length) leases.pop()!();
    }
  }, 30000);

  it("format=raw&timeOffset=2 → 仍出全量字节(timeOffset 对 raw 无意义,不得切成半首)", async () => {
    const { res, buf } = await rawStream("timeOffset=2");
    expect(res.status).toBe(200);
    expect(buf.length).toBe(wavSize);
    expect(buf.equals(wavBytes)).toBe(true);
  }, 30000);

  // A 方案的关键一环（用户 2026-12-12 定为必须项）：MA 走 provider URI 取字节时
  // 打到的是 `format=raw`，raw 的第一步是 prefetchHit —— 预取缓存必须**优先于磁盘**。
  // 用一个本地 HTTP 服务冒充 `/rest/membuf/<token>`，返回一段与磁盘完全不同的字节：
  // 拿到 MEM 就证明确实走了内存回环；拿到磁盘字节则说明预取被绕过。
  it("format=raw 命中预取 → 字节来自 membuf 回环（内存优先于磁盘）", async () => {
    const MEM = Buffer.from("MF-MEMBUF-PREFETCH-".repeat(512), "utf8");
    const srv = createServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "audio/wav",
        "content-length": String(MEM.length),
      });
      res.end(MEM);
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as AddressInfo).port;
    pfState.url = `http://127.0.0.1:${port}/rest/membuf/fake-token`;
    try {
      const { res, buf } = await rawStream();
      expect(res.status).toBe(200);
      expect(res.headers.get("x-musicflow-raw")).toBe("1");
      // 转码标记必须缺席：预取命中是纯字节搬运，不过 ffmpeg
      expect(res.headers.get("x-musicflow-transcoded")).toBeNull();
      // 最硬的一条：字节来自预取，不是磁盘上那份 wav
      expect(buf.equals(MEM)).toBe(true);
      expect(buf.equals(wavBytes)).toBe(false);
    } finally {
      pfState.url = "";
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }, 30000);
});
