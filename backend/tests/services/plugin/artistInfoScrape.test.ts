// ==================== 歌手资料抓取插件(artist-info) ====================
// 覆盖:QQ 优先 / 网易云兜底的选择逻辑、大小写匹配、网络失败全链路兜底。
// 全部走 mock fetch,不触达真实平台。
// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "../../plugins/_env.js";

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const M = vi.hoisted(() => ({
  handler: null as null | ((url: string) => any),
  calls: [] as string[],
  config: null as Record<string, any> | null,
}));

vi.mock("../../../src/plugins/registry.js", async (imp) => {
  const real: any = await imp();
  return { ...real, getPluginConfig: () => M.config };
});

import {
  artistInfoPlugin,
  artistInfoManifest,
  ARTIST_INFO_PLUGIN_ID,
  resetArtistInfoCircuitForTest,
} from "../../../src/services/plugin/artistInfo.js";

beforeEach(() => {
  M.handler = null;
  M.calls = [];
  M.config = null;
  resetArtistInfoCircuitForTest();
  vi.stubGlobal("fetch", async (url: any) => {
    const u = String(url);
    M.calls.push(u);
    if (!M.handler) throw new Error("no handler");
    const body = M.handler(u);
    if (body === undefined) return new Response("not found", { status: 404 });
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function qqOk(over: any = {}) {
  return {
    data: {
      song: {
        list: [
          {
            singer: [
              { name: "Other", mid: "MID-OTHER" },
              { name: "周杰伦", mid: "MID-JAY" },
            ],
          },
        ],
      },
      ...over,
    },
  };
}

describe("插件契约", () => {
  it("manifest 声明 artistInfo 能力且默认启用", () => {
    expect(ARTIST_INFO_PLUGIN_ID).toBe("artist-info");
    expect(artistInfoManifest.id).toBe(ARTIST_INFO_PLUGIN_ID);
    expect(artistInfoManifest.capabilities).toContain("artistInfo");
    expect(artistInfoManifest.defaultEnabled).toBe(true);
  });

  it("fetchArtistInfo 是对外唯一入口", () => {
    expect(typeof artistInfoPlugin.fetchArtistInfo).toBe("function");
  });
});

describe("QQ 优先", () => {
  it("命中歌手 → 返回 QQ CDN 头像(按名字精确匹配,大小写不敏感)", async () => {
    M.handler = (u) => (u.includes("c.y.qq.com") ? qqOk() : undefined);
    const r = await artistInfoPlugin.fetchArtistInfo("周杰伦");
    expect(r).toBeTruthy();
    expect(r!.platform).toBe("qq");
    expect(r!.name).toBe("周杰伦");
    expect(r!.coverArtUrl).toBe("https://y.gtimg.cn/music/photo_new/T001R300x300M000MID-JAY.jpg");
    // 命中 QQ 就不再请求网易云
    expect(M.calls.some((u) => u.includes("music.163.com"))).toBe(false);
  });

  it("英文名的大小写差异也能匹配", async () => {
    M.handler = (u) =>
      u.includes("c.y.qq.com")
        ? { data: { song: { list: [{ singer: [{ name: "Eagles", mid: "MID-E" }] }] } } }
        : undefined;
    const r = await artistInfoPlugin.fetchArtistInfo("eagles");
    expect(r!.name).toBe("Eagles");
    expect(r!.coverArtUrl).toContain("MID-E");
  });

  it("没有精确匹配时退回列表第一个歌手", async () => {
    M.handler = (u) =>
      u.includes("c.y.qq.com")
        ? { data: { song: { list: [{ singer: [{ name: "Nobody", mid: "MID-N" }] }] } } }
        : undefined;
    const r = await artistInfoPlugin.fetchArtistInfo("找不到的人");
    expect(r!.name).toBe("Nobody");
  });
});

describe("网易云兜底", () => {
  it("QQ 无结果 → 走网易云,带上头像与简介", async () => {
    M.handler = (u) => {
      if (u.includes("c.y.qq.com")) return { data: { song: { list: [] } } };
      if (u.includes("/api/search/get")) {
        return { result: { artists: [{ id: 100, name: "云歌手", picUrl: "https://p/1.jpg" }] } };
      }
      if (u.includes("/api/artist/100")) return { artist: { briefDesc: "一段简介" } };
      return undefined;
    };
    const r = await artistInfoPlugin.fetchArtistInfo("云歌手");
    expect(r).toBeTruthy();
    expect(r!.platform).toBe("netease");
    expect(r!.coverArtUrl).toBe("https://p/1.jpg");
    expect(r!.bio).toBe("一段简介");
  });

  it("网易云详情无简介 → 不带 bio 字段", async () => {
    M.handler = (u) => {
      if (u.includes("c.y.qq.com")) return null;
      if (u.includes("/api/search/get")) return { result: { artists: [{ id: 7, name: "X" }] } };
      if (u.includes("/api/artist/7")) return { artist: {} };
      return undefined;
    };
    const r = await artistInfoPlugin.fetchArtistInfo("X");
    expect(r!.platform).toBe("netease");
    expect(r!.bio).toBeUndefined();
  });

  it("网易云搜索无歌手 → null", async () => {
    M.handler = (u) => (u.includes("c.y.qq.com") ? null : { result: { artists: [] } });
    expect(await artistInfoPlugin.fetchArtistInfo("查无此人")).toBeNull();
  });
});

describe("异常兜底", () => {
  it("两平台都非 200 → null(不抛)", async () => {
    M.handler = () => undefined;
    expect(await artistInfoPlugin.fetchArtistInfo("谁")).toBeNull();
  });

  it("网络直接抛错 → null(不抛)", async () => {
    vi.stubGlobal("fetch", async () => { throw new Error("boom"); });
    await expect(artistInfoPlugin.fetchArtistInfo("谁")).resolves.toBeNull();
  });

  it("返回非法 JSON → null(不抛)", async () => {
    vi.stubGlobal("fetch", async () => new Response("<html>", { status: 200 }));
    await expect(artistInfoPlugin.fetchArtistInfo("谁")).resolves.toBeNull();
  });
});

describe("QQ 快速放弃 + 熔断 + 多平台竞速", () => {
  it("manifest 声明多平台并行竞速开关(默认 true)", () => {
    const f = artistInfoManifest.configSchema?.find((x) => x.key === "racePlatforms");
    expect(f).toBeTruthy();
    expect(f!.type).toBe("switch");
    expect(f!.default).toBe(true);
  });

  it("QQ 连续 5 次 500 → 熔断,第 6 次不再请求 QQ", async () => {
    M.handler = (u) => {
      if (u.includes("c.y.qq.com")) return undefined; // 404/500 桩统一走非 200
      if (u.includes("/api/search/get")) return { result: { artists: [{ id: 9, name: "云歌手", picUrl: "https://p/9.jpg" }] } };
      if (u.includes("/api/artist/9")) return { artist: {} };
      return undefined;
    };
    // 用真实 500 状态码触发熔断计数
    vi.stubGlobal("fetch", async (url: any, init?: any) => {
      const u = String(url);
      M.calls.push(u);
      if (u.includes("c.y.qq.com")) return new Response("err", { status: 500 });
      const body = M.handler!(u);
      if (body === undefined) return new Response("not found", { status: 404 });
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    });
    for (let i = 0; i < 6; i++) {
      const r = await artistInfoPlugin.fetchArtistInfo("云歌手");
      expect(r!.platform).toBe("netease");
    }
    expect(M.calls.filter((u) => u.includes("c.y.qq.com"))).toHaveLength(5);
  });

  it("QQ 挂起不响应 → 800ms 快速放弃,拿到网易云结果", async () => {
    vi.stubGlobal("fetch", async (url: any, init?: any) => {
      const u = String(url);
      M.calls.push(u);
      if (u.includes("c.y.qq.com")) {
        return new Promise((_res, rej) => (init?.signal as AbortSignal)?.addEventListener("abort", () => rej(new Error("aborted"))));
      }
      if (u.includes("/api/search/get")) return new Response(JSON.stringify({ result: { artists: [{ id: 8, name: "云歌手", picUrl: "https://p/8.jpg" }] } }), { status: 200 });
      if (u.includes("/api/artist/8")) return new Response(JSON.stringify({ artist: {} }), { status: 200 });
      return new Response("not found", { status: 404 });
    });
    const t = Date.now();
    const r = await artistInfoPlugin.fetchArtistInfo("云歌手");
    expect(r!.platform).toBe("netease");
    expect(Date.now() - t).toBeLessThan(1500);
  });

  it("竞速模式:网易云慢、酷我快 → 取最快有效结果", async () => {
    M.handler = (u) => {
      if (u.includes("c.y.qq.com")) return { data: { song: { list: [] } } };
      if (u.includes("/api/search/get")) return { result: { artists: [] } };
      if (u.includes("search.kuwo.cn")) return { abslist: [{ ARTIST: "快歌手", ARTISTID: "1", PICPATH: "/p.jpg" }], BASEPICPATH: "http://img/" };
      return undefined;
    };
    const baseFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: any, init?: any) => {
      if (String(url).includes("/api/search/get")) await new Promise((r) => setTimeout(r, 400));
      return baseFetch(url, init);
    });
    const r = await artistInfoPlugin.fetchArtistInfo("快歌手");
    expect(r!.platform).toBe("kuwo");
    expect(r!.coverArtUrl).toBe("http://img/p.jpg");
  });

  it("关闭竞速开关 → 顺序兜底,不并发请求酷狗/酷我", async () => {
    M.config = { racePlatforms: false };
    M.handler = (u) => {
      if (u.includes("c.y.qq.com")) return { data: { song: { list: [] } } };
      if (u.includes("/api/search/get")) return { result: { artists: [{ id: 9, name: "云歌手", picUrl: "https://p/9.jpg" }] } };
      if (u.includes("/api/artist/9")) return { artist: {} };
      return undefined;
    };
    const r = await artistInfoPlugin.fetchArtistInfo("云歌手");
    expect(r!.platform).toBe("netease");
    expect(M.calls.some((u) => u.includes("mobilecdn.kugou.com"))).toBe(false);
    expect(M.calls.some((u) => u.includes("search.kuwo.cn"))).toBe(false);
  });
});
