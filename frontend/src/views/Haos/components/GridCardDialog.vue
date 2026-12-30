<template>
  <el-dialog
    :model-value="modelValue"
    :append-to-body="true"
    width="1000px"
    :fullscreen="mobile"
    class="haos-dialog haos-griddlg"
    :close-on-click-modal="false"
    @update:model-value="onVisibleChange"
    @open="initDraft"
  >
    <template #header>
      <div class="haos-griddlg__header">
        <span class="haos-griddlg__title">{{ t("haos.wall.gridConfigTitle") }}</span>
      </div>
    </template>

    <div v-if="draft" class="haos-griddlg__body">
      <!-- 左侧:列数 / 正方形 / 按钮列表(整张网格卡片是一个整体) -->
      <div class="haos-griddlg__form">
        <div class="haos-griddlg__row">
          <label class="haos-field">
            <span class="haos-field__label">{{ t("haos.wall.columns") }}</span>
            <el-select v-model="draft.columns" size="small">
              <el-option v-for="n in 12" :key="n" :label="String(n)" :value="n" />
            </el-select>
          </label>
          <label class="haos-field haos-field--switch">
            <span class="haos-field__label">{{ t("haos.wall.square") }}</span>
            <el-switch v-model="draft.square" />
          </label>
        </div>

        <div class="haos-field">
          <div class="haos-griddlg__list-head">
            <span class="haos-field__label">{{ t("haos.wall.gridButtons", { count: draft.cards.length }) }}</span>
            <el-button size="small" type="primary" plain @click="addChild">
              <MfIcon name="Plus" :size="13" />{{ t("haos.wall.addButton") }}
            </el-button>
          </div>
          <div v-if="draft.cards.length" class="haos-griddlg__list">
            <div v-for="(child, idx) in draft.cards" :key="child.id" class="haos-griddlg__item">
              <span class="haos-griddlg__item-icon"><HaosIcon :name="childIcon(child)" :size="18" /></span>
              <span class="haos-griddlg__item-name">{{ childLabel(child) }}</span>
              <span class="haos-griddlg__item-tools">
                <button
                  type="button"
                  class="haos-griddlg__tool"
                  :disabled="idx === 0"
                  :aria-label="t('haos.wall.moveUpChild')"
                  :title="t('haos.wall.moveUpChild')"
                  @click="moveChild(idx, -1)"
                >
                  <HaosIcon name="mdi:arrow-up" :size="15" />
                </button>
                <button
                  type="button"
                  class="haos-griddlg__tool"
                  :disabled="idx === draft.cards.length - 1"
                  :aria-label="t('haos.wall.moveDownChild')"
                  :title="t('haos.wall.moveDownChild')"
                  @click="moveChild(idx, 1)"
                >
                  <HaosIcon name="mdi:arrow-down" :size="15" />
                </button>
                <button
                  type="button"
                  class="haos-griddlg__tool"
                  :aria-label="t('haos.editor.editCard')"
                  :title="t('haos.editor.editCard')"
                  @click="editChild(child)"
                >
                  <HaosIcon name="mdi:pencil-outline" :size="15" />
                </button>
                <button
                  type="button"
                  class="haos-griddlg__tool is-danger"
                  :aria-label="t('haos.editor.delete')"
                  :title="t('haos.editor.delete')"
                  @click="removeChild(idx)"
                >
                  <HaosIcon name="mdi:trash-can-outline" :size="15" />
                </button>
              </span>
            </div>
          </div>
          <div v-else class="haos-griddlg__blank">{{ t("haos.wall.gridEmpty") }}</div>
        </div>

        <div class="haos-griddlg__hint">{{ t("haos.wall.gridScopeHint") }}</div>
      </div>

      <!-- 右侧:实时预览(按分区宽度 500 缩放显示) -->
      <div class="haos-griddlg__preview">
        <div class="haos-griddlg__preview-title">{{ t("haos.wall.preview") }}</div>
        <div ref="stageRef" class="haos-griddlg__preview-stage">
          <GridCard :card="previewCard" :block-width="stageWidth" preview />
        </div>
      </div>
    </div>

    <template #footer>
      <el-button @click="onCancel">{{ t("haos.editor.cancel") }}</el-button>
      <el-button type="primary" :disabled="mode === 'edit' && !dirty" @click="onSubmit">
        {{ t("haos.editor.save") }}
      </el-button>
    </template>
  </el-dialog>

  <!-- 网格卡片内单个小按钮的配置(复用 HA 卡片编辑弹窗;只允许 tile/button) -->
  <HaCardDialog
    v-model="childOpen"
    :mode="childMode"
    :card-type="childType"
    :card="childCard"
    :initial-entities="[]"
    :mobile="mobile"
    @submit="onChildSubmit"
  />
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ElMessageBox } from "element-plus";
import HaosIcon from "./HaosIcon.vue";
import GridCard from "./GridCard.vue";
import HaCardDialog from "./HaCardDialog.vue";
import { GRID_CARD_DEFAULT_COLUMNS, genHaosId } from "../iconWall";
import { normalizeIconRef, resolveEntityIcon, resolveEntityName } from "../iconMap";
import { useHaosStore } from "../store";
import type { HaosCard, HaosGridChildType } from "../types";

type GridDraft = { id: string; columns: number; square: boolean; cards: HaosCard[] };

const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    mode: "add" | "edit";
    card?: HaosCard | null;
    mobile?: boolean;
  }>(),
  { card: null, mobile: false },
);
const emit = defineEmits<{
  (e: "update:modelValue", value: boolean): void;
  (e: "submit", card: HaosCard): void;
}>();

const { t } = useI18n();
const store = useHaosStore();

const draft = ref<GridDraft | null>(null);
const baseline = ref("");
const suppressCancel = ref(false);

const childOpen = ref(false);
const childMode = ref<"add" | "edit">("add");
const childType = ref<HaosGridChildType>("tile");
const childCard = ref<HaosCard | null>(null);

const stageRef = ref<HTMLElement | null>(null);
const stageWidth = ref(420);
let stageObserver: ResizeObserver | null = null;

const dirty = computed(() => JSON.stringify(draft.value) !== baseline.value);

const previewCard = computed<HaosCard>(() => {
  const d = draft.value;
  return {
    id: d?.id ?? "preview",
    type: "grid",
    columns: d?.columns ?? GRID_CARD_DEFAULT_COLUMNS,
    square: d?.square !== false,
    cards: d?.cards ?? [],
  };
});

function childEntityId(child: HaosCard): string {
  return child.entities?.[0] ?? "";
}
function childLabel(child: HaosCard): string {
  const title = typeof child.title === "string" ? child.title.trim() : "";
  if (title) return title;
  const id = childEntityId(child);
  const e = id ? store.getEntity(id) : undefined;
  if (e) return resolveEntityName(e, { row: id ? child.rows?.[id] : undefined, entity: id ? store.getEntityOverride(id) : undefined });
  return id || t("haos.cards.button");
}
function childIcon(child: HaosCard): string {
  const cardIcon = normalizeIconRef(child.icon);
  if (cardIcon) return cardIcon;
  const id = childEntityId(child);
  const e = id ? store.getEntity(id) : undefined;
  if (e) return resolveEntityIcon(e, { row: id ? child.rows?.[id] : undefined, entity: id ? store.getEntityOverride(id) : undefined });
  return "mdi:gesture-tap-button";
}

function addChild(): void {
  childMode.value = "add";
  childType.value = "tile";
  childCard.value = null;
  childOpen.value = true;
}
function editChild(child: HaosCard): void {
  childMode.value = "edit";
  childType.value = child.type === "button" ? "button" : "tile";
  childCard.value = JSON.parse(JSON.stringify(child)) as HaosCard;
  childOpen.value = true;
}
function onChildSubmit(card: HaosCard): void {
  if (!draft.value) return;
  // 只接受 1×1 小按钮类型
  if (card.type !== "tile" && card.type !== "button") return;
  if (childMode.value === "add") {
    draft.value.cards.push(card);
  } else {
    const idx = draft.value.cards.findIndex((c) => c.id === card.id);
    if (idx >= 0) draft.value.cards.splice(idx, 1, card);
  }
}
function moveChild(idx: number, dir: -1 | 1): void {
  const cards = draft.value?.cards;
  if (!cards) return;
  const target = idx + dir;
  if (idx < 0 || idx >= cards.length || target < 0 || target >= cards.length) return;
  const tmp = cards[idx];
  cards[idx] = cards[target];
  cards[target] = tmp;
}
function removeChild(idx: number): void {
  draft.value?.cards.splice(idx, 1);
}

function observeStage(): void {
  stageObserver?.disconnect();
  stageObserver = null;
  void nextTick(() => {
    const el = stageRef.value;
    if (!el) return;
    stageWidth.value = el.clientWidth || 420;
    if (typeof ResizeObserver !== "undefined") {
      stageObserver = new ResizeObserver((entries) => {
        const w = entries[0]?.contentRect.width;
        if (w) stageWidth.value = w;
      });
      stageObserver.observe(el);
    }
  });
}

function initDraft(): void {
  let base: GridDraft;
  if (props.mode === "edit" && props.card) {
    const src = JSON.parse(JSON.stringify(props.card)) as HaosCard;
    base = {
      id: src.id,
      columns: src.columns && Number.isInteger(src.columns) ? Math.min(12, Math.max(1, src.columns)) : GRID_CARD_DEFAULT_COLUMNS,
      square: src.square !== false,
      cards: (src.cards ?? []).filter((c) => c.type === "tile" || c.type === "button"),
    };
  } else {
    base = { id: genHaosId("c"), columns: GRID_CARD_DEFAULT_COLUMNS, square: true, cards: [] };
  }
  draft.value = base;
  baseline.value = JSON.stringify(base);
  suppressCancel.value = false;
  childOpen.value = false;
  observeStage();
}

function closeWithoutConfirm(): void {
  suppressCancel.value = false;
  emit("update:modelValue", false);
}
function onVisibleChange(v: boolean): void {
  if (!v) {
    if (suppressCancel.value) {
      closeWithoutConfirm();
      return;
    }
    void onCancel();
    return;
  }
  emit("update:modelValue", true);
}
async function onCancel(): Promise<void> {
  if (suppressCancel.value) {
    closeWithoutConfirm();
    return;
  }
  if (dirty.value) {
    try {
      await ElMessageBox.confirm(t("haos.wall.unsavedChanges"), t("haos.editor.cancel"), {
        type: "warning",
        confirmButtonText: t("haos.editor.cancel"),
        cancelButtonText: t("haos.editor.done"),
      });
    } catch {
      return;
    }
  }
  suppressCancel.value = true;
  emit("update:modelValue", false);
}

function onSubmit(): void {
  const d = draft.value;
  if (!d) return;
  const card: HaosCard = {
    id: d.id,
    type: "grid",
    columns: Math.min(12, Math.max(1, Math.round(d.columns || GRID_CARD_DEFAULT_COLUMNS))),
    square: !!d.square,
    cards: JSON.parse(JSON.stringify(d.cards)) as HaosCard[],
  };
  suppressCancel.value = true;
  emit("submit", card);
  emit("update:modelValue", false);
}

watch(
  () => props.modelValue,
  (open) => {
    if (open) initDraft();
    else {
      stageObserver?.disconnect();
      stageObserver = null;
    }
  },
);
onBeforeUnmount(() => {
  stageObserver?.disconnect();
  stageObserver = null;
});
</script>

<style lang="scss" scoped>
.haos-griddlg__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-right: 24px;
}
.haos-griddlg__title {
  font-size: 16px;
  font-weight: 600;
  color: var(--fnos-text-primary);
}
.haos-griddlg__body {
  display: flex;
  gap: 20px;
  align-items: stretch;
  min-height: 360px;
}
.haos-griddlg__form {
  flex: 1 1 440px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 14px;
  max-height: 66vh;
  overflow: auto;
  padding-right: 4px;
}
.haos-griddlg__row {
  display: flex;
  align-items: flex-end;
  gap: 16px;
  flex-wrap: wrap;
}
.haos-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.haos-field--switch {
  min-width: 88px;
}
.haos-field__label {
  font-size: 12px;
  color: var(--fnos-text-secondary);
}
.haos-griddlg__list-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.haos-griddlg__list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.haos-griddlg__item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: var(--fnos-radius);
  border: 1px solid var(--mf-border-1);
  background: var(--mf-fill-1);
  min-width: 0;
}
.haos-griddlg__item-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  flex: 0 0 auto;
  border-radius: var(--fnos-radius-sm);
  background: var(--mf-fill-2);
  color: var(--fnos-text-primary);
}
.haos-griddlg__item-name {
  flex: 1 1 auto;
  min-width: 0;
  font-size: 13px;
  color: var(--fnos-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.haos-griddlg__item-tools {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: 0 0 auto;
}
.haos-griddlg__tool {
  width: 26px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--fnos-text-secondary);
  cursor: pointer;
  padding: 0;
  &:hover:not(:disabled) {
    background: var(--mf-fill-3);
    color: var(--fnos-text-primary);
  }
  &:disabled {
    opacity: 0.35;
    cursor: default;
  }
  &.is-danger:hover:not(:disabled) {
    color: var(--mf-danger-text);
    background: var(--mf-danger-soft);
  }
}
.haos-griddlg__blank {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 96px;
  border: 1px dashed var(--mf-border-2);
  border-radius: var(--fnos-radius-lg);
  color: var(--fnos-text-tertiary);
  font-size: 12px;
  background: var(--mf-fill-1);
}
.haos-griddlg__hint {
  font-size: 12px;
  line-height: 1.5;
  color: var(--fnos-text-tertiary);
}
.haos-griddlg__preview {
  flex: 0 0 360px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  border-left: 1px solid var(--mf-border-1);
  padding-left: 20px;
  min-width: 0;
}
.haos-griddlg__preview-title {
  font-size: 12px;
  color: var(--fnos-text-secondary);
}
.haos-griddlg__preview-stage {
  width: 100%;
  min-height: 180px;
  padding: 14px;
  box-sizing: border-box;
  border-radius: var(--fnos-radius-lg);
  background: var(--mf-fill-1);
  border: 1px solid var(--mf-border-1);
  overflow: hidden;
}
@media (max-width: 768px) {
  .haos-griddlg__body {
    flex-direction: column;
    gap: 12px;
  }
  .haos-griddlg__preview {
    flex: none;
    border-left: none;
    border-top: 1px solid var(--mf-border-1);
    padding-left: 0;
    padding-top: 12px;
  }
}
</style>
