// ==================== percentileOf(纯函数)回归守卫 ====================
// 从已移除的探针测试迁出:金丝雀探针已移除,本函数仍为真实流量 TTFB 分位所用。
import { describe, it, expect } from "vitest";
import { percentileOf } from "../../src/utils/percentile.js";

describe("percentileOf:nearest-rank 分位", () => {
  it("空数组 → null(没有样本就不编分位)", () => {
    expect(percentileOf([], 50)).toBeNull();
  });
  it("单样本任何分位都是它", () => {
    expect(percentileOf([42], 50)).toBe(42);
    expect(percentileOf([42], 99)).toBe(42);
  });
  it("[10,20,30,40] p50=20 p95=40(ceil 秩,不插值造值)", () => {
    expect(percentileOf([10, 20, 30, 40], 50)).toBe(20);
    expect(percentileOf([10, 20, 30, 40], 95)).toBe(40);
  });
  it("乱序输入按排序后取值", () => {
    expect(percentileOf([40, 10, 30, 20], 50)).toBe(20);
  });
});
