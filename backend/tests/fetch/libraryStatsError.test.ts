// ==================== countLibraryPlanStats：total_changes 探针失败回落 ====================
//
// 写版本探针（SELECT total_changes()）在极端情况下抛错时，函数应回落 -1 仍返回统计，
// 不能因为缓存键探测失败把「只读统计」整条链路打挂。
// MUST be the first import。
import "../plugins/_env.js";

import { describe, expect, it, vi } from "vitest";
import { sqlite } from "../../src/db/index.js";
import { resolveFetchConfig } from "../../src/services/fetch/config.js";
import { countLibraryPlanStats } from "../../src/services/fetch/library.js";

describe("countLibraryPlanStats — 写版本探针异常容错", () => {
  it("total_changes 探针 prepare 抛错 → 回落 -1 仍返回四项统计", () => {
    const orig = sqlite.prepare.bind(sqlite);
    const spy = vi.spyOn(sqlite, "prepare").mockImplementation(((sql: string) => {
      if (String(sql).includes("total_changes")) throw new Error("probe fail");
      return orig(sql);
    }) as any);
    try {
      const r = countLibraryPlanStats(resolveFetchConfig());
      expect(r.total).toBeGreaterThanOrEqual(0);
      expect(r.attempted).toBeGreaterThanOrEqual(0);
      expect(r.cooled).toBeGreaterThanOrEqual(0);
      expect(r.pending).toBeGreaterThanOrEqual(0);
    } finally {
      spy.mockRestore();
    }
  });
});
