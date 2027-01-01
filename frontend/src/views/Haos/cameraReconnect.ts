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
