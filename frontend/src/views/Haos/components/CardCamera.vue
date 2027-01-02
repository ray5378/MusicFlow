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
        <!-- 三种流载体:对齐 HA 前端 selectCameraStreams 双轨策略(hls 先显 + webrtc 升级 + mjpeg 兜底) -->
        <video v-show="mode === 'hls'" ref="videoRef" class="haos-camera__video" muted playsinline autoplay @loadedmetadata="onVideoMeta" @loadeddata="onVideoFirstFrame" />
        <video v-show="mode === 'webrtc'" ref="webrtcVideoRef" class="haos-camera__video" muted playsinline autoplay @loadedmetadata="onVideoMeta" />
        <!-- 快照占位:对齐 HA 前端 hui-image.ts UPDATE_INTERVAL=10000,冷流/失败时覆盖在 video 之上,首帧到达淡出 -->
        <transition name="haos-camera-fade">
          <img
            v-if="snapshotUrl && !videoReady && mode !== 'mjpeg'"
            :src="snapshotUrl"
            class="haos-camera__video haos-camera__snapshot"
            alt=""
            @error="onSnapshotError"
          />
        </transition>
        <img v-if="mode === 'mjpeg' && mjpegUrl" :src="mjpegUrl" class="haos-camera__video" alt="" @error="onMjpegError" @load="onMjpegLoad" />
        <!-- 左上角连接状态角标:未出画=转圈+连接中(告知非实时),首帧出画=绿色实心圆点+实时 -->
        <div class="haos-camera__live" :class="{ 'is-live': videoReady }" @click.stop>
          <MfIcon v-if="!videoReady" name="Loader2" spin :size="12" />
          <span v-else class="haos-camera__live-dot"></span>
          <span>{{ videoReady ? t("haos.camera.live") : t("haos.camera.connecting") }}</span>
          <button
            v-if="error"
            type="button"
            class="haos-camera__live-retry"
            :disabled="!entityId"
            @click.stop="retry"
          >
            {{ t("haos.camera.retry") }}
          </button>
        </div>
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
        <div v-if="loading && !snapshotUrl" class="haos-camera__overlay">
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
import {
  cameraMjpegUrl,
  cameraSnapshotUrl,
  cameraStreamUrl,
  fetchCameraCapabilities,
  fetchCameraWebRtcClientConfig,
  fetchMediaTicket,
  postCameraWebRtcCandidate,
  postCameraWebRtcOffer,
} from "../api";
import {
  CAMERA_SNAPSHOT_INTERVAL_MS,
  CAMERA_WEBRTC_FIRST_FRAME_TIMEOUT_MS,
  cameraReconnectDelayMs,
  canUseWebRtcPlayer,
  isCameraAuthError,
  supportsWebRtcStream,
} from "../cameraReconnect";
import { useHaosStore } from "../store";
import type { HaosCard } from "../types";

const props = withDefaults(defineProps<{ card: HaosCard; editing: boolean; zoomable?: boolean }>(), {
  zoomable: true,
});
const { t } = useI18n();
const store = useHaosStore();

const rootRef = ref<HTMLElement | null>(null);
const videoRef = ref<HTMLVideoElement | null>(null);
const webrtcVideoRef = ref<HTMLVideoElement | null>(null);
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

// ---- 双轨流载体状态(对齐 HA camera-streams.ts:HLS 先显,WebRTC 后台升级,MJPEG 兜底) ----
type CamMode = "hls" | "webrtc" | "mjpeg";
const mode = ref<CamMode>("hls");
const mjpegUrl = ref("");
// 快照占位(对齐 HA hui-image.ts 10s 定时快照):冷流未就绪/起流失败时顶上,首帧到达淡出并停轮询
const snapshotUrl = ref("");
const videoReady = ref(false);
let snapshotTimer: ReturnType<typeof setInterval> | null = null;
let snapshotTicket = "";
let snapshotBust = 0;
let pc: RTCPeerConnection | null = null;
let webrtcSessionId: string | null = null;
// WebRTC 升级每实体只静默尝试一次,失败留在 HLS,避免反复协商打 HA。
let webrtcFailed = false;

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
// 有快照时即使实时流起流失败也继续显示 stage(失败也顶着)
const showVideo = computed(() => !props.editing && connected.value && (!error.value || !!snapshotUrl.value));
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

function closePc(): void {
  if (pc) {
    try {
      pc.close();
    } catch {
      /* ignore */
    }
    pc = null;
  }
  webrtcSessionId = null;
  const v = webrtcVideoRef.value;
  if (v) {
    try {
      v.pause();
      v.srcObject = null;
    } catch {
      /* ignore */
    }
  }
}

function destroyHls(): void {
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

function destroyPlayer(): void {
  closePc();
  destroyHls();
  mjpegUrl.value = "";
  // 快照保留:起流失败时继续顶着画面,由 clearSnapshot 在切实体/离开视口/卸载时清理
}

function stopSnapshotPoll(): void {
  if (snapshotTimer !== null) {
    clearInterval(snapshotTimer);
    snapshotTimer = null;
  }
}

function clearSnapshot(): void {
  stopSnapshotPoll();
  snapshotUrl.value = "";
  snapshotTicket = "";
  snapshotBust = 0;
  videoReady.value = false;
}

function canPollSnapshot(): boolean {
  return !props.editing && !!entityId.value && inView.value && pageVisible.value && connected.value && !videoReady.value;
}

async function refreshSnapshot(): Promise<void> {
  if (!canPollSnapshot()) {
    stopSnapshotPoll();
    return;
  }
  try {
    if (!snapshotTicket) snapshotTicket = await fetchMediaTicket();
    if (!snapshotTicket || !canPollSnapshot()) return;
    snapshotUrl.value = cameraSnapshotUrl(entityId.value, snapshotTicket, ++snapshotBust);
  } catch {
    // 快照失败不打断主播放链路,下一轮 10s 再试
  }
}

/** 对齐 HA 前端 hui-image.ts UPDATE_INTERVAL=10000:冷流/失败时每 10s 刷新一次快照。 */
function startSnapshotPoll(): void {
  stopSnapshotPoll();
  if (!canPollSnapshot()) return;
  void refreshSnapshot();
  snapshotTimer = setInterval(() => {
    if (!canPollSnapshot()) {
      stopSnapshotPoll();
      return;
    }
    void refreshSnapshot();
  }, CAMERA_SNAPSHOT_INTERVAL_MS);
}

function onSnapshotError(): void {
  // 媒体票据过期或快照暂不可用:重置票据让下一轮重取,保留当前画面
  snapshotTicket = "";
}

function onVideoFirstFrame(): void {
  videoReady.value = true;
  loading.value = false;
  stopSnapshotPoll();
}

/** WebRTC 升级首帧确认:超时未出帧返回 false(HEVC 在 WebRTC 无解,静默留在 HLS)。 */
function waitWebRtcFirstFrame(video: HTMLVideoElement): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: boolean) => {
      if (done) return;
      done = true;
      resolve(v);
    };
    const timer = setTimeout(() => finish(false), CAMERA_WEBRTC_FIRST_FRAME_TIMEOUT_MS);
    if (typeof (video as any).requestVideoFrameCallback === "function") {
      (video as any).requestVideoFrameCallback(() => {
        clearTimeout(timer);
        finish(true);
      });
    } else {
      video.addEventListener(
        "loadeddata",
        () => {
          clearTimeout(timer);
          finish(true);
        },
        { once: true },
      );
    }
  });
}

/**
 * WebRTC 后台升级(PoC 实测 H.264 冷流首帧 856ms vs HLS 冷流 8.5s):
 * 信令经 MF REST 中继(offer→answer+候选一次性返回),媒体走客户端↔HA go2rtc 直连。
 * 失败静默留在 HLS;成功出帧后切换显示并停掉 HLS(对齐 HA "lowest latency" 优先策略)。
 */
async function startWebrtcUpgrade(): Promise<void> {
  if (webrtcFailed || pc || !canPlay.value || mode.value === "mjpeg") return;
  const video = webrtcVideoRef.value;
  if (!video) return;
  try {
    let configuration: Record<string, unknown> = {};
    try {
      const cc = await fetchCameraWebRtcClientConfig(entityId.value);
      configuration = cc.configuration;
    } catch {
      /* 无配置也继续:LAN 下主机候选足够 */
    }
    const conn = new RTCPeerConnection(configuration as any);
    pc = conn;
    conn.ontrack = (ev) => {
      video.srcObject = ev.streams[0] ?? null;
      video.muted = muted.value;
      void video.play().catch(() => {
        /* 自动播放拦截时由用户交互恢复 */
      });
    };
    conn.onicecandidate = (ev) => {
      if (!ev.candidate || !webrtcSessionId) return;
      // trickle 候选经 MF 中继转发给 HA;失败静默(ICE 还有本地候选兜底)。
      void postCameraWebRtcCandidate(entityId.value, webrtcSessionId, ev.candidate.toJSON()).catch(() => {});
    };
    conn.onconnectionstatechange = () => {
      if (pc !== conn) return;
      // 升级成功后再断链:退回 HLS 重开,保持有画面。
      if (conn.connectionState === "failed" || conn.connectionState === "disconnected") {
        if (mode.value === "webrtc") {
          closePc();
          retryKey.value += 1;
        }
      }
    };
    conn.addTransceiver("video", { direction: "recvonly" });
    conn.addTransceiver("audio", { direction: "recvonly" });
    await conn.setLocalDescription(await conn.createOffer());
    const res = await postCameraWebRtcOffer(entityId.value, conn.localDescription!.sdp);
    webrtcSessionId = res.session_id;
    await conn.setRemoteDescription({ type: "answer", sdp: res.answer });
    for (const candidate of res.candidates) {
      try {
        await conn.addIceCandidate(candidate as any);
      } catch {
        /* 单条候选失败忽略 */
      }
    }
    const got = await waitWebRtcFirstFrame(video);
    if (!got || !canPlay.value) {
      webrtcFailed = true;
      closePc();
      return;
    }
    mode.value = "webrtc";
    videoReady.value = true;
    stopSnapshotPoll();
    destroyHls();
    reconnectAttempts = 0;
    authRetryUsed = false;
    cancelReconnect();
  } catch {
    webrtcFailed = true;
    closePc();
  }
}

/**
 * MJPEG 兜底(对齐 HA computeMJPEGStreamUrl):仅编解码类 fatal 触发,
 * img 标签用媒体票据(typ=media,1h)鉴权——img 无法携带 CSRF 头。
 */
async function startMjpeg(): Promise<void> {
  closePc();
  destroyHls();
  if (!canPlay.value) return;
  loading.value = true;
  try {
    const ticket = await fetchMediaTicket();
    if (!canPlay.value) return;
    mjpegUrl.value = cameraMjpegUrl(entityId.value, ticket);
    mode.value = "mjpeg";
    videoReady.value = true;
    stopSnapshotPoll();
  } catch {
    loading.value = false;
    error.value = true;
    videoReady.value = false;
    startSnapshotPoll();
    scheduleReconnect();
  }
}

function onMjpegError(): void {
  // MJPEG 兜底也失败(HA 断连/实体不支持快照流):回到退避重连状态机,快照继续顶着。
  if (mode.value !== "mjpeg") return;
  mjpegUrl.value = "";
  loading.value = false;
  error.value = true;
  videoReady.value = false;
  startSnapshotPoll();
  scheduleReconnect();
}

function onMjpegLoad(): void {
  if (mode.value !== "mjpeg") return;
  loading.value = false;
  reconnectAttempts = 0;
  authRetryUsed = false;
  cancelReconnect();
}

async function startPlayer(): Promise<void> {
  destroyPlayer();
  videoReady.value = false;
  startSnapshotPoll();
  if (!canPlay.value || !videoRef.value) return;
  mode.value = "hls";
  loading.value = true;
  // 能力查询:web_rtc 支持时后台升级(出帧即切换);失败不影响 HLS 主路径。
  void fetchCameraCapabilities(entityId.value)
    .then((caps) => {
      if (supportsWebRtcStream(caps.frontend_stream_types) && canUseWebRtcPlayer()) void startWebrtcUpgrade();
    })
    .catch(() => {
      /* 能力查询失败按仅 HLS 处理 */
    });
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
    // 统一走 media-ticket(?token=...):与 MJPEG/快照一致,服务端 rewriteM3u8 会把
    // query 透传到所有子 m3u8/分片,不依赖 cookie/CSRF 头,消除子清单 401 空转。
    const ticket = await fetchMediaTicket();
    if (!canPlay.value || !videoRef.value) {
      loading.value = false;
      return;
    }
    if (!ticket) {
      loading.value = false;
      error.value = true;
      scheduleReconnect();
      return;
    }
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
        // 对齐 HA:仅编解码类 fatal(浏览器解不了该编码,如无 HEVC 解码)降级 MJPEG 兜底;
        // 网络类 fatal 仍走退避重连(配合 20s 首拉超时),避免把瞬时断流永久降级成图片流。
        if (data?.type === Hls.ErrorTypes?.MEDIA_ERROR) {
          destroyPlayer();
          void startMjpeg();
          return;
        }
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
    instance.loadSource(cameraStreamUrl(entityId.value, ticket));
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
  closePc();
  mjpegUrl.value = "";
  mode.value = "hls";
  videoReady.value = false;
  snapshotBust = 0;
  error.value = false;
  retryKey.value += 1;
}

function toggleMute(): void {
  muted.value = !muted.value;
  if (videoRef.value) videoRef.value.muted = muted.value;
  if (webrtcVideoRef.value) webrtcVideoRef.value.muted = muted.value;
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

function onVideoMeta(e?: Event): void {
  const v = ((e?.target as HTMLVideoElement | undefined) || videoRef.value) as HTMLVideoElement | null;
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
      clearSnapshot();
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
  clearSnapshot();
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
  clearSnapshot();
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
.haos-camera__snapshot {
  position: absolute;
  inset: 0;
  z-index: 1;
}
/* 快照↔实时流交错淡入淡出(对齐用户偏好的丝滑过渡) */
.haos-camera-fade-enter-active,
.haos-camera-fade-leave-active {
  transition: opacity 0.35s ease;
}
.haos-camera-fade-enter-from,
.haos-camera-fade-leave-to {
  opacity: 0;
}
/* 左上角连接状态角标:连接中(转圈+文字) / 实时(绿色实心圆点+文字) */
.haos-camera__live {
  position: absolute;
  top: 8px;
  left: 8px;
  z-index: 3;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border-radius: var(--fnos-radius-sm, 6px);
  background: var(--mf-scrim);
  color: var(--mf-on-media);
  font-size: 11px;
  line-height: 1.1;
}
.haos-camera__live-dot {
  flex: 0 0 auto;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--fnos-green);
}
.haos-camera__live-retry {
  margin-left: 2px;
  padding: 2px 6px;
  border: 0;
  border-radius: var(--fnos-radius-sm, 6px);
  background: color-mix(in srgb, var(--mf-on-media) 18%, transparent);
  color: var(--mf-on-media);
  font-size: 11px;
  line-height: 1.1;
  cursor: pointer;
}
.haos-camera__bar {
  position: absolute;
  z-index: 2;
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
  z-index: 3;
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
