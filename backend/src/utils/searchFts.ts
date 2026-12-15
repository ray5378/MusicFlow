// 歌曲搜索 FTS 预筛条件。
//
// 用法:在原有 title/artist/album LIKE 条件之外**追加**一个 `rowid IN (SELECT …
// FROM songs_fts WHERE songs_fts MATCH …)`,把候选行从全表降到 FTS 命中集;原 LIKE
// 条件仍保留做最终语义校验,结果与纯 LIKE 完全一致(只是更快)。
//
// 回退条件(返回 null,调用方只用 LIKE):
//   · 查询少于 3 个字符 —— trigram 分词器不产生 token(实测 2 字中文查询 MATCH 恒 0);
//   · 查询含 `%` / `_` —— LIKE 里它们是通配符,和字面子串语义不同(如 `a%b` 在 LIKE
//     下匹配 "a...b",FTS 短语只匹配字面 `a%b`),预筛会漏行;
//   · songs_fts 表不存在(例如极简测试未走 initDatabase)—— 回退不影响正确性。
import { sql, type SQL } from "drizzle-orm";
import { sqlite } from "../db/index.js";

let ftsAvailable: boolean | null = null;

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

/** 返回可追加到 songs 查询 WHERE 的 FTS 预筛条件;不适用时返回 null。 */
export function songsFtsMatchCondition(query: string): SQL | null {
  if (!songsFtsAvailable()) return null;
  const q = (query || "").trim();
  if (!q || [...q].length < 3) return null;
  if (q.includes("%") || q.includes("_")) return null;
  const phrase = `"${q.replace(/"/g, '""')}"`;
  return sql`rowid IN (SELECT rowid FROM songs_fts WHERE songs_fts MATCH ${phrase})`;
}
