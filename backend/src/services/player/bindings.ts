// ==================== 设备 ↔ 协议绑定解析（阶段 5.5） ====================
//
// 一台设备可能有多个出口协议（如某音箱同时支持 AirPlay 与 DLNA）。本模块把
// 「设备档案 → 一组 bindings」这件事收敛为**唯一解析点**，QueueController 不再
// 各自写死协议常量。
//
// 纪律（对齐 docs/renderer-plugin-migration-plan.md §13.3 5.5 / §0.2）：
// - 默认行为逐项等价：开关关闭（缺省）时只走「现有协议派生单条 priority=100」，
//   不读任何覆盖、不额外调插件、不新增日志，调用次数与改动前完全一致；
// - 开关 `MF_RENDERER_MULTI_BINDING=1` 才启用覆盖与回退；
// - 解析顺序 = 可用性 → priority（数值小者优先，稳定排序保留声明顺序）→
//   插件注册顺序（由 createRendererPlayer 内部保证）；
// - 「可用性」用同步工厂返回值判定：插件 createPlayer 返回 null = 该协议/该设备
//   不可用（三内置插件都以自身设备表做归属校验）。禁止为了探活引入 await。
import { createRendererPlayer, getEnabledRendererPlugins } from "../pluginAccess.js";
import { getSetting } from "../settings.js";
import { createLogger } from "../../utils/logger.js";
import { manifestProtocols } from "./protocols.js";
import type { RendererPlugin } from "../../plugins/types.js";
import type { ProtocolPlayer } from "./types.js";

const log = createLogger("renderer-resolve");

/** 绑定项：某个协议出口。缺省 priority=100（数值越小越优先）。 */
export interface DeviceBinding {
  /** 协议标识（开放字符串，插件在 manifest.protocols 自述归属）。 */
  protocol: string;
  /** 优先级，缺省 100；数值小者先试。 */
  priority?: number;
  /** 该协议下的设备 id；缺省 = 注册键（逻辑设备 id）。 */
  deviceId?: string;
  /** 协议私有参数（本阶段仅透传存储，不解释）。 */
  options?: Record<string, unknown>;
}

export interface ResolvedRenderer {
  /** 插件新建的播放器实例（每次调用新建，不缓存）。 */
  player: ProtocolPlayer;
  /** 命中的绑定项。 */
  binding: DeviceBinding;
  /** 实际协议（= binding.protocol）。 */
  protocol: string;
}

export const DEFAULT_BINDING_PRIORITY = 100;

/** 覆盖存储的 settings 键前缀（写入口随 5.7 设备级配置提供；当前可手工配置）。 */
export const BINDING_SETTING_PREFIX = "renderer.bindings.";

/** 多绑定开关：缺省关闭（0），验完再翻 1（§13.3 5.5 回滚开关）。 */
export function multiBindingEnabled(): boolean {
  return process.env.MF_RENDERER_MULTI_BINDING === "1";
}

/** 归一化绑定数组：丢弃非法项、按协议去重、priority 升序（稳定排序）。 */
export function normalizeBindings(raw: unknown): DeviceBinding[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: DeviceBinding[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const src = item as Record<string, unknown>;
    const protocol = typeof src.protocol === "string" ? src.protocol.trim() : "";
    if (!protocol || seen.has(protocol)) continue;
    seen.add(protocol);
    const n = Number(src.priority);
    const binding: DeviceBinding = {
      protocol,
      priority: Number.isFinite(n) ? n : DEFAULT_BINDING_PRIORITY,
    };
    if (typeof src.deviceId === "string" && src.deviceId.trim()) binding.deviceId = src.deviceId.trim();
    if (src.options && typeof src.options === "object") binding.options = src.options as Record<string, unknown>;
    out.push(binding);
  }
  return out.sort((a, b) => (a.priority ?? DEFAULT_BINDING_PRIORITY) - (b.priority ?? DEFAULT_BINDING_PRIORITY));
}

/** 现有协议派生单条绑定（等价于改动前的行为）。 */
export function defaultBindings(protocol: string): DeviceBinding[] {
  return [{ protocol, priority: DEFAULT_BINDING_PRIORITY }];
}

/** 读设备绑定覆盖；无覆盖/坏 JSON/空数组一律返回 null。 */
export function readBindingsOverride(deviceId: string): DeviceBinding[] | null {
  try {
    const raw = getSetting(BINDING_SETTING_PREFIX + deviceId, "");
    if (!raw) return null;
    const list = normalizeBindings(JSON.parse(raw));
    return list.length ? list : null;
  } catch {
    return null;
  }
}

/**
 * 设备最终生效的绑定（已排序）。
 * - 开关关闭：恒为 `[{protocol, priority:100}]`（零覆盖、零额外调用）；
 * - 开关打开：有覆盖用覆盖，否则回落单条。
 */
export function resolveDeviceBindings(deviceId: string, protocol: string): DeviceBinding[] {
  if (!multiBindingEnabled()) return defaultBindings(protocol);
  return readBindingsOverride(deviceId) ?? defaultBindings(protocol);
}

/**
 * 按绑定顺序向插件要播放器：首个非 null 命中即返回。
 *
 * 与 `createRendererPlayer` 的差异只有两点：候选协议来自绑定（可多条）+
 * 命中回退时落一条 `renderer resolve` 日志。开关关闭时等价于单条默认绑定。
 */
export function resolveRendererForDevice(deviceId: string, protocol: string): ResolvedRenderer | null {
  const bindings = resolveDeviceBindings(deviceId, protocol);
  for (const binding of bindings) {
    const player = createRendererPlayer(binding.protocol, binding.deviceId ?? deviceId);
    if (!player) continue;
    if (multiBindingEnabled()) {
      const fallback = binding.protocol !== protocol;
      const line =
        `renderer resolve deviceId=${deviceId} protocol=${binding.protocol} ` +
        `requested=${protocol} binding=${binding.priority ?? DEFAULT_BINDING_PRIORITY}` +
        (fallback ? " fallback=1" : "");
      if (fallback) log.info(line);
      else log.debug(line);
    }
    return { player, binding, protocol: binding.protocol };
  }
  return null;
}

// ==================== 阶段 5.5d/5.5e:结构化解析错误 ====================
//
// 纪律:错误对象只增字段,不替换既有 null/异常语义。
// - `resolveRendererForDevice` 保持原样(兼容既有调用与单测);
// - 需要 machine code 的调用点改用 `resolveRendererDetailed`;
// - 日志节流:同一设备+同一错误码 30s 内只 warn 一次(解析失败可能每拍发生)。

export type RendererResolveErrorCode =
  | "NO_BINDING"
  | "OFFLINE"
  | "PLUGIN_NOT_LOADED"
  | "UNSUPPORTED_PROTOCOL"
  | "PLUGIN_ERROR";

export interface RendererResolveError {
  /** 稳定机器码(API/日志同源)。 */
  code: RendererResolveErrorCode;
  /** 重试是否有意义(离线/插件异常可重试;未加载/不支持协议不可)。 */
  retryable: boolean;
  deviceId: string;
  protocol: string;
  /** 最近一次尝试的插件 id(能定位到 provider 时)。 */
  pluginId?: string;
  /** 可读细节(不用于前端分支)。 */
  message: string;
}

export type RendererResolveOutcome =
  | { ok: true; resolved: ResolvedRenderer }
  | { ok: false; error: RendererResolveError };

const RESOLVE_RETRYABLE: Record<RendererResolveErrorCode, boolean> = {
  NO_BINDING: false,
  OFFLINE: true,
  PLUGIN_NOT_LOADED: false,
  UNSUPPORTED_PROTOCOL: false,
  PLUGIN_ERROR: true,
};

const resolveWarnAt = new Map<string, number>();
const RESOLVE_WARN_INTERVAL_MS = 30_000;

function warnResolve(error: RendererResolveError): void {
  const key = `${error.protocol}\u0000${error.deviceId}\u0000${error.code}`;
  const now = Date.now();
  const last = resolveWarnAt.get(key) ?? 0;
  if (now - last < RESOLVE_WARN_INTERVAL_MS) return;
  resolveWarnAt.set(key, now);
  log.warn(
    `renderer resolve deviceId=${error.deviceId} protocol=${error.protocol} ` +
      `code=${error.code} retryable=${error.retryable}` +
      (error.pluginId ? ` plugin=${error.pluginId}` : "") +
      ` detail=${error.message}`,
  );
}

/**
 * 按绑定顺序解析播放器,失败时返回结构化错误码(5.5d)。
 *
 * 与 `resolveRendererForDevice` 的差异:
 * - 插件抛错**不再向外冒泡**,而是收编为 `PLUGIN_ERROR`(打 Error 日志 + 入参);
 * - 失败落一条节流 warn,附 `code`(5.5e 真机可定位日志);
 * - 成功日志带 `code=OK` 与耗时,便于对比改动前后。
 */
export function resolveRendererDetailed(deviceId: string, protocol: string): RendererResolveOutcome {
  const started = Date.now();
  const bindings = resolveDeviceBindings(deviceId, protocol);
  // 插件清单只用于「协议是否有人声明」与日志定位;**取播放器始终走 createRendererPlayer**
  // (门面才是归属判定的唯一真源)。单测会整体 mock pluginAccess,此时清单函数可能不存在。
  const plugins =
    typeof getEnabledRendererPlugins === "function"
      ? getEnabledRendererPlugins().map((registered) => {
          const impl = registered.impl as RendererPlugin | undefined;
          return {
            id: registered.manifest?.id ?? "unknown",
            declared: manifestProtocols(registered.manifest ?? impl?.manifest),
          };
        })
      : [];
  if (!bindings.length) {
    const error: RendererResolveError = {
      code: "NO_BINDING",
      retryable: RESOLVE_RETRYABLE.NO_BINDING,
      deviceId,
      protocol,
      message: "empty binding list",
    };
    warnResolve(error);
    return { ok: false, error };
  }

  let code: RendererResolveErrorCode = "OFFLINE";
  let pluginId: string | undefined;
  let message = `no renderer player for ${protocol}:${deviceId}`;

  for (const binding of bindings) {
    const declaredBy = plugins.find((p) => !p.declared || p.declared.includes(binding.protocol));
    if (plugins.length > 0 && !declaredBy) {
      code = "UNSUPPORTED_PROTOCOL";
      message = `no enabled renderer declares protocol ${binding.protocol}`;
      continue;
    }
    try {
      const player = createRendererPlayer(binding.protocol, binding.deviceId ?? deviceId);
      if (!player) {
        code = plugins.length ? "OFFLINE" : "PLUGIN_NOT_LOADED";
        pluginId = declaredBy?.id;
        message = declaredBy
          ? `plugin ${declaredBy.id} returned null`
          : `no enabled renderer plugin for protocol ${binding.protocol}`;
        continue;
      }
      const fallback = binding.protocol !== protocol;
      const line =
        `renderer resolve deviceId=${deviceId} protocol=${binding.protocol} ` +
        `requested=${protocol}` +
        (declaredBy ? ` plugin=${declaredBy.id}` : "") +
        ` binding=${binding.priority ?? DEFAULT_BINDING_PRIORITY} code=OK ms=${Date.now() - started}` +
        (fallback ? " fallback=1" : "");
      if (fallback || multiBindingEnabled()) log.info(line);
      else log.debug(line);
      return { ok: true, resolved: { player, binding, protocol: binding.protocol } };
    } catch (e: any) {
      code = "PLUGIN_ERROR";
      pluginId = declaredBy?.id;
      message = String(e?.message || e);
      // 不吞异常:原文入日志(含设备/协议/插件),同时把 code 交给调用方。
      log.error(
        `renderer resolve deviceId=${deviceId} protocol=${binding.protocol} ` +
          `plugin=${declaredBy?.id ?? "unknown"} code=PLUGIN_ERROR`,
        { err: e?.message || e },
      );
    }
  }

  const error: RendererResolveError = {
    code,
    retryable: RESOLVE_RETRYABLE[code],
    deviceId,
    protocol,
    ...(pluginId ? { pluginId } : {}),
    message,
  };
  warnResolve(error);
  return { ok: false, error };
}

/** 把结构化解析错误转成可抛异常(组播成员加入等「不可静默」路径使用)。 */
export function rendererResolveThrow(error: RendererResolveError): Error {
  return Object.assign(
    new Error(
      `renderer resolve failed: code=${error.code} protocol=${error.protocol} deviceId=${error.deviceId}` +
        (error.pluginId ? ` plugin=${error.pluginId}` : "") +
        `: ${error.message}`,
    ),
    {
      code: error.code,
      retryable: error.retryable,
      protocol: error.protocol,
      deviceId: error.deviceId,
      ...(error.pluginId ? { pluginId: error.pluginId } : {}),
    },
  );
}
