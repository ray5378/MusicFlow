<template>
  <div ref="gridRef" class="haos-grid" :style="{ height: gridHeight }">
    <div
      v-for="card in displayCards"
      :key="card.id"
      class="haos-grid__item"
      :class="{
        'is-editing': editing,
        'is-heading': card.type === 'heading',
        'is-active': dragId === card.id,
        'is-dragging': dragId === card.id && dragKind === 'move',
        'is-resizing': dragId === card.id && dragKind === 'resize',
      }"
      :style="itemStyle(card)"
    >
      <div class="haos-grid__card">
        <CardHost :card="card" :editing="editing" />
      </div>
      <div v-if="editing" class="haos-grid__overlay" @pointerdown.prevent="startDrag(card, $event)">
        <div class="haos-grid__tools">
          <button
            type="button"
            class="haos-grid__tool"
            :aria-label="t('haos.editor.editCard')"
            :title="t('haos.editor.editCard')"
            @pointerdown.stop
            @click.stop="emit('edit', card)"
          >
            <MfIcon name="Pencil" :size="13" />
          </button>
          <button
            type="button"
            class="haos-grid__tool haos-grid__tool--danger"
            :aria-label="t('haos.editor.deleteCard')"
            :title="t('haos.editor.deleteCard')"
            @pointerdown.stop
            @click.stop="emit('delete', card)"
          >
            <MfIcon name="Trash2" :size="13" />
          </button>
        </div>
      </div>
      <div
        v-if="editing"
        class="haos-grid__resize"
        :title="t('haos.editor.resize')"
        @pointerdown.prevent.stop="startResize(card, $event)"
      >
        <span class="haos-grid__resize-grip" />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { useI18n } from "vue-i18n";
import CardHost from "./CardHost.vue";
import {
  HAOS_GRID_COLS,
  HAOS_ROW_HEIGHT,
  computeDragRect,
  computeResizeRect,
  layoutBottom,
  resolveCollisions,
  type HaosRect,
} from "../grid";
import type { HaosCard } from "../types";

const props = defineProps<{ cards: HaosCard[]; editing: boolean }>();
const emit = defineEmits<{
  (e: "commit", cards: HaosCard[]): void;
  (e: "edit", card: HaosCard): void;
  (e: "delete", card: HaosCard): void;
}>();

const { t } = useI18n();
const gridRef = ref<HTMLElement | null>(null);
const preview = ref<HaosCard[] | null>(null);
const dragId = ref("");
const dragKind = ref<"move" | "resize" | "">("");

interface DragState {
  kind: "move" | "resize";
  id: string;
  startX: number;
  startY: number;
  startRect: HaosRect;
  baseCards: HaosCard[];
  colWidth: number;
  preview: HaosCard[] | null;
}
let dragState: DragState | null = null;

const displayCards = computed(() => preview.value ?? props.cards);
const gridHeight = computed(() => {
  const rows = Math.max(4, layoutBottom(displayCards.value) + 1);
  return `${rows * HAOS_ROW_HEIGHT}px`;
});

function itemStyle(card: HaosCard): Record<string, string> {
  return {
    left: `${(card.x / HAOS_GRID_COLS) * 100}%`,
    width: `${(card.w / HAOS_GRID_COLS) * 100}%`,
    top: `${card.y * HAOS_ROW_HEIGHT}px`,
    height: `${card.h * HAOS_ROW_HEIGHT}px`,
  };
}

function beginDrag(card: HaosCard, ev: PointerEvent, kind: "move" | "resize"): void {
  if (!props.editing || !gridRef.value) return;
  const width = gridRef.value.clientWidth || 1;
  dragState = {
    kind,
    id: card.id,
    startX: ev.clientX,
    startY: ev.clientY,
    startRect: { x: card.x, y: card.y, w: card.w, h: card.h },
    baseCards: props.cards.map((c) => ({ ...c })),
    colWidth: width / HAOS_GRID_COLS,
    preview: null,
  };
  dragId.value = card.id;
  dragKind.value = kind;
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", onPointerCancel);
  window.addEventListener("keydown", onKeyDown);
}

function startDrag(card: HaosCard, ev: PointerEvent): void {
  beginDrag(card, ev, "move");
}

function startResize(card: HaosCard, ev: PointerEvent): void {
  beginDrag(card, ev, "resize");
}

function onPointerMove(ev: PointerEvent): void {
  const state = dragState;
  if (!state) return;
  const dx = ev.clientX - state.startX;
  const dy = ev.clientY - state.startY;
  const rect =
    state.kind === "move"
      ? computeDragRect(state.startRect, dx, dy, state.colWidth, HAOS_ROW_HEIGHT)
      : computeResizeRect(state.startRect, dx, dy, state.colWidth, HAOS_ROW_HEIGHT);
  const next = resolveCollisions(state.baseCards, state.id, rect);
  state.preview = next;
  preview.value = next;
}

function cleanupDrag(): void {
  window.removeEventListener("pointermove", onPointerMove);
  window.removeEventListener("pointerup", onPointerUp);
  window.removeEventListener("pointercancel", onPointerCancel);
  window.removeEventListener("keydown", onKeyDown);
  dragState = null;
  preview.value = null;
  dragId.value = "";
  dragKind.value = "";
}

function onPointerUp(): void {
  const state = dragState;
  const committed = state?.preview ?? null;
  cleanupDrag();
  if (committed) emit("commit", committed);
}

function onPointerCancel(): void {
  cleanupDrag();
}

function onKeyDown(ev: KeyboardEvent): void {
  if (ev.key === "Escape") {
    ev.preventDefault();
    cleanupDrag();
    return;
  }
  if (dragState) {
    // 拖拽/缩放期间阻止页面滚动与快捷键副作用
    if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", " "].includes(ev.key)) ev.preventDefault();
  }
}

onBeforeUnmount(cleanupDrag);
</script>

<style lang="scss" scoped>
.haos-grid {
  position: relative;
  width: 100%;
  min-height: 200px;
}
.haos-grid__item {
  position: absolute;
  padding: 4px;
  box-sizing: border-box;
  transition: top 0.12s ease, left 0.12s ease, width 0.12s ease, height 0.12s ease;
}
.haos-grid__item.is-active {
  transition: none;
  z-index: 5;
}
.haos-grid__card {
  /* 用相对定位 top 实现悬停上浮, 不用 transform: 卡片内含 HLS video, transform 会把卡片提升为独立 GPU 合成层,
     视频帧刷新时会与 hover 阴影/背景合成层竞态, 导致阴影周期性单帧丢失(底部闪烁). top 走常规绘制, 视觉等价且无竞态. */
  position: relative;
  top: 0;
  width: 100%;
  height: 100%;
  background: var(--mf-surface-2);
  border: 1px solid var(--mf-border-1);
  border-radius: var(--fnos-radius-lg);
  overflow: hidden;
  box-shadow: var(--mf-shadow-card);
  transition: top 0.22s ease, background 0.22s ease, box-shadow 0.22s ease;
}
@media (hover: hover) {
  .haos-grid__item:not(.is-editing):not(.is-heading):hover .haos-grid__card {
    top: -5px;
    background: var(--mf-fill-3);
    box-shadow: var(--mf-shadow-card-hover);
  }
  .haos-grid__item:not(.is-editing):not(.is-heading):active .haos-grid__card {
    top: -2px;
  }
}
@media (prefers-reduced-motion: reduce) {
  .haos-grid__card {
    transition: background 0.22s ease, box-shadow 0.22s ease;
  }
  .haos-grid__item:hover .haos-grid__card {
    top: 0;
  }
}
.haos-grid__item.is-editing .haos-grid__card {
  border-color: var(--mf-border-3);
}
.haos-grid__overlay {
  position: absolute;
  inset: 4px;
  border-radius: var(--fnos-radius-lg);
  border: 1px dashed var(--mf-blue-border);
  background: var(--mf-blue-soft);
  cursor: grab;
  touch-action: none;
  display: flex;
  align-items: flex-start;
  justify-content: flex-end;
  padding: 6px;
}
.haos-grid__item.is-dragging .haos-grid__overlay {
  cursor: grabbing;
  background: var(--mf-blue-soft-strong);
  box-shadow: var(--mf-shadow-float);
}
.haos-grid__item.is-resizing .haos-grid__overlay {
  cursor: default;
}
.haos-grid__tools {
  display: inline-flex;
  gap: 4px;
}
.haos-grid__tool {
  width: 26px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  border: 1px solid var(--mf-border-2);
  background: var(--mf-solid-bg);
  color: var(--fnos-text-primary);
  cursor: pointer;
  padding: 0;
}
.haos-grid__tool:hover {
  background: var(--mf-fill-4);
}
.haos-grid__tool--danger {
  color: var(--mf-danger-text);
}
.haos-grid__resize {
  position: absolute;
  right: 4px;
  bottom: 4px;
  width: 22px;
  height: 22px;
  display: flex;
  align-items: flex-end;
  justify-content: flex-end;
  cursor: nwse-resize;
  touch-action: none;
  z-index: 6;
}
.haos-grid__resize-grip {
  width: 12px;
  height: 12px;
  border-right: 2px solid var(--mf-blue-border);
  border-bottom: 2px solid var(--mf-blue-border);
  border-bottom-right-radius: 3px;
}
</style>
