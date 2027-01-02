// HAOS 接口封装(沿用全局 axios 实例:自动带 Authorization / x-mf-lang / x-mf-client-id)。
import api from "@/api";
import type { HaosDashboard, HaosDashboardResponse, HaosStatus } from "./types";

const BASE = "/rest/api/v1/haos";

export async function fetchHaosStatus(): Promise<HaosStatus> {
  const res = await api.get(`${BASE}/status`);
  const d = res.data || {};
  return {
    configured: !!d.configured,
    connected: !!d.connected,
    state: d.state || "unconfigured",
    haVersion: d.haVersion || "",
    lastError: d.lastError ?? null,
    lastSyncAt: d.lastSyncAt ?? null,
    reconnectAttempt: Number(d.reconnectAttempt ?? 0),
    entityCount: Number(d.entityCount ?? 0),
    areaCount: Number(d.areaCount ?? 0),
    toggleDomains: Array.isArray(d.toggleDomains) ? d.toggleDomains : [],
  };
}

export async function fetchHaosDashboard(): Promise<HaosDashboardResponse> {
  const res = await api.get(`${BASE}/dashboard`);
  const d = res.data || {};
  return { version: Number(d.version ?? 0), dashboard: d.dashboard || { views: [] } };
}

export async function putHaosDashboard(baseVersion: number, dashboard: HaosDashboard): Promise<{ version: number }> {
  const res = await api.put(`${BASE}/dashboard`, { baseVersion, dashboard });
  return { version: Number(res.data?.version ?? baseVersion + 1) };
}

export async function postEntityAction(entityId: string, action: string, value?: unknown): Promise<void> {
  const body: Record<string, unknown> = { action };
  if (value !== undefined) body.value = value;
  await api.post(`${BASE}/entities/${encodeURIComponent(entityId)}/actions`, body);
}

export async function postHaosReconnect(): Promise<void> {
  await api.post(`${BASE}/reconnect`);
}

/** 保存当前用户自己的 HA 连接设置(令牌只提交后端,响应不含令牌)。 */
export async function saveHaosUserConfig(input: {
  haUrl: string;
  haToken?: string;
  allowSelfSigned: boolean;
}): Promise<HaosStatus> {
  const res = await api.put(`${BASE}/config`, input);
  return normalizeStatus(res.data || {});
}

/** 清空当前用户的 HA 连接设置并断开。 */
export async function deleteHaosUserConfig(): Promise<HaosStatus> {
  const res = await api.delete(`${BASE}/config`);
  return normalizeStatus(res.data || {});
}

function normalizeStatus(d: Record<string, any>): HaosStatus {
  return {
    configured: !!d.configured,
    connected: !!d.connected,
    state: d.state || "unconfigured",
    haVersion: d.haVersion || "",
    lastError: d.lastError ?? null,
    lastSyncAt: d.lastSyncAt ?? null,
    reconnectAttempt: Number(d.reconnectAttempt ?? 0),
    entityCount: Number(d.entityCount ?? 0),
    areaCount: Number(d.areaCount ?? 0),
    toggleDomains: Array.isArray(d.toggleDomains) ? d.toggleDomains : [],
  };
}

/** 摄像头 HLS 代理入口(同源;hls.js 通过 xhrSetup 注入 CSRF 头 + 浏览器自动带 HttpOnly cookie)。 */
export function cameraStreamUrl(entityId: string): string {
  return `${BASE}/camera/${encodeURIComponent(entityId)}/hls/master.m3u8`;
}

/** 摄像头能力(对齐 HA camera/capabilities:frontend_stream_types 声明支持 hls/web_rtc)。 */
export async function fetchCameraCapabilities(entityId: string): Promise<{ frontend_stream_types: string[]; two_way_audio: boolean }> {
  const res = await api.get(`${BASE}/camera/${encodeURIComponent(entityId)}/capabilities`);
  const d = res.data || {};
  return {
    frontend_stream_types: Array.isArray(d.frontend_stream_types) ? d.frontend_stream_types.map(String) : [],
    two_way_audio: !!d.two_way_audio,
  };
}

/** WebRTC 客户端配置(ICE 服务器等,对齐 HA camera/webrtc/get_client_config)。 */
export async function fetchCameraWebRtcClientConfig(entityId: string): Promise<{ configuration: Record<string, unknown> }> {
  const res = await api.get(`${BASE}/camera/${encodeURIComponent(entityId)}/webrtc/client-config`);
  const d = res.data || {};
  return { configuration: d.configuration && typeof d.configuration === "object" ? d.configuration : {} };
}

/** WebRTC 协商(信令经 MF 中继,媒体走客户端↔HA 直连;answer+候选一次性返回)。 */
export async function postCameraWebRtcOffer(
  entityId: string,
  offer: string,
): Promise<{ session_id: string | null; answer: string; candidates: unknown[] }> {
  const res = await api.post(`${BASE}/camera/${encodeURIComponent(entityId)}/webrtc/offer`, { offer });
  const d = res.data || {};
  return {
    session_id: typeof d.session_id === "string" ? d.session_id : null,
    answer: typeof d.answer === "string" ? d.answer : "",
    candidates: Array.isArray(d.candidates) ? d.candidates : [],
  };
}

/** WebRTC 候选 trickle 中继(失败由调用方静默处理,ICE 有本地候选兜底)。 */
export async function postCameraWebRtcCandidate(entityId: string, sessionId: string, candidate: unknown): Promise<void> {
  await api.post(`${BASE}/camera/${encodeURIComponent(entityId)}/webrtc/candidate`, { session_id: sessionId, candidate });
}

/** 短时媒体票据(typ=media,1h,只读):给无法携带 CSRF 头的 <img> 摄像头流 URL 用。 */
export async function fetchMediaTicket(): Promise<string> {
  const res = await api.post("/rest/api/v1/auth/media-ticket");
  return typeof res.data?.ticket === "string" ? res.data.ticket : "";
}

/**
 * 摄像头 MJPEG 兜底流(对齐 HA 前端 computeMJPEGStreamUrl 的兜底路径):
 * 浏览器不支持流编解码(如无 HEVC 解码)时任何浏览器都能显示的画质兜底。
 * token 走媒体票据,img 标签无法携带 X-MF-Requested-With 头。
 */
export function cameraMjpegUrl(entityId: string, mediaTicket: string): string {
  return `${BASE}/camera/${encodeURIComponent(entityId)}/mjpeg?token=${encodeURIComponent(mediaTicket)}`;
}

/**
 * 摄像头单帧快照(对齐 HA 前端 hui-image.ts 的 UPDATE_INTERVAL = 10000 定时快照):
 * HLS 冷流未就绪/起流失败时的占位画面;token 走媒体票据,img 标签无法携带 CSRF 头。
 * bust 用于 10s 轮询时强制浏览器重新取图。
 */
export function cameraSnapshotUrl(entityId: string, mediaTicket: string, bust = 0): string {
  const base = `${BASE}/camera/${encodeURIComponent(entityId)}/snapshot?token=${encodeURIComponent(mediaTicket)}`;
  return bust ? `${base}&t=${bust}` : base;
}
