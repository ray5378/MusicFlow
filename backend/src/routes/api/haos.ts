// ==================== HAOS 内置智能家居控制台 REST 接口(按用户隔离) ====================
// 前缀 /rest/api/v1/haos(由 index.ts 的 /rest/api 鉴权中间件 + apiRoutes 挂载):
//   GET    /v1/haos/status                        当前用户连接状态
//   PUT    /v1/haos/config                        保存当前用户 HA 地址/令牌/自签开关
//   DELETE /v1/haos/config                        清空当前用户 HA 配置并断开
//   GET    /v1/haos/dashboard                     读取当前用户仪表板
//   PUT    /v1/haos/dashboard                     保存当前用户仪表板(乐观锁)
//   POST   /v1/haos/entities/:entity_id/actions   用当前用户令牌调用 HA 服务
//   GET    /v1/haos/camera/:entity_id/hls/*       当前用户的摄像头 HLS 代理
//   GET    /v1/haos/camera/:entity_id/capabilities 摄像头能力(支持 hls/web_rtc 声明)
//   POST   /v1/haos/camera/:entity_id/webrtc/offer    WebRTC 协商(offer→answer+候选)
//   POST   /v1/haos/camera/:entity_id/webrtc/candidate WebRTC 候选 trickle 中继
//   GET    /v1/haos/camera/:entity_id/webrtc/client-config WebRTC 客户端配置(ICE 服务器)
//   GET    /v1/haos/camera/:entity_id/mjpeg       摄像头 MJPEG 兜底流代理
//   POST   /v1/haos/reconnect                     重连当前用户会话
import type { Hono } from "hono";
import { Readable } from "node:stream";
import { BusinessErrorCode, apiError, apiErrorStatus } from "../../utils/errors.js";
import { createLogger } from "../../utils/logger.js";
import {
  HaosDashboardConflictError,
  HaosDashboardValidationError,
  getHaosDashboard,
  saveHaosDashboard,
} from "../../services/haos/dashboard.js";
import {
  HaosActionError,
  resolveEntityAction,
} from "../../services/haos/actions.js";
import { clearUserHaosConfig, validateHaosUserConfigInput, writeUserHaosConfig } from "../../services/haos/config.js";
import {
  HaosSessionLimitError,
  acquireHaosSession,
  getOrCreateHaosSession,
  haosStatusOf,
  refreshHaosSession,
  releaseHaosSession,
  type HaosSession,
} from "../../services/haos/session.js";
import { HaosCameraNoStreamError } from "../../services/haos/cameraProxy.js";
import { isHaosEnabled } from "../../services/haos/enabled.js";

const log = createLogger("HAOS");

function userIdOf(c: any): string {
  return String(c.get?.("user")?.id ?? "");
}

function sessionFor(c: any): { session: HaosSession } | { error: Response } {
  const userId = userIdOf(c);
  if (!userId) return { error: c.json(apiError(BusinessErrorCode.UNAUTHORIZED, "未登录"), 401) };
  try {
    return { session: getOrCreateHaosSession(userId) };
  } catch (e: any) {
    if (e instanceof HaosSessionLimitError) {
      return { error: c.json(apiError(BusinessErrorCode.HAOS_HA_UNAVAILABLE, e.message), apiErrorStatus(BusinessErrorCode.HAOS_HA_UNAVAILABLE)) };
    }
    throw e;
  }
}

/**
 * 透传上游摄像头可读流(HLS 分片 / MJPEG 长流)。
 * 客户端提前断开(@hono/node-server 会把 outgoing close 映射为 req.signal abort),
 * 或上游自身 close/error 时,都销毁上游 Node Readable 并摘除监听,避免 socket 悬挂。
 *
 * 不用 Node 22 的 `Readable.toWeb(body)`:该适配器在 Web stream cancel 后,上游
 * IncomingMessage 已排队的 data 事件仍会调用已关闭 controller 的 enqueue,抛
 * `ERR_INVALID_STATE: Controller is already closed` 未捕获异常直接终止 Node 进程
 * (240 实测 Web HAOS 摄像头反复起停触发 16 次崩溃重启)。此处自管 settled 状态位
 * 与 try/catch enqueue,并做背压 pause/resume,彻底消除该竞态。
 */
export function haosStreamResponse(
  c: any,
  body: Readable,
  status: number,
  headers: Record<string, string>,
): Response {
  const signal: AbortSignal | undefined = c?.req?.raw?.signal;
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let settled = false;

  const cleanup = () => {
    signal?.removeEventListener?.("abort", onAbort);
    body.off("data", onData);
    body.off("end", onEnd);
    body.off("error", onError);
    body.off("close", onClose);
    if (!body.destroyed) body.destroy();
  };
  const settleClose = () => {
    if (settled) return;
    settled = true;
    try { controller?.close(); } catch { /* Web stream 已关闭 */ }
    cleanup();
  };
  const onAbort = () => settleClose();
  const onData = (chunk: Buffer | string) => {
    if (settled) return;
    try {
      controller?.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : new Uint8Array(chunk));
      if (controller && controller.desiredSize !== null && controller.desiredSize <= 0) body.pause();
    } catch {
      settled = true;
      cleanup();
    }
  };
  const onEnd = () => settleClose();
  const onError = (e: Error) => {
    if (settled) return;
    settled = true;
    try { controller?.error(e); } catch { /* Web stream 已关闭 */ }
    cleanup();
  };
  const onClose = () => {
    if (settled) return;
    settled = true;
    // 上游未发 end 就 close:向 Web 侧报错,避免客户端永久悬挂
    try { controller?.error(new Error("HAOS 摄像头上游流意外关闭")); } catch { /* Web stream 已关闭 */ }
    cleanup();
  };

  const webStream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      controller = ctrl;
      body.on("data", onData);
      body.on("end", onEnd);
      body.on("error", onError);
      body.on("close", onClose);
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
    },
    pull() {
      if (!settled) body.resume();
    },
    cancel() {
      onAbort();
    },
  });
  return new Response(webStream, { status, headers });
}

export function registerHaos(app: Hono): void {
  // 全局管理开关(插件管理 → HAOS → 配置「启用 HAOS 智能家居控制台」,默认关闭):
  // 关闭时所有 HAOS 接口一律 403 HAOS_DISABLED(导航入口也已由 /v1/nav 隐藏)。
  // 必须注册在所有 /v1/haos/* 路由之前才生效。
  app.use("/v1/haos/*", async (c, next) => {
    if (!isHaosEnabled()) {
      return c.json(apiError(BusinessErrorCode.HAOS_DISABLED, "HAOS 智能家居控制台已被管理员停用"), 403);
    }
    await next();
  });

  // ---- 当前用户连接状态 ----
  app.get("/v1/haos/status", (c) => {
    const r = sessionFor(c);
    if ("error" in r) return r.error;
    return c.json({ success: true, ...haosStatusOf(r.session) });
  });

  // ---- 当前用户 HA 连接设置(令牌只写不回显) ----
  app.put("/v1/haos/config", async (c) => {
    const userId = userIdOf(c);
    if (!userId) return c.json(apiError(BusinessErrorCode.UNAUTHORIZED, "未登录"), 401);
    let body: any;
    try { body = await c.req.json(); } catch {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "请求体必须是合法 JSON"), 400);
    }
    const checked = validateHaosUserConfigInput(body);
    if (!checked.ok) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, checked.error), 400);
    try {
      writeUserHaosConfig(userId, checked.value);
      const session = refreshHaosSession(userId);
      return c.json({ success: true, ...haosStatusOf(session) });
    } catch (e: any) {
      log.warn(`保存 HAOS 用户配置失败: ${e?.message || e}`);
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, e?.message || "保存失败"), 400);
    }
  });

  app.delete("/v1/haos/config", (c) => {
    const userId = userIdOf(c);
    if (!userId) return c.json(apiError(BusinessErrorCode.UNAUTHORIZED, "未登录"), 401);
    clearUserHaosConfig(userId);
    const session = refreshHaosSession(userId);
    return c.json({ success: true, ...haosStatusOf(session) });
  });

  // ---- 当前用户仪表板读取/保存 ----
  app.get("/v1/haos/dashboard", (c) => {
    const userId = userIdOf(c);
    if (!userId) return c.json(apiError(BusinessErrorCode.UNAUTHORIZED, "未登录"), 401);
    try {
      const { version, dashboard } = getHaosDashboard(userId);
      return c.json({ success: true, version, dashboard });
    } catch (e: any) {
      log.error(`读取仪表板失败: ${e?.message || e}`);
      return c.json(apiError(BusinessErrorCode.INTERNAL, "errors.internal"), 500);
    }
  });

  app.put("/v1/haos/dashboard", async (c) => {
    const userId = userIdOf(c);
    if (!userId) return c.json(apiError(BusinessErrorCode.UNAUTHORIZED, "未登录"), 401);
    let body: any;
    try { body = await c.req.json(); } catch {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "请求体必须是合法 JSON"), 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "请求体必须是对象"), 400);
    }
    try {
      const version = saveHaosDashboard(userId, body.baseVersion, body.dashboard, userId);
      return c.json({ success: true, version });
    } catch (e: any) {
      if (e instanceof HaosDashboardValidationError) {
        return c.json(apiError(BusinessErrorCode.INVALID_PARAM, e.message), 400);
      }
      if (e instanceof HaosDashboardConflictError) {
        return c.json(
          {
            ...apiError(BusinessErrorCode.HAOS_DASHBOARD_CONFLICT, "仪表板已在其他窗口修改，请刷新后再编辑"),
            currentVersion: e.currentVersion,
          },
          409,
        );
      }
      log.error(`保存仪表板失败: ${e?.message || e}`);
      return c.json(apiError(BusinessErrorCode.INTERNAL, "errors.internal"), 500);
    }
  });

  // ---- 实体动作(白名单映射 → 当前用户的 HA 服务) ----
  app.post("/v1/haos/entities/:entity_id/actions", async (c) => {
    const r = sessionFor(c);
    if ("error" in r) return r.error;
    const session = r.session;
    acquireHaosSession(session);
    try {
      const entityId = c.req.param("entity_id") ?? "";
      let body: any;
      try { body = await c.req.json(); } catch {
        return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "请求体必须是合法 JSON"), 400);
      }
      const action = typeof body?.action === "string" ? body.action : "";
      const value = body?.value;
      const status = haosStatusOf(session);
      if (!status.configured || !status.connected) {
        return c.json(apiError(BusinessErrorCode.HAOS_HA_UNAVAILABLE, "HA 未连接，请先在「HA 连接设置」中填写地址与令牌"), apiErrorStatus(BusinessErrorCode.HAOS_HA_UNAVAILABLE));
      }
      const entity = session.store.getHaosEntity(entityId);
      if (!entity) {
        return c.json(apiError(BusinessErrorCode.HAOS_ACTION_UNSUPPORTED, `实体不存在或尚未同步: ${entityId}`), 400);
      }
      let resolved;
      try {
        resolved = resolveEntityAction(entity, action, value, session.store.getHaosServices());
      } catch (e: any) {
        if (e instanceof HaosActionError) {
          return c.json(apiError(BusinessErrorCode.HAOS_ACTION_UNSUPPORTED, e.message), 400);
        }
        throw e;
      }
      try {
        await session.client.callService(resolved.domain, resolved.service, resolved.data);
        return c.json({ success: true, ok: true });
      } catch (e: any) {
        if (e?.code === "HAOS_HA_UNAVAILABLE") {
          return c.json(apiError(BusinessErrorCode.HAOS_HA_UNAVAILABLE, "HA 未连接，请稍后重试"), apiErrorStatus(BusinessErrorCode.HAOS_HA_UNAVAILABLE));
        }
        log.warn(`调用 HA 服务失败 user=${session.userId} ${resolved.domain}.${resolved.service}: ${e?.message || e}`);
        return c.json(
          apiError(BusinessErrorCode.HAOS_HA_ERROR, `HA 执行失败: ${e?.message || "未知错误"}`),
          apiErrorStatus(BusinessErrorCode.HAOS_HA_ERROR),
        );
      }
    } finally {
      releaseHaosSession(session);
    }
  });

  // ---- 摄像头 HLS 代理(m3u8 / 分片,按用户令牌取流) ----
  app.get("/v1/haos/camera/:entity_id/hls/*", async (c) => {
    const r = sessionFor(c);
    if ("error" in r) return r.error;
    const session = r.session;
    const entityId = c.req.param("entity_id") ?? "";
    if (!/^camera\.[a-z0-9_]+$/.test(entityId)) {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "仅支持 camera 域的实体"), 400);
    }
    const proxy = session.cameraProxy;
    const fullPath = c.req.path;
    const marker = `/${entityId}/hls/`;
    const idx = fullPath.indexOf(marker);
    if (idx < 0) {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "非法的 HLS 请求路径"), 400);
    }
    let rel: string;
    try { rel = decodeURIComponent(fullPath.slice(idx + marker.length)); } catch { rel = fullPath.slice(idx + marker.length); }
    let search = "";
    try { search = new URL(c.req.url).search || ""; } catch { /* ignore */ }
    acquireHaosSession(session);
    try {
      const result = await proxy.proxy(entityId, rel, search);
      if (Buffer.isBuffer(result.body)) {
        return c.body(result.body as any, result.status as any, result.headers);
      }
      return haosStreamResponse(c, result.body, result.status, result.headers);
    } catch (e: any) {
      if (e instanceof HaosCameraNoStreamError) {
        return c.json(apiError(BusinessErrorCode.HAOS_CAMERA_NO_STREAM, e.message), 422);
      }
      log.warn(`摄像头 HLS 代理失败 user=${session.userId} ${entityId}/${rel}: ${e?.message || e}`);
      return c.json(apiError(BusinessErrorCode.HAOS_CAMERA_NO_STREAM, "摄像头实时流获取失败"), 422);
    } finally {
      releaseHaosSession(session);
    }
  });

  // ---- 摄像头能力(前端据此选流:web_rtc 优先、hls 次之,对齐 HA camera/capabilities) ----
  app.get("/v1/haos/camera/:entity_id/capabilities", async (c) => {
    const r = sessionFor(c);
    if ("error" in r) return r.error;
    const session = r.session;
    const entityId = c.req.param("entity_id") ?? "";
    if (!/^camera\.[a-z0-9_]+$/.test(entityId)) {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "仅支持 camera 域的实体"), 400);
    }
    acquireHaosSession(session);
    try {
      if (!session.client.isConnected()) {
        return c.json(apiError(BusinessErrorCode.HAOS_HA_UNAVAILABLE, "HA 未连接，请稍后重试"), apiErrorStatus(BusinessErrorCode.HAOS_HA_UNAVAILABLE));
      }
      const caps = await session.client.getCameraCapabilities(entityId);
      return c.json({ success: true, ...caps });
    } catch (e: any) {
      if (e?.code === "HAOS_HA_UNAVAILABLE") {
        return c.json(apiError(BusinessErrorCode.HAOS_HA_UNAVAILABLE, "HA 未连接，请稍后重试"), apiErrorStatus(BusinessErrorCode.HAOS_HA_UNAVAILABLE));
      }
      log.warn(`摄像头能力查询失败 user=${session.userId} ${entityId}: ${e?.message || e}`);
      return c.json(apiError(BusinessErrorCode.HAOS_HA_ERROR, "摄像头能力查询失败"), apiErrorStatus(BusinessErrorCode.HAOS_HA_ERROR));
    } finally {
      releaseHaosSession(session);
    }
  });

  // ---- WebRTC 协商中继(offer→answer+候选;信令经 MF,媒体走客户端↔HA 直连) ----
  app.post("/v1/haos/camera/:entity_id/webrtc/offer", async (c) => {
    const r = sessionFor(c);
    if ("error" in r) return r.error;
    const session = r.session;
    const entityId = c.req.param("entity_id") ?? "";
    if (!/^camera\.[a-z0-9_]+$/.test(entityId)) {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "仅支持 camera 域的实体"), 400);
    }
    let body: any;
    try { body = await c.req.json(); } catch {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "请求体必须是合法 JSON"), 400);
    }
    const offer = typeof body?.offer === "string" ? body.offer : "";
    if (!offer || !offer.includes("v=0")) {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "缺少合法的 WebRTC offer SDP"), 400);
    }
    acquireHaosSession(session);
    try {
      if (!session.client.isConnected()) {
        return c.json(apiError(BusinessErrorCode.HAOS_HA_UNAVAILABLE, "HA 未连接，请稍后重试"), apiErrorStatus(BusinessErrorCode.HAOS_HA_UNAVAILABLE));
      }
      const result = await session.client.webrtcOffer(entityId, offer);
      return c.json({ success: true, ...result });
    } catch (e: any) {
      if (e?.code === "HAOS_HA_UNAVAILABLE") {
        return c.json(apiError(BusinessErrorCode.HAOS_HA_UNAVAILABLE, "HA 未连接，请稍后重试"), apiErrorStatus(BusinessErrorCode.HAOS_HA_UNAVAILABLE));
      }
      log.warn(`WebRTC 协商失败 user=${session.userId} ${entityId}: ${e?.message || e}`);
      return c.json(apiError(BusinessErrorCode.HAOS_HA_ERROR, "WebRTC 协商失败"), apiErrorStatus(BusinessErrorCode.HAOS_HA_ERROR));
    } finally {
      releaseHaosSession(session);
    }
  });

  // ---- WebRTC 候选 trickle 中继 ----
  app.post("/v1/haos/camera/:entity_id/webrtc/candidate", async (c) => {
    const r = sessionFor(c);
    if ("error" in r) return r.error;
    const session = r.session;
    const entityId = c.req.param("entity_id") ?? "";
    if (!/^camera\.[a-z0-9_]+$/.test(entityId)) {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "仅支持 camera 域的实体"), 400);
    }
    let body: any;
    try { body = await c.req.json(); } catch {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "请求体必须是合法 JSON"), 400);
    }
    const sessionId = typeof body?.session_id === "string" ? body.session_id : "";
    if (!sessionId) {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "缺少 session_id"), 400);
    }
    acquireHaosSession(session);
    try {
      await session.client.sendWebRtcCandidate(entityId, sessionId, body?.candidate ?? null);
      return c.json({ success: true });
    } catch (e: any) {
      if (e?.code === "HAOS_HA_UNAVAILABLE") {
        return c.json(apiError(BusinessErrorCode.HAOS_HA_UNAVAILABLE, "HA 未连接，请稍后重试"), apiErrorStatus(BusinessErrorCode.HAOS_HA_UNAVAILABLE));
      }
      // 候选转发失败不打断播放:ICE 有本地候选兜底。
      log.warn(`WebRTC 候选转发失败 user=${session.userId} ${entityId}: ${e?.message || e}`);
      return c.json({ success: false });
    } finally {
      releaseHaosSession(session);
    }
  });

  // ---- WebRTC 客户端配置(ICE 服务器等,对齐 HA camera/webrtc/get_client_config) ----
  app.get("/v1/haos/camera/:entity_id/webrtc/client-config", async (c) => {
    const r = sessionFor(c);
    if ("error" in r) return r.error;
    const session = r.session;
    const entityId = c.req.param("entity_id") ?? "";
    if (!/^camera\.[a-z0-9_]+$/.test(entityId)) {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "仅支持 camera 域的实体"), 400);
    }
    acquireHaosSession(session);
    try {
      if (!session.client.isConnected()) {
        return c.json(apiError(BusinessErrorCode.HAOS_HA_UNAVAILABLE, "HA 未连接，请稍后重试"), apiErrorStatus(BusinessErrorCode.HAOS_HA_UNAVAILABLE));
      }
      const res = await session.client.getWebRtcClientConfig(entityId);
      return c.json({
        success: true,
        configuration: res && typeof res.configuration === "object" && res.configuration ? res.configuration : {},
      });
    } catch (e: any) {
      if (e?.code === "HAOS_HA_UNAVAILABLE") {
        return c.json(apiError(BusinessErrorCode.HAOS_HA_UNAVAILABLE, "HA 未连接，请稍后重试"), apiErrorStatus(BusinessErrorCode.HAOS_HA_UNAVAILABLE));
      }
      // 配置缺失不阻断升级:前端拿不到就空配置直连(LAN 主机候选足够)。
      log.warn(`WebRTC 客户端配置获取失败 user=${session.userId} ${entityId}: ${e?.message || e}`);
      return c.json({ success: true, configuration: {} });
    } finally {
      releaseHaosSession(session);
    }
  });

  // ---- 摄像头 MJPEG 兜底流代理(浏览器不支持流编解码时的画面兜底) ----
  app.get("/v1/haos/camera/:entity_id/mjpeg", async (c) => {
    const r = sessionFor(c);
    if ("error" in r) return r.error;
    const session = r.session;
    const entityId = c.req.param("entity_id") ?? "";
    if (!/^camera\.[a-z0-9_]+$/.test(entityId)) {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "仅支持 camera 域的实体"), 400);
    }
    const proxy = session.cameraProxy;
    acquireHaosSession(session);
    try {
      const result = await proxy.proxyMjpeg(entityId);
      if (Buffer.isBuffer(result.body)) {
        return c.body(result.body as any, result.status as any, result.headers);
      }
      return haosStreamResponse(c, result.body, result.status, result.headers);
    } catch (e: any) {
      if (e instanceof HaosCameraNoStreamError) {
        return c.json(apiError(BusinessErrorCode.HAOS_CAMERA_NO_STREAM, e.message), 422);
      }
      log.warn(`摄像头 MJPEG 代理失败 user=${session.userId} ${entityId}: ${e?.message || e}`);
      return c.json(apiError(BusinessErrorCode.HAOS_CAMERA_NO_STREAM, "摄像头实时流获取失败"), 422);
    } finally {
      releaseHaosSession(session);
    }
  });

  // ---- 摄像头单帧快照代理(冷流占位 / 起流失败兜底,对齐 HA hui-image 10s 定时快照) ----
  app.get("/v1/haos/camera/:entity_id/snapshot", async (c) => {
    const r = sessionFor(c);
    if ("error" in r) return r.error;
    const session = r.session;
    const entityId = c.req.param("entity_id") ?? "";
    if (!/^camera\.[a-z0-9_]+$/.test(entityId)) {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "仅支持 camera 域的实体"), 400);
    }
    const proxy = session.cameraProxy;
    acquireHaosSession(session);
    try {
      const result = await proxy.proxySnapshot(entityId);
      return c.body(result.body as any, result.status as any, result.headers);
    } catch (e: any) {
      if (e instanceof HaosCameraNoStreamError) {
        return c.json(apiError(BusinessErrorCode.HAOS_CAMERA_NO_STREAM, e.message), 422);
      }
      log.warn(`摄像头快照代理失败 user=${session.userId} ${entityId}: ${e?.message || e}`);
      return c.json(apiError(BusinessErrorCode.HAOS_CAMERA_NO_STREAM, "摄像头快照获取失败"), 422);
    } finally {
      releaseHaosSession(session);
    }
  });

  // ---- 手动重连(仅当前用户) ----
  app.post("/v1/haos/reconnect", (c) => {
    const userId = userIdOf(c);
    if (!userId) return c.json(apiError(BusinessErrorCode.UNAUTHORIZED, "未登录"), 401);
    try {
      const session = refreshHaosSession(userId);
      return c.json({ success: true, ...haosStatusOf(session) });
    } catch (e: any) {
      log.warn(`手动重连失败: ${e?.message || e}`);
      return c.json(apiError(BusinessErrorCode.HAOS_HA_ERROR, "触发 HA 重连失败"), 502);
    }
  });
}
