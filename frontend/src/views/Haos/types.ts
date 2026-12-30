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
/** 卡片颜色:state(跟随状态)/none(无)/语义色板/#RRGGBB,与 HA 按钮卡片 color 一致。 */
export type HaosCardColor = "state" | "none" | "amber" | "red" | "orange" | "green" | "blue" | "purple" | "cyan" | (string & {});

export interface HaosRowOverride {
  name?: string;
  icon?: string;
}

export interface HaosCard {
  id: string;
  type: HaosCardType;
  title?: string;
  icon?: string;
  entities?: string[];
  rows?: Record<string, HaosRowOverride>;
  /** 图标墙显示项(对齐 HA 按钮卡片 show_name/show_state/show_icon/icon_height/color)。 */
  showName?: boolean;
  showState?: boolean;
  showIcon?: boolean;
  iconHeight?: number;
  color?: HaosCardColor;
}

export interface HaosView {
  id: string;
  title: string;
  cards: HaosCard[];
  /** 图标墙手动列数(1-12);缺省/null 表示自动(按 HA 最小列宽 320px 自适应)。 */
  columns?: number | null;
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
