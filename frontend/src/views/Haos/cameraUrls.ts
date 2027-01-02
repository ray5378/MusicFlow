// HAOS 摄像头代理 URL 构造(纯函数,不依赖 axios/浏览器环境,便于单测)。
const CAMERA_BASE = "/rest/api/v1/haos";

/**
 * 摄像头 HLS 代理入口(同源)。
 * 与 MJPEG/快照统一走 media-ticket(?token=...):服务端 rewriteM3u8 会把该 query 透传到
 * 所有子 m3u8 与分片 URI,避免 hls.js 子清单请求丢凭据导致 scheme=none 401 空转。
 */
export function cameraStreamUrl(entityId: string, mediaTicket = ""): string {
  const base = `${CAMERA_BASE}/camera/${encodeURIComponent(entityId)}/hls/master.m3u8`;
  return mediaTicket ? `${base}?token=${encodeURIComponent(mediaTicket)}` : base;
}

/**
 * 摄像头 MJPEG 兜底流(对齐 HA 前端 computeMJPEGStreamUrl 的兜底路径):
 * 浏览器不支持流编解码(如无 HEVC 解码)时任何浏览器都能显示的画质兜底。
 * token 走媒体票据,img 标签无法携带 X-MF-Requested-With 头。
 */
export function cameraMjpegUrl(entityId: string, mediaTicket: string): string {
  return `${CAMERA_BASE}/camera/${encodeURIComponent(entityId)}/mjpeg?token=${encodeURIComponent(mediaTicket)}`;
}

/**
 * 摄像头单帧快照(对齐 HA 前端 hui-image.ts 的 UPDATE_INTERVAL = 10000 定时快照):
 * HLS 冷流未就绪/起流失败时的占位画面;token 走媒体票据,img 标签无法携带 CSRF 头。
 * bust 用于 10s 轮询时强制浏览器重新取图。
 */
export function cameraSnapshotUrl(entityId: string, mediaTicket: string, bust = 0): string {
  const base = `${CAMERA_BASE}/camera/${encodeURIComponent(entityId)}/snapshot?token=${encodeURIComponent(mediaTicket)}`;
  return bust ? `${base}&t=${bust}` : base;
}
