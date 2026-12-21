// ==================== 主进程共享在线匹配结果缓存 ====================
//
// 背景(阶段 4B「自动匹配按副本」):
//   每个用户一份固定推荐/类合/漫游副本,内容高度重合。此前 match.ts 的搜索缓存
//   只是**批内** Map(单歌单单轮),跨用户副本/跨轮次会重复打在线源(实测 71 条
//   约 91s,连点即 429)。本模块把「一首外部曲目 → 在线搜索+导入门禁的结果」
//   提升为**进程级共享缓存**,命中(含负缓存)在所有副本/轮次间复用。
//
// 键语义(与任务文档一致):
//   scope = 候选 providerId + 各候选 config 的确定性指纹 → 音源/匹配插件配置变更
//           即 scope 变化,旧缓存自然失效(不主动清,惰性过期 + 上限淘汰)。
//   key   = scope + 严格归一化(标题|歌手|专辑) + 时长(秒)。
//   严格归一化用 shared.normalizeTitleStrict,但对**会被剥离的有意义字符**
//   (假名/谚文/西里尔等)回退原文 —— 与 strictNormEquals 同一教训:归一后有损
//   会让「ソラ」「ベスト盤」之类撞键,跨歌错配。
//
// 只缓存 matched / no-match,**不缓存 error**(瞬时 429/超时不放大,与
// searchNegativeCache 同语义)。TTL 由 settings.smartShuffle.matchCacheTtlMs 配置,
// 默认 30 分钟;上限 4000 条,超限按插入序淘汰最旧。

import { getSetting } from "../settings.js";
import { normalizeTitleStrict } from "../plugin/shared.js";

export interface SharedMatchResult {
  status: "matched" | "no-match" | "error";
  best?: any;
  score?: number;
  message?: string;
}

interface CacheEntry {
  value: SharedMatchResult;
  expiresAt: number;
}

const DEFAULT_TTL_MS = 30 * 60 * 1000;
const MAX_ENTRIES = 4000;
const stores = new Map<string, Map<string, CacheEntry>>();

/** 共享缓存 TTL(ms)。settings 可配,非法/缺失回落默认。 */
export function matchCacheTtlMs(): number {
  const raw = Number(getSetting("smartShuffle.matchCacheTtlMs", ""));
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TTL_MS;
}

/** 32 位确定性 hash(djb2),用于把候选 config 折叠进 scope,避免长 JSON 串当 Map key。 */
function hash32(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** 候选链配置指纹:providerId 顺序 + 各 config 的稳定串。配置变更 → scope 变化。 */
export function matchCacheScope(cands: { providerId: string; config: any }[]): string {
  const parts = (Array.isArray(cands) ? cands : []).map((c) => {
    let cfg = "";
    try { cfg = JSON.stringify(c?.config ?? {}); } catch { cfg = ""; }
    return `${String(c?.providerId || "")}:${hash32(cfg)}`;
  });
  return parts.join(",");
}

/** 严格归一化,但对会被 normalizeTitleStrict 剥离的有意义字符回退原文(防跨歌撞键)。 */
function cacheNorm(s: string): string {
  const raw = String(s || "").trim().toLowerCase();
  if (!raw) return "";
  // 全角先按 halfWidth 的等价折叠(normalizeTitleStrict 内部已做),再检测剥离损失。
  if (/[\p{L}\p{N}]/u.test(raw.replace(/[a-z0-9\u4e00-\u9fa5]/g, ""))) return `r:${raw}`;
  return `n:${normalizeTitleStrict(raw)}`;
}

/** 曲目键:scope 已含 provider,此处只放严格归一化的标题/歌手/专辑 + 时长(秒)。 */
export function sharedMatchKey(scope: string, want: { title?: string; artist?: string; album?: string; duration?: number }): string {
  const dur = Math.round((Number(want.duration) || 0) / 1000);
  return `${scope}|${cacheNorm(want.title || "")}|${cacheNorm(want.artist || "")}|${cacheNorm(want.album || "")}|${dur}`;
}

function storeFor(scope: string): Map<string, CacheEntry> {
  let store = stores.get(scope);
  if (!store) { store = new Map(); stores.set(scope, store); }
  return store;
}

/** 读共享缓存。命中(未过期)返回值,否则 undefined 并顺手清理过期项。 */
export function getSharedMatch(scope: string, key: string, now: number = Date.now()): SharedMatchResult | undefined {
  const store = stores.get(scope);
  const e = store?.get(key);
  if (!e) return undefined;
  if (e.expiresAt <= now) { store!.delete(key); return undefined; }
  return e.value;
}

/** 写共享缓存。error 不写;超限按插入序淘汰最旧。 */
export function setSharedMatch(scope: string, key: string, value: SharedMatchResult, now: number = Date.now()): void {
  if (!scope || !key || value.status === "error") return;
  const store = storeFor(scope);
  store.delete(key); // 刷新插入序
  store.set(key, { value, expiresAt: now + matchCacheTtlMs() });
  if (store.size > MAX_ENTRIES) {
    const excess = store.size - MAX_ENTRIES;
    let n = 0;
    for (const k of store.keys()) {
      store.delete(k);
      if (++n >= excess) break;
    }
  }
}

/** 清一个/全部 scope 的共享缓存。配置变更时可主动调用,亦可只靠 scope 隔离。 */
export function clearSharedMatchCache(scope?: string): void {
  if (scope) stores.delete(scope);
  else stores.clear();
}

/** 测试辅助:清空全部(避免用例间 TTL 内存耦合)。 */
export function resetSharedMatchCacheForTest(): void {
  stores.clear();
}
