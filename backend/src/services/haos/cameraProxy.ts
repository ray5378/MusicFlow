// ==================== HAOS 摄像头 HLS/MJPEG/快照 代理 ====================
// 支持两类实时流 + 单帧快照(不做录像/PTZ):
//   1. HLS:通过 HA WebSocket `camera.stream (format=hls, return_response=true)` 取流地址;
//      只允许代理 HA 同源、路径以 `/api/hls/` 开头的资源(防 SSRF / 越权代理);
//      前端统一请求 `<代理前缀>/hls/master.m3u8`(映射到真实流地址),m3u8 内的
//      相对/绝对 URI(含 `URI="..."` 属性)重写为 `<代理前缀>/hls/<path under /api/hls/>`;
//   2. MJPEG:`/api/camera_proxy_stream/<entity>` 原样透传(浏览器编解码兜底,
//      对齐 HA 前端 computeMJPEGStreamUrl);
//   3. 单帧快照:`/api/camera_proxy/<entity>` 代理(对齐 HA 前端 hui-image.ts
//      的 UPDATE_INTERVAL = 10000 定时快照),用于 HLS 冷流未就绪/起流失败时的占位画面。
//   分片流式转发,带 `Cache-Control: no-store`;HLS 上游 404/410 清缓存重取一次;
//   同一实体 60 秒无访问清掉流地址缓存;不持久化任何录像。
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import type { Readable } from "node:stream";
import { createLogger } from "../../utils/logger.js";
import type { HaosConfig } from "./types.js";

const log = createLogger("HAOS");

export const CAMERA_STREAM_CACHE_TTL_MS = 30_000;
export const CAMERA_IDLE_TIMEOUT_MS = 60_000;
/** 快照短缓存(防多端同时打开重复触发 HA 抓帧;对齐 HA 前端 10s 轮询节奏) */
export const CAMERA_SNAPSHOT_CACHE_TTL_MS = 3_000;
const MAX_M3U8_BYTES = 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;

export class HaosCameraNoStreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HaosCameraNoStreamError";
  }
}

export interface UpstreamResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  stream: Readable;
}

export interface CameraProxyResult {
  status: number;
  headers: Record<string, string>;
  body: Buffer | Readable;
}

interface StreamInfo {
  streamUrl: URL;
  fetchedAt: number;
  lastAccess: number;
}

export interface HaosCameraProxyOptions {
  getStreamUrl: (entityId: string) => Promise<string>;
  getConfig: () => HaosConfig;
  cacheTtlMs?: number;
  idleMs?: number;
  /** 测试可注入自定义 HTTP 请求实现;默认走 node http/https。 */
  requestImpl?: (url: URL, headers: Record<string, string>, allowSelfSigned: boolean) => Promise<UpstreamResponse>;
}

/** 按 HA 同源 + `/api/hls/` 前缀白名单解析并校验流地址。 */
export function resolveStreamUrl(raw: string, cfg: HaosConfig): URL {
  if (!cfg.url) throw new HaosCameraNoStreamError("HA 未配置");
  let base: URL;
  try { base = new URL(cfg.url); } catch { throw new HaosCameraNoStreamError("HA 地址非法"); }
  let resolved: URL;
  try {
    resolved = new URL(raw, base.href.endsWith("/") ? base.href : base.href + "/");
  } catch {
    throw new HaosCameraNoStreamError("摄像头流地址非法");
  }
  if (resolved.origin !== base.origin) throw new HaosCameraNoStreamError("摄像头流地址不在 HA 同源下,已拒绝代理");
  if (!resolved.pathname.startsWith("/api/hls/")) throw new HaosCameraNoStreamError("摄像头流地址不在 HA HLS 路径下,已拒绝代理");
  return resolved;
}

/** 校验代理相对路径(允许字母数字/._-/ 且不含 ..)。 */
export function isSafeHlsRelPath(rel: string): boolean {
  if (!rel) return false;
  if (rel.length > 512) return false;
  if (rel.startsWith("/") || rel.includes("\\") || rel.includes("..") || rel.includes("//")) return false;
  return /^[A-Za-z0-9._\-/]+$/.test(rel);
}

/**
 * 把 m3u8 文本中的 URI 重写为代理前缀下的路径(保留 query)。
 * currentRel 为当前正在代理的播放列表相对路径(如 `master.m3u8` / `v1/playlist.m3u8`):
 * 传入时按「当前代理 URL 的相对目录」生成相对引用(子列表/分片落在同级或子目录),
 * 保证浏览器解析后的地址仍是 `<实体 hls 前缀>/<rel>`;不传时退化为 `proxyPrefix + rel`(单测用)。
 */
export function rewriteM3u8(
  text: string,
  upstreamUrl: URL,
  proxyPrefix: string,
  currentRel = "",
  proxySearch = "",
): string {
  const origin = upstreamUrl.origin;
  const baseDir = currentRel ? path.posix.dirname(currentRel) : "";
  const fromDir = !currentRel || baseDir === "." || baseDir === "" ? "/" : "/" + baseDir;
  // Web 端用 media-ticket(?token=...)鉴权:子清单/分片必须原样带上 MF 的 query,
  // 否则浏览器 hls.js 请求子 m3u8 时 scheme=none 恒 401 并反复重试(空转);
  // 同时不透传 HA 自身的签名 query(例:resolved.search),MF 代理统一用 Bearer 取上游。
  const suffix = proxySearch || "";
  const toProxy = (uri: string): string => {
    const trimmed = uri.trim();
    if (!trimmed || trimmed.startsWith("data:") || trimmed.startsWith("skd:")) return uri;
    let resolved: URL;
    try { resolved = new URL(trimmed, upstreamUrl); } catch { return uri; }
    if (resolved.origin !== origin) return uri;
    if (!resolved.pathname.startsWith("/api/hls/")) return uri;
    const rel = resolved.pathname.slice("/api/hls/".length);
    if (!rel || rel.includes("..")) return uri;
    if (currentRel) {
      const ref = path.posix.relative(fromDir, "/" + rel);
      return `${ref || rel}${suffix || resolved.search || ""}`;
    }
    const prefix = proxyPrefix.endsWith("/") ? proxyPrefix : proxyPrefix + "/";
    return `${prefix}${rel}${suffix || resolved.search || ""}`;
  };
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        // 标签内的 URI="..." 属性(EXT-X-KEY / EXT-X-MAP / EXT-X-MEDIA 等)
        return line.replace(/URI="([^"]*)"/g, (_m, uri: string) => `URI="${toProxy(uri)}"`);
      }
      return toProxy(trimmed);
    })
    .join("\n");
}

function defaultRequest(url: URL, headers: Record<string, string>, allowSelfSigned: boolean): Promise<UpstreamResponse> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === "https:" ? https : http;
    const req = mod.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: url.pathname + url.search,
        method: "GET",
        headers,
        ...(url.protocol === "https:" ? { rejectUnauthorized: !allowSelfSigned } : {}),
      },
      (res) => resolve({ status: res.statusCode || 0, headers: res.headers, stream: res }),
    );
    req.on("error", (err) => reject(err));
    req.setTimeout(15_000, () => {
      req.destroy(new Error("请求 HA 摄像头流超时"));
    });
    req.end();
  });
}

function collectStream(stream: Readable, limit: number, label = "m3u8"): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    let onData: (c: Buffer) => void;
    let onEnd: () => void;
    let onError: (e: Error) => void;
    let onClose: () => void;
    // 单次结算并摘除全部监听:正常 end 先于 close,异常断流时 close 可能先于 end/error。
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
      stream.removeListener("close", onClose);
      settle();
    };
    onData = (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        stream.destroy();
        finish(() => reject(new HaosCameraNoStreamError(`${label} 文件过大`)));
        return;
      }
      chunks.push(c);
    };
    onEnd = () => finish(() => resolve(Buffer.concat(chunks)));
    onError = (e: Error) => finish(() => reject(e));
    onClose = () => {
      stream.destroy();
      // 防止上游在响应头之后异常断开时 Promise 永不 settle(致 snapshotInflight 滞留)。
      finish(() => reject(new HaosCameraNoStreamError(`${label} 流意外中断`)));
    };
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
    stream.on("close", onClose);
  });
}

interface SnapshotEntry {
  body: Buffer;
  contentType: string;
  fetchedAt: number;
}

export class HaosCameraProxy {
  private streams = new Map<string, StreamInfo>();
  private snapshots = new Map<string, SnapshotEntry>();
  private snapshotInflight = new Map<string, Promise<CameraProxyResult>>();
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private cacheTtlMs: number;
  private idleMs: number;
  private requestImpl: NonNullable<HaosCameraProxyOptions["requestImpl"]>;

  constructor(private opts: HaosCameraProxyOptions) {
    this.cacheTtlMs = opts.cacheTtlMs ?? CAMERA_STREAM_CACHE_TTL_MS;
    this.idleMs = opts.idleMs ?? CAMERA_IDLE_TIMEOUT_MS;
    this.requestImpl = opts.requestImpl ?? defaultRequest;
    this.cleanupTimer = setInterval(() => this.pruneIdle(), Math.max(1000, Math.floor(this.idleMs / 2)));
    this.cleanupTimer.unref?.();
  }

  dispose(): void {
    if (this.cleanupTimer) { clearInterval(this.cleanupTimer); this.cleanupTimer = null; }
    this.streams.clear();
    this.snapshots.clear();
    this.snapshotInflight.clear();
  }

  /** 清掉某实体的流地址缓存(外部强制刷新/测试用)。 */
  clearEntity(entityId: string): void {
    this.streams.delete(entityId);
  }

  private pruneIdle(): void {
    const now = Date.now();
    for (const [entityId, info] of this.streams) {
      if (now - info.lastAccess > this.idleMs) this.streams.delete(entityId);
    }
    for (const [entityId, snap] of this.snapshots) {
      if (now - snap.fetchedAt > this.idleMs) this.snapshots.delete(entityId);
    }
  }

  private async getStreamInfo(entityId: string, force: boolean): Promise<StreamInfo> {
    const now = Date.now();
    const cached = this.streams.get(entityId);
    if (!force && cached && now - cached.fetchedAt < this.cacheTtlMs && now - cached.lastAccess <= this.idleMs) {
      cached.lastAccess = now;
      return cached;
    }
    if (force) this.streams.delete(entityId);
    const cfg = this.opts.getConfig();
    let raw: string;
    try {
      raw = await this.opts.getStreamUrl(entityId);
    } catch (e: any) {
      if (e?.name === "HaosCameraNoStreamError") throw e;
      if (e?.code === "HAOS_HA_UNAVAILABLE") throw new HaosCameraNoStreamError("HA 未连接,无法获取摄像头实时流");
      throw new HaosCameraNoStreamError(e?.message || "该摄像头不支持实时流");
    }
    const streamUrl = resolveStreamUrl(raw, cfg);
    const info: StreamInfo = { streamUrl, fetchedAt: now, lastAccess: now };
    this.streams.set(entityId, info);
    return info;
  }

  /**
   * 代理一次 HLS 请求。rel 为 `master.m3u8` 或 `/api/hls/` 下的相对路径;
   * search 为原始 query(如 `?token=...`,原样拼回上游)。
   */
  async proxy(entityId: string, rel: string, search = ""): Promise<CameraProxyResult> {
    if (rel !== "master.m3u8" && !isSafeHlsRelPath(rel)) {
      throw new HaosCameraNoStreamError("非法的 HLS 路径");
    }
    const cfg = this.opts.getConfig();
    if (!cfg.url) throw new HaosCameraNoStreamError("HA 未配置");
    let origin: string;
    try { origin = new URL(cfg.url).origin; } catch { throw new HaosCameraNoStreamError("HA 地址非法"); }

    for (let attempt = 0; attempt < 2; attempt++) {
      const info = await this.getStreamInfo(entityId, attempt === 1);
      const target = rel === "master.m3u8"
        ? new URL(info.streamUrl.href)
        : new URL(`/api/hls/${rel}${search || ""}`, origin);
      if (!target.pathname.startsWith("/api/hls/")) throw new HaosCameraNoStreamError("摄像头流地址不在 HA HLS 路径下,已拒绝代理");

      let upstream: UpstreamResponse;
      try {
        upstream = await this.requestImpl(
          target,
          { Authorization: `Bearer ${cfg.token}`, Accept: "*/*", "User-Agent": "MusicFlow-HAOS" },
          cfg.allowSelfSigned,
        );
      } catch (e: any) {
        throw new HaosCameraNoStreamError(`取流失败: ${e?.message || e}`);
      }

      // 上游 404/410:清缓存重取一次流地址(HA 每次开流地址会变化)。
      if ((upstream.status === 404 || upstream.status === 410) && attempt === 0) {
        upstream.stream.resume();
        this.streams.delete(entityId);
        continue;
      }

      if (upstream.status < 200 || upstream.status >= 300) {
        upstream.stream.resume();
        if (rel === "master.m3u8") {
          throw new HaosCameraNoStreamError(`摄像头取流失败(HA 返回 HTTP ${upstream.status})`);
        }
        // 非 m3u8 资源:透传上游状态码。
        return { status: upstream.status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }, body: Buffer.from("") };
      }

      const contentType = String(upstream.headers["content-type"] || "");
      const isM3u8 = rel === "master.m3u8" || target.pathname.endsWith(".m3u8") || /mpegurl/i.test(contentType);
      if (isM3u8) {
        const raw = await collectStream(upstream.stream, MAX_M3U8_BYTES);
        // HA 的 HLS 播放列表可能带 Content-Encoding: gzip(即使请求 identity),先解压再重写。
        const enc = String(upstream.headers["content-encoding"] || "").toLowerCase().trim();
        let buf = raw;
        if (enc && enc !== "identity") {
          try {
            const limit = { maxOutputLength: MAX_M3U8_BYTES * 2 };
            if (enc === "gzip" || enc === "x-gzip") buf = gunzipSync(raw, limit);
            else if (enc === "deflate") buf = inflateSync(raw, limit);
            else if (enc === "br") buf = brotliDecompressSync(raw, limit);
            else throw new Error(`不支持的编码 ${enc}`);
          } catch (e: any) {
            throw new HaosCameraNoStreamError(`解析 m3u8 失败: ${e?.message || e}`);
          }
        }
        const text = buf.toString("utf8");
        // 按当前代理 URL(`<实体 hls 前缀>/<rel>`)相对重写子列表/分片 URI,
        // 并把 MF 原始 query(media-ticket)透传到所有子 URI,避免 hls.js 401 空转。
        const rewritten = rewriteM3u8(text, target, "hls/", rel, search);
        return {
          status: 200,
          headers: { "content-type": "application/vnd.apple.mpegurl", "cache-control": "no-store" },
          body: Buffer.from(rewritten, "utf8"),
        };
      }
      return {
        status: upstream.status,
        headers: {
          "content-type": contentType || "application/octet-stream",
          "cache-control": "no-store",
        },
        body: upstream.stream,
      };
    }
    throw new HaosCameraNoStreamError("摄像头取流失败");
  }

  /**
   * 代理 HA MJPEG 连续快照流(multipart/x-mixed-replace 原样透传):
   * 对齐 HA 前端 computeMJPEGStreamUrl 的兜底路径(HA frontend src/data/camera.ts,
   * `/api/camera_proxy_stream/<entity>?token=`,此处改用服务端 HA 令牌走 Bearer):
   * 浏览器不支持流编解码(如无 HEVC 解码)时,任何浏览器都能显示的画质兜底。
   * 不缓存、不落盘;断流由客户端重试逻辑负责。
   */
  async proxyMjpeg(entityId: string): Promise<CameraProxyResult> {
    const cfg = this.opts.getConfig();
    if (!cfg.url) throw new HaosCameraNoStreamError("HA 未配置");
    let origin: string;
    try { origin = new URL(cfg.url).origin; } catch { throw new HaosCameraNoStreamError("HA 地址非法"); }
    const target = new URL(`/api/camera_proxy_stream/${encodeURIComponent(entityId)}`, origin);
    let upstream: UpstreamResponse;
    try {
      upstream = await this.requestImpl(
        target,
        { Authorization: `Bearer ${cfg.token}`, Accept: "*/*", "User-Agent": "MusicFlow-HAOS" },
        cfg.allowSelfSigned,
      );
    } catch (e: any) {
      throw new HaosCameraNoStreamError(`取 MJPEG 流失败: ${e?.message || e}`);
    }
    if (upstream.status < 200 || upstream.status >= 300) {
      upstream.stream.resume();
      throw new HaosCameraNoStreamError(`摄像头 MJPEG 取流失败(HA 返回 HTTP ${upstream.status})`);
    }
    return {
      status: upstream.status,
      headers: {
        "content-type": String(upstream.headers["content-type"] || "multipart/x-mixed-replace; boundary=frame"),
        "cache-control": "no-store",
      },
      body: upstream.stream,
    };
  }

  /**
   * 代理 HA 单帧快照(`/api/camera_proxy/<entity>`):对齐 HA 前端
   * `hui-image.ts` 的 `UPDATE_INTERVAL = 10000` 定时快照路径。
   * 用于 HLS 冷流未就绪或起流失败时的占位画面(实测 0.4–2.4s,远快于
   * HA FFmpeg 冷启 HLS 的 ~7.5s);同一实体短缓存 + 单飞去重,避免多端重复抓帧。
   */
  async proxySnapshot(entityId: string): Promise<CameraProxyResult> {
    const cfg = this.opts.getConfig();
    if (!cfg.url) throw new HaosCameraNoStreamError("HA 未配置");
    let origin: string;
    try { origin = new URL(cfg.url).origin; } catch { throw new HaosCameraNoStreamError("HA 地址非法"); }
    const cached = this.snapshots.get(entityId);
    if (cached && Date.now() - cached.fetchedAt < CAMERA_SNAPSHOT_CACHE_TTL_MS) {
      return {
        status: 200,
        headers: { "content-type": cached.contentType, "cache-control": "no-store" },
        body: cached.body,
      };
    }
    const inflight = this.snapshotInflight.get(entityId);
    if (inflight) return inflight;
    const target = new URL(`/api/camera_proxy/${encodeURIComponent(entityId)}`, origin);
    const task = (async (): Promise<CameraProxyResult> => {
      let upstream: UpstreamResponse;
      try {
        upstream = await this.requestImpl(
          target,
          { Authorization: `Bearer ${cfg.token}`, Accept: "image/jpeg,image/*", "User-Agent": "MusicFlow-HAOS" },
          cfg.allowSelfSigned,
        );
      } catch (e: any) {
        throw new HaosCameraNoStreamError(`取摄像头快照失败: ${e?.message || e}`);
      }
      const body = await collectStream(upstream.stream, MAX_SNAPSHOT_BYTES, "快照");
      if (upstream.status < 200 || upstream.status >= 300) {
        throw new HaosCameraNoStreamError(`摄像头快照失败(HA 返回 HTTP ${upstream.status})`);
      }
      const contentType = String(upstream.headers["content-type"] || "image/jpeg");
      this.snapshots.set(entityId, { body, contentType, fetchedAt: Date.now() });
      return {
        status: upstream.status,
        headers: { "content-type": contentType, "cache-control": "no-store" },
        body,
      };
    })();
    this.snapshotInflight.set(entityId, task);
    try {
      return await task;
    } finally {
      this.snapshotInflight.delete(entityId);
    }
  }
}

export { log as cameraProxyLog };
