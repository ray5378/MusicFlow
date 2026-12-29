import { describe, expect, it } from "vitest";
import { cleanOverride, domainDefaultIcon, normalizeIconRef, resolveEntityIcon, resolveEntityName } from "./iconMap";
import type { HaEntity } from "./types";

function entity(partial: Partial<HaEntity> & { entity_id: string }): HaEntity {
  const domain = partial.entity_id.split(".")[0];
  return {
    domain,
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

describe("haos iconMap", () => {
  it("normalizeIconRef 只接受 mdi:/mdi- 前缀并对 hass: 做近似映射", () => {
    expect(normalizeIconRef("mdi:lightbulb")).toBe("mdi:lightbulb");
    expect(normalizeIconRef("  mdi:ceiling-light  ")).toBe("mdi:ceiling-light");
    expect(normalizeIconRef("mdi-lightbulb")).toBe("mdi:lightbulb");
    expect(normalizeIconRef("hass:lightbulb-on")).toBe("mdi:lightbulb-on");
    expect(normalizeIconRef("hass:unknown-icon")).toBeNull();
    expect(normalizeIconRef("mdi:Bad Upper")).toBeNull();
    expect(normalizeIconRef("entypo:home")).toBeNull();
    expect(normalizeIconRef("")).toBeNull();
    expect(normalizeIconRef(null)).toBeNull();
    expect(normalizeIconRef(123)).toBeNull();
  });

  it("domainDefaultIcon 按域与状态给出默认图标", () => {
    expect(domainDefaultIcon(entity({ entity_id: "light.a", state: "on" }))).toBe("mdi:lightbulb-on");
    expect(domainDefaultIcon(entity({ entity_id: "light.a", state: "off" }))).toBe("mdi:lightbulb");
    expect(domainDefaultIcon(entity({ entity_id: "switch.a", state: "on" }))).toBe("mdi:toggle-switch");
    expect(domainDefaultIcon(entity({ entity_id: "switch.a", state: "off" }))).toBe("mdi:toggle-switch-off");
    expect(domainDefaultIcon(entity({ entity_id: "lock.a", state: "locked" }))).toBe("mdi:lock");
    expect(domainDefaultIcon(entity({ entity_id: "lock.a", state: "unlocked" }))).toBe("mdi:lock-open");
    expect(domainDefaultIcon(entity({ entity_id: "cover.a", state: "open" }))).toBe("mdi:window-shutter-open");
    expect(domainDefaultIcon(entity({ entity_id: "cover.a", state: "closed" }))).toBe("mdi:window-shutter");
    expect(domainDefaultIcon(entity({ entity_id: "sensor.a", attributes: { device_class: "temperature" } }))).toBe("mdi:thermometer");
    expect(
      domainDefaultIcon(entity({ entity_id: "binary_sensor.door", state: "on", attributes: { device_class: "door" } })),
    ).toBe("mdi:door-open");
    expect(domainDefaultIcon(entity({ entity_id: "unknown.foo" }))).toBe("mdi:home");
  });

  it("resolveEntityIcon 优先级:卡片级 > 实体级 > attributes.icon > 默认", () => {
    const ent = entity({ entity_id: "light.a", state: "on", attributes: { icon: "mdi:lamp" } });
    expect(resolveEntityIcon(ent)).toBe("mdi:lamp");
    expect(resolveEntityIcon(ent, { entity: { icon: "mdi:ceiling-light" } })).toBe("mdi:ceiling-light");
    expect(resolveEntityIcon(ent, { row: { icon: "mdi:chandelier" }, entity: { icon: "mdi:ceiling-light" } })).toBe("mdi:chandelier");
    // 非法值被忽略,回退到下一级
    expect(resolveEntityIcon(ent, { row: { icon: "bad-icon" } })).toBe("mdi:lamp");
    expect(resolveEntityIcon(entity({ entity_id: "light.b", state: "off", attributes: { icon: "hass:floor-lamp" } }))).toBe("mdi:floor-lamp");
  });

  it("resolveEntityName 优先级:卡片级 > 实体级 > HA 名称 > entity_id", () => {
    const ent = entity({ entity_id: "light.a", name: "  台灯  " });
    expect(resolveEntityName(ent)).toBe("台灯");
    expect(resolveEntityName(ent, { entity: { name: "客厅台灯" } })).toBe("客厅台灯");
    expect(resolveEntityName(ent, { row: { name: "左灯" }, entity: { name: "客厅台灯" } })).toBe("左灯");
    expect(resolveEntityName(ent, { row: { name: "   " } })).toBe("台灯");
    expect(resolveEntityName(entity({ entity_id: "light.b", name: "" }))).toBe("light.b");
  });

  it("cleanOverride 清理空字段,全空返回 null", () => {
    expect(cleanOverride({ name: " 客厅 ", icon: "mdi:lamp" })).toEqual({ name: "客厅", icon: "mdi:lamp" });
    expect(cleanOverride({ name: "", icon: "bad" })).toBeNull();
    expect(cleanOverride({ icon: "mdi:lamp" })).toEqual({ icon: "mdi:lamp" });
    expect(cleanOverride({})).toBeNull();
  });
});
