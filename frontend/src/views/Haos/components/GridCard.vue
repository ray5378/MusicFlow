<template>
  <!-- HA grid card(整体一张卡片):内部按自身列数排 1×1 小按钮;square 默认 true(格宽=最小高度),内容多自动长高不裁切 -->
  <div class="haos-gridcard" :class="{ 'is-square': square, 'is-empty': !children.length }" :style="gridStyle">
    <div v-for="child in children" :key="child.id" class="haos-gridcard__cell">
      <IconWallCell :card="child" :cell-width="cellWidth" :editing="editing" :preview="preview" />
    </div>
    <div v-if="!children.length" class="haos-gridcard__empty">{{ t("haos.wall.gridEmpty") }}</div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import IconWallCell from "./IconWallCell.vue";
import { ICON_WALL_GAP, gridCardCellWidth, resolveGridCardColumns } from "../iconWall";
import type { HaosCard } from "../types";

const props = withDefaults(
  defineProps<{
    card: HaosCard;
    /** 所在分区块的像素宽度(用于推导单格宽度与 square 最小高度) */
    blockWidth?: number;
    editing?: boolean;
    preview?: boolean;
  }>(),
  { blockWidth: 0, editing: false, preview: false },
);

const { t } = useI18n();

// 网格卡片内只渲染 1×1 小按钮(tile/button);摄像头/entities/heading/grid 不进网格卡片
const children = computed(() => (props.card.cards ?? []).filter((c) => c.type === "tile" || c.type === "button"));
const columns = computed(() => resolveGridCardColumns(props.card.columns));
const square = computed(() => props.card.square !== false);
const cellWidth = computed(() => gridCardCellWidth(props.blockWidth, columns.value));

const gridStyle = computed<Record<string, string>>(() => ({
  "--gc-cols": String(columns.value),
  "--gc-gap": `${ICON_WALL_GAP}px`,
  // square: 以格宽作为最小高度(等宽等高观感),内容更高时自动长高;非 square 时不设最小高度
  "--wall-cell-w": square.value ? `${Math.round(cellWidth.value * 100) / 100}px` : "0px",
}));
</script>

<style lang="scss" scoped>
.haos-gridcard {
  display: grid;
  grid-template-columns: repeat(var(--gc-cols, 3), minmax(0, 1fr));
  gap: var(--gc-gap, 8px);
  align-items: stretch;
  width: 100%;
  min-width: 0;
}
.haos-gridcard__cell {
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.haos-gridcard.is-square .haos-gridcard__cell {
  min-height: var(--wall-cell-w, 0px);
}
.haos-gridcard__cell :deep(.haos-wall__cell) {
  flex: 1 1 auto;
}
.haos-gridcard__empty {
  grid-column: 1 / -1;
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
</style>
