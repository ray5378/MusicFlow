// ==================== MA WS 客户端:鉴权/命令/错误/超时/事件 ====================
//
// 用本机临时 WebSocketServer 充当 MA sidecar,不接触真 MA、不读写数据库。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import {
  MaApiClient,
  MaApiConnectionError,
  MaApiError,
  versionInRange,
  websocketUrl,
} from "../../src/services/ma/client.js";
import { loadMaConfig } from "../../src/services/ma/config.js";

let server: WebSocketServer;
let port = 0;
const sockets: WsSocket[] = [];

function reply(ws: WsSocket, msg: { message_id: string }, result: unknown): void {
  ws.send(JSON.stringify({ message_id: msg.message_id, result }));
}

beforeEach(async () => {
  server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  port = (server.address() as AddressInfo).port;
  server.on("connection", (ws) => {
    sockets.push(ws);
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { command: string; message_id: string };
      switch (msg.command) {
        case "auth":
          reply(ws, msg, { ok: true });
          break;
        case "players/all":
          reply(ws, msg, { players: [{ player_id: "p1", display_name: "P1" }] });
          break;
        case "boom":
          ws.send(
            JSON.stringify({
              message_id: msg.message_id,
              error_code: 400,
              error_message: "nope",
            }),
          );
          break;
        case "slow":
          break;
        case "event":
          reply(ws, msg, { ok: true });
          ws.send(
            JSON.stringify({
              event: "player_added",
              object_id: "p1",
              data: { player_id: "p1" },
            }),
          );
          break;
        default:
          reply(ws, msg, { ok: true });
      }
    });
  });
});

afterEach(async () => {
  for (const ws of sockets.splice(0)) {
    try {
      ws.terminate();
    } catch {
      /* ignore */
    }
  }
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function mkClient(overrides: Record<string, string> = {}): MaApiClient {
  return new MaApiClient(
    loadMaConfig({
      MF_TRANSPORT_BACKEND: "ma",
      MF_MA_URL: `http://127.0.0.1:${port}`,
      MF_MA_TOKEN: "test-token",
      MF_MA_CONNECT_TIMEOUT_MS: "2000",
      MF_MA_COMMAND_TIMEOUT_MS: "500",
      MF_MA_RECONNECT_MS: "50",
      ...overrides,
    } as NodeJS.ProcessEnv),
  );
}

describe("配置与地址", () => {
  it("默认 native;ma 模式解析 token/allowlist/超时", () => {
    expect(loadMaConfig({} as NodeJS.ProcessEnv).backend).toBe("native");
    const c = loadMaConfig({
      MF_TRANSPORT_BACKEND: "ma",
      MF_MA_URL: "http://10.0.0.2:8095",
      MF_MA_TOKEN: "abc",
      MF_MA_CONTROL: "observe",
      MF_DEVICE_ALLOWLIST: " p1, p2 ,, ",
      MF_MA_COMMAND_TIMEOUT_MS: "1234",
    } as NodeJS.ProcessEnv);
    expect(c.backend).toBe("ma");
    expect(c.control).toBe("observe");
    expect(c.allowlist).toEqual(["p1", "p2"]);
    expect(c.commandTimeoutMs).toBe(1234);
  });

  it("websocketUrl:http→ws、补 /ws、token 进 query", () => {
    expect(websocketUrl("http://127.0.0.1:8095", "t")).toBe(
      "ws://127.0.0.1:8095/ws?token=t",
    );
    expect(websocketUrl("https://ma.local/prefix/", "")).toBe(
      "wss://ma.local/prefix/ws",
    );
  });

  it("versionInRange:空区间放行;边界与越界正确", () => {
    expect(versionInRange("2.10.15", "", "")).toBe(true);
    expect(versionInRange("2.10.15", "2.10.0", "2.99.99")).toBe(true);
    expect(versionInRange("2.9.9", "2.10.0", "")).toBe(false);
    expect(versionInRange("3.0.0", "", "2.99.99")).toBe(false);
    expect(versionInRange("", "2.10.0", "")).toBe(false);
  });
});

describe("MaApiClient", () => {
  it("连接 → auth → players/all", async () => {
    const client = mkClient();
    await client.connect();
    expect(client.connected).toBe(true);
    const result = await client.command<{ players: Array<{ player_id: string }> }>("players/all");
    expect(result.players[0]!.player_id).toBe("p1");
    await client.close();
  });

  it("业务错误 → MaApiError(code=400)", async () => {
    const client = mkClient();
    await client.connect();
    await expect(client.command("boom")).rejects.toBeInstanceOf(MaApiError);
    await client.close();
  });

  it("命令超时 → MaApiConnectionError 且带命令名", async () => {
    const client = mkClient({ MF_MA_COMMAND_TIMEOUT_MS: "80" });
    await client.connect();
    await expect(client.command("slow")).rejects.toThrow(/超时: slow/);
    await client.close();
  });

  it("事件走独立处理链,可在读循环外 await", async () => {
    const client = mkClient();
    const got: string[] = [];
    let resolveEvent: (() => void) | null = null;
    const eventPromise = new Promise<void>((resolve) => {
      resolveEvent = resolve;
    });
    client.onEvent((event) => {
      got.push(event.event);
      resolveEvent?.();
    });
    await client.connect();
    await client.command("event");
    await eventPromise;
    expect(got).toEqual(["player_added"]);
    await client.close();
  });

  it("关闭后拒绝新命令", async () => {
    const client = mkClient();
    await client.connect();
    await client.close();
    await expect(client.command("players/all")).rejects.toBeInstanceOf(
      MaApiConnectionError,
    );
  });
});
