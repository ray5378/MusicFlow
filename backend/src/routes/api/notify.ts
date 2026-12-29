// 通知与监控通道管理接口(仅管理员；type = webhook / wecom_bot)。
import type { Hono } from "hono";
import { adminMiddleware } from "../../middleware/auth.js";
import { BusinessErrorCode, apiError, apiErrorStatus } from "../../utils/errors.js";
import {
  createNotifyHook,
  deleteNotifyHook,
  getNotifyHook,
  listNotifyDeliveries,
  listNotifyHooks,
  testMonitorTarget,
  updateNotifyHook,
} from "../../services/notifications.js";

export function registerNotify(app: Hono): void {
  const bad = (c: any, message: string) =>
    c.json(apiError(BusinessErrorCode.INVALID_PARAM, message), apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  const missing = (c: any) =>
    c.json(apiError(BusinessErrorCode.NOT_FOUND, "通知不存在"), apiErrorStatus(BusinessErrorCode.NOT_FOUND));

  // 逐对象独立测试连接 / 模拟成功失败信号:body = { hookId?, type?, url?, urls?, headers?, ignoreTls?, name?, targetId, simulate? }
  app.post("/v1/notify-hooks/test", adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({} as any));
    try {
      return c.json(await testMonitorTarget(body || {}));
    } catch (e: any) {
      return bad(c, e?.message || String(e));
    }
  });

  app.get("/v1/notify-hooks", adminMiddleware, (c) => {
    const items = listNotifyHooks().map((h) => {
      const deliveries = listNotifyDeliveries(h.id, 20);
      return { ...h, deliveries, lastDelivery: deliveries[0] || null };
    });
    return c.json({ items });
  });

  app.post("/v1/notify-hooks", adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({} as any));
    try {
      const hook = createNotifyHook(c.get("user")!.id, body || {});
      return c.json({ hook });
    } catch (e: any) {
      return bad(c, e?.message || String(e));
    }
  });

  app.put("/v1/notify-hooks/:id", adminMiddleware, async (c) => {
    const id = c.req.param("id")!;
    const cur = getNotifyHook(id);
    if (!cur) return missing(c);
    const body = await c.req.json().catch(() => ({} as any));
    try {
      const hook = updateNotifyHook(id, body || {});
      if (!hook) return missing(c);
      return c.json({ hook });
    } catch (e: any) {
      return bad(c, e?.message || String(e));
    }
  });

  app.delete("/v1/notify-hooks/:id", adminMiddleware, (c) => {
    const id = c.req.param("id")!;
    if (!deleteNotifyHook(id)) return missing(c);
    return c.json({ success: true });
  });
}
