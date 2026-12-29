// 歌曲搜索短查询（1~2 字）窄表索引。
//
// 背景：FTS5 trigram 分词器只产生 3 字 token，2 字中文查询 MATCH 恒为 0（实测
// 「泪海」MATCH 返回 0，只能回退 title/artist/album 三列 LIKE 全表扫描，count +
// 分页两次扫 15 万宽表约 450~520ms）。
//
// 方案：单独存一张窄表 `song_search_text(song_id, text)`，text 为
// `title || char(10) || artist || char(10) || album`：
//   · 短查询先在窄表上做 LIKE 预筛，再回原表用原 LIKE 条件做最终语义校验，
//     结果与纯 LIKE 完全一致；
//   · 触发器随 songs INSERT/UPDATE/DELETE 同步，覆盖所有写入路径；
//   · 窄表 15.3 万行顺序扫描约 25ms，预筛后查询合计 ~30ms。
//
// 注意：宽表/窄表都存原始文本、查询沿用 LIKE（SQLite ASCII 大小写不敏感），
// 含 `%`/`_` 通配符的查询不走预筛（见 utils/searchFts.ts）。

import type { Database as DatabaseType } from "better-sqlite3";

export function ensureSongSearchText(sqlite: DatabaseType): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS song_search_text (
      song_id TEXT PRIMARY KEY,
      text TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS song_search_text_ai AFTER INSERT ON songs BEGIN
      INSERT OR REPLACE INTO song_search_text(song_id, text)
      VALUES (
        new.id,
        coalesce(new.title, '') || char(10) || coalesce(new.artist, '') || char(10) || coalesce(new.album, '')
      );
    END;
    CREATE TRIGGER IF NOT EXISTS song_search_text_ad AFTER DELETE ON songs BEGIN
      DELETE FROM song_search_text WHERE song_id = old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS song_search_text_au AFTER UPDATE OF id, title, artist, album ON songs BEGIN
      DELETE FROM song_search_text WHERE song_id = old.id;
      INSERT OR REPLACE INTO song_search_text(song_id, text)
      VALUES (
        new.id,
        coalesce(new.title, '') || char(10) || coalesce(new.artist, '') || char(10) || coalesce(new.album, '')
      );
    END;
  `);
}
