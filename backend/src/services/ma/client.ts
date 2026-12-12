// ==================== MA sidecar WebSocket 客户端 ====================
//
// 只做传输层：连接、鉴权、请求/响应配对、事件分发、重连。
// 不认设备表、token、队列；命令名与字段由上层适配器决定。
//
// 协议（与 Python 版验证结果一致）：
//   客户端 {"command","message_id","args"}
//   服务端 {"message_id","result"} 或 {"message_id","error_code","error_message"}
//   事件   {"event","object_id","data"}
//
// 事件在处理链里串行执行，绝不在读循环里 await —— 事件处理常会再发命令
// （如 players/all），而响应必须由读循环接收，直接 await 会自锁。
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { createLogger } from "../../utils/logger.js";
import type { MaConfig } from "./types.js";

const log = createLogger("MA-API");

export interface MaEvent {
  event: string;
  object_id?: string;
  data?: unknown;
  server_version?: string;
  [key: string]: unknown;
}

export type MaEventHandler = (event: MaEvent) => void | Promise<void>;

/** MA 返回的业务错误（error_code / error_message）。重试没有意义。 */
export class MaApiError extends Error {
  constructor(
    public readonly code: number | string | null,
    message: string,
  ) {
    super(message);
    this.name = "MaApiError";
  }
}

/** 连接不可用：请求未送达或结果未知。 */
export class MaApiConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MaApiConnectionError";
  }
}

/** 写失败（ws.send 同步抛错），表示命令根本没发出去，可以安全重连重试一次。 */
class MaApiSendError extends MaApiConnectionError {
  constructor(message: string) {
    super(message);
    this.name = "MaApiSendError";
  }
}

/** `http://host:8095` → `ws://host:8095/ws?token=...`。 */
export function websocketUrl(baseUrl: string, token = ""): string {
  const raw = /^[a-z]+:\/\//i.test(baseUrl) ? baseUrl : `http://${baseUrl}`;
  const url = new URL(raw);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = !path || path === "" ? "/ws" : path.endsWith("/ws") ? path : `${path}/ws`;
  if (token) url.searchParams.set("token", token);
  return url.toString();
}

/** 把 `2.11.0.dev2026` / `2.5.3` 归一成可比较的数字数组。 */
export function versionTuple(value: string): number[] {
  return (value || "")
    .split(".")
    .map((part) => part.replace(/\D/g, ""))
    .filter(Boolean)
    .map(Number);
}

export function versionInRange(version: string, min: string, max: string): boolean {
  if (!min && !max) return true;
  const got = versionTuple(version);
  if (got.length === 0) return false;
  if (min && compareVersion(got, versionTuple(min)) < 0) return false;
  if (max && compareVersion(got, versionTuple(max)) > 0) return false;
  return true;
}

function compareVersion(a: number[], b: number[]): number {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

export class MaApiClient {
  private ws: WebSocket | null = null;
  private connecting: Promise<void> | null = null;
  private readonly pending = new Map<string, Pending>();
  private closed = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private eventChain: Promise<void> = Promise.resolve();
  private eventHandler: MaEventHandler | null = null;
  /** 连接建立（含断线重连）后的回调：干净且已鉴权，可以安全下发命令。 */
  private connectHandler: (() => void) | null = null;
  private info: Record<string, unknown> = {};

  constructor(private readonly cfg: MaConfig) {}

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** MA 连接建立后主动推送的 server info（含 server_version）。 */
  get serverInfo(): Readonly<Record<string, unknown>> {
    return this.info;
  }

  onEvent(handler: MaEventHandler | null): void {
    this.eventHandler = handler;
  }

  /** 注册「连接已就绪（含重连）」回调。用于连接后立刻重建 MA 组映射——
   *  MA 容器重建 / 配置丢失后，本地 mapping 会指向不存在的 sync_group，
   *  必须在新连接上重新对账（2026-12-08 240 真机）。 */
  onConnect(handler: (() => void) | null): void {
    this.connectHandler = handler;
  }

  async connect(): Promise<void> {
    if (this.closed) throw new MaApiConnectionError("MA 客户端已关闭");
    if (this.connected) return;
    if (this.connecting) return this.connecting;
    this.connecting = this.open()
      .catch((err: unknown) => {
        if (!this.closed) this.scheduleReconnect();
        throw err;
      })
      .finally(() => {
        this.connecting = null;
      });
    return this.connecting;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.failPending("MA 客户端已关闭");
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.removeAllListeners();
        ws.close();
      } catch {
        /* ignore */
      }
    }
  }

  async command<T = unknown>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    if (this.closed) throw new MaApiConnectionError("MA 客户端已关闭");
    // 诊断：跟踪所有会改变播放状态的命令（定位「成员状态变化导致整组被清」的发送方）。
    if (/players\/cmd\/(stop|play|pause|next|previous|seek)/.test(name)) {
      const stack = new Error().stack?.split("\n").slice(2, 7).map((s) => s.trim()).join(" <- ");
      log.debug("MA 播放命令", { command: name, args, stack });
    }
    if (!this.connected) await this.connect();
    // [2026-12-12] 慢命令打点：`[cast] 完成 Nms` 有 6~19s 的样本（240 实测），
    // 但那条只说明「playMedia 整体慢」，看不出卡在 MA 的哪条命令上 ——
    // `player_queues/play_media` 会同步等到 player 起来（组里含 sendspin 时，
    // 那个通道 `Slow send_bytes` 能到 8.7s），这段等待就是用户听到的「开头静音几秒」。
    // 只报命令名 + 关键 id（media 列表可能上百项，不整包打）。
    const t0 = Date.now();
    try {
      const result = await this.send<T>(name, args);
      const dtMs = Date.now() - t0;
      if (dtMs > 1000) {
        const a = args as Record<string, any>;
        log.warn(`MA 命令耗时 ${dtMs}ms`, {
          command: name,
          queue_id: a?.queue_id,
          player_id: a?.player_id,
          ...(Array.isArray(a?.media) ? { mediaCount: a.media.length } : {}),
        });
      }
      return result;
    } catch (err) {
      if (err instanceof MaApiSendError) {
        // 只有「根本没写出去」才重试；超时/断线可能已被服务端处理，不能重放。
        log.warn("MA 发送失败，重连重试", { command: name, err: err.message });
        this.reset();
        await this.connect();
        return this.send<T>(name, args);
      }
      throw err;
    }
  }

  // ---------------- 内部实现 ----------------

  private async open(): Promise<void> {
    const ws = new WebSocket(websocketUrl(this.cfg.url, this.cfg.token), {
      handshakeTimeout: this.cfg.connectTimeoutMs,
    });
    this.ws = ws;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        ws.off("open", onOpen);
        ws.off("error", onError);
        ws.off("close", onClose);
        fn();
      };
      const onOpen = (): void => finish(resolve);
      const onError = (err: Error): void =>
        finish(() => reject(new MaApiConnectionError(`连接 MA 失败: ${err.message}`)));
      const onClose = (): void =>
        finish(() => reject(new MaApiConnectionError("MA 在握手前关闭连接")));
      timer = setTimeout(() => {
        finish(() => {
          try {
            ws.terminate();
          } catch {
            /* ignore */
          }
          reject(new MaApiConnectionError("连接 MA 超时"));
        });
      }, this.cfg.connectTimeoutMs);
      timer.unref?.();
      ws.once("open", onOpen);
      ws.once("error", onError);
      ws.once("close", onClose);
    });

    ws.on("message", (raw) => this.handleText(raw.toString()));
    ws.on("close", () => this.handleClose(ws));
    ws.on("error", (err) => log.warn("MA WS 错误", { err: err.message }));

    if (this.cfg.token) {
      try {
        await this.send("auth", { token: this.cfg.token });
      } catch (err) {
        this.dropSocket(ws);
        if (err instanceof MaApiError) {
          throw new MaApiConnectionError(`MA 鉴权失败: ${err.message}`);
        }
        throw err;
      }
    }

    // 连接就绪（首连或重连）：通知上层重建设备台账/组映射。回调异步执行，
    // 绝不阻塞连接握手（回调里会再发 players/all 等命令，由读循环接收）。
    if (this.connectHandler) {
      const handler = this.connectHandler;
      queueMicrotask(() => {
        try {
          handler();
        } catch (err) {
          log.warn("MA onConnect 回调失败", {
            err: err instanceof Error ? err.message : String(err),
          });
        }
      });
    }
  }

  private send<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new MaApiSendError("MA 连接不可用"));
    }
    const messageId = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(messageId);
        reject(new MaApiConnectionError(`MA 命令超时: ${name}`));
      }, this.cfg.commandTimeoutMs);
      this.pending.set(messageId, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      const payload: Record<string, unknown> = { command: name, message_id: messageId };
      if (Object.keys(args).length > 0) payload.args = args;
      try {
        ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(messageId);
        reject(new MaApiSendError(`MA 发送失败: ${(err as Error).message}`));
      }
    });
  }

  private handleText(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const data = parsed as Record<string, unknown>;

    const messageId = typeof data.message_id === "string" ? data.message_id : "";
    if (messageId) {
      const pending = this.pending.get(messageId);
      if (pending) {
        this.pending.delete(messageId);
        const code = data.error_code;
        const text = data.error_message ?? data.details;
        const bad =
          (code !== undefined && code !== null && code !== 0 && code !== "0") ||
          Boolean(text);
        if (bad) {
          pending.reject(
            new MaApiError(
              typeof code === "number" || typeof code === "string" ? code : null,
              String(text ?? "MA error"),
            ),
          );
        } else {
          pending.resolve(data.result);
        }
      }
    }

    if (typeof data.server_version === "string") {
      this.info = { ...data };
    }
    if (typeof data.event === "string") {
      this.enqueueEvent(data as unknown as MaEvent);
    }
  }

  private enqueueEvent(event: MaEvent): void {
    this.eventChain = this.eventChain
      .then(async () => {
        if (this.eventHandler) await this.eventHandler(event);
      })
      .catch((err: unknown) => {
        log.error("MA 事件处理失败", {
          event: event.event,
          err: err instanceof Error ? err.message : String(err),
        });
      });
  }

  private handleClose(ws: WebSocket): void {
    if (this.ws !== ws) return;
    this.ws = null;
    this.failPending("MA 连接断开");
    if (!this.closed) this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const timer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect().catch((err: unknown) => {
        log.debug("MA 后台重连失败", {
          err: err instanceof Error ? err.message : String(err),
        });
      });
    }, this.cfg.reconnectMs);
    timer.unref?.();
    this.reconnectTimer = timer;
  }

  private reset(): void {
    const ws = this.ws;
    this.ws = null;
    this.failPending("MA 连接重置");
    if (ws) this.dropSocket(ws);
  }

  private dropSocket(ws: WebSocket): void {
    if (this.ws === ws) this.ws = null;
    try {
      ws.removeAllListeners();
      ws.terminate();
    } catch {
      /* ignore */
    }
  }

  private failPending(reason: string): void {
    for (const pending of this.pending.values()) {
      pending.reject(new MaApiConnectionError(reason));
    }
    this.pending.clear();
  }
}
