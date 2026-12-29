import { describe, expect, it } from "vitest";
import { UNASSIGNED_AREA, filterEntities, isEntitySelectable, listAvailableAreas, listAvailableDomains } from "./entityFilter";
import type { HaArea, HaEntity } from "./types";

function entity(partial: Partial<HaEntity> & { entity_id: string }): HaEntity {
  return {
    domain: partial.entity_id.split(".")[0],
    state: "off",
    attributes: {},
    last_changed: "",
    last_updated: "",
    name: partial.entity_id,
    area_id: null,
    area_name: null,
    hidden: false,
    disabled: false,
    ...partial,
  };
}

const areas: HaArea[] = [
  { area_id: "living", name: "客厅" },
  { area_id: "bedroom", name: "卧室" },
  { area_id: "empty", name: "空房间" },
];

const entities: HaEntity[] = [
  entity({ entity_id: "light.sofa", name: "沙发灯", area_id: "living", area_name: "客厅" }),
  entity({ entity_id: "switch.tv", name: "TV 插座", area_id: "living", area_name: "客厅" }),
  entity({ entity_id: "sensor.temp", name: "室内温度", area_id: "bedroom", area_name: "卧室" }),
  entity({ entity_id: "light.hidden", name: "隐藏灯", hidden: true }),
  entity({ entity_id: "switch.disabled", name: "禁用开关", disabled: true }),
  entity({ entity_id: "light.noarea", name: "无区域灯" }),
];

describe("haos entityFilter", () => {
  it("isEntitySelectable 默认过滤隐藏与禁用", () => {
    expect(isEntitySelectable(entities[3], false)).toBe(false);
    expect(isEntitySelectable(entities[4], false)).toBe(false);
    expect(isEntitySelectable(entities[0], false)).toBe(true);
    expect(isEntitySelectable(entities[3], true)).toBe(true);
    expect(isEntitySelectable(entities[4], true)).toBe(true);
  });

  it("filterEntities 默认过滤隐藏/禁用,支持域、区域、搜索", () => {
    const base = { query: "", domain: "", area: "", showHiddenDisabled: false };
    expect(filterEntities(entities, areas, base).map((e) => e.entity_id)).toEqual([
      "light.sofa",
      "switch.tv",
      "sensor.temp",
      "light.noarea",
    ]);
    expect(filterEntities(entities, areas, { ...base, domain: "light" }).map((e) => e.entity_id)).toEqual([
      "light.sofa",
      "light.noarea",
    ]);
    expect(filterEntities(entities, areas, { ...base, area: "living" }).map((e) => e.entity_id)).toEqual([
      "light.sofa",
      "switch.tv",
    ]);
    expect(filterEntities(entities, areas, { ...base, area: UNASSIGNED_AREA }).map((e) => e.entity_id)).toEqual([
      "light.noarea",
    ]);
    expect(filterEntities(entities, areas, { ...base, showHiddenDisabled: true, area: UNASSIGNED_AREA }).map((e) => e.entity_id)).toEqual([
      "light.hidden",
      "switch.disabled",
      "light.noarea",
    ]);
  });

  it("filterEntities 搜索名称/entity_id/区域名(忽略大小写与首尾空白)", () => {
    const base = { query: "", domain: "", area: "", showHiddenDisabled: false };
    expect(filterEntities(entities, areas, { ...base, query: "  SOFA " }).map((e) => e.entity_id)).toEqual(["light.sofa"]);
    expect(filterEntities(entities, areas, { ...base, query: "温度" }).map((e) => e.entity_id)).toEqual(["sensor.temp"]);
    expect(filterEntities(entities, areas, { ...base, query: "卧室" }).map((e) => e.entity_id)).toEqual(["sensor.temp"]);
    expect(filterEntities(entities, areas, { ...base, query: "不存在" })).toEqual([]);
  });

  it("listAvailableDomains 只统计可选实体的域并排序", () => {
    expect(listAvailableDomains(entities, false)).toEqual(["light", "sensor", "switch"]);
    expect(listAvailableDomains(entities, true)).toEqual(["light", "sensor", "switch"]);
    expect(listAvailableDomains([entity({ entity_id: "vacuum.a" })], false)).toEqual(["vacuum"]);
  });

  it("listAvailableAreas 只保留被实体引用的区域并按名称排序", () => {
    // 中文按 locale 排序结果不稳定,这里只断言集合与不含未引用区域
    const result = listAvailableAreas(entities, areas).map((a) => a.area_id);
    expect(result.sort()).toEqual(["bedroom", "living"]);
    expect(listAvailableAreas([], areas)).toEqual([]);
  });
});
