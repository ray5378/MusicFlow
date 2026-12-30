// 图标墙布局引擎(纯函数):对齐 HA sections 视图的网格规则。
// 列数:手动 1-12 优先;自动按 HA 最小列宽 320px 的容器宽度公式推导(同 hui-sections-view._computeColumnCount)。
// 占格规则、分区拆分、卡片排序与示例布局在此维护,便于单测。
import { getIconWallAction } from "./entityControl";
import type { HaEntity, HaosCard, HaosView } from "./types";

/** HA sections 视图原值:单列最小宽度 320px;列间距桌面 32px、≤600px 视口 8px。 */
export const ICON_WALL_COLUMN_MIN_WIDTH = 320;
export const ICON_WALL_COLUMN_GAP = 32;
export const ICON_WALL_COLUMN_GAP_NARROW = 8;
export const ICON_WALL_NARROW_BREAKPOINT = 600;
/** 图标墙整块最大宽度:对应 HA sections 单列(section)上限 500px,超出居中留白,列数越多每格越窄。 */
export const ICON_WALL_MAX_WIDTH = 500;
/** 图标墙格间距:对应 HA grid section 内部 --column-gap / --row-gap 默认 8px。 */
export const ICON_WALL_GAP = 8;
export const ICON_WALL_MIN_COLUMNS = 1;
export const ICON_WALL_MAX_COLUMNS = 12;

export type IconWallSpan = { colSpan: number; rowSpan: number; fullRow: boolean };

/** 图标墙分区:以 heading 卡片为界;首个 heading 之前形成隐式分区(兼容旧布局)。 */
export type IconWallSection = {
  id: string;
  title: string;
  headingCard: HaosCard | null;
  startIndex: number;
  endIndex: number;
  cards: HaosCard[];
};

/** 卡片/视图 ID 生成(原 grid.ts,自由网格移除后并入此处)。 */
export function genHaosId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}${rand}`;
}

/** 找到新视图 id(避免与现有重复)。 */
export function nextViewId(views: HaosView[]): string {
  const ids = new Set(views.map((v) => v.id));
  let id = genHaosId("v");
  while (ids.has(id)) id = genHaosId("v");
  return id;
}

/** 按 heading 把扁平卡片列表拆成分区,供每个分区末尾渲染 HA 式编辑/添加入口。 */
export function splitIconWallSections(cards: HaosCard[]): IconWallSection[] {
  const sections: IconWallSection[] = [];
  let current: IconWallSection = {
    id: "__head__",
    title: "",
    headingCard: null,
    startIndex: 0,
    endIndex: 0,
    cards: [],
  };
  sections.push(current);
  cards.forEach((card, idx) => {
    if (card.type === "heading") {
      current.endIndex = idx;
      current = {
        id: card.id,
        title: typeof card.title === "string" ? card.title : "",
        headingCard: card,
        startIndex: idx,
        endIndex: idx + 1,
        cards: [],
      };
      sections.push(current);
    } else {
      current.cards.push(card);
      current.endIndex = idx + 1;
    }
  });
  return sections;
}

/** 卡片插入位置:指定分区末尾(下一个 heading 之前),否则视图末尾。 */
export function sectionInsertIndex(sections: IconWallSection[], sectionId: string | null): number {
  if (!sectionId) return -1;
  const sec = sections.find((s) => s.id === sectionId);
  return sec ? sec.endIndex : -1;
}

/** 删除分区卡片;keepHeading=true 时保留分区标题卡。 */
export function deleteSectionCards(cards: HaosCard[], sectionId: string, keepHeading: boolean): HaosCard[] {
  const sections = splitIconWallSections(cards);
  const sec = sections.find((s) => s.id === sectionId);
  if (!sec) return cards.map((c) => ({ ...c }));
  const start = keepHeading && sec.headingCard ? sec.startIndex + 1 : sec.startIndex;
  const next = [...cards];
  next.splice(start, sec.endIndex - start);
  return next;
}

/** 分区整体左移/右移(与相邻分区交换块),不改变分区内部顺序。 */
export function moveSectionCards(cards: HaosCard[], sectionId: string, dir: -1 | 1): HaosCard[] {
  const sections = splitIconWallSections(cards);
  const idx = sections.findIndex((s) => s.id === sectionId);
  const target = idx + dir;
  if (idx < 0 || target < 0 || target >= sections.length) return cards.map((c) => ({ ...c }));
  const a = sections[Math.min(idx, target)];
  const b = sections[Math.max(idx, target)];
  const prefix = cards.slice(0, a.startIndex);
  const blockA = cards.slice(a.startIndex, a.endIndex);
  const blockB = cards.slice(b.startIndex, b.endIndex);
  const suffix = cards.slice(b.endIndex);
  // a/b 按位置排序,无论上移还是下移,交换相邻两块均为 [blockB, blockA]
  return [...prefix, ...blockB, ...blockA, ...suffix];
}

/** 在指定分区末尾插入新标题卡,开启一个新分区。 */
export function insertHeadingAtSection(cards: HaosCard[], sectionId: string | null, heading: HaosCard): HaosCard[] {
  const sections = splitIconWallSections(cards);
  const idx = sectionInsertIndex(sections, sectionId);
  const next = [...cards];
  next.splice(idx < 0 ? cards.length : idx, 0, heading);
  return next;
}

/**
 * 计算实际列数:
 * - 手动 1-12 全端统一,不受容器宽度影响(窄屏每格等比缩窄,由高度自适应兜底);
 * - 自动:照 HA sections 视图公式 floor((容器宽 - 间距) / (320 + 间距)),clamp 1-12。
 *   (间距:≤600px 视口取 8px,否则 32px)
 */
export function resolveIconWallColumns(containerWidth: number, manualColumns?: number | null): number {
  if (typeof manualColumns === "number" && Number.isInteger(manualColumns)) {
    return Math.min(ICON_WALL_MAX_COLUMNS, Math.max(ICON_WALL_MIN_COLUMNS, manualColumns));
  }
  const gap = containerWidth <= ICON_WALL_NARROW_BREAKPOINT ? ICON_WALL_COLUMN_GAP_NARROW : ICON_WALL_COLUMN_GAP;
  const cols = Math.floor((containerWidth - gap) / (ICON_WALL_COLUMN_MIN_WIDTH + gap));
  return Math.min(ICON_WALL_MAX_COLUMNS, Math.max(ICON_WALL_MIN_COLUMNS, cols));
}

/** 整块网格的布局宽度:不超过 HA 单列(section)上限 500px(容器更窄时取容器宽度)。 */
export function iconWallLayoutWidth(containerWidth: number): number {
  return Math.max(0, Math.min(containerWidth, ICON_WALL_MAX_WIDTH));
}

/** 单格宽度(用于图标自适应):(布局宽度 - 间距) / 列数。 */
export function iconWallCellWidth(containerWidth: number, columns: number): number {
  const cols = Math.min(ICON_WALL_MAX_COLUMNS, Math.max(ICON_WALL_MIN_COLUMNS, columns));
  const content = iconWallLayoutWidth(containerWidth) - ICON_WALL_GAP * (cols - 1);
  return Math.max(0, content / cols);
}

/** 图标墙占格规则(D28):单实体卡 1 格;heading/entities 整行;camera 2×2(不足 2 列占整行)。 */
export function iconWallSpan(card: HaosCard, columns: number): IconWallSpan {
  const cols = Math.min(ICON_WALL_MAX_COLUMNS, Math.max(ICON_WALL_MIN_COLUMNS, columns));
  if (card.type === "heading" || card.type === "entities") {
    return { colSpan: cols, rowSpan: 1, fullRow: true };
  }
  if (card.type === "camera") {
    return cols < 2 ? { colSpan: cols, rowSpan: 2, fullRow: true } : { colSpan: 2, rowSpan: 2, fullRow: false };
  }
  return { colSpan: 1, rowSpan: 1, fullRow: false };
}

/** 顺序移动(from→to),返回新数组(不修改入参)。 */
export function reorderCards(cards: HaosCard[], fromIndex: number, toIndex: number): HaosCard[] {
  if (fromIndex < 0 || fromIndex >= cards.length || toIndex < 0 || toIndex >= cards.length) {
    return cards.map((c) => ({ ...c }));
  }
  const next = [...cards];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

/** 从当前可用实体生成示例图标墙布局(D36):不写死 entity_id,最多 12 张可控实体卡。 */
export function buildSampleIconWallView(
  entities: HaEntity[],
  toggleDomains: string[] = [],
  title = "Home",
): {
  id: string;
  title: string;
  columns: null;
  cards: HaosCard[];
} {
  const priority = ["light", "switch", "input_boolean", "fan", "scene", "cover", "climate", "media_player", "button", "input_button", "script"];
  const usable = entities
    .filter((e) => !e.hidden && !e.disabled && e.state !== "unavailable" && getIconWallAction(e, toggleDomains) !== null)
    .sort((a, b) => {
      const pa = priority.indexOf(a.domain);
      const pb = priority.indexOf(b.domain);
      return (pa < 0 ? 99 : pa) - (pb < 0 ? 99 : pb) || a.name.localeCompare(b.name);
    })
    .slice(0, 12);
  const heading: HaosCard = {
    id: genHaosId("c"),
    type: "heading",
    title,
  };
  const cards: HaosCard[] = usable.map((e) => ({
    id: `c_${e.entity_id.replace(/[^A-Za-z0-9_-]/g, "_")}`,
    type: "tile",
    entities: [e.entity_id],
  }));
  return {
    id: genHaosId("v"),
    title,
    columns: null,
    cards: [heading, ...cards],
  };
}
