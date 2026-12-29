<template>
  <CardHeading v-if="card.type === 'heading'" :card="card" />
  <CardTile v-else-if="card.type === 'tile'" :card="card" />
  <CardEntities v-else-if="card.type === 'entities'" :card="card" />
  <CardButton v-else-if="card.type === 'button'" :card="card" />
  <CardCamera v-else-if="card.type === 'camera'" :card="card" :editing="editing" />
</template>

<script setup lang="ts">
import CardHeading from "./CardHeading.vue";
import CardTile from "./CardTile.vue";
import CardEntities from "./CardEntities.vue";
import CardButton from "./CardButton.vue";
import CardCamera from "./CardCamera.vue";
import type { HaosCard } from "../types";

defineProps<{ card: HaosCard; editing: boolean }>();
</script>
