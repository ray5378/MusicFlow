// ==================== MA 运行时生命周期（启动 / 停止 / 热重连） ====================
//
// 插件页保存配置后必须「不重启进程就生效」：
//   reloadMaRuntime() = 停组同步 → 停设备同步 → 按最新配置重新连接 → 重建组同步。
//
// 设备 sink（AirPlay / DLNA / Sendspin 三张表的写入函数）由启动装配层注入，
// 保持 ma 包不反向 import 协议实现目录（守卫 B1）。
import { createLogger } from "../../utils/logger.js";
import { isMaBackend, loadMaConfig } from "./config.js";
import { refreshMaConfig } from "./configStore.js";
import { resyncMaGroups, startMaGroupSync, stopMaGroupSync } from "./groups.js";
import { getMaClient, getMaDeviceSync, startMaDeviceSync, stopMaDeviceSync } from "./runtime.js";
import type { MaDeviceSinks } from "./devices.js";
import type { MaConfig } from "./types.js";

const log = createLogger("MA-Lifecycle");

export interface MaRuntimeHooks {
  /** 运行时启动成功（boot 或热重连）。用于重新发布 dependence mDNS 等。 */
  onStarted?(cfg: MaConfig): void;
  /** 运行时停止（配置改 off / 清空 / 热重连前）。 */
  onStopped?(): void;
}

let sinks: MaDeviceSinks | null = null;
let hooks: MaRuntimeHooks = {};
let reloading: Promise<boolean> | null = null;

/** 启动装配层注册设备 sink（只需注册一次，热重连复用）。 */
export function setMaDeviceSinks(next: MaDeviceSinks): void {
  sinks = next;
}

/** 启动装配层注册启动/停止旁路（如 sendspin mDNS 广告）。 */
export function setMaRuntimeHooks(next: MaRuntimeHooks): void {
  hooks = next;
}

/** 按当前（已刷新的）配置启动 MA 运行时。未配置返回 false，不报错。 */
export async function startMaRuntime(): Promise<boolean> {
  refreshMaConfig();
  if (!isMaBackend()) return false;
  if (!sinks) {
    log.warn("MA 已配置但未注册设备 sink，跳过启动");
    return false;
  }
  const enabled = await startMaDeviceSync(sinks);
  if (!enabled) return false;
  // 每次连接就绪（首连 + 断线自动重连）都刷新设备台账并重新注入全部 MF 组：
  // MA 容器重建/数据丢失后 sync_group 会消失、universal id 全部重生成，
  // 必须在新连接上跑一遍对账，否则 `ma.group.*` 里残留的旧 id 会让组播永久失败。
  // （ensureMaGroupPlayer 内部另有一次存在性校验做兜底，见 groups.ts）
  getMaClient()?.onConnect(() => {
    void getMaDeviceSync()
      ?.syncNow()
      .catch(() => {})
      .finally(() => resyncMaGroups(0));
  });
  startMaGroupSync();
  const cfg = loadMaConfig();
  hooks.onStarted?.(cfg);
  log.info("MA 运行时已启动", { url: cfg.url, control: cfg.control });
  return true;
}

/** 停止 MA 运行时（组同步 → 设备同步 → 旁路）。 */
async function stopInternal(): Promise<void> {
  stopMaGroupSync();
  await stopMaDeviceSync();
}

export async function stopMaRuntime(): Promise<void> {
  await stopInternal();
  hooks.onStopped?.();
}

/** 按最新配置热重连；并发保存共享同一次重连。 */
export async function reloadMaRuntime(): Promise<boolean> {
  if (reloading) return reloading;
  reloading = (async () => {
    // 热重连不清旁路广告：onStarted 会用新配置重新发布，避免客户端看到 mDNS 闪断。
    await stopInternal();
    return startMaRuntime();
  })().finally(() => {
    reloading = null;
  });
  return reloading;
}
