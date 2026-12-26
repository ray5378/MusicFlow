// ==================== 内容确定性判官：歌手别名严格适配层 ====================
//
// 规则（2026-12-26 用户确认，D4/D5）：
//   - 只认 artist_alias 表 kind='alias' 的行；member_of（成员↔乐队）与近似字一律不用；
//   - 严格匹配失败后才查别名；期望的每个歌手 token 都必须命中（由 artistsLooseMatch 保证）；
//   - 开关 allowArtistAlias 默认 true；关闭时三处（判官/导入门禁/在线标签补全）同时退回严格匹配；
//   - 别名查询失败返回 false（fail-closed：确认不了就拒绝，绝不放行）。
import { sqlite } from "../../db/index.js";
import { aliasNorm } from "../artistAlias.js";
import { getContentJudgeSettings } from "./config.js";

/** 歌手 token 匹配器：在 audioIdentity 的严格 token 规则之外提供额外（别名）命中判定。 */
export type ArtistTokenMatcher = (wantToken: string, candToken: string) => boolean;

/**
 * 严格别名关系：只查 kind='alias'，覆盖：
 *   - a 是别名、b 是正名（或反之）；
 *   - 同一正名下的两个别名；
 *   - 同一实体的正名/别名互认。
 * 查询异常（表不存在/DB 错误）返回 false（fail-closed）。
 */
export function strictAliasRelated(a: unknown, b: unknown): boolean {
  const na = aliasNorm(a);
  const nb = aliasNorm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  try {
    const rows = sqlite
      .prepare(
        "SELECT alias_norm, canonical_norm FROM artist_alias WHERE kind = 'alias' AND (alias_norm IN (?, ?) OR canonical_norm IN (?, ?))",
      )
      .all(na, nb, na, nb) as Array<{ alias_norm: string; canonical_norm: string }>;
    if (!rows.length) return false;
    // 归到正名集合：自己 + 以自己为别名登记的正名；交集非空即同一实体。
    const canonA = new Set<string>([na]);
    const canonB = new Set<string>([nb]);
    for (const r of rows) {
      if (r.alias_norm === na) canonA.add(r.canonical_norm);
      if (r.alias_norm === nb) canonB.add(r.canonical_norm);
    }
    for (const c of canonA) {
      if (canonB.has(c)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** 构造别名 token 匹配器（受 allowArtistAlias 开关控制）。 */
export function makeArtistAliasMatcher(allowAlias?: boolean): ArtistTokenMatcher {
  const allow = allowAlias === undefined ? getContentJudgeSettings().allowArtistAlias : allowAlias === true;
  if (!allow) return () => false;
  return (a: string, b: string) => strictAliasRelated(a, b);
}

/** 默认匹配器：读取当前判官配置里的 allowArtistAlias（供导入门禁/标签补全共用）。 */
export function defaultArtistAliasMatcher(): ArtistTokenMatcher {
  return makeArtistAliasMatcher();
}

/**
 * 别名展示名查询（供在线标签补全的别名关键词兜底搜索）：只读 kind='alias'。
 * 传入正名 → 返回其别名；传入别名 → 返回其正名与同正名的其它别名。
 * 限制返回数量；查询失败返回空数组（fail-closed：不额外搜索）。
 */
export function aliasDisplayNames(name: unknown, limit = 3): string[] {
  const n = aliasNorm(name);
  if (!n || limit <= 0) return [];
  try {
    const rows = sqlite
      .prepare(
        "SELECT alias, canonical FROM artist_alias WHERE kind = 'alias' AND (canonical_norm = ? OR alias_norm = ?) LIMIT 40",
      )
      .all(n, n) as Array<{ alias: string; canonical: string }>;
    const out: string[] = [];
    const seen = new Set<string>([n]);
    const push = (v: string) => {
      const raw = String(v || "").trim();
      const k = aliasNorm(raw);
      if (!raw || !k || seen.has(k)) return;
      seen.add(k);
      out.push(raw);
    };
    // 别名在前（正名写法不同时正名也作为兜底关键词）
    for (const r of rows) push(r.alias);
    for (const r of rows) push(r.canonical);
    return out.slice(0, limit);
  } catch {
    return [];
  }
}
