// ==================== 运行监控配置门面(core-monitor 内置插件配置) ====================
// 配置真源 = plugins 表 core-monitor 行的 config(JSON),插件管理页由 configSchema
// 自动渲染;每轮巡检读取一次,保存后下一轮自动生效。单字段坏值/越界只回退该字段。
import { getPluginConfig } from "../../plugins/registry.js";
import { MONITOR_PLUGIN_ID } from "../plugin/core/monitor.js";

export interface MonitorConfig {
  enabled: boolean;
  intervalSec: number;
  mediaIntervalSec: number;
  pluginTimeoutSec: number;
  probeTimeoutSec: number;
  failThreshold: number;
  recoverThreshold: number;
  cooldownSec: number;
  maxAlerts: number;
  monitorDevices: boolean;
  monitorSourcePlugins: boolean;
  monitorMediaSources: boolean;
  monitorMaBackend: boolean;
  monitorCredentials: boolean;
  monitorHaos: boolean;
}

interface NumSpec { min: number; max: number; def: number }

export const MONITOR_NUM_SPECS: Record<string, NumSpec> = {
  intervalSec: { min: 15, max: 600, def: 60 },
  mediaIntervalSec: { min: 60, max: 3600, def: 300 },
  pluginTimeoutSec: { min: 3, max: 60, def: 15 },
  probeTimeoutSec: { min: 2, max: 30, def: 5 },
  failThreshold: { min: 1, max: 10, def: 2 },
  recoverThreshold: { min: 1, max: 10, def: 2 },
  cooldownSec: { min: 0, max: 86400, def: 300 },
  maxAlerts: { min: 1, max: 999999, def: 5 },
};

const BOOL_DEFAULTS: Record<string, boolean> = {
  enabled: true,
  monitorDevices: true,
  monitorSourcePlugins: true,
  monitorMediaSources: true,
  monitorMaBackend: true,
  monitorCredentials: true,
  monitorHaos: true,
};

function readBool(raw: unknown, def: boolean): boolean {
  if (raw === undefined || raw === null || raw === "") return def;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw !== 0;
  if (typeof raw === "string") return ["1", "true", "on", "yes"].includes(raw.trim().toLowerCase());
  return def;
}

function readNum(key: string, raw: unknown): number {
  const spec = MONITOR_NUM_SPECS[key];
  const n = Number(raw);
  if (raw === undefined || raw === null || raw === "" || !Number.isFinite(n)) return spec.def;
  return Math.min(spec.max, Math.max(spec.min, Math.round(n)));
}

export function getMonitorConfig(): MonitorConfig {
  let saved: Record<string, unknown> = {};
  const cfg = getPluginConfig(MONITOR_PLUGIN_ID);
  if (cfg && typeof cfg === "object" && !Array.isArray(cfg)) saved = cfg;
  const out: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(MONITOR_NUM_SPECS)) {
    out[key] = readNum(key, saved[key]);
  }
  for (const [key, def] of Object.entries(BOOL_DEFAULTS)) {
    out[key] = readBool(saved[key], def);
  }
  return out as unknown as MonitorConfig;
}

/** 默认配置(测试/无插件行时的纯值来源)。 */
export function defaultMonitorConfig(): MonitorConfig {
  const out: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(MONITOR_NUM_SPECS)) out[key] = spec.def;
  for (const [key, def] of Object.entries(BOOL_DEFAULTS)) out[key] = def;
  return out as unknown as MonitorConfig;
}
