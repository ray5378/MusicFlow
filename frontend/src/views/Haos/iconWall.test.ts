import { describe, expect, it } from "vitest";
import {
  buildSampleIconWallView,
  clearSection,
  cloneCardWithNewIds,
  createSection,
  deleteSection,
  gridCardCellWidth,
  GRID_CARD_DEFAULT_COLUMNS,
  iconWallCellWidth,
  iconWallLayoutWidth,
  iconWallSpan,
  moveCardToSection,
  moveSection,
  reorderCards,
  reorderSectionCards,
  resolveGridCardColumns,
  resolveIconWallColumns,
  resolveIconWallSectionsLayout,
} from "./iconWall";
import type { HaEntity, HaosCard, HaosSection } from "./types";

function card(id: string, type: HaosCard["type"]): HaosCard {
  if (type === "grid") return { id, type, cards: [] };
  if (type === "heading") return { id, type };
  return { id, type, entities: type === "entities" ? ["switch.a", "switch.b"] : ["switch.a"] };
}

function section(id: string, cards: HaosCard[] = []): HaosSection {
  return { id, cards };
}

function entity(entity_id: string, state = "off", extra: Partial<HaEntity> = {}): HaEntity {
  return {
    entity_id,
    domain: entity_id.split(".")[0],
    state,
    attributes: {},
    last_changed: "",
    last_updated: "",
    name: entity_id,
    area_id: null,
    area_name: null,
    hidden: false,
    disabled: false,
    ...extra,
  };
}

describe("haos iconWall", () => {
  it("自动列数照 HA 最小列宽 320px 公式,手动 1-12 不受限", () => {
    // 自动:floor((容器宽 - 间距) / (320 + 间距)),≤600px 视口间距 8,否则 32
    expect(resolveIconWallColumns(375)).toBe(1);
    expect(resolveIconWallColumns(600)).toBe(1);
    expect(resolveIconWallColumns(640)).toBe(1);
    expect(resolveIconWallColumns(800)).toBe(2);
    expect(resolveIconWallColumns(1144)).toBe(3);
    expect(resolveIconWallColumns(1440)).toBe(4);
    expect(resolveIconWallColumns(1920)).toBe(5);
    expect(resolveIconWallColumns(3840)).toBe(10);
    expect(resolveIconWallColumns(99999)).toBe(12);
    // 手动:全端统一 1-12,不被 320 砍
    expect(resolveIconWallColumns(390, 4)).toBe(4);
    expect(resolveIconWallColumns(390, 3)).toBe(3);
    expect(resolveIconWallColumns(1440, 3)).toBe(3);
    expect(resolveIconWallColumns(1440, 0)).toBe(1);
    expect(resolveIconWallColumns(1440, 99)).toBe(12);
    expect(resolveIconWallColumns(1440, null)).toBe(4);
  });

  it("整块宽度上限 500px,列数越多每格越窄", () => {
    expect(iconWallLayoutWidth(1144)).toBe(500);
    expect(iconWallLayoutWidth(351)).toBe(351);
    expect(iconWallLayoutWidth(500)).toBe(500);
    expect(iconWallCellWidth(1144, 4)).toBeCloseTo((500 - 8 * 3) / 4, 5);
    expect(iconWallCellWidth(1144, 6)).toBeCloseTo((500 - 8 * 5) / 6, 5);
    expect(iconWallCellWidth(1144, 8)).toBeCloseTo((500 - 8 * 7) / 8, 5);
    expect(iconWallCellWidth(1144, 12)).toBeCloseTo((500 - 8 * 11) / 12, 5);
    // 窄屏(手机)按容器宽度缩
    expect(iconWallCellWidth(351, 4)).toBeCloseTo((351 - 8 * 3) / 4, 5);
  });

  it("占格规则:单实体 1 格、标题/列表/网格卡片整行、摄像头 2×2", () => {
    expect(iconWallSpan(card("a", "tile"), 8)).toEqual({ colSpan: 1, rowSpan: 1, fullRow: false });
    expect(iconWallSpan(card("b", "button"), 8)).toEqual({ colSpan: 1, rowSpan: 1, fullRow: false });
    expect(iconWallSpan(card("c", "heading"), 8)).toEqual({ colSpan: 8, rowSpan: 1, fullRow: true });
    expect(iconWallSpan(card("d", "entities"), 8)).toEqual({ colSpan: 8, rowSpan: 1, fullRow: true });
    expect(iconWallSpan(card("g", "grid"), 4)).toEqual({ colSpan: 4, rowSpan: 1, fullRow: true });
    expect(iconWallSpan(card("e", "camera"), 8)).toEqual({ colSpan: 2, rowSpan: 2, fullRow: false });
    expect(iconWallSpan(card("f", "camera"), 1)).toEqual({ colSpan: 1, rowSpan: 2, fullRow: true });
  });

  it("网格卡片列数默认 3(clamp 1-12),单格宽度按分区块宽推导", () => {
    expect(GRID_CARD_DEFAULT_COLUMNS).toBe(3);
    expect(resolveGridCardColumns()).toBe(3);
    expect(resolveGridCardColumns(null)).toBe(3);
    expect(resolveGridCardColumns(0)).toBe(1);
    expect(resolveGridCardColumns(99)).toBe(12);
    expect(resolveGridCardColumns(4)).toBe(4);
    expect(gridCardCellWidth(500)).toBeCloseTo((500 - 8 * 2) / 3, 5);
    expect(gridCardCellWidth(500, 1)).toBeCloseTo(500, 5);
    expect(gridCardCellWidth(500, 4)).toBeCloseTo((500 - 8 * 3) / 4, 5);
    expect(gridCardCellWidth(366, 3)).toBeCloseTo((366 - 8 * 2) / 3, 5);
    expect(gridCardCellWidth(0, 3)).toBe(0);
  });

  it("顺序移动保持稳定,越界返回原序副本", () => {
    const cards = [card("a", "tile"), card("b", "tile"), card("c", "tile")];
    expect(reorderCards(cards, 0, 2).map((c) => c.id)).toEqual(["b", "c", "a"]);
    expect(reorderCards(cards, 5, 1).map((c) => c.id)).toEqual(["a", "b", "c"]);
  });

  it("分区纯函数:新建/移动/清空/删除/分区内重排/跨分区搬移", () => {
    const s1 = section("s1", [card("a", "tile"), card("b", "tile")]);
    const s2 = section("s2", [card("c", "camera")]);
    const s3 = section("s3");
    expect(createSection().cards).toEqual([]);
    expect(createSection().id).toMatch(/^s_/);

    // 分区整体左右交换
    expect(moveSection([s1, s2, s3], "s2", -1).map((s) => s.id)).toEqual(["s2", "s1", "s3"]);
    expect(moveSection([s1, s2, s3], "s2", 1).map((s) => s.id)).toEqual(["s1", "s3", "s2"]);
    expect(moveSection([s1, s2], "s1", -1).map((s) => s.id)).toEqual(["s1", "s2"]);
    expect(moveSection([s1, s2], "s2", 1).map((s) => s.id)).toEqual(["s1", "s2"]);

    // 清空保留空分区 / 删除移除分区
    expect(clearSection([s1, s2], "s1").map((s) => [s.id, s.cards.length])).toEqual([["s1", 0], ["s2", 1]]);
    expect(deleteSection([s1, s2], "s1").map((s) => s.id)).toEqual(["s2"]);
    // 不修改入参
    expect(s1.cards.length).toBe(2);

    // 分区内重排
    expect(reorderSectionCards([s1, s2], "s1", 0, 1)[0].cards.map((c) => c.id)).toEqual(["b", "a"]);

    // 同分区跨位置移动等价重排
    expect(moveCardToSection([s1, s2], "a", "s1", "s1", 1)[0].cards.map((c) => c.id)).toEqual(["b", "a"]);
    // 跨分区移动:追加/指定下标/越界追加
    expect(moveCardToSection([s1, s2], "a", "s1", "s2", 99).map((s) => [s.id, s.cards.map((c) => c.id)])).toEqual([
      ["s1", ["b"]],
      ["s2", ["c", "a"]],
    ]);
    expect(moveCardToSection([s1, s2], "a", "s1", "s2", 0).map((s) => [s.id, s.cards.map((c) => c.id)])).toEqual([
      ["s1", ["b"]],
      ["s2", ["a", "c"]],
    ]);
    // 目标分区不存在/卡片不存在时不变
    expect(moveCardToSection([s1, s2], "a", "s1", "nope", 0).map((s) => s.cards.map((c) => c.id))).toEqual([["a", "b"], ["c"]]);
    expect(moveCardToSection([s1, s2], "zzz", "s1", "s2", 0).map((s) => s.cards.map((c) => c.id))).toEqual([["a", "b"], ["c"]]);
  });

  it("复制卡片:grid 卡片递归重生成子卡片 id,原卡片不变", () => {
    const grid: HaosCard = {
      id: "g1",
      type: "grid",
      columns: 3,
      square: true,
      cards: [card("k1", "tile"), card("k2", "button")],
    };
    const copy = cloneCardWithNewIds(grid);
    expect(copy.id).not.toBe("g1");
    expect(copy.type).toBe("grid");
    expect(copy.columns).toBe(3);
    expect(copy.square).toBe(true);
    expect(copy.cards?.map((c) => c.id)).toHaveLength(2);
    expect(copy.cards!.every((c) => c.id !== "k1" && c.id !== "k2")).toBe(true);
    expect(copy.cards!.map((c) => c.entities?.[0])).toEqual(["switch.a", "switch.a"]);
    // 原卡片不受影响
    expect(grid.cards!.map((c) => c.id)).toEqual(["k1", "k2"]);
  });

  it("示例布局:一个匿名分区 + 一张网格卡片(最多 12 个 tile 子按钮),无标题/mode/square/坐标", () => {
    const view = buildSampleIconWallView([
      entity("sensor.temp"),
      entity("switch.lamp"),
      entity("light.kitchen", "unavailable"),
      entity("scene.movie", "unknown"),
      entity("input_boolean.h5_wifi"),
      entity("light.bed", "on", { hidden: true }),
    ]);
    expect(view.columns).toBeNull();
    expect("mode" in view).toBe(false);
    expect("square" in view).toBe(false);
    expect("cards" in view).toBe(false);
    expect(view.sections).toHaveLength(1);
    const sec = view.sections[0];
    expect(sec.id).toMatch(/^s_/);
    expect("title" in sec).toBe(false);
    expect(sec.cards).toHaveLength(1);
    const grid = sec.cards[0];
    expect(grid.type).toBe("grid");
    expect(grid.columns).toBe(3);
    expect(grid.square).toBe(true);
    expect(grid.cards?.map((c) => c.entities?.[0])).toEqual(["switch.lamp", "input_boolean.h5_wifi", "scene.movie"]);
    expect(grid.cards!.every((c) => c.type === "tile")).toBe(true);
    expect(grid.cards!.length).toBeLessThanOrEqual(12);
    expect((grid as unknown as Record<string, unknown>).x).toBeUndefined();
  });

  it("分区列布局:单分区与旧行为完全一致(整块 500 居中)", () => {
    const one = resolveIconWallSectionsLayout(1144, 1, 4);
    expect(one.perRow).toBe(1);
    expect(one.gap).toBe(32);
    expect(one.wrapperWidth).toBe(500);
    expect(one.blockWidth).toBe(500);
    expect(one.columns).toBe(4);
    expect(one.cellWidth).toBeCloseTo((500 - 8 * 3) / 4, 5);
    // 手机窄屏:整块=容器宽
    const mobile = resolveIconWallSectionsLayout(366, 1, 4);
    expect(mobile.perRow).toBe(1);
    expect(mobile.gap).toBe(8);
    expect(mobile.wrapperWidth).toBe(366);
    expect(mobile.blockWidth).toBe(366);
    expect(mobile.cellWidth).toBeCloseTo((366 - 8 * 3) / 4, 5);
  });

  it("分区列布局:多分区从左到右并排(1440 桌面内容宽 1144 → 2 个分区各 500,整组 1032 居中)", () => {
    const two = resolveIconWallSectionsLayout(1144, 2, 4);
    expect(two.perRow).toBe(2);
    expect(two.gap).toBe(32);
    expect(two.wrapperWidth).toBe(2 * 500 + 32);
    expect(two.blockWidth).toBe(500);
    expect(two.columns).toBe(4);
    expect(two.cellWidth).toBeCloseTo((500 - 8 * 3) / 4, 5);
    // 3 个分区:宽度公式 floor((1144-32)/352)=3 → 3 列并排,块宽 (1144-64)/3 等比缩窄
    const three = resolveIconWallSectionsLayout(1144, 3, 4);
    expect(three.perRow).toBe(3);
    expect(three.wrapperWidth).toBe(1144);
    expect(three.blockWidth).toBeCloseTo((1144 - 32 * 2) / 3, 5);
    expect(three.cellWidth).toBeCloseTo((three.blockWidth - 8 * 3) / 4, 5);
    // 4/5 个分区:每行仍最多 3 个(宽 1144),多出的换行,块宽不变
    const four = resolveIconWallSectionsLayout(1144, 4, 4);
    expect(four.perRow).toBe(3);
    expect(four.blockWidth).toBeCloseTo(three.blockWidth, 5);
  });

  it("分区列布局:每行分区数封顶 4(HA DEFAULT_MAX_COLUMNS),窄屏退化为单列堆叠", () => {
    // 超宽屏:宽度公式算得 10 列,但封顶 4
    const wide = resolveIconWallSectionsLayout(3840, 6, 4);
    expect(wide.perRow).toBe(4);
    expect(wide.wrapperWidth).toBe(4 * 500 + 3 * 32);
    expect(wide.blockWidth).toBe(500);
    // 1920 视口(约 1640 内容宽):公式 4 列,分区 5 → 每行 4 个,块宽 (1640-3*32)/4 等比缩窄
    const desk = resolveIconWallSectionsLayout(1640, 5, 4);
    expect(desk.perRow).toBe(4);
    expect(desk.wrapperWidth).toBe(1640);
    expect(desk.blockWidth).toBeCloseTo((1640 - 32 * 3) / 4, 5);
    // 容器足够宽(≥ perRow*500+(perRow-1)*32)时块宽封顶 500
    const wideEnough = resolveIconWallSectionsLayout(2200, 5, 4);
    expect(wideEnough.perRow).toBe(4);
    expect(wideEnough.wrapperWidth).toBe(4 * 500 + 3 * 32);
    expect(wideEnough.blockWidth).toBe(500);
    // 容器不够宽:同行块按 1fr 等比缩窄(800 → 2 列 × 384)
    const narrowDesk = resolveIconWallSectionsLayout(800, 2, 4);
    expect(narrowDesk.perRow).toBe(2);
    expect(narrowDesk.wrapperWidth).toBe(800);
    expect(narrowDesk.blockWidth).toBeCloseTo((800 - 32) / 2, 5);
    // 手机 390(容器 366):宽度公式 1 列 → 分区上下堆叠,块宽=容器宽,间距 8
    const mob = resolveIconWallSectionsLayout(366, 3, 4);
    expect(mob.perRow).toBe(1);
    expect(mob.gap).toBe(8);
    expect(mob.wrapperWidth).toBe(366);
    expect(mob.blockWidth).toBe(366);
    expect(mob.cellWidth).toBeCloseTo((366 - 8 * 3) / 4, 5);
    // 600 宽容器(≤600 视口断点):gap=8,floor((600-8)/328)=1 → 仍单列堆叠
    const edge = resolveIconWallSectionsLayout(600, 2, 4);
    expect(edge.gap).toBe(8);
    expect(edge.perRow).toBe(1);
    // 620 宽容器:gap=32,floor((620-32)/352)=1 → 仍单列堆叠
    const edge2 = resolveIconWallSectionsLayout(620, 2, 4);
    expect(edge2.gap).toBe(32);
    expect(edge2.perRow).toBe(1);
    expect(edge2.blockWidth).toBe(500);
    // 容器为 0 / 分区数 0 不产生负值
    const zero = resolveIconWallSectionsLayout(0, 0, null);
    expect(zero.perRow).toBe(1);
    expect(zero.blockWidth).toBe(0);
    expect(zero.cellWidth).toBe(0);
  });
});
