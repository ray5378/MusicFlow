// 在线搜索负缓存:同一失败对象在 TTL 内不再重复触发在线搜索。
//
// 使用场景(均为可选、显式传入 key):
//   - 宿主补全 host.sources.complete:按「搜索源 + 平台 + 平台歌曲 id」记忆失败,
//     榜单每日刷新时同一首未命中曲不再反复搜索;`force: true` 可绕过。
//   - 后台/批量占位匹配 matchUnmatchedPlaylistEntries:对带 externalSongId 的占位条目,
//     阶段 0 库内匹配仍未命中且在线无结果时记忆失败,下一轮直接 noMatch 跳过搜索。
//
// 设计:进程级 Map(key → expiresAt),默认 TTL 7 天、上限 5000 条;取用时惰性清理过期项。
// 不缓存网络异常/超时(调用方只在确实收到响应但无合格候选时写入),避免瞬时故障被放大。

export const DEFAULT_SEARCH_NEGATIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 5000;

const store = new Map<string, number>();

function prune(now: number): void {
  for (const [k, exp] of store) {
    if (exp <= now) store.delete(k);
  }
  if (store.size > MAX_ENTRIES) {
    // Map 保持插入序:从最旧的开始淘汰,保证内存有界
    const excess = store.size - MAX_ENTRIES;
    let n = 0;
    for (const k of store.keys()) {
      store.delete(k);
      if (++n >= excess) break;
    }
  }
}

export function isSearchNegativeCached(key: string, now: number = Date.now()): boolean {
  if (!key) return false;
  const exp = store.get(key);
  if (exp == null) return false;
  if (exp <= now) {
    store.delete(key);
    return false;
  }
  return true;
}

export function markSearchNegative(key: string, ttlMs: number = DEFAULT_SEARCH_NEGATIVE_TTL_MS, now: number = Date.now()): void {
  if (!key) return;
  // 先删再塞,刷新为最新插入位置
  store.delete(key);
  store.set(key, now + Math.max(1, ttlMs));
  if (store.size > MAX_ENTRIES) prune(now);
}

/** 清除单个 key 的负缓存(不传 key 时清空全部)。 */
export function clearSearchNegativeCache(key?: string): void {
  if (key) store.delete(key);
  else store.clear();
}

/** 测试辅助:清空负缓存(亦可用于配置/插件变更后的主动重置)。 */
export function resetSearchNegativeCache(): void {
  store.clear();
}
