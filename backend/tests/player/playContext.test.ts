// 播放上下文 v1 → v2 适配器用例(阶段 5.3c)。
//
// 风险:契约 v2 靠 normalizePlayContext 同时吃「v1 字符串 + 位置参数」和
// 「v2 PlayContext」。这条归一逻辑一旦漂移,表现不是编译错误,而是起播位置/倍速
// 悄悄丢失(静默退化)。
//
// 2026-12-11:bridge 通道(native 桥接 socket)已整链删除,相关用例同步移除。
import { describe, expect, it } from "vitest";
import { PLAYER_CONTRACT_VERSION, normalizePlayContext } from "../../src/services/player/playContext.js";

describe("播放上下文 v1→v2 适配(normalizePlayContext)", () => {
  it("契约版本为 2", () => {
    expect(PLAYER_CONTRACT_VERSION).toBe(2);
  });

  it("v1 字符串 + 位置参数:原样归一,不产生 opts/speed 键", () => {
    const out = normalizePlayContext("http://host/a.mp3", 1234);
    expect(out).toEqual({ baseUrl: "http://host/a.mp3", startMs: 1234 });
    expect(out.opts).toBeUndefined();
    expect(out.speed).toBeUndefined();
  });

  it("v1 缺省 startMs 归零", () => {
    expect(normalizePlayContext("u").startMs).toBe(0);
  });

  it("v1 位置 opts 照常落地", () => {
    const out = normalizePlayContext("u", 10, { manual: true, nextSongId: "n1" });
    expect(out.opts).toEqual({ manual: true, nextSongId: "n1" });
  });

  it("v2 上下文:baseUrl/startMs/speed 全部落地", () => {
    const out = normalizePlayContext({ baseUrl: "u2", startMs: 500, speed: 1.5 });
    expect(out).toEqual({ baseUrl: "u2", startMs: 500, speed: 1.5 });
  });

  it("v2 opts 与位置 opts 合并,位置参数优先", () => {
    const out = normalizePlayContext(
      { baseUrl: "u", opts: { manual: true, nextSongId: "n1" } },
      undefined,
      { nextSongId: "n2" },
    );
    expect(out.opts).toEqual({ manual: true, nextSongId: "n2" });
  });

  it("flags.manual 覆盖 opts.manual", () => {
    const out = normalizePlayContext({ baseUrl: "u", opts: { manual: true }, flags: { manual: false } });
    expect(out.opts?.manual).toBe(false);
  });

  it("ctx.speed 优先于 opts.speed", () => {
    expect(normalizePlayContext({ baseUrl: "u", speed: 1.25, opts: { speed: 0.75 } }).speed).toBe(1.25);
  });

  it("ctx.speed 缺省时回落 opts.speed", () => {
    expect(normalizePlayContext({ baseUrl: "u", opts: { speed: 0.75 } }).speed).toBe(0.75);
  });

  it("空上下文 → baseUrl 空串、startMs 0、无 opts", () => {
    expect(normalizePlayContext({})).toEqual({ baseUrl: "", startMs: 0 });
    expect(normalizePlayContext(undefined)).toEqual({ baseUrl: "", startMs: 0 });
  });
});
