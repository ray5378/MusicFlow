<template>
  <!-- 分区列布局:每个分区(view.sections)是一个匿名列块(无标题),从左到右并排(对齐 HA sections 视图 .content) -->
  <div ref="rootRef" class="haos-sections" :class="{ 'is-editing': editing, 'is-preview': preview }" :style="sectionsStyle">
    <div
      v-for="(section, secIdx) in renderedSections"
      :key="section.id"
      class="haos-wall"
      :class="{ 'is-editing': editing, 'is-preview': preview }"
      :style="gridStyle"
    >
      <!-- 分区内卡片:每张卡是一个整体(grid 网格卡片内部按钮随整卡移动/复制/删除) -->
      <div
        v-for="(card, idx) in section.cards"
        :key="card.id"
        class="haos-wall__item"
        :class="{
          'is-dragging': dragInfo?.sectionId === section.id && dragInfo?.index === idx,
          'is-grid-card': card.type === 'grid',
        }"
        :style="itemStyle(card)"
        :draggable="editing && !preview"
        @dragstart="onDragStart(section.id, idx, $event)"
        @dragover.prevent
        @drop.prevent="onDrop(section.id, idx)"
        @dragend="dragInfo = null"
      >
        <div class="haos-wall__body">
          <GridCard
            v-if="card.type === 'grid'"
            :card="card"
            :block-width="layout.blockWidth"
            :editing="editing"
            :preview="preview"
          />
          <IconWallCell
            v-else-if="card.type === 'tile' || card.type === 'button'"
            :card="card"
            :editing="editing"
            :preview="preview"
            :cell-width="cellWidth"
          />
          <CardHost v-else :card="card" :editing="editing" />
        </div>

        <!-- HA 编辑态覆盖层:卡片内容 inert,hover/点击显示铅笔与更多菜单(整张卡一起移动) -->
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
            <el-dropdown trigger="click" @command="(cmd: string) => onCardCommand(cmd, section.id, idx, card)">
              <button type="button" class="haos-wall__tool" :aria-label="t('haos.wall.more')" :title="t('haos.wall.more')">
                <MfIcon name="MoreHorizontal" :size="13" />
              </button>
              <template #dropdown>
                <el-dropdown-menu>
                  <el-dropdown-item command="edit">{{ t("haos.editor.editCard") }}</el-dropdown-item>
                  <el-dropdown-item command="duplicate">{{ t("haos.wall.duplicate") }}</el-dropdown-item>
                  <el-dropdown-item command="moveLeft" :disabled="idx === 0">{{ t("haos.wall.moveLeft") }}</el-dropdown-item>
                  <el-dropdown-item command="moveRight" :disabled="idx >= section.cards.length - 1">{{ t("haos.wall.moveRight") }}</el-dropdown-item>
                  <el-dropdown-item command="moveToView">{{ t("haos.wall.moveToView") }}</el-dropdown-item>
                  <el-dropdown-item command="delete" divided>{{ t("haos.editor.deleteCard") }}</el-dropdown-item>
                </el-dropdown-menu>
              </template>
            </el-dropdown>
          </div>
        </div>
      </div>

      <!-- 每个分区末尾的 HA 式编辑条:添加卡片 + 分区增删移菜单(分区无标题,不再有编辑标题/在后方新增分区) -->
      <div v-if="editing && !preview" class="haos-wall__section-bar">
        <button
          type="button"
          class="haos-wall__add"
          :aria-label="t('haos.wall.addCardToSection')"
          :title="t('haos.wall.addCardToSection')"
          @click.stop="emit('addCard', section.id)"
        >
          <MfIcon name="Plus" :size="18" />
          <span>{{ t("haos.toolbar.addCard") }}</span>
        </button>
        <el-dropdown trigger="click" @command="(cmd: string) => emit('sectionCommand', cmd, section)">
          <button
            type="button"
            class="haos-wall__section-tool"
            :aria-label="t('haos.wall.sectionMenu')"
            :title="t('haos.wall.sectionMenu')"
          >
            <MfIcon name="MoreHorizontal" :size="16" />
          </button>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item command="moveLeft" :disabled="secIdx === 0">{{ t("haos.wall.moveSectionLeft") }}</el-dropdown-item>
              <el-dropdown-item command="moveRight" :disabled="secIdx >= sections.length - 1">{{ t("haos.wall.moveSectionRight") }}</el-dropdown-item>
              <el-dropdown-item command="clear" divided :disabled="section.cards.length === 0">{{ t("haos.wall.clearSection") }}</el-dropdown-item>
              <el-dropdown-item command="delete">{{ t("haos.wall.deleteSection") }}</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useI18n } from "vue-i18n";
import IconWallCell from "./IconWallCell.vue";
import GridCard from "./GridCard.vue";
import CardHost from "./CardHost.vue";
import {
  ICON_WALL_GAP,
  ICON_WALL_SECTION_ROW_GAP,
  iconWallSpan,
  moveCardToSection,
  reorderSectionCards,
  resolveIconWallSectionsLayout,
} from "../iconWall";
import type { HaosCard, HaosSection, HaosView } from "../types";

const props = withDefaults(
  defineProps<{ view: HaosView; editing?: boolean; preview?: boolean }>(),
  { editing: false, preview: false },
);
const emit = defineEmits<{
  (e: "edit", card: HaosCard): void;
  (e: "delete", card: HaosCard): void;
  (e: "duplicate", card: HaosCard): void;
  (e: "moveToView", card: HaosCard): void;
  (e: "addCard", sectionId: string): void;
  (e: "sectionCommand", command: string, section: HaosSection): void;
  (e: "reorder", sections: HaosSection[]): void;
}>();

const { t } = useI18n();
const rootRef = ref<HTMLElement | null>(null);
const containerWidth = ref(1200);
const dragInfo = ref<{ sectionId: string; index: number } | null>(null);
let observer: ResizeObserver | null = null;

// 容器宽度取父级可用宽度(整组自身受每行列数x500px 上限约束,不能拿它当容器宽度):
// 每行分区数/列数按 HA 320px 最小列宽公式推导。
const measuredHost = (): HTMLElement | null => rootRef.value?.parentElement ?? rootRef.value;

onMounted(() => {
  const el = measuredHost();
  if (!el) return;
  containerWidth.value = el.clientWidth || 1200;
  if (typeof ResizeObserver !== "undefined") {
    observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w) containerWidth.value = w;
    });
    observer.observe(el);
  }
});
onBeforeUnmount(() => observer?.disconnect());

// 分区来自 view.sections(匿名列块);非编辑/预览态隐藏空分区,避免占一列空白
const sections = computed<HaosSection[]>(() => props.view.sections ?? []);
const renderedSections = computed<HaosSection[]>(() =>
  props.editing || props.preview ? sections.value : sections.value.filter((s) => s.cards.length > 0),
);
const layout = computed(() => resolveIconWallSectionsLayout(containerWidth.value, renderedSections.value.length, props.view.columns));
const columns = computed(() => layout.value.columns);
const cellWidth = computed(() => layout.value.cellWidth);

// 整组(分区并排容器)样式:每行列数、分区间距、整组宽度上限(居中)
const sectionsStyle = computed<Record<string, string>>(() => ({
  "--sections-per-row": String(layout.value.perRow),
  "--sections-col-gap": `${layout.value.gap}px`,
  "--sections-row-gap": `${ICON_WALL_SECTION_ROW_GAP}px`,
  maxWidth: `${Math.round(layout.value.wrapperWidth * 100) / 100}px`,
}));

// 单个分区块(内部小格网格)样式
const gridStyle = computed<Record<string, string>>(() => ({
  "--wall-cols": String(columns.value),
  "--wall-gap": `${ICON_WALL_GAP}px`,
  "--wall-cell-w": `${Math.round(cellWidth.value * 100) / 100}px`,
}));

function itemStyle(card: HaosCard): Record<string, string | undefined> {
  const span = iconWallSpan(card, columns.value);
  return {
    gridColumn: span.fullRow ? "1 / -1" : `span ${span.colSpan}`,
    gridRow: span.rowSpan > 1 ? `span ${span.rowSpan}` : undefined,
  };
}

function onDragStart(sectionId: string, idx: number, ev: DragEvent): void {
  if (!props.editing || props.preview) return;
  dragInfo.value = { sectionId, index: idx };
  const cardId = sections.value.find((s) => s.id === sectionId)?.cards[idx]?.id ?? "";
  ev.dataTransfer?.setData("text/plain", cardId);
  if (ev.dataTransfer) ev.dataTransfer.effectAllowed = "move";
}

function onDrop(sectionId: string, idx: number): void {
  const from = dragInfo.value;
  dragInfo.value = null;
  if (!from || !props.editing || props.preview) return;
  if (from.sectionId === sectionId && from.index === idx) return;
  const card = sections.value.find((s) => s.id === from.sectionId)?.cards[from.index];
  if (!card) return;
  emit("reorder", moveCardToSection(props.view.sections, card.id, from.sectionId, sectionId, idx));
}

function onCardCommand(cmd: string, sectionId: string, idx: number, card: HaosCard): void {
  if (cmd === "edit") emit("edit", card);
  else if (cmd === "delete") emit("delete", card);
  else if (cmd === "duplicate") emit("duplicate", card);
  else if (cmd === "moveToView") emit("moveToView", card);
  else if (cmd === "moveLeft" && idx > 0) emit("reorder", reorderSectionCards(props.view.sections, sectionId, idx, idx - 1));
  else if (cmd === "moveRight") {
    const count = sections.value.find((s) => s.id === sectionId)?.cards.length ?? 0;
    if (idx >= 0 && idx < count - 1) emit("reorder", reorderSectionCards(props.view.sections, sectionId, idx, idx + 1));
  }
}
</script>

<style lang="scss" scoped>
/* 分区并排容器:对齐 HA sections 视图 .content(grid-auto-flow: row,居中,align-items:start) */
.haos-sections {
  display: grid;
  grid-template-columns: repeat(var(--sections-per-row, 1), minmax(0, 1fr));
  column-gap: var(--sections-col-gap, 32px);
  row-gap: var(--sections-row-gap, 24px);
  align-items: start;
  justify-content: center;
  width: 100%;
  margin-inline: auto;
  min-width: 0;
}
/* 单个分区块:块内小格网格,上限 500px(对应 HA 单列 section 上限) */
.haos-wall {
  display: grid;
  grid-template-columns: repeat(var(--wall-cols, 4), minmax(0, 1fr));
  gap: var(--wall-gap, 8px);
  align-content: start;
  align-items: stretch;
  min-width: 0;
  width: 100%;
  max-width: 500px;
  margin-inline: auto;
}
.haos-wall__item {
  position: relative;
  min-width: 0;
  min-height: 96px;
  border-radius: var(--fnos-radius-lg);
  /* 图标墙/网格卡片:高度由内容自适应(见 IconWallCell --wall-cell-w),不再强制正方形 */
  &:has(.haos-wall__cell) {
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
// 每个分区末尾的 HA 式编辑条(虚线 + 添加卡片 + 分区菜单)
.haos-wall__section-bar {
  grid-column: 1 / -1;
  display: flex;
  align-items: stretch;
  gap: 6px;
  min-width: 0;
}
.haos-wall__add {
  flex: 1 1 auto;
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
.haos-wall__section-tool {
  flex: 0 0 auto;
  width: 46px;
  min-height: 56px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 2px dashed var(--mf-border-2);
  border-radius: var(--fnos-radius-lg);
  background: var(--mf-surface-2);
  color: var(--fnos-text-primary);
  cursor: pointer;
  &:hover {
    background: var(--mf-fill-3);
  }
}
.haos-wall.is-preview .haos-wall__item {
  min-height: 0;
}
</style>
