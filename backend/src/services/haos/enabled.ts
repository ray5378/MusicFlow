// ==================== HAOS 全局开关(管理员) ====================
// 2026-12-30 可插拔导航 + 插件开关:
//   开关存在 HAOS 插件配置里(configSchema 字段 haosEnabled,默认关闭)。
//   - 关闭:导航栏不出现 HAOS 入口(通用 /v1/nav 按 navEntry.configSwitch 判定)、
//     /v1/haos/* 与 /ws/haos 一律 403 HAOS_DISABLED、已有 HA 会话/WS 被断开;
//   - 打开:入口出现、接口放行,用户重新进入页面即恢复实时连接。
//   各用户的 HA 连接配置(haos_user_config)与仪表板(haos_user_dashboard)始终保留。
//   配置读取失败一律按「未启用」处理(fail-closed)。
import { getPluginConfig } from "../../plugins/registry.js";
import { HAOS_ENABLED_CONFIG_KEY, HAOS_PLUGIN_ID } from "../plugin/core/haos.js";

export function isHaosEnabled(): boolean {
  try {
    const cfg = getPluginConfig(HAOS_PLUGIN_ID);
    return cfg?.[HAOS_ENABLED_CONFIG_KEY] === true;
  } catch {
    return false;
  }
}
