// 阶段 4B:主进程共享匹配缓存单测。
// 覆盖:命中/负缓存共享、TTL 可配、配置变更 scope 失效、严格归一化撞键防护、
//       error 不写缓存、force 绕过(经 match.ts 集成路径另测)。
import "../../plugins/_env.js";

import { describe, it, expect, beforeEach, vi } from "vitest";
import { sqlite } from "../../../src/db/index.js";
import { _resetSettingsCacheForTest } from "../../../src/services/settings.js";

import {
  matchCacheScope,
  sharedMatchKey,
  getSharedMatch,
  setSharedMatch,
  clearSharedMatchCache,
  resetSharedMatchCacheForTest,
  matchCacheTtlMs,
} from "../../../src/services/smartShuffle/matchSharedCache.js";

beforeEach(() => {
  resetSharedMatchCacheForTest();
  sqlite.prepare("DELETE FROM settings WHERE key = 'smartShuffle.matchCacheTtlMs'").run();
  _resetSettingsCacheForTest();
});

describe("matchCacheScope:候选链配置指纹", () => {
  it("同 provider+同 config → 同 scope;config 变更 → scope 变化(旧缓存自然失效)", () => {
    const a = matchCacheScope([{ providerId: "p1", config: { baseUrl: "http://a" } }]);
    const b = matchCacheScope([{ providerId: "p1", config: { baseUrl: "http://a" } }]);
    const c = matchCacheScope([{ providerId: "p1", config: { baseUrl: "http://b" } }]);
    expect(a).toBe(b);
    expect(c).not.toBe(a);
  });

  it("候选顺序/新增候选都会改变 scope", () => {
    const a = matchCacheScope([{ providerId: "p1", config: {} }]);
    const b = matchCacheScope([{ providerId: "p2", config: {} }]);
    const c = matchCacheScope([{ providerId: "p1", config: {} }, { providerId: "p2", config: {} }]);
    expect(a).not.toBe(b);
    expect(c).not.toBe(a);
  });
});

describe("sharedMatchKey:严格归一化 + 假名撞键防护", () => {
  it("大小写/符号/全半差异归一为同键", () => {
    const scope = "s";
    expect(sharedMatchKey(scope, { title: "Song", artist: "Artist", album: "AL", duration: 200000 }))
      .toBe(sharedMatchKey(scope, { title: "song", artist: "artist", album: "al", duration: 200000 }));
  });

  it("专辑/时长不同 → 不同键", () => {
    expect(sharedMatchKey("s", { title: "song", artist: "a", album: "x", duration: 200000 }))
      .not.toBe(sharedMatchKey("s", { title: "song", artist: "a", album: "y", duration: 200000 }));
    expect(sharedMatchKey("s", { title: "song", artist: "a", album: "x", duration: 200000 }))
      .not.toBe(sharedMatchKey("s", { title: "song", artist: "a", album: "x", duration: 210000 }));
  });

  it("假名/谚文等有损字符回退原文,不同标题不撞键", () => {
    expect(sharedMatchKey("s", { title: "ソラ", artist: "" }))
      .not.toBe(sharedMatchKey("s", { title: "ベスト盤", artist: "" }));
  });
});

describe("共享缓存读写", () => {
  it("命中复用 + 负缓存(no-match)也共享", () => {
    setSharedMatch("scope1", "key1", { status: "matched", best: { id: "w-1" } as any, score: 42 });
    setSharedMatch("scope1", "key2", { status: "no-match", message: "无结果" });
    expect(getSharedMatch("scope1", "key1")).toMatchObject({ status: "matched", score: 42 });
    expect(getSharedMatch("scope1", "key2")).toMatchObject({ status: "no-match", message: "无结果" });
  });

  it("不同 scope 互不干扰(配置变更隔离)", () => {
    setSharedMatch("scopeA", "k", { status: "matched" });
    expect(getSharedMatch("scopeB", "k")).toBeUndefined();
  });

  it("error 不写入共享缓存", () => {
    setSharedMatch("scope1", "k", { status: "error", message: "429" });
    expect(getSharedMatch("scope1", "k")).toBeUndefined();
  });

  it("过期条目读时失效", () => {
    const now = 1_000_000;
    setSharedMatch("scope1", "k", { status: "matched" }, now);
    expect(getSharedMatch("scope1", "k", now + 10)).toBeTruthy();
    // 默认 TTL 30 分钟 = 1_800_000ms,推进到之后才过期
    expect(getSharedMatch("scope1", "k", now + 1_800_001)).toBeUndefined();
  });

  it("clearSharedMatchCache(scope) 只清指定 scope", () => {
    setSharedMatch("a", "k", { status: "matched" });
    setSharedMatch("b", "k", { status: "matched" });
    clearSharedMatchCache("a");
    expect(getSharedMatch("a", "k")).toBeUndefined();
    expect(getSharedMatch("b", "k")).toBeTruthy();
  });
});

describe("TTL 配置", () => {
  it("settings 配了非法/缺失时回落默认 30 分钟", () => {
    sqlite.prepare("DELETE FROM settings WHERE key = 'smartShuffle.matchCacheTtlMs'").run();
    _resetSettingsCacheForTest();
    expect(matchCacheTtlMs()).toBe(30 * 60 * 1000);
  });

  it("settings 配了合法 TTL → 生效(写缓存后按该 TTL 过期)", () => {
    sqlite.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?,?,?)").run(
      "smartShuffle.matchCacheTtlMs", "5000", new Date().toISOString(),
    );
    _resetSettingsCacheForTest();
    expect(matchCacheTtlMs()).toBe(5000);
    const now = 2_000_000;
    setSharedMatch("s", "k", { status: "matched" }, now);
    expect(getSharedMatch("s", "k", now + 4999)).toBeTruthy();
    expect(getSharedMatch("s", "k", now + 5001)).toBeUndefined();
  });
});
