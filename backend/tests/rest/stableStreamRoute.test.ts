// MUST be the first import: DATA_DIR 必须在后端模块加载前就被指到隔离临时目录。
import "../plugins/_env.js";

import { describe, it, expect, beforeAll } from "vitest";
import { Hono } from "hono";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { db, initDatabase } from "../../src/db/index.js";
import { songs } from "../../src/db/schema.js";
import { restRoutes } from "../../src/routes/rest/index.js";
import { resetMemStreamsForTest } from "../../src/services/source/bufferedFetch.js";
import { mintStableMemStreamUrl, mintStableStreamToken } from "../../src/services/source/stableStreamToken.js";

// ==================== 稳定出流地址:跨"重启"仍可取流 ====================
// 2026-12-08 240 事故回归测试。现场:MA 队列项里存的 `/rest/membuf/<随机 token>`
// 是**进程内存表项**,MF 重启后表空 ⇒ MA 每 10s 重试恒 403「Invalid or expired
// membuf token」,MA 侧表现为整组无法播放,且不会自愈。
//
// 本用例用 `resetMemStreamsForTest()` 模拟"进程重启"(内存注册表清空),
// 断言**同一个 URL**仍能取到字节 —— 旧实现此处必定 403。
// 说明:app.request 走内存态(无真实监听端口),但稳定地址的出流不依赖回环,
// 直接在 handler 内解析音源,故无需起真实服务。

const app = new Hono();
app.route("/rest", restRoutes);

const BASE = "http://mf.local:46400";
const SONG_ID = "sstable";
const BYTES = Buffer.from("RIFF-stable-stream-fixture-0123456789".repeat(64), "utf8");

let memPath = "";
let fixtureDir = "";

function pathOf(url: string): string {
  return url.replace(BASE, "");
}

beforeAll(() => {
  initDatabase();
  fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-stable-stream-"));
  memPath = path.join(fixtureDir, "fixture.wav");
  fs.writeFileSync(memPath, BYTES);
  // 本地磁盘行(`l:<sourceId>:<绝对路径>`):resolvePlayableRow 走 local-stat-ok 短路,
  // fetchRowBytes 直接读文件 —— 不依赖任何假上游,用例稳定。
  db.insert(songs)
    .values({
      id: SONG_ID,
      title: "T",
      artist: "A",
      album: "AL",
      duration: 2,
      suffix: "wav",
      bitRate: 1411,
      type: "local",
      path: `l:lsrc:${memPath}`,
    })
    .run();
});

describe("/rest/membuf/ 稳定签名地址", () => {
  it("首次请求 → 回源出流,字节与音源一致", async () => {
    resetMemStreamsForTest();
    const url = mintStableMemStreamUrl(BASE, SONG_ID);
    const res = await app.request(pathOf(url));
    expect(res.status).toBe(200);
    const got = Buffer.from(await res.arrayBuffer());
    expect(got.equals(BYTES)).toBe(true);
    expect(res.headers.get("X-MusicFlow-MemBuf")).toBe("1");
  });

  it("模拟 MF 重启(内存表清空)后,同一 URL 仍可取流 —— 不再 403", async () => {
    const url = mintStableMemStreamUrl(BASE, SONG_ID);
    // 关键:清空进程内注册表 = 旧实现下这条 URL 变死链
    resetMemStreamsForTest();
    const res = await app.request(pathOf(url));
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(BYTES)).toBe(true);
  });

  it("Range 请求走内存条目返回 206", async () => {
    const url = mintStableMemStreamUrl(BASE, SONG_ID);
    resetMemStreamsForTest();
    const first = await app.request(pathOf(url));
    expect(first.status).toBe(200);
    const ranged = await app.request(pathOf(url), { headers: { range: "bytes=0-9" } });
    expect(ranged.status).toBe(206);
    expect(Buffer.from(await ranged.arrayBuffer()).equals(BYTES.subarray(0, 10))).toBe(true);
  });

  it("伪造 token(随机 hex / 篡改签名)→ 403,不给旁路", async () => {
    resetMemStreamsForTest();
    const bogus = await app.request("/rest/membuf/deadbeefdeadbeefdeadbeefdeadbeef");
    expect(bogus.status).toBe(403);

    const t = mintStableStreamToken("mem", SONG_ID);
    const dot = t.lastIndexOf(".");
    const tampered = `${t.slice(0, dot)}.${t.slice(dot + 1, -2)}xx`;
    const forged = await app.request(`/rest/membuf/${tampered}`);
    expect(forged.status).toBe(403);
  });

  it("cast 凭证不能当 membuf 用(kind 隔离)", async () => {
    const castToken = mintStableStreamToken("cast", SONG_ID, "dev-1");
    const res = await app.request(`/rest/membuf/${castToken}`);
    expect(res.status).toBe(403);
  });

  it("音源真不存在 → 502(明确失败,不挂空 200)", async () => {
    resetMemStreamsForTest();
    const url = mintStableMemStreamUrl(BASE, "s-missing-song");
    const res = await app.request(pathOf(url));
    expect(res.status).toBe(502);
  });
});

// ⚠️ DLNA 出流端(cast token)不做集成用例:它走 serveCastStream(可能拉 ffmpeg 实时
// 管道),在无真实监听端口的 app.request 下不稳定。该路径由
// tests/source/stableStreamToken.test.ts(kind/deviceId 契约)+
// tests/ma/mintStableUrl.test.ts(路由认签名 token 的文本守卫)覆盖。
