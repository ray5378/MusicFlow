// ==================== ensureDownloadAttemptsTable：建表失败降级不抛 ====================
//
// 锁死 attempts.ts 的 catch 分支：台账建表/升级失败只打 warn 并置 ensured，
// 不阻断下载流程（后续读写会因表不可用自行降级/失败，但入口不炸）。
// MUST be the first import。
import "../plugins/_env.js";

import { describe, expect, it, vi } from "vitest";
import { sqlite } from "../../src/db/index.js";
import { ensureDownloadAttemptsTable } from "../../src/services/fetch/attempts.js";

describe("ensureDownloadAttemptsTable — 建表异常降级", () => {
  it("sqlite.prepare 抛错时不向外抛异常（warn 后置 ensured 幂等）", () => {
    const orig = sqlite.prepare.bind(sqlite);
    const spy = vi.spyOn(sqlite, "prepare").mockImplementation((() => {
      throw new Error("模拟台账建表失败");
    }) as any);
    try {
      expect(() => ensureDownloadAttemptsTable()).not.toThrow();
      // enabled 置位后重复调用直接返回（不再触达 prepare）
      expect(() => ensureDownloadAttemptsTable()).not.toThrow();
    } finally {
      spy.mockRestore();
      void orig;
    }
  });
});
