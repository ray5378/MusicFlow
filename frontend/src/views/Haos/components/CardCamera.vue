<template>
  <div
    ref="rootRef"
    class="haos-card haos-camera"
    :class="{ 'is-expanded': expanded, 'is-zoomable': canZoom }"
    @click="onRootClick"
    @wheel="onWheel"
  >
    <div v-if="editing" class="haos-camera__placeholder">
      <HaosIcon name="mdi:video" :size="36" />
      <span>{{ t("haos.camera.editPlaceholder") }}</span>
    </div>
    <template v-else>
      <div v-show="showVideo" class="haos-camera__stage" :style="stageStyle">
        <video ref="videoRef" class="haos-camera__video" muted playsinline autoplay @loadedmetadata="onVideoMeta" />
        <div class="haos-camera__bar" @click.stop>
          <span class="haos-camera__name">{{ displayName }}</span>
          <span class="haos-camera__actions">
            <el-button
              size="small"
              circle
              :aria-label="muted ? t('haos.camera.unmute') : t('haos.camera.mute')"
              @click.stop="toggleMute"
            >
              <MfIcon :name="muted ? 'VolumeX' : 'Volume2'" :size="14" />
            </el-button>
            <el-button size="small" circle :aria-label="t('haos.camera.fullscreen')" @click.stop="toggleFullscreen">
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
        <span>{{
          connected
            ? reconnecting
              ? t("haos.camera.reconnecting")
              : t("haos.camera.unsupported")
            : t("haos.control.notConnected")
        }}</span>
        <el-button v-if="connected" size="small" :disabled="!entityId" @click="retry">{{ t("haos.camera.retry") }}</el-button>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from "vue";
import { useI18n } from "vue-i18n";
import HaosIcon from "./HaosIcon.vue";
import { cameraStreamUrl } from "../api";
import { cameraReconnectDelayMs, isCameraAuthError } from "../cameraReconnect";
import { useHaosStore } from "../store";
import type { HaosCard } from "../types";

const props = withDefaults(defineProps<{ card: HaosCard; editing: boolean; zoomable?: boolean }>(), {
  zoomable: true,
});
const { t } = useI18n();
const store = useHaosStore();

const rootRef = ref<HTMLElement | null>(null);
const videoRef = ref<HTMLVideoElement | null>(null);
const error = ref(false);
const loading = ref(false);
const muted = ref(true);
const inView = ref(false);
const pageVisible = ref(typeof document === "undefined" ? true : document.visibilityState === "visible");
const retryKey = ref(0);
const expanded = ref(false);
const videoAspect = ref(16 / 9);
let hls: any = null;
let observer: IntersectionObserver | null = null;
const reconnecting = ref(false);
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempts = 0;
// 401 立即重试仅允许一次；令牌确实失效时转入退避，避免 0ms 无限循环打爆后端。
let authRetryUsed = false;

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
const canZoom = computed(() => props.zoomable && !props.editing && showVideo.value);
// 放大态 stage 按视频真实宽高比在 92vw x 86vh 内取最大尺寸, 避免手机端出现高黑边
const stageStyle = computed(() => {
  if (!expanded.value) return undefined;
  const a = videoAspect.value > 0 ? videoAspect.value : 16 / 9;
  return { width: `min(92vw, calc(86vh * ${a}))`, aspectRatio: String(a) };
});

function cancelReconnect(): void {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnecting.value = false;
}

function scheduleReconnect(immediate = false): void {
  cancelReconnect();
  if (
    !props.editing &&
    entityId.value &&
    connected.value &&
    inView.value &&
    pageVisible.value
  ) {
    reconnecting.value = true;
    const delay = immediate
      ? 0
      : cameraReconnectDelayMs(reconnectAttempts++, (Math.random() - 0.5) * 0.4);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (
        error.value !== true ||
        !connected.value ||
        !inView.value ||
        !pageVisible.value ||
        props.editing
      ) {
        return;
      }
      error.value = false;
      retryKey.value += 1;
    }, delay);
  }
}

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
    // 会话凭据为 HttpOnly cookie(2027-01-01),同源 XHR 由浏览器自动携带;
    // /rest/api/* 的 cookie 鉴权要求 CSRF 自定义头,与全局 axios 保持一致。
    // 注意: hls.js 的 master.m3u8 / 子 m3u8 / ts 分片全部走 xhrSetup,缺头会整条流 401。
    const instance = new Hls({
      xhrSetup: (xhr: XMLHttpRequest) => {
        xhr.setRequestHeader("X-MF-Requested-With", "web");
      },
      // 关闭 hls.js 内置重试，统一走下方退避状态机，避免 1s 内置重试与退避叠加。
      manifestLoadingMaxRetry: 0,
      levelLoadingMaxRetry: 0,
      fragLoadingMaxRetry: 0,
      // 240 实测：冷流首次 camera/stream 启动 HA FFmpeg 需 7.4~7.6s（热流 19~27ms），
      // hls.js 默认 manifestLoadingTimeOut=10s 仅余 ~2.4s；提到 20s 与 Flutter 首帧
      // 超时对齐，并覆盖后端 15s 上游超时，避免冷流首拉误判失败进退避。
      manifestLoadingTimeOut: 20000,
      levelLoadingTimeOut: 20000,
      fragLoadingTimeOut: 20000,
    });
    hls = instance;
    instance.on(Hls.Events.ERROR, (_event: unknown, data: any) => {
      // 401 会话失效：首次立即重连不占退避预算；若刷新后仍 401 则转入退避，防 0ms 循环。
      if (isCameraAuthError(data)) {
        loading.value = false;
        error.value = true;
        destroyPlayer();
        if (!authRetryUsed) {
          authRetryUsed = true;
          reconnectAttempts = 0;
          scheduleReconnect(true);
        } else {
          scheduleReconnect();
        }
        return;
      }
      if (data?.fatal) {
        loading.value = false;
        error.value = true;
        destroyPlayer();
        scheduleReconnect();
        return;
      }
      if (data?.type === Hls.ErrorTypes?.NETWORK_ERROR) {
        instance.startLoad();
      } else if (data?.type === Hls.ErrorTypes?.MEDIA_ERROR) {
        instance.recoverMediaError();
      }
    });
    instance.on(Hls.Events.MANIFEST_PARSED, () => {
      reconnectAttempts = 0;
      authRetryUsed = false;
      cancelReconnect();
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
    scheduleReconnect();
  }
}

function onVisibilityChange(): void {
  pageVisible.value = document.visibilityState === "visible";
}

function retry(): void {
  reconnectAttempts = 0;
  authRetryUsed = false;
  cancelReconnect();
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

function onVideoMeta(): void {
  const v = videoRef.value;
  if (v && v.videoWidth > 0 && v.videoHeight > 0) videoAspect.value = v.videoWidth / v.videoHeight;
}

// 放大灯箱: 原地 fixed 覆盖视口, 不移动 DOM(移动 video 节点会重置 MSE 导致断流重连)
const ZOOM_BODY_CLASS = "haos-camera-zoomed";
let prevBodyOverflow: string | null = null;

function expand(): void {
  if (expanded.value || !canZoom.value) return;
  expanded.value = true;
  prevBodyOverflow = document.body.style.overflow;
  document.body.style.overflow = "hidden";
  document.body.classList.add(ZOOM_BODY_CLASS);
}

function collapse(): void {
  if (!expanded.value) return;
  expanded.value = false;
  if (prevBodyOverflow !== null) {
    document.body.style.overflow = prevBodyOverflow;
    prevBodyOverflow = null;
  }
  document.body.classList.remove(ZOOM_BODY_CLASS);
}

function onRootClick(): void {
  if (!canZoom.value) return;
  if (expanded.value) collapse();
  else expand();
}

function onWheel(e: WheelEvent): void {
  if (expanded.value) e.preventDefault();
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key !== "Escape" || !expanded.value) return;
  const doc = document as any;
  // 浏览器全屏状态下 ESC 先交给浏览器退出全屏, 再按一次才收起放大
  if (doc.fullscreenElement || doc.webkitFullscreenElement) return;
  collapse();
}

watch(
  () => [canPlay.value, entityId.value, retryKey.value] as const,
  () => {
    if (canPlay.value) void startPlayer();
    else if (
      props.editing ||
      !inView.value ||
      !pageVisible.value ||
      !connected.value ||
      !entityId.value
    ) {
      cancelReconnect();
      destroyPlayer();
    }
  },
  { flush: "post" },
);

// 滚出视口/切回页面/HA 重连后处于失败占位时立即重连，不再依赖手动点重试。
watch(
  () => [inView.value, pageVisible.value, connected.value] as const,
  ([inViewNow, pageNow, connectedNow]) => {
    if (inViewNow && pageNow && connectedNow && error.value) {
      reconnectAttempts = 0;
      cancelReconnect();
      error.value = false;
      retryKey.value += 1;
    }
  },
);

watch(
  () => [props.editing, showVideo.value] as const,
  ([editing, video]) => {
    if (editing || !video) collapse();
  },
);
onDeactivated(() => {
  cancelReconnect();
  collapse();
});

onMounted(() => {
  document.addEventListener("visibilitychange", onVisibilityChange);
  document.addEventListener("keydown", onKeydown);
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
  cancelReconnect();
  document.removeEventListener("visibilitychange", onVisibilityChange);
  document.removeEventListener("keydown", onKeydown);
  observer?.disconnect();
  observer = null;
  collapse();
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
.haos-camera.is-zoomable:not(.is-expanded) {
  cursor: zoom-in;
}
/* 放大灯箱: 原地 fixed 覆盖视口(不移出 DOM, 避免 HLS video 重挂载断流) */
.haos-camera.is-expanded {
  position: fixed;
  inset: 0;
  z-index: 3000;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  box-sizing: border-box;
  background: var(--mf-scrim-strong);
  cursor: zoom-out;
  overscroll-behavior: contain;
}
.haos-camera.is-expanded .haos-camera__stage {
  width: min(92vw, 1700px);
  height: auto;
  max-width: 92vw;
  max-height: 86vh;
  border-radius: var(--fnos-radius-lg);
  box-shadow: var(--mf-shadow-float);
  cursor: zoom-out;
}
/* 灯箱位于 .main-content(z-index:1 + isolation)层叠上下文内, 放大期间临时抬高层级盖住侧栏与播放条 */
:global(body.haos-camera-zoomed .main-content) {
  z-index: 2000;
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
