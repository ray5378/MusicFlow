// ==================== 设备级配置(阶段 5.7 / V21) ====================
//
// 契约:
//   RendererPlugin.getDeviceConfigSchema(protocol) → ConfigField[] | null
//   RendererPlugin.onConfigChanged(deviceId, config)
//
// 纪律:
// - 未实现 = 不支持:GET 返回 supported:false、schema:[]，前端零新增字段(5.7a);
// - 先校验、再调用插件、最后写库:任何一步失败都**不写库**(5.7c);
// - 存储复用 settings 表(键 `renderer.deviceConfig.<deviceId>`)，本阶段不建表;
// - 插件没有声明 onConfigChanged 也能保存(纯存储型配置,插件下次读取时生效)。
import { getSetting, setSetting } from "../settings.js";
import { findRendererPlugin, getRendererDeviceConfigSchema } from "../pluginAccess.js";
import type { ConfigField, RendererPlugin } from "../../plugins/types.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("renderer-config");

export const DEVICE_CONFIG_SETTING_PREFIX = "renderer.deviceConfig.";

export type DeviceConfigErrorCode = "INVALID_DEVICE_CONFIG" | "UNSUPPORTED_DEVICE_CONFIG";

export interface DeviceConfigError {
  code: DeviceConfigErrorCode;
  /** 出错字段(整体形状错误时缺省)。 */
  field?: string;
  message: string;
}

export type DeviceConfigSaveResult =
  | { ok: true; config: Record<string, unknown> }
  | { ok: false; error: DeviceConfigError };

/** 插件声明的设备配置 schema;未实现/空数组 → null。 */
export function deviceConfigSchema(protocol: string): ConfigField[] | null {
  return getRendererDeviceConfigSchema(protocol);
}

/** 读已落库配置(坏 JSON/缺失 → 空对象)。 */
export function readDeviceConfig(deviceId: string): Record<string, unknown> {
  try {
    const raw = getSetting(DEVICE_CONFIG_SETTING_PREFIX + deviceId, "");
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

function invalid(field: string | undefined, message: string): { ok: false; error: DeviceConfigError } {
  return {
    ok: false,
    error: { code: "INVALID_DEVICE_CONFIG", ...(field ? { field } : {}), message },
  };
}

function optionValues(field: ConfigField): string[] {
  return (field.options ?? []).map((o) => String(o.value));
}

/**
 * 按 schema 校验并归一化输入(只保留 schema 声明的键;未知键忽略)。
 * 校验口径刻意保守:类型不符/必填缺失/选项越界一律报错,不做静默强转。
 */
export function validateDeviceConfig(
  schema: ConfigField[],
  input: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: DeviceConfigError } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return invalid(undefined, "config must be an object");
  }
  const src = input as Record<string, unknown>;
  const value: Record<string, unknown> = {};
  for (const field of schema) {
    if (field.type === "action") continue; // 动作按钮不落库
    const raw = src[field.key];
    if (raw === undefined || raw === null) {
      if (field.required) return invalid(field.key, `${field.key} is required`);
      continue;
    }
    switch (field.type) {
      case "switch": {
        if (typeof raw !== "boolean") return invalid(field.key, `${field.key} must be a boolean`);
        value[field.key] = raw;
        break;
      }
      case "number": {
        if (typeof raw !== "number" || !Number.isFinite(raw)) {
          return invalid(field.key, `${field.key} must be a number`);
        }
        value[field.key] = raw;
        break;
      }
      case "select":
      case "radio": {
        if (typeof raw !== "string") return invalid(field.key, `${field.key} must be a string`);
        const options = optionValues(field);
        if (options.length && !options.includes(raw)) {
          return invalid(field.key, `${field.key} must be one of: ${options.join(", ")}`);
        }
        value[field.key] = raw;
        break;
      }
      case "multiselect": {
        if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) {
          return invalid(field.key, `${field.key} must be a string array`);
        }
        const options = optionValues(field);
        if (options.length && (raw as string[]).some((v) => !options.includes(v))) {
          return invalid(field.key, `${field.key} contains an unsupported option`);
        }
        value[field.key] = raw;
        break;
      }
      case "text-list": {
        if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) {
          return invalid(field.key, `${field.key} must be a string array`);
        }
        value[field.key] = raw;
        break;
      }
      case "text":
      case "url": {
        if (typeof raw !== "string") return invalid(field.key, `${field.key} must be a string`);
        value[field.key] = raw;
        break;
      }
      // playlist-multi / candidate-list 等复杂结构由插件自己解释,核心只透传。
      default: {
        value[field.key] = raw;
      }
    }
  }
  return { ok: true, value };
}

/**
 * 保存设备配置:校验 → 插件即时生效 → 落库。
 * 插件的 `onConfigChanged` 抛错视为「应用失败」,不写库(避免 UI 显示已保存但设备没生效)。
 */
export async function saveDeviceConfig(
  protocol: string,
  deviceId: string,
  input: unknown,
): Promise<DeviceConfigSaveResult> {
  const schema = deviceConfigSchema(protocol);
  if (!schema) {
    return {
      ok: false,
      error: {
        code: "UNSUPPORTED_DEVICE_CONFIG",
        message: `renderer plugin for protocol ${protocol} does not support device config`,
      },
    };
  }
  const checked = validateDeviceConfig(schema, input);
  if (!checked.ok) return checked;

  const merged = { ...readDeviceConfig(deviceId), ...checked.value };
  const found = findRendererPlugin(protocol);
  const impl = found?.impl as RendererPlugin | undefined;
  if (impl && typeof impl.onConfigChanged === "function") {
    try {
      await impl.onConfigChanged(deviceId, merged);
    } catch (e: any) {
      log.error(`onConfigChanged failed protocol=${protocol} deviceId=${deviceId}`, {
        pluginId: found?.manifest?.id,
        err: e?.message || e,
      });
      return invalid(undefined, `plugin failed to apply config: ${String(e?.message || e)}`);
    }
  }
  setSetting(DEVICE_CONFIG_SETTING_PREFIX + deviceId, JSON.stringify(merged));
  log.info(`device config saved protocol=${protocol} deviceId=${deviceId} fields=${checked.value && Object.keys(checked.value).length}`);
  return { ok: true, config: merged };
}
