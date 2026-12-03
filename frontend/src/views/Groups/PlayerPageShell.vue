<template>
  <div class="groups-page">
    <div class="page-header">
      <h2>{{ t('groups.title') }}</h2>
      <el-button type="primary" :loading="loadingModules" @click="loadModules">
        <MfIcon name="RefreshCw" />{{ t('groups.refresh') }}
      </el-button>
    </div>

    <div v-if="modulesError" class="load-error">
      <MfIcon name="TriangleAlert" class="load-error-icon" />
      <span class="load-error-text">{{ modulesError }}</span>
      <el-button size="small" text @click="loadModules"><MfIcon name="RefreshCw" />{{ t('groups.retry') }}</el-button>
    </div>

    <div v-if="scanResults.length > 0" class="devices-section scan-panel">
      <div class="section-head">
        <h3>{{ t('groups.scanResults') }}</h3>
      </div>
      <div class="devices-box">
        <div v-for="(r, i) in scanResults" :key="`${r.moduleId}:${i}`" class="device-row">
          <MfIcon :name="r.icon" class="device-row-icon" />
          <div class="device-row-info">
            <div class="device-row-name">
              {{ t(r.labelKey) }}
              <span class="scan-status" :class="{ ok: r.ok }">
                {{ r.ok ? t('groups.deviceCount', { count: r.count ?? 0 }) : t(r.errorKey ?? 'groups.scanFailed') }}
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div
      v-for="(m, mi) in modules"
      :key="m.schema.id"
      class="devices-section"
      @dragover.prevent
      @drop="onModuleDrop($event, m.schema.id)"
    >
      <div class="section-head">
        <span
          class="drag-handle"
          draggable="true"
          :title="t('groups.orderDragHint')"
          @dragstart="onModuleDragStart($event, m.schema.id)"
        >
          <MfIcon name="Menu" />
        </span>
        <h3>{{ t(m.schema.titleKey) }}</h3>
        <div class="section-head-actions">
          <el-button size="small" text :title="t('groups.orderMoveUp')" :disabled="mi === 0" @click="moveModule(mi, -1)">
            <MfIcon name="ChevronUp" />
          </el-button>
          <el-button size="small" text :title="t('groups.orderMoveDown')" :disabled="mi === modules.length - 1" @click="moveModule(mi, 1)">
            <MfIcon name="ChevronDown" />
          </el-button>
          <el-button
            v-for="a in m.schema.moduleActions"
            :key="a.key"
            size="small"
            :type="buttonType(a.variant)"
            :disabled="a.disabled"
            @click="runAction(m, a, null)"
          >
            <MfIcon :name="a.icon" />{{ t(a.labelKey) }}
          </el-button>
          <el-button v-if="m.schema.supportsScan" size="small" :loading="scanning" @click="runScan">
            <MfIcon name="RefreshCw" />{{ t('groups.scan') }}
          </el-button>
        </div>
      </div>
      <div v-if="m.schema.noteKey" class="section-note">{{ t(m.schema.noteKey, m.schema.noteParams ?? {}) }}</div>

      <div class="devices-box" v-loading="m.loading && m.rows.length === 0">
        <div v-if="m.error" class="section-error">
          <MfIcon name="TriangleAlert" class="section-error-icon" />
          <span class="section-error-text">{{ m.error }}</span>
          <el-button size="small" text @click="loadRows(m)"><MfIcon name="RefreshCw" />{{ t('groups.retry') }}</el-button>
        </div>

        <template v-for="(row, ri) in m.rows" :key="row.key">
          <div
            class="device-row"
            :class="{ 'is-disabled': row.disabled, 'is-unavailable': !row.available }"
            draggable="true"
            @dragstart="onRowDragStart($event, m.schema.id, row.key)"
            @dragover.prevent
            @drop.stop="onRowDrop($event, m, row.key)"
          >
            <MfIcon :name="row.icon" class="device-row-icon" :class="{ offline: !row.available || row.disabled }" />
            <div class="device-row-info">
              <div class="device-row-name">
                {{ rowTitle(row) }}
                <el-tag v-if="showRenamedTag(row)" size="small" type="warning">{{ t('groups.renamed') }}</el-tag>
                <span v-if="showOfflineTag(row)" class="device-offline-tag">{{ t('groups.offline') }}</span>
                <el-tag v-if="showDisabledTag(row)" size="small" type="danger">{{ t('common.disabled') }}</el-tag>
                <el-tag
                  v-for="(tag, i) in row.tags || []"
                  :key="`tag:${i}`"
                  size="small"
                  :type="tag.type"
                  effect="plain"
                >{{ tagLabel(tag) }}</el-tag>
              </div>
              <div v-if="rowSubtitle(row)" class="device-row-meta">{{ rowSubtitle(row) }}</div>
            </div>
            <div class="device-row-actions">
              <el-button size="small" text :title="t('groups.orderMoveUp')" :disabled="ri === 0" @click.stop="moveRow(m, ri, -1)">
                <MfIcon name="ChevronUp" />
              </el-button>
              <el-button size="small" text :title="t('groups.orderMoveDown')" :disabled="ri === m.rows.length - 1" @click.stop="moveRow(m, ri, 1)">
                <MfIcon name="ChevronDown" />
              </el-button>
              <div v-if="row.peerId" class="device-hide-toggle" :title="t('groups.hideToggleTitle')">
                <el-switch
                  :model-value="isHidden(row.peerId)"
                  @change="(v: any) => onToggleHidden(row.peerId ?? '', !!v)"
                  inline-prompt
                  :active-text="t('groups.hide')"
                  :inactive-text="t('groups.show')"
                  size="small"
                />
              </div>
              <el-button
                v-for="a in row.actions || []"
                :key="a.key"
                size="small"
                :type="buttonType(a.variant)"
            :disabled="a.disabled"
                :plain="a.variant !== 'primary' && a.variant !== 'danger'"
                @click="runAction(m, a, row)"
              >
                <MfIcon :name="a.icon" />{{ t(a.labelKey) }}
              </el-button>
            </div>
          </div>

          <template v-if="m.schema.layout === 'card' && (row.children || []).length > 0">
            <div
              v-for="child in row.children || []"
              :key="child.key"
              class="device-row device-row-child"
              :class="{ 'is-disabled': child.disabled, 'is-unavailable': !child.available }"
            >
              <MfIcon :name="child.icon" class="device-row-icon" :class="{ offline: !child.available || child.disabled }" />
              <div class="device-row-info">
                <div class="device-row-name">
                  {{ rowTitle(child) }}
                  <span v-if="showOfflineTag(child)" class="device-offline-tag">{{ t('groups.offline') }}</span>
                  <el-tag
                    v-for="(tag, i) in child.tags || []"
                    :key="`tag:${i}`"
                    size="small"
                    :type="tag.type"
                    effect="plain"
                  >{{ tagLabel(tag) }}</el-tag>
                </div>
                <div v-if="rowSubtitle(child)" class="device-row-meta">{{ rowSubtitle(child) }}</div>
              </div>
              <div class="device-row-actions">
                <div v-if="child.peerId" class="device-hide-toggle" :title="t('groups.hideToggleTitle')">
                  <el-switch
                    :model-value="isHidden(child.peerId)"
                    @change="(v: any) => onToggleHidden(child.peerId ?? '', !!v)"
                    inline-prompt
                    :active-text="t('groups.hide')"
                    :inactive-text="t('groups.show')"
                    size="small"
                  />
                </div>
                <el-button
                  v-for="a in child.actions || []"
                  :key="a.key"
                  size="small"
                  :type="buttonType(a.variant)"
            :disabled="a.disabled"
                  :plain="a.variant !== 'primary' && a.variant !== 'danger'"
                  @click="runAction(m, a, child)"
                >
                  <MfIcon :name="a.icon" />{{ t(a.labelKey) }}
                </el-button>
              </div>
            </div>
          </template>
        </template>

        <div v-if="!m.loading && !m.error && m.rows.length === 0" class="device-empty">
          {{ t(m.schema.emptyKey) }}
        </div>
      </div>
    </div>

    <AudioOutputDialog v-model="outputState.visible" :peer-ids="outputState.peerIds" :title="outputState.title" />
    <PairingDialog v-model="pairingState.visible" :component-props="pairingState.props" @closed="refreshAllRows" />
    <AirPlayLatencyDialog
      v-model="latencyState.visible"
      :device-id="latencyState.deviceId"
      :device-ids="latencyState.deviceIds"
      :name="latencyState.name"
      :latency-ms="latencyState.latencyMs"
      @saved="refreshAllRows"
    />
    <DeviceVolumeDialog
      v-model="volumeState.visible"
      :client-id="volumeState.clientId"
      :name="volumeState.name"
      @open-esphome="onOpenEsphomeFromVolume"
      @closed="refreshAllRows"
    />
    <EsphomeKeyDialog
      v-model="esphomeState.visible"
      :client-id="esphomeState.clientId"
      :name="esphomeState.name"
      @changed="refreshAllRows"
      @closed="refreshAllRows"
    />

    <el-dialog
      v-model="fieldDialog.visible"
      :title="fieldDialog.title"
      width="460px"
      :append-to-body="true"
      @closed="onFieldDialogClosed"
    >
      <div v-loading="fieldDialog.loading">
        <div v-for="f in fieldDialog.fields" :key="f.key" class="dialog-field">
          <div class="dialog-label">
            {{ t(f.labelKey) }}
            <span v-if="f.required" class="required-mark">*</span>
          </div>
          <el-input
            v-if="f.type === 'text' || f.type === 'password'"
            v-model="fieldDialog.values[f.key]"
            :type="f.type === 'password' ? 'password' : 'text'"
            :show-password="f.type === 'password'"
            :maxlength="f.maxlength"
            :inputmode="f.inputmode"
            :placeholder="f.placeholderKey ? t(f.placeholderKey) : undefined"
          />
          <template v-else-if="f.type === 'number'">
            <el-input-number
              v-model="fieldDialog.values[f.key]"
              :min="f.min"
              :max="f.max"
              :step="f.step"
              style="width: 100%"
            />
            <el-button
              v-if="f.resetKey"
              size="small"
              text
              @click="fieldDialog.values[f.key] = 0"
            >{{ t(f.resetKey) }}</el-button>
          </template>
          <el-switch v-else-if="f.type === 'switch'" v-model="fieldDialog.values[f.key]" />
          <el-select
            v-else-if="f.type === 'select'"
            v-model="fieldDialog.values[f.key]"
            :multiple="!!f.multiple"
            :placeholder="f.placeholderKey ? t(f.placeholderKey) : undefined"
            style="width: 100%"
          >
            <el-option
              v-for="opt in optionsFor(f)"
              :key="`${f.key}:${String(opt.value)}`"
              :label="opt.label"
              :value="opt.value"
            />
          </el-select>
          <div v-else class="field-readonly">{{ fieldDialog.values[f.key] }}</div>
          <div v-if="f.helpKey" class="field-help">{{ t(f.helpKey) }}</div>
        </div>
      </div>
      <template #footer>
        <el-button @click="fieldDialog.visible = false">{{ t('common.cancel') }}</el-button>
        <el-button
          type="primary"
          :loading="fieldDialog.submitting"
          :disabled="!canSubmitFieldDialog"
          @click="submitFieldDialog"
        >{{ t('common.save') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, reactive, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ElMessage, ElMessageBox } from "element-plus";
import api from "@/api";
import { apiErrorText } from "@/utils/apiError";
import { usePlayerStore } from "@/stores/player";
import {
  AudioOutputDialog,
  PairingDialog,
  DeviceVolumeDialog,
  EsphomeKeyDialog,
  AirPlayLatencyDialog,
} from "@/components/playerPageDialogs";
import {
  mergeLayout,
  moveItem,
  normalizeLayout,
  sortByOrder,
  type PlayerPageLayout,
} from "./playerPageLayout";

interface PlayerPageFieldOption {
  labelKey: string;
  value: string | number;
}

interface PlayerPageFieldSchema {
  key: string;
  labelKey: string;
  type: "text" | "number" | "select" | "switch" | "password" | "readonly";
  required?: boolean;
  min?: number;
  max?: number;
  step?: number;
  options?: PlayerPageFieldOption[];
  optionsKey?: string;
  multiple?: boolean;
  defaultValue?: unknown;
  maxlength?: number;
  inputmode?: "text" | "numeric" | "decimal";
  pattern?: string;
  placeholderKey?: string;
  helpKey?: string;
  resetKey?: string;
}

interface PlayerPageActionSchema {
  key: string;
  labelKey: string;
  icon: string;
  variant?: "default" | "primary" | "danger";
  confirmKey?: string;
  dialog?: { titleKey: string; fields: PlayerPageFieldSchema[] };
  component?: "audio-output" | "pairing" | "device-volume" | "esphome-key" | "airplay-latency";
  componentProps?: Record<string, unknown>;
  clientAction?: "switch-peer" | "rename-peer" | "copy-text";
  disabled?: boolean;
  request?: { method: "GET" | "POST" | "PUT" | "DELETE"; url: string; body?: Record<string, unknown> };
  errorKeyMap?: Record<string, string>;
  successKey?: string;
  refreshRows?: boolean;
}

type PlayerPageTagType = "info" | "success" | "warning" | "danger";

interface PlayerPageTagSchema {
  textKey?: string;
  text?: string;
  type: PlayerPageTagType;
  textParams?: Record<string, unknown>;
}

interface PlayerPageRow {
  key: string;
  title: string;
  subtitle?: string;
  subtitleKey?: string;
  subtitleParams?: Record<string, unknown>;
  icon: string;
  available: boolean;
  disabled?: boolean;
  renamed?: boolean;
  peerId?: string;
  tags: PlayerPageTagSchema[];
  actions: PlayerPageActionSchema[];
  children?: PlayerPageRow[];
}

interface PlayerPageModuleSchema {
  id: string;
  pluginId?: string;
  titleKey: string;
  noteKey?: string;
  noteParams?: Record<string, unknown>;
  emptyKey: string;
  icon: string;
  order: number;
  permission?: string;
  supportsScan: boolean;
  pollMs?: number;
  layout: "list" | "card";
  rowsUrl?: string;
  moduleActions: PlayerPageActionSchema[];
}

interface PlayerPageScanResult {
  moduleId: string;
  labelKey: string;
  icon: string;
  ok: boolean;
  count?: number;
  errorKey?: string;
}

interface ModuleState {
  schema: PlayerPageModuleSchema;
  rows: PlayerPageRow[];
  loading: boolean;
  error: string;
}

interface DialogOption {
  label: string;
  value: string | number;
}

const { t } = useI18n();
const playerStore = usePlayerStore();

const modules = ref<ModuleState[]>([]);
const loadingModules = ref(false);
const modulesError = ref("");
const scanning = ref(false);
const scanResults = ref<PlayerPageScanResult[]>([]);

// 手动排序：layout 是「当前看到的顺序」，savedLayout 是「服务端已保存的顺序」，
// 保存失败时用它回滚，避免出现“看着改了、其实没存上”的假象。
const layout = ref<PlayerPageLayout>({ modules: [], rows: {} });
const savedLayout = ref<PlayerPageLayout>({ modules: [], rows: {} });
// 拖拽中的临时状态（不参与渲染）。
const dragModuleId = ref("");
const dragRow = ref<{ moduleId: string; key: string } | null>(null);

const outputState = reactive<{ visible: boolean; peerIds: string[]; title: string }>({
  visible: false,
  peerIds: [],
  title: "",
});
const pairingState = reactive<{ visible: boolean; props: Record<string, unknown> }>({
  visible: false,
  props: {},
});
const latencyState = reactive<{
  visible: boolean; deviceId: string; deviceIds: string[]; name: string; latencyMs: number;
}>({
  visible: false,
  deviceId: "",
  deviceIds: [],
  name: "",
  latencyMs: 0,
});
const volumeState = reactive<{ visible: boolean; clientId: string; name: string }>({
  visible: false,
  clientId: "",
  name: "",
});
const esphomeState = reactive<{ visible: boolean; clientId: string; name: string }>({
  visible: false,
  clientId: "",
  name: "",
});

const fieldDialog = reactive({
  visible: false,
  title: "",
  fields: [] as PlayerPageFieldSchema[],
  values: {} as Record<string, any>,
  options: {} as Record<string, DialogOption[]>,
  loading: false,
  submitting: false,
});

let fieldSubmitHandler: ((values: Record<string, any>) => Promise<boolean>) | null = null;

function isNotFound(e: unknown): boolean {
  return (e as any)?.response?.status === 404;
}

function toRestUrl(url: string): string {
  return url.startsWith("/v1/") ? `/rest/api${url}` : url;
}

async function loadLayout(): Promise<PlayerPageLayout> {
  try {
    const res = await api.get("/rest/api/v1/player-prefs/player-page-order");
    return normalizeLayout(res.data?.layout);
  } catch {
    // 没权限 / 旧服务端 / 接口异常：当作没排过，页面回默认顺序，不阻断加载。
    return { modules: [], rows: {} };
  }
}

/** 把当前页面状态收集成可保存的布局（合并规则见 playerPageLayout.ts）。 */
function currentLayout(): PlayerPageLayout {
  return mergeLayout(
    layout.value,
    modules.value.map((m) => ({
      id: m.schema.id,
      rowKeys: m.rows.map((row) => row.key),
      // 行还没加载成功时不能覆盖已存顺序，否则一次网络抖动就把用户排序清掉。
      skip: m.loading || !!m.error,
    })),
  );
}

function applyLayoutToState(): void {
  modules.value = sortByOrder(modules.value, layout.value.modules, (m) => m.schema.id);
  for (const m of modules.value) {
    m.rows = sortByOrder(m.rows, layout.value.rows[m.schema.id] || [], (row) => row.key);
  }
}

let saveSeq = 0;
/** 乐观保存整页顺序；只认最后一次请求，失败回滚到服务端上一次确认的顺序。 */
async function persistOrder(): Promise<void> {
  const seq = ++saveSeq;
  const next = currentLayout();
  try {
    const res = await api.put("/rest/api/v1/player-prefs/player-page-order", { layout: next });
    if (seq !== saveSeq) return;
    const saved = normalizeLayout(res.data?.layout ?? next);
    layout.value = saved;
    savedLayout.value = saved;
    ElMessage({ message: t("groups.orderSaved"), type: "success", grouping: true });
  } catch {
    if (seq !== saveSeq) return;
    layout.value = savedLayout.value;
    applyLayoutToState();
    ElMessage.error(t("groups.orderSaveFailed"));
  }
}

function onModuleDragStart(e: Event, moduleId: string): void {
  const de = e as DragEvent;
  dragModuleId.value = moduleId;
  if (de.dataTransfer) {
    de.dataTransfer.effectAllowed = "move";
    de.dataTransfer.setData("text/plain", moduleId);
  }
}

function onModuleDrop(e: Event, targetId: string): void {
  e.preventDefault();
  const from = dragModuleId.value;
  dragModuleId.value = "";
  if (!from || from === targetId) return;
  const fromIndex = modules.value.findIndex((m) => m.schema.id === from);
  const toIndex = modules.value.findIndex((m) => m.schema.id === targetId);
  if (fromIndex < 0 || toIndex < 0) return;
  modules.value = moveItem(modules.value, fromIndex, toIndex);
  void persistOrder();
}

function onRowDragStart(e: Event, moduleId: string, key: string): void {
  const de = e as DragEvent;
  dragRow.value = { moduleId, key };
  if (de.dataTransfer) {
    de.dataTransfer.effectAllowed = "move";
    de.dataTransfer.setData("text/plain", key);
  }
}

function onRowDrop(e: Event, m: ModuleState, targetKey: string): void {
  e.preventDefault();
  const from = dragRow.value;
  dragRow.value = null;
  // 只允许同一分区内排序：设备不属于别的分区，跨区拖动没有语义。
  if (!from || from.moduleId !== m.schema.id || from.key === targetKey) return;
  const fromIndex = m.rows.findIndex((row) => row.key === from.key);
  const toIndex = m.rows.findIndex((row) => row.key === targetKey);
  if (fromIndex < 0 || toIndex < 0) return;
  m.rows = moveItem(m.rows, fromIndex, toIndex);
  void persistOrder();
}

/** 手机端兜底：上移/下移（原生拖拽在触屏上不可靠）。 */
function moveModule(index: number, delta: number): void {
  const next = index + delta;
  if (next < 0 || next >= modules.value.length) return;
  modules.value = moveItem(modules.value, index, next);
  void persistOrder();
}

function moveRow(m: ModuleState, index: number, delta: number): void {
  const next = index + delta;
  if (next < 0 || next >= m.rows.length) return;
  m.rows = moveItem(m.rows, index, next);
  void persistOrder();
}

async function loadRows(m: ModuleState): Promise<boolean> {
  m.loading = true;
  try {
    const raw = m.schema.rowsUrl || `/rest/api/v1/player-page/modules/${encodeURIComponent(m.schema.id)}/rows`;
    const res = await api.get(toRestUrl(raw));
    const rows = Array.isArray(res.data?.rows) ? (res.data.rows as PlayerPageRow[]) : [];
    // 行数据由插件生成，这里只按用户保存的顺序重排；没记录的接末尾。
    m.rows = sortByOrder(rows, layout.value.rows[m.schema.id] || [], (row) => row.key);
    m.error = "";
    return true;
  } catch (e: unknown) {
    m.error = apiErrorText(e, t("groups.moduleLoadFailed"));
    return false;
  } finally {
    m.loading = false;
  }
}

async function refreshAllRows(): Promise<void> {
  await Promise.all(modules.value.map((m) => loadRows(m)));
}

async function loadModules(): Promise<void> {
  loadingModules.value = true;
  modulesError.value = "";
  try {
    const [res, stored] = await Promise.all([
      api.get("/rest/api/v1/player-page/modules"),
      loadLayout(),
    ]);
    layout.value = stored;
    savedLayout.value = {
      modules: [...stored.modules],
      rows: Object.fromEntries(Object.entries(stored.rows).map(([k, v]) => [k, [...v]])) as Record<string, string[]>,
    };
    const schemas = Array.isArray(res.data?.modules) ? (res.data.modules as PlayerPageModuleSchema[]) : [];
    const states = schemas.map((schema) => ({ schema, rows: [], loading: true, error: "" }));
    // 分区也按用户顺序排；新插件带来的新模块接末尾（保持后端默认 order）。
    modules.value = sortByOrder(states, stored.modules, (m) => m.schema.id);
    await Promise.all(modules.value.map((m) => loadRows(m)));
    startPolling();
  } catch (e: unknown) {
    if (isNotFound(e)) {
      // 旧服务端没有统一播放器页接口:旧页已删除,这里明确报错而不是留白。
      modulesError.value = t("groups.moduleLoadFailed");
      return;
    }
    modulesError.value = apiErrorText(e, t("groups.moduleLoadFailed"));
  } finally {
    loadingModules.value = false;
  }
}

async function runScan(): Promise<void> {
  if (scanning.value) return;
  scanning.value = true;
  scanResults.value = [];
  try {
    const res = await api.post("/rest/api/v1/player-page/scan");
    scanResults.value = Array.isArray(res.data?.results) ? (res.data.results as PlayerPageScanResult[]) : [];
    await refreshAllRows();
  } catch (e: unknown) {
    ElMessage.error(apiErrorText(e, t("groups.scanFailed")));
  } finally {
    scanning.value = false;
  }
}

function tagLabel(tag: PlayerPageTagSchema): string {
  return tag.textKey ? t(tag.textKey, tag.textParams ?? {}) : (tag.text ?? "");
}

/** 行标题:每用户改名覆盖优先(与旧页一致);无覆盖时用插件下发的 title。 */
function rowTitle(row: PlayerPageRow): string {
  const override = row.peerId ? playerStore.getPeerName(row.peerId) : "";
  return override || row.title;
}

function rowSubtitle(row: PlayerPageRow): string {
  if (row.subtitleKey) return t(row.subtitleKey, row.subtitleParams ?? {});
  return row.subtitle ?? "";
}

function hasTagKey(row: PlayerPageRow, key: string): boolean {
  return (row.tags || []).some((tag) => tag.textKey === key);
}

function showRenamedTag(row: PlayerPageRow): boolean {
  const override = row.peerId ? playerStore.getPeerName(row.peerId) : "";
  return (!!override || !!row.renamed) && !hasTagKey(row, "groups.renamed");
}

function showOfflineTag(row: PlayerPageRow): boolean {
  return !row.available && !hasTagKey(row, "groups.offline");
}

function showDisabledTag(row: PlayerPageRow): boolean {
  return !!row.disabled && !hasTagKey(row, "common.disabled");
}

function buttonType(variant?: "default" | "primary" | "danger"): "" | "primary" | "danger" {
  if (variant === "primary") return "primary";
  if (variant === "danger") return "danger";
  return "";
}

function isHidden(peerId: string): boolean {
  return playerStore.isPeerHidden(peerId);
}

async function onToggleHidden(peerId: string, hidden: boolean): Promise<void> {
  if (!peerId) return;
  const ok = await playerStore.setPeerHidden(peerId, hidden);
  ElMessage[ok ? "success" : "error"](ok
    ? (hidden ? t("groups.hiddenMsg") : t("groups.shownMsg"))
    : t("groups.opFailedRollback"));
}

function cloneDefault(value: unknown): any {
  if (Array.isArray(value)) return value.slice();
  if (value && typeof value === "object") return { ...(value as Record<string, unknown>) };
  return value;
}

function defaultFor(f: PlayerPageFieldSchema): any {
  if (f.defaultValue !== undefined) return cloneDefault(f.defaultValue);
  if (f.type === "select") return f.multiple ? [] : "";
  if (f.type === "switch") return false;
  if (f.type === "number") return null;
  return "";
}

function optionsFor(f: PlayerPageFieldSchema): DialogOption[] {
  return fieldDialog.options[f.key] || [];
}

async function loadOptions(f: PlayerPageFieldSchema): Promise<void> {
  if (!f.optionsKey) return;
  try {
    const res = await api.get(`/rest/api/v1/player-page/options/${encodeURIComponent(f.optionsKey)}`);
    const raw = Array.isArray(res.data?.options) ? res.data.options : [];
    fieldDialog.options[f.key] = raw
      .filter((o: any) => o && (typeof o.value === "string" || typeof o.value === "number"))
      .map((o: any) => {
        let label = typeof o.label === "string" ? o.label : String(o.value);
        const extra: string[] = [];
        if (o.offline) extra.push(t("groups.offline"));
        if (Array.isArray(o.groups) && o.groups.length > 0) {
          extra.push(t("groups.alreadyIn", { names: o.groups.join("、") }));
        }
        if (extra.length > 0) label += `（${extra.join(" · ")}）`;
        return { label, value: o.value as string | number };
      });
  } catch {
    fieldDialog.options[f.key] = [];
  }
}

function isBlank(value: any): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

const canSubmitFieldDialog = computed<boolean>(() => {
  for (const f of fieldDialog.fields) {
    if (f.required && isBlank(fieldDialog.values[f.key])) return false;
  }
  return true;
});

async function openFieldDialog(
  action: PlayerPageActionSchema,
  row: PlayerPageRow | null,
  submit: (values: Record<string, any>) => Promise<boolean>,
): Promise<void> {
  if (!action.dialog) return;
  fieldDialog.title = t(action.dialog.titleKey, { name: row ? rowTitle(row) : "" });
  fieldDialog.fields = action.dialog.fields || [];
  fieldDialog.options = {};
  fieldDialog.values = {};
  fieldDialog.loading = false;
  fieldDialog.submitting = false;
  fieldSubmitHandler = submit;

  const pending: Promise<void>[] = [];
  for (const f of fieldDialog.fields) {
    fieldDialog.values[f.key] = defaultFor(f);
    if (f.type === "select") {
      if (f.optionsKey) {
        pending.push(loadOptions(f));
      } else {
        fieldDialog.options[f.key] = (f.options || []).map((o) => ({ label: t(o.labelKey), value: o.value }));
      }
    }
  }

  fieldDialog.visible = true;
  if (pending.length > 0) {
    fieldDialog.loading = true;
    await Promise.all(pending);
    fieldDialog.loading = false;
  }
}

function onFieldDialogClosed(): void {
  fieldSubmitHandler = null;
  fieldDialog.submitting = false;
  fieldDialog.fields = [];
  fieldDialog.values = {};
  fieldDialog.options = {};
}

async function submitFieldDialog(): Promise<void> {
  if (!canSubmitFieldDialog.value || fieldDialog.submitting) return;
  const handler = fieldSubmitHandler;
  if (!handler) {
    fieldDialog.visible = false;
    return;
  }
  fieldDialog.submitting = true;
  try {
    const ok = await handler({ ...fieldDialog.values });
    if (ok) fieldDialog.visible = false;
  } finally {
    fieldDialog.submitting = false;
  }
}

function replaceDeep(value: unknown, values: Record<string, any>): unknown {
  if (typeof value === "string") {
    const exact = /^\{\{([\w]+)\}\}$/.exec(value);
    if (exact) return values[exact[1]];
    return value.replace(/\{\{([\w]+)\}\}/g, (_m, key: string) => String(values[key] ?? ""));
  }
  if (Array.isArray(value)) return value.map((v) => replaceDeep(v, values));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = replaceDeep(v, values);
    }
    return out;
  }
  return value;
}

function resolveUrl(url: string, values: Record<string, any>): string {
  return toRestUrl(url).replace(/\{\{([\w]+)\}\}/g, (_m, key: string) => encodeURIComponent(String(values[key] ?? "")));
}

function actionErrorText(e: unknown, action: PlayerPageActionSchema): string {
  const data = (e as any)?.response?.data;
  const code = String(data?.code || "");
  const key = code ? action.errorKeyMap?.[code] : undefined;
  if (key) return t(key);
  return apiErrorText(e, t("groups.actionFailed"));
}

async function performRequest(
  m: ModuleState,
  action: PlayerPageActionSchema,
  row: PlayerPageRow | null,
  values: Record<string, any>,
): Promise<boolean> {
  const req = action.request;
  if (!req) {
    ElMessage.success(t(action.successKey ?? "groups.saved", { name: row ? rowTitle(row) : "" }));
    return true;
  }
  const url = resolveUrl(req.url, values);
  const body = req.body === undefined ? undefined : replaceDeep(req.body, values);
  try {
    await api.request({ method: req.method, url, data: body });
    ElMessage.success(t(action.successKey ?? "groups.saved", { name: row ? rowTitle(row) : "" }));
    if (action.refreshRows !== false) await loadRows(m);
    return true;
  } catch (e: unknown) {
    ElMessage.error(actionErrorText(e, action));
    return false;
  }
}

function openComponentDialog(action: PlayerPageActionSchema, row: PlayerPageRow | null): void {
  const cp = action.componentProps ?? {};
  if (action.component === "audio-output") {
    const ids = Array.isArray(cp.peerIds) ? cp.peerIds.map((v) => String(v)).filter((v) => !!v) : [];
    if (ids.length === 0) return;
    outputState.peerIds = ids;
    outputState.title = typeof cp.title === "string" && cp.title
      ? `${cp.title} · ${t("groups.outputConfig")}`
      : t("groups.outputConfig");
    outputState.visible = true;
    return;
  }
  if (action.component === "pairing") {
    pairingState.props = { ...cp };
    pairingState.visible = true;
    return;
  }
  if (action.component === "airplay-latency") {
    latencyState.deviceId = typeof cp.deviceId === "string" ? cp.deviceId : "";
    latencyState.deviceIds = Array.isArray(cp.deviceIds)
      ? cp.deviceIds.filter((x: unknown): x is string => typeof x === "string" && x.length > 0)
      : [];
    latencyState.name = typeof cp.name === "string" ? cp.name : (row?.title ?? "");
    latencyState.latencyMs = typeof cp.latencyMs === "number" ? cp.latencyMs : 0;
    latencyState.visible = true;
    return;
  }
  if (action.component === "device-volume") {
    volumeState.clientId = typeof cp.clientId === "string" ? cp.clientId : "";
    volumeState.name = typeof cp.name === "string" ? cp.name : (row?.title ?? "");
    volumeState.visible = true;
    return;
  }
  if (action.component === "esphome-key") {
    esphomeState.clientId = typeof cp.clientId === "string" ? cp.clientId : "";
    esphomeState.name = typeof cp.name === "string" ? cp.name : (row?.title ?? "");
    esphomeState.visible = true;
  }
}

function onOpenEsphomeFromVolume(): void {
  const clientId = volumeState.clientId;
  const name = volumeState.name;
  volumeState.visible = false;
  if (!clientId) return;
  esphomeState.clientId = clientId;
  esphomeState.name = name;
  esphomeState.visible = true;
}

async function runAction(
  m: ModuleState,
  action: PlayerPageActionSchema,
  row: PlayerPageRow | null,
): Promise<void> {
  if (action.clientAction === "switch-peer") {
    const peerId = typeof action.componentProps?.peerId === "string" ? action.componentProps.peerId : "";
    if (!peerId) return;
    try {
      await playerStore.switchPeer(peerId);
      void playerStore.refreshPeers();
      ElMessage.success(t("groups.switchedTo", { name: row ? rowTitle(row) : "" }));
    } catch (e: unknown) {
      ElMessage.error(apiErrorText(e, t("groups.actionFailed")));
    }
    return;
  }

  if (action.clientAction === "copy-text") {
    const text = typeof action.componentProps?.text === "string" ? action.componentProps.text : "";
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      ElMessage.success(t("idBadge.copied", { label: t("groups.groupId") }));
    } catch {
      ElMessage.error(t("idBadge.copyFailed"));
    }
    return;
  }

  if (action.clientAction === "rename-peer") {
    const peerId = typeof action.componentProps?.peerId === "string" ? action.componentProps.peerId : "";
    // 部分行只下发 clientAction、未带 dialog；补一个通用「显示名」字段，保证改名可用。
    const renameAction: PlayerPageActionSchema = action.dialog
      ? action
      : {
          ...action,
          dialog: {
            titleKey: "groups.renameDevice",
            fields: [{
              key: "name",
              labelKey: "groups.rename",
              type: "text",
              defaultValue: row ? rowTitle(row) : "",
              maxlength: 50,
              placeholderKey: "groups.renameDevicePlaceholder",
              helpKey: "groups.renameDeviceTip",
            }],
          },
        };
    await openFieldDialog(renameAction, row, async (values) => {
      if (!peerId) return false;
      const ok = await playerStore.setPeerName(peerId, String(values.name ?? ""));
      if (ok) {
        ElMessage.success(t("groups.saved", { name: row?.title ?? "" }));
        await loadRows(m);
      } else {
        ElMessage.error(t("groups.actionFailed"));
      }
      return ok;
    });
    return;
  }

  if (action.component) {
    openComponentDialog(action, row);
    return;
  }

  if (action.confirmKey) {
    try {
      await ElMessageBox.confirm(t(action.confirmKey, { name: row ? rowTitle(row) : "" }), {
        confirmButtonText: t("common.confirm"),
        cancelButtonText: t("common.cancel"),
        type: "warning",
      });
    } catch {
      return;
    }
  }

  if (action.dialog) {
    await openFieldDialog(action, row, (values) => performRequest(m, action, row, values));
    return;
  }

  await performRequest(m, action, row, {});
}

// 模块级静默轮询:设备 API 连接态等易陈旧信息按模块声明的 pollMs 刷新。
// 后台标签页不发请求,切回页面由 onActivated 重新起表。
const pollTimers: ReturnType<typeof setInterval>[] = [];
function stopPolling(): void {
  for (const timer of pollTimers) clearInterval(timer);
  pollTimers.length = 0;
}
function startPolling(): void {
  stopPolling();
  for (const m of modules.value) {
    const ms = Number(m.schema.pollMs) || 0;
    if (ms < 1000) continue;
    pollTimers.push(setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void loadRows(m);
    }, ms));
  }
}

onMounted(() => {
  playerStore.loadHiddenPrefs();
  playerStore.loadNamePrefs();
  void loadModules();
});

// 群组在其他端(手机/HA/另一管理员)变更时,WS 会 bump groupVersion —— 只刷新群组模块,
// 不必整页重拉(旧页行为)。模块尚未加载完则跳过,onMounted 的那次拉取已是最新。
watch(() => playerStore.groupVersion, () => {
  const groupModule = modules.value.find((m) => m.schema.id === "group");
  if (groupModule) void loadRows(groupModule);
});

onActivated(() => { startPolling(); });
onDeactivated(() => { stopPolling(); });
onBeforeUnmount(() => { stopPolling(); });
</script>

<style lang="scss" scoped>
.groups-page { padding: 24px 32px 130px; max-width: 1100px; margin: 0 auto; }
.page-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; flex-wrap: wrap; gap: 12px;
  h2 { font-size: 28px; font-weight: 700; margin: 0; }
}
.devices-section { margin-top: 28px; }
.scan-panel { margin-top: 16px; }
.drag-handle { display: inline-flex; align-items: center; cursor: grab; color: var(--fnos-text-secondary); padding: 0 4px; user-select: none; }
.drag-handle:active { cursor: grabbing; }
.device-row[draggable="true"] { cursor: grab; }
.device-row[draggable="true"]:active { cursor: grabbing; }
.section-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; gap: 12px;
  h3 { font-size: 16px; font-weight: 600; margin: 0; color: var(--fnos-text-primary); }
}
.section-head-actions { display: flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
.section-note { color: var(--fnos-text-tertiary); font-size: 12px; margin: -4px 0 12px; line-height: 1.6; }
.devices-box { border: 1px solid rgba(255,255,255,0.08); border-radius: 10px; padding: 6px; background: rgba(0,0,0,0.15); min-height: 60px; }
.device-row { display: flex; align-items: center; gap: 10px; padding: 9px 12px; border-radius: 8px; transition: background 0.15s, border-color 0.15s; border: 1px solid transparent;
  &:hover { background: rgba(255,255,255,0.05); }
  &.is-disabled { opacity: 0.62; border-color: rgba(245,108,108,0.45); background: rgba(245,108,108,0.05);
    &:hover { background: rgba(245,108,108,0.08); }
    .device-row-icon { color: var(--fnos-text-muted); }
  }
  &.is-unavailable { .device-row-icon { color: var(--fnos-text-muted); } }
  .device-row-icon { font-size: 17px; color: var(--fnos-orange); flex-shrink: 0;
    &.offline { color: var(--fnos-text-muted); }
  }
  .device-row-info { flex: 1; min-width: 0;
    .device-row-name { font-size: 13px; font-weight: 500; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; color: var(--fnos-text-primary);
      .device-offline-tag { font-size: 11px; background: rgba(255,255,255,0.14); color: var(--fnos-text-secondary); border-radius: 8px; padding: 0 6px; }
    }
    .device-row-meta { font-size: 12px; color: var(--fnos-text-tertiary); margin-top: 2px; }
  }
  .device-row-actions { display: flex; gap: 8px; flex-shrink: 0; flex-wrap: wrap; justify-content: flex-end; align-items: center; }
}
.device-row-child { margin-left: 26px; padding: 7px 10px; background: rgba(255,255,255,0.02);
  .device-row-icon { font-size: 14px; }
  .device-row-name { font-size: 12px; }
  .device-row-meta { font-size: 11px; }
}
.device-hide-toggle { display: inline-flex; align-items: center; }
.device-empty { text-align: center; color: var(--fnos-text-tertiary); font-size: 12px; padding: 22px 0; }
.scan-status { font-size: 12px; color: var(--fnos-text-muted);
  &.ok { color: var(--fnos-green); }
}
.section-error {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  padding: 8px 12px; margin: 2px 2px 6px;
  font-size: 12px; border-radius: 8px;
  color: var(--fnos-red);
  background: var(--fnos-red-soft);
  border: 1px solid rgba(245, 108, 108, 0.32);
  .section-error-icon { font-size: 14px; flex: none; }
  .section-error-text { flex: 1; min-width: 0; line-height: 1.5; }
}
.load-error {
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  margin-bottom: 16px; padding: 10px 14px; border-radius: 8px;
  font-size: 13px; color: var(--fnos-red);
  background: var(--fnos-red-soft);
  border: 1px solid rgba(245, 108, 108, 0.32);
  border-left: 3px solid var(--fnos-red);
  .load-error-icon { font-size: 16px; flex: none; }
  .load-error-text { flex: 1; min-width: 0; line-height: 1.5; }
}
.dialog-field { margin-bottom: 16px;
  .dialog-label { font-size: 13px; font-weight: 500; color: var(--fnos-text-secondary); margin-bottom: 8px; }
}
.required-mark { color: var(--fnos-red); margin-left: 2px; }
.field-help { font-size: 12px; color: var(--fnos-text-tertiary); margin-top: 6px; line-height: 1.5; }
.field-readonly { font-size: 13px; color: var(--fnos-text-primary); word-break: break-all; }
@media (max-width: 768px) {
  .groups-page { padding: 20px 16px; }
  .section-head { flex-direction: column; align-items: flex-start; }
  .device-row { flex-wrap: wrap; }
  .device-row-info { flex: 1 1 calc(100% - 30px); }
  .device-row-actions { flex: 1 1 100%; justify-content: flex-end; gap: 6px;
    .el-button { margin-left: 0; }
  }
  .device-row-child { margin-left: 12px; }
}
</style>
