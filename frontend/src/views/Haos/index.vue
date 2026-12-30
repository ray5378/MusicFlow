<template>
  <div class="haos-page">
    <!-- ===== 页头:大标题 + 连接状态 + 编辑/完成(不改浏览器标签标题) ===== -->
    <div class="page-header haos-header">
      <div class="page-title">
        <h2>
          <MfIcon name="HomeAssistant" :size="24" class="haos-header__icon" />
          {{ t("haos.title") }}
        </h2>
      </div>
      <div class="haos-header__actions">
        <span class="haos-status" :class="'is-' + statusClass">
          <span class="haos-status__dot" />
          <span class="haos-status__text">{{ statusText }}</span>
        </span>
        <el-button
          v-if="store.status.configured && !store.status.connected"
          size="small"
          :loading="store.reconnecting"
          @click="store.reconnect()"
        >
          {{ t("haos.connection.retry") }}
        </el-button>
        <el-button size="small" @click="connDialogOpen = true">
          <MfIcon name="Settings" :size="13" />
          {{ t("haos.connection.settings") }}
        </el-button>
        <el-button
          v-if="canManage"
          size="small"
          :type="store.editing ? 'primary' : 'default'"
          :loading="finishing"
          @click="toggleEditing"
        >
          <MfIcon :name="store.editing ? 'Check' : 'Pencil'" :size="13" />
          {{ store.editing ? t("haos.header.done") : t("haos.header.edit") }}
        </el-button>
      </div>
    </div>

    <!-- ===== 未配置引导 ===== -->
    <div v-if="store.loaded && !store.status.configured" class="haos-banner haos-banner--info">
      <MfIcon name="Info" :size="16" />
      <span class="haos-banner__text">{{ t("haos.connection.notConfiguredHint") }}</span>
      <el-button size="small" type="primary" @click="connDialogOpen = true">
        {{ t("haos.connection.setupNow") }}
      </el-button>
    </div>

    <!-- ===== 版本冲突提示(暂停自动保存,重新加载会丢弃本地修改) ===== -->
    <div v-if="store.conflict" class="haos-banner haos-banner--error">
      <MfIcon name="TriangleAlert" :size="16" />
      <span class="haos-banner__text">{{ t("haos.conflict.message") }}</span>
      <el-button size="small" type="primary" @click="onReloadDashboard">{{ t("haos.conflict.reload") }}</el-button>
    </div>

    <!-- ===== 加载/加载失败 ===== -->
    <div v-if="store.loading && !store.loaded" class="haos-state">
      <MfIcon name="Loader2" spin :size="24" />
      <span>{{ t("haos.loading") }}</span>
    </div>
    <div v-else-if="store.loadError && !store.loaded" class="haos-state haos-state--error">
      <MfIcon name="TriangleAlert" :size="26" />
      <span>{{ store.loadError }}</span>
      <el-button size="small" @click="reloadPage">{{ t("haos.retry") }}</el-button>
    </div>

    <template v-else>
      <!-- ===== 工具栏:视图页签 + 保存状态 + 编辑操作 ===== -->
      <div class="haos-toolbar">
        <div class="haos-tabs" role="tablist">
          <button
            v-for="v in views"
            :key="v.id"
            type="button"
            role="tab"
            class="haos-tab"
            :class="{ 'is-active': v.id === activeView?.id }"
            :aria-selected="v.id === activeView?.id"
            @click="store.activeViewId = v.id"
          >
            <span class="haos-tab__title">{{ v.title || t("haos.toolbar.untitledView") }}</span>
          </button>
          <button
            v-if="store.editing"
            type="button"
            class="haos-tab haos-tab--add"
            :aria-label="t('haos.views.add')"
            :title="t('haos.views.add')"
            @click="addView"
          >
            <MfIcon name="Plus" :size="14" />
          </button>
        </div>

        <div class="haos-toolbar__right">
          <button
            v-if="store.saveState !== 'idle'"
            type="button"
            class="haos-save"
            :class="'is-' + store.saveState"
            :disabled="store.saveState === 'saving' || store.conflict"
            @click="onSaveClick"
          >
            <MfIcon v-if="store.saveState === 'saving'" name="Loader2" spin :size="13" />
            <MfIcon v-else-if="store.saveState === 'error'" name="TriangleAlert" :size="13" />
            <MfIcon v-else name="Check" :size="13" />
            <span>{{ saveLabel }}</span>
          </button>

          <el-button v-if="store.editing && activeView" size="small" @click="openViewSettings">
            <MfIcon name="Settings" :size="13" />
            {{ t("haos.toolbar.viewSettings") }}
          </el-button>

          <el-button
            v-if="store.editing && activeMode === 'icon-wall'"
            size="small"
            type="primary"
            @click="openAddCardDialog"
          >
            <MfIcon name="Plus" :size="13" />
            {{ t("haos.toolbar.addCard") }}
          </el-button>

          <el-dropdown v-else-if="store.editing" trigger="click" @command="onAddCardCommand">
            <el-button size="small" type="primary">
              <MfIcon name="Plus" :size="13" />
              {{ t("haos.toolbar.addCard") }}
            </el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item v-for="ct in CARD_TYPES" :key="ct" :command="ct">
                  {{ t("haos.cards." + ct) }}
                </el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </div>
      </div>

      <!-- ===== 桌面:图标墙(默认)/自由网格 ===== -->
      <div v-if="!isMobile" class="haos-content">
        <div v-if="cards.length === 0" class="haos-empty">
          <HaosIcon name="mdi:view-dashboard-outline" :size="42" />
          <span>{{ t(activeMode === "icon-wall" ? "haos.wall.emptyHint" : "haos.toolbar.emptyHint") }}</span>
          <el-button
            v-if="activeMode === 'icon-wall' && canManage && store.status.connected"
            size="small"
            type="primary"
            @click="loadSampleLayout"
          >
            {{ t("haos.wall.loadSample") }}
          </el-button>
        </div>
        <IconWall
          v-else-if="activeMode === 'icon-wall' && activeView"
          :view="activeView"
          :editing="store.editing"
          @edit="openHaEditCard"
          @delete="confirmDeleteCard"
          @duplicate="duplicateCard"
          @move-to-view="openMoveToView"
          @add-card="openAddCardDialog(undefined, $event)"
          @section-command="onSectionCommand"
          @reorder="onIconWallReorder"
        />
        <GridCanvas
          v-else
          :cards="cards"
          :editing="store.editing"
          @commit="onGridCommit"
          @edit="openEditCard"
          @delete="confirmDeleteCard"
        />
      </div>

      <!-- ===== 移动端:图标墙自适应(4 列)或自由网格单列基本编辑 ===== -->
      <div v-else class="haos-mobile">
        <div v-if="sortedCards.length === 0" class="haos-empty">
          <HaosIcon name="mdi:view-dashboard-outline" :size="42" />
          <span>{{ t(activeMode === "icon-wall" ? "haos.wall.emptyHint" : "haos.toolbar.emptyHint") }}</span>
          <el-button
            v-if="activeMode === 'icon-wall' && canManage && store.status.connected"
            size="small"
            type="primary"
            @click="loadSampleLayout"
          >
            {{ t("haos.wall.loadSample") }}
          </el-button>
        </div>
        <IconWall
          v-else-if="activeMode === 'icon-wall' && activeView"
          :view="activeView"
          :editing="store.editing"
          @edit="openHaEditCard"
          @delete="confirmDeleteCard"
          @duplicate="duplicateCard"
          @move-to-view="openMoveToView"
          @add-card="openAddCardDialog(undefined, $event)"
          @section-command="onSectionCommand"
          @reorder="onIconWallReorder"
        />
        <template v-if="activeMode === 'free'">
        <div
          v-for="card in sortedCards"
          :key="card.id"
          class="haos-mobile__item"
          :class="{ 'is-editing': store.editing }"
        >
          <div class="haos-mobile__card">
            <CardHost :card="card" :editing="store.editing" />
          </div>
          <div v-if="store.editing" class="haos-mobile__actions">
            <el-button size="small" :disabled="isFirstCard(card)" @click="onMoveCard(card, -1)">
              <MfIcon name="ChevronUp" :size="13" />{{ t("haos.editor.moveUp") }}
            </el-button>
            <el-button size="small" :disabled="isLastCard(card)" @click="onMoveCard(card, 1)">
              <MfIcon name="ChevronDown" :size="13" />{{ t("haos.editor.moveDown") }}
            </el-button>
            <el-button size="small" @click="openEditCard(card)">
              <MfIcon name="Pencil" :size="13" />{{ t("haos.editor.editCard") }}
            </el-button>
            <el-button size="small" type="danger" plain @click="confirmDeleteCard(card)">
              <MfIcon name="Trash2" :size="13" />{{ t("haos.editor.deleteCard") }}
            </el-button>
          </div>
        </div>
        </template>
      </div>
    </template>

    <!-- ===== 卡片编辑弹窗(新增/编辑共用) ===== -->
    <CardEditorDialog
      v-model="editorOpen"
      :mode="editorMode"
      :card-type="editorType"
      :card="editorCard"
      :mobile="isMobile"
      @submit="onCardSubmit"
    />

    <!-- ===== HA 式添加卡片弹窗(按实体 / 按卡片) ===== -->
    <AddCardDialog v-model="addCardDialogOpen" @pick="onAddCardPick" />

    <!-- ===== HA 式编辑卡片弹窗(左表单 + 右实时预览) ===== -->
    <HaCardDialog
      v-model="haCardOpen"
      :mode="haCardMode"
      :card-type="haCardType"
      :card="haCardEditCard"
      :initial-entities="haCardInitialEntities"
      :mobile="isMobile"
      :square="activeView?.square !== false"
      @submit="onHaCardSubmit"
    />

    <!-- ===== 移动卡片到其它视图 ===== -->
    <el-dialog
      v-model="moveDialogOpen"
      :append-to-body="true"
      :title="t('haos.wall.moveToView')"
      width="360px"
      class="haos-dialog"
    >
      <el-select v-model="moveTargetViewId" style="width: 100%">
        <el-option v-for="v in views" :key="v.id" :label="v.title || t('haos.toolbar.untitledView')" :value="v.id" />
      </el-select>
      <template #footer>
        <el-button @click="moveDialogOpen = false">{{ t("haos.editor.cancel") }}</el-button>
        <el-button type="primary" :disabled="!moveTargetViewId" @click="confirmMoveToView">
          {{ t("haos.editor.save") }}
        </el-button>
      </template>
    </el-dialog>

    <!-- ===== 视图设置弹窗(改名/模式/列数/正方形实时预览/排序/删除) ===== -->
    <el-dialog
      v-model="viewDialogOpen"
      :append-to-body="true"
      :title="t('haos.views.settings')"
      :width="viewDraftMode === 'icon-wall' ? '860px' : '420px'"
      class="haos-dialog"
    >
      <div class="haos-viewdlg">
        <span class="haos-viewdlg__label">{{ t("haos.views.name") }}</span>
        <el-input v-model="viewDraftName" maxlength="100" @keyup.enter="saveViewName" />
        <div class="haos-viewdlg__fields">
          <span class="haos-viewdlg__label">{{ t("haos.wall.mode") }}</span>
          <el-radio-group v-model="viewDraftMode">
            <el-radio-button value="icon-wall">{{ t("haos.wall.modeIconWall") }}</el-radio-button>
            <el-radio-button value="free">{{ t("haos.wall.modeFree") }}</el-radio-button>
          </el-radio-group>
        </div>
        <template v-if="viewDraftMode === 'icon-wall'">
          <div class="haos-viewdlg__fields">
            <span class="haos-viewdlg__label">{{ t("haos.wall.columns") }}</span>
            <el-select v-model="viewDraftColumns" size="small">
              <el-option :label="t('haos.wall.auto')" :value="0" />
              <el-option v-for="n in 12" :key="n" :label="String(n)" :value="n" />
            </el-select>
          </div>
          <div class="haos-viewdlg__fields">
            <el-switch v-model="viewDraftSquare" :active-text="t('haos.wall.square')" />
          </div>
          <div class="haos-viewdlg__preview">
            <IconWall v-if="viewPreview" :view="viewPreview" preview />
          </div>
        </template>
        <div class="haos-viewdlg__actions">
          <el-button size="small" :disabled="activeViewIndex <= 0" @click="moveView(-1)">
            {{ t("haos.views.moveLeft") }}
          </el-button>
          <el-button size="small" :disabled="activeViewIndex >= views.length - 1" @click="moveView(1)">
            {{ t("haos.views.moveRight") }}
          </el-button>
          <el-button size="small" type="danger" plain :disabled="views.length <= 1" @click="deleteView">
            {{ t("haos.views.delete") }}
          </el-button>
        </div>
      </div>
      <template #footer>
        <el-button @click="viewDialogOpen = false">{{ t("haos.editor.cancel") }}</el-button>
        <el-button type="primary" @click="saveViewName">{{ t("haos.editor.save") }}</el-button>
      </template>
    </el-dialog>

    <!-- ===== 每个用户自己的 HA 连接设置 ===== -->
    <HaosConnectionDialog
      v-model="connDialogOpen"
      :configured="store.status.configured"
      @saved="onConnSaved"
      @disconnected="onConnDisconnected"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref } from "vue";
import { onBeforeRouteLeave } from "vue-router";
import { ElMessage, ElMessageBox } from "element-plus";
import { useI18n } from "vue-i18n";
import HaosIcon from "./components/HaosIcon.vue";
import CardHost from "./components/CardHost.vue";
import GridCanvas from "./components/GridCanvas.vue";
import IconWall from "./components/IconWall.vue";
import CardEditorDialog from "./components/CardEditorDialog.vue";
import AddCardDialog from "./components/AddCardDialog.vue";
import HaCardDialog from "./components/HaCardDialog.vue";
import HaosConnectionDialog from "./components/HaosConnectionDialog.vue";
import { useHaosStore } from "./store";
import { useIsMobile } from "@/composables/useIsMobile";
import {
  HAOS_GRID_COLS,
  genHaosId,
  layoutBottom,
  moveCardOrder,
  nextViewId,
  sortCardsForMobile,
} from "./grid";
import {
  buildSampleIconWallView,
  deleteSectionCards,
  insertHeadingAtSection,
  moveSectionCards,
  reflowIconWallCards,
  resolveIconWallColumns,
  sectionInsertIndex,
  splitIconWallSections,
  viewModeOf,
} from "./iconWall";
import type { IconWallSection } from "./iconWall";
import type { HaosCard, HaosCardType, HaosStatus, HaosView, HaosViewMode } from "./types";

const CARD_TYPES: HaosCardType[] = ["tile", "entities", "heading", "button", "camera"];

const { t } = useI18n();
const store = useHaosStore();
const isMobile = useIsMobile();

// 所有登录用户均可见并可编辑自己的仪表板;HA 端权限由各自令牌决定。
const canManage = computed(() => true);

const finishing = ref(false);
const editorOpen = ref(false);
const editorMode = ref<"add" | "edit">("add");
const editorType = ref<HaosCardType>("tile");
const editorCard = ref<HaosCard | null>(null);
const viewDialogOpen = ref(false);
const viewDraftName = ref("");
const viewDraftMode = ref<HaosViewMode>("icon-wall");
const viewDraftColumns = ref(0);
const viewDraftSquare = ref(true);
const addCardDialogOpen = ref(false);
const connDialogOpen = ref(false);
const haCardOpen = ref(false);
const haCardMode = ref<"add" | "edit">("add");
const haCardType = ref<HaosCardType>("tile");
const haCardEditCard = ref<HaosCard | null>(null);
const haCardInitialEntities = ref<string[]>([]);
const addCardSectionId = ref<string | null>(null);
const addCardAtStart = ref(false);
const moveDialogOpen = ref(false);
const moveTargetViewId = ref("");
const movingCard = ref<HaosCard | null>(null);

const views = computed(() => store.dashboard.views);
const activeView = computed(() => store.activeView);
const activeMode = computed(() => viewModeOf(activeView.value));
const cards = computed(() => activeView.value?.cards ?? []);
const viewPreview = computed<HaosView | null>(() => {
  if (!activeView.value || viewDraftMode.value !== "icon-wall") return null;
  return {
    ...activeView.value,
    mode: "icon-wall",
    columns: viewDraftColumns.value || null,
    square: viewDraftSquare.value,
  };
});
const sortedCards = computed(() => sortCardsForMobile(cards.value));
const activeViewIndex = computed(() => views.value.findIndex((v) => v.id === activeView.value?.id));

const statusClass = computed(() => {
  const st = store.status;
  if (!st.configured) return "unconfigured";
  if (st.connected) return "connected";
  if (st.state === "connecting") return "connecting";
  return "disconnected";
});

const statusText = computed(() => {
  const st = store.status;
  if (!st.configured) return t("haos.connection.unconfigured");
  if (st.connected) {
    return st.haVersion
      ? t("haos.connection.connectedVersion", { version: st.haVersion })
      : t("haos.connection.connected");
  }
  if (st.state === "connecting") return t("haos.connection.connecting");
  if (st.reconnectAttempt > 0) return t("haos.connection.disconnectedAttempt", { count: st.reconnectAttempt });
  return t("haos.connection.disconnected");
});

const saveLabel = computed(() => {
  if (store.saveState === "saving") return t("haos.save.saving");
  if (store.saveState === "saved") return t("haos.save.saved");
  if (store.saveState === "error") return t("haos.save.error");
  return "";
});

function onConnSaved(status: HaosStatus): void {
  store.applyStatus(status);
  store.clearRuntimeState();
  void store.reloadDashboard();
  store.connectSocket();
}

function onConnDisconnected(status: HaosStatus): void {
  store.applyStatus(status);
  store.clearRuntimeState();
}

async function reloadPage(): Promise<void> {
  await store.load();
  if (!store.loadError) store.connectSocket();
}

async function toggleEditing(): Promise<void> {
  if (!store.editing) {
    store.setEditing(true);
    return;
  }
  finishing.value = true;
  try {
    store.setEditing(false);
    await store.flushSave();
  } finally {
    finishing.value = false;
  }
}

function onSaveClick(): void {
  if (store.saveState === "error" && !store.conflict) void store.retrySave();
}

async function onReloadDashboard(): Promise<void> {
  try {
    await ElMessageBox.confirm(t("haos.conflict.reloadConfirm"), t("haos.conflict.confirmTitle"), {
      type: "warning",
      confirmButtonText: t("haos.conflict.reload"),
      cancelButtonText: t("haos.editor.cancel"),
    });
  } catch {
    return;
  }
  await store.reloadDashboard();
}

function onAddCardCommand(type: string): void {
  editorMode.value = "add";
  editorType.value = type as HaosCardType;
  editorCard.value = null;
  editorOpen.value = true;
}

function openEditCard(card: HaosCard): void {
  editorMode.value = "edit";
  editorType.value = card.type;
  editorCard.value = JSON.parse(JSON.stringify(card)) as HaosCard;
  editorOpen.value = true;
}

function onCardSubmit(card: HaosCard): void {
  const viewId = store.activeViewId;
  const isAdd = editorMode.value === "add";
  store.updateDashboard((draft) => {
    const view = draft.views.find((v) => v.id === viewId) ?? draft.views[0];
    if (!view) return;
    if (isAdd) {
      const placed: HaosCard = {
        ...card,
        x: 0,
        y: layoutBottom(view.cards),
        ...(isMobile.value ? { w: 12 } : {}),
      };
      view.cards.push(placed);
    } else {
      const idx = view.cards.findIndex((c) => c.id === card.id);
      if (idx >= 0) view.cards.splice(idx, 1, card);
    }
  });
}

async function confirmDeleteCard(card: HaosCard): Promise<void> {
  try {
    await ElMessageBox.confirm(t("haos.editor.deleteConfirm"), t("haos.editor.deleteCard"), {
      type: "warning",
      confirmButtonText: t("haos.editor.delete"),
      cancelButtonText: t("haos.editor.cancel"),
    });
  } catch {
    return;
  }
  const viewId = store.activeViewId;
  store.updateDashboard((draft) => {
    const view = draft.views.find((v) => v.id === viewId);
    if (view) view.cards = view.cards.filter((c) => c.id !== card.id);
  });
}

function onGridCommit(nextCards: HaosCard[]): void {
  const viewId = store.activeViewId;
  store.updateDashboard((draft) => {
    const view = draft.views.find((v) => v.id === viewId);
    if (view) view.cards = nextCards.map((c) => ({ ...c }));
  });
}

function onMoveCard(card: HaosCard, dir: -1 | 1): void {
  const viewId = store.activeViewId;
  store.updateDashboard((draft) => {
    const view = draft.views.find((v) => v.id === viewId);
    if (view) view.cards = moveCardOrder(view.cards, card.id, dir);
  });
}

function isFirstCard(card: HaosCard): boolean {
  return sortedCards.value[0]?.id === card.id;
}

function isLastCard(card: HaosCard): boolean {
  const list = sortedCards.value;
  return list[list.length - 1]?.id === card.id;
}

function addView(): void {
  const id = nextViewId(views.value);
  store.updateDashboard((draft) => {
    draft.views.push({
      id,
      title: t("haos.views.defaultName", { index: draft.views.length + 1 }),
      mode: "icon-wall",
      cards: [],
    });
  });
  store.activeViewId = id;
}

/** 图标墙列数(用于重排 x/y/w/h):手动值优先;否则按当前视口宽度自动 4/6/8。 */
function wallColumnsOf(view: HaosView | null): number {
  return resolveIconWallColumns(typeof window === "undefined" ? 1200 : window.innerWidth - 56, view?.columns);
}

function openViewSettings(): void {
  const v = activeView.value;
  viewDraftName.value = v?.title ?? "";
  viewDraftMode.value = viewModeOf(v);
  viewDraftColumns.value = typeof v?.columns === "number" ? v.columns : 0;
  viewDraftSquare.value = v?.square !== false;
  viewDialogOpen.value = true;
}

function saveViewName(): void {
  const name = viewDraftName.value.trim();
  if (!name) {
    ElMessage.warning(t("haos.views.emptyName"));
    return;
  }
  const viewId = store.activeViewId;
  const mode = viewDraftMode.value;
  const columns = mode === "icon-wall" ? (viewDraftColumns.value || null) : null;
  const square = viewDraftSquare.value;
  store.updateDashboard((draft) => {
    const view = draft.views.find((v) => v.id === viewId);
    if (!view) return;
    view.title = name;
    view.mode = mode;
    if (columns === null) delete view.columns;
    else view.columns = columns;
    if (mode === "icon-wall") view.square = square;
    else delete view.square;
    if (mode === "icon-wall") view.cards = reflowIconWallCards(view.cards, wallColumnsOf(view));
  });
  viewDialogOpen.value = false;
}

function openAddCardDialog(_?: unknown, sectionId?: string): void {
  addCardSectionId.value = sectionId ?? null;
  addCardAtStart.value = false;
  addCardDialogOpen.value = true;
}

function onAddCardPick(type: HaosCardType, entities: string[]): void {
  haCardMode.value = "add";
  haCardType.value = type;
  haCardEditCard.value = null;
  haCardInitialEntities.value = entities;
  haCardOpen.value = true;
}

function openHaEditCard(card: HaosCard): void {
  haCardMode.value = "edit";
  haCardType.value = card.type;
  haCardEditCard.value = JSON.parse(JSON.stringify(card)) as HaosCard;
  haCardInitialEntities.value = [];
  haCardOpen.value = true;
}

function onHaCardSubmit(card: HaosCard): void {
  const viewId = store.activeViewId;
  const isAdd = haCardMode.value === "add";
  const targetSectionId = addCardSectionId.value;
  const atStart = addCardAtStart.value;
  store.updateDashboard((draft) => {
    const view = draft.views.find((v) => v.id === viewId) ?? draft.views[0];
    if (!view) return;
    if (isAdd) {
      const placed: HaosCard = {
        ...card,
        x: 0,
        y: layoutBottom(view.cards),
        ...(isMobile.value ? { w: 12 } : {}),
      };
      const sections = splitIconWallSections(view.cards);
      const insertIdx = targetSectionId
        ? (atStart ? (sections.find((s) => s.id === targetSectionId)?.startIndex ?? -1) : sectionInsertIndex(sections, targetSectionId))
        : -1;
      view.cards.splice(insertIdx < 0 ? view.cards.length : insertIdx, 0, placed);
    } else {
      const idx = view.cards.findIndex((c) => c.id === card.id);
      if (idx >= 0) view.cards.splice(idx, 1, card);
    }
    if (viewModeOf(view) === "icon-wall") view.cards = reflowIconWallCards(view.cards, wallColumnsOf(view));
  });
  addCardSectionId.value = null;
  addCardAtStart.value = false;
}

/** 分区末尾菜单:编辑分区标题 / 在下方新增分区 / 移动分区 / 清空或删除分区。 */
async function onSectionCommand(cmd: string, section: IconWallSection): Promise<void> {
  const viewId = store.activeViewId;
  if (cmd === "edit") {
    if (section.headingCard) {
      openHaEditCard(section.headingCard);
    } else {
      addCardSectionId.value = section.id;
      addCardAtStart.value = true;
      onAddCardPick("heading", []);
    }
    return;
  }
  if (cmd === "addBelow") {
    const heading: HaosCard = {
      id: genHaosId("c"),
      type: "heading",
      title: t("haos.wall.newSection"),
      x: 0,
      y: 0,
      w: HAOS_GRID_COLS,
      h: 1,
    };
    store.updateDashboard((draft) => {
      const v = draft.views.find((x) => x.id === viewId);
      if (!v) return;
      v.cards = insertHeadingAtSection(v.cards, section.id, heading);
      if (viewModeOf(v) === "icon-wall") v.cards = reflowIconWallCards(v.cards, wallColumnsOf(v));
    });
    openHaEditCard(heading);
    return;
  }
  if (cmd === "moveLeft" || cmd === "moveRight") {
    store.updateDashboard((draft) => {
      const v = draft.views.find((x) => x.id === viewId);
      if (!v) return;
      v.cards = moveSectionCards(v.cards, section.id, cmd === "moveLeft" ? -1 : 1);
      if (viewModeOf(v) === "icon-wall") v.cards = reflowIconWallCards(v.cards, wallColumnsOf(v));
    });
    return;
  }
  if (cmd === "clear" || cmd === "delete") {
    const name = section.title || t("haos.wall.unnamedSection");
    const key = cmd === "clear" ? "haos.wall.clearSectionConfirm" : "haos.wall.deleteSectionConfirm";
    const title = cmd === "clear" ? t("haos.wall.clearSection") : t("haos.wall.deleteSection");
    try {
      await ElMessageBox.confirm(t(key, { name, count: section.cards.length }), title, {
        type: "warning",
        confirmButtonText: t("haos.editor.delete"),
        cancelButtonText: t("haos.editor.cancel"),
      });
    } catch {
      return;
    }
    store.updateDashboard((draft) => {
      const v = draft.views.find((x) => x.id === viewId);
      if (!v) return;
      v.cards = deleteSectionCards(v.cards, section.id, cmd === "clear");
      if (viewModeOf(v) === "icon-wall") v.cards = reflowIconWallCards(v.cards, wallColumnsOf(v));
    });
  }
}

function onIconWallReorder(nextCards: HaosCard[]): void {
  const viewId = store.activeViewId;
  store.updateDashboard((draft) => {
    const view = draft.views.find((v) => v.id === viewId);
    if (view) view.cards = reflowIconWallCards(nextCards, wallColumnsOf(view));
  });
}

function duplicateCard(card: HaosCard): void {
  const viewId = store.activeViewId;
  store.updateDashboard((draft) => {
    const view = draft.views.find((v) => v.id === viewId);
    if (!view) return;
    const idx = view.cards.findIndex((c) => c.id === card.id);
    if (idx < 0) return;
    const copy: HaosCard = JSON.parse(JSON.stringify(card));
    copy.id = `c_${Math.random().toString(36).slice(2, 10)}`;
    view.cards.splice(idx + 1, 0, copy);
    if (viewModeOf(view) === "icon-wall") view.cards = reflowIconWallCards(view.cards, wallColumnsOf(view));
  });
}

function openMoveToView(card: HaosCard): void {
  movingCard.value = card;
  moveTargetViewId.value = views.value.find((v) => v.id !== store.activeViewId)?.id ?? "";
  moveDialogOpen.value = true;
}

function confirmMoveToView(): void {
  const card = movingCard.value;
  const targetId = moveTargetViewId.value;
  if (!card || !targetId) return;
  store.updateDashboard((draft) => {
    const from = draft.views.find((v) => v.id === store.activeViewId);
    const to = draft.views.find((v) => v.id === targetId);
    if (!from || !to) return;
    from.cards = from.cards.filter((c) => c.id !== card.id);
    to.cards.push(card);
    if (viewModeOf(to) === "icon-wall") to.cards = reflowIconWallCards(to.cards, wallColumnsOf(to));
  });
  moveDialogOpen.value = false;
  movingCard.value = null;
}

async function loadSampleLayout(): Promise<void> {
  const hasUsable = store.entityList.some((e) => !e.hidden && !e.disabled && e.state !== "unavailable");
  if (!hasUsable) {
    ElMessage.warning(t("haos.wall.sampleEmpty"));
    return;
  }
  try {
    await ElMessageBox.confirm(t("haos.wall.sampleConfirm"), t("haos.wall.loadSample"), {
      type: "info",
      confirmButtonText: t("haos.wall.loadSample"),
      cancelButtonText: t("haos.editor.cancel"),
    });
  } catch {
    return;
  }
  const sample = buildSampleIconWallView(store.entityList, store.status.toggleDomains ?? [], t("haos.wall.sampleTitle"));
  sample.cards = reflowIconWallCards(sample.cards, wallColumnsOf(sample));
  const viewId = store.activeViewId;
  store.updateDashboard((draft) => {
    const view = draft.views.find((v) => v.id === viewId);
    if (view) {
      view.mode = "icon-wall";
      view.columns = null;
      view.square = true;
      view.cards = sample.cards;
    }
  });
}

function moveView(dir: -1 | 1): void {
  const viewId = store.activeViewId;
  store.updateDashboard((draft) => {
    const idx = draft.views.findIndex((v) => v.id === viewId);
    const target = idx + dir;
    if (idx < 0 || target < 0 || target >= draft.views.length) return;
    const tmp = draft.views[idx];
    draft.views[idx] = draft.views[target];
    draft.views[target] = tmp;
  });
}

async function deleteView(): Promise<void> {
  if (views.value.length <= 1) {
    ElMessage.warning(t("haos.views.lastViewCannotDelete"));
    return;
  }
  const viewId = store.activeViewId;
  const current = views.value.find((v) => v.id === viewId);
  try {
    await ElMessageBox.confirm(
      t("haos.views.deleteConfirm", { name: current?.title || t("haos.toolbar.untitledView") }),
      t("haos.views.deleteTitle"),
      {
        type: "warning",
        confirmButtonText: t("haos.views.delete"),
        cancelButtonText: t("haos.editor.cancel"),
      },
    );
  } catch {
    return;
  }
  store.updateDashboard((draft) => {
    draft.views = draft.views.filter((v) => v.id !== viewId);
  });
  viewDialogOpen.value = false;
  store.activeViewId = store.dashboard.views[0]?.id ?? "";
}

// ----- 页面生命周期(主布局 keep-alive 缓存复用:返回时不会重新 onMounted) -----
let pageActive = false;
let entering: Promise<void> | null = null;

function enterPage(): void {
  if (entering) return;
  entering = (async () => {
    if (!store.loaded) {
      await store.load();
      if (store.loadError) ElMessage.error(store.loadError);
    } else {
      // 从其他页面返回:刷新状态并重新建立 /ws/haos 实时通道
      await store.refreshStatus();
    }
    if (pageActive && !store.loadError) store.connectSocket();
  })().finally(() => {
    entering = null;
  });
}

onMounted(() => {
  pageActive = true;
  enterPage();
});

onActivated(() => {
  pageActive = true;
  enterPage();
});

// 离开页面即断开实时通道(保留编辑态与仪表板内存状态),返回时由 onActivated 重连
onDeactivated(() => {
  pageActive = false;
  store.disconnectSocket();
});

onBeforeRouteLeave(async () => {
  await store.flushSave();
});

onBeforeUnmount(() => {
  pageActive = false;
  store.teardown();
});
</script>

<style lang="scss" scoped>
.haos-page {
  padding: 22px 28px 120px;
  max-width: 1440px;
  margin: 0 auto;
  min-width: 0;
}
.haos-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}
.haos-header .page-title h2 {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-size: 28px;
  font-weight: 700;
  margin: 0;
}
.haos-header__icon {
  color: currentColor;
}
.haos-header__actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.haos-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--fnos-text-secondary);
  padding: 4px 10px;
  border-radius: 999px;
  background: var(--mf-fill-1);
  border: 1px solid var(--mf-border-1);
  max-width: 100%;
}
.haos-status__dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--fnos-text-muted);
  flex: 0 0 auto;
}
.haos-status.is-connected {
  color: var(--fnos-text-primary);
}
.haos-status.is-connected .haos-status__dot {
  background: var(--fnos-green);
  box-shadow: 0 0 0 3px var(--mf-green-soft);
}
.haos-status.is-connecting .haos-status__dot {
  background: var(--fnos-yellow);
}
.haos-status.is-disconnected .haos-status__dot {
  background: var(--fnos-red);
}
.haos-status.is-unconfigured .haos-status__dot {
  background: var(--fnos-text-muted);
}
.haos-status__text {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.haos-banner {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 14px;
  border-radius: var(--fnos-radius);
  margin-bottom: 12px;
  font-size: 13px;
  border: 1px solid var(--mf-border-2);
  background: var(--mf-surface-1);
  color: var(--fnos-text-primary);
}
.haos-banner__text {
  flex: 1 1 220px;
  min-width: 0;
  line-height: 1.5;
}
.haos-banner--info {
  border-color: var(--mf-blue-border);
  background: var(--mf-blue-soft);
}
.haos-banner--error {
  border-color: var(--mf-danger-border);
  background: var(--mf-danger-soft);
  color: var(--mf-danger-text);
}
.haos-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 64px 16px;
  color: var(--fnos-text-secondary);
  font-size: 13px;
}
.haos-state--error {
  color: var(--mf-danger-text);
}
.haos-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 14px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--mf-border-1);
}
.haos-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 240px;
  overflow-x: auto;
  overflow-y: hidden;
  padding-bottom: 2px;
  scrollbar-width: thin;
}
.haos-tab {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 6px 14px;
  border-radius: 999px;
  border: 1px solid var(--mf-border-2);
  background: var(--mf-fill-1);
  color: var(--fnos-text-secondary);
  font-size: 13px;
  cursor: pointer;
  font-family: inherit;
  white-space: nowrap;
  max-width: 200px;
}
.haos-tab:hover {
  background: var(--mf-fill-3);
  color: var(--fnos-text-primary);
}
.haos-tab.is-active {
  background: var(--mf-blue-soft-strong);
  border-color: var(--mf-blue-border);
  color: var(--fnos-text-primary);
  font-weight: 600;
}
.haos-tab--add {
  padding: 6px 10px;
  color: var(--fnos-blue);
}
.haos-tab__title {
  overflow: hidden;
  text-overflow: ellipsis;
}
.haos-toolbar__right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.haos-save {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  padding: 4px 8px;
  border-radius: var(--fnos-radius-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--fnos-text-secondary);
  cursor: pointer;
  font-family: inherit;
}
.haos-save:disabled {
  cursor: default;
}
.haos-save.is-saved {
  color: var(--fnos-green);
}
.haos-save.is-error {
  color: var(--mf-danger-text);
  border-color: var(--mf-danger-border);
  background: var(--mf-danger-soft);
}
.haos-content {
  min-height: 240px;
}
.haos-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 72px 16px;
  text-align: center;
  color: var(--fnos-text-tertiary);
  font-size: 13px;
  border: 1px dashed var(--mf-border-2);
  border-radius: var(--fnos-radius-lg);
  background: var(--mf-fill-1);
}
.haos-mobile {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.haos-mobile__item {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.haos-mobile__card {
  background: var(--mf-surface-2);
  border: 1px solid var(--mf-border-1);
  border-radius: var(--fnos-radius-lg);
  overflow: hidden;
  box-shadow: var(--mf-shadow-card);
  min-height: 76px;
}
.haos-mobile__item.is-editing .haos-mobile__card {
  pointer-events: none;
  border-color: var(--mf-blue-border);
}
.haos-mobile__actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.haos-viewdlg {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.haos-viewdlg__label {
  font-size: 12px;
  color: var(--fnos-text-secondary);
}
.haos-viewdlg__fields {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.haos-viewdlg__preview {
  max-height: 320px;
  overflow: auto;
  padding: 10px;
  border-radius: var(--fnos-radius-lg);
  background: var(--mf-fill-1);
  border: 1px solid var(--mf-border-1);
}
.haos-viewdlg__actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 6px;
}
@media (max-width: 768px) {
  .haos-page {
    padding: 14px 12px 140px;
  }
  .haos-header .page-title h2 {
    font-size: 24px;
  }
  .haos-toolbar {
    align-items: flex-start;
  }
  .haos-tabs {
    flex: 1 1 100%;
  }
  .haos-toolbar__right {
    width: 100%;
    justify-content: flex-start;
  }
}
</style>
