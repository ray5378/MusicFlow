// DLNA GENA (General Event Notification Architecture) event subscription.
//
// Subscribes to a device's AVTransport + RenderingControl services so the
// device pushes state changes (play/pause/stop/seek/volume) to us instead of
// us polling every few seconds. This is the "correct" UPnP way to track device
// state and is what Music Assistant / async_upnp_client do.
//
// Flow:
//   1. POST a SUBSCRIBE request to the service's eventSubURL with a CALLBACK
//      header pointing at our /rest/dlna/event/:deviceId/:service endpoint.
//   2. The device sends NOTIFY requests to that URL whenever state changes,
//      with a <LastChange> XML payload describing the new state.
//   3. We parse LastChange, update the device status cache, and notify the
//      control layer (which forwards to the frontend's poll response).
//   4. We re-subscribe (SUBSCRIBE with SID) before the timeout expires.
//
// If subscription fails for any reason, control.ts's shouldPollDevice() will
// keep returning true and the frontend falls back to SOAP polling — exactly
// the resilience MA has (force_poll=True on UpnpError).
import http from "http";
import { EventEmitter } from "events";
import type { DlnaDevice } from "./deviceRegistry/types.js";
import { PlaybackState, type PlayerState } from "./player/types.js";
import { createLogger } from "../utils/logger.js";
// P2：device_list_changed 广播通道已抽到 services/deviceEvents.ts，此处仅转发。
import { emitDeviceListChanged as emitDeviceListChangedShared } from "./deviceEvents.js";

// P3/A3：原 `import { notifyTrackChanged } from "./control.js"` 是 native 反向依赖。
// 改为注入：native DLNA 控制层（若在场）在自己的模块初始化时注册；本模块不依赖任何协议实现。
let trackChangedHandler: ((deviceId: string) => void) | null = null;
export function setTrackChangedHandler(fn: ((deviceId: string) => void) | null): void {
  trackChangedHandler = fn;
}

const log = createLogger("GENA");

const AV_TRANSPORT = "urn:schemas-upnp-org:service:AVTransport:1";
const RENDERING_CONTROL = "urn:schemas-upnp-org:service:RenderingControl:1";
const SUBSCRIBE_TIMEOUT_SEC = 300; // 5 min; many devices cap at 1800
const RENEW_MARGIN_MS = 30_000;    // renew 30s before expiry

// Extracted eventSubURL: we didn't parse it in discovery, so derive it from
// the control URL (same path prefix, usually the device serves GENA on the
// same or adjacent path). We try the control URL itself first — most devices
// accept SUBSCRIBE on the control URL.
function deriveEventUrl(device: DlnaDevice, service: string): string | undefined {
  // Heuristic: many devices use the control URL for both SOAP and GENA.
  // If the description.xml exposed an eventSubURL we'd prefer it, but since
  // we only stored the control URL, fall back to it. This works on the
  // majority of renderers (Bose, Sonos, VLC, BubbleUPnP, etc.).
  return service === AV_TRANSPORT ? device.avTransportUrl : device.renderingControlUrl;
}

export interface DeviceEventState {
  state?: string;       // PLAYING / PAUSED_PLAYBACK / STOPPED / TRANSITIONING
  position?: number;
  duration?: number;
  volume?: number;
  muted?: boolean;      // RenderingControl Mute(设备侧静音,与 volume 相互独立)
  updatedAt: number;
}

/** UPnP 布尔量解析。标准写 "0"/"1",实测也有设备写 "false"/"true"(甚至带大小写)。 */
function parseUpnpBool(raw: string): boolean {
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

interface Subscription {
  deviceId: string;
  service: string;
  sid: string;          // subscription id assigned by device
  expiresAt: number;    // ms epoch
  renewTimer?: ReturnType<typeof setTimeout>;
}

class EventManager extends EventEmitter {
  private subs = new Map<string, Subscription>(); // key: deviceId|service
  private states = new Map<string, DeviceEventState>(); // key: deviceId
  private server?: http.Server;
  private listenPort = 0;
  private callbackBase = "";

  constructor() {
    super();
    // WS clients + queue manager + control layer may all subscribe; avoid
    // Node's default 10-listener warning.
    this.setMaxListeners(50);
  }

  /** Emit a device_list_changed event (called by control.ts refreshDevices).
   *  P2：实际广播走 services/deviceEvents.ts（peer.ts / ws 在那里订阅），
   *  本方法保留为转发入口，routes/api/* 的旧调用点零改动。 */
  emitDeviceListChanged(deviceCount: number): void {
    emitDeviceListChangedShared(deviceCount);
  }

  // Lazily start the HTTP server that receives NOTIFY messages. Bound to the
  // same port as the Hono app would be ideal, but to keep this self-contained
  // we use a separate lightweight server on a dynamic port. The device
  // connects back to us, so the port must be reachable from the LAN.
  private async ensureServer(): Promise<void> {
    if (this.server) return;
    this.server = http.createServer((req, res) => this.handleNotify(req, res));
    await new Promise<void>((resolve) => {
      this.server!.listen(0, "0.0.0.0", () => {
        const addr = this.server!.address();
        this.listenPort = typeof addr === "object" && addr ? addr.port : 0;
        resolve();
      });
    });
    // Determine our LAN callback base. We let the device call back to the
    // same host it sees for SOAP (its control URL host is our server), plus
    // this dynamic port. Fall back to DLNA_EVENT_PORT env if set.
    this.callbackBase = process.env.DLNA_EVENT_BASE_URL || "";
  }

  private handleNotify(req: http.IncomingMessage, res: http.ServerResponse) {
    if (req.method !== "NOTIFY") { res.statusCode = 405; res.end(); return; }
    const url = req.url || "";
    // /rest/dlna/event/:deviceId/:serviceIndex  (0=AVTransport,1=RenderingControl)
    const parts = url.split("/");
    const deviceId = parts[parts.length - 2];
    const svcIdx = parts[parts.length - 1];
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > 65536) req.destroy(); });
    req.on("end", () => {
      res.statusCode = 200;
      res.end();
      this.parseLastChange(deviceId, svcIdx, body);
    });
  }

  // Parse the <LastChange> payload and update cached state. AVTransport events
  // carry transport state + position; RenderingControl events carry volume.
  private parseLastChange(deviceId: string, svcIdx: string, body: string) {
    try {
      // The NOTIFY body is a propertyset: <e:propertyset><e:property><LastChange>
      //   &lt;Event xmlns=&quot;...&quot;&gt;&lt;InstanceID&gt;...&lt;/InstanceID&gt;&lt;/Event&gt;
      // </LastChange></e:property></e:propertyset>
      // LastChange content is XML-escaped, so we unescape it first.
      const lcMatch = body.match(/<LastChange>([\s\S]*?)<\/LastChange>/i);
      if (!lcMatch) return;
      const inner = lcMatch[1]
        .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"').replace(/&amp;/g, "&");
      const prev = this.states.get(deviceId) || { updatedAt: 0 };
      const st: DeviceEventState = { ...prev, updatedAt: Date.now() };
      if (svcIdx === "0") {
        // AVTransport —— 传输状态/进度/曲目。
        // UPnP 标准里这些标签用 `val="..."`(同 RenderingControl 的音量),
        // 但部分设备用 `value=`,两种写法都兼容(优先匹配 val=)。
        const pick = (tag: string): string | undefined => {
          const m = inner.match(new RegExp(`<${tag}\\b[^>]*?(?:val|value)="([^"]*)"`, "i"));
          return m?.[1];
        };
        const transportState = pick("TransportState");
        const relTime = pick("RelTime");
        const trackDur = pick("TrackDuration");
        const currentTrack = pick("CurrentTrackURI");
        if (transportState) st.state = transportState;
        if (relTime && relTime !== "NOT_IMPLEMENTED") st.position = parseHms(relTime);
        if (trackDur && trackDur !== "NOT_IMPLEMENTED") st.duration = parseHms(trackDur);
        // Detect a track change → reset the enqueue flag in control.ts so it
        // can preload the next track again.
        if (currentTrack && currentTrack !== this.lastTrackUri.get(deviceId)) {
          this.lastTrackUri.set(deviceId, currentTrack);
          trackChangedHandler?.(deviceId);
        }
      } else {
        // RenderingControl —— 音量。
        // UPnP 标准用 `val="50"`(RenderingControl LastChange),但部分设备用 `value="50"`,
        // 且 `channel` 可能出现在 `val` 前或后,也可能省略。这里两种写法、两种顺序都兼容,
        // 优先匹配 channel="Master",否则取第一个 Volume 标签。
        let volMatch =
          inner.match(/<Volume\b[^>]*?\bchannel="Master"[^>]*?(?:val|value)="(\d+)"/i) ||
          inner.match(/<Volume\b[^>]*?(?:val|value)="(\d+)"[^>]*?\bchannel="Master"/i);
        if (!volMatch) {
          volMatch = inner.match(/<Volume\b[^>]*?(?:val|value)="(\d+)"/i);
        }
        if (volMatch) st.volume = parseInt(volMatch[1], 10) || 0;

        // Mute —— 与 Volume 完全同构的解析(同样的 val/value、同样的 channel 顺序问题)。
        // 取值设备间不统一:标准是 "0"/"1",但也见过 "false"/"true"。
        let muteMatch =
          inner.match(/<Mute\b[^>]*?\bchannel="Master"[^>]*?(?:val|value)="([^"]*)"/i) ||
          inner.match(/<Mute\b[^>]*?(?:val|value)="([^"]*)"[^>]*?\bchannel="Master"/i);
        if (!muteMatch) {
          muteMatch = inner.match(/<Mute\b[^>]*?(?:val|value)="([^"]*)"/i);
        }
        if (muteMatch) st.muted = parseUpnpBool(muteMatch[1]);
      }
      this.states.set(deviceId, st);
      const prevState = prev.state;
      // debug:GENA 事件的落地结果。**进度"回退"的一个可能源头就在这里** ——
      // 设备把过期/乱序的 RelTime 用事件推回来,盖掉刚 seek 的位置。配合上层
      // [PlayerController][report] 的原始上报值,能直接看出是设备报错还是我们算错。
      log.debug(`[GENA] ${deviceId} svc=${svcIdx} state=${st.state ?? "-"}(prev ${prevState ?? "-"}) pos=${st.position ?? "-"} dur=${st.duration ?? "-"} vol=${st.volume ?? "-"}`);
      this.emit("state_changed", deviceId, st);
      // 不再 emit track_ended 直接触发 queue。改为上报 PlayerController,
      // 由上层去抖 + 状态迁移判断决策切歌(对照 MA:player 上报状态 → controller 决策)。
      this.reportToPlayerController(deviceId, st);
    } catch {
      // Malformed NOTIFY — ignore, we'll get the next one.
    }
  }

  private reportToPlayerController(deviceId: string, st: DeviceEventState): void {
    // 懒加载 PlayerController,避免循环依赖(eventing ↔ player 互引)
    import("./player/index.js").then(({ getPlayerController }) => {
      const ctrl = getPlayerController();
      const playerState: PlayerState = {
        playerId: `dlna:${deviceId}`,
        playbackState: this.mapState(st.state),
        position: st.position || 0,
        duration: st.duration || 0,
        mediaUri: this.lastTrackUri.get(deviceId),
        updatedAt: st.updatedAt,
      };
      ctrl.reportState(playerState);
    }).catch(() => {});
  }

  private mapState(state: string | undefined): PlaybackState {
    if (state === "PLAYING") return PlaybackState.PLAYING;
    if (state === "PAUSED_PLAYBACK") return PlaybackState.PAUSED;
    if (state === "TRANSITIONING") return PlaybackState.BUFFERING;
    return PlaybackState.IDLE;
  }

  private lastTrackUri = new Map<string, string>();

  // Subscribe to both AVTransport and RenderingControl events for a device.
  // Best-effort: any failure is swallowed and shouldPollDevice() will keep
  // returning true, so the frontend polls as a fallback.
  async subscribe(device: DlnaDevice): Promise<void> {
    await this.ensureServer();
    if (!this.callbackBase) {
      // Derive callback base from the device's own location (same host as us).
      try {
        const u = new URL(device.location);
        this.callbackBase = `http://${u.hostname}:${this.listenPort}`;
      } catch { return; }
    }
    const services = [
      { service: AV_TRANSPORT, idx: "0", url: deriveEventUrl(device, AV_TRANSPORT) },
      { service: RENDERING_CONTROL, idx: "1", url: deriveEventUrl(device, RENDERING_CONTROL) },
    ];
    for (const s of services) {
      if (!s.url) continue;
      const key = `${device.id}|${s.service}`;
      if (this.subs.has(key)) continue; // already subscribed or in progress
      try {
        await this.sendSubscribe(s.url, device.id, s.idx);
      } catch {
        // Subscription failed — control.ts's forcePoll stays true and polling continues.
      }
    }
  }

  private async sendSubscribe(eventUrl: string, deviceId: string, svcIdx: string): Promise<void> {
    const callback = `<${this.callbackBase}/rest/dlna/event/${deviceId}/${svcIdx}>`;
    const resp = await fetch(eventUrl, {
      method: "SUBSCRIBE",
      headers: {
        "CALLBACK": callback,
        "NT": "upnp:event",
        "TIMEOUT": `Second-${SUBSCRIBE_TIMEOUT_SEC}`,
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) throw new Error(`SUBSCRIBE failed: ${resp.status}`);
    const sid = resp.headers.get("sid") || "";
    if (!sid) throw new Error("no SID in response");
    const timeoutHeader = resp.headers.get("timeout") || "";
    const secMatch = timeoutHeader.match(/Second-(\d+)/i);
    const ttlSec = secMatch ? parseInt(secMatch[1], 10) : SUBSCRIBE_TIMEOUT_SEC;
    const key = `${deviceId}|${svcIdx === "0" ? AV_TRANSPORT : RENDERING_CONTROL}`;
    const expiresAt = Date.now() + ttlSec * 1000;
    const existing = this.subs.get(key);
    if (existing?.renewTimer) clearTimeout(existing.renewTimer);
    const sub: Subscription = { deviceId, service: key.split("|")[1], sid, expiresAt };
    // Schedule a renewal before expiry.
    const renewDelay = Math.max(ttlSec * 1000 - RENEW_MARGIN_MS, 30_000);
    sub.renewTimer = setTimeout(() => this.renew(eventUrl, deviceId, svcIdx).catch(() => {}), renewDelay);
    this.subs.set(key, sub);
  }

  private async renew(eventUrl: string, deviceId: string, svcIdx: string): Promise<void> {
    const key = `${deviceId}|${svcIdx === "0" ? AV_TRANSPORT : RENDERING_CONTROL}`;
    const sub = this.subs.get(key);
    if (!sub) return;
    try {
      const resp = await fetch(eventUrl, {
        method: "SUBSCRIBE",
        headers: { "SID": sub.sid, "TIMEOUT": `Second-${SUBSCRIBE_TIMEOUT_SEC}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!resp.ok) throw new Error(`renew failed: ${resp.status}`);
      const timeoutHeader = resp.headers.get("timeout") || "";
      const secMatch = timeoutHeader.match(/Second-(\d+)/i);
      const ttlSec = secMatch ? parseInt(secMatch[1], 10) : SUBSCRIBE_TIMEOUT_SEC;
      sub.expiresAt = Date.now() + ttlSec * 1000;
      const renewDelay = Math.max(ttlSec * 1000 - RENEW_MARGIN_MS, 30_000);
      if (sub.renewTimer) clearTimeout(sub.renewTimer);
      sub.renewTimer = setTimeout(() => this.renew(eventUrl, deviceId, svcIdx).catch(() => {}), renewDelay);
    } catch {
      // Renewal failed — drop the sub so shouldPollDevice() returns true and
      // we fall back to polling. A future castToDevice will try to re-subscribe.
      this.subs.delete(key);
    }
  }

  isSubscribed(deviceId: string): boolean {
    const key = `${deviceId}|${AV_TRANSPORT}`;
    const sub = this.subs.get(key);
    return !!sub && sub.expiresAt > Date.now();
  }

  // Merge cached event state into a status snapshot. Called by getDeviceStatus
  // so the frontend gets fresher-than-poll data when events are flowing.
  getEventState(deviceId: string): DeviceEventState | undefined {
    return this.states.get(deviceId);
  }

  /** 后端主动设音量后(HA→MusicFlow 方向),更新缓存并立刻发 WS 推送,
   * 让集成侧即时同步,不必等下一轮轮询。device 侧物理调音量由 GENA 事件驱动,
   * 走的是 parseLastChange 同一条路径。 */
  setVolume(deviceId: string, volume: number): void {
    const prev = this.states.get(deviceId) || { updatedAt: 0 };
    const st: DeviceEventState = { ...prev, volume, updatedAt: Date.now() };
    this.states.set(deviceId, st);
    this.emit("state_changed", deviceId, st);
  }

  /** 后端主动下发传输控制(play/pause/stop/seek,HA→MusicFlow 方向)后,
   * 立刻更新缓存并推 WS,让集成零延迟同步(与 setVolume 同机制,双向同步)。
   * state 取值与 GENA/UPnP 一致: PLAYING / PAUSED_PLAYBACK / STOPPED 等。 */
  setTransportState(deviceId: string, state: string): void {
    const prev = this.states.get(deviceId) || { updatedAt: 0 };
    const st: DeviceEventState = { ...prev, state, updatedAt: Date.now() };
    this.states.set(deviceId, st);
    this.emit("state_changed", deviceId, st);
  }

  /** 后端主动设静音后,立刻更新缓存并推 WS(与 setVolume 同机制)。 */
  setMuted(deviceId: string, muted: boolean): void {
    const prev = this.states.get(deviceId) || { updatedAt: 0 };
    const st: DeviceEventState = { ...prev, muted, updatedAt: Date.now() };
    this.states.set(deviceId, st);
    this.emit("state_changed", deviceId, st);
  }

  /** 定位进度即时推送(seek 后)。 */
  setPosition(deviceId: string, position: number): void {
    const prev = this.states.get(deviceId) || { updatedAt: 0 };
    const st: DeviceEventState = { ...prev, position, updatedAt: Date.now() };
    this.states.set(deviceId, st);
    // debug:seek 后我们主动把新位置写进事件缓存并推 WS。若 UI 随后又"退回"旧值,
    // 说明这条推送之后还有一条更陈旧的样本(轮询/GENA)把它盖了 —— 顺序在这两行日志里。
    log.debug(`[GENA][setPosition] ${deviceId} ${prev.position ?? "-"} → ${position}s(主动推送)`);
    this.emit("state_changed", deviceId, st);
  }

  unsubscribeAll(deviceId: string) {
    for (const key of Array.from(this.subs.keys())) {
      if (key.startsWith(deviceId + "|")) {
        const sub = this.subs.get(key)!;
        if (sub.renewTimer) clearTimeout(sub.renewTimer);
        // Best-effort UNSUBSCRIBE
        const eventUrl = ""; // we don't store the URL; device will time out the sub
        this.subs.delete(key);
        void eventUrl;
      }
    }
  }

  /** 孤儿清理:删除已不在设备表中的设备事件状态与曲目缓存(key=deviceId 只增不删,
   *  设备下线/删除后残留)。由 memory/pruneOrphans 定期调用。 */
  pruneOrphans(validDeviceIds: Set<string>): void {
    for (const k of this.states.keys()) if (!validDeviceIds.has(k)) this.states.delete(k);
    for (const k of this.lastTrackUri.keys()) if (!validDeviceIds.has(k)) this.lastTrackUri.delete(k);
  }
}

let instance: EventManager | null = null;
export function getEventManager(): EventManager {
  if (!instance) instance = new EventManager();
  return instance;
}

function parseHms(hms: string): number {
  const m = hms.match(/(\d+):(\d+):(\d+)/);
  if (!m) return 0;
  return parseInt(m[1]) * 3600 + parseInt(m[2]) * 60 + parseInt(m[3]);
}
