// membuf miss 分支的「源侧流式直出」回归守卫(P2 2026-12-11)。
// 契约:
//   1. 整曲缓冲在窗口内未落地 ⇒ 直接按源出字节流(首字节不整曲) —— 240 实测
//      68MB 整曲回源 3.5s,那 3.5s 里 MA 的 ffmpeg 拿不到字节 = 用户听到的曲中静音;
//   2. 仍保留 Range 语义(ffmpeg 输入定位靠 206/416),MIME 与 membuf 同口径;
//   3. 源不可用 ⇒ 502(而不是把请求挂住)。
// 这里直接调导出的 `serveSongRawResponse`(缺 HTTP 上下文),不经过 membuf 路由,
// 以免把「800ms 有界等待」的时间轴塞进单测。
import "../plugins/_env.js";

import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { db } from "../../src/db/index.js";
import { songs } from "../../src/db/schema.js";
import { serveSongRawResponse } from "../../src/routes/rest/index.js";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mf-membuf-raw-"));
const FILE = path.join(DIR, "payload.flac");
const PAYLOAD = Buffer.from("MF-RAW-STREAM-PAYLOAD-0123456789");
const SONG_ID = "raw1";

beforeAll(() => {
  fs.writeFileSync(FILE, PAYLOAD);
  db.insert(songs)
    .values({
      id: SONG_ID,
      title: "RawPayload",
      duration: 1,
      path: `l:src:${FILE}`,
      suffix: "flac",
      type: "local",
    } as any)
    .run();
});

/** 最小 Hono context 替身:只用到 `req.header("range")` 与 `c.text(body, status)`。 */
function makeCtx(range?: string): any {
  return {
    req: { header: (k: string) => (k.toLowerCase() === "range" ? range : undefined) },
    text: (body: string, status: number) => new Response(body, { status }),
  };
}

describe("serveSongRawResponse: miss 分支流式直出", () => {
  it("无 Range ⇒ 200 + 完整字节(Content-Length 与 membuf 同口径)", async () => {
    const res = await serveSongRawResponse(makeCtx(), SONG_ID);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe(String(PAYLOAD.length));
    expect(res.headers.get("content-type")).toContain("audio/flac");
    expect(res.headers.get("x-musicflow-raw")).toBe("1");
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.equals(PAYLOAD)).toBe(true);
  });

  it("带 Range ⇒ 206 + 精确分段字节(ffmpeg 定位依赖)", async () => {
    const res = await serveSongRawResponse(makeCtx("bytes=2-5"), SONG_ID);
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes 2-5/${PAYLOAD.length}`);
    expect(res.headers.get("content-length")).toBe("4");
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.equals(PAYLOAD.subarray(2, 6))).toBe(true);
  });

  it("Range 越界 ⇒ 416(不返回空 body 冒充 200)", async () => {
    const res = await serveSongRawResponse(makeCtx(`bytes=${PAYLOAD.length + 10}-`), SONG_ID);
    expect(res.status).toBe(416);
    expect(res.headers.get("content-range")).toBe(`bytes */${PAYLOAD.length}`);
  });

  it("源不可用(无此曲) ⇒ 502,不挂住请求", async () => {
    const res = await serveSongRawResponse(makeCtx(), "no-such-song");
    expect(res.status).toBe(502);
  });

  it("文件已删除 ⇒ 502", async () => {
    const gone = path.join(DIR, "gone.flac");
    const id = "raw2";
    fs.writeFileSync(gone, Buffer.from("x"));
    db.insert(songs)
      .values({ id, title: "Gone", duration: 1, path: `l:src:${gone}`, suffix: "flac", type: "local" } as any)
      .run();
    fs.unlinkSync(gone);
    const res = await serveSongRawResponse(makeCtx(), id);
    expect(res.status).toBe(502);
  });
});
