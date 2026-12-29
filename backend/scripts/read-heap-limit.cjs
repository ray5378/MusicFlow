#!/usr/bin/env node
// entrypoint 在 exec node 前调用：只读打开 data/musicflow.db 读取
// settings.memory.max_old_space_mb，输出合法数值(128-1024 的整数)到 stdout。
// 任何异常/缺库/缺表/非法值都静默不输出，由 entrypoint 回退默认 256MB。
"use strict";
const fs = require("node:fs");
const path = require("node:path");

function main() {
  const dataDir = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : "/app/backend/data";
  const dbFile = path.join(dataDir, "musicflow.db");
  if (!fs.existsSync(dbFile)) return;
  let Database;
  try {
    Database = require("better-sqlite3");
  } catch {
    return;
  }
  let db;
  try {
    db = new Database(dbFile, { readonly: true, fileMustExist: true, timeout: 2000 });
    const row = db
      .prepare("SELECT value FROM settings WHERE key = ?")
      .get("memory.max_old_space_mb");
    const raw = row && row.value !== undefined && row.value !== null ? String(row.value).trim() : "";
    const n = Number(raw);
    if (raw && Number.isInteger(n) && n >= 128 && n <= 1024) process.stdout.write(String(n));
  } catch {
    /* 回退默认值 */
  } finally {
    try {
      if (db) db.close();
    } catch {
      /* ignore */
    }
  }
}

main();
