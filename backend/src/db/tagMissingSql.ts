// ==================== 标签修复「DB 缺失信号」SQL 片段（共享常量） ====================
//
// 同一谓词同时用于:
//   1) db/index.ts 的**部分索引** `idx_songs_tag_missing ON songs(path) WHERE <谓词>`
//      —— 只有「五项信号缺任一」的行（生产 42k 本地下歌里约 870 行）进索引；
//   2) tagRepair.selectMediaMissingRows 的查询条件。
// SQLite 只有在查询 WHERE 蕴含部分索引的 WHERE 时才会选用该索引(按表达式结构匹配),
// 因此**两处必须保持字面一致**(用同一常量消除漂移)。列名不带表别名(索引定义处
// 不能用别名;查询处未加别名时也可直接匹配)。
export const TAG_MISSING_PREDICATE_SQL =
  "(COALESCE(has_lyrics, 0) = 0 " +
  "OR TRIM(COALESCE(album, '')) = '' " +
  "OR LOWER(TRIM(COALESCE(album, ''))) IN ('unknown album', '未知专辑') " +
  "OR TRIM(COALESCE(title, '')) = '' " +
  "OR LOWER(TRIM(COALESCE(title, ''))) IN ('unknown title', '未知歌曲', '未知标题') " +
  "OR TRIM(COALESCE(artist, '')) = '' " +
  "OR (TRIM(COALESCE(cover_art, '')) = '' AND album_id IS NULL))";
