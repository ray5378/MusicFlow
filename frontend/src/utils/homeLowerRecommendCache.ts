// 首页下半屏(本地随机/榜单分区)结果本地缓存:先铺上次内容,再后台刷新。
//
// 2026-12-28 首页加载提速:下半屏数据此前每次进首页都要等 /local-recommend 返回
// (热态约 0.4s、容器重启后首请求 0.6s+)才渲染,期间整段空白。这里把最近一次
// 完整(非 pending 且非空)的 channels 响应存进 localStorage,下次进首页同步回填,
// 网络返回后由 Home 页比较内容决定是否替换(相同则不动,避免整区闪动)。
//
// 契约:
//   - 形状不合法 / 过期(> TTL) / 读取异常 → 返回 null,调用方走原网络路径;
//   - 只在完整结果时落盘;空结果/异常时清理旧缓存(不展示过期残留);
//   - 存储不可用(隐私模式/配额满)时静默降级,不影响首页加载。
export const LOWER_RECOMMEND_CACHE_KEY = "mf.home.localRecommend.v1";
export const LOWER_RECOMMEND_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export interface CacheLikeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

interface StoredLowerRecommend {
  ts: number;
  channels: unknown[];
}

function defaultStorage(): CacheLikeStorage | null {
  try {
    return typeof globalThis.localStorage !== "undefined" ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

function isChannelList(value: unknown[]): boolean {
  return (
    value.length > 0 &&
    value.every(
      (ch) =>
        !!ch &&
        typeof ch === "object" &&
        Array.isArray((ch as { playlists?: unknown }).playlists),
    )
  );
}

/**
 * 读取上次缓存的分区列表;缺失/过期/形状不合法/存储不可用均返回 null。
 * @param storage 测试可注入的存储(默认浏览器 localStorage)
 * @param now     测试可注入的当前时间(默认 Date.now())
 */
export function loadLowerRecommendCache(
  storage: CacheLikeStorage | null = defaultStorage(),
  now: number = Date.now(),
): unknown[] | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(LOWER_RECOMMEND_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredLowerRecommend> | null;
    if (!parsed || typeof parsed.ts !== "number" || !Array.isArray(parsed.channels)) {
      return null;
    }
    if (!Number.isFinite(parsed.ts) || parsed.ts > now) return null;
    if (now - parsed.ts > LOWER_RECOMMEND_CACHE_TTL_MS) return null;
    if (!isChannelList(parsed.channels)) return null;
    return parsed.channels;
  } catch {
    return null;
  }
}

/**
 * 保存完整的分区列表;空列表会清掉旧缓存(服务端明确没有分区时不保留旧内容)。
 * @param storage 测试可注入的存储(默认浏览器 localStorage)
 * @param now     测试可注入的当前时间(默认 Date.now())
 */
export function saveLowerRecommendCache(
  channels: unknown[],
  storage: CacheLikeStorage | null = defaultStorage(),
  now: number = Date.now(),
): void {
  if (!storage) return;
  try {
    if (!Array.isArray(channels) || !isChannelList(channels)) {
      storage.removeItem?.(LOWER_RECOMMEND_CACHE_KEY);
      return;
    }
    const payload: StoredLowerRecommend = { ts: now, channels };
    storage.setItem(LOWER_RECOMMEND_CACHE_KEY, JSON.stringify(payload));
  } catch {
    /* 配额满 / 隐私模式:静默降级 */
  }
}
