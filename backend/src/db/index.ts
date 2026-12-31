import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { v4 as uuidv4 } from "uuid";
import md5 from "md5";
import { getJwtSecret, getPassEncKey, registerJwtSecretStore, getDataDir } from "../utils/env.js";
import { hashPasswordV2 } from "../utils/auth.js";
import { createLogger, isBatchChildProcess } from "../utils/logger.js";
import { ensureSongsFts } from "./songsFts.js";
import { ensureSongSearchText } from "./songSearchText.js";
import { TAG_MISSING_PREDICATE_SQL } from "./tagMissingSql.js";

const dataDir = getDataDir();
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const sqlite: DatabaseType = new Database(path.join(dataDir, "musicflow.db"));
sqlite.pragma("journal_mode = WAL");
sqlite.pragma("foreign_keys = ON");
sqlite.pragma("busy_timeout = 5000");
sqlite.pragma("synchronous = NORMAL");
sqlite.pragma("cache_size = -10000");

// JWT 密钥等系统级密钥统一存 settings 表；env.ts 通过此适配器懒读/写库，
// 避免 env <-> db 模块循环依赖（也复用同一 SQLite 连接）。
registerJwtSecretStore({
  get: (key) => {
    try {
      const row = sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value?: string } | undefined;
      return row?.value === undefined || row?.value === null ? undefined : String(row.value);
    } catch {
      return undefined;
    }
  },
  set: (key, value) => {
    sqlite
      .prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)")
      .run(key, value, new Date().toISOString());
  },
});

const log = createLogger("db");
export const db = drizzle(sqlite, { schema });
// Export the raw sqlite handle so services can run lightweight key/value
// lookups on the `settings` table without going through drizzle each time.
export { sqlite };

// ==================== DB-ready hooks ====================
//
// Modules that need to write rows right after the schema exists (e.g. the
// plugin registry seeding its manifest-driven rows) subscribe here instead of
// being imported by this file. That keeps the dependency one-directional
// (plugins -> db, never db -> plugins) and avoids an ESM load-time cycle.
type DbReadyHook = () => void;
const dbReadyHooks: DbReadyHook[] = [];
let dbReady = false;

/** Run `hook` once the schema is initialized. If the DB is already
 *  initialized, the hook runs immediately (so import order can't lose it). */
export function onDatabaseReady(hook: DbReadyHook): void {
  dbReadyHooks.push(hook);
  if (dbReady) runHook(hook);
}

function runHook(hook: DbReadyHook): void {
  try {
    hook();
  } catch (e: any) {
    log.error("db-ready hook failed", { err: e?.message || e });
  }
}

function seedRegisteredPlugins(): void {
  dbReady = true;
  for (const hook of dbReadyHooks) runHook(hook);
}

let cachedEncKey: Buffer | null = null;
function getEncKey(): Buffer {
  // 数据加密密钥优先用 PASS_ENC_KEY(与签名密钥分离),未配置回退 JWT_SECRET 兼容旧部署。
  if (!cachedEncKey) cachedEncKey = crypto.createHash("sha256").update(getPassEncKey()).digest();
  return cachedEncKey;
}

// AES-256-GCM encrypt the plaintext password (needed to verify OpenSubsonic token auth:
// token = md5(password + clientSalt) with a client-generated random salt)
export function encryptPassword(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getEncKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString("base64");
}

export function decryptPassword(enc: string | null | undefined): string | null {
  if (!enc) return null;
  try {
    const buf = Buffer.from(enc, "base64");
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const data = buf.subarray(28);
    const decipher = crypto.createDecipheriv("aes-256-gcm", getEncKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch { return null; }
}

/**
 * 本仓**无迁移代码**(v4.9.2 起全部移除):CREATE TABLE 即最终形态;schema 变更 =
 * 改 CREATE TABLE + schema.ts,既有库由运维手工补列,旧备份恢复前须核对列结构。
 * 「新装容器从零建库 == 已迁移生产库」的列级一致由 tests/db/freshInstallSchema.test.ts
 * 钉住(新建库列集 == 生产库实录);本文件出现任何加列/删列语句即违规(守卫 G19-e 防复活)。
 */

export function initDatabase() {
  // Create tables if they don't exist
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      salt TEXT NOT NULL,
      subsonic_salt TEXT NOT NULL,
      pass_enc TEXT,
      password_v2 TEXT,
      is_admin INTEGER DEFAULT 0,
      is_active INTEGER DEFAULT 1,
      email TEXT DEFAULT '',
      must_change_password INTEGER DEFAULT 0,
      token_version INTEGER DEFAULT 0,
      last_active_at TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    CREATE TABLE IF NOT EXISTS artists (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      cover_art TEXT,
      bio TEXT,
      country TEXT,
      birth_date TEXT,
      album_count INTEGER DEFAULT 0,
      scrape_missing INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    CREATE TABLE IF NOT EXISTS albums (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      artist_id TEXT,
      artist TEXT,
      year INTEGER DEFAULT 0,
      genre TEXT DEFAULT '',
      cover_art TEXT,
      song_count INTEGER DEFAULT 0,
      duration INTEGER DEFAULT 0,
      play_count INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      FOREIGN KEY (artist_id) REFERENCES artists(id)
    );

    CREATE TABLE IF NOT EXISTS songs (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      artist TEXT DEFAULT '',
      artist_id TEXT,
      album TEXT DEFAULT '',
      album_id TEXT,
      duration INTEGER DEFAULT 0,
      bit_rate INTEGER DEFAULT 0,
      content_type TEXT DEFAULT 'audio/mpeg',
      suffix TEXT DEFAULT 'mp3',
      path TEXT NOT NULL,
      cover_art TEXT,
      play_count INTEGER DEFAULT 0,
      disc_number INTEGER DEFAULT 1,
      track INTEGER DEFAULT 0,
      genre TEXT DEFAULT '',
      size INTEGER DEFAULT 0,
      fingerprint TEXT,
      -- 在线/插件源歌曲列:type('local'|'smb'|'webdav'|'web')、URL、流请求头、来源平台数据、
      -- 插件入口、缓存路径;lyrics 为落库歌词(歌词补全 B 选项),离线也能显示。
      type TEXT DEFAULT 'local',
      url TEXT,
      stream_headers TEXT,
      source_data TEXT,
      plugin_entry TEXT,
      cache_path TEXT,
      -- lyrics 仅保留「在线歌词文件引用」(online-lyrics/<id>.lrc);歌词正文不落库。
      lyrics TEXT,
      -- 歌词存在性标注(NULL=未检测 / 0=检测过但无 / 1=有歌词)。
      -- 内嵌歌词(FLAC LYRICS / ID3 USLT)只标注不存正文 —— 批量回填据此跳过,
      -- 正文需要时按需从源文件头读取。
      has_lyrics INTEGER,
      -- 文件头标签扩展:扫描时只读音频文件头就能拿到的常用标签单独成列(year 是歌曲
      -- 自己的年份,与 albums.year 的"建专辑那年"不同);tags 存全部原始标签的 JSON
      -- (二进制类如内嵌封面只留 format/size),冷门标签也不再丢。
      year INTEGER DEFAULT 0,
      album_artist TEXT DEFAULT '',
      composer TEXT DEFAULT '',
      comment TEXT DEFAULT '',
      tags TEXT,
      -- 同曲多源归组:规范化标题+歌手相同且时长差 ≤3s 的行共享同一 group_id;
      -- 组内优先级 local > smb > webdav > web,播放优选/展示合并基于它。分组只附加列,不删行。
      group_id TEXT,
      group_key TEXT,
      -- 分区:'music'(默认) | 'study'。学习模块与歌曲库共用 songs 表但严格隔离:
      -- 音乐面所有列表/搜索/推荐/历史只取 kind='music';学习源扫入的行 kind='study'。
      kind TEXT NOT NULL DEFAULT 'music',
      -- 学习内容专用:所属源 id 与相对源根的目录(根目录为空串),供文件夹浏览/续播聚合。
      source_id TEXT,
      rel_dir TEXT DEFAULT '',
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      FOREIGN KEY (artist_id) REFERENCES artists(id),
      FOREIGN KEY (album_id) REFERENCES albums(id)
    );
    CREATE INDEX IF NOT EXISTS idx_songs_group_key ON songs(group_key);

    CREATE TABLE IF NOT EXISTS album_artists (
      album_id TEXT NOT NULL,
      artist_id TEXT NOT NULL,
      role TEXT DEFAULT 'participant',
      PRIMARY KEY (album_id, artist_id),
      FOREIGN KEY (album_id) REFERENCES albums(id),
      FOREIGN KEY (artist_id) REFERENCES artists(id)
    );

    CREATE TABLE IF NOT EXISTS playlists (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      is_public INTEGER DEFAULT 0,
      comment TEXT DEFAULT '',
      cover_art TEXT,
      song_count INTEGER DEFAULT 0,
      duration INTEGER DEFAULT 0,
      sync_enabled INTEGER DEFAULT 0,
      source_plugin TEXT,
      -- 插件托管用户级副本的逻辑 id(非空即副本标记;普通歌单/旧共享行为 NULL)。
      plugin_logical_id TEXT,
      source_url TEXT,
      source_platform TEXT,
      external_id TEXT,
      -- 分区:'music'(默认) | 'study'。学习歌单只在学习入口出现,音乐歌单列表不含它。
      kind TEXT NOT NULL DEFAULT 'music',
      -- 学习歌单所属文件夹名(空串=根目录);文件夹本身见 study_playlist_folders。
      folder TEXT DEFAULT '',
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      FOREIGN KEY (owner_id) REFERENCES users(id)
    );

    -- 学习歌单文件夹:按课程归档。名称即标识,(owner_id, name) 唯一。
    CREATE TABLE IF NOT EXISTS study_playlist_folders (
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT DEFAULT '',
      updated_at TEXT DEFAULT '',
      PRIMARY KEY (owner_id, name),
      FOREIGN KEY (owner_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS playlist_songs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      playlist_id TEXT NOT NULL,
      song_id TEXT,
      position INTEGER DEFAULT 0,
      playable INTEGER DEFAULT 1,
      external_song_id TEXT,
      external_title TEXT,
      external_artist TEXT,
      external_album TEXT,
      external_duration INTEGER,
      unavailable_reason TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      FOREIGN KEY (playlist_id) REFERENCES playlists(id),
      FOREIGN KEY (song_id) REFERENCES songs(id)
    );

    -- 2026-12-29(P2-2):插件大 upsert 的影子暂存表。分块短事务先把新行写这里,
    -- 最后单事务原子切换进 playlist_songs(删落选旧行 / 更新匹配行 / 插入新行 / 清暂存),
    -- 刷歌单过程中不出现「半新半旧」,中途失败旧数据完好;token 区分单次写入批次。
    CREATE TABLE IF NOT EXISTS playlist_songs_stage (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      token TEXT NOT NULL,
      playlist_id TEXT NOT NULL,
      prev_row_id INTEGER,
      song_id TEXT,
      position INTEGER DEFAULT 0,
      playable INTEGER DEFAULT 1,
      external_song_id TEXT,
      external_title TEXT,
      external_artist TEXT,
      external_album TEXT,
      external_duration INTEGER,
      unavailable_reason TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    CREATE TABLE IF NOT EXISTS user_favorite_songs (
      user_id TEXT NOT NULL,
      song_id TEXT NOT NULL,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (user_id, song_id),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (song_id) REFERENCES songs(id)
    );

    -- 专辑/艺人收藏表:与歌曲收藏相互独立,收藏专辑/艺人不再批量写歌曲。
    CREATE TABLE IF NOT EXISTS user_favorite_albums (
      user_id TEXT NOT NULL,
      album_id TEXT NOT NULL,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (user_id, album_id),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (album_id) REFERENCES albums(id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_fav_albums_album ON user_favorite_albums(album_id);

    CREATE TABLE IF NOT EXISTS user_favorite_artists (
      user_id TEXT NOT NULL,
      artist_id TEXT NOT NULL,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (user_id, artist_id),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (artist_id) REFERENCES artists(id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_fav_artists_artist ON user_favorite_artists(artist_id);

    -- 歌单收藏按用户隔离:谁收藏归谁;列表接口按当前用户过滤。
    CREATE TABLE IF NOT EXISTS playlist_favorites (
      user_id TEXT NOT NULL,
      playlist_id TEXT NOT NULL,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (user_id, playlist_id),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (playlist_id) REFERENCES playlists(id)
    );
    CREATE INDEX IF NOT EXISTS idx_playlist_favorites_playlist ON playlist_favorites(playlist_id);

    CREATE TABLE IF NOT EXISTS play_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      song_id TEXT NOT NULL,
      played_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (song_id) REFERENCES songs(id)
    );

    -- 学习进度:按 用户 × 学习音频 一行。音乐面不读写本表,学习播放也不写
    -- play_history/play_count,两套进度互不污染。
    CREATE TABLE IF NOT EXISTS study_progress (
      user_id TEXT NOT NULL,
      song_id TEXT NOT NULL,
      position_sec REAL DEFAULT 0,
      duration_sec INTEGER DEFAULT 0,
      finished INTEGER DEFAULT 0,
      updated_at TEXT DEFAULT '',
      PRIMARY KEY (user_id, song_id),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (song_id) REFERENCES songs(id)
    );
    CREATE INDEX IF NOT EXISTS idx_study_progress_user ON study_progress(user_id, updated_at DESC);

    -- 学习歌单播放进度:按 用户 × 歌单 一行,记录「上次听到哪首的哪一秒」。
    CREATE TABLE IF NOT EXISTS study_playlist_progress (
      user_id TEXT NOT NULL,
      playlist_id TEXT NOT NULL,
      song_id TEXT NOT NULL,
      position_sec REAL DEFAULT 0,
      duration_sec INTEGER DEFAULT 0,
      updated_at TEXT DEFAULT '',
      PRIMARY KEY (user_id, playlist_id),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (playlist_id) REFERENCES playlists(id),
      FOREIGN KEY (song_id) REFERENCES songs(id)
    );
    CREATE INDEX IF NOT EXISTS idx_study_playlist_progress_user ON study_playlist_progress(user_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS user_ratings (
      user_id TEXT NOT NULL,
      item_type TEXT NOT NULL,
      item_id TEXT NOT NULL,
      rating INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (user_id, item_type, item_id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS user_play_queues (
      user_id TEXT PRIMARY KEY,
      entry_ids_json TEXT NOT NULL DEFAULT '[]',
      current_id TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      changed_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      changed_by TEXT DEFAULT '',
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS media_sources (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'local',
      enabled INTEGER DEFAULT 1,
      config TEXT DEFAULT '{}',
      song_count INTEGER,
      -- 源分区:'music'(默认) | 'study'。整源标记,扫入歌曲继承该值。
      kind TEXT NOT NULL DEFAULT 'music',
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    -- 音源异步删除进度(断点续删):删完才删 media_sources 行,重启后按剩余歌曲继续。
    CREATE TABLE IF NOT EXISTS source_delete_jobs (
      source_id TEXT PRIMARY KEY,
      total INTEGER NOT NULL DEFAULT 0,
      removed INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'running',
      error TEXT,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS plugins (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      version TEXT DEFAULT '',
      description TEXT DEFAULT '',
      manifest TEXT DEFAULT '{}',
      enabled INTEGER DEFAULT 0,
      config TEXT DEFAULT '{}',
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    CREATE TABLE IF NOT EXISTS plugin_registries (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      enabled INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    CREATE TABLE IF NOT EXISTS wishes (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      song_title TEXT NOT NULL,
      artist TEXT DEFAULT '',
      album TEXT DEFAULT '',
      status TEXT DEFAULT 'pending',
      playlist_song_id INTEGER,
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    CREATE TABLE IF NOT EXISTS recommend_pool (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_type TEXT NOT NULL,
      source_id TEXT NOT NULL,
      source_name TEXT DEFAULT '',
      user_id TEXT NOT NULL,
      enabled INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_recommend_pool_user_source ON recommend_pool(user_id, source_type, source_id);

    -- 封面源图 id 锁:固定推荐歌单(每日推荐/今日漫游/本地推荐/随机)每天封面互斥。
    -- 锁单元 = 封面源图 ref(源歌曲/专辑封面文件名,直接引用源图、无独立拷贝)。
    -- 认领记录持久化在 DB:任何进程(batch 子进程/主进程/手动刷新)与任何时序共享
    -- 同一把锁,重启后依然有效。UNIQUE(date_key, cover_ref) 数据库级强约束:同一天
    -- 一个源图 ref 至多被一个固定歌单占用,从根本杜绝「两张固定卡同一张封面」。
    CREATE TABLE IF NOT EXISTS playlist_cover_claims (
      date_key TEXT NOT NULL,
      playlist_id TEXT NOT NULL,
      cover_ref TEXT NOT NULL,
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      PRIMARY KEY (date_key, playlist_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_cover_claims_ref ON playlist_cover_claims(date_key, cover_ref);

    CREATE INDEX IF NOT EXISTS idx_songs_artist ON songs(artist_id);
    CREATE INDEX IF NOT EXISTS idx_songs_album ON songs(album_id);
    CREATE INDEX IF NOT EXISTS idx_songs_genre ON songs(genre);
    CREATE INDEX IF NOT EXISTS idx_songs_created_at ON songs(created_at);
    CREATE INDEX IF NOT EXISTS idx_songs_path ON songs(path);
    CREATE INDEX IF NOT EXISTS idx_songs_fingerprint ON songs(fingerprint);
    -- 2026-12-16(性能):resolvePreferredSong 按 (group_id, type) 查同曲多源候选
    -- (同曲组内 local/smb/webdav 优选 + 反向回退)。group_id 此前无索引 → 每次
    -- 全表扫 15 万行(隔离实测 194ms/次,240 历史 1.85–2.53s)。复合索引让等值查找
    -- 直接命中,冷播放/切歌判源从百毫秒级降到 <1ms。
    CREATE INDEX IF NOT EXISTS idx_songs_group_id_type ON songs(group_id, type);
    -- 2026-12-16(性能):标签修复候选预筛的**部分索引**。selectMediaMissingRows 原先
    -- 对 42k 行本地歌逐行回表求值 TRIM/LOWER + LEFT JOIN albums(240 实测 250–400ms/次,
    -- 占标签修复链路 50%)。把「缺歌词/专辑/歌名/歌手/封面(无专辑)」的行收进部分索引
    -- (生产仅 ~870 行),查询直接走索引定位。谓词与 tagRepair.selectMediaMissingRows
    -- 共用 db/tagMissingSql.ts 常量,字面必须一致。
    CREATE INDEX IF NOT EXISTS idx_songs_tag_missing ON songs(path) WHERE ${TAG_MISSING_PREDICATE_SQL};
    -- 同上:专辑侧「封面为空」的部分索引,供封面缺失分支从空封面专辑驱动回查 songs(album_id)。
    CREATE INDEX IF NOT EXISTS idx_albums_cover_missing ON albums(id) WHERE TRIM(COALESCE(cover_art, '')) = '';
    -- 列表页滚动预取每块都要 ORDER BY 排序:title 无索引时整表排序是块延迟主因
    -- (Music 页 78k 行实测每块 ~95ms),补索引后走索引排序,深 offset 也接近 O(1)。
    CREATE INDEX IF NOT EXISTS idx_songs_title ON songs(title);
    -- 分区隔离引入 kind='music' 之后,单列 idx_songs_title 不再被优化器选用
    -- ("where kind=? order by title" 会退化成整表排序 + TEMP B-TREE)。
    -- (kind,*) 复合索引统一放在下方索引段创建。
    -- 分区索引:音乐面列表/搜索恒带 kind='music';学习目录按 (源, 目录) 实时聚合。
    CREATE INDEX IF NOT EXISTS idx_albums_artist ON albums(artist_id);
    CREATE INDEX IF NOT EXISTS idx_artists_name ON artists(name);
    CREATE INDEX IF NOT EXISTS idx_albums_name ON albums(name);
    -- 专辑列表按 created_at 倒序分页,同样需索引避免整表排序(36k 行实测 ~24ms/块)。
    CREATE INDEX IF NOT EXISTS idx_albums_created_at ON albums(created_at);
    -- getAlbumList2 byYear/byGenre/frequent(及 highest)排序过滤下推 SQL 后的命中列
    -- (见 routes/rest getAlbumListData:6 万专辑整表捞回 JS 排序实测 230-290ms/次)。
    CREATE INDEX IF NOT EXISTS idx_albums_year ON albums(year);
    CREATE INDEX IF NOT EXISTS idx_albums_genre ON albums(genre);
    CREATE INDEX IF NOT EXISTS idx_albums_play_count ON albums(play_count);
    -- 扫描器按艺人删关联行用(PK (album_id, artist_id) 只覆盖 album_id 前导)。
    CREATE INDEX IF NOT EXISTS idx_album_artists_artist ON album_artists(artist_id);
    CREATE INDEX IF NOT EXISTS idx_play_history_user ON play_history(user_id);
    CREATE INDEX IF NOT EXISTS idx_play_history_played_at ON play_history(played_at);
    CREATE INDEX IF NOT EXISTS idx_playlist_songs_playlist ON playlist_songs(playlist_id);
    -- 歌单内按 position 取头部若干首(首页封面回落 / 预取列表)是高频路径。
    -- 只有 (playlist_id) 索引时 ORDER BY position 必须把该歌单**全部**行取出排序:
    -- 240 生产实测 4142 首的大歌单单次 16.7ms(260 个歌单累计 4.3s,直接把首页
    -- /v1/local-recommend 拖到 0.9~5.2s)。补 (playlist_id, position) 后走索引有序扫描,
    -- LIMIT 只读前 N 行,实测 <1ms。
    CREATE INDEX IF NOT EXISTS idx_playlist_songs_playlist_pos ON playlist_songs(playlist_id, position);
    -- 2026-12-16(性能):songs 被 FOREIGN KEY 引用(song_id),删除/探活歌时 SQLite 需对每个子表
    -- 做级联查找。playlist_songs(song_id) 此前无索引 → 每次 DELETE FROM songs 都要全表扫 13 万行
    -- (隔离实测 migrateUpgradedSong 16.8ms/首 几乎全耗在此)。补索引后删除走索引查找,
    -- 兼得按歌曲反查歌单。play_history(song_id) 同理(播放历史清理/删除歌曲)。
    CREATE INDEX IF NOT EXISTS idx_playlist_songs_song ON playlist_songs(song_id);
    CREATE INDEX IF NOT EXISTS idx_playlist_songs_stage_token ON playlist_songs_stage(token);
    CREATE INDEX IF NOT EXISTS idx_playlist_songs_stage_pl ON playlist_songs_stage(playlist_id);
    CREATE INDEX IF NOT EXISTS idx_play_history_song ON play_history(song_id);

    CREATE TABLE IF NOT EXISTS dlna_devices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      alias TEXT NOT NULL DEFAULT '',
      manufacturer TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      first_seen TEXT NOT NULL DEFAULT '',
      last_seen TEXT NOT NULL DEFAULT '',
      available INTEGER NOT NULL DEFAULT 0,
      disabled INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS airplay_devices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      alias TEXT NOT NULL DEFAULT '',
      first_seen TEXT NOT NULL DEFAULT '',
      last_seen TEXT NOT NULL DEFAULT '',
      available INTEGER NOT NULL DEFAULT 0,
      disabled INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT ''
    );

    -- AirPlay 按设备音量/静音(device_id 主键)。volumeState 只在进程内存:容器重启
    -- 后为空 → 读取点回落到写死缺省,客户端会把缺省值当权威回推,设备音量被重置。
    -- 落库后重启仍回吐用户上次设置,设备侧音量得以原样保留(2026-10-21)。
    CREATE TABLE IF NOT EXISTS airplay_device_state (
      device_id TEXT PRIMARY KEY,
      volume INTEGER NOT NULL DEFAULT 80,
      muted INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS device_queues (
      device_id TEXT PRIMARY KEY,
      items_json TEXT NOT NULL DEFAULT '[]',
      current_index INTEGER NOT NULL DEFAULT -1,
      play_mode TEXT NOT NULL DEFAULT 'order',
      is_active INTEGER NOT NULL DEFAULT 0,
      owner_user_id TEXT,
      source_playlist_id TEXT,
      shuffle_order_json TEXT,
      shuffle_pos INTEGER NOT NULL DEFAULT 0,
      shuffle_len INTEGER NOT NULL DEFAULT 0,
      queue_rev INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    CREATE TABLE IF NOT EXISTS local_queues (
      peer_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      items_json TEXT NOT NULL DEFAULT '[]',
      current_index INTEGER NOT NULL DEFAULT -1,
      play_mode TEXT NOT NULL DEFAULT 'order',
      is_active INTEGER NOT NULL DEFAULT 0,
      last_active_at TEXT NOT NULL,
      source_playlist_id TEXT,
      shuffle_order_json TEXT,
      shuffle_pos INTEGER NOT NULL DEFAULT 0,
      shuffle_len INTEGER NOT NULL DEFAULT 0,
      queue_rev INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_local_queues_user ON local_queues(user_id);

    CREATE TABLE IF NOT EXISTS player_groups (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL,
      member_ids TEXT NOT NULL DEFAULT '[]',
      volume INTEGER NOT NULL DEFAULT 20,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    CREATE TABLE IF NOT EXISTS group_queues (
      group_id TEXT PRIMARY KEY,
      items_json TEXT NOT NULL DEFAULT '[]',
      current_index INTEGER NOT NULL DEFAULT -1,
      play_mode TEXT NOT NULL DEFAULT 'order',
      is_active INTEGER NOT NULL DEFAULT 0,
      owner_user_id TEXT,
      source_playlist_id TEXT,
      shuffle_order_json TEXT,
      shuffle_pos INTEGER NOT NULL DEFAULT 0,
      shuffle_len INTEGER NOT NULL DEFAULT 0,
      queue_rev INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    -- 类合每用户生成状态(幂等键 keyword+user+date;跨进程原子占位)。
    CREATE TABLE IF NOT EXISTS keyword_roam_user_state (
      keyword_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      date_str TEXT NOT NULL,
      playlist_id TEXT NOT NULL DEFAULT '',
      generated_at TEXT DEFAULT '',
      PRIMARY KEY (keyword_id, user_id, date_str)
    );

    -- 插件每用户状态(random-songs 刷新间隔、固定推荐/漫游懒生成幂等与生成状态)。
    CREATE TABLE IF NOT EXISTS plugin_playlist_user_state (
      logical_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'idle',
      started_at TEXT DEFAULT '',
      completed_at TEXT DEFAULT '',
      last_generated_at TEXT DEFAULT '',
      target_count INTEGER NOT NULL DEFAULT 0,
      partial INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT '',
      PRIMARY KEY (logical_id, user_id)
    );

    -- 副本自动匹配待处理表(batch 子进程写标记,主进程 worker 限额消费)。
    CREATE TABLE IF NOT EXISTS plugin_auto_match_jobs (
      playlist_id TEXT PRIMARY KEY,
      requested_at TEXT NOT NULL DEFAULT '',
      attempts INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      last_error TEXT DEFAULT '',
      priority INTEGER NOT NULL DEFAULT 0,
      skip_auto_match INTEGER NOT NULL DEFAULT 0,
      match_provider TEXT DEFAULT '',
      updated_at TEXT DEFAULT ''
    );

    -- 插件歌单内部快照(按逻辑 id 保存最新生成期状态,不进入列表/接口/resolver)。
    CREATE TABLE IF NOT EXISTS plugin_playlist_snapshots (
      logical_id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      comment TEXT DEFAULT '',
      cover_art TEXT,
      items_json TEXT NOT NULL DEFAULT '[]',
      song_count INTEGER NOT NULL DEFAULT 0,
      duration INTEGER NOT NULL DEFAULT 0,
      snapshot_date TEXT DEFAULT '',
      updated_at TEXT DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS genres (
      id TEXT PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      song_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    CREATE TABLE IF NOT EXISTS keywords (
      id TEXT PRIMARY KEY,
      keyword_raw TEXT UNIQUE NOT NULL,
      keyword_display TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      playlist_count INTEGER NOT NULL DEFAULT 0,
      song_count INTEGER NOT NULL DEFAULT 0,
      cover_playlist_id TEXT,
      cover_ref TEXT,
      cover_date TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    -- 关键词↔共享命中歌单预计算关系(按歌单签名重建;详情分页直接 JOIN 读取)。
    CREATE TABLE IF NOT EXISTS keyword_playlists (
      keyword_id TEXT NOT NULL,
      playlist_id TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT '',
      PRIMARY KEY (keyword_id, playlist_id)
    );

    CREATE TABLE IF NOT EXISTS flows (
      id TEXT PRIMARY KEY,
      token TEXT UNIQUE NOT NULL,
      token_id TEXT DEFAULT '',
      owner_user_id TEXT DEFAULT '',
      name TEXT NOT NULL,
      definition_json TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      last_run_at TEXT DEFAULT '',
      last_run_status TEXT DEFAULT '',
      last_run_error TEXT DEFAULT '',
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    CREATE TABLE IF NOT EXISTS player_webhook_tokens (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      token TEXT UNIQUE NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      owner_user_id TEXT DEFAULT '',
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );

    -- 音流页「通知」:设备不可用/恢复时对外发送 webhook(如 Home Assistant)。
    CREATE TABLE IF NOT EXISTS notify_hooks (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL DEFAULT '',
      urls_json TEXT NOT NULL DEFAULT '[]',
      headers_json TEXT NOT NULL DEFAULT '{}',
      ignore_tls INTEGER NOT NULL DEFAULT 0,
      monitor_enabled INTEGER NOT NULL DEFAULT 0,
      monitor_targets_json TEXT NOT NULL DEFAULT '[]',
      type TEXT NOT NULL DEFAULT 'webhook',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT DEFAULT '',
      updated_at TEXT DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS notify_deliveries (
      id TEXT PRIMARY KEY,
      hook_id TEXT NOT NULL,
      url TEXT NOT NULL DEFAULT '',
      event TEXT NOT NULL DEFAULT '',
      ok INTEGER NOT NULL DEFAULT 0,
      status_code INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT '',
      response_body TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      object_id TEXT NOT NULL DEFAULT '',
      object_name TEXT NOT NULL DEFAULT '',
      at TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_notify_deliveries_hook ON notify_deliveries(hook_id, at DESC);

    -- 细粒度权限:功能权限显式覆盖 + 播放器授权(管理员在前端逐项勾选)。
    CREATE TABLE IF NOT EXISTS user_permissions (
      user_id TEXT NOT NULL,
      perm_key TEXT NOT NULL,
      granted INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT DEFAULT '',
      PRIMARY KEY (user_id, perm_key),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_permissions_user ON user_permissions(user_id);

    CREATE TABLE IF NOT EXISTS user_renderer_grants (
      user_id TEXT NOT NULL,
      device_key TEXT NOT NULL,
      created_at TEXT DEFAULT '',
      PRIMARY KEY (user_id, device_key),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_renderer_grants_user ON user_renderer_grants(user_id);

    -- 播放器「按用户级隐藏」偏好:用户在自己切换弹窗里不显示某些设备/群组
    -- (peer_id = "dlna:<id>" | "airplay:<id>" | "group:<id>")。仅影响本人,不禁用设备。
    CREATE TABLE IF NOT EXISTS player_prefs (
      owner_user_id TEXT NOT NULL,
      peer_id TEXT NOT NULL,
      hidden INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT DEFAULT '',
      PRIMARY KEY (owner_user_id, peer_id),
      FOREIGN KEY (owner_user_id) REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_player_prefs_owner ON player_prefs(owner_user_id);

    -- 播放器页「按用户级手动排序」:一个用户一行,JSON 存分区顺序 + 每个分区的设备顺序。
    CREATE TABLE IF NOT EXISTS player_page_layouts (
      owner_user_id TEXT PRIMARY KEY,
      layout_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT DEFAULT '',
      FOREIGN KEY (owner_user_id) REFERENCES users(id)
    );

    -- 播放器「按用户级」显示名覆盖:用户给自己视角下的设备/群组起名,只影响本人。
    CREATE TABLE IF NOT EXISTS player_name_overrides (
      owner_user_id TEXT NOT NULL,
      peer_id TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT '',
      updated_at TEXT DEFAULT '',
      PRIMARY KEY (owner_user_id, peer_id),
      FOREIGN KEY (owner_user_id) REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_player_name_overrides_owner ON player_name_overrides(owner_user_id);

    -- 每台播放器(peerId)一条 DSP 配置(③ 段,plan §3.3 / D6):JSON 文本。
    -- 按设备全局(音色是设备属性,不跟账号走),与 sendspin_device_state 同理。
    -- 读时一律过 normalizeDspConfig,坏值绝不进 ffmpeg 命令;归一化后没活可干即删行。
    CREATE TABLE IF NOT EXISTS player_dsp_configs (
      peer_id TEXT PRIMARY KEY,
      config TEXT NOT NULL DEFAULT '',
      updated_at TEXT DEFAULT ''
    );

    -- 每台播放器(peerId)一条目标采样率配置(batch48 第一步):manual_rate = 设置面板
    -- 选的档位(白名单);probed_rate = sendspin 设备 client/hello 自动宣告的采样率
    -- (DLNA 协议不报采样率,恒 0)。0 = 未设置。三来源优先级 手动 > 探测 > 缺省 48000;
    -- 成组时取成员最低值(见 services/playerRate.ts)。子进程与主进程直写(WAL 安全)。
    CREATE TABLE IF NOT EXISTS player_output_configs (
      peer_id TEXT PRIMARY KEY,
      manual_rate INTEGER NOT NULL DEFAULT 0,
      probed_rate INTEGER NOT NULL DEFAULT 0,
      manual_bits INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT ''
    );

    -- Sendspin 播放器按设备全局音量/静音(client_id 裸 id 主键):重连/重启自动恢复,
    -- 只在解绑/忘记设备时清行。子进程与主进程直写(WAL 多进程安全)。
    CREATE TABLE IF NOT EXISTS sendspin_device_state (
      client_id TEXT PRIMARY KEY,
      volume INTEGER NOT NULL DEFAULT 100,
      muted INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT DEFAULT ''
    );
    -- 内部 ffmpeg 回环取流凭证(见 services/source/loopbackStream.ts)。
    -- 必须落库而非进程内存:Sendspin 生产 fork 模式下子进程 mint、主进程路由 resolve,
    -- 内存 Map 跨进程不可见(2026-09-19 事故)。短 TTL 凭证,非用户数据。
    CREATE TABLE IF NOT EXISTS raw_stream_tokens (
      token TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      headers_json TEXT NOT NULL DEFAULT '',
      exp INTEGER NOT NULL
    );
    -- 每源一行的响度/节奏/频谱测量值(MA AudioAnalysisData 对齐),供②段静态增益取值。
    -- row_id 指向 songs.id:同曲多源各有自己的一行,不按 group 合并。
    -- 写侧纪律见 D8:仅 local/smb/webdav 行回写,网络源永不入库(永远走实时 loudnorm)。
    -- 无 CASCADE:删除 songs 行由业务侧同事务清理,避免一次源抖动连带抹掉测量值(P0-6)。
    CREATE TABLE IF NOT EXISTS audio_analysis (
      row_id TEXT PRIMARY KEY,
      loudness_integrated REAL,
      loudness_album REAL,
      loudness_range REAL,
      true_peak REAL,
      bpm REAL,
      beats TEXT,
      downbeats TEXT,
      beats_per_bar INTEGER,
      key TEXT,
      mode TEXT,
      rms_energy TEXT,
      spectral_centroid TEXT,
      energy REAL,
      danceability REAL,
      valence REAL,
      arousal REAL,
      speechiness REAL,
      instrumentalness REAL,
      acousticness REAL,
      brightness REAL,
      harmonic_complexity REAL,
      roughness REAL,
      rhythmic_regularity REAL,
      extra_data TEXT,
      measured_at TEXT DEFAULT '',
      FOREIGN KEY (row_id) REFERENCES songs(id)
    );

    -- MusicFetch(网络音源下载入库)任务登记:一次任务一行,items/imports 落 JSON 列
    -- (item 只在任务内读写,不拆表)。DDL/迁移方案见 SPEC.md §1.3 A 白名单表下的
    -- 「迁移说明(MusicFetch · fetch_jobs)」;drizzle 侧镜像是 db/schema.ts 的 fetchJobs。
    CREATE TABLE IF NOT EXISTS fetch_jobs (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT 'manual',
      status TEXT NOT NULL DEFAULT 'pending',
      source_id TEXT,
      targets_json TEXT NOT NULL DEFAULT '{}',
      items_json TEXT NOT NULL DEFAULT '[]',
      imports_json TEXT NOT NULL DEFAULT '[]',
      config_json TEXT NOT NULL DEFAULT '{}',
      counts_json TEXT NOT NULL DEFAULT '{}',
      error TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      started_at TEXT,
      finished_at TEXT,
      updated_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_fetch_jobs_status_created ON fetch_jobs(status, created_at DESC);

    -- 标签修复完成标记(2026-10-16):由内置标签来源插件在下载期打上标签的成品文件,
    -- 落盘后登记一行;标签修复命中标记且文件未变(fs_path 相同 + size/mtime 一致)
    -- 即不探针、不联网直接跳过。drizzle 侧镜像见 db/schema.ts 的 tagRepairDone。
    -- fs_path 主键:下载落盘时即知路径,无需等扫描建 songs 行;文件移动 → 新路径不命中。
    CREATE TABLE IF NOT EXISTS tag_repair_done (
      fs_path TEXT PRIMARY KEY,
      size INTEGER NOT NULL DEFAULT 0,
      mtime_ms INTEGER NOT NULL DEFAULT 0,
      src TEXT NOT NULL DEFAULT '',
      platform TEXT,
      outcome TEXT,
      at TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_tag_repair_done_at ON tag_repair_done(at);

    -- 艺人别名 / 成员关系（2026-11-23）：来自 MusicBrainz（CC0），由后端定时自动同步，
    -- 只同步本曲库里含汉字的艺人。用于歌词归属判定里的「A-Lin = 黄丽玲」这类实体别名。
    CREATE TABLE IF NOT EXISTS artist_alias (
      alias TEXT NOT NULL,
      alias_norm TEXT NOT NULL,
      canonical TEXT NOT NULL,
      canonical_norm TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'alias',
      source TEXT NOT NULL DEFAULT 'musicbrainz',
      updated_at TEXT NOT NULL DEFAULT ''
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_artist_alias ON artist_alias(alias_norm, canonical_norm);
    CREATE INDEX IF NOT EXISTS idx_artist_alias_norm ON artist_alias(alias_norm);

    -- 同步台账：每个艺人一行，避免重复请求 MusicBrainz（180 天后重查）
    CREATE TABLE IF NOT EXISTS artist_alias_sync (
      artist TEXT PRIMARY KEY,
      norm TEXT NOT NULL,
      mbid TEXT,
      status TEXT NOT NULL DEFAULT 'done',
      updated_at TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_artist_alias_sync_norm ON artist_alias_sync(norm);
  `);

  sqlite.exec(`
    CREATE INDEX IF NOT EXISTS idx_songs_kind_created ON songs(kind, created_at);
    CREATE INDEX IF NOT EXISTS idx_songs_kind_source_dir ON songs(kind, source_id, rel_dir);
    CREATE INDEX IF NOT EXISTS idx_playlists_kind ON playlists(kind);
    CREATE INDEX IF NOT EXISTS idx_media_sources_kind ON media_sources(kind);

    -- 插件托管用户级歌单待通知标记(跨进程/子进程消费,主进程 worker 推送 WS)。
    CREATE TABLE IF NOT EXISTS plugin_pending_notifications (
      logical_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      event_type TEXT NOT NULL DEFAULT 'random-songs-changed',
      created_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (logical_id, user_id, event_type)
    );
    CREATE TABLE IF NOT EXISTS haos_dashboard (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      layout TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      updated_by TEXT
    );
    -- HAOS 按用户隔离:每个用户自己的 HA 地址/加密令牌/自签开关,以及自己的仪表板。
    -- 旧 haos_dashboard 全局表单行保留不删,便于回退,新代码不再读写它。
    CREATE TABLE IF NOT EXISTS haos_user_config (
      user_id TEXT PRIMARY KEY,
      ha_url TEXT NOT NULL DEFAULT '',
      ha_token_enc TEXT NOT NULL DEFAULT '',
      allow_self_signed INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS haos_user_dashboard (
      user_id TEXT PRIMARY KEY,
      layout TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      updated_by TEXT
    );
    CREATE TABLE IF NOT EXISTS user_nav_order (
      user_id TEXT PRIMARY KEY,
      order_json TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_playlists_plugin_logical ON playlists(plugin_logical_id);
    CREATE INDEX IF NOT EXISTS idx_play_history_user_played ON play_history(user_id, played_at);
    CREATE INDEX IF NOT EXISTS idx_plugin_auto_match_jobs_status ON plugin_auto_match_jobs(status, priority, requested_at);
    CREATE INDEX IF NOT EXISTS idx_plugin_playlist_user_state_user ON plugin_playlist_user_state(user_id, logical_id);
    CREATE INDEX IF NOT EXISTS idx_keyword_roam_user_state_user ON keyword_roam_user_state(user_id, keyword_id);

    -- 列表页排序索引(首页默认序 / 表头点击排序)。缺这些索引时 ORDER BY 会退化
    -- 成「kind 索引 + TEMP B-TREE 全排序」:15 万行生产库实测 title 4049ms、
    -- artist 1758ms、album 424ms、duration 346ms;补齐后 1.2 / 1.1 / 5.0 / 0.9ms。
    -- play_count 刻意不建:绝大多数行是 0、离散度极低,建索引后优化器反而要多做
    -- 一次同值内排序,实测 445ms → 1979ms,保持无索引更优。
    CREATE INDEX IF NOT EXISTS idx_songs_kind_title ON songs(kind, title);
    CREATE INDEX IF NOT EXISTS idx_songs_kind_artist ON songs(kind, artist);
    CREATE INDEX IF NOT EXISTS idx_songs_kind_album ON songs(kind, album);
    CREATE INDEX IF NOT EXISTS idx_songs_kind_duration ON songs(kind, duration);
    -- 风格聚合(/v1/genres 与启动回填):覆盖索引让 GROUP BY genre 只扫索引,避免全表。
    CREATE INDEX IF NOT EXISTS idx_songs_kind_genre ON songs(kind, genre);
    -- 专辑列表按艺术家排序:无索引时 SCAN albums + TEMP B-TREE(69k 行 535ms)
    CREATE INDEX IF NOT EXISTS idx_albums_artist_name ON albums(artist, name);
    -- 关键词漫游:关键词列表按配置顺序读取。
    CREATE INDEX IF NOT EXISTS idx_keywords_sort ON keywords(sort_order, id);
    CREATE INDEX IF NOT EXISTS idx_keyword_playlists_kw ON keyword_playlists(keyword_id, position);
    CREATE INDEX IF NOT EXISTS idx_keyword_playlists_pl ON keyword_playlists(playlist_id);
  `);

  // SQLite 统计信息会随数据增长而过期;过期后优化器会**挑错索引** —— 这是本轮
  // 歌曲页卡死的诱因之一:ORDER BY created_at DESC 明明有 idx_songs_kind_created,
  // 却因陈旧统计改走 idx_songs_kind_title + TEMP B-TREE(337ms vs 3.8ms)。
  // PRAGMA optimize 只在检测到某表变化足够大时才重新采样,开销极小,适合每次启动;
  // 批量入库/首次建库后可用 `ANALYZE` 全量重建(15 万行实测 1.4s)。
  try {
    sqlite.pragma("optimize");
  } catch (e) {
    log.warn(`PRAGMA optimize 失败(不影响启动): ${(e as Error)?.message}`);
  }

  // Plugins (built-in and external drop-ins) are seeded from the unified catalog
  // at boot via registerBuiltinPlugins() — see plugins/registry.ts.
  // No hardcoded plugin names live here.

  // Insert default admin if no users exist
  const userCount = sqlite.prepare("SELECT COUNT(*) as count FROM users").get() as any;
  if (userCount.count === 0) {
    const salt = Math.random().toString(36).substring(2, 10);
    const defaultSalt = "b264bbe4";
    const passwordHash = md5("admin" + defaultSalt);
    const id = uuidv4();
    sqlite.prepare(`
      INSERT INTO users (id, username, password, salt, subsonic_salt, is_admin, pass_enc, password_v2, must_change_password)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?, 1)
    `).run(id, "admin", passwordHash, salt, defaultSalt, encryptPassword("admin"), hashPasswordV2("admin"));
    log.info("Default admin user created (admin/admin) — 请尽快登录并修改密码");
  }

  // Insert default settings
  const settingCount = sqlite.prepare("SELECT COUNT(*) as count FROM settings").get() as any;
  if (settingCount.count === 0) {
    sqlite.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)").run("write_back_tags", "false");
    sqlite.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)").run("fingerprint_enabled", "false");
  }
  // Daily-recommend default config (idempotent — only fills keys that don't exist)
  // daily_recommend_enabled: master switch ("true"/"false")
  // daily_recommend_time:    local "HH:MM" to run, default "03:00"
  // daily_recommend_local_enabled: also build a local-history-based playlist ("true"/"false")
  sqlite.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)").run("daily_recommend_enabled", "true");
  sqlite.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)").run("daily_recommend_time", "03:00");
  sqlite.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)").run("daily_recommend_local_enabled", "true");

  // 歌曲搜索 FTS5 索引(trigram):建表/建触发器。
  ensureSongsFts(sqlite);
  // 短查询(1~2 字)窄表索引:trigram 不支持 2 字,用 song_search_text 预筛避免宽表全扫。
  ensureSongSearchText(sqlite);

  // Seed DB rows for every registered plugin (manifest-driven, idempotent).
  // Deferred require-style import: the registry imports `db` from this module,
  // so a static import here would create a load-time cycle. Doing it *inside*
  // initDatabase() guarantees the schema already exists.
  seedRegisteredPlugins();

  // 批量任务子进程每次 bootstrap 都会走到这里;默认 info 会在分片任务中刷屏,
  // 子进程降级 debug(排障时把日志等级切到 debug 仍可见),主进程保持 info。
  (isBatchChildProcess() ? log.debug : log.info)("Database initialized successfully");
}

const GENRES_CACHE_TTL_MS = 30_000;
let genresCacheAt = 0;

// 风格统计缓存:从 songs.genre 全量同步 genres 表(幂等)。
// 每个风格名只分配一次 uuid,之后保持不变;同步最新计数并清理已无歌曲的旧风格。
// 2026-12-15:原实现每条风格 2 条 SQL + 每条都生成 uuidv4,且不在事务里 —— 15.3 万行
// 生产库实测 0.85s(fast-anything profile 第一热点)。改为单事务 + ON CONFLICT 单语句,
// 且计数未变化时不写盘(WHERE 排除无变化行),减少 WAL 写入与 updated_at 抖动。
export function backfillGenres(): void {
  const rows = sqlite.prepare("SELECT genre AS name, COUNT(*) AS n FROM songs WHERE genre != '' AND kind = 'music' GROUP BY genre").all() as Array<{ name: string; n: number }>;
  const now = new Date().toISOString();
  const upsert = sqlite.prepare(`
    INSERT INTO genres (id, name, song_count, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      song_count = excluded.song_count,
      updated_at = excluded.updated_at
    WHERE genres.song_count IS NOT excluded.song_count
  `);
  const existing = sqlite.prepare("SELECT id, name FROM genres").all() as Array<{ id: string; name: string }>;
  const currentNames = new Set(rows.map((r) => r.name));
  const stale = existing.filter((r) => !currentNames.has(r.name));
  const del = sqlite.prepare("DELETE FROM genres WHERE id = ?");
  const runAll = sqlite.transaction((list: Array<{ name: string; n: number }>, staleList: Array<{ id: string; name: string }>) => {
    for (const r of list) upsert.run(uuidv4(), r.name, r.n, now, now);
    for (const s of staleList) del.run(s.id);
  });
  runAll(rows, stale);
  genresCacheAt = Date.now();
}

/** /v1/genres 只读 genres 表;按 30s TTL 从 songs 重建统计,避免每次进入风格页全表 GROUP BY。 */
export function refreshGenresCacheIfStale(force = false): void {
  const now = Date.now();
  if (!force && genresCacheAt > 0 && now - genresCacheAt < GENRES_CACHE_TTL_MS) {
    try {
      const row = sqlite.prepare("SELECT COUNT(*) AS n FROM genres WHERE song_count > 0").get() as { n?: number } | undefined;
      if (Number(row?.n || 0) > 0) return;
    } catch {
      /* 表尚未就绪时走重建 */
    }
  }
  backfillGenres();
}

// Delete play history rows older than the retention window (ISO comparison is
// lexicographically correct because all timestamps are stored in ISO 8601 UTC).
export function cleanupPlayHistory(retentionDays: number): number {
  if (retentionDays <= 0) return 0;
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  const result = sqlite.prepare("DELETE FROM play_history WHERE played_at < ?").run(cutoff);
  if (result.changes > 0) {
    log.info(`[PLAY-HISTORY] cleaned ${result.changes} rows older than ${retentionDays} days`);
  }
  return result.changes;
}
