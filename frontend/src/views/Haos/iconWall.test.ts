import { describe, expect, it } from "vitest";
import {
  buildSampleIconWallView,
  deleteSectionCards,
  iconWallCellWidth,
  iconWallLayoutWidth,
  iconWallSpan,
  insertHeadingAtSection,
  moveSectionCards,
  reorderCards,
  resolveIconWallColumns,
  sectionInsertIndex,
  splitIconWallSections,
} from "./iconWall";
import type { HaEntity, HaosCard } from "./types";

function card(id: string, type: HaosCard["type"]): HaosCard {
  return { id, type, ...(type === "heading" ? {} : { entities: type === "entities" ? ["switch.a", "switch.b"] : ["switch.a"] }) };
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

  it("占格规则:单实体 1 格、标题/列表整行、摄像头 2×2", () => {
    expect(iconWallSpan(card("a", "tile"), 8)).toEqual({ colSpan: 1, rowSpan: 1, fullRow: false });
    expect(iconWallSpan(card("b", "button"), 8)).toEqual({ colSpan: 1, rowSpan: 1, fullRow: false });
    expect(iconWallSpan(card("c", "heading"), 8)).toEqual({ colSpan: 8, rowSpan: 1, fullRow: true });
    expect(iconWallSpan(card("d", "entities"), 8)).toEqual({ colSpan: 8, rowSpan: 1, fullRow: true });
    expect(iconWallSpan(card("e", "camera"), 8)).toEqual({ colSpan: 2, rowSpan: 2, fullRow: false });
    expect(iconWallSpan(card("f", "camera"), 1)).toEqual({ colSpan: 1, rowSpan: 2, fullRow: true });
  });

  it("顺序移动保持稳定,越界返回原序副本", () => {
    const cards = [card("a", "tile"), card("b", "tile"), card("c", "tile")];
    expect(reorderCards(cards, 0, 2).map((c) => c.id)).toEqual(["b", "c", "a"]);
    expect(reorderCards(cards, 5, 1).map((c) => c.id)).toEqual(["a", "b", "c"]);
  });

  it("示例布局按当前可用可控实体生成,不写死 entity_id", () => {
    const view = buildSampleIconWallView([
      entity("sensor.temp"),
      entity("switch.lamp"),
      entity("light.kitchen", "unavailable"),
      entity("scene.movie", "unknown"),
      entity("input_boolean.h5_wifi"),
      entity("light.bed", "on", { hidden: true }),
    ]);
    expect(view.columns).toBeNull();
    expect(view.cards[0].type).toBe("heading");
    expect(view.cards.slice(1).map((c) => c.entities?.[0])).toEqual(["switch.lamp", "input_boolean.h5_wifi", "scene.movie"]);
    expect(view.cards.length).toBeLessThanOrEqual(13);
    expect("mode" in view).toBe(false);
    expect("square" in view).toBe(false);
    expect((view.cards[1] as unknown as Record<string, unknown>).x).toBeUndefined();
  });

  it("按 heading 拆分区,支持分区插入/清空/删除/整体移动", () => {
    const heading = { ...card("h1", "heading"), title: "客厅" };
    const cards = [card("a", "tile"), card("b", "tile"), heading, card("c", "tile"), card("d", "tile")];
    const sections = splitIconWallSections(cards);
    expect(sections.map((s) => [s.id, s.title, s.startIndex, s.endIndex, s.cards.length])).toEqual([
      ["__head__", "", 0, 2, 2],
      ["h1", "客厅", 2, 5, 2],
    ]);
    expect(sectionInsertIndex(sections, "__head__")).toBe(2);
    expect(sectionInsertIndex(sections, "h1")).toBe(5);
    expect(sectionInsertIndex(sections, null)).toBe(-1);

    // 卡片插入指定分区末尾(下一个 heading 之前)
    const inserted = [...cards];
    const idx = sectionInsertIndex(sections, "__head__");
    inserted.splice(idx, 0, card("e", "tile"));
    expect(inserted.map((c) => c.id)).toEqual(["a", "b", "e", "h1", "c", "d"]);

    // 清空/删除分区
    expect(deleteSectionCards(cards, "h1", true).map((c) => c.id)).toEqual(["a", "b", "h1"]);
    expect(deleteSectionCards(cards, "h1", false).map((c) => c.id)).toEqual(["a", "b"]);

    // 分区整体移动
    expect(moveSectionCards(cards, "h1", -1).map((c) => c.id)).toEqual(["h1", "c", "d", "a", "b"]);
    expect(moveSectionCards(cards, "__head__", 1).map((c) => c.id)).toEqual(["h1", "c", "d", "a", "b"]);

    // 在分区末尾插入新标题,开启新分区
    const newHead = card("h2", "heading");
    expect(insertHeadingAtSection(cards, "__head__", newHead).map((c) => c.id)).toEqual(["a", "b", "h2", "h1", "c", "d"]);
    expect(splitIconWallSections(insertHeadingAtSection(cards, "h1", newHead)).map((s) => s.id)).toEqual(["__head__", "h1", "h2"]);
  });
});
