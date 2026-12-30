<template>
  <div class="haos-card haos-tile" :class="'haos-tone--' + tone">
    <div class="haos-tile__head">
      <span class="haos-tile__icon">
        <HaosIcon :name="icon" :size="26" />
      </span>
      <div class="haos-tile__meta">
        <div class="haos-tile__name">{{ displayName }}</div>
        <div class="haos-tile__state">{{ stateText }}</div>
      </div>
    </div>
    <div v-if="entity" class="haos-tile__controls">
      <EntityControl :entity="entity" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import HaosIcon from "./HaosIcon.vue";
import EntityControl from "./EntityControl.vue";
import { normalizeIconRef, resolveEntityIcon, resolveEntityName } from "../iconMap";
import { formatStateText, stateTone } from "../format";
import { useHaosStore } from "../store";
import type { HaosCard } from "../types";

const props = defineProps<{ card: HaosCard }>();
const { t } = useI18n();
const store = useHaosStore();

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
  return "mdi:home";
});

const tone = computed(() => (entity.value ? stateTone(entity.value) : "unavailable"));
const stateText = computed(() => (entity.value ? formatStateText(entity.value, t) : t("haos.state.unavailable")));
</script>

<style lang="scss" scoped>
.haos-tile {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  height: 100%;
  min-height: 0;
  overflow: auto;
  transition: background 0.22s ease, border-color 0.22s ease, color 0.22s ease;
}
.haos-tile__head {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.haos-tile__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: var(--mf-fill-2);
  color: var(--fnos-text-secondary);
  transition: background 0.15s ease, color 0.15s ease;
}
.haos-tile__meta {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.haos-tile__name {
  font-size: 14px;
  font-weight: 600;
  color: var(--fnos-text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.haos-tile__state {
  font-size: 12px;
  color: var(--fnos-text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.haos-tile__controls {
  margin-top: auto;
}
.haos-tile.haos-tone--on {
  background: color-mix(in srgb, var(--fnos-yellow) 14%, var(--mf-surface-2));
  border-color: color-mix(in srgb, var(--fnos-yellow) 50%, var(--mf-border-1));
  color: var(--fnos-yellow);
}
.haos-tile.haos-tone--on .haos-tile__icon {
  background: var(--mf-yellow-soft);
  color: var(--fnos-yellow);
}
.haos-tile.haos-tone--on .haos-tile__name,
.haos-tile.haos-tone--on .haos-tile__state {
  color: var(--fnos-yellow);
}
.haos-tile.haos-tone--unavailable {
  opacity: 0.6;
}
.haos-tile.haos-tone--temperature .haos-tile__state {
  color: var(--fnos-orange);
}
.haos-tile.haos-tone--humidity .haos-tile__state {
  color: var(--fnos-blue);
}
.haos-tile.haos-tone--battery .haos-tile__state {
  color: var(--fnos-green);
}
.haos-tile.haos-tone--illuminance .haos-tile__state {
  color: var(--fnos-yellow);
}
</style>
