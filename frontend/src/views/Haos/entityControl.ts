// HAOS 实体控件能力判定(纯函数):按域与 attributes 决定渲染哪些控件、主操作是什么。
// 后端仍会做二次校验;前端只负责「该显示什么」与参数范围提示。
import type { HaEntity } from "./types";

export interface NumberRange {
  min: number;
  max: number;
  step: number;
}

export interface EntityCapabilities {
  /** 通用开关(switch/input_boolean/automation/... 与未知域服务可用时) */
  toggle: boolean;
  push: boolean;
  pushAction: string;
  brightness: boolean;
  colorTemp: boolean;
  color: boolean;
  temperature: boolean;
  temperatureRange: NumberRange;
  hvacModes: string[];
  fanModes: string[];
  presetModes: string[];
  cover: boolean;
  coverPosition: boolean;
  media: boolean;
  mediaSources: string[];
  volume: boolean;
  mute: boolean;
  lock: boolean;
  number: boolean;
  numberRange: NumberRange;
  selectOptions: string[];
  text: boolean;
  textMax: number;
  fanPercentage: boolean;
}

const SIMPLE_TOGGLE_DOMAINS = new Set([
  "switch",
  "input_boolean",
  "automation",
  "fan",
  "humidifier",
  "siren",
  "remote",
  "group",
]);

/** 明确只读、绝不显示通用开关的域。 */
const READONLY_DOMAINS = new Set([
  "sensor",
  "binary_sensor",
  "camera",
  "zone",
  "person",
  "device_tracker",
  "sun",
  "weather",
  "update",
  "event",
  "notify",
  "calendar",
  "todo",
  "tts",
  "stt",
  "conversation",
  "image",
  "tag",
]);

function strArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function colorModes(entity: HaEntity): string[] {
  const modes = strArray(entity.attributes?.supported_color_modes);
  if (modes.length) return modes;
  const legacy = entity.attributes?.supported_features;
  if (typeof legacy === "number") {
    const list: string[] = [];
    if (legacy & 16) list.push("color_temp");
    if (legacy & 1) list.push("hs");
    return list;
  }
  return [];
}

export function getEntityCapabilities(entity: HaEntity, toggleDomains: string[] = []): EntityCapabilities {
  const attrs = entity.attributes || {};
  const domain = entity.domain;
  const cap: EntityCapabilities = {
    toggle: false,
    push: false,
    pushAction: "",
    brightness: false,
    colorTemp: false,
    color: false,
    temperature: false,
    temperatureRange: { min: numberOr(attrs.min_temp, 7), max: numberOr(attrs.max_temp, 35), step: numberOr(attrs.target_temp_step, 0.5) },
    hvacModes: strArray(attrs.hvac_modes),
    fanModes: strArray(attrs.fan_modes),
    presetModes: strArray(attrs.preset_modes),
    cover: false,
    coverPosition: false,
    media: false,
    mediaSources: strArray(attrs.source_list),
    volume: false,
    mute: false,
    lock: false,
    number: false,
    numberRange: {
      min: numberOr(attrs.min, 0),
      max: numberOr(attrs.max, 100),
      step: numberOr(attrs.step, 1),
    },
    selectOptions: strArray(attrs.options),
    text: false,
    textMax: numberOr(attrs.max, 255),
    fanPercentage: false,
  };

  if (SIMPLE_TOGGLE_DOMAINS.has(domain)) {
    cap.toggle = true;
    if (domain === "fan") {
      cap.fanPercentage = typeof attrs.percentage === "number" || typeof attrs.percentage_step === "number";
    }
    return cap;
  }

  switch (domain) {
    case "light": {
      const modes = colorModes(entity);
      cap.toggle = true;
      cap.brightness = typeof attrs.brightness === "number" || modes.length > 0 || attrs.supported_features !== undefined;
      cap.colorTemp =
        modes.includes("color_temp") ||
        typeof attrs.min_color_temp_kelvin === "number" ||
        typeof attrs.max_color_temp_kelvin === "number" ||
        typeof attrs.color_temp_kelvin === "number";
      cap.color = modes.some((m) => ["hs", "xy", "rgb", "rgbw", "rgbww"].includes(m));
      return cap;
    }
    case "climate":
      cap.temperature = true;
      return cap;
    case "cover":
      cap.cover = true;
      cap.coverPosition = typeof attrs.current_position === "number" || attrs.supported_features !== undefined;
      return cap;
    case "media_player":
      cap.media = true;
      cap.volume = typeof attrs.volume_level === "number" || attrs.supported_features !== undefined;
      cap.mute = typeof attrs.is_volume_muted === "boolean" || attrs.supported_features !== undefined;
      return cap;
    case "lock":
      cap.lock = true;
      return cap;
    case "scene":
      cap.push = true;
      cap.pushAction = "activate";
      return cap;
    case "script":
      cap.push = true;
      cap.pushAction = "run";
      return cap;
    case "button":
    case "input_button":
      cap.push = true;
      cap.pushAction = "press";
      return cap;
    case "number":
    case "input_number":
      cap.number = true;
      return cap;
    case "select":
    case "input_select":
      return cap;
    case "text":
    case "input_text":
      cap.text = true;
      return cap;
    default:
      if (!READONLY_DOMAINS.has(domain) && toggleDomains.includes(domain)) {
        cap.toggle = true;
      }
      return cap;
  }
}

/** 按钮卡点击时触发的「主操作」;返回 null 表示该实体没有可触发动作。 */
export function getPrimaryAction(entity: HaEntity): string | null {
  const domain = entity.domain;
  if (domain === "scene") return "activate";
  if (domain === "script") return "run";
  if (domain === "button" || domain === "input_button") return "press";
  if (domain === "lock") return entity.state === "locked" ? "unlock" : "lock";
  if (domain === "light" || SIMPLE_TOGGLE_DOMAINS.has(domain)) return "toggle";
  if (domain === "media_player") return "media_play_pause";
  if (domain === "cover") return entity.state === "open" ? "close_cover" : "open_cover";
  if (domain === "climate" || domain === "select" || domain === "input_select" || domain === "text" || domain === "input_text") return null;
  if (READONLY_DOMAINS.has(domain)) return null;
  return "toggle";
}

/**
 * 图标墙点击主操作(D31):对齐 HA 按钮卡片「点击=切换状态」语义。
 * 只读/无主操作域返回 null(卡片不可点);toggleDomains 用于 HA 服务表支持的未知域通用开关。
 */
export function getIconWallAction(entity: HaEntity, toggleDomains: string[] = []): string | null {
  const domain = entity.domain;
  if (READONLY_DOMAINS.has(domain)) return null;
  if (domain === "scene") return "activate";
  if (domain === "script") return "run";
  if (domain === "button" || domain === "input_button") return "press";
  if (domain === "lock") return entity.state === "locked" ? "unlock" : "lock";
  if (domain === "cover") return entity.state === "open" ? "close_cover" : "open_cover";
  if (domain === "select" || domain === "input_select") return "select_next";
  if (domain === "number" || domain === "input_number" || domain === "text" || domain === "input_text") return null;
  if (SIMPLE_TOGGLE_DOMAINS.has(domain) || domain === "light" || domain === "media_player" || domain === "climate") return "toggle";
  return toggleDomains.includes(domain) ? "toggle" : null;
}

export const RGB_PRESETS: Array<{ key: string; rgb: [number, number, number] }> = [
  { key: "red", rgb: [246, 44, 85] },
  { key: "orange", rgb: [252, 94, 37] },
  { key: "yellow", rgb: [248, 191, 40] },
  { key: "green", rgb: [107, 171, 69] },
  { key: "cyan", rgb: [34, 211, 238] },
  { key: "blue", rgb: [77, 141, 255] },
  { key: "purple", rgb: [201, 52, 225] },
  { key: "pink", rgb: [240, 86, 114] },
];
