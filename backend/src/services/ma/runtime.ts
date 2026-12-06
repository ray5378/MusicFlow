// ==================== MA 设备同步的运行时装配 ====================
//
// 把 MA 客户端 / 设备同步器与三张设备表（AirPlay 内存表、DLNA 缓存、Sendspin peer）
// 接起来。只受 `MF_TRANSPORT_BACKEND=ma` 控制；`MF_MA_CONTROL=off` 时完全不构造。
import { createLogger } from "../../utils/logger.js";
import { MaApiClient } from "./client.js";
import { isMaBackend, loadMaConfig } from "./config.js";
import { MaDeviceSync } from "./devices.js";
import { syncAirPlayDevicesFromMa } from "../airplay/discovery.js";
import { syncDlnaDevicesFromMa } from "../dlna/control.js";
import { getPeerManager } from "../peer.js";

const log = createLogger("MA");

let client: MaApiClient | null = null;
let sync: MaDeviceSync | null = null;

/** MA 模式是否启用设备同步（backend=ma 且 control≠off）。 */
export function isMaDeviceSyncEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return isMaBackend(env) && loadMaConfig(env).control !== "off";
}

/** 启动 MA 设备同步。`on` 模式下首次连接失败会抛出（MA 是硬依赖）；
 *  `observe` 模式只记日志，由客户端重连 + 60s 周期同步兜底。 */
export async function startMaDeviceSync(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!isMaDeviceSyncEnabled(env)) return false;
  if (sync) return true;

  const cfg = loadMaConfig(env);
  const api = new MaApiClient(cfg);
  const deviceSync = new MaDeviceSync(api, cfg, {
    airplay: (list) => syncAirPlayDevicesFromMa(list),
    dlna: (list) => syncDlnaDevicesFromMa(list),
    sendspin: (list) => getPeerManager().syncSendspinFromMa(list),
  });

  try {
    await deviceSync.start();
  } catch (err) {
    deviceSync.stop();
    await api.close().catch(() => {});
    log.error("MA 设备同步启动失败", {
      err: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
  client = api;
  sync = deviceSync;
  log.info("MA 设备同步已启动", { url: cfg.url, control: cfg.control });
  return true;
}

/** 供 T3/T4 复用的 MA 客户端（未启用 MA 时为 null）。 */
export function getMaClient(): MaApiClient | null {
  return client;
}

/** 停掉 MA 设备同步并关闭连接（测试/优雅退出用）。 */
export async function stopMaDeviceSync(): Promise<void> {
  sync?.stop();
  sync = null;
  const api = client;
  client = null;
  if (api) await api.close().catch(() => {});
}
