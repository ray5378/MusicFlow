// ==================== HAOS 专用 WebSocket 通道(/ws/haos) ====================
// 与既有 /ws(播放器/队列/群组推送)完全独立,避免影响 HA 的 MusicFlow 集成订阅。
// 协议(JSON 文本帧,仅服务端只读推送;控制走 REST):
//   { type: "haos_status", ...HaosStatus }
//   { type: "haos_snapshot", entities, areas, haVersion, lastSyncAt }
//   { type: "haos_state_changed", entity_id, state, attributes, last_changed, last_updated }
// 鉴权:?token=<apiKey|jwt>(与 /ws 相同);所有登录用户均可连接,
// 连接后按 user.id 挂入对应 HAOS 会话,只接收该用户自己 HA 的推送。
import type { Server } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { authenticateWsToken } from "../ws/auth.js";
import { createLogger } from "../../utils/logger.js";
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
  if (haosWss) {
    try { haosWss.close(); } catch { /* ignore */ }
    haosWss = null;
  }
  if (keepaliveTimer) { clearInterval(keepaliveTimer); keepaliveTimer = null; }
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
    const token = url.searchParams.get("token") || "";
    const user = authenticateWsToken(token);
    if (!user) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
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
    haosWss!.handleUpgrade(req, socket, head, (ws) => {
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
