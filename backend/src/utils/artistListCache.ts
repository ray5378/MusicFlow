// 艺术家列表页进程内缓存。
//
// /v1/artists 需要对全量艺术家做 JS localeCompare 排序(保留中文排序),
// 而无限滚动的每一块(60 条)都会触发一次完整取数+排序:17k 行实测每块 ~90ms,
// 是艺术家页滚动预取延迟的主因。本缓存按 query 保存「排好序的完整结果」,
// 滚动期间多块请求直接复用,单次排序成本摊到整个浏览会话;
// 任何艺术家写入(scanner 扫描 / 在线匹配落地 / 刮削更新)后调 invalidateArtistList()
// 使缓存失效,下一块请求重建。
//
// 2026-12-15:原实现只有 Map 无上限、无 TTL —— 每个不同搜索词都会永久占一份完整
// 艺术家数组(17k 对象),长期运行/恶意构造 query 会累积内存。改为 LRU(上限
// 64 条,命中/重建时刷新插入序)+ 10 分钟 TTL。
//
// 无任何 import → 路由与各写库服务均可安全引用,不引入模块环。

const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 64;
// 2026-12-22: 只限条数不够 —— 全量列表 3 万+ 行，64 条搜索词缓存仍可能累积
// 上百万对象。增加总行数预算，按 LRU 淘汰非当前/非全量条目，限制缓存内存上限。
const MAX_TOTAL_ROWS = 80_000;

interface ArtistListEntry {
  rows: unknown[];
  at: number;
}

const artistListCache = new Map<string, ArtistListEntry>();
let totalCachedRows = 0;

function deleteEntry(key: string): void {
  const e = artistListCache.get(key);
  if (!e) return;
  totalCachedRows -= e.rows.length;
  artistListCache.delete(key);
}

function evictToFit(protect: string[]): void {
  while (artistListCache.size > MAX_ENTRIES || totalCachedRows > MAX_TOTAL_ROWS) {
    let victim: string | undefined;
    for (const k of artistListCache.keys()) {
      if (!protect.includes(k)) { victim = k; break; }
    }
    if (victim === undefined) break;
    deleteEntry(victim);
  }
}
// 数据版本号:任何艺术家写入导致 invalidateArtistList() 时递增；
// REST /getIndexes /getArtists 的投影缓存与 ETag 以此判断数据是否变化。
let artistListVersion = 0;

export function getArtistListVersion(): number {
  return artistListVersion;
}

/** 读缓存:命中返回排好序的完整数组,未命中/过期返回 null。 */
export function getArtistList(query: string): unknown[] | null {
  const e = artistListCache.get(query);
  if (!e) return null;
  if (Date.now() - e.at >= CACHE_TTL_MS) {
    deleteEntry(query);
    return null;
  }
  // 刷新 LRU 顺序(删了重插,Map 插入序即最近使用序)
  artistListCache.delete(query);
  artistListCache.set(query, e);
  return e.rows;
}

/** 写缓存:query 为空串(全量列表)时同时覆盖所有搜索查询的“基础”缓存。 */
export function setArtistList<T>(query: string, sorted: T[]): void {
  deleteEntry(query);
  if (!query) {
    // 全量列表重建后,搜索子集无法直接复用(名字相同但数量不同),只清空,下次按需重建。
    for (const k of [...artistListCache.keys()]) {
      if (k) deleteEntry(k);
    }
  }
  artistListCache.set(query, { rows: sorted as unknown[], at: Date.now() });
  totalCachedRows += sorted.length;
  // 保护全量列表与当前刚写入的条目；超出条数/总行数预算时淘汰最久未使用条目。
  evictToFit(query === "" ? [""] : ["", query]);
}

/** 任何艺术家增删改后调用:丢弃全部艺术家列表缓存。 */
export function invalidateArtistList(): void {
  artistListVersion++;
  artistListCache.clear();
  totalCachedRows = 0;
}
