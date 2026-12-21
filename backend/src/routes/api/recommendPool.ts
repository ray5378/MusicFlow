// 自动生成 —— 由 index.ts 物理拆分而来（recommendPool 域，8 条路由）。零逻辑改动。
import type { Hono } from "hono";
import {
  BusinessErrorCode,
  apiErrorStatus,
  PERM,
  apiError,
  dailyApi,
  permMiddleware,
  playlists,
  plugins,
  sqlite,
} from "./shared.js";
import { resolvePlaylistForActor } from "../../services/smartShuffle/userPlaylists.js";
import { toLogicalPlaylistId } from "../../services/smartShuffle/identity.js";

const normalizePoolPlaylistId = (raw: string): string => {
  let id = String(raw || "");
  try {
    id = decodeURIComponent(id);
  } catch {
    /* keep raw */
  }
  return toLogicalPlaylistId(id);
};

export function registerRecommendPool(app: Hono): void {
app.use("/v1/recommend-pool", permMiddleware(PERM.RECOMMEND_VIEW));

app.get("/v1/recommend-pool", (c) => {
  const user = c.get("user");
  const rawPool = dailyApi()?.listRecommendPool(user?.id || "") ?? [];
  // 对外统一回显逻辑 id(旧条目可能存物理副本 id);池成员仍按当前用户隔离。
  const pool = rawPool.map((e: any) =>
    e.source_type === "playlist" ? { ...e, source_id: toLogicalPlaylistId(String(e.source_id || "")) } : e,
  );
  return c.json({ pool });
});

// Add a playlist to the pool. Any logged-in user can do this (not admin-only)
// since it's a personalization feature, not a system config.

app.post("/v1/recommend-pool/playlist/:playlistId", async (c) => {
  const user = c.get("user");
  if (!user?.id) return c.json(apiError(BusinessErrorCode.UNAUTHORIZED, "errors.auth.notLoggedIn"), apiErrorStatus(BusinessErrorCode.UNAUTHORIZED));
  const rawId = normalizePoolPlaylistId(c.req.param("playlistId"));
  // 逻辑 id 按 actor 确保本人副本;物理 id 校验 owner/管理员/可见性。
  const resolved = await resolvePlaylistForActor(rawId, user.id, { allowAdminRead: !!user?.isAdmin });
  const row = resolved.ok ? resolved.row : null;
  if (!row) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound"), 404);
  if (!row.isPublic && row.ownerId !== user.id && !user.isAdmin && !row.sourceUrl) {
    return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound"), 404);
  }
  const outId = toLogicalPlaylistId(String(row.id));
  const added = dailyApi()?.addToRecommendPool("playlist", outId, row.name || "", user.id) ?? false;
  return c.json({ success: true, added, message: added ? "已加入每日推荐池" : "该歌单已在推荐池中" });
});

// Remove a playlist from the pool.

app.delete("/v1/recommend-pool/playlist/:playlistId", (c) => {
  const user = c.get("user");
  if (!user?.id) return c.json(apiError(BusinessErrorCode.UNAUTHORIZED, "errors.auth.notLoggedIn"), apiErrorStatus(BusinessErrorCode.UNAUTHORIZED));
  const playlistId = normalizePoolPlaylistId(c.req.param("playlistId"));
  const removed = dailyApi()?.removeFromRecommendPool("playlist", playlistId, user.id) ?? false;
  return c.json({ success: true, removed });
});

// Check if a playlist is in the pool (for the UI to show toggle state).

app.get("/v1/recommend-pool/playlist/:playlistId/status", (c) => {
  const user = c.get("user");
  if (!user?.id) return c.json({ inPool: false });
  const playlistId = normalizePoolPlaylistId(c.req.param("playlistId"));
  return c.json({ inPool: dailyApi()?.isInRecommendPool("playlist", playlistId, user.id) ?? false });
});

// Add the current user's favorites ("我喜欢的音乐") to the pool.

app.post("/v1/recommend-pool/favorites", async (c) => {
  const user = c.get("user");
  if (!user?.id) return c.json(apiError(BusinessErrorCode.UNAUTHORIZED, "errors.auth.notLoggedIn"), apiErrorStatus(BusinessErrorCode.UNAUTHORIZED));
  const added = dailyApi()?.addToRecommendPool("favorites", user.id, "我喜欢的音乐", user.id) ?? false;
  return c.json({ success: true, added, message: added ? "已加入每日推荐池" : "我喜欢的音乐已在推荐池中" });
});

// Remove the current user's favorites from the pool.

app.delete("/v1/recommend-pool/favorites", (c) => {
  const user = c.get("user");
  if (!user?.id) return c.json(apiError(BusinessErrorCode.UNAUTHORIZED, "errors.auth.notLoggedIn"), apiErrorStatus(BusinessErrorCode.UNAUTHORIZED));
  const removed = dailyApi()?.removeFromRecommendPool("favorites", user.id, user.id) ?? false;
  return c.json({ success: true, removed });
});

// Check if the current user's favorites are in the pool.

app.get("/v1/recommend-pool/favorites/status", (c) => {
  const user = c.get("user");
  if (!user?.id) return c.json({ inPool: false });
  return c.json({ inPool: dailyApi()?.isInRecommendPool("favorites", user.id, user.id) ?? false });
});

// ==================== Playlist import (built-in plugins: QQ / NetEase / MusicFlow native file) ====================
// URL 导入走异步任务(触发即返回 taskId,前端轮询 GET /v1/tasks/:id):网络拉取 + 增量重建
// 可能耗时几秒~几十秒,同步 await 会长时间挂住前端请求;native 文件解析通常量小,保持同步。
}
