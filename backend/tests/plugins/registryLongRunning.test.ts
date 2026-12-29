// ==================== P2-3 市场条目 longRunning 透传单测 ====================
import "./_env.js";

import { describe, it, expect, beforeAll } from "vitest";
import { initDatabase } from "../../src/db/index.js";
import {
  addRegistry,
  removeRegistry,
  listMarketplace,
  normalizeLongRunning,
} from "../../src/plugins/registryCatalog.js";

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
});

describe("normalizeLongRunning:归一化 manifest.longRunning", () => {
  it("只保留有限正数项;无有效项返回 undefined", () => {
    expect(normalizeLongRunning(undefined)).toBeUndefined();
    expect(normalizeLongRunning(null)).toBeUndefined();
    expect(normalizeLongRunning("x")).toBeUndefined();
    expect(normalizeLongRunning([1000])).toBeUndefined();
    expect(normalizeLongRunning({})).toBeUndefined();
    expect(
      normalizeLongRunning({
        runDailyJob: 180000,
        playlistSongs: 60000,
        negative: -1,
        zero: 0,
        nan: NaN,
        inf: Infinity,
        str: "5000",
        "": 1000,
      }),
    ).toEqual({ runDailyJob: 180000, playlistSongs: 60000 });
  });
});

describe("市场条目 toEntry 透传 longRunning(前端徽标数据源)", () => {
  const REG = "https://reg-lr.test/reg.json";
  const added: string[] = [];

  const mockFetch = async (url: any): Promise<any> => {
    const u = String(url);
    if (u === REG) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ plugins: ["https://reg-lr.test/with-lr.json", "https://reg-lr.test/no-lr.json"], includes: [] }),
      };
    }
    if (u === "https://reg-lr.test/with-lr.json") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: "lr-a",
          name: "LR A",
          version: "1.0.0",
          type: "recommender",
          capabilities: ["dailyPlaylist"],
          configSchema: [],
          downloadUrl: "https://x/a.zip",
          longRunning: { runDailyJob: 180000, search: 20000 },
        }),
      };
    }
    if (u === "https://reg-lr.test/no-lr.json") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: "lr-b",
          name: "LR B",
          version: "1.0.0",
          type: "recommender",
          capabilities: ["dailyPlaylist"],
          configSchema: [],
          downloadUrl: "https://x/b.zip",
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  it("合法 longRunning 进入条目顶层字段(非法项被丢弃);未声明则 undefined", async () => {
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = mockFetch as any;
    try {
      added.push(addRegistry(REG));
      const list = await listMarketplace({ force: true });
      const a = list.find((x) => x.id === "lr-a");
      const b = list.find((x) => x.id === "lr-b");
      expect(a).toBeTruthy();
      expect(a?.longRunning).toEqual({ runDailyJob: 180000, search: 20000 });
      // manifest 原样仍带完整声明(详情/配置渲染用)
      expect(JSON.parse(String(a?.manifest)).longRunning).toEqual({ runDailyJob: 180000, search: 20000 });
      expect(b).toBeTruthy();
      expect(b?.longRunning).toBeUndefined();
    } finally {
      (globalThis as any).fetch = origFetch;
      for (const id of added) removeRegistry(id);
    }
  });
});
