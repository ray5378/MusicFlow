<template>
  <span class="haos-icon" :class="{ 'haos-icon--spin': spin }" :style="rootStyle" aria-hidden="true">
    <svg v-if="paths.length" :viewBox="viewBox" :width="pixel" :height="pixel" fill="currentColor">
      <path v-for="(d, i) in paths" :key="i" :d="d" />
    </svg>
    <span v-else class="haos-icon__placeholder" :style="{ width: pixel + 'px', height: pixel + 'px' }" />
  </span>
</template>

<script setup lang="ts">
import { computed, onMounted } from "vue";
import { ensureIconsLoaded, getIconPaths, haosIconsError, haosIconsLoaded } from "../icons";

const props = withDefaults(
  defineProps<{
    name?: string;
    size?: number | string;
    spin?: boolean;
  }>(),
  { size: 24, spin: false },
);

onMounted(() => {
  if (!haosIconsLoaded.value && !haosIconsError.value) void ensureIconsLoaded();
});

const pixel = computed(() => {
  if (typeof props.size === "number") return props.size;
  const n = parseFloat(String(props.size));
  return Number.isFinite(n) && n > 0 ? n : 24;
});

const rootStyle = computed(() => (typeof props.size === "string" ? { width: props.size, height: props.size } : {}));

const viewBox = "0 0 24 24";

const paths = computed<string[]>(() => {
  if (!haosIconsLoaded.value) return [];
  if (!props.name) return [];
  return getIconPaths(props.name) ?? [];
});
</script>

<style lang="scss" scoped>
.haos-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  line-height: 0;
  vertical-align: middle;
  color: currentColor;
}
.haos-icon svg {
  display: block;
}
.haos-icon__placeholder {
  display: inline-block;
  border-radius: 50%;
  background: var(--mf-fill-2);
  opacity: 0.5;
}
.haos-icon--spin {
  animation: haos-icon-spin 1s linear infinite;
}
@keyframes haos-icon-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
