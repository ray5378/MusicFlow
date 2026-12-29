<template>
  <div class="haos-heading">
    <HaosIcon v-if="card.icon" :name="card.icon" :size="22" class="haos-heading__icon" />
    <span class="haos-heading__title">{{ card.title || t("haos.cards.heading") }}</span>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from "vue-i18n";
import HaosIcon from "./HaosIcon.vue";
import type { HaosCard } from "../types";

defineProps<{ card: HaosCard }>();
const { t } = useI18n();
</script>

<style lang="scss" scoped>
.haos-heading {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 100%;
  padding: 6px 10px;
  min-width: 0;
}
.haos-heading__icon {
  color: var(--fnos-text-secondary);
  flex: 0 0 auto;
}
.haos-heading__title {
  font-size: 16px;
  font-weight: 600;
  color: var(--fnos-text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
