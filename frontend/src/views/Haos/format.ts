// HAOS 实体显示格式化(纯函数,翻译函数由调用方注入以便单测)。
import type { HaEntity } from "./types";

export type HaosTranslate = (key: string, params?: Record<string, unknown>) => string;

const SIMPLE_ON_OFF_DOMAINS = new Set([
  "switch",
  "input_boolean",
  "automation",
  "fan",
  "humidifier",
  "siren",
  "remote",
  "group",
  "light",
]);

/**
 * 仅 `unavailable` 视为不可用(灰显/禁用控件)。
 * `unknown` 只是状态未知(如 button.* 域的正常状态),实体仍可操作,不能因此禁用按钮/开关。
 */
export function isEntityUnavailable(entity: HaEntity): boolean {
  return entity.state === "unavailable";
}

export function isEntityActive(entity: HaEntity): boolean {
  const s = entity.state;
  return s === "on" || s === "open" || s === "playing" || s === "locked";
}

/** 状态着色语义:on(高亮/琥珀) / off(灰) / unavailable(灰显) / 传感器按 device_class。 */
export function stateTone(entity: HaEntity): string {
  if (isEntityUnavailable(entity)) return "unavailable";
  if (entity.state === "unknown") return "neutral";
  if (entity.domain === "sensor" || entity.domain === "binary_sensor") {
    const dc = typeof entity.attributes?.device_class === "string" ? entity.attributes.device_class : "";
    if (dc === "temperature") return "temperature";
    if (dc === "humidity") return "humidity";
    if (dc === "battery") return "battery";
    if (dc === "illuminance") return "illuminance";
    if (entity.domain === "binary_sensor") return entity.state === "on" ? "on" : "off";
    return "sensor";
  }
  if (entity.domain === "cover") {
    return entity.state === "open" || entity.state === "opening" ? "on" : "off";
  }
  if (entity.domain === "lock") return entity.state === "locked" ? "on" : "off";
  if (SIMPLE_ON_OFF_DOMAINS.has(entity.domain)) return entity.state === "on" ? "on" : "off";
  if (entity.domain === "media_player") {
    return entity.state === "playing" ? "on" : entity.state === "off" || entity.state === "standby" ? "off" : "neutral";
  }
  return "neutral";
}

function localizeMappedState(state: string, map: Record<string, string>, t: HaosTranslate): string {
  const key = map[state];
  return key ? t(key) : state;
}

const COVER_STATE_KEYS: Record<string, string> = {
  open: "haos.state.open",
  closed: "haos.state.closed",
  opening: "haos.state.opening",
  closing: "haos.state.closing",
};

const MEDIA_STATE_KEYS: Record<string, string> = {
  playing: "haos.state.playing",
  paused: "haos.state.paused",
  idle: "haos.state.idle",
  off: "haos.state.off",
  standby: "haos.state.standby",
  buffering: "haos.state.buffering",
  on: "haos.state.on",
};

/** 实体主状态文本(不可用/未知 → 本地化提示;数值型带单位)。 */
export function formatStateText(entity: HaEntity, t: HaosTranslate): string {
  if (entity.state === "unavailable") return t("haos.state.unavailable");
  if (entity.state === "unknown") return t("haos.state.unknown");
  const attrs = entity.attributes || {};
  const unit = typeof attrs.unit_of_measurement === "string" ? attrs.unit_of_measurement : "";

  switch (entity.domain) {
    case "sensor":
      return unit ? `${entity.state} ${unit}` : entity.state;
    case "number":
    case "input_number":
      return unit ? `${entity.state} ${unit}` : entity.state;
    case "binary_sensor": {
      const dc = typeof attrs.device_class === "string" ? attrs.device_class : "";
      if (dc === "door" || dc === "window" || dc === "garage_door" || dc === "opening") {
        return entity.state === "on" ? t("haos.state.open") : t("haos.state.closed");
      }
      if (dc === "motion" || dc === "occupancy" || dc === "presence") {
        return entity.state === "on" ? t("haos.state.detected") : t("haos.state.clear");
      }
      if (dc === "moisture") {
        return entity.state === "on" ? t("haos.state.wet") : t("haos.state.dry");
      }
      return entity.state === "on" ? t("haos.state.on") : t("haos.state.off");
    }
    case "light":
    case "switch":
    case "input_boolean":
    case "fan":
    case "humidifier":
    case "siren":
    case "remote":
    case "group":
    case "automation":
    case "script":
      return entity.state === "on" ? t("haos.state.on") : t("haos.state.off");
    case "cover":
      return localizeMappedState(entity.state, COVER_STATE_KEYS, t);
    case "lock":
      if (entity.state === "locked") return t("haos.state.locked");
      if (entity.state === "unlocked") return t("haos.state.unlocked");
      return entity.state;
    case "media_player":
      return localizeMappedState(entity.state, MEDIA_STATE_KEYS, t);
    case "climate":
      if (typeof attrs.current_temperature === "number") {
        const value = `${attrs.current_temperature}${unit ? " " + unit : ""}`;
        return t("haos.control.currentTemp", { value });
      }
      return entity.state;
    case "scene":
    case "button":
    case "input_button":
      return "—";
    case "person":
    case "device_tracker":
      return entity.state === "home" ? t("haos.state.home") : entity.state === "not_home" ? t("haos.state.away") : entity.state;
    default:
      if (entity.state === "on") return t("haos.state.on");
      if (entity.state === "off") return t("haos.state.off");
      return entity.state;
  }
}

/** 媒体播放器副标题(媒体标题/艺术家,没有则空串)。 */
export function formatMediaTitle(entity: HaEntity): string {
  const attrs = entity.attributes || {};
  const title = typeof attrs.media_title === "string" ? attrs.media_title : "";
  const artist = typeof attrs.media_artist === "string" ? attrs.media_artist : "";
  if (title && artist) return `${title} · ${artist}`;
  return title || artist || "";
}
