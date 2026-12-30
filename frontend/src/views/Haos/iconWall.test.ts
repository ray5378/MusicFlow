import { describe, expect, it } from "vitest";
import {
  buildSampleIconWallView,
  deleteSectionCards,
  iconWallSpan,
  insertHeadingAtSection,
  moveSectionCards,
  reorderCards,
  reflowIconWallCards,
  resolveIconWallColumns,
  sectionInsertIndex,
  splitIconWallSections,
  viewModeOf,
} from "./iconWall";
import type { HaEntity, HaosCard } from "./types";

function card(id: string, type: HaosCard["type"]): HaosCard {
  return { id, type, x: 0, y: 0, w: 1, h: 2, ...(type === "heading" ? {} : { entities: type === "entities" ? ["switch.a", "switch.b"] : ["switch.a"] }) };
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
  it("自适应列数 4/6/8,手动 1-12 全端统一", () => {
    expect(resolveIconWallColumns(390)).toBe(4);
    expect(resolveIconWallColumns(639)).toBe(4);
    expect(resolveIconWallColumns(640)).toBe(6);
    expect(resolveIconWallColumns(1023)).toBe(6);
    expect(resolveIconWallColumns(1024)).toBe(8);
    expect(resolveIconWallColumns(390, 3)).toBe(3);
    expect(resolveIconWallColumns(1440, 3)).toBe(3);
    expect(resolveIconWallColumns(1440, 0)).toBe(1);
    expect(resolveIconWallColumns(1440, 99)).toBe(12);
    expect(resolveIconWallColumns(1440, null)).toBe(8);
  });

  it("占格规则:单实体 1 格、标题/列表整行、摄像头 2×2", () => {
    expect(iconWallSpan(card("a", "tile"), 8)).toEqual({ colSpan: 1, rowSpan: 1, fullRow: false });
    expect(iconWallSpan(card("b", "button"), 8)).toEqual({ colSpan: 1, rowSpan: 1, fullRow: false });
    expect(iconWallSpan(card("c", "heading"), 8)).toEqual({ colSpan: 8, rowSpan: 1, fullRow: true });
    expect(iconWallSpan(card("d", "entities"), 8)).toEqual({ colSpan: 8, rowSpan: 1, fullRow: true });
    expect(iconWallSpan(card("e", "camera"), 8)).toEqual({ colSpan: 2, rowSpan: 2, fullRow: false });
    expect(iconWallSpan(card("f", "camera"), 1)).toEqual({ colSpan: 1, rowSpan: 2, fullRow: true });
  });

  it("重排 x/y/w/h 不越界、整行卡后换行", () => {
    const cards = [card("a", "tile"), card("b", "tile"), card("h", "heading"), card("c", "camera")];
    const out = reflowIconWallCards(cards, 4);
    expect(out.map((c) => [c.x, c.y, c.w, c.h])).toEqual([[0, 0, 3, 2], [3, 0, 3, 2], [0, 2, 12, 2], [0, 4, 6, 4]]);
    for (const c of out) expect(c.x + c.w).toBeLessThanOrEqual(12);
  });

  it("顺序移动与旧视图模式兼容", () => {
    const cards = [card("a", "tile"), card("b", "tile"), card("c", "tile")];
    expect(reorderCards(cards, 0, 2).map((c) => c.id)).toEqual(["b", "c", "a"]);
    expect(reorderCards(cards, 5, 1).map((c) => c.id)).toEqual(["a", "b", "c"]);
    expect(viewModeOf(null)).toBe("free");
    expect(viewModeOf({})).toBe("free");
    expect(viewModeOf({ mode: "icon-wall" })).toBe("icon-wall");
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
    expect(view.mode).toBe("icon-wall");
    expect(view.columns).toBeNull();
    expect(view.square).toBe(true);
    expect(view.cards[0].type).toBe("heading");
    expect(view.cards.slice(1).map((c) => c.entities?.[0])).toEqual(["switch.lamp", "input_boolean.h5_wifi", "scene.movie"]);
    expect(view.cards.length).toBeLessThanOrEqual(13);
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
