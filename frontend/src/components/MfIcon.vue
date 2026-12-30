<template>
  <span class="mf-icon" :class="{ 'mf-icon--spin': spin }" :style="rootStyle">
    <!-- Home Assistant 官方 logo 路径(取自 home-assistant/frontend src/resources/home-assistant-logo-svg.ts),
         按项目图标风格以 currentColor 单色渲染,尺寸/对齐与其余菜单图标一致 -->
    <svg
      v-if="isHomeAssistant"
      viewBox="0 0 24 24"
      :width="pixel"
      :height="pixel"
      fill="currentColor"
      aria-hidden="true"
    >
      <path :d="HASS_LOGO" />
    </svg>
    <component
      :is="resolved"
      v-else-if="resolved"
      :size="pixel"
      :stroke-width="filled ? 0 : strokeWidth"
      :fill="filled ? 'currentColor' : 'none'"
    />
    <slot v-else />
  </span>
</template>

<script setup lang="ts">
import { computed } from "vue";
import {
  Airplay, ArrowLeft, AudioLines, Bell, BookOpen, Box, Cable, Check, ChevronDown, ChevronRight, ChevronUp, CircleCheck, CircleSlash,
  Clock, Copy, Disc3, Download, Folder, FolderOpen, Globe, Headphones, Heart, Home, Info,
  KeyRound, Laptop, Library, Link2Off, List, ListMusic, ListOrdered, Loader2, Menu,
  MessageCircle, Monitor, MoreHorizontal, Pause, Pencil, Pin, Play, Plus, Radar, RefreshCw,
  Repeat, Repeat1, RotateCcw, Search, Settings, Shuffle, SkipBack, SkipForward,
  SlidersHorizontal, Smartphone, Speaker, Trash2, TriangleAlert, Upload, User,
  Volume2, VolumeX, Wand2, Workflow, X, Zap,
} from "lucide-vue-next";

const props = withDefaults(
  defineProps<{
    /** 图标名（lucide 名，或旧的 Element Plus 名会自动映射） */
    name?: string;
    /** 直接传入一个 lucide 组件（用于菜单等动态图标） */
    icon?: any;
    /** 尺寸：数字=px；字符串=任意 CSS 长度（如 "1.2em"） */
    size?: number | string;
    /** 描边宽度，统一 2 */
    strokeWidth?: number;
    /** 旋转动画（加载/刷新用） */
    spin?: boolean;
    /** 实心填充（如已收藏的红心） */
    filled?: boolean;
  }>(),
  { strokeWidth: 2, spin: false, filled: false }
);

// Element Plus 图标名 -> lucide 名的别名映射（让迁移更平滑）
const ALIAS: Record<string, string> = {
  HomeFilled: "Home",
  UserFilled: "User",
  Headset: "Headphones",
  Collection: "Library",
  Service: "Disc3",
  Connection: "Cable",
  FolderOpened: "FolderOpen",
  Setting: "Settings",
  ChatDotRound: "MessageCircle",
  MoreFilled: "MoreHorizontal",
  InfoFilled: "Info",
  VideoPlay: "Play",
  Loading: "Loader2",
  Edit: "Pencil",
  Delete: "Trash2",
  MagicStick: "Wand2",
  Warning: "TriangleAlert",
  CopyDocument: "Copy",
  RefreshLeft: "RotateCcw",
  Refresh: "RefreshCw",
  Close: "X",
  // HAOS 官方 logo 走专属 SVG 渲染;注册表解析到 Home 作为基准/降级,保证静态 name 可解析
  HomeAssistant: "Home",
};

// Curated lucide icon set (only the names referenced across the app). Keeping
// this as an explicit map lets the bundler tree-shake lucide-vue-next instead of
// pulling in every icon like the old `import * from lucide-vue-next`.
const ICONS: Record<string, any> = {
  Airplay, ArrowLeft, AudioLines, Bell, BookOpen, Box, Cable, Check, ChevronDown, ChevronRight, ChevronUp, CircleCheck, CircleSlash,
  Clock, Copy, Disc3, Download, Folder, FolderOpen, Globe, Headphones, Heart, Home, Info,
  KeyRound, Laptop, Library, Link2Off, List, ListMusic, ListOrdered, Loader2, Menu,
  MessageCircle, Monitor, MoreHorizontal, Pause, Pencil, Pin, Play, Plus, Radar, RefreshCw,
  Repeat, Repeat1, RotateCcw, Search, Settings, Shuffle, SkipBack, SkipForward,
  SlidersHorizontal, Smartphone, Speaker, Trash2, TriangleAlert, Upload, User,
  Volume2, VolumeX, Wand2, Workflow, X, Zap,
};

function toPascal(s: string): string {
  return s
    .split(/[-_\s]+/)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join("");
}

const resolved = computed(() => {
  if (props.icon) return props.icon;
  if (!props.name) return null;
  return (
    ICONS[props.name] ||
    ICONS[toPascal(props.name)] ||
    (ALIAS[props.name] && ICONS[ALIAS[props.name]]) ||
    (ALIAS[toPascal(props.name)] && ICONS[ALIAS[toPascal(props.name)]]) ||
    null
  );
});

const HASS_LOGO =
  "m12.151 1.5882c-.3262 0-.6523.1291-.8996.3867l-8.3848 8.7354c-.0619.0644-.1223.1368-.1807.2154-.0588.0789-.1151.1638-.1688.2534-.2593.4325-.4552.9749-.5232 1.4555-.0026.018-.0076.0369-.0094.0548-.0121.0987-.0184.1944-.0184.2857v8.0124a1.2731 1.2731 0 001.2731 1.2731h7.8313l-3.4484-3.593a1.7399 1.7399 0 111.0803-1.125l2.6847 2.7972v-10.248a1.7399 1.7399 0 111.5276-0v7.187l2.6702-2.782a1.7399 1.7399 0 111.0566 1.1505l-3.7269 3.8831v2.7299h8.174a1.2471 1.2471 0 001.2471-1.2471v-8.0375c0-.0912-.0059-.1868-.0184-.2855-.0603-.4935-.2636-1.0617-.5326-1.5105-.0537-.0896-.1101-.1745-.1684-.253-.0588-.079-.1191-.1513-.181-.2158l-8.3848-8.7363c-.2473-.2577-.5735-.3866-.8995-.3864";
const isHomeAssistant = computed(() => props.name === "HomeAssistant");

const pixel = computed(() => {
  if (props.size == null) return 20;
  if (typeof props.size === "number") return props.size;
  const n = parseFloat(props.size);
  return isNaN(n) ? 20 : n;
});

const rootStyle = computed(() => {
  if (typeof props.size === "string") {
    return { width: props.size, height: props.size };
  }
  return {};
});
</script>

<style scoped>
.mf-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  vertical-align: middle;
  line-height: 0;
  color: currentColor;
}
.mf-icon :deep(svg) {
  display: block;
}
.mf-icon--spin {
  animation: mf-icon-spin 0.9s linear infinite;
}
@keyframes mf-icon-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
