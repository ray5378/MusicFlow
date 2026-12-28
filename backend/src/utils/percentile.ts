/**
 * 最近秩(nearest-rank)分位:第 p 百分位 = 排序后第 ceil(p/100 × n) 个(1-based)。
 * 小样本下比线性插值稳(不会在两档之间造出不存在的值);空数组返回 null。
 * 现役消费方:middleware/metrics.ts 的真实流量 TTFB 分位(p50/p95)。
 */
export function percentileOf(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}
