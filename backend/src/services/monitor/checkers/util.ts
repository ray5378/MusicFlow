import type { CheckResult, MonitorCategory } from "../types.js";
import { redactText } from "../types.js";

export interface TimeoutResult {
  timedOut: boolean;
  result: CheckResult;
}

/** 统一单项超时包装:超时返回 health="unknown"(不计失败、不触发告警)。 */
export async function withCheckTimeout(
  category: MonitorCategory,
  id: string,
  name: string,
  timeoutMs: number,
  run: () => Promise<{ ok: boolean; reason?: string }>,
): Promise<TimeoutResult> {
  let timer: NodeJS.Timeout | null = null;
  try {
    const outcome = await Promise.race([
      run(),
      new Promise<"__timeout__">((resolve) => {
        timer = setTimeout(() => resolve("__timeout__"), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (outcome === "__timeout__") {
      return {
        timedOut: true,
        result: { id, name, category, health: "unknown", reason: `检查超时(${timeoutMs}ms)` },
      };
    }
    return {
      timedOut: false,
      result: {
        id,
        name,
        category,
        health: outcome.ok ? "ok" : "error",
        reason: outcome.ok ? "" : redactText(outcome.reason || "检查失败"),
      },
    };
  } catch (e: any) {
    return {
      timedOut: false,
      result: {
        id,
        name,
        category,
        health: "error",
        reason: redactText(e?.message || e || "检查异常"),
      },
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
