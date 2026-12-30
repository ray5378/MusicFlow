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
  resolveIconWallSectionsLayout,
  sectionInsertIndex,
  splitIconWallSections,
  visibleIconWallSections,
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

  it("只渲染有内容的分区:无标题且无卡片的隐式首分区不占列", () => {
    const heading = { ...card("h1", "heading"), title: "客厅" };
    // 只有卡片、无标题:1 个隐式分区
    expect(visibleIconWallSections([card("a", "tile"), card("b", "tile")]).map((s) => s.id)).toEqual(["__head__"]);
    // 标题打头:隐式空分区被丢弃,只剩标题分区
    expect(visibleIconWallSections([heading, card("a", "tile")]).map((s) => s.id)).toEqual(["h1"]);
    // 卡片 + 标题 + 卡片:2 个分区
    expect(visibleIconWallSections([card("a", "tile"), heading, card("b", "tile")]).map((s) => s.id)).toEqual(["__head__", "h1"]);
    // 仅标题卡(无卡片)也保留
    expect(visibleIconWallSections([heading]).map((s) => s.id)).toEqual(["h1"]);
    // 空列表:0 个分区
    expect(visibleIconWallSections([])).toEqual([]);
    // 标题开头 + 第二个分区:2 列并排
    const h2 = { ...card("h2", "heading"), title: "监控" };
    const secs = visibleIconWallSections([heading, card("a", "tile"), h2, card("b", "camera")]);
    expect(secs.map((s) => s.id)).toEqual(["h1", "h2"]);
    expect(secs.map((s) => s.cards.length)).toEqual([1, 1]);
    const layout = resolveIconWallSectionsLayout(1144, secs.length, 4);
    expect(layout.perRow).toBe(2);
    expect(layout.blockWidth).toBe(500);
  });
});
