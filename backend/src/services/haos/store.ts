// ==================== HAOS 内存快照(实体 / 区域 / 服务 / 连接状态) ====================
// 后端统一维护一份 HA 状态,页面连上 /ws/haos 即可拿快照,断线重连后整体替换。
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

let entities = new Map<string, HaEntityView>();
let metas = new Map<string, EntityMeta>();
let areas: HaArea[] = [];
let services: HaServicesMap = {};
let status: HaosStatus = {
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

/** 用一次完整快照(重)建内存状态:实体注册表 → 设备/区域归属 → 合并 states。 */
export function applyHaosSnapshot(input: SnapshotInput): void {
  const areaById = new Map<string, string>();
  areas = [];
  for (const a of input.areas ?? []) {
    if (!a || typeof a.area_id !== "string") continue;
    const name = typeof a.name === "string" && a.name ? a.name : a.area_id;
    areas.push({ area_id: a.area_id, name });
    areaById.set(a.area_id, name);
  }
  areas.sort((a, b) => a.name.localeCompare(b.name));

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

  entities = newEntities;
  metas = newMetas;
  if (input.services) services = input.services;
  if (input.haVersion !== undefined) status.haVersion = input.haVersion;
  status.lastSyncAt = new Date().toISOString();
  status.entityCount = entities.size;
  status.areaCount = areas.length;
}

/** 单个实体状态变化(state_changed 事件)。返回合并后的实体视图。 */
export function applyStateChange(raw: RawHaState): HaEntityView {
  const meta = metas.get(raw.entity_id);
  const view = buildView(raw.entity_id, raw, meta);
  entities.set(raw.entity_id, view);
  status.entityCount = entities.size;
  return view;
}

export function removeEntityState(entityId: string): HaEntityView | null {
  const existing = entities.get(entityId);
  if (!existing) return null;
  const next = { ...existing, state: "unavailable", attributes: {}, last_changed: new Date().toISOString(), last_updated: new Date().toISOString() };
  entities.set(entityId, next);
  return next;
}

/** 仅在建连初始化阶段使用:服务表决定未知域是否可通用开关/动作是否可用。 */
export function setHaosServices(next: HaServicesMap): void {
  services = next && typeof next === "object" ? next : {};
}
export function getHaosServices(): HaServicesMap {
  return services;
}

/** 服务表中含开关类服务(turn_on/turn_off/toggle)的域列表。 */
export function getHaosToggleDomains(): string[] {
  const out: string[] = [];
  for (const [domain, svcs] of Object.entries(services)) {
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

export function setHaosConnection(patch: Partial<Pick<HaosStatus, "configured" | "connected" | "state" | "haVersion" | "lastError" | "lastSyncAt" | "reconnectAttempt">>): void {
  status = { ...status, ...patch };
  status.entityCount = entities.size;
  status.areaCount = areas.length;
}

/** 连接状态 + 计数视图(复制一份,避免调用方改内部状态)。 */
export function getHaosStatus(): HaosStatus {
  return { ...status, entityCount: entities.size, areaCount: areas.length };
}

export function getHaosSnapshot(): HaosSnapshot {
  return {
    entities: [...entities.values()],
    areas: areas.map((a) => ({ ...a })),
    haVersion: status.haVersion,
    lastSyncAt: status.lastSyncAt,
  };
}

export function getHaosEntity(entityId: string): HaEntityView | null {
  return entities.get(entityId) ?? null;
}

export function listHaosEntities(): HaEntityView[] {
  return [...entities.values()];
}

/** 清空快照(重连前/关闭时),保留连接状态字段。 */
export function clearHaosSnapshot(): void {
  entities = new Map();
  metas = new Map();
  areas = [];
  services = {};
  status = { ...status, entityCount: 0, areaCount: 0 };
}

/** 测试专用:完全复位内存状态。 */
export function resetHaosStoreForTest(): void {
  entities = new Map();
  metas = new Map();
  areas = [];
  services = {};
  status = {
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

/** 把连接字段与状态机对齐:configured/connected/attempt → state 字符串。 */
export function connectionStateFrom(configured: boolean, connected: boolean, reconnectAttempt: number, connecting = false): HaosConnectionState {
  if (!configured) return "unconfigured";
  if (connected) return "connected";
  if (connecting || reconnectAttempt > 0) return "disconnected";
  return "disconnected";
}
