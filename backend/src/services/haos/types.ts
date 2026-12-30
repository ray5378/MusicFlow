// ==================== HAOS 类型定义 ====================
// 前后端共享的形态说明(后端严格校验用),与任务文档 §4.3/§4.10 保持一致。

export type HaosConnectionState = "unconfigured" | "connecting" | "connected" | "disconnected";

/** 规范化后的 HAOS 插件配置(令牌只在后端内存/配置库中存在)。 */
export interface HaosConfig {
  configured: boolean;
  /** HTTP(S) 基地址,已去尾部斜杠;未配置时为空串。 */
  url: string;
  /** WS(S) 基地址,已去尾部斜杠;未配置时为空串。 */
  wsUrl: string;
  token: string;
  allowSelfSigned: boolean;
  /** 配置不完整/非法时的可读原因(仅日志/诊断用,不含令牌)。 */
  error?: string;
}

/** 发给前端与快照的实体视图。 */
export interface HaEntityView {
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
  /** HA 服务表中存在 turn_on/turn_off/toggle 之一的域(供前端决定未知域的通用开关)。 */
  toggleDomains?: string[];
}

export interface HaosSnapshot {
  entities: HaEntityView[];
  areas: HaArea[];
  haVersion: string;
  lastSyncAt: string | null;
}

/** HA 服务表:domain -> serviceName -> 服务定义(仅用于校验服务是否存在)。 */
export type HaServicesMap = Record<string, Record<string, any>>;

/** 仪表板卡片类型(分区级独立卡片 tile/entities/heading/button/camera + 网格卡片 grid)。 */
export type HaosCardType = "tile" | "entities" | "heading" | "button" | "camera" | "grid";

export const HAOS_CARD_TYPES: readonly HaosCardType[] = ["tile", "entities", "heading", "button", "camera", "grid"];
/** 网格卡片内部允许的子卡片类型:只收 1×1 小按钮(tile/button),摄像头/媒体播放器等占多行多列的卡片不能放进去。 */
export const HAOS_GRID_CHILD_TYPES: readonly HaosCardType[] = ["tile", "button"];
export const HAOS_ENTITY_ID_RE = /^[a-z0-9_]+\.[a-z0-9_]+$/;
export const HAOS_MDI_ICON_RE = /^mdi:[a-z0-9-]+$/;

/** 图标墙/网格卡片列数范围(对齐 HA 12 列网格;视图缺省/null = 自动按容器宽度推导)。 */
export const HAOS_ICON_WALL_MIN_COLUMNS = 1;
export const HAOS_ICON_WALL_MAX_COLUMNS = 12;

/** 卡片颜色:跟随状态 / 无 / 语义色板 / 自定义 hex(仅卡片级,与 HA 按钮卡片 color 语义一致)。 */
export const HAOS_COLOR_KEYS = ["state", "none", "amber", "red", "orange", "green", "blue", "purple", "cyan"] as const;
export const HAOS_COLOR_HEX_RE = /^#[0-9a-fA-F]{6}$/;
