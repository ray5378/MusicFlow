import { describe, it, expect } from "vitest";
import { isSqliteBusyError, withSqliteBusyRetry } from "../../src/utils/sqliteBusy.js";

describe("SQLite BUSY 重试工具(2026-12-24)", () => {
  it("识别 SQLITE_BUSY / database is locked,不误判普通错误", () => {
    expect(isSqliteBusyError({ code: "SQLITE_BUSY", message: "database is locked" })).toBe(true);
    expect(isSqliteBusyError(new Error("database is locked"))).toBe(true);
    expect(isSqliteBusyError({ code: "SQLITE_LOCKED" })).toBe(true);
    expect(isSqliteBusyError(new Error("boom"))).toBe(false);
    expect(isSqliteBusyError(null)).toBe(false);
  });

  it("SQLITE_BUSY 时按退避重试并最终成功", async () => {
    let n = 0;
    const r = await withSqliteBusyRetry(
      "test",
      () => {
        n++;
        if (n < 3) {
          const e: any = new Error("database is locked");
          e.code = "SQLITE_BUSY";
          throw e;
        }
        return "ok";
      },
      { attempts: 3, baseDelayMs: 5 },
    );
    expect(r).toBe("ok");
    expect(n).toBe(3);
  });

  it("非 BUSY 错误立即抛出,不重试", async () => {
    let n = 0;
    await expect(
      withSqliteBusyRetry(
        "test",
        () => {
          n++;
          throw new Error("boom");
        },
        { attempts: 3, baseDelayMs: 1 },
      ),
    ).rejects.toThrow("boom");
    expect(n).toBe(1);
  });
});
