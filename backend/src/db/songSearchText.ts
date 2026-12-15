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
//   · 首次升级一次性回填，由 settings 标记 db.song_search_text_v1 保证只跑一次。
//   · 窄表 15.3 万行顺序扫描约 25ms，预筛后查询合计 ~30ms。
//
// 注意：宽表/窄表都存原始文本、查询沿用 LIKE（SQLite ASCII 大小写不敏感），
// 与旧行为一致；含 `%`/`_` 通配符的查询不走预筛（见 utils/searchFts.ts）。

import type { Database as DatabaseType } from "better-sqlite3";
import { createLogger } from "../utils/logger.js";

const log = createLogger("db");

export const SONG_SEARCH_TEXT_MARKER = "db.song_search_text_v1";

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

  try {
    const marker = sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(SONG_SEARCH_TEXT_MARKER) as { value?: string } | undefined;
    if (marker?.value === "1") return;
    const songCount = (sqlite.prepare("SELECT COUNT(*) AS n FROM songs").get() as { n: number }).n;
    if (songCount > 0) {
      const t0 = Date.now();
      sqlite.transaction(() => {
        sqlite.exec("DELETE FROM song_search_text");
        sqlite.exec(`
          INSERT INTO song_search_text(song_id, text)
          SELECT id,
            coalesce(title, '') || char(10) || coalesce(artist, '') || char(10) || coalesce(album, '')
          FROM songs
        `);
      })();
      log.info(`song_search_text 首次回填完成:${songCount} 行,${Date.now() - t0}ms`);
    }
    sqlite.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, '1', ?) ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at")
      .run(SONG_SEARCH_TEXT_MARKER, new Date().toISOString());
  } catch (e) {
    // 回填失败不应阻断启动；标记未写入时短查询会自动回退 LIKE（见 utils/searchFts.ts）。
    log.warn(`song_search_text 初始化失败,短查询回退 LIKE:${(e as Error)?.message || e}`);
  }
}
