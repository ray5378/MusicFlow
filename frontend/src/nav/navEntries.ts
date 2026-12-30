// ==================== 可插拔导航:核心页面表 + 插件条目合并(2026-12-30) ====================
// 左侧导航 = 核心内建页面条目(本文件定义,标题走 i18n 的 layout.* 键)
//          + 插件通过 manifest.navEntry 声明的条目(后端 /v1/nav 下发)。
// 核心不写死任何插件条目(如 HAOS):插件条目的标题/图标/路由/默认位次全来自 manifest。
// 顺序:默认按 order 升序;用户保存过顺序时,已保存条目按保存顺序排前,
//       未保存过的新条目(含新装插件)按默认位次追加在后。
import { PERM, type PermKey } from "../utils/perms";

/** 核心内建导航条目定义(可见性规则:adminOnly / perm / adminOrPerms)。 */
export interface NavCoreEntry {
  id: string;
  path: string;
  /** i18n 键(在 layout 命名空间下)。 */
  titleKey: string;
  icon: string;
  filled?: boolean;
  size?: number;
  /** 默认位次(越小越靠前);插件条目可用自己的 order 插在任意间隙。 */
  order: number;
  perm?: PermKey;
  adminOrPerms?: PermKey[];
  adminOnly?: boolean;
}

/** 后端 /v1/nav 下发的插件条目。 */
export interface NavPluginEntry {
  id: string;
  path: string;
  icon: string;
  title: string;
  titleEn?: string;
  order?: number;
}

/** 渲染用导航项(核心 + 插件合并、按顺序排好后)。 */
export interface NavItem {
  id: string;
  path: string;
  label: string;
  icon: string;
  filled?: boolean;
  size?: number;
  source: "core" | "plugin";
  order: number;
}

export interface NavVisibilityCtx {
  isAdmin: boolean;
  hasPerm: (p: PermKey) => boolean;
}

/**
 * 核心页面条目表(顺序即默认显示顺序,与改版前写死在 MainLayout 的菜单一致)。
 * 位次留出 10 的间隔:插件条目用 navEntry.order(如 HAOS=150)即可插在「学习」与
 * 管理项之间;新增插件条目无需改动本表。
 */
export const CORE_NAV_ENTRIES: readonly NavCoreEntry[] = [
  { id: "home", path: "/", titleKey: "layout.home", icon: "Home", order: 10 },
  { id: "playlists", path: "/playlists", titleKey: "layout.playlists", icon: "List", order: 20, perm: PERM.PLAYLIST_VIEW },
  { id: "songs", path: "/songs", titleKey: "layout.music", icon: "Headphones", order: 30, perm: PERM.LIBRARY_BROWSE },
  { id: "artists", path: "/artists", titleKey: "layout.artists", icon: "User", order: 40, perm: PERM.LIBRARY_BROWSE },
  { id: "albums", path: "/albums", titleKey: "layout.albums", icon: "Disc3", order: 50, perm: PERM.LIBRARY_BROWSE },
  { id: "favorites", path: "/favorites", titleKey: "layout.favorites", icon: "Heart", filled: true, size: 16, order: 60, perm: PERM.FAVORITES_MANAGE },
  { id: "genres", path: "/genres", titleKey: "layout.genres", icon: "Library", order: 70, perm: PERM.LIBRARY_BROWSE },
  {
    id: "groups",
    path: "/groups",
    titleKey: "layout.players",
    icon: "Speaker",
    order: 80,
    adminOrPerms: [PERM.RENDERER_MANAGE, PERM.RENDERER_USE],
  },
  { id: "flows", path: "/flows", titleKey: "layout.flows", icon: "Workflow", order: 90, adminOrPerms: [PERM.FLOW_MANAGE] },
  { id: "history", path: "/history", titleKey: "layout.playHistory", icon: "Clock", order: 100, perm: PERM.HISTORY_MANAGE },
  { id: "study", path: "/study", titleKey: "layout.study", icon: "BookOpen", order: 110, perm: PERM.STUDY_BROWSE },
  { id: "admin-plugins", path: "/admin/plugins", titleKey: "layout.pluginManage", icon: "Cable", order: 200, adminOnly: true },
  { id: "admin-sources", path: "/admin/sources", titleKey: "layout.mediaSources", icon: "FolderOpen", order: 210, adminOnly: true },
  { id: "admin-fetch", path: "/admin/fetch", titleKey: "layout.fetchManage", icon: "Download", order: 220, adminOnly: true },
  { id: "audio", path: "/audio", titleKey: "layout.audio", icon: "SlidersHorizontal", order: 230, perm: PERM.RENDERER_USE },
  { id: "admin-notify", path: "/admin/notify", titleKey: "layout.notifyManage", icon: "Bell", order: 240, adminOnly: true },
  { id: "admin-users", path: "/admin/users", titleKey: "layout.userManage", icon: "User", order: 250, adminOnly: true },
  { id: "settings", path: "/settings", titleKey: "layout.systemSettings", icon: "Settings", order: 260 },
];

/** 核心条目对当前用户是否可见(与改版前模板里的 v-if 规则一一对应)。 */
export function isCoreEntryVisible(e: NavCoreEntry, ctx: NavVisibilityCtx): boolean {
  if (e.adminOnly) return ctx.isAdmin;
  if (e.perm && !ctx.hasPerm(e.perm)) return false;
  if (e.adminOrPerms && !(ctx.isAdmin || e.adminOrPerms.some((p) => ctx.hasPerm(p)))) return false;
  return true;
}

/** 插件条目按当前界面语言取标题(缺英文回退默认标题)。 */
export function pluginEntryLabel(e: NavPluginEntry, lang: string): string {
  if (String(lang || "").toLowerCase().startsWith("en")) return e.titleEn || e.title;
  return e.title;
}

export interface BuildNavItemsOptions {
  core: readonly NavCoreEntry[];
  pluginEntries: readonly NavPluginEntry[];
  order: readonly string[];
  ctx: NavVisibilityCtx;
  t: (key: string) => string;
  lang: string;
}

/**
 * 合并核心条目与插件条目 → 过滤不可见项 → 按「用户保存顺序优先 + 默认位次追加」排序。
 * 纯函数(不依赖 Vue/pinia),便于单测。
 */
export function buildNavItems(opts: BuildNavItemsOptions): NavItem[] {
  const items: NavItem[] = [];
  const coreIds = new Set<string>();
  for (const e of opts.core) {
    coreIds.add(e.id);
    if (!isCoreEntryVisible(e, opts.ctx)) continue;
    items.push({
      id: e.id,
      path: e.path,
      label: opts.t(e.titleKey),
      icon: e.icon,
      ...(e.filled ? { filled: true } : {}),
      ...(e.size ? { size: e.size } : {}),
      source: "core",
      order: e.order,
    });
  }
  for (const e of opts.pluginEntries) {
    if (!e || typeof e.id !== "string" || !e.id || coreIds.has(e.id)) continue;
    const orderNum = Number(e.order);
    items.push({
      id: e.id,
      path: e.path,
      label: pluginEntryLabel(e, opts.lang),
      icon: e.icon,
      source: "plugin",
      order: Number.isFinite(orderNum) ? orderNum : 10000,
    });
  }
  // 默认顺序:按 order 升序(稳定排序,同位次保留原始先后)。
  items.sort((a, b) => a.order - b.order);
  // 用户自定义顺序:已保存的 id 按保存顺序在前;未保存过的条目按默认顺序追加在后。
  const byId = new Map(items.map((it) => [it.id, it]));
  const out: NavItem[] = [];
  const used = new Set<string>();
  for (const id of opts.order) {
    if (typeof id !== "string") continue;
    const it = byId.get(id);
    if (it && !used.has(id)) {
      out.push(it);
      used.add(id);
    }
  }
  for (const it of items) {
    if (!used.has(it.id)) out.push(it);
  }
  return out;
}
