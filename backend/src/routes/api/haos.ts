// ==================== HAOS 内置智能家居控制台 REST 接口 ====================
// 前缀 /rest/api/v1/haos(由 index.ts 的 /rest/api 鉴权中间件 + apiRoutes 挂载):
//   GET  /v1/haos/status                        haos.use
//   GET  /v1/haos/dashboard                     haos.use
//   PUT  /v1/haos/dashboard                     haos.manage
//   POST /v1/haos/entities/:entity_id/actions   haos.use
//   GET  /v1/haos/camera/:entity_id/hls/*       haos.use
//   POST /v1/haos/reconnect                     haos.use
import type { Hono } from "hono";
import { Readable } from "node:stream";
import { permMiddleware } from "../../middleware/auth.js";
import { PERM } from "../../services/access.js";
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
import { getHaosEntity, getHaosServices } from "../../services/haos/store.js";
import {
  getHaosCameraProxy,
  getHaosClient,
  getHaosConfigForRuntime,
  getHaosStatusView,
  reloadHaosRuntime,
} from "../../services/haos/runtime.js";
import { HaosCameraNoStreamError } from "../../services/haos/cameraProxy.js";
import type { HaosStatus } from "../../services/haos/types.js";

const log = createLogger("HAOS");

function haosStatusForApi(): HaosStatus {
  if (getHaosClient()) return getHaosStatusView();
  // 运行时尚未启动(单测/极早期):至少反映配置是否齐全。
  const cfg = getHaosConfigForRuntime();
  const st = getHaosStatusView();
  return cfg.configured ? st : { ...st, configured: false, connected: false, state: "unconfigured" };
}

export function registerHaos(app: Hono): void {
  const canUse = permMiddleware(PERM.HAOS_USE);
  const canManage = permMiddleware(PERM.HAOS_MANAGE);

  // ---- 连接状态 ----
  app.get("/v1/haos/status", canUse, (c) => {
    return c.json({ success: true, ...haosStatusForApi() });
  });

  // ---- 仪表板读取/保存 ----
  app.get("/v1/haos/dashboard", canUse, (c) => {
    try {
      const { version, dashboard } = getHaosDashboard();
      return c.json({ success: true, version, dashboard });
    } catch (e: any) {
      log.error(`读取仪表板失败: ${e?.message || e}`);
      return c.json(apiError(BusinessErrorCode.INTERNAL, "errors.internal"), 500);
    }
  });

  app.put("/v1/haos/dashboard", canManage, async (c) => {
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "请求体必须是合法 JSON"), 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "请求体必须是对象"), 400);
    }
    try {
      const user = (c as any).get?.("user");
      const version = saveHaosDashboard(body.baseVersion, body.dashboard, user?.id ?? null);
      return c.json({ success: true, version });
    } catch (e: any) {
      if (e instanceof HaosDashboardValidationError) {
        return c.json(apiError(BusinessErrorCode.INVALID_PARAM, e.message), 400);
      }
      if (e instanceof HaosDashboardConflictError) {
        return c.json(
          {
            ...apiError(BusinessErrorCode.HAOS_DASHBOARD_CONFLICT, "仪表板已被其他管理员修改，请刷新后再编辑"),
            currentVersion: e.currentVersion,
          },
          409,
        );
      }
      log.error(`保存仪表板失败: ${e?.message || e}`);
      return c.json(apiError(BusinessErrorCode.INTERNAL, "errors.internal"), 500);
    }
  });

  // ---- 实体动作(白名单映射 → HA 服务) ----
  app.post("/v1/haos/entities/:entity_id/actions", canUse, async (c) => {
    const entityId = c.req.param("entity_id") ?? "";
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "请求体必须是合法 JSON"), 400);
    }
    const action = typeof body?.action === "string" ? body.action : "";
    const value = body?.value;
    const status = haosStatusForApi();
    if (!status.configured || !status.connected) {
      return c.json(apiError(BusinessErrorCode.HAOS_HA_UNAVAILABLE, "HA 未连接，请稍后重试"), apiErrorStatus(BusinessErrorCode.HAOS_HA_UNAVAILABLE));
    }
    const client = getHaosClient();
    if (!client) {
      return c.json(apiError(BusinessErrorCode.HAOS_HA_UNAVAILABLE, "HA 未连接，请稍后重试"), apiErrorStatus(BusinessErrorCode.HAOS_HA_UNAVAILABLE));
    }
    const entity = getHaosEntity(entityId);
    if (!entity) {
      return c.json(apiError(BusinessErrorCode.HAOS_ACTION_UNSUPPORTED, `实体不存在或尚未同步: ${entityId}`), 400);
    }
    let resolved;
    try {
      resolved = resolveEntityAction(entity, action, value, getHaosServices());
    } catch (e: any) {
      if (e instanceof HaosActionError) {
        return c.json(apiError(BusinessErrorCode.HAOS_ACTION_UNSUPPORTED, e.message), 400);
      }
      throw e;
    }
    try {
      await client.callService(resolved.domain, resolved.service, resolved.data);
      return c.json({ success: true, ok: true });
    } catch (e: any) {
      const code = e?.code;
      if (code === "HAOS_HA_UNAVAILABLE") {
        return c.json(apiError(BusinessErrorCode.HAOS_HA_UNAVAILABLE, "HA 未连接，请稍后重试"), apiErrorStatus(BusinessErrorCode.HAOS_HA_UNAVAILABLE));
      }
      log.warn(`调用 HA 服务失败 ${resolved.domain}.${resolved.service}: ${e?.message || e}`);
      return c.json(
        apiError(BusinessErrorCode.HAOS_HA_ERROR, `HA 执行失败: ${e?.message || "未知错误"}`),
        apiErrorStatus(BusinessErrorCode.HAOS_HA_ERROR),
      );
    }
  });

  // ---- 摄像头 HLS 代理(m3u8 / 分片) ----
  app.get("/v1/haos/camera/:entity_id/hls/*", canUse, async (c) => {
    const entityId = c.req.param("entity_id") ?? "";
    if (!/^camera\.[a-z0-9_]+$/.test(entityId)) {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "仅支持 camera 域的实体"), 400);
    }
    const proxy = getHaosCameraProxy();
    if (!proxy) {
      return c.json(apiError(BusinessErrorCode.HAOS_CAMERA_NO_STREAM, "HA 未连接，无法获取摄像头实时流"), 422);
    }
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
      log.warn(`摄像头 HLS 代理失败 ${entityId}/${rel}: ${e?.message || e}`);
      return c.json(apiError(BusinessErrorCode.HAOS_CAMERA_NO_STREAM, "摄像头实时流获取失败"), 422);
    }
  });

  // ---- 手动重连 ----
  app.post("/v1/haos/reconnect", canUse, (c) => {
    try {
      reloadHaosRuntime();
      return c.json({ success: true, ...haosStatusForApi() });
    } catch (e: any) {
      log.warn(`手动重连失败: ${e?.message || e}`);
      return c.json(apiError(BusinessErrorCode.HAOS_HA_ERROR, "触发 HA 重连失败"), 502);
    }
  });
}
