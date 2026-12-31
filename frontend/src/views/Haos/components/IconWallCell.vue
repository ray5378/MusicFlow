<template>
  <div
    class="haos-wall__cell"
    :class="{
      'is-readonly': !clickable,
      'is-unavailable': unavailable,
      'is-editing': editing || preview,
      'is-on': active,
      'is-pressed': pressed,
    }"
    :style="cellStyle"
    :role="clickable ? 'button' : undefined"
    :tabindex="clickable && !editing && !preview ? 0 : undefined"
    :title="hint"
    @click="onClick"
    @keydown.enter.prevent="onClick"
  >
    <span v-if="showIcon" class="haos-wall__icon">
      <HaosIcon :name="icon" :size="iconHeight" />
    </span>
    <span v-if="showName" class="haos-wall__name">{{ displayName }}</span>
    <span v-if="showState" class="haos-wall__state">{{ stateText }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { useI18n } from "vue-i18n";
import HaosIcon from "./HaosIcon.vue";
import { normalizeIconRef, resolveEntityIcon, resolveEntityName } from "../iconMap";
import { formatStateText, isEntityUnavailable } from "../format";
import { getIconWallAction } from "../entityControl";
import { useHaosStore } from "../store";
import type { HaosCard } from "../types";

const props = withDefaults(
  defineProps<{
    card: HaosCard;
    /** 当前单元格像素宽度(用于图标小幅自适应;不传则用卡片设置值) */
    cellWidth?: number;
    editing?: boolean;
    /** 弹窗内实时预览:不触发真实设备动作 */
    preview?: boolean;
  }>(),
  { cellWidth: 0, editing: false, preview: false },
);

const { t } = useI18n();
const store = useHaosStore();
const pressed = ref(false);
let pressedTimer: ReturnType<typeof setTimeout> | null = null;
onBeforeUnmount(() => {
  if (pressedTimer) clearTimeout(pressedTimer);
});

const entityId = computed(() => props.card.entities?.[0] ?? "");
const entity = computed(() => (entityId.value ? store.entities[entityId.value] : undefined));
const rowOverride = computed(() => (entityId.value ? store.dashboard.entityOverrides?.[entityId.value] : undefined));
const cardRow = computed(() => (entityId.value ? props.card.rows?.[entityId.value] : undefined));

const showName = computed(() => props.card.showName !== false);
const showIcon = computed(() => props.card.showIcon !== false);
const showState = computed(() => props.card.showState === true);
const iconHeight = computed(() => {
  const h = props.card.iconHeight;
  const base = typeof h === "number" && h >= 28 && h <= 64 ? h : 40;
  // 窄格(列数多/手机窄屏)时图标小幅缩小,避免图标挤占名称与状态空间
  if (props.cellWidth > 0) {
    const fitted = Math.max(20, Math.round(props.cellWidth * 0.44));
    return Math.min(base, fitted);
  }
  return base;
});

const displayName = computed(() => {
  const title = typeof props.card.title === "string" ? props.card.title.trim() : "";
  if (title) return title;
  if (entity.value) return resolveEntityName(entity.value, { row: cardRow.value, entity: rowOverride.value });
  return entityId.value;
});

const icon = computed(() => {
  const cardIcon = normalizeIconRef(props.card.icon);
  if (cardIcon) return cardIcon;
  if (entity.value) return resolveEntityIcon(entity.value, { row: cardRow.value, entity: rowOverride.value });
  return "mdi:home";
});

const unavailable = computed(() => !entity.value || isEntityUnavailable(entity.value));
const active = computed(() => !!entity.value && (entity.value.state === "on" || entity.value.state === "open" || entity.value.state === "locked" || entity.value.state === "home" || entity.value.state === "detected"));
const action = computed(() => (entity.value ? getIconWallAction(entity.value, store.status.toggleDomains ?? []) : null));
const clickable = computed(() => !!entity.value && !unavailable.value && !!action.value);
const stateText = computed(() => (entity.value ? formatStateText(entity.value, t) : t("haos.state.unavailable")));
const hint = computed(() => {
  if (!store.status.connected) return t("haos.control.notConnected");
  if (entity.value && isEntityUnavailable(entity.value)) return t("haos.control.entityUnavailable");
  if (entity.value && !action.value) return t("haos.control.noAction");
  return undefined;
});

const COLOR_TOKENS: Record<string, string> = {
  amber: "var(--fnos-yellow)",
  red: "var(--fnos-red)",
  orange: "var(--fnos-orange)",
  green: "var(--fnos-green)",
  blue: "var(--fnos-blue)",
  purple: "var(--fnos-purple)",
  cyan: "var(--fnos-cyan)",
};

const cellStyle = computed<Record<string, string>>(() => {
  const color = props.card.color ?? "state";
  let accent = "var(--fnos-yellow)";
  if (color !== "state" && color !== "none") {
    accent = COLOR_TOKENS[color] ?? (/^#[0-9a-fA-F]{6}$/.test(color) ? color : "var(--fnos-yellow)");
  }
  const neutral = color === "none";
  // 开启态样式对齐效果图：accent 实底整卡填充，图标与文字用 onAccent（白），
  // 与实体开关语义一致——「亮了就是亮了」；关闭态保持白底黑字。
  const onAccent = active.value && !neutral;
  const onAccentColor = "var(--fnos-text-on-accent)";
  return {
    "--cell-icon-height": `${iconHeight.value}px`,
    "--cell-accent": onAccent ? onAccentColor : neutral ? "var(--fnos-text-secondary)" : "var(--fnos-text-primary)",
    "--cell-active-color": onAccent ? onAccentColor : accent,
    // 状态为开时整卡随强调色变化:背景、边框、图标与文字同源
    "--cell-active-bg": neutral ? "var(--mf-surface-2)" : accent,
    "--cell-active-bg-hover": neutral ? "var(--mf-fill-3)" : `color-mix(in srgb, ${accent} 86%, #000)`, // theme-exempt: 暗端为固定物理黑(压暗强调色亮度),刻意不随皮肤变化
    "--cell-active-border": neutral ? "var(--mf-border-1)" : accent,
    "--cell-active-text": onAccent ? onAccentColor : accent,
  };
});

async function onClick(): Promise<void> {
  if (props.editing || props.preview || !clickable.value || !entity.value || !action.value) return;
  const ok = await store.runAction(entity.value.entity_id, action.value);
  if (ok) {
    pressed.value = true;
    if (pressedTimer) clearTimeout(pressedTimer);
    pressedTimer = setTimeout(() => {
      pressed.value = false;
      pressedTimer = null;
    }, 600);
  }
}
</script>

<style lang="scss" scoped>
.haos-wall__cell {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  height: 100%;
  /* 3A: 以格宽作为最小高度(宽时保持方形观感),内容更高时自动往下长高,保证名称/状态完整显示 */
  min-height: var(--wall-cell-w, 0px);
  padding: 8px;
  box-sizing: border-box;
  text-align: center;
  border-radius: var(--fnos-radius-lg);
  background: var(--mf-surface-2);
  border: 1px solid var(--mf-border-1);
  box-shadow: var(--mf-shadow-card);
  color: var(--fnos-text-primary);
  cursor: pointer;
  user-select: none;
  transition: transform 0.22s ease, background 0.22s ease, border-color 0.22s ease,
    box-shadow 0.22s ease, color 0.22s ease;
  animation: haos-wall-in 0.45s ease backwards;
  overflow: hidden;
  &:focus-visible {
    outline: 2px solid var(--fnos-blue);
    outline-offset: 2px;
  }
  &.is-readonly {
    cursor: default;
  }
  &.is-unavailable {
    opacity: 0.55;
  }
  &.is-editing {
    pointer-events: none;
  }
  // 开关/灯等处于开启态:整张卡片(背景+边框+图标+文字)一起变色
  &.is-on {
    background: var(--cell-active-bg, var(--mf-surface-2));
    border-color: var(--cell-active-border, var(--mf-border-1));
    color: var(--cell-active-text, var(--fnos-text-primary));
  }
  &.is-pressed {
    background: var(--cell-active-bg-hover, var(--mf-fill-3));
  }
}
@media (hover: hover) {
  .haos-wall__cell:not(.is-readonly):not(.is-editing):hover {
    transform: translateY(-5px);
    background: var(--cell-active-bg-hover, var(--mf-fill-3));
    box-shadow: var(--mf-shadow-card-hover);
  }
  .haos-wall__cell:not(.is-readonly):not(.is-editing):hover .haos-wall__icon {
    transform: scale(1.06);
  }
  .haos-wall__cell:not(.is-readonly):not(.is-editing):active {
    transform: translateY(-2px) scale(0.98);
  }
}
.haos-wall__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--cell-icon-height, 40px);
  height: var(--cell-icon-height, 40px);
  color: var(--cell-accent, var(--fnos-text-primary));
  transition: transform 0.45s ease, color 0.22s ease;
  flex: 0 0 auto;
}
.haos-wall__cell.is-on .haos-wall__icon {
  color: var(--cell-active-color, var(--fnos-yellow));
}
.haos-wall__name {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.3;
  color: inherit;
  max-width: 100%;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  text-overflow: ellipsis;
  word-break: break-word;
}
.haos-wall__state {
  font-size: 11px;
  color: var(--fnos-text-secondary);
  max-width: 100%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.haos-wall__cell.is-on .haos-wall__name,
.haos-wall__cell.is-on .haos-wall__state {
  color: var(--cell-active-text, var(--fnos-yellow));
}
@keyframes haos-wall-in {
  from { opacity: 0; transform: translateY(14px); }
  to { opacity: 1; transform: translateY(0); }
}
@media (prefers-reduced-motion: reduce) {
  .haos-wall__cell {
    animation: none;
    transition: box-shadow 0.22s ease, background 0.22s ease;
  }
  @media (hover: hover) {
    .haos-wall__cell:not(.is-readonly):not(.is-editing):hover {
      transform: none;
    }
  }
  .haos-wall__icon {
    transition: none;
  }
}
</style>
