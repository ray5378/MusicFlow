<template>
  <span v-if="label" class="platform-badge" :class="'src-' + source" :style="badgeStyle">
    <span class="platform-badge-text">{{ label }}</span>
  </span>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import { ensurePluginMeta, platformLabelOf, PLATFORM_META } from "@/utils/platformMeta";

const { t } = useI18n();

const props = defineProps<{
  source?: string | null;
}>();

// 平台显示名 + 品牌强调色(可见即可辨)。静态映射(PLATFORM_META,自 platformMeta.ts 导入)
// 是内置第一层;动态层(manifest.platformLabels)在 ensurePluginMeta 到达后兜底,
// 新平台插件无需改前端映射表即可显示角标。
const PLATFORMS = PLATFORM_META;

const source = computed(() => (props.source || "").toLowerCase());
// 动态层就绪信号:触发一次重新计算(manifest 标签异步到达)
const dynReady = ref(false);
function loadDynamic() {
  if (!source.value || PLATFORMS[source.value]) return;
  ensurePluginMeta().finally(() => {
    dynReady.value = true;
  });
}
watch(source, loadDynamic, { immediate: true });

const label = computed(() => {
  const key = PLATFORMS[source.value]?.label;
  if (key) return t(key);
  void dynReady.value; // 依赖动态层就绪信号
  // 动态层:插件 manifest.platformLabels;最终回退平台 id 原文(仍可辨认来源)
  return platformLabelOf(source.value) || source.value;
});
const badgeStyle = computed(() => ({ backgroundColor: PLATFORMS[source.value]?.color || "var(--mf-scrim)" }));
</script>

<style lang="scss" scoped>
.platform-badge {
  position: absolute;
  top: 6px;
  left: 6px;
  z-index: 2;
  padding: 2px 7px;
  border-radius: 6px;
  color: var(--mf-on-media);
  font-size: 11px;
  font-weight: 600;
  line-height: 16px;
  box-shadow: var(--fnos-shadow-small);
  pointer-events: none;
}
</style>
