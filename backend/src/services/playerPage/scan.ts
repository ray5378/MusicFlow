// 统一扫描(§20.6.4):一次触发所有声明「可扫描」的渲染器插件,返回逐模块结果。
//
// 协议实现留在各插件里(插件暴露 `scan()`),核心只做编排 —— 因此这里**不 import**
// services/dlna、services/airplay 等协议目录(renderer 边界守卫 B1)。
// 壳 / 切换器只认这份 DTO(moduleId + labelKey + icon),不出现协议字面量。
import { scanRenderers } from "../../plugins/renderers.js";
import { getPlayerTargetMeta } from "../playerTargetMeta.js";

export interface PlayerPageScanResult {
  /** 模块 / 协议标识(与 PlayerTargetMeta.protocol 同源)。 */
  moduleId: string;
  /** 展示名 i18n key(由服务端下发,前端不再拼协议名)。 */
  labelKey: string;
  /** MfIcon 名。 */
  icon: string;
  ok: boolean;
  count?: number;
}

/** 触发全部插件扫描;单个插件失败不影响其它插件,失败项 `ok=false`。 */
export async function scanAllPlayerTargets(): Promise<{ results: PlayerPageScanResult[] }> {
  const scanned = await scanRenderers();
  const results = scanned.map(({ protocol, ok, count }): PlayerPageScanResult => {
    const meta = getPlayerTargetMeta(protocol);
    return { moduleId: protocol, labelKey: meta.labelKey, icon: meta.icon, ok, ...(ok ? { count: count ?? 0 } : {}) };
  });
  return { results };
}
