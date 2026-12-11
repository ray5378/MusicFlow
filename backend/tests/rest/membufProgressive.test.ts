// 方案A 渐进填充回归守卫(2026-12-11)。
// 契约(取代已删除的「源侧整段直出」链路 tests/rest/membufRawFallback.test.ts):
//   1. 单飞:`startMemFill` 同曲复用同一对象,并发在填条目到 `MEM_FILL_MAX_ACTIVE` 时返回 null
//      (调用方 502 让 MA 重试)—— 上游不能被 MA 的 10s 重试打满;
//   2. 边到边发:`readMemFill(start,end)` 只吐「已到达」的区间,不必等整曲落地
//      (整曲等待正是「曲中静音几秒」的放大器:240 实测整曲 68MB 3.5s 全空白);
//   3. Range 跨块定位:读者从任意偏移起读,跨多个到达块拼接正确;
//   4. 失败即收尾:`abortMemFill` 后读者抛错(客户端判截断),不静默挂住;
//   5. 清扫收口:完成且登记成功的从填充表摘除(内存表仍在)/失败态按 FAIL_TTL 摘除
//      /填到一半超时被标死;
//   6. 结构锁:出流只剩 `serveMemStreamResponse` 一条路径,`ensureSongMemStream` 只查完成态
//      不触发下载,直出专用符号与常量必须全部消失(否则等于两条链路并行回源);
//   7. 条目重建后仍有驱动器:清扫摘除填充表后同曲新条目**必须**被驱动,否则请求会干等
//      首字节窗口 ⇒ 假 502(单飞记账若按 songId,旧 promise 未 settle 就会漏驱动)。
import "../plugins/_env.js";

import { describe, it, expect, beforeEach, vi } from "vitest";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import {
  startMemFill,
  getMemFill,
  appendMemFill,
  finishMemFill,
  abortMemFill,
  readMemFill,
  resetMemStreamsForTest,
  resolveMemStream,
  sweepMemStreams,
  MEM_FILL_MAX_ACTIVE,
  MEM_FILL_FAIL_TTL_MS,
  MEM_FILL_MAX_MS,
  type MemFill,
} from "../../src/services/source/bufferedFetch.js";
import { startSongMemFill } from "../../src/routes/rest/index.js";

/** 读完 [start,end) 的全部字节(读者侧断言辅助)。 */
async function readAll(f: MemFill, start: number, end: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const b of readMemFill(f, start, end)) parts.push(Buffer.from(b));
  return Buffer.concat(parts);
}

beforeEach(() => {
  resetMemStreamsForTest();
});

describe("方案A 渐进填充", () => {
  it("单飞 + 并发上限:同曲复用同一对象,到上限返回 null", () => {
    const a = startMemFill("song-a");
    expect(a).not.toBeNull();
    expect(startMemFill("song-a")).toBe(a); // 同曲复用,不新开第二份源流

    for (let i = 1; i < MEM_FILL_MAX_ACTIVE; i++) {
      expect(startMemFill(`song-p${i}`)).not.toBeNull();
    }
    // 第 MAX+1 条:并发已满 ⇒ null(路由据此 502,让 MA 重试)
    expect(startMemFill("song-over")).toBeNull();
  });

  it("边到边发:只吐已到达字节,追加后可继续读,finish 后自然收尾", async () => {
    const f = startMemFill("song-b")!;
    appendMemFill(f, Buffer.from("01234567")); // 8B 到达
    // 只要 [0,8):立刻返回,不需要等整曲
    expect((await readAll(f, 0, 8)).toString()).toBe("01234567");

    // 再到达 8B,继续读同一区间 → 不重复吐已读部分
    appendMemFill(f, Buffer.from("89abcdef"));
    expect((await readAll(f, 8, 16)).toString()).toBe("89abcdef");

    finishMemFill(f);
    expect(f.ended).toBe(true);
  });

  it("Range 跨块定位:任意偏移起读,跨多块拼接正确", async () => {
    const f = startMemFill("song-c")!;
    appendMemFill(f, Buffer.from("0123"));
    appendMemFill(f, Buffer.from("4567"));
    appendMemFill(f, Buffer.from("89ab"));
    finishMemFill(f);
    // [2,10) 跨三块
    expect((await readAll(f, 2, 10)).toString()).toBe("23456789");
    // 起点落在第三块中间
    expect((await readAll(f, 10, 12)).toString()).toBe("ab");
    // 超出总长的区间:源已结束 ⇒ 正常收尾(调用方按 Content-Length 裁剪)
    expect((await readAll(f, 10, 99)).toString()).toBe("ab");
  });

  it("失败即收尾:abort 后读者抛错,不静默挂住", async () => {
    const f = startMemFill("song-d")!;
    appendMemFill(f, Buffer.from("01"));
    abortMemFill(f, "http:500");
    expect(f.error).toBe("http:500");
    await expect(readAll(f, 0, 4)).rejects.toThrow(/memfill:http:500/);
  });

  it("清扫收口:完成已登记的摘出填充表(内存表保留)、失败态按 TTL 摘除、超时标死", () => {
    // ① 完成 + 登记成功
    const done = startMemFill("song-e")!;
    appendMemFill(done, Buffer.alloc(1024, 1));
    finishMemFill(done);
    const token = done.readyToken;
    expect(token).toBeTruthy();
    sweepMemStreams(Date.now());
    expect(getMemFill("song-e")).toBeUndefined(); // 填充表摘除
    expect(resolveMemStream(token!)).not.toBeNull(); // 内存条目仍在,后续 Range 命中

    // ② 失败态:FAIL_TTL 内保留(后续请求直接 502 不重试死源),超时后摘除
    const fail = startMemFill("song-f")!;
    abortMemFill(fail, "resolve:null");
    sweepMemStreams(Date.now() + 1000);
    expect(getMemFill("song-f")).toBe(fail);
    sweepMemStreams(Date.now() + MEM_FILL_FAIL_TTL_MS + 5000);
    expect(getMemFill("song-f")).toBeUndefined();

    // ③ 填到一半超过 MAX_MS:被标死(读者拿到 error 而不是永久挂住)
    const stuck = startMemFill("song-g")!;
    appendMemFill(stuck, Buffer.from("0"));
    sweepMemStreams(Date.now() + MEM_FILL_MAX_MS + 5000);
    expect(stuck.error).toBe("fill-timeout");
    expect(getMemFill("song-g")).toBe(stuck); // 仍在表里,等 FAIL_TTL 再摘
  });

  it("条目被清扫摘除后重建:新条目仍有驱动器(不因旧 promise 未 settle 而假 502)", async () => {
    const a = startSongMemFill("song-h");
    expect(a).not.toBeNull();
    appendMemFill(a!, Buffer.from("seed"));
    // 模拟清扫把填充表摘掉:同曲再来的请求会新建条目实例
    resetMemStreamsForTest();
    const b = startSongMemFill("song-h");
    expect(b).not.toBeNull();
    expect(b).not.toBe(a);
    // 有驱动器 ⇒ 无源会很快标死;没有驱动器则会一路挂到首字节窗口耗尽
    await vi.waitFor(() => expect(b!.error).toBeTruthy(), { timeout: 5000 });
  }, 15_000);

  it("结构锁:出流只有 serveMemStreamResponse,直出链路符号已全部消失", () => {    const src = fs.readFileSync(
      fileURLToPath(new URL("../../src/routes/rest/index.ts", import.meta.url)),
      "utf8",
    );
    // ① 直出专用实现/常量必须不存在(第二条出流链路 = 同一首歌读两遍)
    for (const gone of ["serveSongRawResponse", "raceMemStreamDeadline", "RAW_BYTE_RANGE", "RAW_BASE_HEADERS"]) {
      expect(src.includes(gone)).toBe(false);
    }
    // ② membuf 路由必须走渐进填充(而不是「等待整曲落地」)
    const start = src.indexOf('restRoutes.get("/membuf/:token"');
    expect(start).toBeGreaterThan(-1);
    const next = src.indexOf("restRoutes.", start + 10);
    const seg = src.slice(start, next > start ? next : start + 5000);
    expect(seg).toContain("startSongMemFill(");
    expect(seg).toContain("serveMemStreamResponse(");
    // ③ 完成态查询不得自带下载:ensureSongMemStream 函数体内不能出现 fetch(
    const iEnsure = src.indexOf("async function ensureSongMemStream(");
    expect(iEnsure).toBeGreaterThan(-1);
    const iEnd = src.indexOf("\n}", iEnsure);
    const body = src.slice(iEnsure, iEnd);
    expect(body).not.toContain("fetch(");
    expect(body).not.toContain("resolvePlayableRow(");
  });
});
