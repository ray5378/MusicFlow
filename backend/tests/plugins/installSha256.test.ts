// ==================== 插件市场安装 sha256 校验(2026-12-29) ====================
// 规则:条目带 sha256 就校验(不一致拒绝);不带不拦;格式非法拒绝。
import "./_env.js";

import { describe, it, expect, afterAll } from "vitest";
import http from "node:http";
import { normalizeSha256, sha256Hex, installPlugin } from "../../src/plugins/registryCatalog.js";

const PAYLOAD = Buffer.from("not-a-real-tar-but-hash-is-what-matters");
const ACTUAL = sha256Hex(PAYLOAD);

let server: http.Server | null = null;
let port = 0;
async function startServer(): Promise<number> {
  if (server) return port;
  await new Promise<void>((resolve) => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(PAYLOAD.length) });
      res.end(PAYLOAD);
    });
    server.listen(0, "127.0.0.1", () => {
      port = (server!.address() as any).port;
      resolve();
    });
  });
  return port;
}
afterAll(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()));
});

describe("sha256 归一化与摘要", () => {
  it("normalizeSha256:接受裸/带前缀/大写,拒绝非法", () => {
    expect(normalizeSha256(ACTUAL)).toBe(ACTUAL);
    expect(normalizeSha256("  sha256:" + ACTUAL.toUpperCase() + " ")).toBe(ACTUAL);
    expect(normalizeSha256("deadbeef")).toBeNull();
    expect(normalizeSha256(123)).toBeNull();
    expect(normalizeSha256(null)).toBeNull();
  });
  it("sha256Hex:与标准向量一致(sha256('abc'))", () => {
    expect(sha256Hex(Buffer.from("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("installPlugin sha256 校验", () => {
  it("sha256 格式非法 → 直接拒绝(不下载)", async () => {
    await expect(installPlugin("http://127.0.0.1:1/never.tgz", { expectedSha256: "xyz" }))
      .rejects.toThrow(/sha256 格式非法/);
  });

  it("带 sha256 且不一致 → 拒绝安装(下载包被篡改/损坏)", async () => {
    const p = await startServer();
    const wrong = "0".repeat(64);
    await expect(installPlugin(`http://127.0.0.1:${p}/plugin.tgz`, { expectedSha256: wrong }))
      .rejects.toThrow(new RegExp(`sha256 校验失败.*${wrong}`));
  });

  it("带 sha256 且一致 → 通过校验进入解包阶段(坏 tar 会在解包阶段报错,而非 hash 校验)", async () => {
    const p = await startServer();
    const err = await installPlugin(`http://127.0.0.1:${p}/plugin.tgz`, { expectedSha256: ACTUAL })
      .then(() => null, (e: any) => e);
    expect(err).toBeTruthy();
    expect(String(err.message)).not.toMatch(/sha256 校验失败|sha256 格式非法/);
  });

  it("不带 sha256 → 不校验(同样进入解包阶段)", async () => {
    const p = await startServer();
    const err = await installPlugin(`http://127.0.0.1:${p}/plugin.tgz`)
      .then(() => null, (e: any) => e);
    expect(err).toBeTruthy();
    expect(String(err.message)).not.toMatch(/sha256 校验失败|sha256 格式非法/);
  });
});
