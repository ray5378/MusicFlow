// ==================== fetch_download_attempts 旧结构就地重建测试 ====================
//
// PATCH21 之前该表只有 4 列；v5.1.23 起带 error_code / fail_count。
// ensureDownloadAttemptsTable 的 ensured 是模块级单例标志，所以单独成文件（、独立 DB/模块实例），
// 先造一张旧结构表再首次调用建表函数，锁死 DROP + 重建并补齐新列、旧行丢弃（可轮转临时表）。
// MUST be the first import。
import "../plugins/_env.js";

import { describe, expect, it } from "vitest";
import { sqlite } from "../../src/db/index.js";
import { ensureDownloadAttemptsTable } from "../../src/services/fetch/attempts.js";

describe("ensureDownloadAttemptsTable — 旧结构迁移", () => {
  it("旧 4 列表缺 error_code/fail_count → DROP 重建为 6 列且旧行清空", () => {
    sqlite.prepare("DROP TABLE IF EXISTS fetch_download_attempts").run();
    sqlite
      .prepare(
        `CREATE TABLE fetch_download_attempts (
           song_key TEXT PRIMARY KEY,
           attempted_at TEXT NOT NULL,
           batch_id TEXT NOT NULL,
           status TEXT NOT NULL
         )`,
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO fetch_download_attempts (song_key, attempted_at, batch_id, status) VALUES (?, ?, ?, ?)",
      )
      .run("legacy-key", new Date().toISOString(), "b-legacy", "failed");

    ensureDownloadAttemptsTable();

    const cols = (
      sqlite.prepare("PRAGMA table_info(fetch_download_attempts)").all() as { name: string }[]
    ).map((c) => c.name);
    expect(cols).toEqual(
      expect.arrayContaining(["song_key", "attempted_at", "batch_id", "status", "error_code", "fail_count"]),
    );
    expect(cols).toHaveLength(6);
    const row = sqlite.prepare("SELECT COUNT(*) AS n FROM fetch_download_attempts").get() as {
      n: number;
    };
    expect(row.n).toBe(0);
  });
});
