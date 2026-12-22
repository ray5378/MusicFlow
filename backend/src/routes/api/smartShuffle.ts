// 智能随机配置接口(设置页)。
// 读:任意已认证用户可读全局默认窗口与保留天数;写:仅管理员(adminMiddleware)。
// 只有一个全局默认窗口,所有歌单统一生效;播放历史保留期 = 默认窗口天数。
// 调小有效保留期会立即不可逆清理播放历史 → 需 confirm:true 二次确认。
import type { Hono } from "hono";
import { adminMiddleware, apiError, apiErrorStatus, BusinessErrorCode } from "./shared.js";
import { smartShuffleAdmin, smartShuffleApi } from "../../services/pluginAccess.js";

function invalidParam(message: string) {
  return apiError(BusinessErrorCode.INVALID_PARAM, message);
}

function retentionDecreaseConflict(oldRetentionDays: number, newRetentionDays: number) {
  return {
    ...apiError(BusinessErrorCode.CONFLICT, "调小保留期会立即删除更早的播放历史,请确认(confirm: true)"),
    code: "RETENTION_DECREASE_CONFIRM_REQUIRED",
    oldRetentionDays,
    newRetentionDays,
  };
}

export function registerSmartShuffle(app: Hono): void {
  // GET /v1/smart-shuffle/settings — 全局默认窗口 / 保留期
  app.get("/v1/smart-shuffle/settings", (c) => {
    const user = c.get("user") as any;
    const settings = smartShuffleApi().getSettings();
    return c.json({ success: true, ...settings, canEdit: !!user?.isAdmin });
  });

  // PUT /v1/smart-shuffle/default-days — { defaultDays, confirm? }
  app.put("/v1/smart-shuffle/default-days", adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({} as any));
    const days = smartShuffleAdmin.parseDaysValue(body?.defaultDays);
    if (days === null) {
      return c.json(invalidParam("defaultDays 必须为 ≥1 的整数天数"), apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
    }
    const before = smartShuffleApi().getSettings();
    if (days < before.retentionDays && body?.confirm !== true) {
      return c.json(
        retentionDecreaseConflict(before.retentionDays, days),
        apiErrorStatus(BusinessErrorCode.CONFLICT),
      );
    }
    const res = smartShuffleAdmin.setDefaultDays(body?.defaultDays);
    if (!res.ok) {
      return c.json(invalidParam(res.error), apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
    }
    const { deleted } = smartShuffleAdmin.recomputeRetentionAndCleanup();
    return c.json({ success: true, ...smartShuffleApi().getSettings(), deleted });
  });
}
