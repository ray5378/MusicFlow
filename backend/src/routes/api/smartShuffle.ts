// 智能随机配置接口(设置页 / 歌单页覆盖入口)。
// 读:任意已认证用户可读生效窗口与保留天数;写:仅管理员(adminMiddleware)。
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
  // GET /v1/smart-shuffle/settings — 默认窗口 / 有效覆盖 / 保留期来源 / 各逻辑歌单生效窗口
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
    const newRetention = smartShuffleAdmin.computeRetentionDaysFor(days, before.playlistOverrides);
    if (newRetention < before.retentionDays && body?.confirm !== true) {
      return c.json(
        retentionDecreaseConflict(before.retentionDays, newRetention),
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

  // PUT /v1/smart-shuffle/overrides — { playlistId, days: number | null, confirm? }
  app.put("/v1/smart-shuffle/overrides", adminMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({} as any));
    const playlistId = String(body?.playlistId || "").trim();
    if (!playlistId) {
      return c.json(invalidParam("playlistId 不能为空"), apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
    }
    const rawDays = body?.days;
    const isRemove = rawDays === null || rawDays === undefined || rawDays === "";
    const days = isRemove ? null : smartShuffleAdmin.parseDaysValue(rawDays);
    if (!isRemove && days === null) {
      return c.json(invalidParam("覆盖天数必须为 ≥1 的整数"), apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
    }
    const before = smartShuffleApi().getSettings();
    const key = smartShuffleAdmin.toLogicalPlaylistId(playlistId);
    const hypothetical = { ...before.playlistOverrides };
    if (isRemove) delete hypothetical[key];
    else if (days !== null) hypothetical[key] = days;
    const newRetention = smartShuffleAdmin.computeRetentionDaysFor(before.defaultDays, hypothetical);
    if (newRetention < before.retentionDays && body?.confirm !== true) {
      return c.json(
        retentionDecreaseConflict(before.retentionDays, newRetention),
        apiErrorStatus(BusinessErrorCode.CONFLICT),
      );
    }
    const res = smartShuffleAdmin.setPlaylistOverride(playlistId, isRemove ? null : days);
    if (!res.ok) {
      return c.json(invalidParam(res.error), apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
    }
    const { deleted } = smartShuffleAdmin.recomputeRetentionAndCleanup();
    return c.json({ success: true, ...smartShuffleApi().getSettings(), deleted });
  });
}
