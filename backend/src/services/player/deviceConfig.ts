// ==================== 设备级配置(阶段 5.7) ====================
//
// 契约(前后端唯一口径):
//   RendererPlugin.getDeviceConfigSchema(protocol, deviceId) → DeviceConfigField[]
//   RendererPlugin.onConfigChanged(deviceId, config)
//
// 纪律:
// - 未声明 = 不支持:GET 返回 supported:false、schema:[]，前端零新增字段;
// - 先按 schema 校验,再调插件,最后写库;校验失败既不写库也不调钩子;
// - 存储复用 settings 表(键 `renderer.deviceConfig.<deviceId>`)，本阶段不建表;
// - 钩子异常只告警,不阻断保存(配置仍落库,下次插件读取时生效)。
import { getSetting, setSetting } from "../settings.js";
import { findRendererPlugin, getRendererDeviceConfigSchema } from "../pluginAccess.js";
import type { DeviceConfigField, RendererPlugin } from "../../plugins/types.js";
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

export interface DeviceConfigView {
  supported: boolean;
  schema: DeviceConfigField[];
  config: Record<string, unknown>;
}

/** 插件声明的设备配置 schema;未实现 → null(不支持)。 */
export function deviceConfigSchema(protocol: string, deviceId: string): DeviceConfigField[] | null {
  return getRendererDeviceConfigSchema(protocol, deviceId);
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

/** GET 端点视图:不支持时恒为空 schema/空配置(HTTP 200)。 */
export function deviceConfigView(protocol: string, deviceId: string): DeviceConfigView {
  const schema = deviceConfigSchema(protocol, deviceId);
  if (!schema) return { supported: false, schema: [], config: {} };
  return { supported: true, schema, config: readDeviceConfig(deviceId) };
}

function invalid(field: string | undefined, message: string): { ok: false; error: DeviceConfigError } {
  return {
    ok: false,
    error: { code: "INVALID_DEVICE_CONFIG", ...(field ? { field } : {}), message },
  };
}

function optionValues(field: DeviceConfigField): string[] {
  return (field.options ?? []).map((o) => String(o.value));
}

/**
 * 按 schema 校验并归一化输入(只保留 schema 声明的键;未知键忽略)。
 * 口径保守:类型不符/必填缺失/选项越界/数值越界一律报错,不做静默强转。
 */
export function validateDeviceConfig(
  schema: DeviceConfigField[],
  input: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: DeviceConfigError } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return invalid(undefined, "config must be an object");
  }
  const src = input as Record<string, unknown>;
  const value: Record<string, unknown> = {};
  for (const field of schema) {
    const raw = src[field.key];
    if (raw === undefined || raw === null) {
      if (field.required) return invalid(field.key, `${field.key} is required`);
      continue;
    }
    switch (field.type) {
      case "boolean": {
        if (typeof raw !== "boolean") return invalid(field.key, `${field.key} must be a boolean`);
        value[field.key] = raw;
        break;
      }
      case "number": {
        if (typeof raw !== "number" || !Number.isFinite(raw)) {
          return invalid(field.key, `${field.key} must be a number`);
        }
        if (typeof field.min === "number" && raw < field.min) {
          return invalid(field.key, `${field.key} must be >= ${field.min}`);
        }
        if (typeof field.max === "number" && raw > field.max) {
          return invalid(field.key, `${field.key} must be <= ${field.max}`);
        }
        value[field.key] = raw;
        break;
      }
      case "select": {
        if (typeof raw !== "string") return invalid(field.key, `${field.key} must be a string`);
        const options = optionValues(field);
        if (options.length && !options.includes(raw)) {
          return invalid(field.key, `${field.key} must be one of: ${options.join(", ")}`);
        }
        value[field.key] = raw;
        break;
      }
      case "string": {
        if (typeof raw !== "string") return invalid(field.key, `${field.key} must be a string`);
        value[field.key] = raw;
        break;
      }
      default: {
        // 未来新增类型的 schema 不应让旧核心崩溃:未知类型按「原样透传」处理。
        value[field.key] = raw;
      }
    }
  }
  return { ok: true, value };
}

/**
 * 保存设备配置:校验 → 插件即时生效 → 落库。
 * 校验失败不写库、不调钩子;钩子抛错只告警,不阻断写入。
 */
export async function saveDeviceConfig(
  protocol: string,
  deviceId: string,
  input: unknown,
): Promise<DeviceConfigSaveResult> {
  const schema = deviceConfigSchema(protocol, deviceId);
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
      log.warn(`onConfigChanged failed protocol=${protocol} deviceId=${deviceId}`, {
        pluginId: found?.manifest?.id,
        err: e?.message || e,
      });
    }
  }
  setSetting(DEVICE_CONFIG_SETTING_PREFIX + deviceId, JSON.stringify(merged));
  log.info(`device config saved protocol=${protocol} deviceId=${deviceId} fields=${Object.keys(checked.value).length}`);
  return { ok: true, config: merged };
}
