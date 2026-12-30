// ==================== HAOS 实体动作映射与校验 ====================
// 前端只发「动作」(action + 可选 value),后端按实体域 + 能力属性 + HA 当前服务表
// 校验后映射为白名单内的 call_service;不暴露任意服务调用(shell_command 等)。
import type { HaEntityView, HaServicesMap } from "./types.js";

export class HaosActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HaosActionError";
  }
}

export interface ResolvedAction {
  domain: string;
  service: string;
  data: Record<string, any>;
}

function fail(msg: string): never {
  throw new HaosActionError(msg);
}

function hasService(services: HaServicesMap, domain: string, service: string): boolean {
  return !!services?.[domain] && Object.prototype.hasOwnProperty.call(services[domain], service);
}

function requireNumber(value: unknown, name: string): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(n)) fail(`${name} 必须是数字`);
  return n;
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) fail(`${name} 必须是非空文本`);
  return value;
}

function supportedModes(attrs: Record<string, any>, key: string): string[] {
  const v = attrs?.[key];
  return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
}

/**
 * 解析实体动作。成功返回 {domain, service, data};不支持的域/动作/参数抛 HaosActionError。
 * 纯函数,便于单测。
 */
export function resolveEntityAction(
  entity: HaEntityView,
  action: string,
  value: unknown,
  services: HaServicesMap,
): ResolvedAction {
  const domain = entity.domain;
  const attrs = entity.attributes || {};
  const act = typeof action === "string" ? action : "";
  if (!act) fail("缺少 action");
  const entity_id = entity.entity_id;

  const requireService = (svc: string, overrideDomain = domain): void => {
    if (!hasService(services, overrideDomain, svc)) fail(`实体域 ${overrideDomain} 不支持服务 ${svc}`);
  };

  // ---- 通用开关类(switch / input_boolean / automation / fan / humidifier / siren / remote 等) ----
  const simpleToggleDomains = new Set([
    "switch", "input_boolean", "automation", "fan", "humidifier", "siren", "remote", "group",
  ]);
  if (simpleToggleDomains.has(domain)) {
    if (act === "turn_on" || act === "turn_off" || act === "toggle") {
      requireService(act);
      return { domain, service: act, data: { entity_id } };
    }
    // fan 额外支持百分比(可选能力,属性存在 supported_features / percentage 时由前端决定是否展示)
    if (domain === "fan" && act === "set_percentage") {
      const pct = requireNumber(value, "percentage");
      if (pct < 0 || pct > 100) fail("percentage 必须在 0-100 之间");
      requireService("set_percentage");
      return { domain, service: "set_percentage", data: { entity_id, percentage: Math.round(pct) } };
    }
    fail(`实体域 ${domain} 不支持动作 ${act}`);
  }

  switch (domain) {
    case "light": {
      if (act === "turn_on") { requireService("turn_on"); return { domain, service: "turn_on", data: { entity_id } }; }
      if (act === "turn_off") { requireService("turn_off"); return { domain, service: "turn_off", data: { entity_id } }; }
      if (act === "toggle") { requireService("toggle"); return { domain, service: "toggle", data: { entity_id } }; }
      if (act === "set_brightness") {
        const b = requireNumber(value, "brightness");
        if (b < 0 || b > 255) fail("brightness 必须在 0-255 之间");
        requireService("turn_on");
        return { domain, service: "turn_on", data: { entity_id, brightness: Math.round(b) } };
      }
      if (act === "set_color_temp") {
        const k = requireNumber(value, "color_temp_kelvin");
        if (k < 1000 || k > 12000) fail("color_temp_kelvin 超出范围(1000-12000)");
        const modes = supportedModes(attrs, "supported_color_modes");
        if (modes.length && !modes.includes("color_temp") && attrs.min_color_temp_kelvin === undefined) {
          fail("该灯不支持色温调节");
        }
        requireService("turn_on");
        return { domain, service: "turn_on", data: { entity_id, color_temp_kelvin: Math.round(k) } };
      }
      if (act === "set_color") {
        if (!Array.isArray(value) || value.length < 3) fail("set_color 需要 [r,g,b] 数组");
        const rgb = value.slice(0, 3).map((x) => requireNumber(x, "rgb"));
        if (rgb.some((x) => x < 0 || x > 255)) fail("RGB 分量必须在 0-255 之间");
        requireService("turn_on");
        return { domain, service: "turn_on", data: { entity_id, rgb_color: rgb.map((x) => Math.round(x)) } };
      }
      fail(`light 不支持动作 ${act}`);
    }
    case "climate": {
      // 图标墙点击=切换开关(与 HA 按钮卡片 tap_action: toggle 语义一致)
      if (act === "toggle") {
        const svc = entity.state === "off" ? "turn_on" : "turn_off";
        requireService(svc);
        return { domain, service: svc, data: { entity_id } };
      }
      if (act === "set_temperature") {
        const temp = requireNumber(value, "temperature");
        const min = typeof attrs.min_temp === "number" ? attrs.min_temp : -50;
        const max = typeof attrs.max_temp === "number" ? attrs.max_temp : 100;
        if (temp < min || temp > max) fail(`目标温度必须在 ${min}-${max} 之间`);
        requireService("set_temperature");
        return { domain, service: "set_temperature", data: { entity_id, temperature: temp } };
      }
      if (act === "set_hvac_mode") {
        const mode = requireString(value, "hvac_mode");
        const modes = supportedModes(attrs, "hvac_modes");
        if (modes.length && !modes.includes(mode)) fail(`不支持的 HVAC 模式: ${mode}`);
        requireService("set_hvac_mode");
        return { domain, service: "set_hvac_mode", data: { entity_id, hvac_mode: mode } };
      }
      if (act === "set_fan_mode") {
        const mode = requireString(value, "fan_mode");
        const modes = supportedModes(attrs, "fan_modes");
        if (modes.length && !modes.includes(mode)) fail(`不支持的风速模式: ${mode}`);
        requireService("set_fan_mode");
        return { domain, service: "set_fan_mode", data: { entity_id, fan_mode: mode } };
      }
      if (act === "set_preset_mode") {
        const mode = requireString(value, "preset_mode");
        const modes = supportedModes(attrs, "preset_modes");
        if (modes.length && !modes.includes(mode)) fail(`不支持的预设模式: ${mode}`);
        requireService("set_preset_mode");
        return { domain, service: "set_preset_mode", data: { entity_id, preset_mode: mode } };
      }
      fail(`climate 不支持动作 ${act}`);
    }
    case "cover": {
      if (act === "open_cover" || act === "close_cover" || act === "stop_cover") {
        requireService(act);
        return { domain, service: act, data: { entity_id } };
      }
      if (act === "set_position") {
        const pos = requireNumber(value, "position");
        if (pos < 0 || pos > 100) fail("position 必须在 0-100 之间");
        requireService("set_cover_position");
        return { domain, service: "set_cover_position", data: { entity_id, position: Math.round(pos) } };
      }
      fail(`cover 不支持动作 ${act}`);
    }
    case "media_player": {
      // 图标墙点击=电源开/关(播放/暂停仍保留在 tile 卡控件里)
      if (act === "toggle") {
        const svc = entity.state === "off" || entity.state === "standby" ? "turn_on" : "turn_off";
        requireService(svc);
        return { domain, service: svc, data: { entity_id } };
      }
      const direct: Record<string, string> = {
        media_play_pause: "media_play_pause",
        media_play: "media_play",
        media_pause: "media_pause",
        media_next_track: "media_next_track",
        media_previous_track: "media_previous_track",
      };
      if (act in direct) {
        requireService(direct[act]);
        return { domain, service: direct[act], data: { entity_id } };
      }
      if (act === "volume_set") {
        const v = requireNumber(value, "volume_level");
        if (v < 0 || v > 1) fail("volume_level 必须在 0-1 之间");
        requireService("volume_set");
        return { domain, service: "volume_set", data: { entity_id, volume_level: v } };
      }
      if (act === "volume_mute") {
        if (typeof value !== "boolean") fail("volume_mute 需要布尔值");
        requireService("volume_mute");
        return { domain, service: "volume_mute", data: { entity_id, is_volume_muted: value } };
      }
      if (act === "select_source") {
        const source = requireString(value, "source");
        const list = supportedModes(attrs, "source_list");
        if (list.length && !list.includes(source)) fail(`不支持的音源: ${source}`);
        requireService("select_source");
        return { domain, service: "select_source", data: { entity_id, source } };
      }
      fail(`media_player 不支持动作 ${act}`);
    }
    case "lock": {
      if (act === "lock" || act === "unlock") {
        requireService(act);
        return { domain, service: act, data: { entity_id } };
      }
      fail(`lock 不支持动作 ${act}`);
    }
    case "scene": {
      if (act === "activate") {
        requireService("turn_on");
        return { domain, service: "turn_on", data: { entity_id } };
      }
      fail(`scene 不支持动作 ${act}`);
    }
    case "script": {
      if (act === "run") {
        requireService("turn_on");
        return { domain, service: "turn_on", data: { entity_id } };
      }
      fail(`script 不支持动作 ${act}`);
    }
    case "button":
    case "input_button": {
      if (act === "press") {
        requireService("press");
        return { domain, service: "press", data: { entity_id } };
      }
      fail(`${domain} 不支持动作 ${act}`);
    }
    case "number":
    case "input_number": {
      if (act === "set_value") {
        const v = requireNumber(value, "value");
        const min = typeof attrs.min === "number" ? attrs.min : -Infinity;
        const max = typeof attrs.max === "number" ? attrs.max : Infinity;
        if (v < min || v > max) fail(`数值必须在 ${min}-${max} 之间`);
        requireService("set_value");
        return { domain, service: "set_value", data: { entity_id, value: v } };
      }
      fail(`${domain} 不支持动作 ${act}`);
    }
    case "select":
    case "input_select": {
      // 图标墙点击=切到下一项(select_next)
      if (act === "select_next") {
        const options = supportedModes(attrs, "options");
        if (options.length < 2) fail(`${domain} 选项不足,无法切换`);
        const idx = options.indexOf(entity.state);
        const option = options[(idx + 1) % options.length];
        requireService("select_option");
        return { domain, service: "select_option", data: { entity_id, option } };
      }
      if (act === "select_option") {
        const option = requireString(value, "option");
        const options = supportedModes(attrs, "options");
        if (options.length && !options.includes(option)) fail(`不支持的选项: ${option}`);
        requireService("select_option");
        return { domain, service: "select_option", data: { entity_id, option } };
      }
      fail(`${domain} 不支持动作 ${act}`);
    }
    case "text":
    case "input_text": {
      if (act === "set_value") {
        if (typeof value !== "string") fail("value 必须是文本");
        const max = typeof attrs.max === "number" ? attrs.max : 255;
        if (value.length > max) fail(`文本长度不能超过 ${max}`);
        requireService("set_value");
        return { domain, service: "set_value", data: { entity_id, value } };
      }
      fail(`${domain} 不支持动作 ${act}`);
    }
    default: {
      // 未知/其它域:仅当 HA 服务表里该域存在 turn_on/turn_off/toggle 时允许通用开关。
      if (act === "turn_on" || act === "turn_off" || act === "toggle") {
        if (!hasService(services, domain, act)) fail(`实体域 ${domain} 不支持动作 ${act}`);
        return { domain, service: act, data: { entity_id } };
      }
      fail(`实体域 ${domain} 不支持动作 ${act}`);
    }
  }
}
