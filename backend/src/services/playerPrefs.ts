// 播放器「按用户级隐藏」偏好:每个用户可把某台 DLNA/AirPlay 设备/群组设成
// 「不显示在我自己的播放器切换弹窗里」。仅影响本人列表,不禁用设备(他人仍可
// 使用),管理员同样受自己的隐藏影响,独立于播放器授权(user_renderer_grants)。
// peerId = "dlna:<id>" | "airplay:<id>" | "group:<id>"。
import { db } from "../db/index.js";
import { playerPrefs, playerNameOverrides, playerPageLayouts } from "../db/schema.js";
import { eq, and } from "drizzle-orm";

/** 返回该用户隐藏的所有 peerId。ownerUserId 为空时(未登录)恒为空集。 */
export function getHiddenPeerIds(ownerUserId: string): Set<string> {
  if (!ownerUserId) return new Set();
  const rows = db.select().from(playerPrefs).where(eq(playerPrefs.ownerUserId, ownerUserId)).all();
  return new Set(rows.filter((r) => r.hidden === 1).map((r) => r.peerId));
}

/** 设置/取消该用户对某 peerId 的隐藏。hidden=false 时删除行(等同未隐藏)。 */
export function setPeerHidden(ownerUserId: string, peerId: string, hidden: boolean): void {
  if (!ownerUserId || !peerId) return;
  const cond = and(eq(playerPrefs.ownerUserId, ownerUserId), eq(playerPrefs.peerId, peerId));
  const existing = db.select().from(playerPrefs).where(cond).get();
  const now = new Date().toISOString();
  if (hidden) {
    if (existing) db.update(playerPrefs).set({ hidden: 1, updatedAt: now }).where(cond).run();
    else db.insert(playerPrefs).values({ ownerUserId, peerId, hidden: 1, updatedAt: now }).run();
  } else if (existing) {
    db.delete(playerPrefs).where(cond).run();
  }
}

/** 查某用户是否隐藏了指定 peerId(供「播放器」页开关显示状态用)。 */
export function isPeerHidden(ownerUserId: string, peerId: string): boolean {
  if (!ownerUserId || !peerId) return false;
  const r = db.select().from(playerPrefs).where(and(eq(playerPrefs.ownerUserId, ownerUserId), eq(playerPrefs.peerId, peerId))).get();
  return !!r && r.hidden === 1;
}

// ==================== 按用户级显示名覆盖 ====================
// 每个用户可给自己视角下的某台设备/群组(peerId)起显示名,只影响本人界面与播放器
// 切换器;他人各自改名互不影响,设备原始名(alias/name)保持不变。

/** 返回该用户的全部显示名覆盖:peerId → displayName(未改名者为空集)。 */
export function getNameOverrides(ownerUserId: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!ownerUserId) return map;
  const rows = db.select().from(playerNameOverrides).where(eq(playerNameOverrides.ownerUserId, ownerUserId)).all();
  for (const r of rows) {
    if (r.displayName) map.set(r.peerId, r.displayName);
  }
  return map;
}

/** 查该用户对某 peerId 的显示名(未覆盖返回空串)。 */
export function getPeerNameOverride(ownerUserId: string, peerId: string): string {
  if (!ownerUserId || !peerId) return "";
  const r = db.select().from(playerNameOverrides)
    .where(and(eq(playerNameOverrides.ownerUserId, ownerUserId), eq(playerNameOverrides.peerId, peerId)))
    .get();
  return r?.displayName || "";
}

/** 设置该用户对某 peerId 的显示名;name 为空串表示清除覆盖(恢复原始名)。 */
export function setPeerNameOverride(ownerUserId: string, peerId: string, name: string): void {
  if (!ownerUserId || !peerId) return;
  const displayName = (name || "").trim();
  const cond = and(eq(playerNameOverrides.ownerUserId, ownerUserId), eq(playerNameOverrides.peerId, peerId));
  const now = new Date().toISOString();
  if (!displayName) {
    db.delete(playerNameOverrides).where(cond).run();
    return;
  }
  const existing = db.select().from(playerNameOverrides).where(cond).get();
  if (existing) db.update(playerNameOverrides).set({ displayName, updatedAt: now }).where(cond).run();
  else db.insert(playerNameOverrides).values({ ownerUserId, peerId, displayName, updatedAt: now }).run();
}

// ==================== 播放器页「按用户级手动排序」 ====================
// 一个用户一行 JSON:分区(模块)顺序 + 每个分区内的设备行顺序。只影响本人页面,
// 设备离线/删除只是暂时不在列表里,顺序仍保留;新增模块/设备自动接末尾。

export interface PlayerPageLayout {
  modules: string[];
  rows: Record<string, string[]>;
}

const MAX_LAYOUT_MODULES = 100;
const MAX_LAYOUT_ROW_GROUPS = 100;
const MAX_LAYOUT_ROWS_PER_MODULE = 500;

/** 只留非空字符串、去重、截断超长 —— 脏 JSON 不能让页面崩。 */
function cleanKeyList(input: unknown, max: number): string[] {
  if (!Array.isArray(input)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (typeof item !== "string") continue;
    const key = item.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
    if (out.length >= max) break;
  }
  return out;
}

/** 把任意入参清洗成可安全落库/下发的布局。空对象 ⇒ `{modules:[],rows:{}}`。 */
export function sanitizePlayerPageLayout(input: unknown): PlayerPageLayout {
  const obj = (input && typeof input === "object" && !Array.isArray(input))
    ? input as Record<string, unknown>
    : {};
  const modules = cleanKeyList(obj.modules, MAX_LAYOUT_MODULES);
  const rows: Record<string, string[]> = {};
  const rawRows = obj.rows;
  if (rawRows && typeof rawRows === "object" && !Array.isArray(rawRows)) {
    for (const [rawKey, value] of Object.entries(rawRows as Record<string, unknown>)) {
      if (Object.keys(rows).length >= MAX_LAYOUT_ROW_GROUPS) break;
      const moduleId = rawKey.trim();
      if (!moduleId) continue;
      const keys = cleanKeyList(value, MAX_LAYOUT_ROWS_PER_MODULE);
      if (keys.length > 0) rows[moduleId] = keys;
    }
  }
  return { modules, rows };
}

/** 读该用户的页面顺序;没存过 / 坏 JSON ⇒ 空布局(页面回默认顺序)。 */
export function getPlayerPageLayout(ownerUserId: string): PlayerPageLayout {
  if (!ownerUserId) return { modules: [], rows: {} };
  const r = db.select().from(playerPageLayouts)
    .where(eq(playerPageLayouts.ownerUserId, ownerUserId)).get();
  if (!r?.layoutJson) return { modules: [], rows: {} };
  try {
    return sanitizePlayerPageLayout(JSON.parse(r.layoutJson));
  } catch {
    return { modules: [], rows: {} };
  }
}

/** 整份覆盖保存该用户的页面顺序,返回清洗后的实际落库值。 */
export function setPlayerPageLayout(ownerUserId: string, input: unknown): PlayerPageLayout {
  const layout = sanitizePlayerPageLayout(input);
  if (!ownerUserId) return layout;
  const now = new Date().toISOString();
  const layoutJson = JSON.stringify(layout);
  const existing = db.select().from(playerPageLayouts)
    .where(eq(playerPageLayouts.ownerUserId, ownerUserId)).get();
  if (existing) {
    db.update(playerPageLayouts).set({ layoutJson, updatedAt: now })
      .where(eq(playerPageLayouts.ownerUserId, ownerUserId)).run();
  } else {
    db.insert(playerPageLayouts).values({ ownerUserId, layoutJson, updatedAt: now }).run();
  }
  return layout;
}

/** 用户被删除时清掉其页面顺序(与 hidden/改名同一清理口径)。 */
export function purgePlayerPageLayout(ownerUserId: string): void {
  if (!ownerUserId) return;
  db.delete(playerPageLayouts).where(eq(playerPageLayouts.ownerUserId, ownerUserId)).run();
}

/** 抹掉某 peerId 在**所有用户**名下的显示名覆盖与隐藏偏好。 *
 *  用于「解绑 / 删除设备」:设备既然被解绑,谁都不该再保留它的改名与隐藏 ——
 *  否则它下次连上来会带着旧名字「复活」,而用户以为自己已经清干净了。
 *  刻意不按 ownerUserId 过滤 —— 解绑是设备级动作,不该只清发起人的那一份。
 *  peerId 为空或不存在时静默返回(幂等)。 */
export function purgePeerPrefsAllOwners(peerId: string): void {
  if (!peerId) return;
  try {
    db.delete(playerNameOverrides).where(eq(playerNameOverrides.peerId, peerId)).run();
    db.delete(playerPrefs).where(eq(playerPrefs.peerId, peerId)).run();
  } catch {
    /* 清理失败不该阻断解绑主流程 */
  }
}