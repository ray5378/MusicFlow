<template>
  <el-dialog
    :model-value="modelValue"
    :append-to-body="true"
    :title="t('haos.picker.entityTitle')"
    width="720px"
    class="haos-dialog"
    @update:model-value="onVisibleChange"
  >
    <div class="haos-picker">
      <div class="haos-picker__filters">
        <el-input v-model="query" :placeholder="t('haos.picker.searchPlaceholder')" clearable class="haos-picker__search">
          <template #prefix><MfIcon name="Search" :size="14" /></template>
        </el-input>
        <el-select v-model="domain" class="haos-picker__select" :placeholder="t('haos.picker.allDomains')">
          <el-option :label="t('haos.picker.allDomains')" value="" />
          <el-option v-for="d in domains" :key="d" :label="domainLabel(d)" :value="d" />
        </el-select>
        <el-select v-model="area" class="haos-picker__select" :placeholder="t('haos.picker.allAreas')">
          <el-option :label="t('haos.picker.allAreas')" value="" />
          <el-option v-for="a in areaOptions" :key="a.area_id" :label="a.name" :value="a.area_id" />
          <el-option :label="t('haos.picker.unassigned')" :value="UNASSIGNED_AREA" />
        </el-select>
      </div>
      <div class="haos-picker__filters2">
        <el-switch v-model="showHiddenDisabled" :active-text="t('haos.picker.showHidden')" />
        <span class="haos-picker__hint">
          {{ multiple ? t("haos.picker.entityMultiHint", { count: picked.size }) : t("haos.picker.entitySingleHint") }}
        </span>
      </div>
      <div class="haos-picker__list">
        <div v-if="list.length === 0" class="haos-picker__empty">{{ t("haos.picker.empty") }}</div>
        <button
          v-for="e in list"
          :key="e.entity_id"
          type="button"
          class="haos-picker-row"
          :class="{ 'is-picked': picked.has(e.entity_id), 'is-locked': lockedSet.has(e.entity_id) }"
          :disabled="lockedSet.has(e.entity_id)"
          @click="toggle(e.entity_id)"
        >
          <span class="haos-picker-row__icon"><HaosIcon :name="resolveEntityIcon(e)" :size="20" /></span>
          <span class="haos-picker-row__main">
            <span class="haos-picker-row__name">{{ e.name }}</span>
            <span class="haos-picker-row__id">{{ e.entity_id }}</span>
          </span>
          <span class="haos-picker-row__meta">
            <span class="haos-picker-row__state" :class="'haos-tone--' + stateTone(e)">{{ formatStateText(e, t) }}</span>
            <span v-if="e.area_name" class="haos-picker-row__area">{{ e.area_name }}</span>
            <span v-if="e.hidden" class="haos-picker-row__tag">{{ t("haos.picker.hidden") }}</span>
            <span v-if="e.disabled" class="haos-picker-row__tag">{{ t("haos.picker.disabled") }}</span>
          </span>
          <span class="haos-picker-row__check">
            <MfIcon v-if="picked.has(e.entity_id) || lockedSet.has(e.entity_id)" name="Check" :size="16" />
          </span>
        </button>
      </div>
    </div>
    <template #footer>
      <el-button @click="close">{{ t("haos.picker.cancel") }}</el-button>
      <el-button type="primary" :disabled="picked.size === 0" @click="confirm">{{ t("haos.picker.confirm") }}</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import HaosIcon from "./HaosIcon.vue";
import { UNASSIGNED_AREA, filterEntities, listAvailableAreas, listAvailableDomains } from "../entityFilter";
import { resolveEntityIcon } from "../iconMap";
import { formatStateText, stateTone } from "../format";
import { useHaosStore } from "../store";

const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    multiple?: boolean;
    /** 已选中的实体(单选模式作为初始选中项) */
    selected?: string[];
    /** 已加入卡片的实体(多选模式置灰打勾、不可取消) */
    lockedIds?: string[];
  }>(),
  { multiple: false, selected: () => [], lockedIds: () => [] },
);

const emit = defineEmits<{
  (e: "update:modelValue", value: boolean): void;
  (e: "confirm", ids: string[]): void;
}>();

const { t, te } = useI18n();
const store = useHaosStore();

const query = ref("");
const domain = ref("");
const area = ref("");
const showHiddenDisabled = ref(false);
const picked = ref<Set<string>>(new Set());

const lockedSet = computed(() => new Set(props.lockedIds ?? []));

const domains = computed(() => listAvailableDomains(store.entityList, showHiddenDisabled.value));
const areaOptions = computed(() => listAvailableAreas(store.entityList, store.areas));

const list = computed(() => {
  const filtered = filterEntities(store.entityList, store.areas, {
    query: query.value,
    domain: domain.value,
    area: area.value,
    showHiddenDisabled: showHiddenDisabled.value,
  });
  return [...filtered].sort((a, b) => (a.area_name || "").localeCompare(b.area_name || "") || a.name.localeCompare(b.name));
});

function domainLabel(d: string): string {
  const key = `haos.domain.${d}`;
  return te(key) ? t(key) : d;
}

function toggle(entityId: string): void {
  if (lockedSet.value.has(entityId)) return;
  if (props.multiple) {
    const next = new Set(picked.value);
    if (next.has(entityId)) next.delete(entityId);
    else next.add(entityId);
    picked.value = next;
  } else {
    picked.value = new Set([entityId]);
  }
}

function close(): void {
  emit("update:modelValue", false);
}

function onVisibleChange(v: boolean): void {
  emit("update:modelValue", v);
}

function confirm(): void {
  const ids = Array.from(picked.value);
  if (!ids.length) return;
  emit("confirm", ids);
  emit("update:modelValue", false);
}

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return;
    query.value = "";
    domain.value = "";
    area.value = "";
    showHiddenDisabled.value = false;
    picked.value = new Set(props.multiple ? [] : (props.selected ?? []).slice(0, 1));
  },
);
</script>

<style lang="scss" scoped>
.haos-picker {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.haos-picker__filters {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.haos-picker__search {
  flex: 1 1 220px;
  min-width: 180px;
}
.haos-picker__select {
  width: 150px;
}
.haos-picker__filters2 {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.haos-picker__hint {
  font-size: 12px;
  color: var(--fnos-text-tertiary);
}
.haos-picker__list {
  max-height: 52vh;
  overflow: auto;
  border: 1px solid var(--mf-border-1);
  border-radius: var(--fnos-radius-sm);
  padding: 4px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.haos-picker__empty {
  padding: 24px 12px;
  text-align: center;
  font-size: 13px;
  color: var(--fnos-text-tertiary);
}
.haos-picker-row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  border: 1px solid transparent;
  background: transparent;
  border-radius: var(--fnos-radius-sm);
  padding: 7px 8px;
  cursor: pointer;
  text-align: left;
  color: inherit;
  font: inherit;
  min-width: 0;
}
.haos-picker-row:hover:not(:disabled) {
  background: var(--mf-fill-2);
}
.haos-picker-row.is-picked {
  background: var(--mf-blue-soft);
  border-color: var(--mf-blue-border);
}
.haos-picker-row.is-locked {
  opacity: 0.65;
  cursor: default;
}
.haos-picker-row__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: var(--mf-fill-2);
  color: var(--fnos-text-secondary);
}
.haos-picker-row__main {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.haos-picker-row__name {
  font-size: 13px;
  font-weight: 600;
  color: var(--fnos-text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.haos-picker-row__id {
  font-size: 11px;
  color: var(--fnos-text-tertiary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.haos-picker-row__meta {
  flex: 0 1 auto;
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  justify-content: flex-end;
  max-width: 46%;
}
.haos-picker-row__state {
  font-size: 12px;
  color: var(--fnos-text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 110px;
}
.haos-picker-row__state.haos-tone--on {
  color: var(--fnos-yellow);
}
.haos-picker-row__state.haos-tone--unavailable {
  color: var(--fnos-text-muted);
}
.haos-picker-row__area {
  font-size: 11px;
  color: var(--fnos-text-tertiary);
  white-space: nowrap;
}
.haos-picker-row__tag {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--mf-fill-3);
  color: var(--fnos-text-secondary);
  white-space: nowrap;
}
.haos-picker-row__check {
  flex: 0 0 18px;
  display: inline-flex;
  justify-content: center;
  color: var(--fnos-blue);
}
@media (max-width: 768px) {
  .haos-picker__filters {
    flex-direction: column;
  }
  .haos-picker__select {
    width: 100%;
  }
  .haos-picker-row__meta {
    display: none;
  }
}
</style>
