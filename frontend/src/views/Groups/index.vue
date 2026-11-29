<template>
  <PlayerPageShell v-if="v2 && !unsupported" @unsupported="unsupported = true" />
  <LegacyGroupsPage v-else />
</template>

<script setup lang="ts">
import { ref } from "vue";
import PlayerPageShell from "./PlayerPageShell.vue";
import LegacyGroupsPage from "./LegacyGroupsPage.vue";

// 旧后端没有统一播放器页接口 → 壳收到 unsupported 后回落到旧页。
// VITE_PLAYER_PAGE_V2=0 可强制使用旧页。
const v2 = import.meta.env.VITE_PLAYER_PAGE_V2 !== "0";
const unsupported = ref(false);
</script>
