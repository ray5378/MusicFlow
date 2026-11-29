// 播放器页模块注册中心(§20.6.4)。
//
// 核心只认这份聚合结果:模块清单、行、动态选项、扫描。协议差异全部留在各插件实现里
// (renderer 插件实现 `playerPageModules/playerPageRows/playerPageScan`,`playerPage`
// 类型插件实现 `modules/rows/options/scan`),本文件不 import 任何协议服务。
import { getEnabledPlugins, getPlugin } from "../../plugins/registry.js";
import type {
  PlayerPageContext,
  PlayerPageModuleSchema,
  PlayerPageRow,
} from "../../plugins/types.js";
import { hasPerm } from "../access.js";
import { validatePlayerPageModules, validatePlayerPageRows } from "./schema.js";

interface PageEntry {
  pluginId: string;
  type: string;
  impl: any;
}

function entries(): PageEntry[] {
  return getEnabledPlugins()
    .map(({ manifest, impl }) => ({ pluginId: manifest.id, type: manifest.type, impl }))
    .filter((e) => e.type === "playerPage"
      || typeof e.impl?.playerPageModules === "function");
}

function moduleVisible(m: PlayerPageModuleSchema, ctx: PlayerPageContext): boolean {
  if (!m.permission) return true;
  if (m.permission === "renderer.use") return ctx.perms.use;
  if (m.permission === "renderer.manage") return ctx.perms.manage;
  return hasPerm(ctx.userId, ctx.isAdmin, m.permission);
}

function modulesOf(e: PageEntry, ctx: PlayerPageContext): PlayerPageModuleSchema[] {
  if (e.type === "playerPage") {
    return typeof e.impl?.modules === "function" ? (e.impl.modules(ctx) ?? []) : [];
  }
  return typeof e.impl?.playerPageModules === "function" ? (e.impl.playerPageModules(ctx) ?? []) : [];
}

/** 当前用户可见模块(已按权限过滤),按 order 升序。schema 非法 → 抛错。 */
export function listPlayerPageModules(ctx: PlayerPageContext): PlayerPageModuleSchema[] {
  const all: PlayerPageModuleSchema[] = [];
  for (const e of entries()) {
    for (const m of modulesOf(e, ctx)) {
      all.push({
        ...m,
        pluginId: e.pluginId,
        rowsUrl: `/v1/player-page/modules/${encodeURIComponent(m.id)}/rows`,
      });
    }
  }
  validatePlayerPageModules(all);
  return all
    .filter((m) => moduleVisible(m, ctx))
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

function entryFor(pluginId: string): PageEntry | undefined {
  return entries().find((e) => e.pluginId === pluginId);
}

/** 模块归一化行;模块未知 / 无权限 → null(路由 404)。 */
export async function getPlayerPageRows(
  moduleId: string,
  ctx: PlayerPageContext,
): Promise<PlayerPageRow[] | null> {
  const mod = listPlayerPageModules(ctx).find((m) => m.id === moduleId);
  if (!mod?.pluginId) return null;
  const e = entryFor(mod.pluginId);
  if (!e) return null;
  let rows: PlayerPageRow[] | undefined;
  if (e.type === "playerPage") {
    rows = typeof e.impl?.rows === "function" ? await e.impl.rows(moduleId, ctx) : undefined;
  } else {
    rows = typeof e.impl?.playerPageRows === "function" ? await e.impl.playerPageRows(moduleId, ctx) : undefined;
  }
  if (!Array.isArray(rows)) return null;
  return validatePlayerPageRows(moduleId, rows);
}

/** 动态选项(如群组成员候选);无插件认领 → null(路由 404)。 */
export async function getPlayerPageOptions(key: string, ctx: PlayerPageContext): Promise<unknown | null> {
  for (const e of entries()) {
    if (typeof e.impl?.options !== "function") continue;
    const out = await e.impl.options(key, ctx);
    if (out !== undefined && out !== null) return out;
  }
  return null;
}

export interface PlayerPageScanResult {
  moduleId: string;
  labelKey: string;
  icon: string;
  ok: boolean;
  count?: number;
  errorKey?: string;
}

/** 触发全部 `supportsScan` 模块;单模块失败不影响其它模块。 */
export async function scanPlayerPageModules(ctx: PlayerPageContext): Promise<{ results: PlayerPageScanResult[] }> {
  const results: PlayerPageScanResult[] = [];
  for (const mod of listPlayerPageModules(ctx)) {
    if (!mod.supportsScan || !mod.pluginId) continue;
    const e = getPlugin(mod.pluginId);
    const impl: any = e?.impl;
    if (!e || !impl) continue;
    const run = e.manifest.type === "playerPage" ? impl.scan : impl.playerPageScan;
    if (typeof run !== "function") continue;
    try {
      const count = await run.call(impl, mod.id, ctx);
      results.push({
        moduleId: mod.id,
        labelKey: mod.titleKey,
        icon: mod.icon,
        ok: true,
        ...(typeof count === "number" ? { count } : {}),
      });
    } catch {
      results.push({ moduleId: mod.id, labelKey: mod.titleKey, icon: mod.icon, ok: false, errorKey: "groups.scanFailed" });
    }
  }
  return { results };
}
