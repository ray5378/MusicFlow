<template>
  <div class="haos-card haos-entities">
    <div v-if="card.title" class="haos-entities__title">{{ card.title }}</div>
    <div v-if="rows.length === 0" class="haos-entities__empty">{{ t("haos.picker.empty") }}</div>
    <div v-for="row in rows" :key="row.entityId" class="haos-entity-row" :class="'haos-tone--' + row.tone">
      <span class="haos-entity-row__icon">
        <HaosIcon :name="row.icon" :size="22" />
      </span>
      <div class="haos-entity-row__meta">
        <div class="haos-entity-row__name">{{ row.name }}</div>
        <div class="haos-entity-row__sub">
          <span class="haos-entity-row__state">{{ row.stateText }}</span>
          <span v-if="row.mediaTitle" class="haos-entity-row__media">· {{ row.mediaTitle }}</span>
        </div>
      </div>
      <div v-if="row.entity" class="haos-entity-row__controls">
        <EntityControl :entity="row.entity" />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "vue-i18n";
import HaosIcon from "./HaosIcon.vue";
import EntityControl from "./EntityControl.vue";
import { resolveEntityIcon, resolveEntityName } from "../iconMap";
import { formatMediaTitle, formatStateText, stateTone } from "../format";
import { useHaosStore } from "../store";
import type { HaosCard } from "../types";

const props = defineProps<{ card: HaosCard }>();
const { t } = useI18n();
const store = useHaosStore();

interface RowView {
  entityId: string;
  entity: ReturnType<typeof store.getEntity> | undefined;
  name: string;
  icon: string;
  tone: string;
  stateText: string;
  mediaTitle: string;
}

const rows = computed<RowView[]>(() => {
  const ids = props.card.entities ?? [];
  return ids.map((entityId) => {
    const entity = store.entities[entityId];
    const rowOverride = store.dashboard.entityOverrides?.[entityId];
    const cardRow = props.card.rows?.[entityId];
    if (!entity) {
      return {
        entityId,
        entity: undefined,
        name: entityId,
        icon: "mdi:home",
        tone: "unavailable",
        stateText: t("haos.state.unavailable"),
        mediaTitle: "",
      };
    }
    return {
      entityId,
      entity,
      name: resolveEntityName(entity, { row: cardRow, entity: rowOverride }),
      icon: resolveEntityIcon(entity, { row: cardRow, entity: rowOverride }),
      tone: stateTone(entity),
      stateText: formatStateText(entity, t),
      mediaTitle: entity.domain === "media_player" ? formatMediaTitle(entity) : "",
    };
  });
});
</script>

<style lang="scss" scoped>
.haos-entities {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  overflow: auto;
  padding: 10px 12px;
  gap: 4px;
}
.haos-entities__title {
  font-size: 13px;
  font-weight: 600;
  color: var(--fnos-text-secondary);
  padding: 2px 2px 6px;
}
.haos-entities__empty {
  font-size: 12px;
  color: var(--fnos-text-tertiary);
  padding: 8px 2px;
}
.haos-entity-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 4px;
  border-top: 1px solid var(--mf-border-1);
  min-width: 0;
}
.haos-entity-row:first-of-type {
  border-top: none;
}
.haos-entity-row__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: var(--mf-fill-2);
  color: var(--fnos-text-secondary);
}
.haos-entity-row__meta {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.haos-entity-row__name {
  font-size: 13px;
  font-weight: 600;
  color: var(--fnos-text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.haos-entity-row__sub {
  display: flex;
  gap: 4px;
  min-width: 0;
  font-size: 12px;
  color: var(--fnos-text-secondary);
}
.haos-entity-row__state,
.haos-entity-row__media {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.haos-entity-row__controls {
  flex: 0 1 220px;
  min-width: 110px;
  max-width: 220px;
}
.haos-entity-row.haos-tone--on .haos-entity-row__icon {
  background: var(--mf-yellow-soft);
  color: var(--fnos-yellow);
}
.haos-entity-row.haos-tone--unavailable {
  opacity: 0.6;
}
.haos-entity-row.haos-tone--temperature .haos-entity-row__state {
  color: var(--fnos-orange);
}
.haos-entity-row.haos-tone--humidity .haos-entity-row__state {
  color: var(--fnos-blue);
}
.haos-entity-row.haos-tone--battery .haos-entity-row__state {
  color: var(--fnos-green);
}
@media (max-width: 768px) {
  .haos-entity-row {
    flex-wrap: wrap;
  }
  .haos-entity-row__controls {
    flex: 1 1 100%;
    max-width: none;
  }
}
</style>
