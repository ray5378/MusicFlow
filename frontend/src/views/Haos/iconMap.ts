// HAOS 图标映射(纯函数,不依赖 Vue / i18n):默认域图标、device_class 图标、
// hass→mdi 近似映射、图标/名称覆盖优先级解析。全量 MDI 数据由 icons.ts 懒加载。
import type { HaEntity, HaosEntityOverride, HaosRowOverride } from "./types";

export const HAOS_MDI_RE = /^mdi:[a-z0-9-]+$/;

const DOMAIN_ICONS: Record<string, string> = {
  light: "mdi:lightbulb",
  switch: "mdi:toggle-switch",
  input_boolean: "mdi:toggle-switch",
  automation: "mdi:robot",
  fan: "mdi:fan",
  humidifier: "mdi:air-humidifier",
  siren: "mdi:alarm-light",
  remote: "mdi:remote",
  group: "mdi:home-group",
  climate: "mdi:thermostat",
  scene: "mdi:palette",
  script: "mdi:script-text",
  button: "mdi:gesture-tap-button",
  input_button: "mdi:gesture-tap-button",
  cover: "mdi:window-shutter",
  media_player: "mdi:speaker",
  camera: "mdi:video",
  lock: "mdi:lock",
  sensor: "mdi:eye",
  binary_sensor: "mdi:checkbox-marked-circle-outline",
  number: "mdi:ray-vertex",
  input_number: "mdi:ray-vertex",
  select: "mdi:format-list-bulleted",
  input_select: "mdi:format-list-bulleted",
  text: "mdi:form-textbox",
  input_text: "mdi:form-textbox",
  person: "mdi:account",
  device_tracker: "mdi:account",
  zone: "mdi:map-marker-radius",
  sun: "mdi:white-balance-sunny",
  weather: "mdi:weather-partly-cloudy",
  update: "mdi:package-up",
  event: "mdi:calendar-star",
  water_heater: "mdi:water-boiler",
  counter: "mdi:counter",
  input_datetime: "mdi:calendar-clock",
  notify: "mdi:bell",
  vacuum: "mdi:robot-vacuum",
  valve: "mdi:valve",
  calendar: "mdi:calendar",
  todo: "mdi:format-list-checks",
};

const DEVICE_CLASS_ICONS: Record<string, string> = {
  temperature: "mdi:thermometer",
  humidity: "mdi:water-percent",
  illuminance: "mdi:brightness-5",
  battery: "mdi:battery",
  power: "mdi:flash",
  energy: "mdi:lightning-bolt",
  voltage: "mdi:sine-wave",
  current: "mdi:current-ac",
  pressure: "mdi:gauge",
  co2: "mdi:molecule-co2",
  pm25: "mdi:blur",
  motion: "mdi:motion-sensor",
  occupancy: "mdi:home-account",
  presence: "mdi:account-check",
  door: "mdi:door",
  window: "mdi:window-closed-variant",
  garage_door: "mdi:garage",
  opening: "mdi:window-open-variant",
  moisture: "mdi:water-alert",
  smoke: "mdi:smoke-detector",
  gas: "mdi:gas-cylinder",
  carbon_monoxide: "mdi:molecule-co",
  lock: "mdi:lock",
  connectivity: "mdi:wifi",
  plug: "mdi:power-plug",
  switch: "mdi:toggle-switch",
  signal_strength: "mdi:signal",
  sound: "mdi:volume-high",
  problem: "mdi:alert-circle",
  timestamp: "mdi:clock-outline",
  duration: "mdi:timer-outline",
};

/** 仅做常见 hass 图标的近似映射(其余交给默认域图标兜底)。 */
const HASS_ICON_MAP: Record<string, string> = {
  "hass:lightbulb": "mdi:lightbulb",
  "hass:lightbulb-on": "mdi:lightbulb-on",
  "hass:ceiling-light": "mdi:ceiling-light",
  "hass:floor-lamp": "mdi:floor-lamp",
  "hass:lamp": "mdi:lamp",
  "hass:toggle-switch": "mdi:toggle-switch",
  "hass:toggle-switch-off": "mdi:toggle-switch-off",
  "hass:thermostat": "mdi:thermostat",
  "hass:palette": "mdi:palette",
  "hass:window-shutter": "mdi:window-shutter",
  "hass:window-shutter-open": "mdi:window-shutter-open",
  "hass:speaker": "mdi:speaker",
  "hass:television": "mdi:television",
  "hass:cctv": "mdi:cctv",
  "hass:video": "mdi:video",
  "hass:lock": "mdi:lock",
  "hass:lock-open": "mdi:lock-open",
  "hass:fan": "mdi:fan",
  "hass:script-text": "mdi:script-text",
  "hass:gesture-tap-button": "mdi:gesture-tap-button",
  "hass:facebook": "mdi:facebook",
  "hass:home": "mdi:home",
  "hass:home-assistant": "mdi:home-assistant",
};

/** 规范化外部传入的图标名:只接受 mdi:<name>;hass: 走近似表;其它返回 null。 */
export function normalizeIconRef(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value) return null;
  if (HAOS_MDI_RE.test(value)) return value;
  if (value.startsWith("hass:")) return HASS_ICON_MAP[value] ?? null;
  if (value.startsWith("mdi-")) {
    const candidate = "mdi:" + value.slice(4);
    return HAOS_MDI_RE.test(candidate) ? candidate : null;
  }
  return null;
}

export function domainDefaultIcon(entity: HaEntity): string {
  const domain = entity.domain;
  const attrs = entity.attributes || {};
  const deviceClass = typeof attrs.device_class === "string" ? attrs.device_class : "";
  if (domain === "sensor" || domain === "binary_sensor") {
    if (deviceClass && DEVICE_CLASS_ICONS[deviceClass]) {
      if (domain === "binary_sensor") {
        if (entity.state === "on" && deviceClass === "door") return "mdi:door-open";
        if (entity.state === "off" && deviceClass === "door") return "mdi:door-closed";
      }
      return DEVICE_CLASS_ICONS[deviceClass];
    }
    return DOMAIN_ICONS[domain] ?? "mdi:home";
  }
  const on = entity.state === "on";
  if (domain === "light") return on ? "mdi:lightbulb-on" : "mdi:lightbulb";
  if (domain === "switch" || domain === "input_boolean") return on ? "mdi:toggle-switch" : "mdi:toggle-switch-off";
  if (domain === "fan") return on ? "mdi:fan" : "mdi:fan-off";
  if (domain === "lock") return entity.state === "locked" ? "mdi:lock" : "mdi:lock-open";
  if (domain === "cover") {
    if (entity.state === "open") return "mdi:window-shutter-open";
    return "mdi:window-shutter";
  }
  return DOMAIN_ICONS[domain] ?? "mdi:home";
}

export interface IconOverrideContext {
  row?: HaosRowOverride | null;
  entity?: HaosEntityOverride | null;
}

/**
 * 图标优先级:卡片级覆盖(rows) > 实体级自定义(entityOverrides) >
 * HA attributes.icon(mdi 直接用 / hass 近似) > 默认域/device_class 图标。
 */
export function resolveEntityIcon(entity: HaEntity, ctx: IconOverrideContext = {}): string {
  const rowIcon = normalizeIconRef(ctx.row?.icon);
  if (rowIcon) return rowIcon;
  const entityIcon = normalizeIconRef(ctx.entity?.icon);
  if (entityIcon) return entityIcon;
  const attrIcon = normalizeIconRef(entity.attributes?.icon);
  if (attrIcon) return attrIcon;
  return domainDefaultIcon(entity);
}

/**
 * 名称优先级:卡片级覆盖 > 实体级自定义 > HA 名称(friendly_name/注册表) > entity_id。
 */
export function resolveEntityName(entity: HaEntity, ctx: IconOverrideContext = {}): string {
  const rowName = typeof ctx.row?.name === "string" ? ctx.row.name.trim() : "";
  if (rowName) return rowName;
  const entityName = typeof ctx.entity?.name === "string" ? ctx.entity.name.trim() : "";
  if (entityName) return entityName;
  const haName = typeof entity.name === "string" ? entity.name.trim() : "";
  if (haName) return haName;
  return entity.entity_id;
}

/** 实体级/卡片级覆盖里是否还存在有效字段(用于决定是否删除空对象)。 */
export function cleanOverride<T extends { name?: string; icon?: string }>(raw: T): T | null {
  const out: { name?: string; icon?: string } = {};
  if (typeof raw.name === "string" && raw.name.trim()) out.name = raw.name.trim();
  if (typeof raw.icon === "string" && HAOS_MDI_RE.test(raw.icon)) out.icon = raw.icon;
  return Object.keys(out).length ? (out as T) : null;
}
