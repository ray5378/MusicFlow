// 首页下半屏本地缓存(homeLowerRecommendCache)纯逻辑单测:不依赖 DOM/网络。
import { describe, it, expect } from "vitest";
import {
  LOWER_RECOMMEND_CACHE_KEY,
  LOWER_RECOMMEND_CACHE_TTL_MS,
  loadLowerRecommendCache,
  saveLowerRecommendCache,
  type CacheLikeStorage,
} from "./homeLowerRecommendCache";

function memoryStorage(): CacheLikeStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

const CHANNELS = [
  {
    source: "netease",
    name: "网易云音乐",
    sortOrder: 80,
    playlists: [{ id: "p1", name: "歌单 1", coverArt: "pl-p1" }],
  },
];

describe("loadLowerRecommendCache / saveLowerRecommendCache", () => {
  it("保存后可按同一时间读回,内容完全一致", () => {
    const store = memoryStorage();
    const now = 1_700_000_000_000;
    saveLowerRecommendCache(CHANNELS, store, now);
    expect(JSON.parse(store.map.get(LOWER_RECOMMEND_CACHE_KEY)!).ts).toBe(now);
    expect(loadLowerRecommendCache(store, now + 1000)).toEqual(CHANNELS);
  });

  it("超过 24h TTL 视为过期 → null", () => {
    const store = memoryStorage();
    const now = 1_700_000_000_000;
    saveLowerRecommendCache(CHANNELS, store, now);
    expect(loadLowerRecommendCache(store, now + LOWER_RECOMMEND_CACHE_TTL_MS)).toEqual(CHANNELS);
    expect(loadLowerRecommendCache(store, now + LOWER_RECOMMEND_CACHE_TTL_MS + 1)).toBeNull();
  });

  it("未来时间戳(时钟回拨)按损坏处理 → null", () => {
    const store = memoryStorage();
    const now = 1_700_000_000_000;
    saveLowerRecommendCache(CHANNELS, store, now);
    expect(loadLowerRecommendCache(store, now - 1)).toBeNull();
  });

  it("缺失 / 非法 JSON / 字段缺失 / 分区形状不对 → null", () => {
    const store = memoryStorage();
    expect(loadLowerRecommendCache(store)).toBeNull();
    store.setItem(LOWER_RECOMMEND_CACHE_KEY, "{bad json");
    expect(loadLowerRecommendCache(store)).toBeNull();
    store.setItem(LOWER_RECOMMEND_CACHE_KEY, JSON.stringify({ ts: Date.now() }));
    expect(loadLowerRecommendCache(store)).toBeNull();
    store.setItem(
      LOWER_RECOMMEND_CACHE_KEY,
      JSON.stringify({ ts: Date.now(), channels: [{ source: "x", name: "x" }] }),
    );
    expect(loadLowerRecommendCache(store)).toBeNull();
    store.setItem(LOWER_RECOMMEND_CACHE_KEY, JSON.stringify({ ts: Date.now(), channels: [] }));
    expect(loadLowerRecommendCache(store)).toBeNull();
  });

  it("空列表/非法列表保存时清掉旧缓存", () => {
    const store = memoryStorage();
    saveLowerRecommendCache(CHANNELS, store, 1);
    saveLowerRecommendCache([], store, 2);
    expect(store.map.has(LOWER_RECOMMEND_CACHE_KEY)).toBe(false);

    saveLowerRecommendCache(CHANNELS, store, 3);
    saveLowerRecommendCache([{ name: "no-playlists" }], store, 4);
    expect(store.map.has(LOWER_RECOMMEND_CACHE_KEY)).toBe(false);
  });

  it("存储抛错(配额满/隐私模式)或被禁用(null)时静默降级不抛错", () => {
    const throwing: CacheLikeStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    expect(loadLowerRecommendCache(throwing)).toBeNull();
    expect(() => saveLowerRecommendCache(CHANNELS, throwing)).not.toThrow();
    expect(loadLowerRecommendCache(null)).toBeNull();
    expect(() => saveLowerRecommendCache(CHANNELS, null)).not.toThrow();
  });
});
