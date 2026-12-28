// 通知与监控扩展列迁移(SQLite ALTER TABLE,幂等)。
import type Database from "better-sqlite3";

export function ensureNotifyMonitorColumns(sqlite: Database.Database): void {
  const hookCols = new Set(
    (sqlite.prepare("PRAGMA table_info(notify_hooks)").all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!hookCols.has("monitor_enabled")) {
    sqlite.exec("ALTER TABLE notify_hooks ADD COLUMN monitor_enabled INTEGER NOT NULL DEFAULT 0");
  }
  if (!hookCols.has("monitor_targets_json")) {
    sqlite.exec("ALTER TABLE notify_hooks ADD COLUMN monitor_targets_json TEXT NOT NULL DEFAULT '[]'");
  }
  const deliveryCols = new Set(
    (sqlite.prepare("PRAGMA table_info(notify_deliveries)").all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!deliveryCols.has("category")) {
    sqlite.exec("ALTER TABLE notify_deliveries ADD COLUMN category TEXT NOT NULL DEFAULT ''");
  }
  if (!deliveryCols.has("object_id")) {
    sqlite.exec("ALTER TABLE notify_deliveries ADD COLUMN object_id TEXT NOT NULL DEFAULT ''");
  }
  if (!deliveryCols.has("object_name")) {
    sqlite.exec("ALTER TABLE notify_deliveries ADD COLUMN object_name TEXT NOT NULL DEFAULT ''");
  }
}
