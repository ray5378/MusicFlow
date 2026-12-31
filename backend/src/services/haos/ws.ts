// ==================== HAOS 专用 WebSocket 通道(/ws/haos) ====================
// 与既有 /ws(播放器/队列/群组推送)完全独立,避免影响 HA 的 MusicFlow 集成订阅。
// 协议(JSON 文本帧,仅服务端只读推送;控制走 REST):
//   { type: "haos_status", ...HaosStatus }
//   { type: "haos_snapshot", entities, areas, haVersion, lastSyncAt }
//   { type: "haos_state_changed", entity_id, state, attributes, last_changed, last_updated }
// 鉴权:?token=<jwt>(与 /ws 相同,长期 API Key 已移除);所有登录用户均可连接,
// 连接后按 user.id 挂入对应 HAOS 会话,只接收该用户自己 HA 的推送。
import type { Server } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { authenticateWsToken } from "../ws/auth.js";
import { extractWsToken } from "../ws/wsToken.js";
import { createLogger } from "../../utils/logger.js";
import { isHaosEnabled } from "./enabled.js";
import {
  HaosSessionLimitError,
  getOrCreateHaosSession,
  haosSnapshotOf,
  haosStatusOf,
  type HaosSession,
} from "./session.js";

const log = createLogger("HAOS");

let haosWss: WebSocketServer | null = null;
let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
const WS_PING_INTERVAL_MS = 30_000;

function send(ws: WebSocket, msg: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try { ws.send(JSON.stringify(msg)); } catch { /* 单个连接发送失败不影响其它连接 */ }
}

function allClients(): WebSocket[] {
  // 通过 ws 上挂的 __session 引用汇总,避免另存一份全局集合造成状态双源。
  return [...wsToSession.keys()];
}

const wsToSession = new Map<WebSocket, HaosSession>();

export function closeAllHaosClients(): void {
  for (const ws of allClients()) {
    try { ws.close(1001, "server shutting down"); } catch { /* ignore */ }
  }
  wsToSession.clear();
  // 注意:这里只断开现有客户端,绝不关闭/置空 haosWss,也不停 keepaliveTimer ——
  // initHaosWs 挂在 HTTP server 上的 upgrade 监听器会一直在。若把 haosWss 置空,
  // 管理员关掉再打开 HAOS 开关后,首次 /ws/haos 升级会读到 null 抛 TypeError 直接崩掉后端进程
  // (2026-12-30 240 真机实测踩中)。开关关闭期间的拒绝由 upgrade 里的 isHaosEnabled() 兜底。
}

/** 升级处理器是否就绪(回归测试用:closeAllHaosClients 后仍必须为 true)。 */
export function haosWsServerReady(): boolean {
  return haosWss !== null;
}

export function haosWsClientCount(): number {
  return wsToSession.size;
}

/** 挂载 /ws/haos 升级处理(与既有 initWebSocketServer 并存,按 pathname 分流)。 */
export function initHaosWs(server: Server): void {
  if (haosWss) return;
  haosWss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

  keepaliveTimer = setInterval(() => {
    for (const ws of allClients()) {
      const sock = ws as any;
      if (sock.__isAlive === false) {
        try { ws.terminate(); } catch { /* ignore */ }
        continue;
      }
      sock.__isAlive = false;
      try { ws.ping(); } catch { /* ignore */ }
    }
  }, WS_PING_INTERVAL_MS);
  keepaliveTimer.unref?.();

  server.on("upgrade", (req, socket, head) => {
    let url: URL;
    try { url = new URL(req.url || "", `http://${req.headers.host || "localhost"}`); } catch { return; }
    if (url.pathname !== "/ws/haos") return;
    const token = extractWsToken(req, url);
    const user = authenticateWsToken(token);
    if (!user) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if (!isHaosEnabled()) {
      // 全局开关关闭:升级阶段直接 403 拒绝,不建会话、不建 HA 连接。
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    let session: HaosSession;
    try {
      session = getOrCreateHaosSession(user.id);
    } catch (e: any) {
      const code = e instanceof HaosSessionLimitError ? "429 Too Many Requests" : "503 Service Unavailable";
      socket.write(`HTTP/1.1 ${code}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    const wss = haosWss;
    if (!wss) {
      // 防御:initHaosWs 挂监听后 haosWss 不应为空;万一出现也只拒绝本次升级,不抛异常拖垮进程。
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const sock = ws as any;
      sock.__isAlive = true;
      sock.__user = user;
      ws.on("pong", () => { sock.__isAlive = true; });
      session.wsClients.add(ws);
      wsToSession.set(ws, session);
      session.idleSince = 0;
      log.info(`haos ws open user=${user.id} total=${wsToSession.size}`);
      const detach = () => {
        session.wsClients.delete(ws);
        wsToSession.delete(ws);
        if (session.activeRequests === 0 && session.wsClients.size === 0) session.idleSince = Date.now();
        log.debug(`haos ws close user=${user.id} total=${wsToSession.size}`);
      };
      ws.on("close", detach);
      ws.on("error", detach);
      ws.on("message", (data) => {
        try {
          const msg = JSON.parse(String(data));
          if (msg && msg.type === "ping") send(ws, { type: "pong" });
        } catch { /* 忽略非法帧 */ }
      });
      // 连接建立立即下发该用户自己的状态 + 已连接时的完整快照。
      send(ws, { type: "haos_status", ...haosStatusOf(session) });
      const status = session.store.getHaosStatus();
      if (status.connected) {
        const snap = haosSnapshotOf(session);
        send(ws, { type: "haos_snapshot", entities: snap.entities, areas: snap.areas, haVersion: snap.haVersion, lastSyncAt: snap.lastSyncAt });
      }
    });
  });
}
