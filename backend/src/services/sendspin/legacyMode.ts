import fs from "node:fs";

/** [2026-12-05 测试] 对齐 v4.15.14 的旧参数/逻辑开关。
 *
 *  通过 `/app/backend/data/.legacy_v41514` 标志文件或环境变量
 *  `MF_LEGACY_V41514=1` 打开，删除文件/变量即恢复新行为，便于 A/B 与回退。
 */
export const LEGACY_V41514: boolean = (() => {
  if (process.env.MF_LEGACY_V41514 === "1") return true;
  try {
    return fs.existsSync("/app/backend/data/.legacy_v41514");
  } catch {
    return false;
  }
})();
