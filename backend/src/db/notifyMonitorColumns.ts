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
  if (!hookCols.has("urls_json")) {
    sqlite.exec("ALTER TABLE notify_hooks ADD COLUMN urls_json TEXT NOT NULL DEFAULT '[]'");
  }
  // 通知类型列（webhook / wecom_bot）：仅在首次加列时按企业微信群机器人地址回填一次，
  // 幂等且不覆盖用户后续手动选择的 type。
  if (!hookCols.has("type")) {
    sqlite.exec("ALTER TABLE notify_hooks ADD COLUMN type TEXT NOT NULL DEFAULT 'webhook'");
    sqlite.exec(
      "UPDATE notify_hooks SET type = 'wecom_bot' WHERE url LIKE '%qyapi.weixin.qq.com/cgi-bin/webhook/send%' " +
      "OR urls_json LIKE '%qyapi.weixin.qq.com/cgi-bin/webhook/send%'",
    );
  }
  // 旧库回填：url 列迁入 urls_json（数组 JSON），url 列保留并继续同步首地址。
  const legacyRows = sqlite.prepare(
    "SELECT id, url FROM notify_hooks WHERE (urls_json IS NULL OR urls_json = '' OR urls_json = '[]') AND url <> ''",
  ).all() as Array<{ id: string; url: string }>;
  const upd = sqlite.prepare("UPDATE notify_hooks SET urls_json = ? WHERE id = ?");
  for (const row of legacyRows) upd.run(JSON.stringify([row.url]), row.id);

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
  if (!deliveryCols.has("url")) {
    sqlite.exec("ALTER TABLE notify_deliveries ADD COLUMN url TEXT NOT NULL DEFAULT ''");
  }
}
