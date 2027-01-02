<template>
  <div class="haos-page">
    <!-- ===== 页头:大标题(不改浏览器标签标题);连接状态/重试/连接设置/编辑统一收进下方「更多」菜单 ===== -->
    <div class="page-header haos-header">
      <div class="page-title">
        <h2>
          <MfIcon name="HomeAssistant" :size="24" class="haos-header__icon" />
          {{ t("haos.title") }}
        </h2>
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

        <!-- 编辑操作(仅编辑态,对齐 Flutter 客户端):直接摆在「更多」按钮外面 -->
        <div v-if="store.editing" class="haos-edit-actions">
          <el-button size="small" :disabled="!activeView" @click="addSection">
            <MfIcon name="Plus" :size="13" />
            {{ t("haos.wall.addSection") }}
          </el-button>
          <el-button size="small" :disabled="!activeView" @click="openViewSettings">
            <MfIcon name="Settings" :size="13" />
            {{ t("haos.toolbar.viewSettings") }}
          </el-button>
          <el-button size="small" @click="openAddCardDialog()">
            <MfIcon name="Plus" :size="13" />
            {{ t("haos.toolbar.addCard") }}
          </el-button>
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

          <!-- 编辑态「完成」是主操作,留在外面;页头三件套(状态/重试/连接设置/编辑)收进「更多」菜单,编辑操作(添加分区/视图设置/添加卡片)摆在「更多」外面 -->
          <el-button
            v-if="store.editing && canManage"
            size="small"
            type="primary"
            :loading="finishing"
            @click="toggleEditing"
          >
            <MfIcon name="Check" :size="13" />
            {{ t("haos.header.done") }}
          </el-button>

          <!-- 更多菜单(对齐 Flutter 客户端):与页签同行,不换行;通用项(状态/重试/连接设置/编辑) -->
          <el-dropdown trigger="click" popper-class="haos-more-popper" @command="onMoreCommand">
            <el-button size="small">
              <MfIcon name="MoreHorizontal" :size="13" />
              {{ t("haos.toolbar.more") }}
            </el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <!-- 连接状态:仅展示不可点(对齐 Flutter PopupMenuButton 的 disabled 状态行) -->
                <li class="haos-more-status" role="presentation">
                  <span class="haos-status" :class="'is-' + statusClass">
                    <span class="haos-status__dot" />
                    <span class="haos-status__text">{{ store.loaded ? statusText : t("haos.loading") }}</span>
                  </span>
                </li>
                <el-dropdown-item
                  v-if="store.status.configured && !store.status.connected"
                  command="reconnect"
                  :disabled="store.reconnecting"
                >
                  <MfIcon name="RefreshCw" :size="13" />
                  {{ t("haos.connection.retry") }}
                </el-dropdown-item>
                <el-dropdown-item command="settings">
                  <MfIcon name="Settings" :size="13" />
                  {{ t("haos.connection.settings") }}
                </el-dropdown-item>
                <el-dropdown-item v-if="!store.editing && canManage" command="edit" divided>
                  <MfIcon name="Pencil" :size="13" />
                  {{ t("haos.header.edit") }}
                </el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </div>
      </div>

      <!-- ===== 桌面:图标墙 ===== -->
      <div v-if="!isMobile" class="haos-content">
        <div v-if="totalCards === 0 && !store.editing" class="haos-empty">
          <HaosIcon name="mdi:view-dashboard-outline" :size="42" />
          <span>{{ t("haos.wall.emptyHint") }}</span>
          <el-button
            v-if="canManage && store.status.connected"
            size="small"
            type="primary"
            @click="loadSampleLayout"
          >
            {{ t("haos.wall.loadSample") }}
          </el-button>
        </div>
        <IconWall
          v-else-if="activeView"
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
      </div>

      <!-- ===== 移动端:图标墙(与桌面同一套列数/宽度规则) ===== -->
      <div v-else class="haos-mobile">
        <div v-if="totalCards === 0 && !store.editing" class="haos-empty">
          <HaosIcon name="mdi:view-dashboard-outline" :size="42" />
          <span>{{ t("haos.wall.emptyHint") }}</span>
          <el-button
            v-if="canManage && store.status.connected"
            size="small"
            type="primary"
            @click="loadSampleLayout"
          >
            {{ t("haos.wall.loadSample") }}
          </el-button>
        </div>
        <IconWall
          v-else-if="activeView"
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
      </div>
    </template>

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
      @submit="onHaCardSubmit"
    />

    <!-- ===== 网格卡片编辑弹窗(整张卡一个整体,内部只放 1×1 小按钮) ===== -->
    <GridCardDialog
      v-model="gridCardOpen"
      :mode="gridCardMode"
      :card="gridCardEditCard"
      :mobile="isMobile"
      @submit="onGridCardSubmit"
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

    <!-- ===== 视图设置弹窗(改名/列数实时预览/排序/删除) ===== -->
    <el-dialog
      v-model="viewDialogOpen"
      :append-to-body="true"
      :title="t('haos.views.settings')"
      width="860px"
      class="haos-dialog"
    >
      <div class="haos-viewdlg">
        <span class="haos-viewdlg__label">{{ t("haos.views.name") }}</span>
        <el-input v-model="viewDraftName" maxlength="100" @keyup.enter="saveViewName" />
        <div class="haos-viewdlg__fields">
          <span class="haos-viewdlg__label">{{ t("haos.wall.columns") }}</span>
          <el-select v-model="viewDraftColumns" size="small">
            <el-option :label="t('haos.wall.auto')" :value="0" />
            <el-option v-for="n in 12" :key="n" :label="String(n)" :value="n" />
          </el-select>
        </div>
        <div class="haos-viewdlg__preview">
          <IconWall v-if="viewPreview" :view="viewPreview" preview />
        </div>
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
import IconWall from "./components/IconWall.vue";
import AddCardDialog from "./components/AddCardDialog.vue";
import HaCardDialog from "./components/HaCardDialog.vue";
import GridCardDialog from "./components/GridCardDialog.vue";
import HaosConnectionDialog from "./components/HaosConnectionDialog.vue";
import { useHaosStore } from "./store";
import { useIsMobile } from "@/composables/useIsMobile";
import {
  buildSampleIconWallView,
  clearSection,
  cloneCardWithNewIds,
  createSection,
  deleteSection,
  moveSection,
  nextViewId,
} from "./iconWall";
import type { HaosCard, HaosCardType, HaosSection, HaosStatus, HaosView } from "./types";

const { t } = useI18n();
const store = useHaosStore();
const isMobile = useIsMobile();

// 所有登录用户均可见并可编辑自己的仪表板;HA 端权限由各自令牌决定。
const canManage = computed(() => true);

const finishing = ref(false);
const viewDialogOpen = ref(false);
const viewDraftName = ref("");
const viewDraftColumns = ref(0);
const addCardDialogOpen = ref(false);
const connDialogOpen = ref(false);
const haCardOpen = ref(false);
const haCardMode = ref<"add" | "edit">("add");
const haCardType = ref<HaosCardType>("tile");
const haCardEditCard = ref<HaosCard | null>(null);
const haCardInitialEntities = ref<string[]>([]);
const gridCardOpen = ref(false);
const gridCardMode = ref<"add" | "edit">("add");
const gridCardEditCard = ref<HaosCard | null>(null);
const addCardSectionId = ref<string | null>(null);
const moveDialogOpen = ref(false);
const moveTargetViewId = ref("");
const movingCard = ref<HaosCard | null>(null);

const views = computed(() => store.dashboard.views);
const activeView = computed(() => store.activeView);
const totalCards = computed(() => activeView.value?.sections.reduce((n, s) => n + s.cards.length, 0) ?? 0);
const viewPreview = computed<HaosView | null>(() => {
  if (!activeView.value) return null;
  return {
    ...activeView.value,
    columns: viewDraftColumns.value || null,
  };
});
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
    if (!view) return;
    for (const sec of view.sections) sec.cards = sec.cards.filter((c) => c.id !== card.id);
  });
}

function addView(): void {
  const id = nextViewId(views.value);
  store.updateDashboard((draft) => {
    draft.views.push({
      id,
      title: t("haos.views.defaultName", { index: draft.views.length + 1 }),
      sections: [createSection()],
    });
  });
  store.activeViewId = id;
}

/** 视图内新增一个匿名空分区(对齐 HA 添加分区:分区无标题字段)。 */
function addSection(): void {
  const viewId = store.activeViewId;
  store.updateDashboard((draft) => {
    const view = draft.views.find((v) => v.id === viewId);
    if (view) view.sections.push(createSection());
  });
}

function openViewSettings(): void {
  const v = activeView.value;
  viewDraftName.value = v?.title ?? "";
  viewDraftColumns.value = typeof v?.columns === "number" ? v.columns : 0;
  viewDialogOpen.value = true;
}

/**
 * 工具栏「更多」菜单(对齐 Flutter 客户端):通用项
 * - 重试连接 / HA 连接设置 / 编辑(非编辑态;编辑态由外面的「完成」按钮承担)
 * 编辑态的编辑操作(添加分区/视图设置/添加卡片)直接摆在工具栏「更多」按钮外面。
 */
function onMoreCommand(cmd: string): void {
  if (cmd === "reconnect") void store.reconnect();
  else if (cmd === "settings") connDialogOpen.value = true;
  else if (cmd === "edit") void toggleEditing();
}

function saveViewName(): void {
  const name = viewDraftName.value.trim();
  if (!name) {
    ElMessage.warning(t("haos.views.emptyName"));
    return;
  }
  const viewId = store.activeViewId;
  const columns = viewDraftColumns.value || null;
  store.updateDashboard((draft) => {
    const view = draft.views.find((v) => v.id === viewId);
    if (!view) return;
    view.title = name;
    if (columns === null) delete view.columns;
    else view.columns = columns;
  });
  viewDialogOpen.value = false;
}

function openAddCardDialog(_?: unknown, sectionId?: string): void {
  addCardSectionId.value = sectionId ?? null;
  addCardDialogOpen.value = true;
}

function onAddCardPick(type: HaosCardType, entities: string[]): void {
  if (type === "grid") {
    gridCardMode.value = "add";
    gridCardEditCard.value = null;
    gridCardOpen.value = true;
    return;
  }
  haCardMode.value = "add";
  haCardType.value = type;
  haCardEditCard.value = null;
  haCardInitialEntities.value = entities;
  haCardOpen.value = true;
}

function openHaEditCard(card: HaosCard): void {
  addCardSectionId.value = null;
  if (card.type === "grid") {
    gridCardMode.value = "edit";
    gridCardEditCard.value = JSON.parse(JSON.stringify(card)) as HaosCard;
    gridCardOpen.value = true;
    return;
  }
  haCardMode.value = "edit";
  haCardType.value = card.type;
  haCardEditCard.value = JSON.parse(JSON.stringify(card)) as HaosCard;
  haCardInitialEntities.value = [];
  haCardOpen.value = true;
}

/** 往视图的指定分区末尾追加卡片;未指定分区/分区不存在时放进最后一个分区。 */
function insertCardIntoView(view: HaosView, card: HaosCard, sectionId: string | null): void {
  if (!view.sections.length) view.sections.push(createSection());
  const target =
    (sectionId ? view.sections.find((s) => s.id === sectionId) : undefined) ?? view.sections[view.sections.length - 1];
  target.cards.push(card);
}

/** 在所有分区中按 id 替换卡片(编辑保存)。 */
function replaceCardInView(view: HaosView, card: HaosCard): void {
  for (const sec of view.sections) {
    const idx = sec.cards.findIndex((c) => c.id === card.id);
    if (idx >= 0) {
      sec.cards.splice(idx, 1, card);
      return;
    }
  }
}

function onHaCardSubmit(card: HaosCard): void {
  const viewId = store.activeViewId;
  const isAdd = haCardMode.value === "add";
  const targetSectionId = addCardSectionId.value;
  store.updateDashboard((draft) => {
    const view = draft.views.find((v) => v.id === viewId) ?? draft.views[0];
    if (!view) return;
    if (isAdd) insertCardIntoView(view, card, targetSectionId);
    else replaceCardInView(view, card);
  });
  addCardSectionId.value = null;
}

function onGridCardSubmit(card: HaosCard): void {
  const viewId = store.activeViewId;
  const isAdd = gridCardMode.value === "add";
  const targetSectionId = addCardSectionId.value;
  store.updateDashboard((draft) => {
    const view = draft.views.find((v) => v.id === viewId) ?? draft.views[0];
    if (!view) return;
    if (isAdd) insertCardIntoView(view, card, targetSectionId);
    else replaceCardInView(view, card);
  });
  addCardSectionId.value = null;
}

/** 分区末尾菜单:移动分区 / 清空或删除分区(分区无标题,不再有编辑标题/在后方新增分区)。 */
async function onSectionCommand(cmd: string, section: HaosSection): Promise<void> {
  const viewId = store.activeViewId;
  if (cmd === "moveLeft" || cmd === "moveRight") {
    store.updateDashboard((draft) => {
      const v = draft.views.find((x) => x.id === viewId);
      if (!v) return;
      v.sections = moveSection(v.sections, section.id, cmd === "moveLeft" ? -1 : 1);
    });
    return;
  }
  if (cmd === "clear" || cmd === "delete") {
    const key = cmd === "clear" ? "haos.wall.clearSectionConfirm" : "haos.wall.deleteSectionConfirm";
    const title = cmd === "clear" ? t("haos.wall.clearSection") : t("haos.wall.deleteSection");
    try {
      await ElMessageBox.confirm(t(key, { count: section.cards.length }), title, {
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
      v.sections = cmd === "clear" ? clearSection(v.sections, section.id) : deleteSection(v.sections, section.id);
    });
  }
}

function onIconWallReorder(nextSections: HaosSection[]): void {
  const viewId = store.activeViewId;
  store.updateDashboard((draft) => {
    const view = draft.views.find((v) => v.id === viewId);
    if (view) view.sections = nextSections;
  });
}

function duplicateCard(card: HaosCard): void {
  const viewId = store.activeViewId;
  store.updateDashboard((draft) => {
    const view = draft.views.find((v) => v.id === viewId);
    if (!view) return;
    for (const sec of view.sections) {
      const idx = sec.cards.findIndex((c) => c.id === card.id);
      if (idx >= 0) {
        // grid 卡片复制:整卡复制且内部按钮重新生成 id
        sec.cards.splice(idx + 1, 0, cloneCardWithNewIds(card));
        return;
      }
    }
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
    for (const sec of from.sections) sec.cards = sec.cards.filter((c) => c.id !== card.id);
    insertCardIntoView(to, card, null);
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
  const viewId = store.activeViewId;
  store.updateDashboard((draft) => {
    const view = draft.views.find((v) => v.id === viewId);
    if (view) {
      view.columns = null;
      view.sections = sample.sections;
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
/* 「更多」菜单(popper teleport 到 body,用 :global 限定菜单宽度,窄屏不溢出) */
:global(.haos-more-popper .el-dropdown-menu) {
  min-width: 200px;
  max-width: min(320px, calc(100vw - 24px));
}
/* 「更多」菜单顶部的连接状态行:仅展示,不可点击 */
.haos-more-status {
  list-style: none;
  padding: 6px 12px 8px;
}
.haos-more-status .haos-status {
  background: transparent;
  border-color: transparent;
  padding: 0;
  font-size: 13px;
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
  /* 页签行单行布局(对齐 Flutter 客户端):右侧轻操作组内联,不换行;
     页签过多时由 .haos-tabs 横向滚动消化 */
  flex-wrap: nowrap;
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
  /* 轻操作组(保存状态 + 完成 + 更多)保持单行,窄屏下不换行 */
  flex: 0 0 auto;
  flex-wrap: nowrap;
  white-space: nowrap;
}
/* 编辑态编辑操作组(添加分区/视图设置/添加卡片):摆在「更多」按钮外面,宽屏与页签同行 */
.haos-edit-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
  flex-wrap: nowrap;
  white-space: nowrap;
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
  /* 工具栏保持单行(对齐 Flutter 窄屏布局):页签横向滚动,轻操作组(保存/完成/更多)内联第一行;
     编辑操作组(添加分区/视图设置/添加卡片)换到第二行 */
  .haos-toolbar {
    flex-wrap: wrap;
  }
  .haos-tabs {
    flex: 1 1 auto;
    order: 1;
  }
  .haos-toolbar__right {
    order: 2;
  }
  .haos-edit-actions {
    order: 3;
    flex: 1 1 100%;
    flex-wrap: wrap;
  }
}
</style>
