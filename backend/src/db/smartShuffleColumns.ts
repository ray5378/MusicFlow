import type { Database as DatabaseType } from "better-sqlite3";
import { createLogger } from "../utils/logger.js";

const log = createLogger("db");

/**
 * 智能随机 / 用户级插件歌单补列与回填（老库升级用）。
 *
 * 与 db/studyColumns.ts 同模式：新库由 db/index.ts 的 CREATE TABLE 直接建出最终
 * 形态，老库升级时在这里补列/补表/回填/迁移索引。db/index.ts 不得出现 ad-hoc
 * 迁移语句（群组不变量守卫 G19-e）。
 *
 * 幂等：列已存在即跳过；回填用 settings 标记只跑一次。
 */
export function ensureSmartShuffleColumns(sqlite: DatabaseType): void {
  // ---- users ----
  ensureColumn(sqlite, "users", "last_active_at", "TEXT");

  // ---- playlists ----
  ensureColumn(sqlite, "playlists", "plugin_logical_id", "TEXT");

  // ---- queues ----
  ensureColumn(sqlite, "device_queues", "owner_user_id", "TEXT");
  ensureColumn(sqlite, "device_queues", "source_playlist_id", "TEXT");
  ensureColumn(sqlite, "device_queues", "shuffle_order_json", "TEXT");
  ensureColumn(sqlite, "device_queues", "shuffle_pos", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(sqlite, "device_queues", "shuffle_len", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(sqlite, "device_queues", "queue_rev", "INTEGER NOT NULL DEFAULT 0");

  ensureColumn(sqlite, "local_queues", "source_playlist_id", "TEXT");
  ensureColumn(sqlite, "local_queues", "shuffle_order_json", "TEXT");
  ensureColumn(sqlite, "local_queues", "shuffle_pos", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(sqlite, "local_queues", "shuffle_len", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(sqlite, "local_queues", "queue_rev", "INTEGER NOT NULL DEFAULT 0");

  ensureColumn(sqlite, "group_queues", "owner_user_id", "TEXT");
  ensureColumn(sqlite, "group_queues", "source_playlist_id", "TEXT");
  ensureColumn(sqlite, "group_queues", "shuffle_order_json", "TEXT");
  ensureColumn(sqlite, "group_queues", "shuffle_pos", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(sqlite, "group_queues", "shuffle_len", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(sqlite, "group_queues", "queue_rev", "INTEGER NOT NULL DEFAULT 0");

  // 老库补表（新库已由 db/index.ts 建好；这里保持同一份 DDL，便于单测直接调用）
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS keyword_roam_user_state (
      keyword_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      date_str TEXT NOT NULL,
      playlist_id TEXT NOT NULL DEFAULT '',
      generated_at TEXT DEFAULT '',
      PRIMARY KEY (keyword_id, user_id, date_str)
    );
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
    -- batch 子进程刷新每用户副本后写待通知标记,主进程 worker 消费并 WS 定向推送
    -- (子进程内存 EventEmitter 事件主进程收不到)。
    CREATE TABLE IF NOT EXISTS plugin_pending_notifications (
      logical_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      event_type TEXT NOT NULL DEFAULT 'random-songs-changed',
      created_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (logical_id, user_id, event_type)
    );
  `);

  // ---- 推荐池唯一键迁移：(source_type, source_id) → (user_id, source_type, source_id) ----
  // 旧库残留旧唯一索引会让其他用户无法添加同一来源；先按用户去重再切换唯一键。
  try {
    sqlite.exec(`DROP INDEX IF EXISTS idx_recommend_pool_unique`);
    sqlite.exec(`
      DELETE FROM recommend_pool
      WHERE id NOT IN (
        SELECT MIN(id) FROM recommend_pool GROUP BY user_id, source_type, source_id
      )
    `);
    sqlite.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS uq_recommend_pool_user_source ON recommend_pool(user_id, source_type, source_id)`,
    );
  } catch (e: any) {
    log.warn(`recommend_pool 唯一键迁移失败(忽略): ${String(e?.message || e)}`);
  }

  // ---- 索引（依赖上面补列完成，必须放在补列之后） ----
  sqlite.exec(`
    CREATE INDEX IF NOT EXISTS idx_playlists_plugin_logical ON playlists(plugin_logical_id);
    CREATE INDEX IF NOT EXISTS idx_play_history_user_played ON play_history(user_id, played_at);
    CREATE INDEX IF NOT EXISTS idx_plugin_auto_match_jobs_status
      ON plugin_auto_match_jobs(status, priority, requested_at);
    CREATE INDEX IF NOT EXISTS idx_plugin_playlist_user_state_user
      ON plugin_playlist_user_state(user_id, logical_id);
    CREATE INDEX IF NOT EXISTS idx_keyword_roam_user_state_user
      ON keyword_roam_user_state(user_id, keyword_id);
  `);

  // ---- 一次性回填（settings 标记防重复全表扫） ----
  let mark: { value?: string } | undefined;
  let hasSettings = true;
  try {
    mark = sqlite
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get("db.smart_shuffle_backfill_v1") as { value?: string } | undefined;
  } catch {
    hasSettings = false;
  }
  if (mark?.value === "1") return;

  // users.last_active_at：取该用户 max(play_history.played_at)，无记录用 created_at。
  // 保证升级后每日任务的「活跃用户」集合立即可用，不会空转。
  try {
    const r = sqlite
      .prepare(
        `UPDATE users
         SET last_active_at = COALESCE(
           (SELECT MAX(played_at) FROM play_history WHERE play_history.user_id = users.id),
           NULLIF(created_at, ''),
           updated_at,
           strftime('%Y-%m-%dT%H:%M:%fZ','now')
         )
         WHERE last_active_at IS NULL OR last_active_at = ''`,
      )
      .run();
    if (r.changes > 0) log.info(`[DB] users.last_active_at 回填 ${r.changes} 行`);
  } catch (e: any) {
    log.warn(`users.last_active_at 回填失败(忽略): ${String(e?.message || e)}`);
  }

  // 已有插件托管用户副本（id = <logical>:<ownerId>）回填 plugin_logical_id 并归零
  // 全局匹配字段（source_platform/external_id/sync_enabled/favorite），防止被
  // localPlatformRecommend / findLocalRemotePlaylist 等全局查询误命中。
  try {
    const rows = sqlite
      .prepare(
        `SELECT id, owner_id FROM playlists
         WHERE plugin_logical_id IS NULL AND id LIKE 'pl-%:%'`,
      )
      .all() as Array<{ id: string; owner_id: string }>;
    const upd = sqlite.prepare(
      `UPDATE playlists
       SET plugin_logical_id = ?, source_platform = NULL, external_id = NULL,
           sync_enabled = 0, favorite = 0
       WHERE id = ?`,
    );
    let fixed = 0;
    for (const row of rows) {
      const idx = row.id.lastIndexOf(":");
      if (idx <= 0) continue;
      const logical = row.id.slice(0, idx);
      const owner = row.id.slice(idx + 1);
      if (!logical.startsWith("pl-")) continue;
      if (owner !== row.owner_id) continue;
      upd.run(logical, row.id);
      fixed++;
    }
    if (fixed > 0) log.info(`[DB] playlists.plugin_logical_id 回填 ${fixed} 行`);
  } catch (e: any) {
    log.warn(`playlists.plugin_logical_id 回填失败(忽略): ${String(e?.message || e)}`);
  }

  if (hasSettings) {
    try {
      sqlite
        .prepare(
          "INSERT INTO settings (key, value, updated_at) VALUES (?, '1', ?) ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at",
        )
        .run("db.smart_shuffle_backfill_v1", new Date().toISOString());
    } catch {
      /* 无 settings 表（极简单测库）：忽略 */
    }
  }
}

function ensureColumn(sqlite: DatabaseType, table: string, column: string, ddlType: string): void {
  let cols: Array<{ name?: string }>;
  try {
    cols = sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
  } catch {
    return; // 表不存在（极简单测库）：忽略
  }
  if (cols.length === 0) return;
  if (cols.some((c) => c.name === column)) return;
  sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddlType}`);
  log.info(`[DB] ${table} 补列 ${column}`);
}
