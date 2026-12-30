// 图标墙布局引擎(纯函数):自适应列数、占格规则、卡片排序、示例布局生成。
// 对齐 HA 原生网格卡片(容器级 columns / square)与按钮卡片(点击切换状态),便于单测。
import { getIconWallAction } from "./entityControl";
import { HAOS_GRID_COLS, genHaosId } from "./grid";
import type { HaEntity, HaosCard, HaosViewMode } from "./types";

/** 自动列数断点(按容器宽度):手机 4 / 平板 6 / 桌面 8。 */
export const ICON_WALL_BREAKPOINTS = { mobile: 640, tablet: 1024 } as const;
export const ICON_WALL_AUTO = { mobile: 4, tablet: 6, desktop: 8 } as const;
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

/** 计算实际列数:手动值 1-12 全端统一;否则按容器宽度自适应 4/6/8。 */
export function resolveIconWallColumns(containerWidth: number, manualColumns?: number | null): number {
  if (typeof manualColumns === "number" && Number.isInteger(manualColumns)) {
    return Math.min(ICON_WALL_MAX_COLUMNS, Math.max(ICON_WALL_MIN_COLUMNS, manualColumns));
  }
  if (containerWidth < ICON_WALL_BREAKPOINTS.mobile) return ICON_WALL_AUTO.mobile;
  if (containerWidth < ICON_WALL_BREAKPOINTS.tablet) return ICON_WALL_AUTO.tablet;
  return ICON_WALL_AUTO.desktop;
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

/**
 * 按当前列数把卡片顺序重排成整齐网格,并同步写回 x/y/w/h,
 * 保证用户切换到自由网格视图时不重叠、不乱位。
 */
export function reflowIconWallCards(cards: HaosCard[], columns: number): HaosCard[] {
  const cols = Math.min(ICON_WALL_MAX_COLUMNS, Math.max(ICON_WALL_MIN_COLUMNS, columns));
  let row = 0;
  let col = 0;
  return cards.map((card) => {
    const span = iconWallSpan(card, cols);
    if (span.fullRow && col > 0) {
      row += 1;
      col = 0;
    }
    // 将 cols 等分映射到 12 列自由网格,保证 x/w 为整数且 x+w<=12、行内铺满
    const x = span.fullRow ? 0 : Math.floor((col * HAOS_GRID_COLS) / cols);
    const nextX = span.fullRow ? HAOS_GRID_COLS : Math.floor(((col + span.colSpan) * HAOS_GRID_COLS) / cols);
    const w = Math.max(1, nextX - x);
    const out: HaosCard = { ...card, x, y: row * 2, w, h: span.rowSpan * 2 };
    if (span.fullRow) {
      row += span.rowSpan;
      col = 0;
    } else {
      col += span.colSpan;
      if (col >= cols) {
        row += 1;
        col = 0;
      }
    }
    return out;
  });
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

/** 视图默认模式:旧视图缺 mode 按 free,新建视图按 icon-wall(D25)。 */
export function viewModeOf(view: { mode?: HaosViewMode } | null | undefined): HaosViewMode {
  return view?.mode === "icon-wall" ? "icon-wall" : "free";
}

/** 从当前可用实体生成示例图标墙布局(D36):不写死 entity_id,最多 12 张可控实体卡。 */
export function buildSampleIconWallView(
  entities: HaEntity[],
  toggleDomains: string[] = [],
  title = "Home",
): {
  id: string;
  title: string;
  mode: "icon-wall";
  columns: null;
  square: true;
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
    x: 0,
    y: 0,
    w: HAOS_GRID_COLS,
    h: 1,
    title,
  };
  const cards: HaosCard[] = usable.map((e) => ({
    id: `c_${e.entity_id.replace(/[^A-Za-z0-9_-]/g, "_")}`,
    type: "tile",
    x: 0,
    y: 0,
    w: 4,
    h: 2,
    entities: [e.entity_id],
  }));
  return {
    id: genHaosId("v"),
    title,
    mode: "icon-wall",
    columns: null,
    square: true,
    cards: reflowIconWallCards([heading, ...cards], ICON_WALL_AUTO.desktop),
  };
}
