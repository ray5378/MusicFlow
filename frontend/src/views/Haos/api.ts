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

/** 摄像头 HLS 代理入口(同源;hls.js 通过 xhrSetup 注入 Authorization 头)。 */
export function cameraStreamUrl(entityId: string): string {
  return `${BASE}/camera/${encodeURIComponent(entityId)}/hls/master.m3u8`;
}
