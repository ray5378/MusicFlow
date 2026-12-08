// MUST be the first import: DATA_DIR 必须在后端模块加载前就被指到隔离临时目录。
import "../plugins/_env.js";

import { describe, it, expect } from "vitest";
import {
  mintStableStreamToken,
  resolveStableStreamToken,
  mintStableMemStreamUrl,
  mintStableCastStreamUrl,
} from "../../src/services/source/stableStreamToken.js";

// ==================== 无状态出流凭证 ====================
// 契约(2026-12-08 §7.1-G):
//   1. 同一 (kind, songId[, deviceId]) **恒得同一 token** —— MA 对同一队列项要求
//      流 URL 恒定,换了标识会被 PlaybackTracker 判成换歌 → 自动 advance;
//   2. 签名不符 / 结构非法 / kind 不匹配 一律 null(token 即凭证);
//   3. 地址用调用方给的 baseUrl(MA 是独立容器,127.0.0.1 指向它自己)。
describe("stableStreamToken: 签名凭证", () => {
  it("mem 凭证可签可验,且只带 songId", () => {
    const t = mintStableStreamToken("mem", "song-1");
    expect(resolveStableStreamToken(t, "mem")).toEqual({ kind: "mem", songId: "song-1" });
  });

  it("cast 凭证携带 deviceId", () => {
    const t = mintStableStreamToken("cast", "song-1", "dev-9");
    expect(resolveStableStreamToken(t, "cast")).toEqual({
      kind: "cast",
      songId: "song-1",
      deviceId: "dev-9",
    });
  });

  it("同一输入恒得同一 token(URL 恒定,避免被误判换歌)", () => {
    expect(mintStableStreamToken("mem", "song-1")).toBe(mintStableStreamToken("mem", "song-1"));
    expect(mintStableStreamToken("cast", "s", "d")).toBe(mintStableStreamToken("cast", "s", "d"));
    // 不同歌 / 不同设备必须不同
    expect(mintStableStreamToken("mem", "song-1")).not.toBe(mintStableStreamToken("mem", "song-2"));
    expect(mintStableStreamToken("cast", "s", "d1")).not.toBe(mintStableStreamToken("cast", "s", "d2"));
  });

  it("签名被篡改 → null", () => {
    const t = mintStableStreamToken("mem", "song-1");
    const dot = t.lastIndexOf(".");
    const tampered = `${t.slice(0, dot)}.${t.slice(dot + 1, -2)}xx`;
    expect(resolveStableStreamToken(tampered, "mem")).toBeNull();
  });

  it("改载荷但保留原签名 → null", () => {
    const a = mintStableStreamToken("mem", "song-1");
    const b = mintStableStreamToken("mem", "song-2");
    const franken = `${b.slice(0, b.lastIndexOf("."))}.${a.slice(a.lastIndexOf(".") + 1)}`;
    expect(resolveStableStreamToken(franken, "mem")).toBeNull();
  });

  it("无签名 / 空串 / 非 base64 载荷 → null", () => {
    expect(resolveStableStreamToken("", "mem")).toBeNull();
    expect(resolveStableStreamToken("abc", "mem")).toBeNull();
    expect(resolveStableStreamToken("Zm9v.bad", "mem")).toBeNull();
  });

  it("kind 不匹配 → null(防止 cast 凭证拿去当 membuf 用)", () => {
    const cast = mintStableStreamToken("cast", "s", "d");
    expect(resolveStableStreamToken(cast, "mem")).toBeNull();
    const mem = mintStableStreamToken("mem", "s");
    expect(resolveStableStreamToken(mem, "cast")).toBeNull();
  });

  it("cast 缺 deviceId → null(出流要按设备取队列/DSP)", () => {
    const t = mintStableStreamToken("cast", "s");
    expect(resolveStableStreamToken(t, "cast")).toBeNull();
  });

  it("URL 形状:用传入 baseUrl,并吃掉尾斜杠", () => {
    const memToken = mintStableStreamToken("mem", "song-1");
    expect(mintStableMemStreamUrl("http://mf.local:46400", "song-1")).toBe(
      `http://mf.local:46400/rest/membuf/${memToken}`,
    );
    expect(mintStableMemStreamUrl("http://mf.local:46400///", "song-1")).toBe(
      `http://mf.local:46400/rest/membuf/${memToken}`,
    );
    const castToken = mintStableStreamToken("cast", "song-1", "dev-9");
    expect(mintStableCastStreamUrl("http://mf.local:46400/", "song-1", "dev-9")).toBe(
      `http://mf.local:46400/rest/dlna/stream/${castToken}`,
    );
  });

  it("token 可安全放进路径段(无 / + = 空格)", () => {
    const t = mintStableStreamToken("cast", "song/with:odd chars", "dev/9");
    expect(t).not.toMatch(/[/+=\s]/);
    expect(resolveStableStreamToken(t, "cast")).toEqual({
      kind: "cast",
      songId: "song/with:odd chars",
      deviceId: "dev/9",
    });
  });
});
