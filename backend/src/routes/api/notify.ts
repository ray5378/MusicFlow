// 音流页「通知」管理接口(2026-12-02):多条 webhook、编辑、测试连接、最近 20 条记录。
import type { Hono } from "hono";
import { apiError, apiErrorStatus, BusinessErrorCode } from "../../utils/errors.js";
import {
  createNotifyHook,
  deleteNotifyHook,
  getNotifyHook,
  listNotifyDeliveries,
  listNotifyDevices,
  listNotifyHooks,
  testNotifyHook,
  updateNotifyHook,
} from "../../services/notifications.js";

export function registerNotify(app: Hono): void {
  const visible = (c: any, hook: { ownerUserId: string }) => {
    const user = c.get("user")!;
    return user.isAdmin || hook.ownerUserId === user.id;
  };
  const bad = (c: any, message: string) =>
    c.json(apiError(BusinessErrorCode.INVALID_PARAM, message), apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  const missing = (c: any) =>
    c.json(apiError(BusinessErrorCode.NOT_FOUND, "通知不存在"), apiErrorStatus(BusinessErrorCode.NOT_FOUND));

  // 设备下拉(通知条件只支持 AirPlay)。
  app.get("/v1/notify-hooks/devices", (c) => {
    return c.json({ items: listNotifyDevices() });
  });

  // 测试连接:body = { name?, url, headers?, ignoreTls?, deviceId, event }
  app.post("/v1/notify-hooks/test", async (c) => {
    const body = await c.req.json().catch(() => ({} as any));
    try {
      const r = await testNotifyHook(body || {});
      return c.json(r);
    } catch (e: any) {
      return bad(c, e?.message || String(e));
    }
  });

  app.get("/v1/notify-hooks", (c) => {
    const user = c.get("user")!;
    const items = listNotifyHooks(user.isAdmin ? undefined : user.id).map((h) => {
      const deliveries = listNotifyDeliveries(h.id, 20);
      return { ...h, deliveries, lastDelivery: deliveries[0] || null };
    });
    return c.json({ items });
  });

  app.post("/v1/notify-hooks", async (c) => {
    const body = await c.req.json().catch(() => ({} as any));
    try {
      const hook = createNotifyHook(c.get("user")!.id, body || {});
      return c.json({ hook });
    } catch (e: any) {
      return bad(c, e?.message || String(e));
    }
  });

  app.put("/v1/notify-hooks/:id", async (c) => {
    const id = c.req.param("id")!;
    const cur = getNotifyHook(id);
    if (!cur || !visible(c, cur)) return missing(c);
    const body = await c.req.json().catch(() => ({} as any));
    try {
      const hook = updateNotifyHook(id, body || {});
      if (!hook) return missing(c);
      return c.json({ hook });
    } catch (e: any) {
      return bad(c, e?.message || String(e));
    }
  });

  app.delete("/v1/notify-hooks/:id", (c) => {
    const id = c.req.param("id")!;
    const cur = getNotifyHook(id);
    if (!cur || !visible(c, cur)) return missing(c);
    const ok = deleteNotifyHook(id);
    if (!ok) return missing(c);
    return c.json({ success: true });
  });
}
