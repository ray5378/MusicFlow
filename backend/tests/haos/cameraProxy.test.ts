// HAOS 摄像头 HLS 代理单测:mock HA HTTP 服务 + rewrite/白名单/失败路径。
import "../plugins/_env.js";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { gzipSync } from "node:zlib";
import { Readable } from "node:stream";
import {
  HaosCameraProxy,
  HaosCameraNoStreamError,
  isSafeHlsRelPath,
  resolveStreamUrl,
  rewriteM3u8,
} from "../../src/services/haos/cameraProxy.js";
import type { HaosConfig } from "../../src/services/haos/types.js";

function cfg(url: string, token = "secret-token"): HaosConfig {
  return { configured: true, url, wsUrl: url.replace(/^http/, "ws"), token, allowSelfSigned: false };
}

async function bodyToBuffer(body: Buffer | Readable): Promise<Buffer> {
  if (Buffer.isBuffer(body)) return body;
  const chunks: Buffer[] = [];
  for await (const c of body) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

describe("HAOS 摄像头代理(纯函数)", () => {
  it("resolveStreamUrl 仅接受 HA 同源且 /api/hls/ 前缀", () => {
    const c = cfg("http://192.168.1.5:8123");
    expect(resolveStreamUrl("/api/hls/abc/master_playlist.m3u8", c).pathname).toBe("/api/hls/abc/master_playlist.m3u8");
    expect(() => resolveStreamUrl("http://evil.com/api/hls/x.m3u8", c)).toThrow(HaosCameraNoStreamError);
    expect(() => resolveStreamUrl("http://192.168.1.5:8123/api/states", c)).toThrow(HaosCameraNoStreamError);
    expect(() => resolveStreamUrl("http://192.168.1.5:8123/api/hls/../config", c)).toThrow(HaosCameraNoStreamError);
  });

  it("isSafeHlsRelPath 拒绝越权路径", () => {
    expect(isSafeHlsRelPath("abc/playlist.m3u8")).toBe(true);
    expect(isSafeHlsRelPath("seg.ts")).toBe(true);
    expect(isSafeHlsRelPath("../etc/passwd")).toBe(false);
    expect(isSafeHlsRelPath("/api/hls/x")).toBe(false);
    expect(isSafeHlsRelPath("a\\b")).toBe(false);
    expect(isSafeHlsRelPath("")).toBe(false);
  });

  it("rewriteM3u8 重写 URI 行与 URI= 属性,保留外部/data URI", () => {
    const upstream = new URL("http://ha.local:8123/api/hls/abc/master_playlist.m3u8");
    const text = [
      "#EXTM3U",
      "#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"",
      "#EXT-X-MAP:URI=\"/api/hls/abc/init.mp4\"",
      "playlist.m3u8?token=1",
      "http://other.com/x.ts",
      "data:text/plain,abc",
    ].join("\n");
    const out = rewriteM3u8(text, upstream, "hls/");
    expect(out).toContain('URI="hls/abc/key.bin"');
    expect(out).toContain('URI="hls/abc/init.mp4"');
    expect(out).toContain("\nhls/abc/playlist.m3u8?token=1\n");
    expect(out).toContain("http://other.com/x.ts");
    expect(out).toContain("data:text/plain,abc");
  });

  it("rewriteM3u8 传入 currentRel 时按代理目录生成相对引用", () => {
    const masterUp = new URL("http://ha.local:8123/api/hls/abc/master_playlist.m3u8");
    const masterOut = rewriteM3u8("#EXTM3U\nplaylist.m3u8\n", masterUp, "hls/", "master.m3u8");
    expect(masterOut).toContain("\nabc/playlist.m3u8\n");
    const playlistUp = new URL("http://ha.local:8123/api/hls/abc/playlist.m3u8");
    const playlistOut = rewriteM3u8(
      "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\"\n#EXTINF:2,\nseg.ts\n",
      playlistUp,
      "hls/",
      "abc/playlist.m3u8",
    );
    expect(playlistOut).toContain('URI="key.bin"');
    expect(playlistOut).toContain("\nseg.ts\n");
    expect(playlistOut).not.toContain("hls/");
  });

  it("rewriteM3u8 透传 MF media-ticket query 到子清单/分片,避免 hls.js 401 空转", () => {
    const masterUp = new URL("http://ha.local:8123/api/hls/abc/master_playlist.m3u8?token=mf-ticket");
    const masterOut = rewriteM3u8("#EXTM3U\nplaylist.m3u8\n", masterUp, "hls/", "master.m3u8", "?token=mf-ticket");
    expect(masterOut).toContain("\nabc/playlist.m3u8?token=mf-ticket\n");
    const playlistUp = new URL("http://ha.local:8123/api/hls/abc/playlist.m3u8?token=mf-ticket");
    const playlistOut = rewriteM3u8(
      '#EXTM3U\n#EXT-X-KEY:URI="key.bin?token=ha-sig"\n#EXTINF:2,\nseg.ts?token=ha-sig\n',
      playlistUp,
      "hls/",
      "abc/playlist.m3u8",
      "?token=mf-ticket",
    );
    expect(playlistOut).toContain('URI="key.bin?token=mf-ticket"');
    expect(playlistOut).toContain("\nseg.ts?token=mf-ticket\n");
    expect(playlistOut).not.toContain("ha-sig");
  });
});

describe("HAOS 摄像头代理(本地 mock HA)", () => {
  let server: http.Server;
  let baseUrl = "";
  let streamVersion = 1;
  let masterHits = 0;
  let snapshotHits = 0;
  let lastAuth = "";
  let segBytes = Buffer.from([1, 2, 3, 4, 5]);
  const jpegBytes = Buffer.from(
    "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPDs0NDT/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==",
    "base64",
  );
  let handler: (req: http.IncomingMessage, res: http.ServerResponse) => void;

  beforeAll(async () => {
    handler = (req, res) => {
      lastAuth = String(req.headers.authorization || "");
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/api/hls/gz/master_playlist.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl", "content-encoding": "gzip" });
        res.end(gzipSync(Buffer.from("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nplaylist.m3u8\n")));
        return;
      }
      if (u.pathname === `/api/hls/v${streamVersion}/master_playlist.m3u8`) {
        masterHits++;
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end([
          "#EXTM3U",
          "#EXT-X-VERSION:6",
          "#EXT-X-STREAM-INF:BANDWIDTH=800000",
          "playlist.m3u8",
          "",
        ].join("\n"));
        return;
      }
      if (u.pathname === "/api/hls/v2/master_playlist.m3u8") {
        masterHits++;
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nplaylist.m3u8\n");
        return;
      }
      if (u.pathname === "/api/hls/v1/playlist.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
        res.end("#EXTM3U\n#EXTINF:2.0,\nseg1.ts\n");
        return;
      }
      if (u.pathname === "/api/hls/v1/seg1.ts") {
        res.writeHead(200, { "content-type": "video/mp2t" });
        res.end(segBytes);
        return;
      }
      if (u.pathname === "/api/hls/v1/gone.ts") {
        res.writeHead(410, { "content-type": "text/plain" });
        res.end("gone");
        return;
      }
      if (u.pathname === "/api/camera_proxy_stream/camera.ok") {
        res.writeHead(200, { "content-type": "multipart/x-mixed-replace; boundary=frame" });
        res.end(Buffer.from(jpegBytes));
        return;
      }
      if (u.pathname === "/api/camera_proxy_stream/camera.gone") {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("no cam");
        return;
      }
      if (u.pathname === "/api/camera_proxy/camera.ok") {
        snapshotHits++;
        res.writeHead(200, { "content-type": "image/jpeg" });
        res.end(jpegBytes);
        return;
      }
      if (u.pathname === "/api/camera_proxy/camera.gone") {
        snapshotHits++;
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("no cam");
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    };
    server = http.createServer((req, res) => handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as any;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("master.m3u8 取流 → 重写 → 分片流式转发,带 Bearer 令牌", async () => {
    streamVersion = 1;
    masterHits = 0;
    const proxy = new HaosCameraProxy({
      getStreamUrl: async () => `/api/hls/v${streamVersion}/master_playlist.m3u8`,
      getConfig: () => cfg(baseUrl),
    });
    try {
      const r1 = await proxy.proxy("camera.front", "master.m3u8");
      expect(r1.status).toBe(200);
      expect(String(r1.headers["content-type"])).toContain("mpegurl");
      const text = (await bodyToBuffer(r1.body)).toString("utf8");
      expect(text).toContain("v1/playlist.m3u8");
      expect(text).not.toContain("hls/v1/playlist.m3u8");
      expect(lastAuth).toBe("Bearer secret-token");

      const r2 = await proxy.proxy("camera.front", "v1/playlist.m3u8");
      const text2 = (await bodyToBuffer(r2.body)).toString("utf8");
      expect(text2).toContain("seg1.ts");
      expect(text2).not.toContain("hls/v1/seg1.ts");

      const r3 = await proxy.proxy("camera.front", "v1/seg1.ts");
      expect(r3.status).toBe(200);
      expect(String(r3.headers["content-type"])).toBe("video/mp2t");
      expect(await bodyToBuffer(r3.body)).toEqual(segBytes);
      // 同一实体的流地址应命中缓存
      expect(masterHits).toBe(1);
    } finally {
      proxy.dispose();
    }
  });

  it("上游 404 时清缓存重取一次流地址并成功", async () => {
    streamVersion = 1;
    let calls = 0;
    const proxy = new HaosCameraProxy({
      getStreamUrl: async () => { calls++; return `/api/hls/v${calls === 1 ? 1 : 2}/master_playlist.m3u8`; },
      getConfig: () => cfg(baseUrl),
    });
    const prev = handler;
    try {
      // v1 路径在服务器上 404 → 触发强制重取 → v2 成功
      handler = (req, res) => {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        if (u.pathname === "/api/hls/v2/master_playlist.m3u8") {
          res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
          res.end("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nplaylist.m3u8\n");
        } else {
          res.writeHead(404);
          res.end("not found");
        }
      };
      const r = await proxy.proxy("camera.front", "master.m3u8");
      expect(r.status).toBe(200);
      expect(calls).toBe(2);
    } finally {
      handler = prev;
      proxy.dispose();
    }
  });

  it("master 上游失败抛 HAOS_CAMERA_NO_STREAM;分片非 2xx 透传状态", async () => {
    const proxy = new HaosCameraProxy({
      getStreamUrl: async () => "/api/hls/missing/master_playlist.m3u8",
      getConfig: () => cfg(baseUrl),
    });
    try {
      await expect(proxy.proxy("camera.front", "master.m3u8")).rejects.toBeInstanceOf(HaosCameraNoStreamError);
      const r = await proxy.proxy("camera.front", "v1/gone.ts");
      expect(r.status).toBe(410);
      await expect(proxy.proxy("camera.front", "../etc/passwd")).rejects.toBeInstanceOf(HaosCameraNoStreamError);
    } finally {
      proxy.dispose();
    }
  });

  it("上游 m3u8 带 gzip Content-Encoding 时先解压再重写", async () => {
    const proxy = new HaosCameraProxy({
      getStreamUrl: async () => "/api/hls/gz/master_playlist.m3u8",
      getConfig: () => cfg(baseUrl),
    });
    try {
      const r = await proxy.proxy("camera.front", "master.m3u8");
      expect(r.status).toBe(200);
      const text = (await bodyToBuffer(r.body)).toString("utf8");
      expect(text).toContain("#EXTM3U");
      expect(text).toContain("gz/playlist.m3u8");
    } finally {
      proxy.dispose();
    }
  });

  it("流地址不在 /api/hls/ 或跨源时拒绝", async () => {
    const proxy = new HaosCameraProxy({
      getStreamUrl: async () => "http://evil.example/api/hls/x.m3u8",
      getConfig: () => cfg(baseUrl),
    });
    try {
      await expect(proxy.proxy("camera.front", "master.m3u8")).rejects.toBeInstanceOf(HaosCameraNoStreamError);
    } finally {
      proxy.dispose();
    }
  });

  it("proxyMjpeg 透传 multipart 流与 Bearer 令牌(对齐 HA computeMJPEGStreamUrl)", async () => {
    const proxy = new HaosCameraProxy({
      getStreamUrl: async () => "/api/hls/v1/master_playlist.m3u8",
      getConfig: () => cfg(baseUrl),
    });
    try {
      const result = await proxy.proxyMjpeg("camera.ok");
      expect(result.status).toBe(200);
      expect(String(result.headers["content-type"])).toContain("multipart/x-mixed-replace");
      expect(lastAuth).toBe("Bearer secret-token");
      const buf = await bodyToBuffer(result.body);
      expect(buf.length).toBeGreaterThan(0);
    } finally {
      proxy.dispose();
    }
  });

  it("proxyMjpeg 上游 404 时报 HaosCameraNoStreamError", async () => {
    const proxy = new HaosCameraProxy({
      getStreamUrl: async () => "/api/hls/v1/master_playlist.m3u8",
      getConfig: () => cfg(baseUrl),
    });
    try {
      await expect(proxy.proxyMjpeg("camera.gone")).rejects.toBeInstanceOf(HaosCameraNoStreamError);
    } finally {
      proxy.dispose();
    }
  });

  it("proxySnapshot 取单帧 JPEG、带 Bearer 与 no-store,短缓存/单飞去重避免重复抓帧", async () => {
    snapshotHits = 0;
    const proxy = new HaosCameraProxy({
      getStreamUrl: async () => "/api/hls/v1/master_playlist.m3u8",
      getConfig: () => cfg(baseUrl),
    });
    try {
      const [r1, r2] = await Promise.all([
        proxy.proxySnapshot("camera.ok"),
        proxy.proxySnapshot("camera.ok"),
      ]);
      expect(r1.status).toBe(200);
      expect(r1.headers["content-type"]).toBe("image/jpeg");
      expect(r1.headers["cache-control"]).toBe("no-store");
      expect(lastAuth).toBe("Bearer secret-token");
      expect(await bodyToBuffer(r1.body)).toEqual(jpegBytes);
      expect(await bodyToBuffer(r2.body)).toEqual(jpegBytes);
      // 并发单飞 + 3s 短缓存:只打一次 HA
      const r3 = await proxy.proxySnapshot("camera.ok");
      expect(await bodyToBuffer(r3.body)).toEqual(jpegBytes);
      expect(snapshotHits).toBe(1);
    } finally {
      proxy.dispose();
    }
  });

  it("proxySnapshot 上游 404 时报 HaosCameraNoStreamError", async () => {
    const proxy = new HaosCameraProxy({
      getStreamUrl: async () => "/api/hls/v1/master_playlist.m3u8",
      getConfig: () => cfg(baseUrl),
    });
    try {
      await expect(proxy.proxySnapshot("camera.gone")).rejects.toBeInstanceOf(HaosCameraNoStreamError);
    } finally {
      proxy.dispose();
    }
  });

  it("上游响应头后未结束即 close 时快照请求及时失败且不滞留单飞 Promise", async () => {
    let hits = 0;
    const proxy = new HaosCameraProxy({
      getStreamUrl: async () => "/api/hls/v1/master_playlist.m3u8",
      getConfig: () => cfg(baseUrl),
      requestImpl: async () => {
        hits += 1;
        const stream = new Readable({ read() {} });
        // 不发 data/end/error,直接关闭:模拟上游在响应头之后连接重置
        queueMicrotask(() => stream.destroy());
        return { status: 200, headers: { "content-type": "image/jpeg" }, stream };
      },
    });
    try {
      await expect(proxy.proxySnapshot("camera.abrupt")).rejects.toThrow("快照 流意外中断");
      await expect(proxy.proxySnapshot("camera.abrupt")).rejects.toThrow("快照 流意外中断");
      // 若 collectStream 未监听 close,第二次请求会复用挂起的单飞 Promise 而超时
      expect(hits).toBe(2);
    } finally {
      proxy.dispose();
    }
  });
});
