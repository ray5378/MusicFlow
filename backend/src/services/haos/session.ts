// ==================== HAOS 按用户会话池 ====================
// 每个用户一份独立的 HaosStore / HaClient / HaosCameraProxy,WebSocket 推送只广播给
// 该用户自己的 HAOS 页面。按需创建,空闲回收,不随服务启动给所有用户常驻 HA 长连接。
import { WebSocket } from "ws";
import { createLogger } from "../../utils/logger.js";
import { HaClient, type HaClientHooks } from "./haClient.js";
import { HaosCameraProxy } from "./cameraProxy.js";
import { HaosStore } from "./store.js";
import { readUserHaosConfig } from "./config.js";
import type { HaEntityView, HaosConfig, HaosSnapshot, HaosStatus } from "./types.js";

const log = createLogger("HAOS");

export const HAOS_MAX_SESSIONS = 50;
export const HAOS_IDLE_TTL_MS = 60_000;
const SWEEP_INTERVAL_MS = 15_000;

export class HaosSessionLimitError extends Error {
  constructor(message = "同时在线的 HAOS 连接已达上限，请稍后再试") {
    super(message);
    this.name = "HaosSessionLimitError";
  }
}

export interface HaosSession {
  userId: string;
  config: HaosConfig;
  store: HaosStore;
  client: HaClient;
  cameraProxy: HaosCameraProxy;
  wsClients: Set<WebSocket>;
  activeRequests: number;
  idleSince: number;
}

const sessions = new Map<string, HaosSession>();
let sweepTimer: ReturnType<typeof setInterval> | null = null;
let testClientFactory: ((session: HaosSession) => any) | null = null;

/** 测试专用:注入假 HA 客户端,避免单测连接真实 HA。 */
export function __setHaosTestClientFactory(fn: ((session: HaosSession) => any) | null): void {
  testClientFactory = fn;
}

function send(ws: WebSocket, msg: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try { ws.send(JSON.stringify(msg)); } catch { /* 单个连接失败不影响其它 */ }
}

/** 定向广播给指定用户会话下的 HAOS 页面。 */
export function broadcastToSession(session: HaosSession, msg: unknown): void {
  for (const ws of session.wsClients) send(ws, msg);
}

function buildHooks(session: HaosSession): HaClientHooks {
  return {
    getConfig: () => session.config,
    onStatus: (status: HaosStatus) => {
      broadcastToSession(session, { type: "haos_status", ...status, toggleDomains: session.store.getHaosToggleDomains() });
    },
    onSnapshot: (snapshot: HaosSnapshot) => {
      broadcastToSession(session, {
        type: "haos_snapshot",
        entities: snapshot.entities,
        areas: snapshot.areas,
        haVersion: snapshot.haVersion,
        lastSyncAt: snapshot.lastSyncAt,
      });
    },
    onStateChanged: (entity: HaEntityView) => {
      broadcastToSession(session, {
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

function createSession(userId: string, config: HaosConfig): HaosSession {
  const store = new HaosStore();
  store.setHaosConnection({
    configured: config.configured,
    connected: false,
    state: config.configured ? "connecting" : "unconfigured",
    lastError: config.error ?? null,
  });
  const session: HaosSession = {
    userId,
    config,
    store,
    client: null as unknown as HaClient,
    cameraProxy: null as unknown as HaosCameraProxy,
    wsClients: new Set<WebSocket>(),
    activeRequests: 0,
    idleSince: 0,
  };
  session.client = testClientFactory ? testClientFactory(session) : new HaClient(buildHooks(session), store);
  session.cameraProxy = new HaosCameraProxy({
    getStreamUrl: (entityId) => session.client.getCameraStreamUrl(entityId),
    getConfig: () => session.config,
  });
  return session;
}

function ensureSweep(): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => sweepIdleSessions(), SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
}

function sweepIdleSessions(): void {
  const now = Date.now();
  for (const [userId, s] of sessions) {
    if (s.idleSince && s.activeRequests === 0 && s.wsClients.size === 0 && now - s.idleSince >= HAOS_IDLE_TTL_MS) {
      dropHaosSession(userId);
      log.debug(`HAOS 空闲会话已回收 user=${userId}`);
    }
  }
}

/** 取得(或按需创建)指定用户的 HAOS 会话。 */
export function getOrCreateHaosSession(userId: string): HaosSession {
  if (!userId) throw new Error("缺少用户标识");
  const existing = sessions.get(userId);
  if (existing) {
    existing.idleSince = 0;
    return existing;
  }
  if (sessions.size >= HAOS_MAX_SESSIONS) {
    sweepIdleSessions();
    if (sessions.size >= HAOS_MAX_SESSIONS) throw new HaosSessionLimitError();
  }
  const cfg = readUserHaosConfig(userId);
  const session = createSession(userId, cfg);
  sessions.set(userId, session);
  if (cfg.configured) session.client.start?.();
  ensureSweep();
  return session;
}

/** 配置保存/清空后重建该用户会话(失效旧连接与快照)。 */
export function refreshHaosSession(userId: string): HaosSession {
  const old = sessions.get(userId);
  if (old) {
    old.client.stop?.();
    old.cameraProxy.dispose();
    for (const ws of old.wsClients) {
      try { ws.close(1001, "haos config changed"); } catch { /* ignore */ }
    }
    old.wsClients.clear();
  }
  const cfg = readUserHaosConfig(userId);
  const session = createSession(userId, cfg);
  sessions.set(userId, session);
  if (cfg.configured) session.client.start?.();
  ensureSweep();
  return session;
}

/** 主动关闭并移除指定用户会话。 */
export function dropHaosSession(userId: string): void {
  const session = sessions.get(userId);
  if (!session) return;
  session.client.stop?.();
  session.cameraProxy.dispose();
  for (const ws of session.wsClients) {
    try { ws.close(1001, "haos session closed"); } catch { /* ignore */ }
  }
  session.wsClients.clear();
  sessions.delete(userId);
}

/** 进程退出时关闭全部会话。 */
export function stopAllHaosSessions(): void {
  if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
  for (const userId of [...sessions.keys()]) dropHaosSession(userId);
}

export function haosSessionCount(): number {
  return sessions.size;
}

export function haosStatusOf(session: HaosSession): HaosStatus {
  return { ...session.store.getHaosStatus(), configured: session.config.configured, toggleDomains: session.store.getHaosToggleDomains() };
}

export function haosSnapshotOf(session: HaosSession): HaosSnapshot {
  return session.store.getHaosSnapshot();
}

/** REST 请求级引用计数:防止会话在处理请求期间被空闲回收。 */
export function acquireHaosSession(session: HaosSession): void {
  session.activeRequests += 1;
  session.idleSince = 0;
}

export function releaseHaosSession(session: HaosSession): void {
  session.activeRequests = Math.max(0, session.activeRequests - 1);
  if (session.activeRequests === 0 && session.wsClients.size === 0) session.idleSince = Date.now();
}
