// ==================== 镜像预装外置插件首次播种 ====================
// 镜像内置 /app/backend/preloaded-plugins/<id>/ 种子(构建期从插件仓库拉固定版本)。
// 首次启动(settings.plugins.preloaded_seeded_v1 未置位)时把缺失的预装插件复制到
// data/plugins/,之后写标记;标记置位后不再覆盖用户升级的版本、也不复活已卸载插件。
import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "../../utils/env.js";
import { getSetting, setSetting } from "../settings.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("PRELOAD");

export const PRELOADED_PLUGINS_SEEDED_KEY = "plugins.preloaded_seeded_v1";

export interface SeedPreloadedResult {
  /** 本次是否完成播种并写入 DB 标记。 */
  seeded: boolean;
  copied: string[];
  failed: string[];
}

/** 把镜像内 preloaded-plugins 中缺失的插件复制到 data/plugins（只播种一次）。 */
export function seedPreloadedPlugins(opts?: { srcRoot?: string }): SeedPreloadedResult {
  const out: SeedPreloadedResult = { seeded: false, copied: [], failed: [] };
  if (getSetting(PRELOADED_PLUGINS_SEEDED_KEY, "") === "1") return out;

  const srcRoot = opts?.srcRoot ?? path.resolve(process.cwd(), "preloaded-plugins");
  const destRoot = path.join(getDataDir(), "plugins");
  let entries: fs.Dirent[];
  try {
    if (!fs.existsSync(srcRoot) || !fs.statSync(srcRoot).isDirectory()) return out;
    entries = fs.readdirSync(srcRoot, { withFileTypes: true });
  } catch (e: any) {
    log.warn(`读取预装插件目录失败: ${e?.message || e}`);
    return out;
  }
  try {
    fs.mkdirSync(destRoot, { recursive: true });
  } catch (e: any) {
    log.warn(`创建插件目录失败: ${e?.message || e}`);
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dest = path.join(destRoot, entry.name);
    if (fs.existsSync(dest)) continue;
    try {
      fs.cpSync(path.join(srcRoot, entry.name), dest, { recursive: true });
      out.copied.push(entry.name);
      log.info(`预装插件 ${entry.name} 已初始化`);
    } catch (e: any) {
      out.failed.push(entry.name);
      log.warn(`预装插件 ${entry.name} 初始化失败: ${e?.message || e}`);
    }
  }
  if (out.failed.length === 0) {
    setSetting(PRELOADED_PLUGINS_SEEDED_KEY, "1");
    out.seeded = true;
  }
  return out;
}
