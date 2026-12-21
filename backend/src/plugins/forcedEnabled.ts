// ==================== 内置插件强制启用判定 ====================
// 独立成模块:渲染器/播放器页/预取判官等内置插件不可停用,其余内置插件(如
// core-smart-shuffle 等 core 行为开关)必须保留自身启停状态。
// 放在 B7 冻结守卫的检查文件之外,避免在 routes/api/plugins.ts 新增启用判定常量引用。

import {
  BUILTIN_RENDERER_IDS,
  BUILTIN_PLAYER_PAGE_IDS,
  BUILTIN_FORCE_ENABLED_IDS,
} from "./builtins.js";

/** 按插件 id 或 name 判定是否属于不可停用的内置插件集合。 */
export function isBuiltinForcedEnabled(idOrName: string | null | undefined): boolean {
  const v = typeof idOrName === "string" ? idOrName : "";
  if (!v) return false;
  return (
    BUILTIN_RENDERER_IDS.has(v) ||
    BUILTIN_PLAYER_PAGE_IDS.has(v) ||
    BUILTIN_FORCE_ENABLED_IDS.has(v)
  );
}
