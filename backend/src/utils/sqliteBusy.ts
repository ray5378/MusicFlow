// ==================== SQLite BUSY 重试工具(2026-12-24) ====================
//
// 背景:主进程 + 批量子进程 + 周期任务共用同一个 SQLite 文件(WAL,单写者)。
// 当后台批量任务持有写锁超过 busy_timeout 时,随机歌曲 / 智能漫游等周期任务
// 会直接报 `database is locked` 并失败。这里提供应用层异步重试:
//   - 只重试 SQLITE_BUSY / SQLITE_LOCKED / "database is locked" 类瞬时错误;
//   - 其它错误立即抛出,不掩盖真实故障;
//   - 退避 100ms / 300ms / 900ms + 0~50ms 抖动,默认最多 3 次尝试;
//   - 调用方需保证被重试操作幂等(如整歌单重建、分块 UPDATE)。

import { createLogger } from "./logger.js";

const log = createLogger("SQLITE");

/** 判断是否 SQLite 写锁/忙错误(可重试)。 */
export function isSqliteBusyError(e: unknown): boolean {
  const err = e as any;
  const code = String(err?.code || "");
  const msg = String(err?.message || e || "");
  return (
    code === "SQLITE_BUSY" ||
    code === "SQLITE_LOCKED" ||
    /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg)
  );
}

export interface SqliteBusyRetryOptions {
  /** 最多尝试次数(含首次),默认 3。 */
  attempts?: number;
  /** 首次退避毫秒,默认 100(后续 ×3)。 */
  baseDelayMs?: number;
}

/** 异步重试包装:仅对 SQLite BUSY/LOCKED 重试,其它错误原样抛出。 */
export async function withSqliteBusyRetry<T>(
  label: string,
  fn: () => T | Promise<T>,
  opts?: SqliteBusyRetryOptions,
): Promise<T> {
  const attempts = Math.max(1, Math.floor(opts?.attempts ?? 3));
  const baseDelayMs = Math.max(1, Math.floor(opts?.baseDelayMs ?? 100));
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (!isSqliteBusyError(e) || i === attempts - 1) throw e;
      const delay = baseDelayMs * Math.pow(3, i) + Math.floor(Math.random() * 50);
      log.warn(`${label} 遇到 SQLITE_BUSY，第 ${i + 1}/${attempts} 次重试，${delay}ms 后重试`);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}
