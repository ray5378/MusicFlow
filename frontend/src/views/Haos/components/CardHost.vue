<template>
  <CardHeading v-if="card.type === 'heading'" :card="card" />
  <CardEntities v-else-if="card.type === 'entities'" :card="card" />
  <CardCamera v-else-if="card.type === 'camera'" :card="card" :editing="editing" :zoomable="zoomable" />
</template>

<script setup lang="ts">
import CardHeading from "./CardHeading.vue";
import CardEntities from "./CardEntities.vue";
import CardCamera from "./CardCamera.vue";
import type { HaosCard } from "../types";

withDefaults(defineProps<{ card: HaosCard; editing: boolean; zoomable?: boolean }>(), {
  zoomable: true,
});
</script>
