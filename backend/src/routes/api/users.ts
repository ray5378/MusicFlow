// 自动生成 —— 由 index.ts 物理拆分而来（users 域，15 条路由）。零逻辑改动。
import type { Hono } from "hono";
import { randomBytes } from "node:crypto";
import { generateToken, hashPasswordV2, passwordStrengthError, verifyPasswordRecord } from "../../utils/auth.js";
import { authCookieHeader } from "../../middleware/auth.js";
import {
  flows,
  localQueues,
  playerNameOverrides,
  playerPageLayouts,
  playerPrefs,
  playerWebhookTokens,
  recommendPool,
  userPermissions,
  userPlayQueues,
  userRatings,
  userRendererGrants,
} from "../../db/schema.js";
import { resolvePeerTargetMeta } from "../../services/playerTargetMeta.js";
import { cleanupUserPluginCopies } from "../../services/smartShuffle/userPlaylists.js";
import { sqlite } from "../../db/index.js";
import {
  BusinessErrorCode,
  adminMiddleware,
  apiError,
  clearPlaylistCoverCache,
  db,
  effectiveAccessView,
  encryptPassword,
  eq,
  getCachedDevices,
  getUserPermissions,
  getUserRendererGrants,
  gm,
  inArray,
  invalidateAccessCaches,
  invalidateAuthCaches,
  like,
  listAirPlayDevices,
  md5,
  or,
  playHistory,
  playlistFavorites,
  playlistSongs,
  playlists,
  replaceRendererGrants,
  replaceUserPermissions,
  userFavoriteAlbums,
  userFavoriteArtists,
  userFavoriteSongs,
  users,
  uuidv4,
  wishes,
} from "./shared.js";

export function registerUsers(app: Hono): void {
app.get("/v1/users", adminMiddleware, (c) => {
  return c.json(db.select().from(users).all().map(u => ({ id: u.id, username: u.username, isAdmin: !!u.isAdmin, isActive: !!u.isActive, createdAt: u.createdAt, updatedAt: u.updatedAt })));
});

app.post("/v1/users", adminMiddleware, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const { username, password } = body;
  if (typeof username !== "string" || !username.trim()) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.user.nameEmpty"), 400);
  }
  const strength = passwordStrengthError(password);
  if (strength === "empty") return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.user.passwordEmpty"), 400);
  if (strength === "tooWeak") return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.user.passwordTooWeak"), 400);
  // 盐统一用 CSPRNG(原 Math.random 非密码学安全)。
  const subsonicSalt = randomBytes(4).toString("hex");
  const id = uuidv4();
  db.insert(users).values({
    id,
    username: username.trim(),
    password: md5(password + subsonicSalt),
    salt: randomBytes(8).toString("hex"),
    subsonicSalt,
    passEnc: encryptPassword(password),
    passwordV2: hashPasswordV2(password),
    isAdmin: 0,
    isActive: 1,
  }).run();
  return c.json({ id, username: username.trim() });
});

app.put("/v1/users/:id/password", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id")!;
  if (id !== user?.id && !user?.isAdmin) return c.json(apiError(BusinessErrorCode.FORBIDDEN, "errors.user.changePasswordForbidden"), 403);
  const body = await c.req.json().catch(() => ({}));
  const strength = passwordStrengthError(body.newPassword);
  if (strength === "empty") return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.user.passwordEmpty"), 400);
  if (strength === "tooWeak") return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.user.passwordTooWeak"), 400);
  const target = db.select().from(users).where(eq(users.id, id)).get() as any;
  if (!target) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.user.notFound"), 404);
  const isSelf = id === user?.id;
  // 自助改密必须验证原密码(管理员重置他人密码除外):防止会话被劫持后直接完成永久接管。
  if (isSelf) {
    const oldPassword = typeof body.oldPassword === "string" ? body.oldPassword : "";
    const check = oldPassword ? verifyPasswordRecord(oldPassword, target) : { ok: false, needsUpgrade: false };
    if (!check.ok) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.user.oldPasswordWrong"), 400);
  }
  const newSubsonicSalt = randomBytes(4).toString("hex");
  const nextTv = (Number(target.tokenVersion ?? 0) || 0) + 1;
  db.update(users).set({
    password: md5(body.newPassword + newSubsonicSalt),
    subsonicSalt: newSubsonicSalt,
    passEnc: encryptPassword(body.newPassword),
    passwordV2: hashPasswordV2(body.newPassword),
    mustChangePassword: 0,
    tokenVersion: nextTv,
    updatedAt: new Date().toISOString(),
  }).where(eq(users.id, id)).run();
  invalidateAuthCaches(); // 密码变更后失效用户缓存
  // 改密即吊销旧会话(token_version 递增):旧 JWT 全部失效;自助改密时给当前会话补发新 token。
  if (isSelf) {
    const token = generateToken(target.id, target.username, !!target.isAdmin, { tokenVersion: nextTv });
    c.header("Set-Cookie", authCookieHeader(c, token));
    return c.json({ success: true, token });
  }
  return c.json({ success: true });
});

app.put("/v1/users/:id/username", async (c) => {
  const user = c.get("user");
  const id = c.req.param("id")!;
  if (id !== user?.id && !user?.isAdmin) return c.json(apiError(BusinessErrorCode.FORBIDDEN, "errors.user.changeNameForbidden"), 403);
  const body = await c.req.json().catch(() => ({}));
  const name = String(body.username || "").trim();
  if (!name) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.user.nameEmpty"), 400);
  const existing = db.select().from(users).where(eq(users.username, name)).get();
  if (existing && existing.id !== id) return c.json(apiError(BusinessErrorCode.CONFLICT, "errors.user.nameTaken"), 409);
  db.update(users).set({ username: name, updatedAt: new Date().toISOString() }).where(eq(users.id, id)).run();
  invalidateAuthCaches(); // 用户名变更影响鉴权缓存
  return c.json({ success: true, username: name });
});

app.delete("/v1/users/:id", adminMiddleware, (c) => {
  const user = c.get("user");
  const id = c.req.param("id")!;
  if (id === user?.id) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.user.selfDelete"), 400);
  const target = db.select().from(users).where(eq(users.id, id)).get();
  if (!target) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.user.notFound"), 404);
  // 先清插件托管物理副本及其用户状态/待匹配任务/收藏/推荐池(副本行也被 owner 查询覆盖,
  // 但状态表与待匹配任务需在副本行删除前按 id 清理)。
  try {
    cleanupUserPluginCopies(id);
  } catch {
    /* 无关表缺失忽略 */
  }
  // 队列归属清理:该用户名下的投屏/群组队列清空归属(队列本身是共享资源,保留);
  // 本机队列行在下方按 userId 删除。
  sqlite.prepare("UPDATE device_queues SET owner_user_id = NULL WHERE owner_user_id = ?").run(id);
  sqlite.prepare("UPDATE group_queues SET owner_user_id = NULL WHERE owner_user_id = ?").run(id);
  const owned = db.select().from(playlists).where(eq(playlists.ownerId, id)).all();
  if (owned.length > 0) {
    const ownedIds = owned.map(p => p.id);
    // 外键引用行必须先清(任一用户对该歌单的收藏/学习进度都可能引用它,否则 FK
    // 约束失败),并顺带清插件歌单相关引用(待匹配任务/推荐池来源/封面认领)。
    db.delete(playlistFavorites).where(inArray(playlistFavorites.playlistId, ownedIds)).run();
    const ph = ownedIds.map(() => "?").join(",");
    sqlite.prepare(`DELETE FROM study_playlist_progress WHERE playlist_id IN (${ph})`).run(...ownedIds);
    sqlite.prepare(`DELETE FROM plugin_auto_match_jobs WHERE playlist_id IN (${ph})`).run(...ownedIds);
    sqlite.prepare(`DELETE FROM recommend_pool WHERE source_type = 'playlist' AND source_id IN (${ph})`).run(...ownedIds);
    sqlite.prepare(`DELETE FROM playlist_cover_claims WHERE playlist_id IN (${ph})`).run(...ownedIds);
    db.delete(playlistSongs).where(inArray(playlistSongs.playlistId, ownedIds)).run();
    owned.forEach(p => clearPlaylistCoverCache(p.id));
    db.delete(playlists).where(inArray(playlists.id, ownedIds)).run();
  }
  db.delete(userFavoriteSongs).where(eq(userFavoriteSongs.userId, id)).run();
  db.delete(userFavoriteAlbums).where(eq(userFavoriteAlbums.userId, id)).run();
  db.delete(userFavoriteArtists).where(eq(userFavoriteArtists.userId, id)).run();
  db.delete(playlistFavorites).where(eq(playlistFavorites.userId, id)).run();
  db.delete(playHistory).where(eq(playHistory.userId, id)).run();
  db.delete(wishes).where(eq(wishes.userId, id)).run();
  // 用户私有状态与凭据必须显式清理 —— invalidateAccessCaches() 只清内存缓存,
  // 不删行;残留的 player_webhook_tokens 更是「已删用户仍可用的免鉴权凭据」。
  // 注意:player_groups 属共享播放资源,不随创建者删除(其它用户仍在收听)。
  db.delete(userPermissions).where(eq(userPermissions.userId, id)).run();
  db.delete(userRendererGrants).where(eq(userRendererGrants.userId, id)).run();
  db.delete(playerPrefs).where(eq(playerPrefs.ownerUserId, id)).run();
  db.delete(playerPageLayouts).where(eq(playerPageLayouts.ownerUserId, id)).run();
  db.delete(playerNameOverrides).where(eq(playerNameOverrides.ownerUserId, id)).run();
  db.delete(playerWebhookTokens).where(eq(playerWebhookTokens.ownerUserId, id)).run();
  db.delete(userRatings).where(eq(userRatings.userId, id)).run();
  db.delete(userPlayQueues).where(eq(userPlayQueues.userId, id)).run();
  db.delete(localQueues).where(eq(localQueues.userId, id)).run();
  db.delete(recommendPool).where(eq(recommendPool.userId, id)).run();
  db.delete(flows).where(eq(flows.ownerUserId, id)).run();
  db.delete(users).where(eq(users.id, id)).run();
  // 清理该用户的权限与播放器授权(避免孤儿行)。
  invalidateAccessCaches(id);
  return c.json({ success: true });
});

// ==================== 细粒度权限管理(管理员) ====================
// GET  /v1/users/:id/access    — 目录 + 该用户功能权限有效值 + 播放器授权列表
// PUT  /v1/users/:id/access    — 整表替换(功能权限 + 播放器授权),一次性勾选提交
// GET  /v1/access/renderers    — 可授权播放器清单(DLNA / AirPlay / 群组)

app.get("/v1/users/:id/access", adminMiddleware, (c) => {
  const id = c.req.param("id")!;
  const target = db.select().from(users).where(eq(users.id, id)).get();
  if (!target) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.user.notFound"), 404);
  const view = effectiveAccessView(id, !!target.isAdmin);
  // 管理员无授权限制,rendererGrants 返回 null 由前端展示"管理员不限"。
  return c.json({ success: true, ...view });
});

app.put("/v1/users/:id/access", adminMiddleware, async (c) => {
  const id = c.req.param("id")!;
  const target = db.select().from(users).where(eq(users.id, id)).get();
  if (!target) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.user.notFound"), 404);
  const body = await c.req.json().catch(() => ({}));
  if (body.permissions !== undefined && body.permissions !== null && typeof body.permissions === "object") {
    replaceUserPermissions(id, body.permissions);
  }
  if (Array.isArray(body.renderers)) {
    replaceRendererGrants(id, body.renderers.filter((k: unknown) => typeof k === "string"));
  }
  const view = effectiveAccessView(id, !!target.isAdmin);
  return c.json({ success: true, ...view });
});

// 可授权播放器清单:DLNA 设备、AirPlay 设备、播放器群组(管理端勾选 UI 用)。
// 每行带 `meta`(§20.6.1) —— 前端标签/图标/排序只读它,不再按 kind 写协议分支。

app.get("/v1/access/renderers", adminMiddleware, (c) => {
  const dlna = getCachedDevices().map((d) => ({
    kind: "dlna" as const,
    deviceKey: `dlna:${d.id}`,
    name: d.alias || d.name || d.id,
    available: !!d.available,
    disabled: !!d.disabled,
    meta: resolvePeerTargetMeta("dlna", d.id),
  }));
  const airplay = listAirPlayDevices().map((d: any) => ({
    kind: "airplay" as const,
    deviceKey: `airplay:${d.id}`,
    name: d.alias || d.name || d.id,
    available: !!d.available,
    disabled: !!d.disabled,
    meta: resolvePeerTargetMeta("airplay", d.id),
  }));
  const groups = gm.listWithMembers().map((g: any) => ({
    kind: "group" as const,
    deviceKey: `group:${g.id}`,
    name: g.name || g.id,
    available: (g.members || []).some((m: any) => m.available),
    memberCount: (g.members || []).length,
    meta: resolvePeerTargetMeta("group", g.id),
  }));
  return c.json({ success: true, renderers: [...dlna, ...airplay, ...groups] });
});

// ==================== Current user (健康检查 / 权限恢复) ====================
// 集成与现代客户端用用户名+密码登录换取 JWT 后调用;附带细粒度权限载荷(与登录一致),
// 供前端刷新后恢复菜单/播放器可见性。

app.get("/v1/users/me", (c) => {
  const user = c.get("user");
  if (!user) return c.json({ id: null, username: null, isAdmin: false });
  const isAdmin = !!user.isAdmin;
  return c.json({
    id: user.id,
    username: user.username,
    isAdmin,
    mustChangePassword: !!user.mustChangePassword,
    permissions: isAdmin ? { admin: true } : getUserPermissions(user.id),
    rendererGrants: isAdmin ? null : [...getUserRendererGrants(user.id)].sort(),
  });
});

// ==================== Sources ====================
}
