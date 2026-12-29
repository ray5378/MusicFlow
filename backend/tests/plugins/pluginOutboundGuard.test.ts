// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "./_env.js";

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import http from "node:http";
import netMod from "net";
import { WebSocketServer } from "ws";
import { initDatabase } from "../../src/db/index.js";
import { saveFetchConfigOverride, readFetchConfigOverride } from "../../src/services/fetch/configStore.js";
import {
  checkOutboundHostAllowed,
  checkOutboundUrlAllowed,
  matchTrustedHost,
} from "../../src/utils/ssrf.js";
import { makeNetApi, makeWsApi, discoverExternalPlugins, pluginSandboxes } from "../../src/plugins/discovery.js";
import { TMP_DATA_DIR } from "./_env.js";

function trustHosts(entries: string[]) {
  const prev = readFetchConfigOverride();
  const cur = Array.isArray(prev.ssrfTrustedHosts) ? prev.ssrfTrustedHosts : [];
  saveFetchConfigOverride({ ...prev, ssrfTrustedHosts: [...new Set([...cur, ...entries])] });
}

const APP = "9.0.0";

beforeAll(() => {
  initDatabase();
});

// ==================== A. ssrf.ts 出网判定单元 ====================
describe("插件出网守卫:URL/主机端口判定", () => {
  it("公网 IP 放行,内网/回环 IP 拒绝", async () => {
    expect((await checkOutboundUrlAllowed("http://1.1.1.1/", [])).allowed).toBe(true);
    for (const u of ["http://127.0.0.1:8080/", "http://10.0.0.5/", "http://192.168.10.240:18180/", "http://169.254.169.254/"]) {
      const r = await checkOutboundUrlAllowed(u, []);
      expect(r.allowed, u).toBe(false);
      expect(String(r.reason)).toMatch(/内网|保留/);
    }
  });

  it("可信内网主机严格按 IP:端口 精确匹配(端口不同不放行)", async () => {
    expect((await checkOutboundUrlAllowed("http://192.168.10.240:18180/x", ["192.168.10.240:18180"])).allowed).toBe(true);
    expect((await checkOutboundUrlAllowed("http://192.168.10.240:18181/x", ["192.168.10.240:18180"])).allowed).toBe(false);
    expect((await checkOutboundUrlAllowed("http://192.168.10.241:18180/x", ["192.168.10.240:18180"])).allowed).toBe(false);
    // 域名解析到内网 IP 也不能借可信条目放行(可信表只接受 IP:端口)
    expect((await checkOutboundUrlAllowed("http://localhost:18180/x", ["127.0.0.1:18180"])).allowed).toBe(false);
  });

  it("IPv6 回环/ULA 拒绝;带括号的可信 IPv6:端口可放行", async () => {
    expect((await checkOutboundUrlAllowed("http://[::1]:8080/", [])).allowed).toBe(false);
    expect((await checkOutboundUrlAllowed("http://[::1]:8080/", ["[::1]:8080"])).allowed).toBe(true);
    expect((await checkOutboundUrlAllowed("http://[fd00::1]:80/", [])).allowed).toBe(false);
    expect(matchTrustedHost("::1", 8080, ["[::1]:8080"])).toBe(true);
  });

  it("非 http/https 协议(及非法 URL)拒绝", async () => {
    expect((await checkOutboundUrlAllowed("file:///etc/passwd", [])).allowed).toBe(false);
    expect((await checkOutboundUrlAllowed("ftp://1.1.1.1/", [])).allowed).toBe(false);
    expect((await checkOutboundUrlAllowed("not a url", [])).allowed).toBe(false);
  });

  it("host.ws 允许 ws/wss,但拒绝 http", async () => {
    expect((await checkOutboundUrlAllowed("ws://1.1.1.1:80/", [], { protocols: ["ws:", "wss:"] })).allowed).toBe(true);
    expect((await checkOutboundUrlAllowed("wss://1.1.1.1:443/", [], { protocols: ["ws:", "wss:"] })).allowed).toBe(true);
    expect((await checkOutboundUrlAllowed("http://1.1.1.1/", [], { protocols: ["ws:", "wss:"] })).allowed).toBe(false);
  });

  it("域名解析失败保守拒绝;非法端口拒绝", async () => {
    const r = await checkOutboundUrlAllowed("http://no-such-host.invalid/", []);
    expect(r.allowed).toBe(false);
    expect(String(r.reason)).toMatch(/解析失败|解析/);
    expect((await checkOutboundHostAllowed("127.0.0.1", 0, [])).allowed).toBe(false);
    expect((await checkOutboundHostAllowed("127.0.0.1", 70000, [])).allowed).toBe(false);
    expect((await checkOutboundHostAllowed("10.255.255.1", 9, [])).allowed).toBe(false);
  });
});

// ==================== B. host.net / host.ws 真实链路拦截 ====================
describe("插件出网守卫:host.net / host.ws 真实链路", () => {
  it("TCP 未授信回环被拦截;加入可信表后可连接", async () => {
    const server = netMod.createServer((s) => { s.on("data", (d) => s.write(d)); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as any).port;
    const api = makeNetApi();
    try {
      await expect(api.tcpConnect("127.0.0.1", port, { timeout: 500 })).rejects.toThrow(/内网访问守卫/);
      trustHosts([`127.0.0.1:${port}`]);
      const c: any = await api.tcpConnect("127.0.0.1", port, { timeout: 2000 });
      expect(c.remoteAddr).toBe(`127.0.0.1:${port}`);
      await api.tcpClose(c.socketId);
    } finally {
      api.dispose();
      server.close();
    }
  });

  it("UDP 未授信回环被拦截;加入可信表后可收发", async () => {
    const api = makeNetApi();
    try {
      const a: any = await api.udpBind({ port: 0, address: "127.0.0.1" });
      const b: any = await api.udpBind({ port: 0, address: "127.0.0.1" });
      const got: any[] = [];
      api.udpOnData(b.socketId, (d: any) => got.push(d));
      await expect(
        api.udpSend(a.socketId, Buffer.from("x").toString("base64"), { address: "127.0.0.1", port: b.port }),
      ).rejects.toThrow(/内网访问守卫/);
      trustHosts([`127.0.0.1:${b.port}`]);
      await api.udpSend(a.socketId, Buffer.from("ok").toString("base64"), { address: "127.0.0.1", port: b.port });
      await new Promise((r) => setTimeout(r, 150));
      expect(got.length).toBe(1);
      expect(Buffer.from(got[0].data, "base64").toString()).toBe("ok");
    } finally {
      api.dispose();
    }
  });

  it("WebSocket 未授信回环被拦截;加入可信表后可连接", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.on("listening", r));
    const port = (wss.address() as any).port;
    const api = makeWsApi();
    try {
      await expect(api.connect(`ws://127.0.0.1:${port}`, { timeout: 500 })).rejects.toThrow(/内网访问守卫/);
      trustHosts([`127.0.0.1:${port}`]);
      const c: any = await api.connect(`ws://127.0.0.1:${port}`, { timeout: 2000 });
      expect(c.socketId).toBeTruthy();
      await api.wsClose(c.socketId);
    } finally {
      api.dispose();
      try { wss.close(); } catch { /* ignore */ }
    }
  });
});

// ==================== C. host.http 真实链路(沙箱 env.http) ====================
describe("插件出网守卫:host.http 真实链路", () => {
  const root = path.join(TMP_DATA_DIR, `guard-http-${Date.now()}`);
  const id = "guard-http-kit";
  const manifest = {
    id, name: "Guard HTTP Kit", version: "1.0.0", type: "source",
    capabilities: ["search"], configSchema: [], permissions: ["net"],
  };

  beforeAll(async () => {
    fs.mkdirSync(path.join(root, id), { recursive: true });
    const js = `globalThis.__mfPlugin = {
      manifest: ${JSON.stringify(manifest)},
      create() { return { async search() { return { success: true, songs: [] }; } }; },
    };`;
    fs.writeFileSync(path.join(root, id, "index.js"), js, "utf8");
    fs.writeFileSync(path.join(root, id, "plugin.json"), JSON.stringify(manifest), "utf8");
    expect(await discoverExternalPlugins(APP, root)).toBe(1);
  });

  afterAll(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it("未授信内网地址被拦截返回 {ok:false,status:0};加入可信表后真实取回 200", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok-guard");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as any).port;
    const env: any = (pluginSandboxes.get(id) as any)?.env;
    expect(env?.http).toBeTruthy();
    try {
      const blocked: any = await env.http(`http://127.0.0.1:${port}/x`);
      expect(blocked).toMatchObject({ ok: false, status: 0, body: "" });
      expect(String(blocked.error)).toMatch(/内网访问守卫/);

      trustHosts([`127.0.0.1:${port}`]);
      const passed: any = await env.http(`http://127.0.0.1:${port}/x`);
      expect(passed).toMatchObject({ ok: true, status: 200, body: "ok-guard" });
    } finally {
      server.close();
    }
  });

  const envHttp = () => (pluginSandboxes.get(id) as any)?.env?.http;

  it("重定向到未授信内网:拦截且目标服务零命中", async () => {
    let bHits = 0;
    const b = http.createServer((_req, res) => { bHits++; res.writeHead(200); res.end("b"); });
    await new Promise<void>((r) => b.listen(0, "127.0.0.1", r));
    const bPort = (b.address() as any).port;
    const a = http.createServer((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${bPort}/pwn` });
      res.end();
    });
    await new Promise<void>((r) => a.listen(0, "127.0.0.1", r));
    const aPort = (a.address() as any).port;
    try {
      trustHosts([`127.0.0.1:${aPort}`]); // 只信任重定向源,不信任目标
      const r: any = await envHttp()(`http://127.0.0.1:${aPort}/go`);
      expect(r).toMatchObject({ ok: false, status: 0, body: "" });
      expect(String(r.error)).toMatch(/内网访问守卫|重定向/);
      expect(bHits).toBe(0);
    } finally {
      a.close();
      b.close();
    }
  });

  it("同源相对 Location 重定向正常跟随", async () => {
    const srv = http.createServer((req, res) => {
      if (req.url === "/r") {
        res.writeHead(302, { location: "/ok" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok-rel");
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as any).port;
    try {
      trustHosts([`127.0.0.1:${port}`]);
      const r: any = await envHttp()(`http://127.0.0.1:${port}/r`);
      expect(r).toMatchObject({ ok: true, status: 200, body: "ok-rel" });
    } finally {
      srv.close();
    }
  });

  it("跨源 307 保留 POST/body 但剥离 Authorization/Cookie", async () => {
    let seen: any = null;
    const b = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        seen = {
          method: req.method,
          body: Buffer.concat(chunks).toString("utf8"),
          authorization: req.headers.authorization ?? null,
          cookie: req.headers.cookie ?? null,
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(seen));
      });
    });
    await new Promise<void>((r) => b.listen(0, "127.0.0.1", r));
    const bPort = (b.address() as any).port;
    const a = http.createServer((_req, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${bPort}/echo` });
      res.end();
    });
    await new Promise<void>((r) => a.listen(0, "127.0.0.1", r));
    const aPort = (a.address() as any).port;
    try {
      trustHosts([`127.0.0.1:${aPort}`, `127.0.0.1:${bPort}`]);
      const r: any = await envHttp()(`http://127.0.0.1:${aPort}/go`, {
        method: "POST",
        body: "b=1",
        headers: {
          authorization: "Bearer secret",
          cookie: "sid=1",
          "content-type": "application/x-www-form-urlencoded",
        },
      });
      expect(r).toMatchObject({ ok: true, status: 200 });
      expect(seen).toEqual({ method: "POST", body: "b=1", authorization: null, cookie: null });
    } finally {
      a.close();
      b.close();
    }
  });

  it("302 的 POST 重定向改写为 GET 并丢弃 body/内容头", async () => {
    let seen: any = null;
    const srv = http.createServer((req, res) => {
      if (req.url === "/r") {
        res.writeHead(302, { location: "/echo" });
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        seen = {
          method: req.method,
          body: Buffer.concat(chunks).toString("utf8"),
          contentType: req.headers["content-type"] ?? null,
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(seen));
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as any).port;
    try {
      trustHosts([`127.0.0.1:${port}`]);
      const r: any = await envHttp()(`http://127.0.0.1:${port}/r`, {
        method: "POST",
        body: "a=2",
        headers: { "content-type": "application/json" },
      });
      expect(r).toMatchObject({ ok: true, status: 200 });
      expect(seen).toEqual({ method: "GET", body: "", contentType: null });
    } finally {
      srv.close();
    }
  });

  it("重定向环超上限被拦截;redirect:manual 时不跟随 3xx", async () => {
    let loopHits = 0;
    const srv = http.createServer((req, res) => {
      if (req.url === "/loop") {
        loopHits++;
        res.writeHead(302, { location: "/loop" });
        res.end();
        return;
      }
      res.writeHead(301, { location: "/other" });
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as any).port;
    try {
      trustHosts([`127.0.0.1:${port}`]);
      const r: any = await envHttp()(`http://127.0.0.1:${port}/loop`);
      expect(r).toMatchObject({ ok: false, status: 0, body: "" });
      expect(String(r.error)).toMatch(/重定向次数超过上限/);
      expect(loopHits).toBe(6); // 首跳 + 5 次跟随

      const m: any = await envHttp()(`http://127.0.0.1:${port}/manual`, { redirect: "manual" });
      expect(m.status).toBe(301);
      expect(m.headers?.location).toBe("/other");
    } finally {
      srv.close();
    }
  });
});
