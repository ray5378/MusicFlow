// ==================== MA 设备同步的运行时装配 ====================
//
// 只负责 MA 客户端 + 同步器的生命周期；三张设备表的具体写入函数由调用方注入
// （启动装配层 index.ts）—— 核心服务不得直接 import 协议实现目录
// （守卫 B1，见 docs/renderer-plugin-migration-plan.md §4.2b）。
//
// 只受 `MF_TRANSPORT_BACKEND=ma` 控制；`MF_MA_CONTROL=off` 时完全不构造。
import { createLogger } from "../../utils/logger.js";
import { MaApiClient } from "./client.js";
import { isMaBackend, loadMaConfig } from "./config.js";
import { MaDeviceSync, type MaDeviceSinks } from "./devices.js";

const log = createLogger("MA");

let client: MaApiClient | null = null;
let sync: MaDeviceSync | null = null;

/** MA 模式是否启用设备同步（backend=ma 且 control≠off）。 */
export function isMaDeviceSyncEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isMaBackend(env) && loadMaConfig(env).control !== "off";
}

/** 启动 MA 设备同步。`on` 模式下首次连接失败会抛出（MA 是硬依赖）；
 *  `observe` 模式只记日志，由客户端重连 + 60s 周期同步兜底。
 *
 *  `sinks` 由启动装配层提供（AirPlay/DLNA/Sendspin 三张表的写入函数）。 */
export async function startMaDeviceSync(
  sinks: MaDeviceSinks,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (!isMaDeviceSyncEnabled(env)) return false;
  if (sync) return true;

  const cfg = loadMaConfig(env);
  const api = new MaApiClient(cfg);
  const deviceSync = new MaDeviceSync(api, cfg, sinks);

  // 先对外暴露实例再启动：`start()` 的首轮同步会立刻回调 sinks，而 sink 里
  // 需要 `getMaDeviceSync()` 读设备台账做归属校验（如 Sendspin 播放器注册）。
  // 若先 await 再赋值，首轮 sink 看到的是 null → 全部按「离线」跳过，
  // 且签名已记住不会重试（2026-12-08 真机：单机 Sendspin 未注册）。
  client = api;
  sync = deviceSync;
  try {
    await deviceSync.start();
  } catch (err) {
    deviceSync.stop();
    await api.close().catch(() => {});
    client = null;
    sync = null;
    log.error("MA 设备同步启动失败", {
      err: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
  log.info("MA 设备同步已启动", { url: cfg.url, control: cfg.control });
  return true;
}

/** 供 T3/T4 复用的 MA 客户端（未启用 MA 时为 null）。 */
export function getMaClient(): MaApiClient | null {
  return client;
}

/** 供播放器工厂把旧栈设备 id 反查成 MA player id（未启用 MA 时为 null）。 */
export function getMaDeviceSync(): MaDeviceSync | null {
  return sync;
}

/** 停掉 MA 设备同步并关闭连接（测试/优雅退出用）。 */
export async function stopMaDeviceSync(): Promise<void> {
  sync?.stop();
  sync = null;
  const api = client;
  client = null;
  if (api) await api.close().catch(() => {});
}
