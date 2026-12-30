// HAOS 页面状态:状态/实体快照(WS 实时)、仪表板(自动保存 + 版本冲突)、
// 实体控制动作。/ws/haos 断线自动重连(1s/2s/5s/10s/30s 退避),重连后以快照整体替换。
import { defineStore } from "pinia";
import { computed, ref } from "vue";
import { ElMessage } from "element-plus";
import { formatApiError } from "@/api";
import { gt } from "@/locales";
import {
  fetchHaosDashboard,
  fetchHaosStatus,
  postEntityAction,
  postHaosReconnect,
  putHaosDashboard,
} from "./api";
import { SaveQueue, type SaveState } from "./saveQueue";
import { cleanOverride } from "./iconMap";
import { createSection, nextViewId } from "./iconWall";
import type {
  HaArea,
  HaEntity,
  HaosCard,
  HaosDashboard,
  HaosEntityOverride,
  HaosRowOverride,
  HaosSection,
  HaosStatus,
  HaosView,
  HaosWsMessage,
} from "./types";

const WS_RECONNECT_BACKOFF = [1000, 2000, 5000, 10000, 30000];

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
    toggleDomains: [],
  };
}

function cloneDashboard(d: HaosDashboard): HaosDashboard {
  return JSON.parse(JSON.stringify(d ?? { views: [] })) as HaosDashboard;
}

function normalizeCard(c: any): HaosCard | null {
  if (!c || typeof c !== "object" || typeof c.id !== "string" || typeof c.type !== "string") return null;
  if (c.type === "grid") {
    // 网格卡片:整体一张卡片,内部只保留 tile/button 子卡片(对齐 HA grid card + 只收 1×1 小按钮)
    const cards: HaosCard[] = [];
    for (const child of Array.isArray(c.cards) ? c.cards : []) {
      const nc = normalizeCard(child);
      if (nc && (nc.type === "tile" || nc.type === "button")) cards.push(nc);
    }
    return {
      id: c.id,
      type: "grid",
      ...(Number.isInteger(c.columns) && c.columns >= 1 && c.columns <= 12 ? { columns: c.columns } : {}),
      ...(typeof c.square === "boolean" ? { square: c.square } : {}),
      cards,
    };
  }
  return {
    id: c.id,
    type: c.type,
    ...(typeof c.title === "string" ? { title: c.title } : {}),
    ...(typeof c.icon === "string" ? { icon: c.icon } : {}),
    ...(Array.isArray(c.entities) ? { entities: c.entities.filter((x: unknown) => typeof x === "string") } : {}),
    ...(c.rows && typeof c.rows === "object" ? { rows: { ...c.rows } } : {}),
    ...(typeof c.showName === "boolean" ? { showName: c.showName } : {}),
    ...(typeof c.showState === "boolean" ? { showState: c.showState } : {}),
    ...(typeof c.showIcon === "boolean" ? { showIcon: c.showIcon } : {}),
    ...(Number.isInteger(c.iconHeight) && c.iconHeight >= 28 && c.iconHeight <= 64 ? { iconHeight: c.iconHeight } : {}),
    ...(typeof c.color === "string" ? { color: c.color } : {}),
  };
}

function normalizeDashboard(raw: any): HaosDashboard {
  const out: HaosDashboard = { views: [], entityOverrides: {} };
  const views = Array.isArray(raw?.views) ? raw.views : [];
  for (const v of views) {
    if (!v || typeof v !== "object" || typeof v.id !== "string") continue;
    // 视图 = 匿名分区列表(无标题;不对旧扁平 cards 结构做迁移)
    const sections: HaosSection[] = [];
    for (const s of Array.isArray(v.sections) ? v.sections : []) {
      if (!s || typeof s !== "object" || typeof s.id !== "string") continue;
      const cards: HaosCard[] = [];
      for (const c of Array.isArray(s.cards) ? s.cards : []) {
        const nc = normalizeCard(c);
        if (nc) cards.push(nc);
      }
      sections.push({ id: s.id, cards });
    }
    out.views.push({
      id: v.id,
      title: typeof v.title === "string" ? v.title : "",
      sections,
      ...(v.columns === null || (Number.isInteger(v.columns) && v.columns >= 1 && v.columns <= 12) ? { columns: v.columns } : {}),
    });
  }
  if (raw?.entityOverrides && typeof raw.entityOverrides === "object") {
    for (const [k, v] of Object.entries(raw.entityOverrides)) {
      if (v && typeof v === "object") out.entityOverrides![k] = { ...(v as HaosEntityOverride) };
    }
  }
  return out;
}

export const useHaosStore = defineStore("haos", () => {
  const loading = ref(false);
  const loaded = ref(false);
  const loadError = ref("");
  const status = ref<HaosStatus>(emptyStatus());
  const entities = ref<Record<string, HaEntity>>({});
  const areas = ref<HaArea[]>([]);
  const dashboard = ref<HaosDashboard>({ views: [], entityOverrides: {} });
  const version = ref(0);
  const activeViewId = ref("");
  const editing = ref(false);
  const saveState = ref<SaveState>("idle");
  const saveError = ref("");
  const conflict = ref(false);
  const conflictVersion = ref<number | null>(null);
  const wsConnected = ref(false);
  const reconnecting = ref(false);

  let ws: WebSocket | null = null;
  let wsClosedByUser = false;
  let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let wsAttempt = 0;

  const saveQueue = new SaveQueue({
    delayMs: 300,
    getVersion: () => version.value,
    getDashboard: () => dashboard.value,
    save: async ({ version: baseVersion, dashboard: d }) => {
      try {
        const res = await putHaosDashboard(baseVersion, d);
        return { ok: true, version: res.version };
      } catch (e: any) {
        if (e?.response?.status === 409) {
          const cv = Number(e?.response?.data?.currentVersion);
          return { ok: false, conflict: true, currentVersion: Number.isFinite(cv) ? cv : undefined };
        }
        return { ok: false, error: formatApiError(e, gt("haos.control.actionFailed")) };
      }
    },
    onState: (state, info) => {
      saveState.value = state;
      if (state === "saved") {
        saveError.value = "";
      } else if (state === "error") {
        if (info?.conflict) {
          conflict.value = true;
          conflictVersion.value = info.currentVersion ?? null;
          saveError.value = gt("haos.conflict.message");
        } else {
          saveError.value = info?.error || gt("haos.control.actionFailed");
        }
      }
    },
    onVersion: (v) => {
      version.value = v;
    },
  });

  const activeView = computed<HaosView | null>(() => {
    return dashboard.value.views.find((v) => v.id === activeViewId.value) ?? dashboard.value.views[0] ?? null;
  });

  const entityList = computed<HaEntity[]>(() => Object.values(entities.value));

  /** 断开/清除当前用户 HA 配置时清空实体快照,避免残留上一个连接的实体。 */
  function clearRuntimeState(): void {
    entities.value = {};
    areas.value = [];
  }

  function applyStatus(raw: any): void {
    const prev = status.value;
    status.value = {
      configured: !!raw.configured,
      connected: !!raw.connected,
      state: raw.state || (raw.connected ? "connected" : raw.configured ? "connecting" : "unconfigured"),
      haVersion: typeof raw.haVersion === "string" ? raw.haVersion : prev.haVersion,
      lastError: raw.lastError ?? null,
      lastSyncAt: raw.lastSyncAt ?? prev.lastSyncAt,
      reconnectAttempt: Number(raw.reconnectAttempt ?? 0),
      entityCount: Number(raw.entityCount ?? prev.entityCount),
      areaCount: Number(raw.areaCount ?? prev.areaCount),
      toggleDomains: Array.isArray(raw.toggleDomains) ? raw.toggleDomains : prev.toggleDomains ?? [],
    };
  }

  function ensureViews(): void {
    if (!dashboard.value.views.length) {
      dashboard.value = {
        ...dashboard.value,
        views: [{ id: nextViewId([]), title: "", sections: [createSection()] }],
      };
    }
    for (const v of dashboard.value.views) {
      if (!Array.isArray(v.sections) || !v.sections.length) v.sections = [createSection()];
    }
    if (!dashboard.value.views.some((v) => v.id === activeViewId.value)) {
      activeViewId.value = dashboard.value.views[0]?.id ?? "";
    }
  }

  async function load(): Promise<void> {
    loading.value = true;
    loadError.value = "";
    try {
      const [st, db] = await Promise.all([fetchHaosStatus(), fetchHaosDashboard()]);
      status.value = st;
      version.value = db.version;
      dashboard.value = normalizeDashboard(db.dashboard);
      conflict.value = false;
      conflictVersion.value = null;
      saveState.value = "idle";
      saveError.value = "";
      saveQueue.reset();
      ensureViews();
      loaded.value = true;
    } catch (e: any) {
      loadError.value = formatApiError(e, gt("common.operationFailed"));
    } finally {
      loading.value = false;
    }
  }

  async function refreshStatus(): Promise<void> {
    try {
      status.value = await fetchHaosStatus();
    } catch {
      /* 状态刷新失败不打断页面,WS 会继续推送 */
    }
  }

  async function reloadDashboard(): Promise<void> {
    try {
      const db = await fetchHaosDashboard();
      version.value = db.version;
      dashboard.value = normalizeDashboard(db.dashboard);
      conflict.value = false;
      conflictVersion.value = null;
      saveQueue.reset();
      saveState.value = "idle";
      saveError.value = "";
      ensureViews();
    } catch (e: any) {
      ElMessage.error(formatApiError(e, gt("common.operationFailed")));
    }
  }

  async function restartWs(): Promise<void> {
    try {
      await postHaosReconnect();
      await refreshStatus();
      connectSocket();
    } catch (e: any) {
      ElMessage.error(formatApiError(e, gt("haos.control.actionFailed")));
    }
  }

  async function reconnect(): Promise<void> {
    reconnecting.value = true;
    try {
      await restartWs();
    } finally {
      reconnecting.value = false;
    }
  }

  // ---------- WebSocket ----------
  function wsUrl(): string {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const token = (() => {
      try {
        return localStorage.getItem("token") || "";
      } catch {
        return "";
      }
    })();
    return `${proto}//${window.location.host}/ws/haos?token=${encodeURIComponent(token)}`;
  }

  function handleWsMessage(msg: HaosWsMessage): void {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "haos_status") {
      applyStatus(msg);
      if (msg.configured === false) clearRuntimeState();
    } else if (msg.type === "haos_snapshot") {
      const map: Record<string, HaEntity> = {};
      for (const e of (msg as any).entities ?? []) {
        if (e && typeof e.entity_id === "string") map[e.entity_id] = e;
      }
      entities.value = map;
      areas.value = Array.isArray((msg as any).areas) ? (msg as any).areas : [];
      if ((msg as any).haVersion) status.value = { ...status.value, haVersion: (msg as any).haVersion };
      status.value = { ...status.value, lastSyncAt: (msg as any).lastSyncAt ?? status.value.lastSyncAt };
    } else if (msg.type === "haos_state_changed") {
      const id = (msg as any).entity_id as string;
      const prev = id ? entities.value[id] : undefined;
      if (!prev) return;
      entities.value = {
        ...entities.value,
        [id]: {
          ...prev,
          state: (msg as any).state,
          attributes: (msg as any).attributes ?? prev.attributes,
          last_changed: (msg as any).last_changed ?? prev.last_changed,
          last_updated: (msg as any).last_updated ?? prev.last_updated,
        },
      };
    }
  }

  function clearWsTimer(): void {
    if (wsReconnectTimer) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
  }

  function connectSocket(): void {
    if (typeof window === "undefined") return;
    clearWsTimer();
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    wsClosedByUser = false;
    let socket: WebSocket;
    try {
      socket = new WebSocket(wsUrl());
    } catch {
      scheduleWsReconnect();
      return;
    }
    ws = socket;
    socket.onopen = () => {
      wsAttempt = 0;
      wsConnected.value = true;
    };
    socket.onmessage = (ev) => {
      try {
        handleWsMessage(JSON.parse(String(ev.data)) as HaosWsMessage);
      } catch {
        /* 忽略非法帧 */
      }
    };
    socket.onerror = () => {
      /* onclose 会处理重连 */
    };
    socket.onclose = () => {
      if (ws === socket) {
        ws = null;
        wsConnected.value = false;
      }
      if (!wsClosedByUser) scheduleWsReconnect();
    };
  }

  function scheduleWsReconnect(): void {
    if (wsClosedByUser || typeof window === "undefined") return;
    const delay = WS_RECONNECT_BACKOFF[Math.min(wsAttempt, WS_RECONNECT_BACKOFF.length - 1)];
    wsAttempt += 1;
    clearWsTimer();
    wsReconnectTimer = setTimeout(() => {
      wsReconnectTimer = null;
      connectSocket();
    }, delay);
  }

  function disconnectSocket(): void {
    wsClosedByUser = true;
    clearWsTimer();
    if (ws) {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      ws = null;
    }
    wsConnected.value = false;
  }

  // ---------- 仪表板编辑与自动保存 ----------
  function updateDashboard(mutator: (draft: HaosDashboard) => void): void {
    const next = cloneDashboard(dashboard.value);
    mutator(next);
    dashboard.value = next;
    ensureViews();
    if (!conflict.value) saveQueue.schedule();
  }

  async function flushSave(): Promise<void> {
    await saveQueue.flush();
  }

  async function retrySave(): Promise<void> {
    await saveQueue.retry();
  }

  function setEditing(value: boolean): void {
    editing.value = value;
  }

  function getEntity(entityId: string): HaEntity | undefined {
    return entities.value[entityId];
  }

  function getEntityOverride(entityId: string): HaosEntityOverride | undefined {
    return dashboard.value.entityOverrides?.[entityId];
  }

  function getRowOverride(card: HaosCard, entityId: string): HaosRowOverride | undefined {
    return card.rows?.[entityId];
  }

  function setEntityOverride(entityId: string, patch: Partial<HaosEntityOverride>): void {
    updateDashboard((draft) => {
      if (!draft.entityOverrides) draft.entityOverrides = {};
      const merged = { ...(draft.entityOverrides[entityId] ?? {}), ...patch };
      const cleaned = cleanOverride(merged);
      if (cleaned) draft.entityOverrides[entityId] = cleaned;
      else delete draft.entityOverrides[entityId];
    });
  }

  function removeEntityOverride(entityId: string): void {
    updateDashboard((draft) => {
      if (draft.entityOverrides) delete draft.entityOverrides[entityId];
    });
  }

  async function runAction(entityId: string, action: string, value?: unknown): Promise<boolean> {
    try {
      await postEntityAction(entityId, action, value);
      return true;
    } catch (e: any) {
      ElMessage.error(formatApiError(e, gt("haos.control.actionFailed")));
      return false;
    }
  }

  function teardown(): void {
    disconnectSocket();
    saveQueue.dispose();
  }

  return {
    loading,
    loaded,
    loadError,
    status,
    entities,
    areas,
    entityList,
    dashboard,
    version,
    activeViewId,
    activeView,
    editing,
    saveState,
    saveError,
    conflict,
    conflictVersion,
    wsConnected,
    reconnecting,
    load,
    refreshStatus,
    reloadDashboard,
    reconnect,
    connectSocket,
    disconnectSocket,
    applyStatus,
    clearRuntimeState,
    updateDashboard,
    flushSave,
    retrySave,
    setEditing,
    getEntity,
    getEntityOverride,
    getRowOverride,
    setEntityOverride,
    removeEntityOverride,
    runAction,
    teardown,
  };
});
