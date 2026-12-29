// ==================== HAOS 运行时装配 ====================
// 把配置读取、HA 长连接、内存快照、/ws/haos 广播、摄像头 HLS 代理串成一个单例。
// 由 index.ts 启动时 startHaosRuntime(),插件配置保存后 reloadHaosRuntime()。
import { createLogger } from "../../utils/logger.js";
import { HaClient, type HaClientHooks } from "./haClient.js";
import { readHaosConfig, configFingerprint } from "./config.js";
import { HaosCameraProxy } from "./cameraProxy.js";
import { getHaosServices, getHaosSnapshot, getHaosStatus, getHaosToggleDomains } from "./store.js";
import { broadcastHaos, closeAllHaosClients } from "./ws.js";
import type { HaEntityView, HaosConfig, HaosSnapshot, HaosStatus } from "./types.js";

const log = createLogger("HAOS");

let client: HaClient | null = null;
let cameraProxy: HaosCameraProxy | null = null;
let started = false;
let currentFingerprint = "";
let configOverrideForTest: (() => HaosConfig) | null = null;

function getConfig(): HaosConfig {
  return configOverrideForTest ? configOverrideForTest() : readHaosConfig();
}

function buildHooks(): HaClientHooks {
  return {
    getConfig,
    onStatus: (status: HaosStatus) => {
      broadcastHaos({ type: "haos_status", ...status, toggleDomains: getHaosToggleDomains() });
    },
    onSnapshot: (snapshot: HaosSnapshot) => {
      broadcastHaos({
        type: "haos_snapshot",
        entities: snapshot.entities,
        areas: snapshot.areas,
        haVersion: snapshot.haVersion,
        lastSyncAt: snapshot.lastSyncAt,
      });
    },
    onStateChanged: (entity: HaEntityView) => {
      broadcastHaos({
        type: "haos_state_changed",
        entity_id: entity.entity_id,
        state: entity.state,
        attributes: entity.attributes,
        last_changed: entity.last_changed,
        last_updated: entity.last_updated,
      });
    },
  };
}

function ensureClient(): HaClient {
  if (!client) {
    client = new HaClient(buildHooks());
  }
  if (!cameraProxy) {
    cameraProxy = new HaosCameraProxy({
      getStreamUrl: (entityId) => {
        if (!client) throw new Error("HAOS 客户端未初始化");
        return client.getCameraStreamUrl(entityId);
      },
      getConfig,
    });
  }
  return client;
}

/** 启动 HAOS 运行时(幂等)。配置缺失时保持「未配置」状态,不发起连接。 */
export function startHaosRuntime(): void {
  if (started) return;
  started = true;
  const cfg = getConfig();
  currentFingerprint = configFingerprint(cfg);
  const c = ensureClient();
  c.start();
  log.info(`HAOS 运行时已启动:${cfg.configured ? `连接 ${cfg.url}` : "尚未配置 HA 地址/令牌"}`);
}

/**
 * 配置变更后重载:比较配置指纹,有变化(或客户端尚未启动)则按新配置重连。
 * 未变化时跳过,避免保存描述等无关键触发无谓重连。
 */
export function reloadHaosRuntime(): void {
  const cfg = getConfig();
  const fp = configFingerprint(cfg);
  if (!client) {
    client = new HaClient(buildHooks());
    cameraProxy = new HaosCameraProxy({
      getStreamUrl: (entityId) => client!.getCameraStreamUrl(entityId),
      getConfig,
    });
  }
  currentFingerprint = fp;
  client.reload();
  log.info(`HAOS 配置已变更:${cfg.configured ? `重连 ${cfg.url}` : "已清空配置,停止连接"}`);
}

/** 进程退出时关闭 HA 连接、清理代理缓存与页面连接。 */
export function stopHaosRuntime(): void {
  try { client?.stop(); } catch { /* ignore */ }
  try { cameraProxy?.dispose(); } catch { /* ignore */ }
  closeAllHaosClients();
  started = false;
}

export function getHaosClient(): HaClient | null {
  return client;
}

export function getHaosCameraProxy(): HaosCameraProxy | null {
  return cameraProxy;
}

export function getHaosConfigForRuntime(): HaosConfig {
  return getConfig();
}

/** 状态视图:配置是否齐全以当前配置为准(避免未启动时 status 仍为初始值)。 */
export function getHaosStatusView(): HaosStatus {
  const st = getHaosStatus();
  const cfg = getConfig();
  const toggleDomains = getHaosToggleDomains();
  if (!cfg.configured) {
    return { ...st, configured: false, connected: false, state: "unconfigured", haVersion: "", lastError: st.lastError, toggleDomains };
  }
  return { ...st, configured: true, toggleDomains };
}

export function getHaosSnapshotView(): HaosSnapshot {
  return getHaosSnapshot();
}

export function getHaosServicesView() {
  return getHaosServices();
}

// ==================== 测试注入 ====================

/** 测试专用:注入配置读取函数与假 client(避免真实连 HA / 依赖插件表)。 */
export function __setHaosTestOverrides(overrides: {
  config?: (() => HaConfig) | null;
  client?: any;
}): void {
  if (overrides.config !== undefined) configOverrideForTest = overrides.config;
  if (overrides.client !== undefined) client = overrides.client;
  if (overrides.client && !cameraProxy) {
    cameraProxy = new HaosCameraProxy({
      getStreamUrl: (entityId) => client!.getCameraStreamUrl(entityId),
      getConfig,
    });
  }
}

type HaConfig = HaosConfig;

export function __resetHaosRuntimeForTest(): void {
  try { client?.stop?.(); } catch { /* ignore */ }
  try { cameraProxy?.dispose?.(); } catch { /* ignore */ }
  client = null;
  cameraProxy = null;
  started = false;
  configOverrideForTest = null;
  currentFingerprint = "";
  closeAllHaosClients();
}
