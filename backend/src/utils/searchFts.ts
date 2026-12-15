// 歌曲搜索预筛条件（FTS5 trigram + 短查询窄表）。
//
// 用法：在原有 title/artist/album LIKE 条件之外**追加**一个候选集预筛条件；
// 原 LIKE 条件仍保留做最终语义校验，所以结果与纯 LIKE 完全一致（只是更快）。
//
//   · 3 字及以上、不含 LIKE 通配符：`rowid IN (SELECT rowid FROM songs_fts WHERE
//     songs_fts MATCH …)`，trigram 全文索引把候选行降到命中集；
//   · 1~2 字、不含通配符：trigram 不产生 token（实测 2 字中文 MATCH 恒 0），改走
//     `song_search_text` 窄表 `text LIKE '%q%'` 预筛（15 万行约 25ms，替代 500ms
//     宽表全扫）；
//   · 含 `%` / `_`：LIKE 里它们是通配符，与字面子串语义不同（如 `a%b` 匹配
//     "a...b"），预筛可能漏行，回退纯 LIKE；
//   · 索引表不存在或未就绪（例如极简测试未走 initDatabase）—— 回退不影响正确性。
import { sql, type SQL } from "drizzle-orm";
import { sqlite } from "../db/index.js";
import { SONG_SEARCH_TEXT_MARKER } from "../db/songSearchText.js";

let ftsAvailable: boolean | null = null;
let searchTextAvailable: boolean | null = null;

function songsFtsAvailable(): boolean {
  if (ftsAvailable !== null) return ftsAvailable;
  try {
    const row = sqlite.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'songs_fts'").get() as { ok?: number } | undefined;
    ftsAvailable = !!row?.ok;
  } catch {
    ftsAvailable = false;
  }
  return ftsAvailable;
}

function songSearchTextAvailable(): boolean {
  if (searchTextAvailable !== null) return searchTextAvailable;
  try {
    const table = sqlite.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'song_search_text'").get() as { ok?: number } | undefined;
    const marker = sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(SONG_SEARCH_TEXT_MARKER) as { value?: string } | undefined;
    searchTextAvailable = !!table?.ok && marker?.value === "1";
  } catch {
    searchTextAvailable = false;
  }
  return searchTextAvailable;
}

function hasLikeWildcard(q: string): boolean {
  return q.includes("%") || q.includes("_");
}

/** 返回可追加到 songs 查询 WHERE 的 FTS 预筛条件；不适用时返回 null。 */
export function songsFtsMatchCondition(query: string): SQL | null {
  if (!songsFtsAvailable()) return null;
  const q = (query || "").trim();
  if (!q || [...q].length < 3) return null;
  if (hasLikeWildcard(q)) return null;
  const phrase = `"${q.replace(/"/g, '""')}"`;
  return sql`rowid IN (SELECT rowid FROM songs_fts WHERE songs_fts MATCH ${phrase})`;
}

/** 返回 1~2 字短查询在窄表上的 LIKE 预筛条件；不适用时返回 null。 */
export function songsShortQueryCondition(query: string): SQL | null {
  if (!songSearchTextAvailable()) return null;
  const q = (query || "").trim();
  if (!q || [...q].length >= 3) return null;
  if (hasLikeWildcard(q)) return null;
  const pattern = `%${q}%`;
  return sql`id IN (SELECT song_id FROM song_search_text WHERE text LIKE ${pattern})`;
}

/** 统一入口：3 字及以上走 FTS，1~2 字走窄表预筛，其余返回 null（纯 LIKE）。 */
export function songsSearchPrefilterCondition(query: string): SQL | null {
  return songsFtsMatchCondition(query) ?? songsShortQueryCondition(query);
}
