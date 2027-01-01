// ==================== HAOS:到 Home Assistant 的 WebSocket 长连接客户端 ====================
//
// 协议(HA WebSocket API):
//   ws(s)://<ha>/api/websocket → 收到 auth_required → 发 {type:"auth", access_token}
//   → auth_ok {ha_version} → 依次 get_states / 注册表 / get_services / subscribe_events
//   → 持续接收 state_changed 事件并更新内存快照。
//
// 安全:令牌只存在配置对象里,不进日志、不进任何返回值;认证失败的 lastError 只给
// 可读原因(如「HA 认证失败,请检查长期访问令牌」)。
// 重连:指数退避(1s→2s→5s→10s→30s + 抖动),手动重试/配置变更走 reload() 立即重连。
import WebSocket from "ws";
import { createLogger } from "../../utils/logger.js";
import {
  HaosStore,
  defaultHaosStore,
  normalizeServices,
  type RawHaState,
} from "./store.js";
import type { HaEntityView, HaosConfig, HaosSnapshot, HaosStatus, HaServicesMap } from "./types.js";

const log = createLogger("HAOS");

export class HaosWsError extends Error {
  code: string;
  constructor(message: string, code = "HAOS_HA_ERROR") {
    super(message);
    this.name = "HaosWsError";
    this.code = code;
  }
}

export interface HaClientHooks {
  getConfig: () => HaosConfig;
  onStatus: (status: HaosStatus) => void;
  onSnapshot: (snapshot: HaosSnapshot) => void;
  onStateChanged: (entity: HaEntityView) => void;
}

/** 摄像头能力(对齐 HA camera/capabilities)。 */
export interface HaosCameraCapabilities {
  frontend_stream_types: string[];
  two_way_audio: boolean;
}

/** WebRTC 协商结果(answer + 服务端代收的候选)。 */
export interface HaosWebrtcOfferResult {
  session_id: string | null;
  answer: string;
  candidates: unknown[];
}

const REQUEST_TIMEOUT_MS = 15_000;
const AUTH_TIMEOUT_MS = 10_000;
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const STATE_PUSH_DEBOUNCE_MS = 150;

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** 订阅式请求(camera/webrtc/offer):HA 以同 id 的 event 回传 session/answer/candidate。 */
interface PendingSubscription {
  onEvent: (event: any) => void;
  onResult?: (result: any) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class HaClient {
  private ws: WebSocket | null = null;
  private pending = new Map<number, PendingRequest>();
  private pendingSubEvents = new Map<number, PendingSubscription>();
  private nextId = 1;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private authTimer: ReturnType<typeof setTimeout> | null = null;
  private stateFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingStateUpdates = new Map<string, HaEntityView>();
  private stopped = true;
  private authenticated = false;
  private reconnectAttempt = 0;
  private lastError: string | null = null;
  private haVersion = "";
  private syncing = false;

  constructor(private hooks: HaClientHooks, private store: HaosStore = defaultHaosStore) {}

  /** 启动(幂等):读取当前配置并连接。 */
  start(): void {
    this.stopped = false;
    this.reconnectAttempt = 0;
    this.lastError = null;
    this.connect();
  }

  /** 配置变更/手动重试:停掉旧连接并立即按新配置重连。 */
  reload(): void {
    this.stopped = false;
    this.reconnectAttempt = 0;
    this.lastError = null;
    this.haVersion = "";
    this.detachSocket();
    this.connect();
  }

  /** 停止(进程退出/测试清理):关闭连接、取消所有定时器,不再重连。 */
  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    this.detachSocket();
    this.flushStateUpdates();
  }

  isConnected(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN && this.authenticated;
  }

  /** WS 请求(type + payload),返回 result。 */
  request(type: string, payload: Record<string, any> = {}): Promise<any> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || !this.authenticated) {
      return Promise.reject(new HaosWsError("HA 尚未连接", "HAOS_HA_UNAVAILABLE"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HaosWsError(`HA 请求超时(${type})`, "HAOS_HA_ERROR"));
      }, REQUEST_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, type, ...payload }));
      } catch (e: any) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new HaosWsError(`发送 HA 请求失败: ${this.sanitize(e?.message)}`, "HAOS_HA_ERROR"));
      }
    });
  }

  /** 调用 HA 服务(如 light.turn_on)。可在未连接时抛出 HAOS_HA_UNAVAILABLE。 */
  async callService(
    domain: string,
    service: string,
    data: Record<string, any>,
    opts: { returnResponse?: boolean } = {},
  ): Promise<any> {
    const payload: Record<string, any> = { domain, service, service_data: data };
    if (opts.returnResponse) payload.return_response = true;
    return this.request("call_service", payload);
  }

  /** 取摄像头 HLS 流地址(HA WebSocket 命令 camera/stream,format=hls)。 */
  async getCameraStreamUrl(entityId: string): Promise<string> {
    let res: any;
    try {
      res = await this.request("camera/stream", { entity_id: entityId, format: "hls" });
    } catch (e: any) {
      if (e?.code === "HAOS_HA_UNAVAILABLE") throw e;
      throw new HaosWsError("该摄像头不支持实时流", "HAOS_CAMERA_NO_STREAM");
    }
    const url = res && typeof res === "object" ? res.url : undefined;
    if (typeof url !== "string" || !url.trim()) {
      throw new HaosWsError("该摄像头不支持实时流", "HAOS_CAMERA_NO_STREAM");
    }
    return url;
  }

  /** 摄像头能力(对齐 HA WS 命令 camera/capabilities:frontend_stream_types 声明支持 hls/web_rtc)。 */
  async getCameraCapabilities(entityId: string): Promise<HaosCameraCapabilities> {
    const res = await this.request("camera/capabilities", { entity_id: entityId });
    const types = res && Array.isArray(res.frontend_stream_types)
      ? res.frontend_stream_types.filter((t: unknown) => typeof t === "string")
      : [];
    // [诊断 kill switch] Android 客户端 libwebrtc 链路闪退（240 日志旁证：崩溃
    // 窗口内 offer 全 502、崩溃点在 HLS 出画瞬间，二期唯一新变量是 libwebrtc
    // 初始化/EGL 与 mpv MediaCodec 硬解并存）。临时剥离 web_rtc 能力声明，
    // Web/Flutter 客户端不再发起任何 WebRTC 活动；根因修复后恢复透传。
    const safeTypes = types.filter((t: string) => t !== "web_rtc");
    return { frontend_stream_types: safeTypes, two_way_audio: !!res?.two_way_audio };
  }

  /** WebRTC 客户端配置(对齐 HA WS 命令 camera/webrtc/get_client_config:RTCConfiguration/iceServers)。 */
  async getWebRtcClientConfig(entityId: string): Promise<any> {
    return this.request("camera/webrtc/get_client_config", { entity_id: entityId });
  }

  /** WebRTC 候选中继(对齐 HA WS 命令 camera/webrtc/candidate 的 trickle 通道)。 */
  async sendWebRtcCandidate(entityId: string, sessionId: string, candidate: unknown): Promise<void> {
    await this.request("camera/webrtc/candidate", { entity_id: entityId, session_id: sessionId, candidate });
  }

  /**
   * WebRTC 协商(对齐 HA WS 命令 camera/webrtc/offer 的订阅式语义,事件形态见
   * HA frontend src/data/camera.ts WebRtcOfferEvent:session/answer/candidate/error):
   * 发送 offer 后收集 answer;answer 到达再等 candidateWindowMs 收集 go2rtc 主机候选,
   * 一次性返回——MF 用 REST 转发信令,前端拿不到 trickle 后续事件,故由服务端代收。
   */
  async webrtcOffer(entityId: string, offerSdp: string, candidateWindowMs = 800): Promise<HaosWebrtcOfferResult> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || !this.authenticated) {
      throw new HaosWsError("HA 尚未连接", "HAOS_HA_UNAVAILABLE");
    }
    return new Promise<HaosWebrtcOfferResult>((resolve, reject) => {
      const candidates: unknown[] = [];
      let sessionId: string | null = null;
      let answerSdp: string | null = null;
      let answerTimer: ReturnType<typeof setTimeout> | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const id = this.nextId++;
      const cleanup = () => {
        if (answerTimer) { clearTimeout(answerTimer); answerTimer = null; }
        if (timer) { clearTimeout(timer); timer = null; }
        this.pendingSubEvents.delete(id);
      };
      timer = setTimeout(() => {
        cleanup();
        reject(new HaosWsError("HA 请求超时(camera/webrtc/offer)", "HAOS_HA_ERROR"));
      }, 20_000);
      timer.unref?.();
      this.pendingSubEvents.set(id, {
        onEvent: (ev: any) => {
          const t = ev?.type;
          if (t === "session") {
            sessionId = typeof ev.session_id === "string" ? ev.session_id : null;
          } else if (t === "answer") {
            if (answerTimer) return; // 已收到 answer,忽略重复事件
            answerSdp = typeof ev.answer === "string" ? ev.answer : null;
            if (!answerSdp) {
              cleanup();
              reject(new HaosWsError("HA 返回的 WebRTC answer 为空", "HAOS_HA_ERROR"));
              return;
            }
            // 收尾窗口:answer 后再收集一段候选(go2rtc 主机候选紧随 answer 到达)。
            answerTimer = setTimeout(() => {
              cleanup();
              resolve({ session_id: sessionId, answer: answerSdp!, candidates });
            }, candidateWindowMs);
            answerTimer.unref?.();
          } else if (t === "candidate") {
            candidates.push(ev.candidate);
          } else if (t === "error") {
            cleanup();
            reject(new HaosWsError(`HA WebRTC 协商失败: ${this.sanitize(String(ev?.message || ev?.code || "unknown"))}`, "HAOS_HA_ERROR"));
          }
        },
        onResult: (result: any) => {
          // HA 对订阅式命令先回 result;result 内直接携带 error 时也收尾。
          if (result && typeof result === "object" && result.type === "error") {
            cleanup();
            reject(new HaosWsError(`HA WebRTC 协商失败: ${this.sanitize(String(result.message || result.code || "unknown"))}`, "HAOS_HA_ERROR"));
          }
        },
        timer: timer!,
      });
      try {
        ws.send(JSON.stringify({ id, type: "camera/webrtc/offer", entity_id: entityId, offer: offerSdp }));
      } catch (e: any) {
        cleanup();
        reject(new HaosWsError(`发送 HA 请求失败: ${this.sanitize(e?.message)}`, "HAOS_HA_ERROR"));
      }
    });
  }

  /** 服务表(用于动作校验)。 */
  getServices(): HaServicesMap {
    return this.store.getHaosServices();
  }

  // ==================== 内部:连接生命周期 ====================

  private emitStatus(): void {
    try { this.hooks.onStatus(this.buildStatus()); } catch { /* 回调异常不影响连接 */ }
  }

  private buildStatus(): HaosStatus {
    // 避免循环依赖:直接按内存状态拼装(与 store.getHaosStatus 同源字段)。
    const cfg = this.hooks.getConfig();
    const st = this.store.getHaosStatus();
    let state: HaosStatus["state"] = "unconfigured";
    if (cfg.configured) {
      if (this.isConnected()) state = "connected";
      else if (this.syncing || this.ws) state = "connecting";
      else state = "disconnected";
    }
    return {
      configured: cfg.configured,
      connected: this.isConnected(),
      state,
      haVersion: this.haVersion,
      lastError: this.lastError,
      lastSyncAt: st.lastSyncAt,
      reconnectAttempt: this.reconnectAttempt,
      entityCount: st.entityCount,
      areaCount: st.areaCount,
    };
  }

  private sanitize(msg: unknown): string {
    let s = typeof msg === "string" ? msg : msg instanceof Error ? msg.message : String(msg ?? "");
    s = s.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer ***");
    s = s.replace(/access_token["']?\s*[:=]\s*["'][^"']+["']/gi, "access_token=***");
    if (s.length > 300) s = s.slice(0, 300) + "…";
    return s;
  }

  private connect(): void {
    if (this.stopped) return;
    const cfg = this.hooks.getConfig();
    if (!cfg.configured) {
      this.authenticated = false;
      this.lastError = null;
      this.store.setHaosConnection({ configured: false, connected: false, state: "unconfigured", lastError: null, reconnectAttempt: 0, haVersion: "" });
      this.emitStatus();
      return;
    }
    this.syncing = false;
    this.authenticated = false;
    this.store.setHaosConnection({
      configured: true,
      connected: false,
      state: "connecting",
      lastError: null,
      reconnectAttempt: this.reconnectAttempt,
    });
    this.emitStatus();

    let ws: WebSocket;
    try {
      ws = new WebSocket(cfg.wsUrl + "/api/websocket", {
        rejectUnauthorized: !cfg.allowSelfSigned,
        handshakeTimeout: 10_000,
        maxPayload: 64 * 1024 * 1024,
      } as any);
    } catch (e: any) {
      this.lastError = `无法连接 HA: ${this.sanitize(e?.message)}`;
      this.emitStatus();
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    const authTimer = setTimeout(() => {
      if (this.ws !== ws || this.authenticated) return;
      this.lastError = "等待 HA 认证响应超时";
      try { ws.terminate(); } catch { /* ignore */ }
    }, AUTH_TIMEOUT_MS);
    authTimer.unref?.();
    this.authTimer = authTimer;

    ws.on("message", (data: any) => {
      if (this.ws !== ws) return;
      let msg: any;
      try { msg = JSON.parse(String(data)); } catch { return; }
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "auth_required") {
        try { ws.send(JSON.stringify({ type: "auth", access_token: cfg.token })); } catch { /* close 回调会处理 */ }
        return;
      }
      if (msg.type === "auth_invalid") {
        this.lastError = "HA 认证失败,请检查长期访问令牌是否正确";
        log.warn("[HAOS] HA 认证失败(令牌无效或已过期)");
        try { ws.close(); } catch { /* ignore */ }
        return;
      }
      if (msg.type === "auth_ok") {
        if (this.authTimer) { clearTimeout(this.authTimer); this.authTimer = null; }
        this.haVersion = typeof msg.ha_version === "string" ? msg.ha_version : "";
        this.authenticated = true;
        log.info(`[HAOS] 已连接 Home Assistant ${this.haVersion || "(未知版本)"}`);
        void this.initializeAfterAuth(ws);
        return;
      }
      if (msg.type === "result") {
        const p = this.pending.get(msg.id);
        if (p) {
          clearTimeout(p.timer);
          this.pending.delete(msg.id);
          if (msg.success) p.resolve(msg.result);
          else p.reject(new HaosWsError(this.sanitize(msg.error?.message || "HA 请求失败"), "HAOS_HA_ERROR"));
        } else {
          // 订阅式请求的 result(camera/webrtc/offer 先回订阅确认)。
          const sub = this.pendingSubEvents.get(msg.id);
          if (sub?.onResult) sub.onResult(msg.result);
        }
        return;
      }
      if (msg.type === "event") {
        const sub = this.pendingSubEvents.get(msg.id);
        if (sub) {
          try { sub.onEvent(msg.event); } catch { /* 回调异常不影响连接 */ }
          return;
        }
        this.handleEvent(msg.event);
      }
    });

    ws.on("error", (err: any) => {
      if (this.ws !== ws) return;
      this.lastError = `无法连接 HA: ${this.sanitize(err?.message || err)}`;
      log.warn(`[HAOS] 连接错误: ${this.lastError}`);
    });

    ws.on("close", () => {
      if (this.ws !== ws) return;
      this.clearAuthTimer();
      this.rejectPending("与 HA 的连接已断开");
      const wasConnected = this.authenticated || this.syncing;
      this.authenticated = false;
      this.ws = null;
      this.syncing = false;
      if (this.stopped) return;
      // 认证失败或连接断开:保留可读原因并自动重连(指数退避)。
      if (!this.lastError) this.lastError = wasConnected ? "与 HA 的连接已断开" : this.lastError;
      this.store.setHaosConnection({
        configured: true,
        connected: false,
        state: "disconnected",
        lastError: this.lastError || "与 HA 的连接已断开",
        reconnectAttempt: this.reconnectAttempt,
      });
      this.emitStatus();
      this.scheduleReconnect();
    });
  }

  private clearAuthTimer(): void {
    if (this.authTimer) { clearTimeout(this.authTimer); this.authTimer = null; }
  }

  private async initializeAfterAuth(ws: WebSocket): Promise<void> {
    this.syncing = true;
    try {
      const states = await this.request("get_states");
      const [areas, devices, entityRegistry, rawServices] = await Promise.all([
        this.safeRequest("config/area_registry/list", []),
        this.safeRequest("config/device_registry/list", []),
        this.safeRequest("config/entity_registry/list", []),
        this.safeRequest("get_services", []),
      ]);
      const services = normalizeServices(rawServices);
      await this.request("subscribe_events", { event_type: "state_changed" });
      if (this.ws !== ws) return;
      this.store.applyHaosSnapshot({
        states: Array.isArray(states) ? (states as RawHaState[]) : [],
        areas: Array.isArray(areas) ? (areas as any[]) : [],
        deviceRegistry: Array.isArray(devices) ? (devices as any[]) : [],
        entityRegistry: Array.isArray(entityRegistry) ? (entityRegistry as any[]) : [],
        services,
        haVersion: this.haVersion,
      });
      this.syncing = false;
      this.reconnectAttempt = 0;
      this.lastError = null;
      this.store.setHaosConnection({
        configured: true,
        connected: true,
        state: "connected",
        lastError: null,
        reconnectAttempt: 0,
        haVersion: this.haVersion,
      });
      log.info(`[HAOS] 同步完成: ${Array.isArray(states) ? states.length : 0} 个实体`);
      this.emitStatus();
      try { this.hooks.onSnapshot(this.getSnapshot()); } catch { /* ignore */ }
    } catch (e: any) {
      if (this.ws !== ws) return;
      this.syncing = false;
      this.lastError = `同步 HA 数据失败: ${this.sanitize(e?.message)}`;
      log.warn(`[HAOS] ${this.lastError}`);
      this.emitStatus();
      try { ws.close(); } catch { /* ignore */ }
    }
  }

  private async safeRequest(type: string, fallback: any): Promise<any> {
    try {
      const v = await this.request(type, {});
      return v === undefined ? fallback : v;
    } catch {
      // 旧版本 HA / 权限不足:注册表或服务表缺失时降级为空表,不阻断快照。
      return fallback;
    }
  }

  private getSnapshot(): HaosSnapshot {
    const st = this.store.getHaosStatus();
    return { ...this.store.getHaosSnapshot(), haVersion: this.haVersion, lastSyncAt: st.lastSyncAt };
  }

  private handleEvent(event: any): void {
    if (!event || event.event_type !== "state_changed") return;
    const data = event.data || {};
    const entityId = data.entity_id;
    if (typeof entityId !== "string" || !entityId) return;
    const newState = data.new_state;
    let view: HaEntityView | null;
    if (newState && typeof newState === "object") {
      view = this.store.applyStateChange({
        entity_id: entityId,
        state: typeof newState.state === "string" ? newState.state : "unknown",
        attributes: newState.attributes && typeof newState.attributes === "object" ? newState.attributes : {},
        last_changed: typeof newState.last_changed === "string" ? newState.last_changed : "",
        last_updated: typeof newState.last_updated === "string" ? newState.last_updated : "",
      });
    } else {
      view = this.store.removeEntityState(entityId);
    }
    if (!view) return;
    // 同一实体在 150ms 内多次变化合并为最后一次(避免高频传感器刷屏)。
    this.pendingStateUpdates.set(entityId, view);
    if (!this.stateFlushTimer) {
      this.stateFlushTimer = setTimeout(() => {
        this.stateFlushTimer = null;
        this.flushStateUpdates();
      }, STATE_PUSH_DEBOUNCE_MS);
      this.stateFlushTimer.unref?.();
    }
  }

  private flushStateUpdates(): void {
    if (this.stateFlushTimer) { clearTimeout(this.stateFlushTimer); this.stateFlushTimer = null; }
    if (this.pendingStateUpdates.size === 0) return;
    const updates = [...this.pendingStateUpdates.values()];
    this.pendingStateUpdates.clear();
    for (const u of updates) {
      try { this.hooks.onStateChanged(u); } catch { /* ignore */ }
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectAttempt += 1;
    const base = RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt - 1, RECONNECT_DELAYS_MS.length - 1)];
    const jitter = Math.floor(Math.random() * 300);
    const delay = base + jitter;
    this.store.setHaosConnection({ reconnectAttempt: this.reconnectAttempt, lastError: this.lastError });
    this.emitStatus();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private rejectPending(reason: string): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new HaosWsError(reason, "HAOS_HA_UNAVAILABLE"));
    }
    this.pending.clear();
    // 订阅式请求同样按 error 事件收尾,让上层 Promise 兜底 reject。
    for (const [, s] of this.pendingSubEvents) {
      clearTimeout(s.timer);
      try { s.onEvent({ type: "error", code: "HAOS_HA_UNAVAILABLE", message: reason }); } catch { /* ignore */ }
    }
    this.pendingSubEvents.clear();
  }

  /** 断掉当前 socket 但不触发自动重连(旧 socket 的 close 回调因 ws !== this.ws 被忽略)。 */
  private detachSocket(): void {
    this.clearAuthTimer();
    const ws = this.ws;
    this.ws = null;
    this.authenticated = false;
    this.syncing = false;
    this.rejectPending("HA 连接已重置");
    if (ws) {
      try { ws.removeAllListeners(); } catch { /* ignore */ }
      // 关闭尚未建连的 socket 时 ws 库可能异步 emit error;补一个空监听避免未捕获异常。
      try { ws.on("error", () => {}); } catch { /* ignore */ }
      try { ws.close(); } catch { /* ignore */ }
      try { ws.terminate(); } catch { /* ignore */ }
    }
  }
}
