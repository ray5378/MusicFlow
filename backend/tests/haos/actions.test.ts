// HAOS 动作映射(纯函数)单测:覆盖全部域、参数校验、未知域通用开关。
import { describe, it, expect } from "vitest";
import { HaosActionError, resolveEntityAction } from "../../src/services/haos/actions.js";
import type { HaEntityView, HaServicesMap } from "../../src/services/haos/types.js";

function ent(entity_id: string, attributes: Record<string, any> = {}, state = "on"): HaEntityView {
  const [domain] = entity_id.split(".");
  return {
    entity_id, domain, state, attributes,
    last_changed: "", last_updated: "", name: entity_id, area_id: null, area_name: null,
    hidden: false, disabled: false,
  };
}

const SERVICES: HaServicesMap = {
  light: { turn_on: {}, turn_off: {}, toggle: {} },
  switch: { turn_on: {}, turn_off: {}, toggle: {} },
  climate: { turn_on: {}, turn_off: {}, set_temperature: {}, set_hvac_mode: {}, set_fan_mode: {}, set_preset_mode: {} },
  cover: { open_cover: {}, close_cover: {}, stop_cover: {}, set_cover_position: {} },
  media_player: { turn_on: {}, turn_off: {}, media_play_pause: {}, media_play: {}, media_pause: {}, media_next_track: {}, media_previous_track: {}, volume_set: {}, volume_mute: {}, select_source: {} },
  lock: { lock: {}, unlock: {} },
  scene: { turn_on: {} },
  script: { turn_on: {} },
  button: { press: {} },
  input_button: { press: {} },
  number: { set_value: {} },
  input_number: { set_value: {} },
  select: { select_option: {} },
  input_select: { select_option: {} },
  text: { set_value: {} },
  input_text: { set_value: {} },
  fan: { turn_on: {}, turn_off: {}, toggle: {}, set_percentage: {} },
  // 未知域:提供 toggle / turn_on 才允许通用开关
  custom_domain: { toggle: {} },
  sensor: {},
};

describe("图标墙主操作(D31)", () => {
  it("climate/media_player 的 toggle 映射为 turn_on/turn_off", () => {
    expect(resolveEntityAction(ent("climate.ac", {}, "off"), "toggle", undefined, SERVICES).service).toBe("turn_on");
    expect(resolveEntityAction(ent("climate.ac", {}, "cool"), "toggle", undefined, SERVICES).service).toBe("turn_off");
    expect(resolveEntityAction(ent("media_player.tv", {}, "off"), "toggle", undefined, SERVICES).service).toBe("turn_on");
    expect(resolveEntityAction(ent("media_player.tv", {}, "idle"), "toggle", undefined, SERVICES).service).toBe("turn_off");
  });

  it("select/input_select 的 select_next 切到下一项并循环", () => {
    const opts = { options: ["open_buzzer", "close_buzzer", "mute"] };
    expect(resolveEntityAction(ent("select.voice", opts, "open_buzzer"), "select_next", undefined, SERVICES).data).toEqual({ entity_id: "select.voice", option: "close_buzzer" });
    expect(resolveEntityAction(ent("select.voice", opts, "mute"), "select_next", undefined, SERVICES).data).toEqual({ entity_id: "select.voice", option: "open_buzzer" });
    expect(() => resolveEntityAction(ent("select.voice", { options: [] }, "x"), "select_next", undefined, SERVICES)).toThrow(/选项不足/);
  });

  it("input_button 支持 press", () => {
    expect(resolveEntityAction(ent("input_button.b", {}, "unknown"), "press", undefined, SERVICES)).toEqual({ domain: "input_button", service: "press", data: { entity_id: "input_button.b" } });
  });
});

describe("resolveEntityAction", () => {
  it("开关域映射 turn_on/turn_off/toggle", () => {
    expect(resolveEntityAction(ent("switch.a"), "turn_on", undefined, SERVICES)).toEqual({ domain: "switch", service: "turn_on", data: { entity_id: "switch.a" } });
    expect(resolveEntityAction(ent("switch.a"), "toggle", undefined, SERVICES)).toEqual({ domain: "switch", service: "toggle", data: { entity_id: "switch.a" } });
  });

  it("light:亮度/色温/RGB 参数校验与映射", () => {
    const light = ent("light.a", { supported_color_modes: ["color_temp", "rgb"] });
    expect(resolveEntityAction(light, "set_brightness", 128, SERVICES)).toEqual({ domain: "light", service: "turn_on", data: { entity_id: "light.a", brightness: 128 } });
    expect(() => resolveEntityAction(light, "set_brightness", 300, SERVICES)).toThrow(HaosActionError);
    expect(resolveEntityAction(light, "set_color_temp", 3000, SERVICES).data).toEqual({ entity_id: "light.a", color_temp_kelvin: 3000 });
    expect(resolveEntityAction(light, "set_color", [10, 20, 30], SERVICES).data).toEqual({ entity_id: "light.a", rgb_color: [10, 20, 30] });
    expect(() => resolveEntityAction(light, "set_color", [1, 2], SERVICES)).toThrow(/r,g,b/);
    expect(() => resolveEntityAction(ent("light.only", { supported_color_modes: ["onoff"] }), "set_color_temp", 3000, SERVICES)).toThrow(HaosActionError);
  });

  it("climate:目标温度范围/模式校验", () => {
    const climate = ent("climate.ac", { min_temp: 16, max_temp: 30, hvac_modes: ["off", "cool", "heat"] });
    expect(resolveEntityAction(climate, "set_temperature", 26, SERVICES)).toEqual({ domain: "climate", service: "set_temperature", data: { entity_id: "climate.ac", temperature: 26 } });
    expect(() => resolveEntityAction(climate, "set_temperature", 35, SERVICES)).toThrow(/16-30/);
    expect(resolveEntityAction(climate, "set_hvac_mode", "cool", SERVICES).service).toBe("set_hvac_mode");
    expect(() => resolveEntityAction(climate, "set_hvac_mode", "dry", SERVICES)).toThrow(/HVAC/);
  });

  it("cover / media_player / lock / scene / script / button", () => {
    expect(resolveEntityAction(ent("cover.c"), "set_position", 40, SERVICES)).toEqual({ domain: "cover", service: "set_cover_position", data: { entity_id: "cover.c", position: 40 } });
    expect(() => resolveEntityAction(ent("cover.c"), "set_position", 140, SERVICES)).toThrow(/0-100/);
    const mp = ent("media_player.tv", { source_list: ["HDMI1", "TV"] });
    expect(resolveEntityAction(mp, "volume_set", 0.5, SERVICES)).toEqual({ domain: "media_player", service: "volume_set", data: { entity_id: "media_player.tv", volume_level: 0.5 } });
    expect(resolveEntityAction(mp, "select_source", "TV", SERVICES).service).toBe("select_source");
    expect(() => resolveEntityAction(mp, "select_source", "AV", SERVICES)).toThrow(/音源/);
    expect(resolveEntityAction(ent("lock.door"), "unlock", undefined, SERVICES).service).toBe("unlock");
    expect(resolveEntityAction(ent("scene.movie"), "activate", undefined, SERVICES)).toEqual({ domain: "scene", service: "turn_on", data: { entity_id: "scene.movie" } });
    expect(resolveEntityAction(ent("script.hello"), "run", undefined, SERVICES).service).toBe("turn_on");
    expect(resolveEntityAction(ent("button.b1"), "press", undefined, SERVICES).service).toBe("press");
  });

  it("number / select / text 校验", () => {
    const num = ent("input_number.n", { min: 0, max: 10 });
    expect(resolveEntityAction(num, "set_value", 5, SERVICES)).toEqual({ domain: "input_number", service: "set_value", data: { entity_id: "input_number.n", value: 5 } });
    expect(() => resolveEntityAction(num, "set_value", 11, SERVICES)).toThrow(/0-10/);
    const sel = ent("input_select.s", { options: ["a", "b"] });
    expect(resolveEntityAction(sel, "select_option", "b", SERVICES).service).toBe("select_option");
    expect(() => resolveEntityAction(sel, "select_option", "z", SERVICES)).toThrow(HaosActionError);
    expect(resolveEntityAction(ent("input_text.t"), "set_value", "hi", SERVICES).data.value).toBe("hi");
  });

  it("未知域仅当服务表存在 turn_on/turn_off/toggle 时允许通用开关;只读域拒绝", () => {
    expect(resolveEntityAction(ent("custom_domain.x"), "toggle", undefined, SERVICES).service).toBe("toggle");
    expect(() => resolveEntityAction(ent("custom_domain.x"), "turn_on", undefined, SERVICES)).toThrow(HaosActionError);
    expect(() => resolveEntityAction(ent("sensor.temp"), "turn_on", undefined, SERVICES)).toThrow(HaosActionError);
  });

  it("服务表缺失对应服务时拒绝(不暴露任意服务调用)", () => {
    expect(() => resolveEntityAction(ent("switch.a"), "turn_on", undefined, {})).toThrow(HaosActionError);
    expect(() => resolveEntityAction(ent("lock.door"), "unlock", undefined, { lock: {} })).toThrow(HaosActionError);
    expect(() => resolveEntityAction(ent("switch.a"), "restart", undefined, SERVICES)).toThrow(HaosActionError);
  });
});
