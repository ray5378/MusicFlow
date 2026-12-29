// HAOS 前端类型定义(与 backend/src/services/haos/types.ts 对齐)。
export type HaosConnectionState = "unconfigured" | "connecting" | "connected" | "disconnected";

export interface HaEntity {
  entity_id: string;
  domain: string;
  state: string;
  attributes: Record<string, any>;
  last_changed: string;
  last_updated: string;
  name: string;
  area_id: string | null;
  area_name: string | null;
  hidden: boolean;
  disabled: boolean;
}

export interface HaArea {
  area_id: string;
  name: string;
}

export interface HaosStatus {
  configured: boolean;
  connected: boolean;
  state: HaosConnectionState;
  haVersion: string;
  lastError: string | null;
  lastSyncAt: string | null;
  reconnectAttempt: number;
  entityCount: number;
  areaCount: number;
  toggleDomains?: string[];
}

export type HaosCardType = "tile" | "entities" | "heading" | "button" | "camera";

export interface HaosRowOverride {
  name?: string;
  icon?: string;
}

export interface HaosCard {
  id: string;
  type: HaosCardType;
  x: number;
  y: number;
  w: number;
  h: number;
  title?: string;
  icon?: string;
  entities?: string[];
  rows?: Record<string, HaosRowOverride>;
}

export interface HaosView {
  id: string;
  title: string;
  cards: HaosCard[];
}

export interface HaosEntityOverride {
  name?: string;
  icon?: string;
}

export interface HaosDashboard {
  views: HaosView[];
  entityOverrides?: Record<string, HaosEntityOverride>;
}

export interface HaosStateChangedMessage {
  type: "haos_state_changed";
  entity_id: string;
  state: string;
  attributes: Record<string, any>;
  last_changed: string;
  last_updated: string;
}

export interface HaosStatusMessage extends HaosStatus {
  type: "haos_status";
}

export interface HaosSnapshotMessage {
  type: "haos_snapshot";
  entities: HaEntity[];
  areas: HaArea[];
  haVersion: string;
  lastSyncAt: string | null;
}

export type HaosWsMessage = HaosStatusMessage | HaosSnapshotMessage | HaosStateChangedMessage | { type: string; [k: string]: any };

export interface HaosDashboardResponse {
  version: number;
  dashboard: HaosDashboard;
}
