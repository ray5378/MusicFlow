<template>
  <el-dialog
    :model-value="modelValue"
    :append-to-body="true"
    width="720px"
    class="haos-dialog haos-addcard"
    :close-on-click-modal="false"
    @update:model-value="(v: boolean) => emit('update:modelValue', v)"
  >
    <template #header>
      <div class="haos-addcard__header">
        <span class="haos-addcard__title">{{ t("haos.wall.pickCardTitle") }}</span>
        <el-radio-group v-model="tab" size="small">
          <el-radio-button value="entity">{{ t("haos.wall.byEntity") }}</el-radio-button>
          <el-radio-button value="card">{{ t("haos.wall.byCard") }}</el-radio-button>
        </el-radio-group>
      </div>
    </template>

    <div v-if="tab === 'entity'" class="haos-addcard__entity">
      <div class="haos-addcard__hint">{{ t("haos.wall.tapAuto") }}</div>
      <div class="haos-addcard__types">
        <el-button v-for="ct in SINGLE_TYPES" :key="ct" size="small" :type="pickType === ct ? 'primary' : 'default'" @click="pickType = ct">
          {{ t("haos.cards." + ct) }}
        </el-button>
      </div>
      <EntityPicker v-model="pickerOpen" :multiple="pickType === 'entities'" @confirm="onPicked" />
      <el-button type="primary" @click="pickerOpen = true">{{ t("haos.editor.pickEntity") }}</el-button>
    </div>

    <div v-else class="haos-addcard__grid">
      <button
        v-for="ct in CARD_TYPES"
        :key="ct"
        type="button"
        class="haos-addcard__card"
        @click="onPickCard(ct)"
      >
        <span class="haos-addcard__card-icon"><HaosIcon :name="CARD_ICONS[ct]" :size="26" /></span>
        <span class="haos-addcard__card-name">{{ t("haos.cards." + ct) }}</span>
      </button>
    </div>

    <template #footer>
      <el-button @click="emit('update:modelValue', false)">{{ t("haos.editor.cancel") }}</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { ref } from "vue";
import { useI18n } from "vue-i18n";
import HaosIcon from "./HaosIcon.vue";
import EntityPicker from "./EntityPicker.vue";
import type { HaosCardType } from "../types";

const CARD_TYPES: HaosCardType[] = ["grid", "tile", "button", "entities", "heading", "camera"];
const SINGLE_TYPES: HaosCardType[] = ["tile", "button", "entities", "camera"];
const CARD_ICONS: Record<HaosCardType, string> = {
  grid: "mdi:view-grid-plus-outline",
  tile: "mdi:view-grid-outline",
  button: "mdi:gesture-tap-button",
  entities: "mdi:format-list-bulleted",
  heading: "mdi:format-header-1",
  camera: "mdi:video-outline",
};

defineProps<{ modelValue: boolean }>();

const emit = defineEmits<{
  (e: "update:modelValue", value: boolean): void;
  (e: "pick", type: HaosCardType, entities: string[]): void;
}>();

const { t } = useI18n();
const tab = ref<"entity" | "card">("entity");
const pickType = ref<HaosCardType>("tile");
const pickerOpen = ref(false);

function onPicked(ids: string[]): void {
  if (!ids.length) return;
  emit("pick", pickType.value, ids);
  emit("update:modelValue", false);
}

function onPickCard(ct: HaosCardType): void {
  emit("pick", ct, []);
  emit("update:modelValue", false);
}
</script>

<style lang="scss" scoped>
.haos-addcard__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding-right: 24px;
}
.haos-addcard__title {
  font-size: 16px;
  font-weight: 600;
  color: var(--fnos-text-primary);
}
.haos-addcard__entity {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 10px;
}
.haos-addcard__hint {
  font-size: 12px;
  color: var(--fnos-text-secondary);
}
.haos-addcard__types {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.haos-addcard__grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
  gap: 12px;
}
.haos-addcard__card {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 18px 10px;
  border-radius: var(--fnos-radius-lg);
  border: 1px solid var(--mf-border-1);
  background: var(--mf-surface-2);
  color: var(--fnos-text-primary);
  cursor: pointer;
  font: inherit;
  transition: transform 0.22s ease, background 0.22s ease, box-shadow 0.22s ease;
  box-shadow: var(--mf-shadow-card);
  &:hover {
    transform: translateY(-5px);
    background: var(--mf-fill-3);
    box-shadow: var(--mf-shadow-card-hover);
  }
}
.haos-addcard__card-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border-radius: 50%;
  background: var(--mf-fill-2);
}
.haos-addcard__card-name {
  font-size: 13px;
  font-weight: 600;
}
</style>
