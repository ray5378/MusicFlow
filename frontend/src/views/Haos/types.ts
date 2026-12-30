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

/**
 * 卡片类型(对齐 HA sections 视图):
 * tile/button/entities/heading/camera 为分区级独立卡片;grid 为网格卡片(内部只放 1×1 的 tile/button)。
 */
export type HaosCardType = "tile" | "entities" | "heading" | "button" | "camera" | "grid";
/** 网格卡片内允许的子卡片类型:只收 1×1 小按钮,摄像头/媒体播放器等占多行多列的大块卡片不能放进去。 */
export type HaosGridChildType = "tile" | "button";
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
  /** grid 卡片列数(1-12,默认 3;对齐 HA grid card columns)。 */
  columns?: number;
  /** grid 卡片是否等宽等高方格(默认 true;对齐 HA grid card square)。 */
  square?: boolean;
  /** grid 卡片内的子卡片:只允许 tile / button(1×1 小按钮,不可嵌套)。 */
  cards?: HaosCard[];
}

/** 分区(对齐 HA sections 视图):匿名列块,无标题字段;自身是一组卡片。 */
export interface HaosSection {
  id: string;
  cards: HaosCard[];
}

export interface HaosView {
  id: string;
  title: string;
  /** 分区列表:PC 端从左到右并排,每行最多 4 个(按 HA 320px 最小列宽公式)。 */
  sections: HaosSection[];
  /** 分区内独立卡片网格列数(1-12);缺省/null 表示自动(按 HA 最小列宽 320px 自适应)。 */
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
