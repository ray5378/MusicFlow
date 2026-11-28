// ==================== 渲染器生命周期钩子(阶段 5.4 / V18) ====================
//
// 为什么需要它:设备启用/停用/删除此前只在核心侧做台账与队列清理,协议 provider
// 完全不知情 —— 它自己的会话、缓存、外部连接只能靠轮询猜。这里把三条设备路径
// 收敛为**唯一通知点**,插件按需实现钩子,未实现即零调用(不是空转)。
//
// 纪律:
// - 只加钩子不搬服务:startAirPlayService/stopSendspinService 仍由核心装配;
// - 未实现钩子的插件调用次数恒为 0(不存在的函数不调用,见 dispatchDeviceLifecycle);
// - 钩子异常**不阻断**设备路径:打 Error 日志(含 deviceId/钩子名)后继续;
// - 调用方用 fire-and-forget 包装(notify*),不得让异步钩子拖慢注册/停用路径。
import { getEnabledRendererPlugins } from "../pluginAccess.js";
import { manifestProtocols } from "./protocols.js";
import { createLogger } from "../../utils/logger.js";
import type { RendererPlugin } from "../../plugins/types.js";

const log = createLogger("renderer-lifecycle");

export type DeviceLifecycleHook = "onDeviceEnabled" | "onDeviceDisabled" | "removePlayer";
export type PluginLifecycleHook = "init" | "unload";

/** 声明了该协议的启用 renderer 插件(未声明 protocols 的旧插件视为可能匹配)。 */
function pluginsForProtocol(protocol: string): { id: string; impl: RendererPlugin }[] {
  const out: { id: string; impl: RendererPlugin }[] = [];
  for (const registered of getEnabledRendererPlugins()) {
    const impl = registered.impl as RendererPlugin | undefined;
    if (!impl) continue;
    const manifest = registered.manifest ?? impl.manifest;
    const declared = manifestProtocols(manifest);
    if (declared && !declared.includes(protocol)) continue;
    out.push({ id: manifest?.id ?? "unknown", impl });
  }
  return out;
}

/**
 * 向「声明该协议且实现了该钩子」的插件派发一次设备生命周期事件。
 * 返回实际调用次数(供 V18 断言:未实现 = 0,实现 = 1)。
 */
export async function dispatchDeviceLifecycle(
  hook: DeviceLifecycleHook,
  protocol: string,
  deviceId: string,
): Promise<number> {
  let calls = 0;
  for (const { id, impl } of pluginsForProtocol(protocol)) {
    const fn = impl[hook];
    if (typeof fn !== "function") continue;
    calls += 1;
    try {
      await (fn as (deviceId: string) => void | Promise<void>).call(impl, deviceId);
    } catch (e: any) {
      log.error(`${id} ${hook} failed`, { deviceId, err: e?.message || e });
    }
  }
  return calls;
}

/** 向单个插件派发 init/unload(插件装载路径调用)。返回是否实现。 */
export async function dispatchPluginLifecycle(hook: PluginLifecycleHook, impl: unknown): Promise<boolean> {
  const fn = (impl as RendererPlugin | undefined)?.[hook];
  if (typeof fn !== "function") return false;
  try {
    await (fn as () => void | Promise<void>).call(impl);
    return true;
  } catch (e: any) {
    log.error(`renderer plugin ${hook} failed`, { err: e?.message || e });
    return true;
  }
}

/** 设备路径用:不等待钩子完成,异常已在 dispatcher 内部落日志。 */
export function notifyDeviceEnabled(protocol: string, deviceId: string): void {
  void dispatchDeviceLifecycle("onDeviceEnabled", protocol, deviceId);
}

export function notifyDeviceDisabled(protocol: string, deviceId: string): void {
  void dispatchDeviceLifecycle("onDeviceDisabled", protocol, deviceId);
}

export function notifyPlayerRemoved(protocol: string, deviceId: string): void {
  void dispatchDeviceLifecycle("removePlayer", protocol, deviceId);
}
