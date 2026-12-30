// ==================== HAOS 仪表板存储与并发保护 ====================
// 按用户隔离表 haos_user_dashboard(user_id PK):layout 存整份仪表板 JSON,version 用于乐观并发控制。
//  - GET 无记录时返回 { version: 0, dashboard: { views: [] } }(不落库);
//  - PUT 严格校验(结构/边界/未知字段/大小),版本不符返回冲突(路由层转 409);
//  - 写入用 `WHERE id=1 AND version=?` 原子更新,避免并发静默覆盖。
import { sqlite } from "../../db/index.js";
import {
  HAOS_CARD_TYPES,
  HAOS_COLOR_HEX_RE,
  HAOS_COLOR_KEYS,
  HAOS_ENTITY_ID_RE,
  HAOS_ICON_WALL_MAX_COLUMNS,
  HAOS_ICON_WALL_MIN_COLUMNS,
  HAOS_MDI_ICON_RE,
  HAOS_VIEW_MODES,
} from "./types.js";

export const HAOS_DASHBOARD_MAX_BYTES = 512 * 1024;
const MAX_VIEWS = 30;
const MAX_CARDS_PER_VIEW = 200;
const MAX_ENTITIES_PER_CARD = 50;
const MAX_ENTITY_OVERRIDES = 2000;
const MAX_TITLE_LEN = 100;
const MAX_ICON_LEN = 64;
const MAX_ID_LEN = 64;
const MAX_H = 50;

export class HaosDashboardValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HaosDashboardValidationError";
  }
}

export class HaosDashboardConflictError extends Error {
  currentVersion: number;
  constructor(currentVersion: number) {
    super(`仪表板已在其他窗口修改(当前版本 ${currentVersion})`);
    this.name = "HaosDashboardConflictError";
    this.currentVersion = currentVersion;
  }
}

function isPlainObject(v: unknown): v is Record<string, any> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function checkAllowedKeys(obj: Record<string, any>, allowed: readonly string[], path: string): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) throw new HaosDashboardValidationError(`${path} 含未知字段: ${k}`);
  }
}

function validateText(value: unknown, path: string, max: number, required = false): string | null {
  if (value === undefined || value === null) {
    if (required) throw new HaosDashboardValidationError(`${path} 必填`);
    return null;
  }
  if (typeof value !== "string") throw new HaosDashboardValidationError(`${path} 必须是文本`);
  if (value.length > max) throw new HaosDashboardValidationError(`${path} 长度不能超过 ${max}`);
  if (required && !value.trim()) throw new HaosDashboardValidationError(`${path} 不能为空`);
  return value;
}

function validateIcon(value: unknown, path: string): void {
  if (value === undefined || value === null) return;
  if (typeof value !== "string") throw new HaosDashboardValidationError(`${path} 必须是文本`);
  if (value.length > MAX_ICON_LEN) throw new HaosDashboardValidationError(`${path} 长度不能超过 ${MAX_ICON_LEN}`);
  if (!HAOS_MDI_ICON_RE.test(value)) throw new HaosDashboardValidationError(`${path} 必须形如 mdi:<name>`);
}

function validateEntityId(value: unknown, path: string): string {
  if (typeof value !== "string" || !HAOS_ENTITY_ID_RE.test(value)) {
    throw new HaosDashboardValidationError(`${path} 不是合法的 entity_id`);
  }
  return value;
}

function validateNameIconOverride(obj: unknown, path: string): void {
  if (!isPlainObject(obj)) throw new HaosDashboardValidationError(`${path} 必须是对象`);
  checkAllowedKeys(obj, ["name", "icon"], path);
  validateText(obj.name, `${path}.name`, MAX_TITLE_LEN);
  validateIcon(obj.icon, `${path}.icon`);
}

function validateGridInt(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new HaosDashboardValidationError(`${path} 必须是整数`);
  }
  if (value < min || value > max) throw new HaosDashboardValidationError(`${path} 必须在 ${min}-${max} 之间`);
  return value;
}

function validateBoolean(value: unknown, path: string): void {
  if (typeof value !== "boolean") throw new HaosDashboardValidationError(`${path} 必须是布尔值`);
}

/** 图标墙卡片颜色:state/none/语义色板/#RRGGBB(对齐 HA 按钮卡片 color 语义)。 */
function validateColor(value: unknown, path: string): void {
  if (typeof value !== "string") throw new HaosDashboardValidationError(`${path} 必须是文本`);
  if (!(HAOS_COLOR_KEYS as readonly string[]).includes(value) && !HAOS_COLOR_HEX_RE.test(value)) {
    throw new HaosDashboardValidationError(`${path} 不是合法颜色`);
  }
}

function validateCard(raw: unknown, path: string): void {
  if (!isPlainObject(raw)) throw new HaosDashboardValidationError(`${path} 必须是对象`);
  // 图标墙卡片显示项(对齐 HA 按钮卡片 show_name/show_state/show_icon/icon_height/color)
  checkAllowedKeys(
    raw,
    ["id", "type", "x", "y", "w", "h", "title", "icon", "entities", "rows", "showName", "showState", "showIcon", "iconHeight", "color"],
    path,
  );
  const id = validateText(raw.id, `${path}.id`, MAX_ID_LEN, true)!;
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new HaosDashboardValidationError(`${path}.id 只能包含字母、数字、下划线和短横线`);
  if (typeof raw.type !== "string" || !(HAOS_CARD_TYPES as readonly string[]).includes(raw.type)) {
    throw new HaosDashboardValidationError(`${path}.type 必须是 ${HAOS_CARD_TYPES.join(" / ")} 之一`);
  }
  const x = validateGridInt(raw.x, `${path}.x`, 0, 11);
  const w = validateGridInt(raw.w, `${path}.w`, 1, 12);
  validateGridInt(raw.y, `${path}.y`, 0, 100000);
  validateGridInt(raw.h, `${path}.h`, 1, MAX_H);
  if (x + w > 12) throw new HaosDashboardValidationError(`${path}: x + w 不能超过 12 列`);
  validateText(raw.title, `${path}.title`, MAX_TITLE_LEN);
  validateIcon(raw.icon, `${path}.icon`);
  if (raw.showName !== undefined) validateBoolean(raw.showName, `${path}.showName`);
  if (raw.showState !== undefined) validateBoolean(raw.showState, `${path}.showState`);
  if (raw.showIcon !== undefined) validateBoolean(raw.showIcon, `${path}.showIcon`);
  if (raw.iconHeight !== undefined) validateGridInt(raw.iconHeight, `${path}.iconHeight`, 28, 64);
  if (raw.color !== undefined) validateColor(raw.color, `${path}.color`);

  let entities: string[] = [];
  if (raw.entities !== undefined) {
    if (!Array.isArray(raw.entities)) throw new HaosDashboardValidationError(`${path}.entities 必须是数组`);
    if (raw.entities.length > MAX_ENTITIES_PER_CARD) {
      throw new HaosDashboardValidationError(`${path}.entities 数量不能超过 ${MAX_ENTITIES_PER_CARD}`);
    }
    entities = raw.entities.map((e: unknown, i: number) => validateEntityId(e, `${path}.entities[${i}]`));
    if (new Set(entities).size !== entities.length) throw new HaosDashboardValidationError(`${path}.entities 不能重复`);
  }
  if (raw.type === "tile" || raw.type === "button" || raw.type === "camera") {
    if (entities.length !== 1) throw new HaosDashboardValidationError(`${path}: ${raw.type} 卡片必须且只能包含 1 个实体`);
  } else if (raw.type === "entities") {
    if (entities.length < 1) throw new HaosDashboardValidationError(`${path}: entities 卡片至少需要 1 个实体`);
  } else if (raw.type === "heading") {
    if (entities.length > 0) throw new HaosDashboardValidationError(`${path}: heading 卡片不能包含实体`);
  }

  if (raw.rows !== undefined) {
    if (!isPlainObject(raw.rows)) throw new HaosDashboardValidationError(`${path}.rows 必须是对象`);
    const keys = Object.keys(raw.rows);
    if (keys.length > MAX_ENTITIES_PER_CARD) throw new HaosDashboardValidationError(`${path}.rows 条目过多`);
    for (const k of keys) {
      validateEntityId(k, `${path}.rows 的 key`);
      validateNameIconOverride(raw.rows[k], `${path}.rows.${k}`);
    }
  }
}

/** 校验整份仪表板;返回错误文案(合法返回 null)。 */
export function validateHaosDashboard(raw: unknown): string | null {
  try {
    if (!isPlainObject(raw)) throw new HaosDashboardValidationError("dashboard 必须是对象");
    checkAllowedKeys(raw, ["views", "entityOverrides"], "dashboard");
    if (!Array.isArray(raw.views)) throw new HaosDashboardValidationError("dashboard.views 必须是数组");
    if (raw.views.length > MAX_VIEWS) throw new HaosDashboardValidationError(`视图数量不能超过 ${MAX_VIEWS}`);
    const viewIds = new Set<string>();
    for (let vi = 0; vi < raw.views.length; vi++) {
      const v = raw.views[vi];
      const p = `views[${vi}]`;
      if (!isPlainObject(v)) throw new HaosDashboardValidationError(`${p} 必须是对象`);
      checkAllowedKeys(v, ["id", "title", "cards", "mode", "columns", "square"], p);
      const id = validateText(v.id, `${p}.id`, MAX_ID_LEN, true)!;
      if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new HaosDashboardValidationError(`${p}.id 只能包含字母、数字、下划线和短横线`);
      if (viewIds.has(id)) throw new HaosDashboardValidationError(`${p}.id 重复: ${id}`);
      viewIds.add(id);
      validateText(v.title, `${p}.title`, MAX_TITLE_LEN);
      // 视图模式 / 图标墙列数 / 正方形(对齐 HA 网格卡片容器)
      if (v.mode !== undefined && !(HAOS_VIEW_MODES as readonly string[]).includes(v.mode)) {
        throw new HaosDashboardValidationError(`${p}.mode 必须是 ${HAOS_VIEW_MODES.join(" / ")} 之一`);
      }
      if (v.columns !== undefined && v.columns !== null) {
        validateGridInt(v.columns, `${p}.columns`, HAOS_ICON_WALL_MIN_COLUMNS, HAOS_ICON_WALL_MAX_COLUMNS);
      }
      if (v.square !== undefined) validateBoolean(v.square, `${p}.square`);
      if (!Array.isArray(v.cards)) throw new HaosDashboardValidationError(`${p}.cards 必须是数组`);
      if (v.cards.length > MAX_CARDS_PER_VIEW) throw new HaosDashboardValidationError(`${p}.cards 数量不能超过 ${MAX_CARDS_PER_VIEW}`);
      const cardIds = new Set<string>();
      for (let ci = 0; ci < v.cards.length; ci++) {
        const cp = `${p}.cards[${ci}]`;
        validateCard(v.cards[ci], cp);
        const cid = v.cards[ci].id as string;
        if (cardIds.has(cid)) throw new HaosDashboardValidationError(`${cp}.id 在视图内重复: ${cid}`);
        cardIds.add(cid);
      }
    }
    if (raw.entityOverrides !== undefined) {
      if (!isPlainObject(raw.entityOverrides)) throw new HaosDashboardValidationError("dashboard.entityOverrides 必须是对象");
      const keys = Object.keys(raw.entityOverrides);
      if (keys.length > MAX_ENTITY_OVERRIDES) throw new HaosDashboardValidationError(`entityOverrides 条目不能超过 ${MAX_ENTITY_OVERRIDES}`);
      for (const k of keys) {
        validateEntityId(k, "entityOverrides 的 key");
        validateNameIconOverride(raw.entityOverrides[k], `entityOverrides.${k}`);
      }
    }
    const json = JSON.stringify(raw);
    if (Buffer.byteLength(json, "utf8") > HAOS_DASHBOARD_MAX_BYTES) {
      throw new HaosDashboardValidationError("仪表板数据过大(上限 512KB)");
    }
    return null;
  } catch (e: any) {
    if (e instanceof HaosDashboardValidationError) return e.message;
    return `仪表板校验失败: ${e?.message || e}`;
  }
}

interface DashboardRow {
  layout: string;
  version: number;
}

function readRow(userId: string): DashboardRow | undefined {
  return sqlite.prepare("SELECT layout, version FROM haos_user_dashboard WHERE user_id = ?").get(userId) as DashboardRow | undefined;
}

export interface HaosDashboardView {
  version: number;
  dashboard: any;
}

export const EMPTY_DASHBOARD = { views: [] as any[] };

/** 读取指定用户的仪表板;无记录返回空仪表板 version=0(不落库)。 */
export function getHaosDashboard(userId: string): HaosDashboardView {
  if (!userId) return { version: 0, dashboard: { views: [] } };
  const row = readRow(userId);
  if (!row) return { version: 0, dashboard: { views: [] } };
  let dashboard: any = { views: [] };
  try {
    const parsed = JSON.parse(row.layout);
    if (parsed && typeof parsed === "object" && Array.isArray(parsed.views)) dashboard = parsed;
  } catch { /* 损坏的数据按空仪表板返回,不阻断页面 */ }
  return { version: Number(row.version) || 0, dashboard };
}

/**
 * 保存指定用户的仪表板(baseVersion 必须等于当前版本,否则抛 HaosDashboardConflictError)。
 * 成功返回新版本号。
 */
export function saveHaosDashboard(userId: string, baseVersion: number, dashboard: unknown, updatedBy?: string | null): number {
  if (!userId) throw new HaosDashboardValidationError("缺少用户标识");
  if (typeof baseVersion !== "number" || !Number.isInteger(baseVersion) || baseVersion < 0) {
    throw new HaosDashboardValidationError("baseVersion 必须是非负整数");
  }
  const err = validateHaosDashboard(dashboard);
  if (err) throw new HaosDashboardValidationError(err);
  const layout = JSON.stringify(dashboard);
  const now = Date.now();
  const row = readRow(userId);
  if (!row) {
    if (baseVersion !== 0) throw new HaosDashboardConflictError(0);
    try {
      sqlite.prepare("INSERT INTO haos_user_dashboard (user_id, layout, version, updated_at, updated_by) VALUES (?, ?, 1, ?, ?)")
        .run(userId, layout, now, updatedBy ?? null);
    } catch {
      const cur = readRow(userId);
      throw new HaosDashboardConflictError(cur ? Number(cur.version) || 0 : 1);
    }
    return 1;
  }
  const current = Number(row.version) || 0;
  if (baseVersion !== current) throw new HaosDashboardConflictError(current);
  const result = sqlite.prepare(
    "UPDATE haos_user_dashboard SET layout = ?, version = version + 1, updated_at = ?, updated_by = ? WHERE user_id = ? AND version = ?",
  ).run(layout, now, updatedBy ?? null, userId, current);
  if (!result || result.changes === 0) {
    const cur = readRow(userId);
    throw new HaosDashboardConflictError(cur ? Number(cur.version) || 0 : current);
  }
  return current + 1;
}

/** 测试专用:清空仪表板行(可指定用户)。 */
export function clearHaosDashboardForTest(userId?: string): void {
  try {
    if (userId) sqlite.prepare("DELETE FROM haos_user_dashboard WHERE user_id = ?").run(userId);
    else sqlite.prepare("DELETE FROM haos_user_dashboard").run();
  } catch { /* ignore */ }
}
