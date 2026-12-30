import { describe, expect, it } from "vitest";
import { getEntityCapabilities, getIconWallAction, getPrimaryAction, RGB_PRESETS } from "./entityControl";
import type { HaEntity } from "./types";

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

describe("haos entityControl capabilities", () => {
  it("简单开关域启用 toggle,fan 识别百分比", () => {
    for (const id of ["switch.a", "input_boolean.a", "automation.a", "humidifier.a", "siren.a", "remote.a", "group.a"]) {
      const cap = getEntityCapabilities(entity({ entity_id: id }));
      expect(cap.toggle, id).toBe(true);
      expect(cap.fanPercentage, id).toBe(false);
    }
    expect(getEntityCapabilities(entity({ entity_id: "fan.a", attributes: { percentage: 50 } })).fanPercentage).toBe(true);
    expect(getEntityCapabilities(entity({ entity_id: "fan.a", attributes: { percentage_step: 25 } })).fanPercentage).toBe(true);
    expect(getEntityCapabilities(entity({ entity_id: "fan.a" })).fanPercentage).toBe(false);
  });

  it("light 支持亮度/色温/颜色判定", () => {
    const full = getEntityCapabilities(
      entity({ entity_id: "light.a", attributes: { supported_color_modes: ["color_temp", "hs"], brightness: 120 } }),
    );
    expect(full.toggle && full.brightness && full.colorTemp && full.color).toBe(true);

    const legacy = getEntityCapabilities(entity({ entity_id: "light.b", attributes: { supported_features: 17 } }));
    expect(legacy.brightness).toBe(true);
    expect(legacy.colorTemp).toBe(true);
    expect(legacy.color).toBe(true);

    const plain = getEntityCapabilities(entity({ entity_id: "light.c" }));
    expect(plain.toggle).toBe(true);
    expect(plain.brightness).toBe(false);
    expect(plain.colorTemp).toBe(false);
    expect(plain.color).toBe(false);

    const kelvin = getEntityCapabilities(entity({ entity_id: "light.d", attributes: { min_color_temp_kelvin: 2000 } }));
    expect(kelvin.colorTemp).toBe(true);
  });

  it("climate 暴露范围与模式列表", () => {
    const cap = getEntityCapabilities(
      entity({
        entity_id: "climate.a",
        attributes: { min_temp: 16, max_temp: 30, target_temp_step: 1, hvac_modes: ["off", "heat"], fan_modes: ["low"], preset_modes: ["eco"] },
      }),
    );
    expect(cap.temperature).toBe(true);
    expect(cap.temperatureRange).toEqual({ min: 16, max: 30, step: 1 });
    expect(cap.hvacModes).toEqual(["off", "heat"]);
    expect(cap.fanModes).toEqual(["low"]);
    expect(cap.presetModes).toEqual(["eco"]);

    const defaults = getEntityCapabilities(entity({ entity_id: "climate.b" }));
    expect(defaults.temperatureRange).toEqual({ min: 7, max: 35, step: 0.5 });
  });

  it("cover / media_player / lock 能力", () => {
    const cover = getEntityCapabilities(entity({ entity_id: "cover.a", attributes: { current_position: 50 } }));
    expect(cover.cover).toBe(true);
    expect(cover.coverPosition).toBe(true);
    const coverPlain = getEntityCapabilities(entity({ entity_id: "cover.b" }));
    expect(coverPlain.cover).toBe(true);
    expect(coverPlain.coverPosition).toBe(false);

    const media = getEntityCapabilities(
      entity({ entity_id: "media_player.a", attributes: { volume_level: 0.3, is_volume_muted: false, source_list: ["HDMI1", "TV"] } }),
    );
    expect(media.media).toBe(true);
    expect(media.volume).toBe(true);
    expect(media.mute).toBe(true);
    expect(media.mediaSources).toEqual(["HDMI1", "TV"]);

    expect(getEntityCapabilities(entity({ entity_id: "lock.a" })).lock).toBe(true);
  });

  it("scene/script/button 是 push 型;number/select/text 暴露对应控件", () => {
    expect(getEntityCapabilities(entity({ entity_id: "scene.a" }))).toMatchObject({ push: true, pushAction: "activate" });
    expect(getEntityCapabilities(entity({ entity_id: "script.a" }))).toMatchObject({ push: true, pushAction: "run" });
    expect(getEntityCapabilities(entity({ entity_id: "button.a" }))).toMatchObject({ push: true, pushAction: "press" });

    const num = getEntityCapabilities(entity({ entity_id: "number.a", attributes: { min: 10, max: 90, step: 5 } }));
    expect(num.number).toBe(true);
    expect(num.numberRange).toEqual({ min: 10, max: 90, step: 5 });
    expect(getEntityCapabilities(entity({ entity_id: "number.b" })).numberRange).toEqual({ min: 0, max: 100, step: 1 });

    const sel = getEntityCapabilities(entity({ entity_id: "select.a", attributes: { options: ["a", "b"] } }));
    expect(sel.selectOptions).toEqual(["a", "b"]);

    const text = getEntityCapabilities(entity({ entity_id: "text.a", attributes: { max: 32 } }));
    expect(text.text).toBe(true);
    expect(text.textMax).toBe(32);
    expect(getEntityCapabilities(entity({ entity_id: "text.b" })).textMax).toBe(255);
  });

  it("未知域仅在后端服务表含开关服务时启用 toggle;只读域始终不启用", () => {
    expect(getEntityCapabilities(entity({ entity_id: "vacuum.a" })).toggle).toBe(false);
    expect(getEntityCapabilities(entity({ entity_id: "vacuum.a" }), ["vacuum"]).toggle).toBe(true);
    expect(getEntityCapabilities(entity({ entity_id: "sensor.a" }), ["sensor"]).toggle).toBe(false);
    expect(getEntityCapabilities(entity({ entity_id: "binary_sensor.a" }), ["binary_sensor"]).toggle).toBe(false);
    expect(getEntityCapabilities(entity({ entity_id: "camera.a" }), ["camera"]).toggle).toBe(false);
  });

  it("getPrimaryAction 按域给出主操作或 null", () => {
    expect(getPrimaryAction(entity({ entity_id: "scene.a" }))).toBe("activate");
    expect(getPrimaryAction(entity({ entity_id: "script.a" }))).toBe("run");
    expect(getPrimaryAction(entity({ entity_id: "button.a" }))).toBe("press");
    expect(getPrimaryAction(entity({ entity_id: "lock.a", state: "locked" }))).toBe("unlock");
    expect(getPrimaryAction(entity({ entity_id: "lock.a", state: "unlocked" }))).toBe("lock");
    expect(getPrimaryAction(entity({ entity_id: "light.a" }))).toBe("toggle");
    expect(getPrimaryAction(entity({ entity_id: "switch.a" }))).toBe("toggle");
    expect(getPrimaryAction(entity({ entity_id: "fan.a" }))).toBe("toggle");
    expect(getPrimaryAction(entity({ entity_id: "media_player.a" }))).toBe("media_play_pause");
    expect(getPrimaryAction(entity({ entity_id: "cover.a", state: "open" }))).toBe("close_cover");
    expect(getPrimaryAction(entity({ entity_id: "cover.a", state: "closed" }))).toBe("open_cover");
    expect(getPrimaryAction(entity({ entity_id: "climate.a" }))).toBeNull();
    expect(getPrimaryAction(entity({ entity_id: "select.a" }))).toBeNull();
    expect(getPrimaryAction(entity({ entity_id: "text.a" }))).toBeNull();
    expect(getPrimaryAction(entity({ entity_id: "sensor.a" }))).toBeNull();
    expect(getPrimaryAction(entity({ entity_id: "vacuum.a" }))).toBe("toggle");
  });

  it("getIconWallAction 按 D31 映射图标墙点击主操作,只读域禁用", () => {
    expect(getIconWallAction(entity({ entity_id: "switch.a" }))).toBe("toggle");
    expect(getIconWallAction(entity({ entity_id: "light.a" }))).toBe("toggle");
    expect(getIconWallAction(entity({ entity_id: "media_player.a" }))).toBe("toggle");
    expect(getIconWallAction(entity({ entity_id: "climate.a" }))).toBe("toggle");
    expect(getIconWallAction(entity({ entity_id: "fan.a" }))).toBe("toggle");
    expect(getIconWallAction(entity({ entity_id: "scene.a" }))).toBe("activate");
    expect(getIconWallAction(entity({ entity_id: "script.a" }))).toBe("run");
    expect(getIconWallAction(entity({ entity_id: "button.a" }))).toBe("press");
    expect(getIconWallAction(entity({ entity_id: "input_button.a" }))).toBe("press");
    expect(getIconWallAction(entity({ entity_id: "lock.a", state: "locked" }))).toBe("unlock");
    expect(getIconWallAction(entity({ entity_id: "cover.a", state: "closed" }))).toBe("open_cover");
    expect(getIconWallAction(entity({ entity_id: "select.a" }))).toBe("select_next");
    expect(getIconWallAction(entity({ entity_id: "sensor.a" }))).toBeNull();
    expect(getIconWallAction(entity({ entity_id: "camera.a" }))).toBeNull();
    expect(getIconWallAction(entity({ entity_id: "input_number.a" }))).toBeNull();
    expect(getIconWallAction(entity({ entity_id: "vacuum.a" }))).toBeNull();
    expect(getIconWallAction(entity({ entity_id: "vacuum.a" }), ["vacuum"])).toBe("toggle");
  });

  it("RGB_PRESETS 包含 8 个预设颜色且分量合法", () => {
    expect(RGB_PRESETS).toHaveLength(8);
    for (const p of RGB_PRESETS) {
      expect(p.rgb).toHaveLength(3);
      for (const v of p.rgb) {
        expect(Number.isInteger(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(255);
      }
    }
  });
});
