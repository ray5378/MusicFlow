// ==================== 应用级可运营配置 ====================
//
// 这些值原先只能写在 docker-compose 的 environment 里,改一次要重建容器。
// 现在统一走「设置表优先 + 环境变量兜底」:前端「系统设置 → 服务配置」改完即时生效。
// 为什么单独一个模块而不是塞进 utils/env:CORS 中间件在启动时就装配,env 又被 db 依赖,
// 若 env 反向 import settings(→db)会形成循环;这里从上层汇总,不参与 db 初始化链。
//
// 播放历史保留天数已迁出本模块:改由 core-smart-shuffle 插件配置推导
// (getRetentionDays() = 全局默认窗口 defaultDays,默认 7 天),旧 app.playHistoryRetentionDays
// 键不再读写(升级时清理,见 services/smartShuffle/config.ts)。
import { getSetting, setSetting } from "./settings.js";
import { getCorsOrigins } from "../utils/env.js";

/** 跨域来源白名单(JSON 数组串)。空数组 = 反射请求方 Origin。 */
export const CORS_ORIGINS_KEY = "app.corsOrigins";

export function corsOrigins(): string[] {
  const raw = getSetting(CORS_ORIGINS_KEY, "");
  if (raw) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return arr.map((x) => String(x).trim()).filter(Boolean);
    } catch {
      /* 历史值可能是逗号串 */
    }
    return raw.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return getCorsOrigins();
}

export interface AppConfigPatch {
  corsOrigins?: unknown;
  /** 兼容旧客户端:忽略该字段(播放历史保留期 = 智能随机全局默认窗口)。 */
  playHistoryRetentionDays?: unknown;
}

/**
 * 保存服务配置并回读生效值。
 * 白名单只接受 `*` 与 http(s) 来源(其余丢弃,避免写成任意串导致 CORS 静默失效)。
 */
export function saveAppConfig(input: AppConfigPatch): { corsOrigins: string[] } {
  const out = { corsOrigins: corsOrigins() };
  if (input.corsOrigins !== undefined) {
    const raw = Array.isArray(input.corsOrigins)
      ? input.corsOrigins
      : String(input.corsOrigins).split(/[\n,]/);
    const list = raw
      .map((s) => String(s).trim())
      .filter(Boolean)
      .filter((s) => s === "*" || /^https?:\/\/[^\s]+$/i.test(s));
    out.corsOrigins = Array.from(new Set(list));
    setSetting(CORS_ORIGINS_KEY, JSON.stringify(out.corsOrigins));
  }
  return out;
}
