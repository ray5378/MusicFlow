// HAOS 图标搜索辅助(纯函数,便于单测);全量 MDI 数据由 icons.ts 懒加载。
import { domainDefaultIcon } from "./iconMap";
import type { HaEntity } from "./types";

/** 在 MDI 名称列表中按英文关键词搜索:前缀命中优先,其次包含命中。 */
export function searchIconNames(names: string[], query: string, limit = 160): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const prefix: string[] = [];
  const contains: string[] = [];
  for (const n of names) {
    if (n.startsWith(q)) {
      prefix.push(n);
      if (prefix.length + contains.length >= limit * 2) break;
    } else if (n.includes(q)) {
      if (contains.length < limit) contains.push(n);
    }
  }
  prefix.sort((a, b) => a.length - b.length || a.localeCompare(b));
  return [...prefix, ...contains].slice(0, limit);
}

const DOMAIN_EXTRA_ICONS: Record<string, string[]> = {
  light: ["lightbulb", "lightbulb-on", "lightbulb-outline", "ceiling-light", "floor-lamp", "lamp", "desk-lamp", "wall-sconce", "chandelier", "led-strip", "light-switch", "brightness-6"],
  switch: ["toggle-switch", "toggle-switch-off", "power", "power-plug", "light-switch", "electric-switch"],
  fan: ["fan", "fan-off", "ceiling-fan", "air-conditioner"],
  climate: ["thermostat", "home-thermometer", "fire", "snowflake", "air-conditioner", "radiator", "water-boiler"],
  scene: ["palette", "movie-open", "party-popper", "bed", "sofa", "coffee", "weather-night", "run"],
  cover: ["window-shutter", "window-shutter-open", "window-open-variant", "window-closed-variant", "garage", "curtains", "blinds"],
  media_player: ["speaker", "television", "cast", "music", "radio", "amplifier", "speaker-wireless"],
  camera: ["video", "cctv", "webcam", "camera", "video-outline"],
  lock: ["lock", "lock-open", "door-closed-lock", "shield-lock"],
  sensor: ["eye", "gauge", "thermometer", "water-percent", "flash", "battery", "brightness-5", "molecule-co2", "motion-sensor"],
  binary_sensor: ["checkbox-marked-circle-outline", "motion-sensor", "door", "window-closed-variant", "smoke-detector", "water-alert"],
  number: ["ray-vertex", "counter", "numeric", "timer-outline"],
  input_number: ["ray-vertex", "counter", "numeric", "timer-outline"],
  select: ["format-list-bulleted", "format-list-checks", "menu-down"],
  input_select: ["format-list-bulleted", "format-list-checks", "menu-down"],
  text: ["form-textbox", "form-textarea", "pencil"],
  input_text: ["form-textbox", "form-textarea", "pencil"],
  script: ["script-text", "script", "play-circle"],
  button: ["gesture-tap-button", "gesture-tap", "button-cursor"],
  automation: ["robot", "auto-mode", "play-circle"],
  person: ["account", "account-home", "account-switch"],
  weather: ["weather-partly-cloudy", "weather-sunny", "weather-rainy", "weather-cloudy"],
};

/** 当前实体域的推荐图标(domainDefaultIcon 优先 + 同域常用);结果交给调用方按已加载图标集过滤。 */
export function recommendIconsFor(entity?: HaEntity | null, domain = ""): string[] {
  const dom = entity?.domain || domain;
  const out: string[] = [];
  const push = (name: string) => {
    const full = name.startsWith("mdi:") ? name : `mdi:${name}`;
    if (!out.includes(full)) out.push(full);
  };
  if (entity) push(domainDefaultIcon(entity));
  for (const icon of DOMAIN_EXTRA_ICONS[dom] ?? []) push(icon);
  if (!out.length) {
    for (const icon of ["home", "home-assistant", "devices", "shape", "view-dashboard", "lightbulb", "toggle-switch", "thermostat"]) push(icon);
  }
  return out;
}
