// 音源插件:直接调用 pingPlugin(不走 pingAllHealth 的 60s 缓存),
// 明确 down/degraded/抛错计失败;超时单独按「未知」不计失败、不触发告警。
import { pingPlugin } from "../../../plugins/health.js";
import type { CheckResult } from "../types.js";
import { withCheckTimeout } from "./util.js";

export async function checkSourcePlugin(
  pluginId: string,
  pluginName: string,
  impl: any,
  timeoutMs: number,
): Promise<CheckResult> {
  const id = `source:${pluginId}`;
  const { result } = await withCheckTimeout("source_plugin", id, pluginName, timeoutMs, async () => {
    const r = await pingPlugin(impl);
    if (!r) return { ok: true };
    if (r.status === "green" || r.status === "unknown" || r.status === "none") {
      return { ok: true };
    }
    return { ok: false, reason: r.message || `插件自检状态 ${r.status}` };
  });
  return result;
}
