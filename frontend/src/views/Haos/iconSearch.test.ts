import { describe, expect, it } from "vitest";
import { recommendIconsFor, searchIconNames } from "./iconSearch";
import type { HaEntity } from "./types";

const names = [
  "lightbulb",
  "lightbulb-on",
  "lightbulb-outline",
  "ceiling-light",
  "lamp",
  "floor-lamp",
  "toggle-switch",
  "toggle-switch-off",
  "thermostat",
  "home",
];

describe("haos iconSearch", () => {
  it("searchIconNames 空查询返回空数组", () => {
    expect(searchIconNames(names, "")).toEqual([]);
    expect(searchIconNames(names, "   ")).toEqual([]);
  });

  it("searchIconNames 前缀命中优先,按长度再字母排序", () => {
    const result = searchIconNames(names, "light");
    expect(result).toEqual(["lightbulb", "lightbulb-on", "lightbulb-outline", "ceiling-light"]);
    expect(result).not.toContain("home");
  });

  it("searchIconNames 包含命中且尊重 limit", () => {
    expect(searchIconNames(names, "switch")).toEqual(["toggle-switch", "toggle-switch-off"]);
    expect(searchIconNames(names, "light", 2)).toHaveLength(2);
    expect(searchIconNames(names, "h")).toContain("home");
  });

  it("recommendIconsFor 优先实体默认图标并去重", () => {
    const ent: HaEntity = {
      entity_id: "light.a",
      domain: "light",
      state: "on",
      attributes: {},
      last_changed: "",
      last_updated: "",
      name: "灯",
      area_id: null,
      area_name: null,
      hidden: false,
      disabled: false,
    };
    const list = recommendIconsFor(ent);
    expect(list[0]).toBe("mdi:lightbulb-on");
    expect(new Set(list).size).toBe(list.length);
    expect(list).toContain("mdi:ceiling-light");
  });

  it("recommendIconsFor 按域给推荐,未知域给通用图标", () => {
    expect(recommendIconsFor(null, "camera")).toContain("mdi:cctv");
    expect(recommendIconsFor(null, "camera")).toContain("mdi:video");
    const generic = recommendIconsFor(null, "unknown_domain");
    expect(generic).toContain("mdi:home");
    expect(generic).toContain("mdi:view-dashboard");
    expect(generic.every((n) => n.startsWith("mdi:"))).toBe(true);
  });
});
