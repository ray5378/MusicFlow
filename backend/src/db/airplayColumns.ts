import type { Database as DatabaseType } from "better-sqlite3";
import { createLogger } from "../utils/logger.js";

const log = createLogger("db");

/**
 * airplay_device_state 老库补列（新库由 db/index.ts 的 CREATE TABLE 直接建好）。
 *
 * `ap2_latency_ms`：[C-14/O-03] 按设备的 AP2 抖动缓冲深度（ms）：
 *   0 = 自动（回落 `MF_AIRPLAY_AP2_LATENCY_MS` / `AP2_DEFAULT_LATENCY_FRAMES`）；
 *   250–3000 = 显式声明给接收端的 latencyMin（合法化在 rates.ts::clampAp2LatencyMs）。
 *
 * 与 db/songCountColumn.ts 同模式：群组不变量守卫要求 db/index.ts 保持
 * 「CREATE TABLE 为唯一 schema 来源」，老库补列放在本文件、幂等执行。
 */
export function ensureAirPlayDeviceColumns(sqlite: DatabaseType): void {
  const cols = sqlite.prepare("PRAGMA table_info(airplay_device_state)").all() as Array<{
    name?: string;
  }>;
  if (cols.some((c) => c.name === "ap2_latency_ms")) return;
  sqlite.exec("ALTER TABLE airplay_device_state ADD COLUMN ap2_latency_ms INTEGER NOT NULL DEFAULT 0");
  log.info("[DB] airplay_device_state 补列 ap2_latency_ms");
}
