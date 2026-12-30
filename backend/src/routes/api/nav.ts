// ==================== 可插拔导航 REST 接口(2026-12-30) ====================
// 前缀 /rest/api/v1/nav(由 index.ts 的 /rest/api 鉴权中间件 + apiRoutes 挂载):
//   GET /v1/nav        当前用户可见的插件导航条目 + 本人已保存顺序
//   PUT /v1/nav/order  保存本人导航顺序({ order: string[] }; 空数组 = 恢复默认)
// 核心页面条目(首页/歌单/...)在前端定义;这里只下发「插件声明的条目」。
import type { Hono } from "hono";
import { BusinessErrorCode, apiError, apiErrorStatus } from "../../utils/errors.js";
import {
  getUserNavOrder,
  listPluginNavEntries,
  sanitizeNavOrder,
  saveUserNavOrder,
} from "../../services/nav/navEntries.js";

function userIdOf(c: any): string {
  return String(c.get?.("user")?.id ?? "");
}

export function registerNav(app: Hono): void {
  app.get("/v1/nav", (c) => {
    const userId = userIdOf(c);
    if (!userId) return c.json(apiError(BusinessErrorCode.UNAUTHORIZED, "未登录"), 401);
    return c.json({ success: true, entries: listPluginNavEntries(), order: getUserNavOrder(userId) });
  });

  app.put("/v1/nav/order", async (c) => {
    const userId = userIdOf(c);
    if (!userId) return c.json(apiError(BusinessErrorCode.UNAUTHORIZED, "未登录"), 401);
    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "请求体必须是合法 JSON"), 400);
    }
    const checked = sanitizeNavOrder(body?.order);
    if (!checked.ok) {
      return c.json(
        apiError(BusinessErrorCode.INVALID_PARAM, checked.error),
        apiErrorStatus(BusinessErrorCode.INVALID_PARAM),
      );
    }
    saveUserNavOrder(userId, checked.order);
    return c.json({ success: true, order: checked.order });
  });
}
