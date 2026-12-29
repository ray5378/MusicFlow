<template>
  <div ref="rootRef" class="haos-card haos-camera">
    <div v-if="editing" class="haos-camera__placeholder">
      <HaosIcon name="mdi:video" :size="36" />
      <span>{{ t("haos.camera.editPlaceholder") }}</span>
    </div>
    <template v-else>
      <div v-show="showVideo" class="haos-camera__stage">
        <video ref="videoRef" class="haos-camera__video" muted playsinline autoplay />
        <div class="haos-camera__bar">
          <span class="haos-camera__name">{{ displayName }}</span>
          <span class="haos-camera__actions">
            <el-button
              size="small"
              circle
              :aria-label="muted ? t('haos.camera.unmute') : t('haos.camera.mute')"
              @click="toggleMute"
            >
              <MfIcon :name="muted ? 'VolumeX' : 'Volume2'" :size="14" />
            </el-button>
            <el-button size="small" circle :aria-label="t('haos.camera.fullscreen')" @click="toggleFullscreen">
              <MfIcon name="Monitor" :size="14" />
            </el-button>
          </span>
        </div>
        <div v-if="loading" class="haos-camera__overlay">
          <MfIcon name="Loader2" spin :size="22" />
          <span>{{ t("haos.camera.loading") }}</span>
        </div>
      </div>
      <div v-if="!showVideo" class="haos-camera__placeholder">
        <HaosIcon :name="connected ? 'mdi:video-off' : 'mdi:lan-disconnect'" :size="34" />
        <span>{{ connected ? t("haos.camera.unsupported") : t("haos.control.notConnected") }}</span>
        <el-button v-if="connected" size="small" :disabled="!entityId" @click="retry">{{ t("haos.camera.retry") }}</el-button>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import HaosIcon from "./HaosIcon.vue";
import { cameraStreamUrl } from "../api";
import { useAuthStore } from "@/stores/auth";
import { useHaosStore } from "../store";
import type { HaosCard } from "../types";

const props = defineProps<{ card: HaosCard; editing: boolean }>();
const { t } = useI18n();
const store = useHaosStore();
const auth = useAuthStore();

const rootRef = ref<HTMLElement | null>(null);
const videoRef = ref<HTMLVideoElement | null>(null);
const error = ref(false);
const loading = ref(false);
const muted = ref(true);
const inView = ref(false);
const pageVisible = ref(typeof document === "undefined" ? true : document.visibilityState === "visible");
const retryKey = ref(0);
let hls: any = null;
let observer: IntersectionObserver | null = null;

const entityId = computed(() => props.card.entities?.[0] ?? "");
const connected = computed(() => store.status.connected);
const entity = computed(() => (entityId.value ? store.entities[entityId.value] : undefined));
const displayName = computed(() => {
  const title = typeof props.card.title === "string" ? props.card.title.trim() : "";
  if (title) return title;
  if (entity.value) {
    const override = store.dashboard.entityOverrides?.[entityId.value];
    const rowOverride = props.card.rows?.[entityId.value];
    return rowOverride?.name?.trim() || override?.name?.trim() || entity.value.name || entity.value.entity_id;
  }
  return entityId.value;
});
const canPlay = computed(
  () => !!entityId.value && !props.editing && inView.value && pageVisible.value && connected.value && !error.value,
);
const showVideo = computed(() => !props.editing && connected.value && !error.value);

function destroyPlayer(): void {
  if (hls) {
    try {
      hls.destroy();
    } catch {
      /* ignore */
    }
    hls = null;
  }
  if (videoRef.value) {
    try {
      videoRef.value.pause();
      videoRef.value.removeAttribute("src");
      videoRef.value.load();
    } catch {
      /* ignore */
    }
  }
  loading.value = false;
}

async function startPlayer(): Promise<void> {
  destroyPlayer();
  if (!canPlay.value || !videoRef.value) return;
  loading.value = true;
  try {
    const mod: any = await import("hls.js");
    const Hls = mod?.default ?? mod;
    if (!Hls || typeof Hls.isSupported !== "function" || !Hls.isSupported()) {
      loading.value = false;
      error.value = true;
      return;
    }
    if (!canPlay.value || !videoRef.value) {
      loading.value = false;
      return;
    }
    const instance = new Hls({
      xhrSetup: (xhr: XMLHttpRequest) => {
        if (auth.token) xhr.setRequestHeader("Authorization", `Bearer ${auth.token}`);
      },
    });
    hls = instance;
    instance.on(Hls.Events.ERROR, (_event: unknown, data: any) => {
      if (data?.fatal) {
        loading.value = false;
        error.value = true;
        destroyPlayer();
      }
    });
    instance.on(Hls.Events.MANIFEST_PARSED, () => {
      loading.value = false;
      const video = videoRef.value;
      if (video) {
        video.muted = muted.value;
        void video.play().catch(() => {
          /* 浏览器自动播放拦截时由用户点击静音/全屏交互恢复 */
        });
      }
    });
    instance.attachMedia(videoRef.value);
    instance.loadSource(cameraStreamUrl(entityId.value));
  } catch {
    loading.value = false;
    error.value = true;
  }
}

function onVisibilityChange(): void {
  pageVisible.value = document.visibilityState === "visible";
}

function retry(): void {
  error.value = false;
  retryKey.value += 1;
}

function toggleMute(): void {
  muted.value = !muted.value;
  if (videoRef.value) videoRef.value.muted = muted.value;
}

function toggleFullscreen(): void {
  const el = rootRef.value as any;
  if (!el) return;
  const doc = document as any;
  if (doc.fullscreenElement || doc.webkitFullscreenElement) {
    (doc.exitFullscreen || doc.webkitExitFullscreen)?.call(doc);
  } else {
    (el.requestFullscreen || el.webkitRequestFullscreen)?.call(el);
  }
}

watch(
  () => [canPlay.value, entityId.value, retryKey.value] as const,
  () => {
    if (canPlay.value) void startPlayer();
    else destroyPlayer();
  },
  { flush: "post" },
);

onMounted(() => {
  document.addEventListener("visibilitychange", onVisibilityChange);
  if (typeof IntersectionObserver !== "undefined" && rootRef.value) {
    observer = new IntersectionObserver(
      (entries) => {
        inView.value = entries.some((e) => e.isIntersecting);
      },
      { threshold: 0.1 },
    );
    observer.observe(rootRef.value);
  } else {
    inView.value = true;
  }
});

onBeforeUnmount(() => {
  document.removeEventListener("visibilitychange", onVisibilityChange);
  observer?.disconnect();
  observer = null;
  destroyPlayer();
});
</script>

<style lang="scss" scoped>
.haos-camera {
  height: 100%;
  min-height: 0;
  overflow: hidden;
  position: relative;
}
.haos-camera__placeholder {
  height: 100%;
  min-height: 120px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 12px;
  text-align: center;
  font-size: 12px;
  color: var(--fnos-text-secondary);
  background: var(--mf-fill-1);
}
.haos-camera__stage {
  position: relative;
  width: 100%;
  height: 100%;
  background: var(--mf-scrim-strong);
  overflow: hidden;
}
.haos-camera__video {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
  background: var(--mf-scrim-strong);
}
.haos-camera__bar {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  background: var(--mf-scrim);
  color: var(--mf-on-media);
}
.haos-camera__name {
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}
.haos-camera__actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
}
.haos-camera__overlay {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  font-size: 12px;
  color: var(--mf-on-media);
  background: var(--mf-scrim-soft);
  pointer-events: none;
}
</style>
