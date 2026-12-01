// ==================== AirPlay 取流凭证:DB 不可用时的内存回退 ====================
//
// session.ts 基线 62.5%,缺口全在「DB 抛错 → 内存表」降级路径与过期判定。
// 这里把 db/index 换成可控桩:mode=throw 走内存回退,mode=hit/expired/none 走 DB 分支,
// 逐条钉死「过期即删 / 无行 → null / 读失败 → null」。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const D = vi.hoisted(() => ({
  mode: "throw" as "throw" | "hit" | "expired" | "none",
}));

vi.mock("../../src/db/index.js", () => ({
  sqlite: {
    prepare: (_sql: string) => ({
      run: (..._a: any[]) => {
        if (D.mode === "throw") throw new Error("db unavailable");
      },
      get: (..._a: any[]) => {
        if (D.mode === "throw") throw new Error("db unavailable");
        if (D.mode === "expired") return { token: "old", song_id: "s-old", device_id: "d-old", exp: 1 };
        if (D.mode === "hit") {
          return { token: "hit", song_id: "s-hit", device_id: "d-hit", exp: Date.now() + 1_000_000 };
        }
        return undefined;
      },
    }),
  },
}));

import { createAirPlaySession, resolveAirPlaySession } from "../../src/services/airplay/session.js";

const BASE = "http://192.168.10.240:46400";

let n = 0;
const uniq = () => `mem-${Date.now()}-${++n}`;

beforeEach(() => { D.mode = "throw"; });
afterEach(() => { vi.useRealTimers(); });

describe("DB 抛错 → 内存回退", () => {
  it("同歌同设备复用内存 token 并续期;新歌新 token", () => {
    const song = uniq();
    const dev = uniq();
    const a = createAirPlaySession(song, dev, BASE);
    const b = createAirPlaySession(song, dev, BASE);
    expect(b.token).toBe(a.token);
    expect(b.expiresAt).toBeGreaterThanOrEqual(a.expiresAt);
    const c = createAirPlaySession(song, uniq(), BASE);
    expect(c.token).not.toBe(a.token);
  });

  it("内存凭证可解析;超过 30min TTL → 删除并返回 null", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
    const s = createAirPlaySession(uniq(), uniq(), BASE);
    expect(resolveAirPlaySession(s.token)).toEqual({ songId: expect.any(String), deviceId: expect.any(String) });
    vi.setSystemTime(new Date("2026-12-01T00:31:00Z"));
    expect(resolveAirPlaySession(s.token)).toBeNull();
  });
});

describe("DB 分支", () => {
  it("无行 → null", () => {
    D.mode = "none";
    expect(resolveAirPlaySession("missing")).toBeNull();
  });

  it("命中且未过期 → 返回 song/device", () => {
    D.mode = "hit";
    expect(resolveAirPlaySession("hit")).toEqual({ songId: "s-hit", deviceId: "d-hit" });
  });

  it("命中但已过期 → 删除并返回 null", () => {
    D.mode = "expired";
    expect(resolveAirPlaySession("old")).toBeNull();
  });

  it("DB 读抛错 → 返回 null(取流热路径不崩)", () => {
    D.mode = "throw";
    expect(resolveAirPlaySession("any-other-token")).toBeNull();
  });
});
