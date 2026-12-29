// ==================== HAOS 专用 WebSocket 通道(/ws/haos) ====================
// 与既有 /ws(播放器/队列/群组推送)完全独立,避免影响 HA 的 MusicFlow 集成订阅。
// 协议(JSON 文本帧,仅服务端只读推送;控制走 REST):
//   { type: "haos_status", ...HaosStatus }
//   { type: "haos_snapshot", entities, areas, haVersion, lastSyncAt }
//   { type: "haos_state_changed", entity_id, state, attributes, last_changed, last_updated }
// 鉴权:?token=<apiKey|jwt>(与 /ws 相同),并要求 haos.use 权限(管理员直通)。
import type { Server } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { authenticateWsToken } from "../ws/auth.js";
import { hasPerm, PERM } from "../access.js";
import { createLogger } from "../../utils/logger.js";
import { getHaosSnapshot, getHaosStatus, getHaosToggleDomains } from "./store.js";

const log = createLogger("HAOS");

let haosWss: WebSocketServer | null = null;
let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
const clients = new Set<WebSocket>();
const WS_PING_INTERVAL_MS = 30_000;

function send(ws: WebSocket, msg: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try { ws.send(JSON.stringify(msg)); } catch { /* 单个连接发送失败不影响其它连接 */ }
}

/** 向全部已连接的 HAOS 页面客户端广播。 */
export function broadcastHaos(msg: unknown): void {
  for (const ws of clients) send(ws, msg);
}

export function closeAllHaosClients(): void {
  for (const ws of clients) {
    try { ws.close(1001, "server shutting down"); } catch { /* ignore */ }
  }
  clients.clear();
  if (haosWss) {
    try { haosWss.close(); } catch { /* ignore */ }
    haosWss = null;
  }
  if (keepaliveTimer) { clearInterval(keepaliveTimer); keepaliveTimer = null; }
}

export function haosWsClientCount(): number {
  return clients.size;
}

/** 挂载 /ws/haos 升级处理(与既有 initWebSocketServer 并存,按 pathname 分流)。 */
export function initHaosWs(server: Server): void {
  if (haosWss) return;
  haosWss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

  keepaliveTimer = setInterval(() => {
    for (const ws of clients) {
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
    if (!hasPerm(user.id, !!user.isAdmin, PERM.HAOS_USE)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    haosWss!.handleUpgrade(req, socket, head, (ws) => {
      const sock = ws as any;
      sock.__isAlive = true;
      sock.__user = user;
      ws.on("pong", () => { sock.__isAlive = true; });
      clients.add(ws);
      log.info(`haos ws open user=${user.id} total=${clients.size}`);
      ws.on("close", () => {
        clients.delete(ws);
        log.debug(`haos ws close user=${user.id} total=${clients.size}`);
      });
      ws.on("error", () => { clients.delete(ws); });
      ws.on("message", (data) => {
        try {
          const msg = JSON.parse(String(data));
          if (msg && msg.type === "ping") send(ws, { type: "pong" });
        } catch { /* 忽略非法帧 */ }
      });
      // 连接建立立即下发状态 + 已连接时的完整快照。
      send(ws, { type: "haos_status", ...getHaosStatus(), toggleDomains: getHaosToggleDomains() });
      const status = getHaosStatus();
      if (status.connected) {
        const snap = getHaosSnapshot();
        send(ws, { type: "haos_snapshot", entities: snap.entities, areas: snap.areas, haVersion: snap.haVersion, lastSyncAt: snap.lastSyncAt });
      }
    });
  });
}
