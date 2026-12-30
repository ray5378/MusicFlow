// ==================== HAOS 内存快照(实体 / 区域 / 服务 / 连接状态) ====================
// 每个用户会话持有独立 HaosStore 实例,避免不同 HA 连接的实体/状态互相串台。
// 文件底部的模块级导出仅为兼容旧单测(委托给 defaultHaosStore),生产代码一律使用实例。
// 这里不直接碰网络/WS,仅做数据合并与状态查询,便于单测。
import type {
  HaArea,
  HaEntityView,
  HaosConnectionState,
  HaosSnapshot,
  HaosStatus,
  HaServicesMap,
} from "./types.js";

interface EntityMeta {
  area_id: string | null;
  area_name: string | null;
  hidden: boolean;
  disabled: boolean;
  reg_name: string | null;
}

export interface RawHaState {
  entity_id: string;
  state: string;
  attributes?: Record<string, any>;
  last_changed?: string;
  last_updated?: string;
}

export interface RawEntityRegistryEntry {
  entity_id: string;
  device_id?: string | null;
  area_id?: string | null;
  hidden_by?: string | null;
  disabled_by?: string | null;
  name?: string | null;
  original_name?: string | null;
}

export interface RawDeviceRegistryEntry {
  id: string;
  area_id?: string | null;
  name?: string | null;
}

export interface RawAreaRegistryEntry {
  area_id: string;
  name: string;
}

export interface SnapshotInput {
  states: RawHaState[];
  entityRegistry?: RawEntityRegistryEntry[];
  deviceRegistry?: RawDeviceRegistryEntry[];
  areas?: RawAreaRegistryEntry[];
  services?: HaServicesMap;
  haVersion?: string;
}

function emptyStatus(): HaosStatus {
  return {
    configured: false,
    connected: false,
    state: "unconfigured",
    haVersion: "",
    lastError: null,
    lastSyncAt: null,
    reconnectAttempt: 0,
    entityCount: 0,
    areaCount: 0,
  };
}

function domainOf(entityId: string): string {
  const i = entityId.indexOf(".");
  return i > 0 ? entityId.slice(0, i) : entityId;
}

/** 本地化名称优先级:HA friendly_name > 实体注册表 name > original_name > entity_id。 */
function displayName(entityId: string, attributes: Record<string, any>, meta?: EntityMeta): string {
  const fn = attributes?.friendly_name;
  if (typeof fn === "string" && fn.trim()) return fn;
  if (meta?.reg_name) return meta.reg_name;
  return entityId;
}

function buildView(entityId: string, raw: Omit<RawHaState, "entity_id"> | null, meta?: EntityMeta): HaEntityView {
  const attributes = raw?.attributes && typeof raw.attributes === "object" ? raw.attributes : {};
  const m = meta ?? { area_id: null, area_name: null, hidden: false, disabled: false, reg_name: null };
  return {
    entity_id: entityId,
    domain: domainOf(entityId),
    state: raw?.state ?? "unavailable",
    attributes,
    last_changed: raw?.last_changed ?? "",
    last_updated: raw?.last_updated ?? "",
    name: displayName(entityId, attributes, m),
    area_id: m.area_id,
    area_name: m.area_name,
    hidden: m.hidden,
    disabled: m.disabled,
  };
}

export class HaosStore {
  private entities = new Map<string, HaEntityView>();
  private metas = new Map<string, EntityMeta>();
  private areas: HaArea[] = [];
  private services: HaServicesMap = {};
  private status: HaosStatus = emptyStatus();

  /** 用一次完整快照(重)建内存状态:实体注册表 → 设备/区域归属 → 合并 states。 */
  applyHaosSnapshot(input: SnapshotInput): void {
    const areaById = new Map<string, string>();
    this.areas = [];
    for (const a of input.areas ?? []) {
      if (!a || typeof a.area_id !== "string") continue;
      const name = typeof a.name === "string" && a.name ? a.name : a.area_id;
      this.areas.push({ area_id: a.area_id, name });
      areaById.set(a.area_id, name);
    }
    this.areas.sort((a, b) => a.name.localeCompare(b.name));

    const deviceArea = new Map<string, string>();
    for (const d of input.deviceRegistry ?? []) {
      if (d && typeof d.id === "string" && typeof d.area_id === "string" && d.area_id) {
        deviceArea.set(d.id, d.area_id);
      }
    }

    const newMetas = new Map<string, EntityMeta>();
    const newEntities = new Map<string, HaEntityView>();

    // 1) 实体注册表:区域归属(实体优先,其次设备)、隐藏/禁用、注册表名称。
    for (const reg of input.entityRegistry ?? []) {
      if (!reg || typeof reg.entity_id !== "string") continue;
      const areaId = reg.area_id || (reg.device_id ? deviceArea.get(reg.device_id) : null) || null;
      const regName = typeof reg.name === "string" && reg.name.trim()
        ? reg.name
        : typeof reg.original_name === "string" && reg.original_name.trim()
          ? reg.original_name
          : null;
      const meta: EntityMeta = {
        area_id: areaId,
        area_name: areaId ? (areaById.get(areaId) ?? null) : null,
        hidden: !!reg.hidden_by,
        disabled: !!reg.disabled_by,
        reg_name: regName,
      };
      newMetas.set(reg.entity_id, meta);
    }

    // 2) 全量状态。
    for (const st of input.states ?? []) {
      if (!st || typeof st.entity_id !== "string") continue;
      newEntities.set(st.entity_id, buildView(st.entity_id, st, newMetas.get(st.entity_id)));
    }

    // 3) 注册表里存在但 get_states 没有的实体(隐藏/禁用常见):补占位条目,
    //    选择器打开「显示已隐藏/已禁用」时可见,状态记为 unavailable。
    for (const [entityId, meta] of newMetas) {
      if (newEntities.has(entityId)) continue;
      if (!meta.hidden && !meta.disabled) continue;
      newEntities.set(entityId, buildView(entityId, null, meta));
    }

    this.entities = newEntities;
    this.metas = newMetas;
    if (input.services) this.services = input.services;
    if (input.haVersion !== undefined) this.status.haVersion = input.haVersion;
    this.status.lastSyncAt = new Date().toISOString();
    this.status.entityCount = this.entities.size;
    this.status.areaCount = this.areas.length;
  }

  /** 单个实体状态变化(state_changed 事件)。返回合并后的实体视图。 */
  applyStateChange(raw: RawHaState): HaEntityView {
    const meta = this.metas.get(raw.entity_id);
    const view = buildView(raw.entity_id, raw, meta);
    this.entities.set(raw.entity_id, view);
    this.status.entityCount = this.entities.size;
    return view;
  }

  removeEntityState(entityId: string): HaEntityView | null {
    const existing = this.entities.get(entityId);
    if (!existing) return null;
    const next = { ...existing, state: "unavailable", attributes: {}, last_changed: new Date().toISOString(), last_updated: new Date().toISOString() };
    this.entities.set(entityId, next);
    return next;
  }

  /** 仅在建连初始化阶段使用:服务表决定未知域是否可通用开关/动作是否可用。 */
  setHaosServices(next: HaServicesMap): void {
    this.services = next && typeof next === "object" ? next : {};
  }
  getHaosServices(): HaServicesMap {
    return this.services;
  }

  /** 服务表中含开关类服务(turn_on/turn_off/toggle)的域列表。 */
  getHaosToggleDomains(): string[] {
    const out: string[] = [];
    for (const [domain, svcs] of Object.entries(this.services)) {
      if (!svcs || typeof svcs !== "object") continue;
      if (
        Object.prototype.hasOwnProperty.call(svcs, "turn_on") ||
        Object.prototype.hasOwnProperty.call(svcs, "turn_off") ||
        Object.prototype.hasOwnProperty.call(svcs, "toggle")
      ) {
        out.push(domain);
      }
    }
    return out.sort();
  }

  setHaosConnection(patch: Partial<Pick<HaosStatus, "configured" | "connected" | "state" | "haVersion" | "lastError" | "lastSyncAt" | "reconnectAttempt">>): void {
    this.status = { ...this.status, ...patch };
    this.status.entityCount = this.entities.size;
    this.status.areaCount = this.areas.length;
  }

  /** 连接状态 + 计数视图(复制一份,避免调用方改内部状态)。 */
  getHaosStatus(): HaosStatus {
    return { ...this.status, entityCount: this.entities.size, areaCount: this.areas.length };
  }

  getHaosSnapshot(): HaosSnapshot {
    return {
      entities: [...this.entities.values()],
      areas: this.areas.map((a) => ({ ...a })),
      haVersion: this.status.haVersion,
      lastSyncAt: this.status.lastSyncAt,
    };
  }

  getHaosEntity(entityId: string): HaEntityView | null {
    return this.entities.get(entityId) ?? null;
  }

  listHaosEntities(): HaEntityView[] {
    return [...this.entities.values()];
  }

  /** 清空快照(重连前/关闭时),保留连接状态字段。 */
  clearHaosSnapshot(): void {
    this.entities = new Map();
    this.metas = new Map();
    this.areas = [];
    this.services = {};
    this.status = { ...this.status, entityCount: 0, areaCount: 0 };
  }

  /** 测试专用:完全复位内存状态。 */
  resetForTest(): void {
    this.entities = new Map();
    this.metas = new Map();
    this.areas = [];
    this.services = {};
    this.status = emptyStatus();
  }
}

/** 把 HA get_services 的数组响应(或已映射对象)归一为 domain→service→定义。 */
export function normalizeServices(raw: unknown): HaServicesMap {
  const out: HaServicesMap = {};
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const domain = (item as any).domain;
      const svcs = (item as any).services;
      if (typeof domain === "string" && svcs && typeof svcs === "object") out[domain] = svcs;
    }
    return out;
  }
  if (raw && typeof raw === "object") {
    for (const [domain, svcs] of Object.entries(raw as Record<string, unknown>)) {
      if (svcs && typeof svcs === "object") out[domain] = svcs as Record<string, any>;
    }
  }
  return out;
}

/** 把连接字段与状态机对齐:configured/connected/attempt → state 字符串。 */
export function connectionStateFrom(configured: boolean, connected: boolean, reconnectAttempt: number, connecting = false): HaosConnectionState {
  if (!configured) return "unconfigured";
  if (connected) return "connected";
  if (connecting || reconnectAttempt > 0) return "disconnected";
  return "disconnected";
}

// ==================== 兼容层(旧单测与历史调用点委托到默认实例) ====================
export const defaultHaosStore = new HaosStore();

export function applyHaosSnapshot(input: SnapshotInput): void { defaultHaosStore.applyHaosSnapshot(input); }
export function applyStateChange(raw: RawHaState): HaEntityView { return defaultHaosStore.applyStateChange(raw); }
export function removeEntityState(entityId: string): HaEntityView | null { return defaultHaosStore.removeEntityState(entityId); }
export function setHaosServices(next: HaServicesMap): void { defaultHaosStore.setHaosServices(next); }
export function getHaosServices(): HaServicesMap { return defaultHaosStore.getHaosServices(); }
export function getHaosToggleDomains(): string[] { return defaultHaosStore.getHaosToggleDomains(); }
export function setHaosConnection(patch: Parameters<HaosStore["setHaosConnection"]>[0]): void { defaultHaosStore.setHaosConnection(patch); }
export function getHaosStatus(): HaosStatus { return defaultHaosStore.getHaosStatus(); }
export function getHaosSnapshot(): HaosSnapshot { return defaultHaosStore.getHaosSnapshot(); }
export function getHaosEntity(entityId: string): HaEntityView | null { return defaultHaosStore.getHaosEntity(entityId); }
export function listHaosEntities(): HaEntityView[] { return defaultHaosStore.listHaosEntities(); }
export function clearHaosSnapshot(): void { defaultHaosStore.clearHaosSnapshot(); }
export function resetHaosStoreForTest(): void { defaultHaosStore.resetForTest(); }
