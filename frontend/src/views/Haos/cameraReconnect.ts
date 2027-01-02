/** 摄像头 HLS 重连退避档位（毫秒）：3/6/12/24/30s，与 Flutter 端同构。 */
export const CAMERA_RECONNECT_BACKOFF_MS = [3000, 6000, 12000, 24000, 30000];

/** [attempt] 从 0 开始；[jitter] 限定 ±0.2，用于多卡错峰。 */
export function cameraReconnectDelayMs(attempt: number, jitter = 0): number {
  const idx = attempt < 0 ? 0 : Math.min(attempt, CAMERA_RECONNECT_BACKOFF_MS.length - 1);
  const clamped = Math.max(-0.2, Math.min(0.2, jitter));
  return Math.round(CAMERA_RECONNECT_BACKOFF_MS[idx] * (1 + clamped));
}

/** 识别 hls.js 鉴权失效错误（401），用于立即刷令牌重试而非等待退避。 */
export function isCameraAuthError(data: any): boolean {
  if (data?.response?.code === 401) return true;
  return /\b401\b|unauthorized/i.test(String(data?.details ?? ""));
}

/** 摄像头能力判定（对齐 HA frontend src/data/camera-streams.ts STREAM_TYPE_WEB_RTC）。 */
export function supportsWebRtcStream(frontendStreamTypes: string[] | null | undefined): boolean {
  return Array.isArray(frontendStreamTypes) && frontendStreamTypes.includes("web_rtc");
}

/** 浏览器侧 WebRTC 可用性（无 RTCPeerConnection 的环境直接走 HLS 主路径）。 */
export function canUseWebRtcPlayer(): boolean {
  return typeof RTCPeerConnection !== "undefined";
}

/**
 * WebRTC 升级首帧超时：PoC 实测 H.264 冷流首帧 856ms（信令 answer 88~238ms），
 * 12s 仍无帧即视为该路不可升级（如 HEVC 在 WebRTC 无解），静默留在 HLS。
 */
export const CAMERA_WEBRTC_FIRST_FRAME_TIMEOUT_MS = 12_000;

/**
 * 快照轮询间隔:对齐 HA 前端 `hui-image.ts` 的 `UPDATE_INTERVAL = 10000`。
 * HLS 冷流未就绪或起流失败时每 10s 拉一次单帧快照顶上,首帧到达即停。
 */
export const CAMERA_SNAPSHOT_INTERVAL_MS = 10_000;
