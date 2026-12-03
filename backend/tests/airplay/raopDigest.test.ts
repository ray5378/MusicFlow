// [B08] RAOP 访问密码:Digest 挑战解析 / Authorization 计算 / 401 重发。
//
// 真机握手不可依赖,这里用本地 TCP 假接收端复现「先 401 再 200」,
// 逐字节断言第二次请求带上了正确的 Digest 头。
import * as net from "node:net";
import { createHash } from "node:crypto";
import { describe, it, expect } from "vitest";
import {
  RaopPlayer,
  RaopRtspError,
  buildDigestAuthorization,
  parseDigestChallenge,
} from "../../src/services/airplay/raop.js";

const md5hex = (s: string) => createHash("md5").update(s, "utf8").digest("hex");

/** 把 `Authorization: Digest k="v", ...` 解析成键值对(测试侧独立实现,不复用被测解析器)。 */
function parseAuthHeader(value: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|([^,\s]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(value)) !== null) out[m[1]] = m[2] !== undefined ? m[2] : m[3];
  return out;
}

describe("Digest 挑战解析", () => {
  it("解析 realm/nonce,无 qop 的旧式挑战", () => {
    const ch = parseDigestChallenge('Digest realm="raop", nonce="abc"');
    expect(ch).toMatchObject({ realm: "raop", nonce: "abc" });
    expect(ch?.qop).toBeUndefined();
  });

  it("解析 qop/opaque/algorithm", () => {
    const ch = parseDigestChallenge('Digest realm="raop", nonce="n", qop="auth", opaque="op", algorithm=MD5');
    expect(ch).toMatchObject({ realm: "raop", nonce: "n", qop: "auth", opaque: "op", algorithm: "MD5" });
  });

  it("非 Digest / 缺 nonce ⇒ null", () => {
    expect(parseDigestChallenge("Basic realm=x")).toBeNull();
    expect(parseDigestChallenge('Digest realm="raop"')).toBeNull();
    expect(parseDigestChallenge(undefined)).toBeNull();
  });
});

describe("Digest Authorization 计算", () => {
  it("无 qop:response = md5(HA1:nonce:HA2)", () => {
    const ch = parseDigestChallenge('Digest realm="raop", nonce="n1"')!;
    const uri = "rtsp://192.168.1.9:5000/0000000001";
    const header = buildDigestAuthorization(ch, { method: "ANNOUNCE", uri, password: "pw" });
    expect(header.startsWith("Digest ")).toBe(true);
    const f = parseAuthHeader(header.slice("Digest ".length));
    expect(f).toMatchObject({ username: "iTunes", realm: "raop", nonce: "n1", uri });
    const ha1 = md5hex("iTunes:raop:pw");
    const ha2 = md5hex(`ANNOUNCE:${uri}`);
    expect(f.response).toBe(md5hex(`${ha1}:n1:${ha2}`));
    expect(f.qop).toBeUndefined();
  });

  it("qop=auth:response 含 nc/cnonce,并透传 opaque", () => {
    const ch = parseDigestChallenge('Digest realm="raop", nonce="n2", qop="auth", opaque="xyz"')!;
    const uri = "rtsp://h/1";
    const header = buildDigestAuthorization(ch, { method: "SETUP", uri, password: "pw" });
    const f = parseAuthHeader(header.slice("Digest ".length));
    expect(f).toMatchObject({ qop: "auth", nc: "00000001", opaque: "xyz" });
    expect(f.cnonce).toBeTruthy();
    const ha1 = md5hex("iTunes:raop:pw");
    const ha2 = md5hex(`SETUP:${uri}`);
    expect(f.response).toBe(md5hex(`${ha1}:n2:00000001:${f.cnonce}:auth:${ha2}`));
  });
});

/** 本地 TCP 假接收端:第一次回 401,后续回 200;记录收到的请求头。 */
async function withMockReceiver(
  replies: string[],
  run: (player: RaopPlayer, requests: string[], port: number, close: () => Promise<void>) => Promise<void>,
): Promise<void> {
  const requests: string[] = [];
  const server = net.createServer((sock) => {
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString("latin1");
      const idx = buf.indexOf("\r\n\r\n");
      if (idx < 0) return;
      const head = buf.slice(0, idx);
      buf = buf.slice(idx + 4);
      requests.push(head);
      const reply = replies[Math.min(requests.length - 1, replies.length - 1)];
      sock.write(reply);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  const player = new RaopPlayer({ host: "127.0.0.1", port, password: "secret" });
  const client = net.createConnection({ host: "127.0.0.1", port });
  await new Promise<void>((resolve) => client.once("connect", () => resolve()));
  // 直接驱动私有 sendRtsp,跳过 UDP bind 与完整握手。
  (player as any).socket = client;
  (player as any).url = `rtsp://127.0.0.1:${port}/0000000001`;
  const close = async () => {
    client.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  try {
    await run(player, requests, port, close);
  } finally {
    await close();
  }
}

describe("401 自动重发", () => {
  const unauthorized =
    'RTSP/1.0 401 Unauthorized\r\nWWW-Authenticate: Digest realm="raop", nonce="abc123"\r\nContent-Length: 0\r\n\r\n';
  const ok = "RTSP/1.0 200 OK\r\nContent-Length: 0\r\n\r\n";

  it("首次 401 ⇒ 解析挑战并带 Authorization 重发一次,第二次 200", async () => {
    await withMockReceiver([unauthorized, ok], async (player, requests) => {
      const res = await (player as any).sendRtsp("ANNOUNCE", "v=0\r\n", "application/sdp");
      expect(res.status).toBe(200);
      expect(requests).toHaveLength(2);
      expect(requests[0]).not.toContain("Authorization:");
      expect(requests[1]).toContain("Authorization: Digest ");
      const authLine = requests[1].split("\r\n").find((l) => l.startsWith("Authorization:"))!;
      const f = parseAuthHeader(authLine.slice("Authorization: ".length));
      const uri = (player as any).url as string;
      const ha1 = md5hex("iTunes:raop:secret");
      const ha2 = md5hex(`ANNOUNCE:${uri}`);
      expect(f).toMatchObject({ username: "iTunes", realm: "raop", nonce: "abc123", uri });
      expect(f.response).toBe(md5hex(`${ha1}:abc123:${ha2}`));
    });
  });

  it("未配置密码 ⇒ 401 直接失败,不重发", async () => {
    const requests: string[] = [];
    const server = net.createServer((sock) => {
      sock.once("data", (d) => {
        requests.push(d.toString("latin1"));
        sock.write(unauthorized);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as net.AddressInfo).port;
    const client = net.createConnection({ host: "127.0.0.1", port });
    await new Promise<void>((resolve) => client.once("connect", () => resolve()));
    const player = new RaopPlayer({ host: "127.0.0.1", port }) as any;
    player.socket = client;
    player.url = `rtsp://127.0.0.1:${port}/0000000001`;
    const err = await player.sendRtsp("ANNOUNCE", null, null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RaopRtspError);
    expect((err as RaopRtspError).status).toBe(401);
    expect((err as RaopRtspError).headers["www-authenticate"]).toContain("Digest");
    expect(requests).toHaveLength(1);
    client.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
