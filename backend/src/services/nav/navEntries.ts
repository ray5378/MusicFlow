// ==================== 可插拔导航条目 + 每用户顺序(2026-12-30) ====================
// 左侧导航栏的条目分两类来源:
//   1) 核心内建条目(首页/歌单/音乐/.../设置):由前端核心页面表定义;
//   2) 插件条目:由插件 manifest.navEntry 声明(标题/图标/路由/开关/默认位次),
//      本模块负责按当前状态筛出「应当显示」的插件条目 ——
//      插件必须在库中启用,且声明了 configSwitch 时该开关必须为 true(缺省 false)。
// 用户自定义顺序存 user_nav_order(按 user_id 隔离);空数组 = 恢复默认顺序。
import { sqlite } from "../../db/index.js";
import { getPluginConfig, listRegistered } from "../../plugins/registry.js";

export interface NavEntryView {
  id: string;
  path: string;
  icon: string;
  title: string;
  titleEn?: string;
  order: number;
}

export const MAX_NAV_ORDER_LEN = 200;
const MAX_ENTRY_ID_LEN = 64;

function normalizeNavEntry(raw: any): NavEntryView | null {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const path = typeof raw.path === "string" ? raw.path.trim() : "";
  const icon = typeof raw.icon === "string" ? raw.icon.trim() : "";
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!id || !path.startsWith("/") || !icon || !title) return null;
  const titleEn = typeof raw?.i18n?.en?.title === "string" ? raw.i18n.en.title.trim() : "";
  const orderNum = Number(raw.order);
  const order = Number.isFinite(orderNum) ? orderNum : 10000;
  return { id, path, icon, title, ...(titleEn ? { titleEn } : {}), order };
}

/** 当前「可显示」的插件导航条目(内置/已启用插件 + configSwitch 为 true),按默认位次排序。 */
export function listPluginNavEntries(): NavEntryView[] {
  const out: NavEntryView[] = [];
  const seen = new Set<string>();
  for (const rec of listRegistered()) {
    const manifest: any = rec.manifest;
    const raw = manifest?.navEntry;
    if (!raw) continue;
    const entry = normalizeNavEntry(raw);
    if (!entry || seen.has(entry.id)) continue;
    // 插件必须在库中存在且 enabled(getPluginConfig 对禁用/不存在返回 null)。
    const cfg = getPluginConfig(String(manifest.id));
    if (!cfg) continue;
    const sw = typeof raw.configSwitch === "string" ? raw.configSwitch.trim() : "";
    if (sw && cfg[sw] !== true) continue;
    seen.add(entry.id);
    out.push(entry);
  }
  out.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  return out;
}

export function sanitizeNavOrder(input: unknown): { ok: true; order: string[] } | { ok: false; error: string } {
  if (!Array.isArray(input)) return { ok: false, error: "order 必须是数组" };
  if (input.length > MAX_NAV_ORDER_LEN) return { ok: false, error: `order 最多 ${MAX_NAV_ORDER_LEN} 项` };
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (typeof item !== "string") return { ok: false, error: "order 只能包含字符串" };
    const s = item.trim();
    if (!s || s.length > MAX_ENTRY_ID_LEN) return { ok: false, error: "order 条目非法" };
    if (seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return { ok: true, order: out };
}

/** 读取用户保存的导航顺序(无记录/损坏一律返回空数组 = 使用默认顺序)。 */
export function getUserNavOrder(userId: string): string[] {
  if (!userId) return [];
  try {
    const row = sqlite.prepare("SELECT order_json FROM user_nav_order WHERE user_id = ?").get(userId) as
      | { order_json: string }
      | undefined;
    if (!row?.order_json) return [];
    const parsed = JSON.parse(row.order_json);
    const checked = sanitizeNavOrder(parsed);
    return checked.ok ? checked.order : [];
  } catch {
    return [];
  }
}

/** 保存用户导航顺序;空数组删除记录(恢复默认顺序)。 */
export function saveUserNavOrder(userId: string, order: string[]): void {
  if (!userId) throw new Error("缺少用户标识");
  if (order.length === 0) {
    sqlite.prepare("DELETE FROM user_nav_order WHERE user_id = ?").run(userId);
    return;
  }
  sqlite
    .prepare(
      `INSERT INTO user_nav_order (user_id, order_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET order_json = excluded.order_json, updated_at = excluded.updated_at`,
    )
    .run(userId, JSON.stringify(order), Date.now());
}
