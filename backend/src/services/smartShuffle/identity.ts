// ==================== 插件身份注册表(含停用插件) ====================
//
// 核心只按已安装插件的 manifest 声明与可选钩子识别「用户级逻辑歌单」,不 import
// 任何插件业务文件、不硬编码 pl-kw- 前缀或插件 id。
//
// 识别来源:
//   1. manifest.homePlaylistId / manifest.homePlaylistIds[].id(首页固定卡逻辑歌单);
//   2. impl.isDeclaredUserPlaylist(logicalId) 可选钩子(适合动态逻辑歌单,如按关键词生成的类合)。
//
// 注册表覆盖全部已安装插件(含停用);停用插件仍可识别逻辑 id、解析已有行与固定保护。
// 生成/自愈只走启用插件(由消费方自行判断 enabled)。

import { sqlite } from "../../db/index.js";
import { listRegistered } from "../../plugins/registry.js";

export interface InstalledPluginInfo {
  id: string;
  manifest: any;
  impl: any;
  enabled: boolean;
}

export interface PlaylistDeclaration {
  pluginId: string;
  pluginEnabled: boolean;
  /** home=manifest 声明;scope=impl 钩子声明(动态逻辑歌单) */
  kind: "home" | "scope";
}

/** 已安装插件清单(registry 中已注册的全部插件;enabled 取 DB plugins 行)。 */
export function listInstalledPlugins(): InstalledPluginInfo[] {
  const enabledById = new Map<string, boolean>();
  try {
    for (const r of sqlite.prepare("SELECT name, enabled FROM plugins").all() as Array<{
      name: string;
      enabled: number;
    }>) {
      enabledById.set(r.name, !!r.enabled);
    }
  } catch {
    /* plugins 表尚不存在(极简单测):按未启用处理 */
  }
  return listRegistered().map(({ manifest, impl }) => ({
    id: manifest.id,
    manifest,
    impl,
    enabled: enabledById.get(manifest.id) ?? false,
  }));
}

/** manifest 声明的首页卡逻辑 id 列表(多卡 homePlaylistIds 优先)。 */
export function homePlaylistIdsOf(manifest: any): string[] {
  if (Array.isArray(manifest?.homePlaylistIds) && manifest.homePlaylistIds.length) {
    return manifest.homePlaylistIds
      .map((c: any) => String(c?.id || "").trim())
      .filter(Boolean);
  }
  const single = String(manifest?.homePlaylistId || "").trim();
  return single ? [single] : [];
}

function safeScopeMatch(impl: any, logicalId: string): boolean {
  if (typeof impl?.isDeclaredUserPlaylist !== "function") return false;
  try {
    return !!impl.isDeclaredUserPlaylist(logicalId);
  } catch {
    return false;
  }
}

/** 查某逻辑 id 的声明(含停用插件);未声明返回 null。 */
export function findPlaylistDeclaration(logicalId: string): PlaylistDeclaration | null {
  const id = String(logicalId || "").trim();
  if (!id) return null;
  for (const p of listInstalledPlugins()) {
    if (homePlaylistIdsOf(p.manifest).includes(id)) {
      return { pluginId: p.id, pluginEnabled: p.enabled, kind: "home" };
    }
  }
  for (const p of listInstalledPlugins()) {
    if (safeScopeMatch(p.impl, id)) {
      return { pluginId: p.id, pluginEnabled: p.enabled, kind: "scope" };
    }
  }
  return null;
}

/** 某 id 是否被任一已安装插件(含停用)声明为用户级逻辑歌单(物理副本 id `<logical>:<userId>` 不算)。 */
export function isDeclaredLogicalPlaylist(logicalId: string): boolean {
  const id = String(logicalId || "").trim();
  // 物理副本 id 形如 `<logical>:<userId>`;逻辑 id 本身不允许包含 ':'。
  if (!id || id.includes(":")) return false;
  return !!findPlaylistDeclaration(id);
}

/** 物理副本 id `<logicalId>:<userId>` 归一为逻辑 id;普通歌单/物理 id 原样返回。 */
export function toLogicalPlaylistId(playlistId: string): string {
  const raw = String(playlistId || "").trim();
  if (!raw) return raw;
  if (isDeclaredLogicalPlaylist(raw)) return raw;
  const idx = raw.lastIndexOf(":");
  if (idx > 0) {
    const logical = raw.slice(0, idx);
    if (isDeclaredLogicalPlaylist(logical)) return logical;
  }
  return raw;
}

/** 收集全部已安装插件声明的逻辑 id(首页卡静态 id + 钩子枚举的可选 logicalIds())。 */
export function listDeclaredLogicalIds(): string[] {
  const out = new Set<string>();
  for (const p of listInstalledPlugins()) {
    for (const id of homePlaylistIdsOf(p.manifest)) out.add(id);
    const enumFn = p.impl?.listDeclaredUserPlaylists;
    if (typeof enumFn === "function") {
      try {
        const list = enumFn.call(p.impl);
        if (Array.isArray(list)) {
          for (const id of list) {
            if (typeof id === "string" && id) out.add(id);
          }
        }
      } catch {
        /* 插件钩子异常不影响识别 */
      }
    }
  }
  return [...out];
}

/**
 * 按插件自定义键(如关键词 id)解析其声明的逻辑歌单 id:遍历已安装插件(含停用)
 * 调 impl.logicalPlaylistIdForKey(key);核心不拼前缀、不 import 插件业务文件。
 */
export function findDeclaredLogicalIdForKey(key: string): string | null {
  const k = String(key || "").trim();
  if (!k) return null;
  for (const p of listInstalledPlugins()) {
    const fn = p.impl?.logicalPlaylistIdForKey;
    if (typeof fn !== "function") continue;
    try {
      const id = fn.call(p.impl, k);
      if (typeof id === "string" && id) return id;
    } catch {
      /* 插件钩子异常跳过 */
    }
  }
  return null;
}

/** 查逻辑 id 对应已安装插件(含停用)的注册信息;未声明返回 null。 */
export function findInstalledPluginForLogical(logicalId: string): InstalledPluginInfo | null {
  const decl = findPlaylistDeclaration(logicalId);
  if (!decl) return null;
  return listInstalledPlugins().find((p) => p.id === decl.pluginId) || null;
}
