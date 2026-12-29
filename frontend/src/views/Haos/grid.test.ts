import { describe, expect, it } from "vitest";
import {
  HAOS_GRID_COLS,
  HAOS_ROW_HEIGHT,
  addCardToLayout,
  clampRect,
  computeDragRect,
  computeResizeRect,
  layoutBottom,
  moveCardOrder,
  rectsIntersect,
  resolveCollisions,
  sortCardsForMobile,
} from "./grid";
import type { HaosCard } from "./types";

function card(id: string, x: number, y: number, w: number, h: number, type: HaosCard["type"] = "tile"): HaosCard {
  return { id, type, x, y, w, h };
}

describe("haos grid", () => {
  it("rectsIntersect 判断边界接触不算相交", () => {
    expect(rectsIntersect({ x: 0, y: 0, w: 2, h: 2 }, { x: 1, y: 1, w: 2, h: 2 })).toBe(true);
    expect(rectsIntersect({ x: 0, y: 0, w: 2, h: 2 }, { x: 2, y: 0, w: 2, h: 2 })).toBe(false);
    expect(rectsIntersect({ x: 0, y: 0, w: 2, h: 2 }, { x: 0, y: 2, w: 2, h: 2 })).toBe(false);
  });

  it("clampRect 把越界矩形夹回 12 列与高度范围", () => {
    expect(clampRect({ x: -3, y: -2, w: 99, h: 99 })).toEqual({ x: 0, y: 0, w: HAOS_GRID_COLS, h: 50 });
    expect(clampRect({ x: 10, y: 5, w: 6, h: 0 })).toEqual({ x: 6, y: 5, w: 6, h: 1 });
    expect(clampRect({ x: 1.4, y: 2.6, w: 2.2, h: 3.5 })).toEqual({ x: 1, y: 3, w: 2, h: 4 });
  });

  it("resolveCollisions 把与拖拽卡片相交的卡片向下推且保持原顺序", () => {
    const cards = [
      card("a", 0, 0, 4, 2),
      card("b", 4, 0, 4, 2),
      card("c", 8, 0, 4, 2),
    ];
    const next = resolveCollisions(cards, "a", { x: 4, y: 0, w: 4, h: 2 });
    const a = next.find((c) => c.id === "a")!;
    const b = next.find((c) => c.id === "b")!;
    const c = next.find((c) => c.id === "c")!;
    expect(a).toMatchObject({ x: 4, y: 0, w: 4, h: 2 });
    // b 与 a 重叠 → 被推到 a 下方; c 不重叠保持原位
    expect(b).toMatchObject({ x: 4, y: 2, w: 4, h: 2 });
    expect(c).toMatchObject({ x: 8, y: 0, w: 4, h: 2 });
    // 返回顺序与输入一致
    expect(next.map((x) => x.id)).toEqual(["a", "b", "c"]);
    // 不修改入参
    expect(cards[0]).toMatchObject({ x: 0, y: 0 });
  });

  it("resolveCollisions 连锁挤开:被推的卡片继续与下方卡片相交时继续下推", () => {
    const cards = [
      card("active", 0, 0, 4, 2),
      card("mid", 0, 2, 4, 2),
      card("low", 0, 4, 4, 2),
    ];
    const next = resolveCollisions(cards, "active", { x: 0, y: 1, w: 4, h: 2 });
    const mid = next.find((c) => c.id === "mid")!;
    const low = next.find((c) => c.id === "low")!;
    expect(mid.y).toBeGreaterThanOrEqual(3);
    expect(low.y).toBeGreaterThanOrEqual(mid.y + mid.h);
  });

  it("computeDragRect 按列宽/行高换算栅格位移并夹紧边界", () => {
    const colWidth = 80;
    expect(computeDragRect({ x: 1, y: 1, w: 2, h: 2 }, 160, 76, colWidth)).toEqual({ x: 3, y: 2, w: 2, h: 2 });
    expect(computeDragRect({ x: 10, y: 0, w: 2, h: 2 }, 800, 0, colWidth)).toEqual({ x: 10, y: 0, w: 2, h: 2 });
    expect(computeDragRect({ x: 2, y: 2, w: 2, h: 2 }, -9999, -9999, colWidth)).toEqual({ x: 0, y: 0, w: 2, h: 2 });
    expect(computeDragRect({ x: 1, y: 1, w: 2, h: 2 }, 80, 0, 0)).toEqual({ x: 10, y: 1, w: 2, h: 2 });
  });

  it("computeResizeRect 右边界不超过 12 列、高度 1..50", () => {
    const colWidth = 80;
    expect(computeResizeRect({ x: 8, y: 1, w: 2, h: 2 }, 800, 152, colWidth)).toEqual({ x: 8, y: 1, w: 4, h: 4 });
    expect(computeResizeRect({ x: 8, y: 1, w: 2, h: 2 }, -800, -800, colWidth)).toEqual({ x: 8, y: 1, w: 1, h: 1 });
    expect(computeResizeRect({ x: 8, y: 1, w: 2, h: 2 }, 0, 100000, colWidth).h).toBe(50);
  });

  it("sortCardsForMobile 按 y 再 x 排序", () => {
    const sorted = sortCardsForMobile([card("c", 4, 3, 4, 2), card("a", 8, 0, 4, 2), card("b", 0, 0, 4, 2)]);
    expect(sorted.map((c) => c.id)).toEqual(["b", "a", "c"]);
  });

  it("layoutBottom 返回最下方卡片的 y+h,空布局为 0", () => {
    expect(layoutBottom([])).toBe(0);
    expect(layoutBottom([card("a", 0, 0, 4, 2), card("b", 4, 3, 4, 4)])).toBe(7);
  });

  it("addCardToLayout 追加到布局底部;移动端占满 12 列", () => {
    const base = [card("a", 0, 0, 4, 2)];
    const desktop = addCardToLayout(base, "tile", { id: "t1" });
    expect(desktop.card).toMatchObject({ id: "t1", type: "tile", x: 0, y: 2, w: 4, h: 2 });
    expect(desktop.cards).toHaveLength(2);
    const mobile = addCardToLayout(base, "entities", { id: "e1", mobile: true, title: "客厅" });
    expect(mobile.card).toMatchObject({ id: "e1", x: 0, y: 2, w: 12, h: 4, title: "客厅" });
  });

  it("moveCardOrder 与相邻卡片交换并按新顺序重算 y", () => {
    const cards = [card("a", 0, 0, 4, 2), card("b", 0, 2, 4, 3), card("c", 0, 5, 4, 1)];
    const moved = moveCardOrder(cards, "b", -1);
    expect(moved.map((c) => c.id)).toEqual(["b", "a", "c"]);
    expect(moved.map((c) => c.y)).toEqual([0, 3, 5]);
    expect(moved[1]).toMatchObject({ x: 0, w: 4, h: 2 });
    // 越界不变
    const same = moveCardOrder(cards, "a", -1);
    expect(same.map((c) => c.y)).toEqual([0, 2, 5]);
  });
});
