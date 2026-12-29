// HAOS 布局引擎(纯函数):桌面 12 列栅格、碰撞挤开避让、移动单列排序。
// 所有函数不依赖 DOM / Vue,便于单测;组件只负责把指针位移换算为栅格坐标。
import type { HaosCard, HaosCardType, HaosView } from "./types";

export const HAOS_GRID_COLS = 12;
export const HAOS_MAX_H = 50;
export const HAOS_ROW_HEIGHT = 76;

export interface HaosRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const HAOS_CARD_DEFAULT_SIZE: Record<HaosCardType, { w: number; h: number }> = {
  tile: { w: 4, h: 2 },
  entities: { w: 6, h: 4 },
  heading: { w: 12, h: 1 },
  button: { w: 3, h: 2 },
  camera: { w: 6, h: 4 },
};

export function genHaosId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}${rand}`;
}

export function rectsIntersect(a: HaosRect, b: HaosRect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

export function clampRect(rect: HaosRect): HaosRect {
  const w = Math.min(HAOS_GRID_COLS, Math.max(1, Math.round(rect.w)));
  const h = Math.min(HAOS_MAX_H, Math.max(1, Math.round(rect.h)));
  const x = Math.min(HAOS_GRID_COLS - w, Math.max(0, Math.round(rect.x)));
  const y = Math.max(0, Math.round(rect.y));
  return { x, y, w, h };
}

/**
 * 把 activeId 卡片放到 rect,与它相交(含被挤开连锁相交)的其它卡片逐张向下推。
 * 非相交卡片保持原位置;返回与输入 cards 同顺序的新数组(不修改入参)。
 */
export function resolveCollisions(cards: HaosCard[], activeId: string, rect: HaosRect): HaosCard[] {
  const active = cards.find((c) => c.id === activeId);
  if (!active) return cards.map((c) => ({ ...c }));
  const placed: HaosCard[] = [{ ...active, ...clampRect(rect) }];
  const others = cards
    .filter((c) => c.id !== activeId)
    .map((c) => ({ ...c }))
    .sort((a, b) => a.y - b.y || a.x - b.x);
  for (const o of others) {
    let guard = 0;
    while (guard++ < 500) {
      const hits = placed.filter((p) => rectsIntersect(p, o));
      if (!hits.length) break;
      o.y = Math.max(...hits.map((p) => p.y + p.h));
    }
    placed.push(o);
  }
  const byId = new Map(placed.map((c) => [c.id, c]));
  return cards.map((c) => byId.get(c.id) ?? { ...c });
}

/** 根据指针位移(px)计算拖拽后的目标栅格矩形(未做碰撞避让)。 */
export function computeDragRect(start: HaosRect, dx: number, dy: number, colWidth: number, rowHeight = HAOS_ROW_HEIGHT): HaosRect {
  const colW = colWidth > 0 ? colWidth : 1;
  const rowH = rowHeight > 0 ? rowHeight : 1;
  return clampRect({
    x: start.x + Math.round(dx / colW),
    y: start.y + Math.round(dy / rowH),
    w: start.w,
    h: start.h,
  });
}

/** 根据缩放手柄位移(px)计算目标矩形:右边界不越过 12 列,高度 1..50。 */
export function computeResizeRect(start: HaosRect, dx: number, dy: number, colWidth: number, rowHeight = HAOS_ROW_HEIGHT): HaosRect {
  const colW = colWidth > 0 ? colWidth : 1;
  const rowH = rowHeight > 0 ? rowHeight : 1;
  const maxW = Math.max(1, HAOS_GRID_COLS - start.x);
  const w = Math.min(maxW, Math.max(1, start.w + Math.round(dx / colW)));
  const h = Math.min(HAOS_MAX_H, Math.max(1, start.h + Math.round(dy / rowH)));
  return { x: start.x, y: start.y, w, h };
}

/** 移动单列排序:按 (y, x) 升序。 */
export function sortCardsForMobile(cards: HaosCard[]): HaosCard[] {
  return [...cards].sort((a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id));
}

/** 计算布局底部(最下方卡片的 y + h),空布局为 0。 */
export function layoutBottom(cards: HaosCard[]): number {
  let bottom = 0;
  for (const c of cards) bottom = Math.max(bottom, c.y + c.h);
  return bottom;
}

export interface AddCardResult {
  cards: HaosCard[];
  card: HaosCard;
}

/** 生成并追加一张新卡片:默认追加到布局底部;移动端默认占满整行(w=12)。 */
export function addCardToLayout(
  cards: HaosCard[],
  type: HaosCardType,
  options: { id?: string; mobile?: boolean; title?: string } = {},
): AddCardResult {
  const size = HAOS_CARD_DEFAULT_SIZE[type];
  const w = options.mobile ? HAOS_GRID_COLS : size.w;
  const card: HaosCard = {
    id: options.id ?? genHaosId("c"),
    type,
    x: 0,
    y: layoutBottom(cards),
    w,
    h: size.h,
  };
  if (options.title !== undefined) card.title = options.title;
  return { cards: [...cards, card], card };
}

/**
 * 移动端上移/下移:与相邻卡片交换顺序,并按新顺序重算每张卡片的 y
 * (保留各自 x/w/h;桌面横排布局可能因此重排,与任务文档 D14 口径一致)。
 */
export function moveCardOrder(cards: HaosCard[], id: string, dir: -1 | 1): HaosCard[] {
  const sorted = sortCardsForMobile(cards);
  const idx = sorted.findIndex((c) => c.id === id);
  const target = idx + dir;
  if (idx < 0 || target < 0 || target >= sorted.length) return cards.map((c) => ({ ...c }));
  const swapped = [...sorted];
  const tmp = swapped[idx];
  swapped[idx] = swapped[target];
  swapped[target] = tmp;
  let y = 0;
  const result: HaosCard[] = [];
  for (const c of swapped) {
    result.push({ ...c, y });
    y += Math.max(1, c.h);
  }
  return result;
}

/** 找到新视图 id(避免与现有重复)。 */
export function nextViewId(views: HaosView[]): string {
  const ids = new Set(views.map((v) => v.id));
  let id = genHaosId("v");
  while (ids.has(id)) id = genHaosId("v");
  return id;
}

/** 卡片宽度是否已到列边界(供 UI 判断,不参与核心算法)。 */
export function canResizeWider(card: HaosRect): boolean {
  return card.x + card.w < HAOS_GRID_COLS;
}
