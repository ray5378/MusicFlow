<template>
  <div class="haos-card haos-button" :class="['haos-tone--' + tone, { 'is-disabled': disabled }]">
    <button
      type="button"
      class="haos-button__btn"
      :class="{ 'is-pressed': pressed }"
      :disabled="disabled || busy"
      :title="hint"
      @click="onPress"
    >
      <span class="haos-button__icon">
        <HaosIcon :name="icon" :size="38" />
      </span>
      <span class="haos-button__name">{{ displayName }}</span>
      <span class="haos-button__state">{{ stateText }}</span>
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { useI18n } from "vue-i18n";
import HaosIcon from "./HaosIcon.vue";
import { normalizeIconRef, resolveEntityIcon, resolveEntityName } from "../iconMap";
import { formatStateText, isEntityUnavailable, stateTone } from "../format";
import { getPrimaryAction } from "../entityControl";
import { useHaosStore } from "../store";
import type { HaosCard } from "../types";

const props = defineProps<{ card: HaosCard }>();
const { t } = useI18n();
const store = useHaosStore();
const busy = ref(false);
// 按钮类实体(button.*)状态恒为 unknown/无状态变化,点击后给短暂按下反馈
const pressed = ref(false);
let pressedTimer: ReturnType<typeof setTimeout> | null = null;
onBeforeUnmount(() => {
  if (pressedTimer) clearTimeout(pressedTimer);
});

const entityId = computed(() => props.card.entities?.[0] ?? "");
const entity = computed(() => (entityId.value ? store.entities[entityId.value] : undefined));
const rowOverride = computed(() => (entityId.value ? store.dashboard.entityOverrides?.[entityId.value] : undefined));
const cardRow = computed(() => (entityId.value ? props.card.rows?.[entityId.value] : undefined));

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
  return "mdi:gesture-tap-button";
});

const tone = computed(() => (entity.value ? stateTone(entity.value) : "unavailable"));
const stateText = computed(() => (entity.value ? formatStateText(entity.value, t) : t("haos.state.unavailable")));
const action = computed(() => (entity.value ? getPrimaryAction(entity.value) : null));
const disabled = computed(() => !store.status.connected || !entity.value || isEntityUnavailable(entity.value) || !action.value);
const hint = computed(() => {
  if (!store.status.connected) return t("haos.control.notConnected");
  if (entity.value && isEntityUnavailable(entity.value)) return t("haos.control.entityUnavailable");
  if (entity.value && !action.value) return t("haos.control.noAction");
  return undefined;
});

async function onPress(): Promise<void> {
  if (!entity.value || disabled.value || busy.value || !action.value) return;
  busy.value = true;
  try {
    const ok = await store.runAction(entity.value.entity_id, action.value);
    if (ok) {
      pressed.value = true;
      if (pressedTimer) clearTimeout(pressedTimer);
      pressedTimer = setTimeout(() => {
        pressed.value = false;
        pressedTimer = null;
      }, 600);
    }
  } finally {
    busy.value = false;
  }
}
</script>

<style lang="scss" scoped>
.haos-button {
  height: 100%;
  min-height: 0;
  padding: 8px;
}
.haos-button__btn {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: none;
  background: transparent;
  color: var(--fnos-text-primary);
  cursor: pointer;
  padding: 6px;
  border-radius: var(--fnos-radius);
  transition: background 0.15s ease, transform 0.1s ease;
  font: inherit;
}
.haos-button__btn:hover:not(:disabled) {
  background: var(--mf-fill-2);
}
.haos-button__btn:active:not(:disabled) {
  transform: scale(0.98);
}
.haos-button__btn.is-pressed {
  background: var(--mf-fill-2);
}
.haos-button__btn.is-pressed .haos-button__icon {
  background: var(--mf-blue-soft);
  color: var(--fnos-blue);
}
.haos-button__btn:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
.haos-button__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 60px;
  height: 60px;
  border-radius: 50%;
  background: var(--mf-fill-2);
  color: var(--fnos-text-secondary);
}
.haos-button__name {
  font-size: 14px;
  font-weight: 600;
  max-width: 100%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.haos-button__state {
  font-size: 12px;
  color: var(--fnos-text-secondary);
  max-width: 100%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.haos-button.haos-tone--on .haos-button__icon {
  background: var(--mf-yellow-soft);
  color: var(--fnos-yellow);
}
.haos-button.haos-tone--on .haos-button__state {
  color: var(--fnos-yellow);
}
.haos-button.haos-tone--unavailable {
  opacity: 0.6;
}
</style>
