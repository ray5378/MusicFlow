<template>
  <el-dialog
    :model-value="modelValue"
    :append-to-body="true"
    :title="t('haos.icon.title')"
    width="640px"
    class="haos-dialog"
    @update:model-value="onVisibleChange"
  >
    <div class="haos-iconpicker">
      <div class="haos-iconpicker__search">
        <el-input v-model="query" :placeholder="t('haos.icon.searchPlaceholder')" clearable>
          <template #prefix><MfIcon name="Search" :size="14" /></template>
        </el-input>
      </div>
      <div v-if="!iconsLoaded" class="haos-iconpicker__status">
        <MfIcon v-if="!iconsError" name="Loader2" spin :size="18" />
        <span>{{ iconsError ? t("haos.icon.loadFailed") : t("haos.icon.loading") }}</span>
      </div>
      <template v-else>
        <template v-if="!query.trim()">
          <div v-if="recommended.length" class="haos-iconpicker__section">
            <div class="haos-iconpicker__section-title">{{ t("haos.icon.recommended") }}</div>
            <div class="haos-iconpicker__grid">
              <button
                v-for="icon in recommended"
                :key="icon"
                type="button"
                class="haos-icon-cell"
                :class="{ 'is-current': current === icon }"
                :title="shortName(icon)"
                :aria-label="shortName(icon)"
                @click="choose(icon)"
              >
                <HaosIcon :name="icon" :size="22" />
                <span class="haos-icon-cell__label">{{ shortName(icon) }}</span>
              </button>
            </div>
          </div>
          <div v-if="recent.length" class="haos-iconpicker__section">
            <div class="haos-iconpicker__section-title">{{ t("haos.icon.recent") }}</div>
            <div class="haos-iconpicker__grid">
              <button
                v-for="icon in recent"
                :key="icon"
                type="button"
                class="haos-icon-cell"
                :class="{ 'is-current': current === icon }"
                :title="shortName(icon)"
                :aria-label="shortName(icon)"
                @click="choose(icon)"
              >
                <HaosIcon :name="icon" :size="22" />
                <span class="haos-icon-cell__label">{{ shortName(icon) }}</span>
              </button>
            </div>
          </div>
        </template>
        <div class="haos-iconpicker__section">
          <div v-if="query.trim()" class="haos-iconpicker__section-title">{{ t("haos.icon.results") }}</div>
          <div v-if="query.trim() && results.length === 0" class="haos-iconpicker__empty">{{ t("haos.icon.empty") }}</div>
          <div v-if="results.length" class="haos-iconpicker__grid haos-iconpicker__grid--results">
            <button
              v-for="icon in results"
              :key="icon"
              type="button"
              class="haos-icon-cell"
              :class="{ 'is-current': current === icon }"
              :title="shortName(icon)"
              :aria-label="shortName(icon)"
              @click="choose(icon)"
            >
              <HaosIcon :name="icon" :size="22" />
              <span class="haos-icon-cell__label">{{ shortName(icon) }}</span>
            </button>
          </div>
        </div>
      </template>
    </div>
    <template #footer>
      <div class="haos-iconpicker__footer">
        <span class="haos-iconpicker__current">
          <span class="haos-iconpicker__current-label">{{ t("haos.icon.current") }}</span>
          <HaosIcon :name="current || fallbackIcon" :size="20" />
        </span>
        <span class="haos-iconpicker__footer-actions">
          <el-button @click="restoreDefault">{{ t("haos.icon.restoreDefault") }}</el-button>
          <el-button @click="close">{{ t("haos.picker.cancel") }}</el-button>
        </span>
      </div>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import HaosIcon from "./HaosIcon.vue";
import {
  ensureIconsLoaded,
  getAllMdiNames,
  getRecentIcons,
  hasMdiIcon,
  haosIconsError,
  haosIconsLoaded,
  pushRecentIcon,
} from "../icons";
import { searchIconNames, recommendIconsFor } from "../iconSearch";
import type { HaEntity } from "../types";

const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    current?: string;
    domain?: string;
    entity?: HaEntity | null;
  }>(),
  { current: "", domain: "", entity: null },
);

const emit = defineEmits<{
  (e: "update:modelValue", value: boolean): void;
  (e: "select", icon: string | null): void;
}>();

const { t } = useI18n();
const query = ref("");
const recent = ref<string[]>([]);

const iconsLoaded = computed(() => haosIconsLoaded.value);
const iconsError = computed(() => haosIconsError.value);
const allNames = computed(() => {
  void haosIconsLoaded.value;
  return getAllMdiNames();
});
const results = computed(() =>
  searchIconNames(allNames.value, query.value, 180).map((n) => (n.startsWith("mdi:") ? n : `mdi:${n}`)),
);
const recommended = computed(() => {
  void haosIconsLoaded.value;
  return recommendIconsFor(props.entity, props.domain).filter((icon) => hasMdiIcon(icon));
});
const fallbackIcon = computed(() => recommendIconsFor(props.entity, props.domain)[0] ?? "mdi:home");

function shortName(icon: string): string {
  return icon.startsWith("mdi:") ? icon.slice(4) : icon;
}

function openLoad(): void {
  void ensureIconsLoaded();
}

function onVisibleChange(v: boolean): void {
  emit("update:modelValue", v);
}

function close(): void {
  emit("update:modelValue", false);
}

function choose(icon: string): void {
  // 搜索结果来自 MDI 名称表(不带 mdi: 前缀),统一规范化为 mdi:xxx 再写入仪表板
  const full = icon.startsWith("mdi:") ? icon : `mdi:${icon}`;
  pushRecentIcon(full);
  emit("select", full);
  emit("update:modelValue", false);
}

function restoreDefault(): void {
  emit("select", null);
  emit("update:modelValue", false);
}

watch(
  () => props.modelValue,
  (open) => {
    if (!open) return;
    query.value = "";
    openLoad();
    recent.value = getRecentIcons().filter((icon) => hasMdiIcon(icon));
  },
);
</script>

<style lang="scss" scoped>
.haos-iconpicker {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.haos-iconpicker__status {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 28px 0;
  font-size: 13px;
  color: var(--fnos-text-secondary);
}
.haos-iconpicker__section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.haos-iconpicker__section-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--fnos-text-secondary);
}
.haos-iconpicker__empty {
  padding: 18px 0;
  text-align: center;
  font-size: 13px;
  color: var(--fnos-text-tertiary);
}
.haos-iconpicker__grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(66px, 1fr));
  gap: 6px;
}
.haos-iconpicker__grid--results {
  max-height: 34vh;
  overflow: auto;
  padding: 2px;
}
.haos-icon-cell {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 3px;
  border: 1px solid transparent;
  background: var(--mf-fill-1);
  border-radius: var(--fnos-radius-sm);
  padding: 8px 4px 5px;
  cursor: pointer;
  color: var(--fnos-text-primary);
  font: inherit;
  min-width: 0;
}
.haos-icon-cell:hover {
  background: var(--mf-fill-3);
}
.haos-icon-cell.is-current {
  border-color: var(--mf-blue-border);
  background: var(--mf-blue-soft);
}
.haos-icon-cell__label {
  width: 100%;
  text-align: center;
  font-size: 10px;
  color: var(--fnos-text-tertiary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.haos-iconpicker__footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.haos-iconpicker__current {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--fnos-text-secondary);
}
.haos-iconpicker__footer-actions {
  display: inline-flex;
  gap: 8px;
  flex-wrap: wrap;
}
</style>
