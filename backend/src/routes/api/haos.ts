// ==================== HAOS 内置智能家居控制台 REST 接口(按用户隔离) ====================
// 前缀 /rest/api/v1/haos(由 index.ts 的 /rest/api 鉴权中间件 + apiRoutes 挂载):
//   GET    /v1/haos/status                        当前用户连接状态
//   PUT    /v1/haos/config                        保存当前用户 HA 地址/令牌/自签开关
//   DELETE /v1/haos/config                        清空当前用户 HA 配置并断开
//   GET    /v1/haos/dashboard                     读取当前用户仪表板
//   PUT    /v1/haos/dashboard                     保存当前用户仪表板(乐观锁)
//   POST   /v1/haos/entities/:entity_id/actions   用当前用户令牌调用 HA 服务
//   GET    /v1/haos/camera/:entity_id/hls/*       当前用户的摄像头 HLS 代理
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
      const webStream = Readable.toWeb(result.body) as unknown as ReadableStream;
      return new Response(webStream, { status: result.status, headers: result.headers });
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
