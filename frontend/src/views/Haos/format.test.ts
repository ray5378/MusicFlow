import { describe, expect, it } from "vitest";
import { formatMediaTitle, formatStateText, isEntityActive, isEntityUnavailable, stateTone } from "./format";
import type { HaEntity } from "./types";

const t = (key: string, params?: Record<string, unknown>) => (params ? `${key}:${JSON.stringify(params)}` : key);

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

describe("haos format", () => {
  it("isEntityUnavailable / isEntityActive", () => {
    expect(isEntityUnavailable(entity({ entity_id: "light.a", state: "unavailable" }))).toBe(true);
    // unknown 仅表示状态未知(button.* 域常态),不应禁用控件
    expect(isEntityUnavailable(entity({ entity_id: "light.a", state: "unknown" }))).toBe(false);
    expect(isEntityUnavailable(entity({ entity_id: "button.a", state: "unknown" }))).toBe(false);
    expect(isEntityUnavailable(entity({ entity_id: "light.a", state: "on" }))).toBe(false);
    expect(isEntityActive(entity({ entity_id: "light.a", state: "on" }))).toBe(true);
    expect(isEntityActive(entity({ entity_id: "lock.a", state: "locked" }))).toBe(true);
    expect(isEntityActive(entity({ entity_id: "light.a", state: "off" }))).toBe(false);
  });

  it("stateTone 区分不可用/传感器/开关/媒体", () => {
    expect(stateTone(entity({ entity_id: "light.a", state: "unavailable" }))).toBe("unavailable");
    expect(stateTone(entity({ entity_id: "sensor.a", state: "24", attributes: { device_class: "temperature" } }))).toBe("temperature");
    expect(stateTone(entity({ entity_id: "sensor.a", state: "40", attributes: { device_class: "humidity" } }))).toBe("humidity");
    expect(stateTone(entity({ entity_id: "sensor.a", state: "80", attributes: { device_class: "battery" } }))).toBe("battery");
    expect(stateTone(entity({ entity_id: "sensor.a", state: "100", attributes: { device_class: "illuminance" } }))).toBe("illuminance");
    expect(stateTone(entity({ entity_id: "sensor.a", state: "1" }))).toBe("sensor");
    expect(stateTone(entity({ entity_id: "binary_sensor.a", state: "on", attributes: { device_class: "motion" } }))).toBe("on");
    expect(stateTone(entity({ entity_id: "binary_sensor.a", state: "off", attributes: { device_class: "motion" } }))).toBe("off");
    expect(stateTone(entity({ entity_id: "light.a", state: "on" }))).toBe("on");
    expect(stateTone(entity({ entity_id: "light.a", state: "off" }))).toBe("off");
    expect(stateTone(entity({ entity_id: "cover.a", state: "open" }))).toBe("on");
    expect(stateTone(entity({ entity_id: "lock.a", state: "locked" }))).toBe("on");
    expect(stateTone(entity({ entity_id: "media_player.a", state: "playing" }))).toBe("on");
    expect(stateTone(entity({ entity_id: "media_player.a", state: "idle" }))).toBe("neutral");
    expect(stateTone(entity({ entity_id: "scene.a", state: "unknown" }))).toBe("neutral");
  });

  it("formatStateText 处理不可用/单位/binary_sensor/媒体/温度/人物", () => {
    expect(formatStateText(entity({ entity_id: "light.a", state: "unavailable" }), t)).toBe("haos.state.unavailable");
    expect(formatStateText(entity({ entity_id: "light.a", state: "unknown" }), t)).toBe("haos.state.unknown");
    expect(formatStateText(entity({ entity_id: "sensor.a", state: "23.5", attributes: { unit_of_measurement: "°C" } }), t)).toBe("23.5 °C");
    expect(formatStateText(entity({ entity_id: "sensor.a", state: "23.5" }), t)).toBe("23.5");
    expect(
      formatStateText(entity({ entity_id: "binary_sensor.a", state: "on", attributes: { device_class: "door" } }), t),
    ).toBe("haos.state.open");
    expect(
      formatStateText(entity({ entity_id: "binary_sensor.a", state: "off", attributes: { device_class: "motion" } }), t),
    ).toBe("haos.state.clear");
    expect(
      formatStateText(entity({ entity_id: "binary_sensor.a", state: "on", attributes: { device_class: "moisture" } }), t),
    ).toBe("haos.state.wet");
    expect(
      formatStateText(entity({ entity_id: "binary_sensor.a", state: "on", attributes: { device_class: "other" } }), t),
    ).toBe("haos.state.on");
    expect(formatStateText(entity({ entity_id: "light.a", state: "on" }), t)).toBe("haos.state.on");
    expect(formatStateText(entity({ entity_id: "light.a", state: "off" }), t)).toBe("haos.state.off");
    expect(formatStateText(entity({ entity_id: "cover.a", state: "closing" }), t)).toBe("haos.state.closing");
    expect(formatStateText(entity({ entity_id: "lock.a", state: "locked" }), t)).toBe("haos.state.locked");
    expect(formatStateText(entity({ entity_id: "lock.a", state: "unlocked" }), t)).toBe("haos.state.unlocked");
    expect(formatStateText(entity({ entity_id: "media_player.a", state: "paused" }), t)).toBe("haos.state.paused");
    const climate = formatStateText(
      entity({ entity_id: "climate.a", state: "heat", attributes: { current_temperature: 21.5, unit_of_measurement: "°C" } }),
      t,
    );
    expect(climate).toContain("21.5 °C");
    expect(formatStateText(entity({ entity_id: "scene.a", state: "on" }), t)).toBe("—");
    expect(formatStateText(entity({ entity_id: "person.a", state: "home" }), t)).toBe("haos.state.home");
    expect(formatStateText(entity({ entity_id: "person.a", state: "not_home" }), t)).toBe("haos.state.away");
    expect(formatStateText(entity({ entity_id: "other.a", state: "on" }), t)).toBe("haos.state.on");
    expect(formatStateText(entity({ entity_id: "other.a", state: "custom" }), t)).toBe("custom");
  });

  it("formatMediaTitle 组合标题与艺术家", () => {
    expect(
      formatMediaTitle(entity({ entity_id: "media_player.a", attributes: { media_title: "Song", media_artist: "Artist" } })),
    ).toBe("Song · Artist");
    expect(formatMediaTitle(entity({ entity_id: "media_player.a", attributes: { media_title: "Song" } }))).toBe("Song");
    expect(formatMediaTitle(entity({ entity_id: "media_player.a", attributes: {} }))).toBe("");
  });
});
