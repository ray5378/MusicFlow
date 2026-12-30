<template>
  <div ref="rootRef" class="haos-wall" :class="{ 'is-editing': editing, 'is-preview': preview }" :style="gridStyle">
    <div
      v-for="(card, idx) in view.cards"
      :key="card.id"
      class="haos-wall__item"
      :class="{ 'is-dragging': dragIndex === idx }"
      :style="itemStyle(card)"
      :draggable="editing && !preview"
      @dragstart="onDragStart(idx, $event)"
      @dragover.prevent
      @drop.prevent="onDrop(idx)"
      @dragend="dragIndex = -1"
    >
      <div class="haos-wall__body">
        <IconWallCell
          v-if="card.type === 'tile' || card.type === 'button'"
          :card="card"
          :square="square"
          :editing="editing"
          :preview="preview"
        />
        <CardHost v-else :card="card" :editing="editing" />
      </div>

      <!-- HA 编辑态覆盖层:卡片内容 inert,hover/点击显示铅笔与更多菜单 -->
      <div v-if="editing && !preview" class="haos-wall__overlay" @click.stop>
        <div class="haos-wall__tools">
          <button
            type="button"
            class="haos-wall__tool"
            :aria-label="t('haos.editor.editCard')"
            :title="t('haos.editor.editCard')"
            @click.stop="emit('edit', card)"
          >
            <MfIcon name="Pencil" :size="13" />
          </button>
          <el-dropdown trigger="click" @command="(cmd: string) => onCommand(cmd, card)">
            <button type="button" class="haos-wall__tool" :aria-label="t('haos.wall.more')" :title="t('haos.wall.more')">
              <MfIcon name="MoreHorizontal" :size="13" />
            </button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="edit">{{ t("haos.editor.editCard") }}</el-dropdown-item>
                <el-dropdown-item command="duplicate">{{ t("haos.wall.duplicate") }}</el-dropdown-item>
                <el-dropdown-item command="moveLeft" :disabled="idx === 0">{{ t("haos.wall.moveLeft") }}</el-dropdown-item>
                <el-dropdown-item command="moveRight" :disabled="idx === view.cards.length - 1">{{ t("haos.wall.moveRight") }}</el-dropdown-item>
                <el-dropdown-item command="moveToView">{{ t("haos.wall.moveToView") }}</el-dropdown-item>
                <el-dropdown-item command="delete" divided>{{ t("haos.editor.deleteCard") }}</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </div>
      </div>
    </div>

    <button
      v-if="editing && !preview"
      type="button"
      class="haos-wall__add"
      :aria-label="t('haos.toolbar.addCard')"
      :title="t('haos.toolbar.addCard')"
      @click.stop="emit('addCard')"
    >
      <MfIcon name="Plus" :size="20" />
      <span>{{ t("haos.toolbar.addCard") }}</span>
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import IconWallCell from "./IconWallCell.vue";
import CardHost from "./CardHost.vue";
import { iconWallSpan, reorderCards, resolveIconWallColumns } from "../iconWall";
import type { HaosCard, HaosView } from "../types";

const props = withDefaults(
  defineProps<{ view: HaosView; editing?: boolean; preview?: boolean }>(),
  { editing: false, preview: false },
);
const emit = defineEmits<{
  (e: "edit", card: HaosCard): void;
  (e: "delete", card: HaosCard): void;
  (e: "duplicate", card: HaosCard): void;
  (e: "moveToView", card: HaosCard): void;
  (e: "addCard"): void;
  (e: "reorder", cards: HaosCard[]): void;
}>();

const { t } = useI18n();
const rootRef = ref<HTMLElement | null>(null);
const containerWidth = ref(1200);
const dragIndex = ref(-1);
let observer: ResizeObserver | null = null;

onMounted(() => {
  if (!rootRef.value) return;
  containerWidth.value = rootRef.value.clientWidth || 1200;
  if (typeof ResizeObserver !== "undefined") {
    observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w) containerWidth.value = w;
    });
    observer.observe(rootRef.value);
  }
});
onBeforeUnmount(() => observer?.disconnect());

const columns = computed(() => resolveIconWallColumns(containerWidth.value, props.view.columns));
const square = computed(() => props.view.square !== false);

const gridStyle = computed<Record<string, string>>(() => ({
  "--wall-cols": String(columns.value),
  "--wall-gap": "8px",
}));

function itemStyle(card: HaosCard): Record<string, string | undefined> {
  const span = iconWallSpan(card, columns.value);
  return {
    gridColumn: span.fullRow ? "1 / -1" : `span ${span.colSpan}`,
    gridRow: span.rowSpan > 1 ? `span ${span.rowSpan}` : undefined,
  };
}

function onDragStart(idx: number, ev: DragEvent): void {
  if (!props.editing || props.preview) return;
  dragIndex.value = idx;
  ev.dataTransfer?.setData("text/plain", String(idx));
  if (ev.dataTransfer) ev.dataTransfer.effectAllowed = "move";
}

function onDrop(idx: number): void {
  const from = dragIndex.value;
  dragIndex.value = -1;
  if (from < 0 || from === idx || !props.editing || props.preview) return;
  emit("reorder", reorderCards(props.view.cards, from, idx));
}

function onCommand(cmd: string, card: HaosCard): void {
  const idx = props.view.cards.findIndex((c) => c.id === card.id);
  if (cmd === "edit") emit("edit", card);
  else if (cmd === "delete") emit("delete", card);
  else if (cmd === "duplicate") emit("duplicate", card);
  else if (cmd === "moveToView") emit("moveToView", card);
  else if (cmd === "moveLeft" && idx > 0) emit("reorder", reorderCards(props.view.cards, idx, idx - 1));
  else if (cmd === "moveRight" && idx >= 0 && idx < props.view.cards.length - 1) emit("reorder", reorderCards(props.view.cards, idx, idx + 1));
}
</script>

<style lang="scss" scoped>
.haos-wall {
  display: grid;
  grid-template-columns: repeat(var(--wall-cols, 4), minmax(0, 1fr));
  gap: var(--wall-gap, 8px);
  align-items: stretch;
  min-width: 0;
}
.haos-wall__item {
  position: relative;
  min-width: 0;
  min-height: 96px;
  border-radius: var(--fnos-radius-lg);
  &:has(.haos-wall__cell.is-square) {
    min-height: 0;
  }
  &.is-dragging {
    opacity: 0.55;
  }
}
.haos-wall__body {
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
}
.haos-wall.is-editing .haos-wall__body {
  pointer-events: none;
}
.haos-wall__overlay {
  position: absolute;
  inset: 0;
  border-radius: var(--fnos-radius-lg);
  border: 1px dashed var(--mf-blue-border);
  background: var(--mf-blue-soft);
  display: flex;
  align-items: flex-start;
  justify-content: flex-end;
  padding: 6px;
  opacity: 0;
  cursor: grab;
  transition: opacity 0.15s ease;
  &:hover,
  &:focus-within {
    opacity: 1;
  }
}
.haos-wall__tools {
  display: inline-flex;
  gap: 4px;
}
.haos-wall__tool {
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
  &:hover {
    background: var(--mf-fill-4);
  }
}
.haos-wall__add {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 56px;
  border: 2px dashed var(--fnos-blue);
  border-radius: var(--fnos-radius-lg);
  background: transparent;
  color: var(--fnos-text-primary);
  cursor: pointer;
  font: inherit;
  font-size: 13px;
  &:hover {
    background: var(--mf-blue-soft);
  }
}
.haos-wall.is-preview .haos-wall__item {
  min-height: 0;
}
</style>
