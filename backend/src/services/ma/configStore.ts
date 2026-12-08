// ==================== MA 配置来源：Web 插件页 ====================
//
// 配置只存 `plugins` 表的 `ma-renderer` 行（内置插件，随发版播种）。
// 这里负责把 DB 行读出来喂给 config.ts 的内存缓存：
//   - 启动装配层调用 refreshMaConfig() 预热；
//   - 插件保存路由在写库后调用 refreshMaConfig()，再触发 reloadMaRuntime()。
// 读库只在显式刷新时发生，热路径（isMaBackend）不碰 DB。
import { db } from "../../db/index.js";
import { plugins } from "../../db/schema.js";
import { applyMaConfig, loadMaConfig } from "./config.js";
import type { MaConfig } from "./types.js";

export const MA_RENDERER_ID = "ma-renderer";

let loaded = false;

function readConfigRow(): unknown {
  try {
    const rows = db
      .select({ id: plugins.id, name: plugins.name, config: plugins.config })
      .from(plugins)
      .all() as Array<{ id: string; name: string; config: string | null }>;
    const row = rows.find((r) => r.id === MA_RENDERER_ID || r.name === MA_RENDERER_ID);
    if (!row?.config) return {};
    const parsed = JSON.parse(row.config);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    // 表未就绪 / JSON 损坏 → 视为未配置（不阻塞启动）。
    return {};
  }
}

/** 从插件行重读配置并覆盖内存缓存。 */
export function refreshMaConfig(): MaConfig {
  loaded = true;
  return applyMaConfig(readConfigRow());
}

/** 读当前生效配置；首次调用时自动从 DB 预热。 */
export function getMaConfig(): MaConfig {
  if (!loaded) refreshMaConfig();
  return loadMaConfig();
}

/** 是否已配置 MA（页面填了 baseUrl + token 且控制模式非 off）。 */
export function isMaConfigured(): boolean {
  return getMaConfig().backend === "ma";
}
