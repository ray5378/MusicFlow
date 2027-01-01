// HAOS HA 客户端单测:mock HA WebSocket 服务器验证连接/认证/快照/实时推送/重连/令牌不落日志。
import "../plugins/_env.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { HaClient } from "../../src/services/haos/haClient.js";
import {
  getHaosEntity,
  getHaosStatus,
  resetHaosStoreForTest,
} from "../../src/services/haos/store.js";
import type { HaEntityView, HaosConfig, HaosSnapshot, HaosStatus } from "../../src/services/haos/types.js";

interface MockHaOptions {
  validToken?: string;
  haVersion?: string;
  states?: any[];
  services?: any[];
  areas?: any[];
  devices?: any[];
  entityRegistry?: any[];
  /** camera/stream 命令返回的 HLS 地址;不设置则按"无流"返回错误。 */
  cameraStreamUrl?: string;
  /** camera/capabilities 返回;不设置则按 unknown_command 返回错误。 */
  cameraCapabilities?: any;
  /** camera/webrtc/get_client_config 返回的 configuration。 */
  webrtcClientConfig?: any;
  /** camera/webrtc/offer 回传的 answer SDP;不设置则不回 answer。 */
  webrtcAnswer?: string;
  /** camera/webrtc/offer 回传的候选列表。 */
  webrtcCandidates?: any[];
  /** camera/webrtc/offer 回传 error 事件时的 code/message。 */
  webrtcError?: { code: string; message: string };
}

class MockHa {
  wss: WebSocketServer;
  ready: Promise<void>;
  connections: WebSocket[] = [];
  requests: Array<{ type: string; [k: string]: any }> = [];
  authTokens: string[] = [];
  candidateRelays: Array<{ entity_id: string; session_id: string; candidate: any }> = [];
  options: MockHaOptions;
  private alive = new Set<WebSocket>();

  constructor(options: MockHaOptions = {}) {
    this.options = options;
    this.wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    this.ready = new Promise<void>((resolve) => this.wss.once("listening", () => resolve()));
    this.wss.on("connection", (ws) => {
      this.connections.push(ws);
      this.alive.add(ws);
      ws.on("close", () => this.alive.delete(ws));
      ws.send(JSON.stringify({ type: "auth_required", ha_version: this.options.haVersion || "2025.1.0" }));
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === "auth") {
          this.authTokens.push(msg.access_token);
          if (msg.access_token === (this.options.validToken ?? "good-token")) {
            ws.send(JSON.stringify({ type: "auth_ok", ha_version: this.options.haVersion || "2025.1.0" }));
          } else {
            ws.send(JSON.stringify({ type: "auth_invalid", message: "Invalid access token" }));
          }
          return;
        }
        this.requests.push(msg);
        const result = (r: any) => ws.send(JSON.stringify({ id: msg.id, type: "result", success: true, result: r }));
        switch (msg.type) {
          case "get_states":
            return result(this.options.states ?? []);
          case "config/area_registry/list":
            return result(this.options.areas ?? []);
          case "config/device_registry/list":
            return result(this.options.devices ?? []);
          case "config/entity_registry/list":
            return result(this.options.entityRegistry ?? []);
          case "get_services":
            return result(this.options.services ?? []);
          case "subscribe_events":
            return result(null);
          case "call_service":
            return result(null);
          case "camera/stream":
            if (this.options.cameraStreamUrl) return result({ url: this.options.cameraStreamUrl });
            return ws.send(JSON.stringify({ id: msg.id, type: "result", success: false, error: { code: "not_supported", message: "Camera does not support stream" } }));
          case "camera/capabilities":
            if (this.options.cameraCapabilities !== undefined) return result(this.options.cameraCapabilities);
            return ws.send(JSON.stringify({ id: msg.id, type: "result", success: false, error: { code: "not_supported", message: "no caps" } }));
          case "camera/webrtc/get_client_config":
            return result({ configuration: this.options.webrtcClientConfig ?? {} });
          case "camera/webrtc/candidate":
            this.candidateRelays.push({ entity_id: msg.entity_id, session_id: msg.session_id, candidate: msg.candidate });
            return result(null);
          case "camera/webrtc/offer": {
            ws.send(JSON.stringify({ id: msg.id, type: "result", success: true, result: null }));
            if (this.options.webrtcError) {
              ws.send(JSON.stringify({ id: msg.id, type: "event", event: { type: "error", code: this.options.webrtcError.code, message: this.options.webrtcError.message } }));
              return;
            }
            ws.send(JSON.stringify({ id: msg.id, type: "event", event: { type: "session", session_id: "sess-1" } }));
            if (this.options.webrtcAnswer !== undefined) {
              ws.send(JSON.stringify({ id: msg.id, type: "event", event: { type: "answer", answer: this.options.webrtcAnswer } }));
              for (const c of this.options.webrtcCandidates ?? []) {
                ws.send(JSON.stringify({ id: msg.id, type: "event", event: { type: "candidate", candidate: c } }));
              }
            }
            return;
          }
          default:
            return ws.send(JSON.stringify({ id: msg.id, type: "result", success: false, error: { code: "unknown_command", message: "unknown" } }));
        }
      });
    });
  }

  get port(): number {
    return (this.wss.address() as any).port;
  }

  url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  pushStateChanged(entityId: string, state: string, attributes: Record<string, any> = {}) {
    const payload = {
      type: "event",
      event: {
        event_type: "state_changed",
        data: {
          entity_id: entityId,
          new_state: { entity_id: entityId, state, attributes, last_changed: "2026-01-01T00:00:00Z", last_updated: "2026-01-01T00:00:00Z" },
        },
      },
    };
    for (const ws of this.alive) ws.send(JSON.stringify(payload));
  }

  closeAll() {
    for (const ws of this.connections) { try { ws.terminate(); } catch { /* ignore */ } }
  }

  async dispose() {
    for (const ws of this.connections) { try { ws.terminate(); } catch { /* ignore */ } }
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}

async function waitFor<T>(fn: () => T | undefined | null | false, timeoutMs = 4000, interval = 20): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = fn();
    if (v) return v as T;
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error("waitFor timeout");
}

function cfgFor(ha: MockHa, token = "good-token"): HaosConfig {
  return { configured: true, url: ha.url(), wsUrl: ha.url().replace("http", "ws"), token, allowSelfSigned: false };
}

let mock: MockHa | null = null;
let client: HaClient | null = null;

beforeEach(() => {
  resetHaosStoreForTest();
});

afterEach(async () => {
  try { client?.stop(); } catch { /* ignore */ }
  client = null;
  if (mock) { await mock.dispose(); mock = null; }
  resetHaosStoreForTest();
});

describe("HaClient 连接与同步", () => {
  it("认证成功后拉取快照/注册表/服务并订阅 state_changed;合并区域/隐藏/占位实体", async () => {
    mock = new MockHa({
      states: [
        { entity_id: "light.living_room", state: "on", attributes: { friendly_name: "客厅灯", brightness: 200 }, last_changed: "c1", last_updated: "u1" },
        { entity_id: "switch.hidden_sw", state: "off", attributes: {}, last_changed: "c", last_updated: "u" },
        { entity_id: "sensor.temp", state: "23.5", attributes: { unit_of_measurement: "°C" }, last_changed: "c", last_updated: "u" },
      ],
      areas: [{ area_id: "a1", name: "客厅" }],
      devices: [{ id: "d1", area_id: "a1", name: "面板" }],
      entityRegistry: [
        { entity_id: "light.living_room", device_id: "d1", area_id: null, hidden_by: null, disabled_by: null, name: null, original_name: "Light" },
        { entity_id: "switch.hidden_sw", device_id: null, area_id: null, hidden_by: "user", disabled_by: null, name: "隐藏开关" },
        { entity_id: "switch.disabled_sw", device_id: null, area_id: "a1", hidden_by: null, disabled_by: "user", name: "禁用开关" },
      ],
      services: [{ domain: "light", services: { turn_on: {} } }, { domain: "switch", services: { turn_on: {}, turn_off: {} } }],
      haVersion: "2025.3.4",
    });
    await mock.ready;
    const snapshots: HaosSnapshot[] = [];
    const statuses: HaosStatus[] = [];
    const changes: HaEntityView[] = [];
    let cfg = cfgFor(mock);
    client = new HaClient({
      getConfig: () => cfg,
      onStatus: (s) => statuses.push(s),
      onSnapshot: (s) => snapshots.push(s),
      onStateChanged: (e) => changes.push(e),
    });
    client.start();

    const snap = await waitFor(() => snapshots[0]);
    expect(snap.haVersion).toBe("2025.3.4");
    const ent = Object.fromEntries(snap.entities.map((e) => [e.entity_id, e]));
    // 实体优先 → 设备区域 → 区域名
    expect(ent["light.living_room"].area_id).toBe("a1");
    expect(ent["light.living_room"].area_name).toBe("客厅");
    expect(ent["light.living_room"].name).toBe("客厅灯");
    expect(ent["light.living_room"].domain).toBe("light");
    // 隐藏/禁用实体:即使无 state 也补占位条目
    expect(ent["switch.hidden_sw"].hidden).toBe(true);
    expect(ent["switch.hidden_sw"].state).toBe("off");
    expect(ent["switch.disabled_sw"].disabled).toBe(true);
    expect(ent["switch.disabled_sw"].state).toBe("unavailable");
    expect(ent["switch.disabled_sw"].area_name).toBe("客厅");
    expect(mock.authTokens).toEqual(["good-token"]);
    expect(mock.requests.some((r) => r.type === "subscribe_events" && r.event_type === "state_changed")).toBe(true);
    expect(getHaosStatus().connected).toBe(true);
    expect(getHaosStatus().entityCount).toBe(4);
    expect(getHaosStatus().areaCount).toBe(1);

    // state_changed 增量(150ms 防抖后推送)
    mock.pushStateChanged("light.living_room", "off", { friendly_name: "客厅灯", brightness: 0 });
    const change = await waitFor(() => changes.find((c) => c.entity_id === "light.living_room" && c.state === "off"));
    expect(change.attributes.brightness).toBe(0);
    expect(getHaosEntity("light.living_room")?.state).toBe("off");

    // call_service 透传
    const res = await client.callService("light", "turn_on", { entity_id: "light.living_room", brightness: 100 });
    expect(res).toBeNull();
    const last = mock.requests[mock.requests.length - 1];
    expect(last).toMatchObject({ type: "call_service", domain: "light", service: "turn_on", service_data: { entity_id: "light.living_room", brightness: 100 } });
  });

  it("认证失败:记录可读错误且不泄露令牌,不进入 connected", async () => {
    mock = new MockHa({ validToken: "expected-token" });
    await mock.ready;
    const statuses: HaosStatus[] = [];
    const snapshots: HaosSnapshot[] = [];
    const badToken = "super-secret-bad-token";
    client = new HaClient({
      getConfig: () => cfgFor(mock!, badToken),
      onStatus: (s) => statuses.push(s),
      onSnapshot: (s) => snapshots.push(s),
      onStateChanged: () => {},
    });
    client.start();
    await waitFor(() => statuses.find((s) => s.lastError && /认证失败/.test(s.lastError)));
    expect(getHaosStatus().connected).toBe(false);
    expect(snapshots.length).toBe(0);
    for (const s of statuses) {
      expect(JSON.stringify(s)).not.toContain(badToken);
    }
  });

  it("断线后自动重连并重新下发快照", async () => {
    mock = new MockHa({ states: [{ entity_id: "switch.a", state: "off", attributes: {} }] });
    await mock.ready;
    const snapshots: HaosSnapshot[] = [];
    const statuses: HaosStatus[] = [];
    client = new HaClient({
      getConfig: () => cfgFor(mock!),
      onStatus: (s) => statuses.push(s),
      onSnapshot: (s) => snapshots.push(s),
      onStateChanged: () => {},
    });
    client.start();
    await waitFor(() => snapshots.length >= 1);
    expect(mock.connections.length).toBe(1);

    // 服务端强制断开 → 1s 退避后重连
    mock.closeAll();
    await waitFor(() => statuses.find((s) => s.connected === false && s.reconnectAttempt >= 1));
    await waitFor(() => snapshots.length >= 2, 5000);
    expect(mock.connections.length).toBeGreaterThanOrEqual(2);
    expect(getHaosStatus().connected).toBe(true);
    expect(getHaosStatus().reconnectAttempt).toBe(0);

    // reload 立即重连(配置变更)
    client.reload();
    await waitFor(() => snapshots.length >= 3, 4000);
    expect(mock.authTokens.length).toBeGreaterThanOrEqual(3);
  });

  it("getCameraStreamUrl 走 camera/stream 命令;不支持流时抛 HAOS_CAMERA_NO_STREAM", async () => {
    mock = new MockHa({ cameraStreamUrl: "/api/hls/abc/master_playlist.m3u8" });
    await mock.ready;
    const snapshots: HaosSnapshot[] = [];
    client = new HaClient({
      getConfig: () => cfgFor(mock!),
      onStatus: () => {},
      onSnapshot: (s) => snapshots.push(s),
      onStateChanged: () => {},
    });
    client.start();
    await waitFor(() => snapshots.length >= 1);
    const url = await client.getCameraStreamUrl("camera.front");
    expect(url).toBe("/api/hls/abc/master_playlist.m3u8");
    const req = mock.requests.find((r) => r.type === "camera/stream");
    expect(req).toMatchObject({ type: "camera/stream", entity_id: "camera.front", format: "hls" });
    // 不能用 call_service camera.stream(真实 HA 无此服务)
    expect(mock.requests.some((r) => r.type === "call_service" && r.service === "stream")).toBe(false);

    // 无流响应 → HAOS_CAMERA_NO_STREAM
    await mock.dispose();
    mock = new MockHa({});
    await mock.ready;
    const snapshots2: HaosSnapshot[] = [];
    client.stop();
    client = new HaClient({
      getConfig: () => cfgFor(mock!),
      onStatus: () => {},
      onSnapshot: (s) => snapshots2.push(s),
      onStateChanged: () => {},
    });
    client.start();
    await waitFor(() => snapshots2.length >= 1);
    await expect(client.getCameraStreamUrl("camera.unsupported")).rejects.toMatchObject({ code: "HAOS_CAMERA_NO_STREAM" });
  });

  it("未配置时不发起连接,状态保持 unconfigured", async () => {
    mock = new MockHa();
    await mock.ready;
    const statuses: HaosStatus[] = [];
    client = new HaClient({
      getConfig: () => ({ configured: false, url: "", wsUrl: "", token: "", allowSelfSigned: false }),
      onStatus: (s) => statuses.push(s),
      onSnapshot: () => {},
      onStateChanged: () => {},
    });
    client.start();
    await waitFor(() => statuses.length >= 1);
    expect(statuses[statuses.length - 1].configured).toBe(false);
    expect(statuses[statuses.length - 1].state).toBe("unconfigured");
    expect(mock.connections.length).toBe(0);
  });
});

describe("HaClient WebRTC/摄像头能力(对齐 HA camera/webrtc 信令)", () => {
  it("camera/capabilities 剥离 web_rtc（诊断 kill switch）并透传其余", async () => {
    mock = new MockHa({ cameraCapabilities: { frontend_stream_types: ["web_rtc", "hls"], two_way_audio: false } });
    await mock.ready;
    let cfg = cfgFor(mock);
    client = new HaClient({ getConfig: () => cfg, onStatus: () => {}, onSnapshot: () => {}, onStateChanged: () => {} });
    client.start();
    await waitFor(() => client?.isConnected());
    const caps = await client.getCameraCapabilities("camera.front");
    // 诊断 kill switch：服务端剥离 web_rtc（见 haClient.getCameraCapabilities 注释）。
    expect(caps.frontend_stream_types).toEqual(["hls"]);
    expect(caps.two_way_audio).toBe(false);
  });

  it("webrtcOffer 一次性收集 answer+候选;候选经 candidate 中继转发", async () => {
    mock = new MockHa({
      webrtcAnswer: "v=0\r\no=- answer\r\ns=-\r\n",
      webrtcCandidates: [{ candidate: "candidate:1 udp 1.2.3.4 5000 typ host", sdpMid: "0" }],
    });
    await mock.ready;
    let cfg = cfgFor(mock);
    client = new HaClient({ getConfig: () => cfg, onStatus: () => {}, onSnapshot: () => {}, onStateChanged: () => {} });
    client.start();
    await waitFor(() => client?.isConnected());
    const res = await client.webrtcOffer("camera.front", "v=0\r\no=- offer\r\n", 200);
    expect(res.session_id).toBe("sess-1");
    expect(res.answer).toContain("o=- answer");
    expect(res.candidates).toHaveLength(1);
    await client.sendWebRtcCandidate("camera.front", "sess-1", { candidate: "candidate:9 udp typ host" });
    await waitFor(() => mock.candidateRelays.length > 0);
    expect(mock.candidateRelays[0]).toMatchObject({ entity_id: "camera.front", session_id: "sess-1" });
    expect(mock.requests.some((r) => r.type === "camera/webrtc/offer")).toBe(true);
  });

  it("webrtcOffer 收到 error 事件时 reject(带 HA 原始信息)", async () => {
    mock = new MockHa({ webrtcError: { code: "webrtc_setup_failed", message: "no support" } });
    await mock.ready;
    let cfg = cfgFor(mock);
    client = new HaClient({ getConfig: () => cfg, onStatus: () => {}, onSnapshot: () => {}, onStateChanged: () => {} });
    client.start();
    await waitFor(() => client?.isConnected());
    await expect(client.webrtcOffer("camera.front", "v=0\r\no=- offer\r\n", 200)).rejects.toThrow(/no support/);
  });

  it("getWebRtcClientConfig 返回 HA 的 RTCConfiguration", async () => {
    mock = new MockHa({ webrtcClientConfig: { iceServers: [{ urls: "stun:stun.home-assistant.io:3478" }] } });
    await mock.ready;
    let cfg = cfgFor(mock);
    client = new HaClient({ getConfig: () => cfg, onStatus: () => {}, onSnapshot: () => {}, onStateChanged: () => {} });
    client.start();
    await waitFor(() => client?.isConnected());
    const cc = await client.getWebRtcClientConfig("camera.front");
    expect(cc.configuration.iceServers).toHaveLength(1);
  });
});
