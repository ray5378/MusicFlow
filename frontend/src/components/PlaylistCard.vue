<template>
  <!-- 歌单/媒体卡片统一组件：首页推荐、歌单页本地/远程歌单共用同一套封面/文字/阴影/交互样式 -->
  <div
    class="mf-card card playlist-card"
    :class="{ 'fnos-card-sheen': !placeholder, 'mf-card-placeholder placeholder': placeholder, 'is-artist': variant === 'artist' }"
    :style="stagger ? { '--stagger': stagger } : undefined"
    @click="onOpen"
  >
    <template v-if="placeholder">
      <div class="mf-card-cover card-cover-wrap ph-cover"></div>
      <div class="mf-card-body card-body">
        <span class="ph-bar"></span>
        <span class="ph-bar short"></span>
      </div>
    </template>
    <template v-else>
      <div class="mf-card-cover card-cover-wrap mf-coverwrap">
        <slot name="cover-start" />
        <template v-if="coverSrc">
          <img
            v-if="lazyCover"
            v-lazy-cover="coverSrc"
            class="mf-card-cover-img card-cover"
            decoding="async"
            :fetchpriority="fetchPriority"
          />
          <img
            v-else
            :src="coverSrc"
            class="mf-card-cover-img card-cover"
            decoding="async"
            :fetchpriority="fetchPriority"
            referrerpolicy="no-referrer"
          />
        </template>
        <div v-else class="mf-card-cover-ph">
          <MfIcon :name="phIcon" :size="phIconSize" />
        </div>
        <PlatformBadge v-if="source" :source="source" />
        <slot name="badge" />
        <CoverPlay v-if="playAction" size="md" :label="playLabel" :action="playAction" />
        <slot name="cover-overlay" />
      </div>
      <div class="mf-card-body card-body">
        <div class="mf-card-title">
          <span class="mf-card-title-text">{{ title }}</span>
          <slot name="title-extra" />
        </div>
        <div class="mf-card-sub">
          <span class="mf-card-sub-text">
            <slot name="meta">{{ subtitle }}</slot>
          </span>
          <slot name="meta-extra" />
        </div>
      </div>
      <!-- 绝对定位的角标/操作位（右上菜单、右下导入按钮等） -->
      <slot name="corner" />
    </template>
  </div>
</template>

<script setup lang="ts">
import CoverPlay from "@/components/CoverPlay.vue";
import PlatformBadge from "@/components/PlatformBadge.vue";

withDefaults(
  defineProps<{
    /** 已解析好的封面地址（空则显示占位图标） */
    coverSrc?: string;
    title?: string;
    subtitle?: string;
    /** 平台来源角标（PlatformBadge） */
    source?: string | null;
    /** 提供则显示悬浮播放按钮；返回值用于按钮 loading 态 */
    playAction?: () => any;
    playLabel?: string;
    /** 用 v-lazy-cover 懒加载封面（首屏外卡片） */
    lazyCover?: boolean;
    fetchPriority?: "high" | "low" | "auto";
    /** 首页入场动画错峰序号 */
    stagger?: number;
    /** 骨架占位卡 */
    placeholder?: boolean;
    /** 封面占位图标尺寸 */
    phIconSize?: number;
    /** 封面占位图标名(专辑 Disc3 / 艺术家 User;默认 Headphones) */
    phIcon?: string;
    /** 卡片形态:default=首页歌单/专辑样式;artist=艺术家圆形头像 + 居中文字(共用同一套卡片容器/阴影/悬浮) */
    variant?: "default" | "artist";
  }>(),
  {
    fetchPriority: "low",
    stagger: 0,
    placeholder: false,
    phIconSize: 32,
    phIcon: "Headphones",
    variant: "default",
  }
);

const emit = defineEmits<{ (e: "open"): void }>();

function onOpen() {
  emit("open");
}
</script>

<style lang="scss" scoped>
.mf-card {
  position: relative;
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  border-radius: var(--fnos-radius-lg);
  overflow: hidden;
  background: var(--mf-fill-2);
  border: 1px solid var(--mf-border-2);
  /* 统一的封面外阴影：营造卡片浮起的立体感（首页与歌单页同一套） */
  box-shadow: var(--mf-shadow-card-raised);
  cursor: pointer;
  transition: transform 0.22s ease, background 0.22s ease, box-shadow 0.22s ease;
  animation: mf-card-in 0.45s ease backwards;
  animation-delay: calc(var(--stagger, 0) * 60ms);
  &:hover {
    transform: translateY(-5px);
    background: var(--mf-fill-3);
    box-shadow: var(--mf-shadow-card-hover);
    .mf-card-cover-img { transform: scale(1.06); }
  }
  &:active { transform: translateY(-2px) scale(0.98); }
}

.mf-card-cover {
  position: relative;
  aspect-ratio: 1;
  overflow: hidden;
  background: var(--mf-fill-1);
  cursor: pointer;
  .mf-card-cover-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    transition: transform 0.5s ease;
  }
  .mf-card-cover-ph {
    width: 100%;
    aspect-ratio: 1;
    background: linear-gradient(135deg, var(--fnos-red-soft), var(--mf-blue-soft-strong));
    display: flex; align-items: center; justify-content: center;
    color: var(--fnos-text-primary);
  }
}

.mf-card-body {
  padding: 10px 12px 12px;
  cursor: pointer;
}
.mf-card-title {
  display: flex; align-items: center; gap: 4px;
  font-weight: 600; font-size: 14px; color: var(--fnos-text-primary);
  transition: color 0.18s ease;
  .mf-card-title-text {
    flex: 1; min-width: 0;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
}
.mf-card:hover .mf-card-title { color: var(--mf-red-text); }
.mf-card-sub {
  display: flex; align-items: center; justify-content: space-between; gap: 4px;
  font-size: 12px; color: var(--fnos-text-tertiary); margin-top: 3px;
  .mf-card-sub-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
}

/* 艺术家形态:与歌单/专辑共用同一套卡片容器/阴影/悬浮,仅把封面改为居中圆形头像、文字居中 */
.mf-card.is-artist {
  align-items: center;
  padding: 16px 12px;
  .mf-card-cover {
    width: 120px;
    height: 120px;
    aspect-ratio: auto;
    border-radius: 50%;
    margin: 0 auto 12px;
    flex-shrink: 0;
    box-shadow: var(--mf-shadow-card-raised);
  }
  .mf-card-body {
    width: 100%;
    padding: 0;
    text-align: center;
  }
  .mf-card-title { justify-content: center; }
  .mf-card-sub { justify-content: center; margin-top: 5px; min-height: 16px; }
}

/* 骨架占位 */
.mf-card-placeholder {
  cursor: default;
  animation: none;
  &:hover { transform: none; box-shadow: var(--mf-shadow-card-raised); background: var(--mf-fill-2); }
  .ph-cover {
    aspect-ratio: 1; border-radius: 12px;
    background: linear-gradient(90deg, var(--mf-fill-2) 25%, var(--mf-fill-3) 37%, var(--mf-fill-2) 63%);
    background-size: 400% 100%;
    animation: mf-ph 1.2s ease-in-out infinite;
  }
  .mf-card-body { display: flex; flex-direction: column; gap: 8px; padding: 10px 4px 0; }
  &.is-artist {
    padding: 16px 12px;
    .mf-card-cover {
      width: 120px;
      height: 120px;
      border-radius: 50%;
      margin: 0 auto 12px;
      aspect-ratio: auto;
    }
    .mf-card-body { align-items: center; padding: 0; }
    .ph-bar { margin: 0 auto; }
  }
  .ph-bar {
    height: 12px; width: 60%; border-radius: 6px; background: var(--mf-fill-3);
    &.short { width: 40%; }
  }
}
@keyframes mf-card-in {
  from { opacity: 0; transform: translateY(14px); }
  to   { opacity: 1; transform: translateY(0); }
}
@keyframes mf-ph {
  0% { background-position: 100% 0; }
  100% { background-position: 0 0; }
}

@media (max-width: 768px) {
  .mf-card-body { padding: 8px 10px 10px; }
  .mf-card-title { font-size: 13px; }
  .mf-card-sub { font-size: 11.5px; }
  .mf-card.is-artist {
    padding: 12px 8px;
    .mf-card-cover { width: 100%; max-width: 160px; height: auto; aspect-ratio: 1; }
    .mf-card-body { padding: 0; }
  }
  .mf-card.is-artist.mf-card-placeholder .mf-card-cover { width: 100%; max-width: 160px; height: auto; aspect-ratio: 1; }
}
</style>
