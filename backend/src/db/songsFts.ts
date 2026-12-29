// 歌曲搜索 FTS5(trigram)索引:加速 title/artist/album 的子串搜索。
//
// 背景(2026-12-15 240 只读观测 + 隔离基准):
//   /v1/songs?query=… 与 /rest/search3 的 `%LIKE%` 无法走 B-Tree 索引,15.3 万行
//   全表扫描 + TEMP B-TREE 排序,单次 0.4~0.8s(生产并发下更久)。
//   FTS5 trigram 能把 3 字及以上查询的候选行降到毫秒级;查询仍保留原有 LIKE 条件
//   做最终语义校验,所以只可能「多筛后才排除」,不会漏掉 LIKE 应命中的行。
//
// 选择外置内容表(content='songs') + 触发器同步:
//   · 触发器让所有写入路径(scanner / 在线匹配 / 标签修复 / 批量删除 / 测试直插)
//     自动同步索引,无需逐个改造调用点;
//   · 新装库 songs 为空,后续插入由 AFTER INSERT 触发器同步。
//
// trigram 分词器要求查询至少 3 个字符;短查询由调用方回退 LIKE(见 utils/searchFts.ts)。

import type { Database as DatabaseType } from "better-sqlite3";

export function ensureSongsFts(sqlite: DatabaseType): void {
  sqlite.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS songs_fts USING fts5(
      title, artist, album,
      content='songs', content_rowid='rowid',
      tokenize='trigram'
    );
    CREATE TRIGGER IF NOT EXISTS songs_fts_ai AFTER INSERT ON songs BEGIN
      INSERT INTO songs_fts(rowid, title, artist, album)
      VALUES (new.rowid, new.title, new.artist, new.album);
    END;
    CREATE TRIGGER IF NOT EXISTS songs_fts_ad AFTER DELETE ON songs BEGIN
      INSERT INTO songs_fts(songs_fts, rowid, title, artist, album)
      VALUES ('delete', old.rowid, old.title, old.artist, old.album);
    END;
    CREATE TRIGGER IF NOT EXISTS songs_fts_au AFTER UPDATE OF title, artist, album ON songs BEGIN
      INSERT INTO songs_fts(songs_fts, rowid, title, artist, album)
      VALUES ('delete', old.rowid, old.title, old.artist, old.album);
      INSERT INTO songs_fts(rowid, title, artist, album)
      VALUES (new.rowid, new.title, new.artist, new.album);
    END;
  `);
}
