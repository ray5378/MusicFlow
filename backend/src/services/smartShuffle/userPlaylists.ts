// ==================== 通用用户级歌单解析 / 确保(核心) ====================
//
// 所有插件托管用户级歌单(首页固定推荐、今日漫游、类合等)统一走本模块:
//   - 逻辑 id(manifest homePlaylistId(s) 或 impl.isDeclaredUserPlaylist 声明)
//     按显式 actorUserId 解析到物理副本 `<logicalId>:<userId>`;
//   - 物理副本 id 访问要求 owner 匹配(管理员只读审计由上层判定);
//   - 生成/自愈只走启用插件:内置钩子 generateForUser 进程内直调,不走
//     runPluginJob / 90s 轮询;停用插件冻结保留已有行,不生成;
//   - 请求级共享 deadline 与访问集合/深度上限防环;同请求 single-flight。
//
// 本模块不 import 任何插件业务文件、不硬编码任何逻辑 id 前缀;只经身份注册表
// (identity.ts,含停用插件)与插件可选钩子派发。

import { sqlite, db } from "../../db/index.js";
import { playlists } from "../../db/schema.js";
import { eq as eqDrizzle } from "drizzle-orm";
import { createLogger } from "../../utils/logger.js";
import { withSqliteBusyRetry } from "../../utils/sqliteBusy.js";
import { waitForBatchIdle } from "../plugin/batchPacer.js";
import {
  findInstalledPluginForLogical,
  findPlaylistDeclaration,
  isDeclaredLogicalPlaylist,
  toLogicalPlaylistId,
} from "./identity.js";
import { deletePlaylistCascade } from "../playlistDelete.js";
import { onPlaylistRemoved } from "./config.js";

const log = createLogger("SMART-SHUFFLE");

/** 同步 ensure 的默认请求级时间预算(毫秒)。 */
export const ENSURE_BUDGET_MS = 1800;
const MAX_DEPTH = 6;

export interface EnsureOpts {
  force?: boolean;
  /** 绝对时间戳(ms);嵌套依赖共用同一 deadline,不逐层重新计时。 */
  deadline?: number;
  /** 访问集合(防环)。 */
  visiting?: Set<string>;
  depth?: number;
  /** 是否要求有可播内容才算成功(默认 true)。 */
  requirePlayable?: boolean;
  /** 管理员只读审计:允许跨用户读取已有物理副本(不触发生成/修改)。 */
  allowAdminRead?: boolean;
}

export interface UserPlaylistResult {
  ok: boolean;
  logicalId?: string;
  physicalId?: string;
  row?: any;
  pluginId?: string;
  enabled?: boolean;
  generated?: boolean;
  partial?: boolean;
  reason?: string;
}

export function physicalPlaylistId(logicalId: string, userId: string): string {
  return `${logicalId}:${userId}`;
}

/** 拆物理副本 id:逻辑部分被任一已安装插件声明且存在 ':' 时返回 { logicalId, userId },否则 null。 */
export function parsePhysicalPlaylistId(playlistId: string): { logicalId: string; userId: string } | null {
  const raw = String(playlistId || "").trim();
  const idx = raw.lastIndexOf(":");
  if (idx <= 0 || idx >= raw.length - 1) return null;
  const logicalId = raw.slice(0, idx);
  if (!isDeclaredLogicalPlaylist(logicalId)) return null;
  return { logicalId, userId: raw.slice(idx + 1) };
}

export function getUserCopyRow(logicalId: string, userId: string): any | null {
  if (!logicalId || !userId) return null;
  try {
    const row = sqlite
      .prepare("SELECT * FROM playlists WHERE id = ? AND owner_id = ?")
      .get(physicalPlaylistId(logicalId, userId), userId) as any;
    if (row) return row;
    // 兼容按 plugin_logical_id + owner 查询(防止物理 id 迁移差异)
    return (
      (sqlite
        .prepare("SELECT * FROM playlists WHERE plugin_logical_id = ? AND owner_id = ? ORDER BY updated_at DESC LIMIT 1")
        .get(logicalId, userId) as any) || null
    );
  } catch {
    return null;
  }
}

export function hasPlayableContent(playlistId: string): boolean {
  try {
    const row = sqlite
      .prepare(
        "SELECT COUNT(*) AS n FROM playlist_songs ps LEFT JOIN songs s ON s.id = ps.song_id WHERE ps.playlist_id = ? AND ps.playable = 1 AND ps.song_id IS NOT NULL AND s.id IS NOT NULL",
      )
      .get(playlistId) as any;
    return !!row && row.n > 0;
  } catch {
    return false;
  }
}

/** 写/更新按用户生成状态(plugin_playlist_user_state)。 */
export function markUserPlaylistState(
  logicalId: string,
  userId: string,
  patch: {
    status: "idle" | "generating" | "ready" | "failed";
    startedAt?: string | null;
    completedAt?: string | null;
    lastGeneratedAt?: string | null;
    targetCount?: number | null;
    partial?: boolean;
  },
): void {
  const now = new Date().toISOString();
  try {
    sqlite
      .prepare(
        `INSERT INTO plugin_playlist_user_state
          (logical_id, user_id, status, started_at, completed_at, last_generated_at, target_count, partial, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(logical_id, user_id) DO UPDATE SET
           status = excluded.status,
           started_at = COALESCE(excluded.started_at, plugin_playlist_user_state.started_at),
           completed_at = COALESCE(excluded.completed_at, plugin_playlist_user_state.completed_at),
           last_generated_at = COALESCE(excluded.last_generated_at, plugin_playlist_user_state.last_generated_at),
           target_count = CASE WHEN excluded.target_count <> 0 THEN excluded.target_count ELSE plugin_playlist_user_state.target_count END,
           partial = excluded.partial,
           updated_at = excluded.updated_at`,
      )
      .run(
        logicalId,
        userId,
        patch.status,
        patch.startedAt ?? null,
        patch.completedAt ?? null,
        patch.lastGeneratedAt ?? null,
        patch.targetCount ?? 0,
        patch.partial ? 1 : 0,
        now,
      );
  } catch {
    /* 状态表缺失(极简单测)忽略 */
  }
}

export function readUserPlaylistState(logicalId: string, userId: string): any | null {
  try {
    return (
      (sqlite
        .prepare("SELECT * FROM plugin_playlist_user_state WHERE logical_id = ? AND user_id = ?")
        .get(logicalId, userId) as any) || null
    );
  } catch {
    return null;
  }
}

/** 只读解析逻辑 id / 物理 id,不触发生成。 */
export function resolveUserPlaylistRead(playlistId: string, actorUserId: string | null | undefined): UserPlaylistResult {
  const raw = String(playlistId || "").trim();
  const actor = String(actorUserId || "").trim();
  if (!raw) return { ok: false, reason: "empty_playlist_id" };

  const physical = parsePhysicalPlaylistId(raw);
  if (physical) {
    const decl = findPlaylistDeclaration(physical.logicalId);
    if (!actor) {
      return {
        ok: false,
        logicalId: physical.logicalId,
        physicalId: raw,
        pluginId: decl?.pluginId,
        enabled: decl?.pluginEnabled,
        reason: "no_actor",
      };
    }
    if (physical.userId !== actor) {
      return {
        ok: false,
        logicalId: physical.logicalId,
        physicalId: raw,
        pluginId: decl?.pluginId,
        enabled: decl?.pluginEnabled,
        reason: "forbidden_cross_user",
      };
    }
    const row = getUserCopyRow(physical.logicalId, actor);
    if (!row) {
      return {
        ok: false,
        logicalId: physical.logicalId,
        physicalId: raw,
        pluginId: decl?.pluginId,
        enabled: decl?.pluginEnabled,
        reason: decl?.pluginEnabled ? "missing" : "disabled_missing",
      };
    }
    return {
      ok: true,
      logicalId: physical.logicalId,
      physicalId: row.id,
      row,
      pluginId: decl?.pluginId,
      enabled: decl?.pluginEnabled,
    };
  }

  const decl = findPlaylistDeclaration(raw);
  if (!decl) return { ok: false, reason: "not_declared" };
  if (!actor) {
    return { ok: false, logicalId: raw, pluginId: decl.pluginId, enabled: decl.pluginEnabled, reason: "no_actor" };
  }
  const row = getUserCopyRow(raw, actor);
  if (!row) {
    return {
      ok: false,
      logicalId: raw,
      physicalId: physicalPlaylistId(raw, actor),
      pluginId: decl.pluginId,
      enabled: decl.pluginEnabled,
      reason: decl.pluginEnabled ? "missing" : "disabled_missing",
    };
  }
  return {
    ok: true,
    logicalId: raw,
    physicalId: row.id,
    row,
    pluginId: decl.pluginId,
    enabled: decl.pluginEnabled,
  };
}

/** 本地日期字符串 YYYY-MM-DD(与插件 todayStr 口径一致,按进程本地时区)。 */
export function localDateStr(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** 活跃用户 id 列表(last_active_at >= now - windowDays;迁移回填保证非空可用)。 */
export function listActiveUserIds(nowMs = Date.now(), windowDays = 7): string[] {
  const since = new Date(nowMs - windowDays * 24 * 60 * 60 * 1000).toISOString();
  try {
    const rows = sqlite
      .prepare("SELECT id FROM users WHERE COALESCE(is_active, 1) = 1 AND COALESCE(last_active_at, created_at, '') >= ? ORDER BY id")
      .all(since) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  } catch {
    return [];
  }
}

const GENERATING_STALE_MS = 10 * 60_000;

/**
 * 按 plugin_playlist_user_state 判定某用户级副本「今日是否已生成(新鲜)」。
 * 不依赖 playlists.updated_at:
 *   - 无状态 / last_generated_at 非今日 → 不新鲜(应触发生成);
 *   - failed → 不新鲜;
 *   - generating 且 updated_at/started_at 超 10 分钟 → 视为失败可重试;
 *   - ready(或 10 分钟内 generating) → 新鲜。
 */
export function isUserPlaylistFreshToday(logicalId: string, userId: string, nowMs = Date.now()): boolean {
  const st = readUserPlaylistState(logicalId, userId);
  if (!st) return false;
  const last = String(st.last_generated_at || "");
  if (!last) return false;
  const lastDate = new Date(last);
  if (Number.isNaN(lastDate.getTime())) return false;
  if (localDateStr(lastDate) !== localDateStr(new Date(nowMs))) return false;
  if (st.status === "failed") return false;
  if (st.status === "generating") {
    const upd = Date.parse(String(st.updated_at || st.started_at || ""));
    if (Number.isFinite(upd) && nowMs - upd < GENERATING_STALE_MS) return true;
    return false;
  }
  return true;
}

/**
 * 统一新鲜度判定:插件如提供 isUserPlaylistFresh 钩子(如 random-songs 按
 * refreshMinutes)优先用钩子;否则按「今日已生成」判定。插件停用/异常回退今日口径。
 */
export function isUserPlaylistFresh(logicalId: string, userId: string, nowMs = Date.now()): boolean {
  try {
    const plugin = findInstalledPluginForLogical(logicalId);
    const fn = plugin?.impl?.isUserPlaylistFresh;
    if (typeof fn === "function" && plugin) return !!fn.call(plugin.impl, logicalId, userId, nowMs);
  } catch {
    /* 钩子异常回退今日口径 */
  }
  return isUserPlaylistFreshToday(logicalId, userId, nowMs);
}

/** 用户读取副本时通用懒刷新钩子:仅启用插件生效(停用即停止自愈)。 */
export function notifyUserPlaylistRead(logicalId: string, userId: string | null | undefined): void {
  const uid = String(userId || "").trim();
  if (!uid || !logicalId) return;
  try {
    const plugin = findInstalledPluginForLogical(logicalId);
    if (!plugin || !plugin.enabled) return;
    const fn = plugin.impl?.onUserPlaylistRead;
    if (typeof fn === "function") fn.call(plugin.impl, logicalId, uid);
  } catch {
    /* 懒刷新失败不影响读取 */
  }
}

interface EnsureFlight {
  promise: Promise<UserPlaylistResult>;
  /** 是否有请求在等待预算耗尽后提前返回(后台完成后需 WS 通知)。 */
  timedOut: boolean;
}
const inFlight = new Map<string, EnsureFlight>();
/** 请求超时后后台续跑的预算(远大于请求级 1.8s,让嵌套依赖有机会完成)。 */
const BACKGROUND_CONTINUE_BUDGET_MS = 60_000;
/** 每个 logical:actor 的后台续跑次数上限,防止慢生成无限自触发。 */
const backgroundContinueCount = new Map<string, number>();

/** 在剩余预算内等待生成结果;到点返回 null 表示本次请求超时(后台生成继续)。 */
async function waitFlightWithinDeadline(flight: EnsureFlight, deadline: number): Promise<UserPlaylistResult | null> {
  const remain = deadline - Date.now();
  if (remain <= 0) return null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race<UserPlaylistResult | null>([
      flight.promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), remain);
        (timer as any).unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 超时请求的兜底返回:已有副本则返回旧内容并标 partial/timeout,缺失则返回 timeout。 */
function timeoutResult(
  logicalId: string,
  actor: string,
  decl: ReturnType<typeof findPlaylistDeclaration>,
  requirePlayable: boolean,
): UserPlaylistResult {
  const existing = getUserCopyRow(logicalId, actor);
  if (existing) {
    return {
      ok: true,
      logicalId,
      physicalId: existing.id,
      row: existing,
      pluginId: decl?.pluginId,
      enabled: decl?.pluginEnabled,
      partial: true,
      reason: "timeout",
    };
  }
  return {
    ok: false,
    logicalId,
    physicalId: physicalPlaylistId(logicalId, actor),
    pluginId: decl?.pluginId,
    enabled: !!decl?.pluginEnabled,
    reason: "timeout",
  };
}

/**
 * 解析并确保某用户级逻辑歌单存在(缺失/无内容时进程内直调启用插件钩子生成)。
 * actorUserId 必传;物理 id 仅允许 actor 自己的副本。
 */
export async function ensureUserPlaylist(
  playlistId: string,
  actorUserId: string | null | undefined,
  opts: EnsureOpts = {},
): Promise<UserPlaylistResult> {
  const raw = String(playlistId || "").trim();
  const actor = String(actorUserId || "").trim();
  const physical = parsePhysicalPlaylistId(raw);
  let logicalId: string | null = null;
  if (physical) {
    if (actor && physical.userId !== actor) {
      if (opts.allowAdminRead) {
        const row = getUserCopyRow(physical.logicalId, physical.userId);
        if (row) {
          const decl = findPlaylistDeclaration(physical.logicalId);
          return {
            ok: true,
            logicalId: physical.logicalId,
            physicalId: row.id,
            row,
            pluginId: decl?.pluginId,
            enabled: decl?.pluginEnabled,
            partial: !hasPlayableContent(row.id),
          };
        }
      }
      return { ok: false, logicalId: physical.logicalId, physicalId: raw, reason: "forbidden_cross_user" };
    }
    logicalId = physical.logicalId;
  } else if (isDeclaredLogicalPlaylist(raw)) {
    logicalId = raw;
  } else {
    return { ok: false, reason: "not_declared" };
  }
  if (!actor) return { ok: false, logicalId, reason: "no_actor" };

  const decl = findPlaylistDeclaration(logicalId);
  if (!decl) return { ok: false, logicalId, reason: "not_declared" };

  const requirePlayable = opts.requirePlayable !== false;
  const existing = getUserCopyRow(logicalId, actor);
  if (existing && !opts.force) {
    if (!requirePlayable || hasPlayableContent(existing.id)) {
      // 当日幂等:有生成钩子的插件按状态表判定是否今日已生成;昨日副本即使有内容
      // 也要重新生成(不依赖 playlists.updated_at)。无生成钩子的插件保持现状。
      const pluginForFresh = findInstalledPluginForLogical(logicalId);
      const hasGen = typeof pluginForFresh?.impl?.generateForUser === "function";
      if (!hasGen || !decl.pluginEnabled || isUserPlaylistFresh(logicalId, actor)) {
        return {
          ok: true,
          logicalId,
          physicalId: existing.id,
          row: existing,
          pluginId: decl.pluginId,
          enabled: decl.pluginEnabled,
        };
      }
    }
  }

  // 插件停用:冻结保留已有行,不触发生成;缺失返回 404 语义。
  if (!decl.pluginEnabled) {
    if (existing) {
      return {
        ok: true,
        logicalId,
        physicalId: existing.id,
        row: existing,
        pluginId: decl.pluginId,
        enabled: false,
        partial: !hasPlayableContent(existing.id),
      };
    }
    return { ok: false, logicalId, physicalId: physicalPlaylistId(logicalId, actor), pluginId: decl.pluginId, enabled: false, reason: "disabled_missing" };
  }

  const plugin = findInstalledPluginForLogical(logicalId);
  let runGenerator: ((uid: string, genOpts: any) => Promise<any>) | null = null;
  if (plugin && typeof plugin.impl?.generateForUser === "function") {
    runGenerator = (uid, genOpts) => plugin.impl!.generateForUser!(uid, genOpts);
  } else if (existing) {
    return {
      ok: true,
      logicalId,
      physicalId: existing.id,
      row: existing,
      pluginId: decl.pluginId,
      enabled: true,
      partial: requirePlayable ? !hasPlayableContent(existing.id) : false,
    };
  } else {
    // 外置 user-scoped 插件可能只负责写入快照+扇出活跃用户,未实现 generateForUser。
    // 无副本的新用户/非活跃用户读取时,按 actor 从最新快照懒物化副本(内部按历史 buildOrder)。
    let snap: any = null;
    if (plugin) {
      try {
        const { readSnapshot } = await import("./snapshots.js");
        snap = readSnapshot(logicalId);
      } catch {
        snap = null;
      }
    }
    if (snap && Array.isArray(snap.items) && snap.items.length > 0) {
      runGenerator = async (uid) => {
        const { materializeUserCopy } = await import("./snapshots.js");
        const res = materializeUserCopy({
          logicalId,
          userId: uid,
          name: snap.name || logicalId,
          comment: snap.comment || "",
          items: snap.items,
          coverArt: snap.coverArt ?? null,
          pluginId: decl.pluginId,
          lastGeneratedAt: snap.snapshotDate ? `${snap.snapshotDate}T12:00:00` : undefined,
        });
        return { status: "ready", partial: res.playableCount === 0 && res.songCount > 0 };
      };
    }
  }
  if (!runGenerator) {
    return { ok: false, logicalId, physicalId: physicalPlaylistId(logicalId, actor), pluginId: decl.pluginId, enabled: true, reason: "no_generator" };
  }
  const generateForUser = runGenerator;

  const visiting = opts.visiting || new Set<string>();
  const depth = opts.depth ?? 0;
  if (visiting.has(logicalId)) return { ok: false, logicalId, reason: "dependency_cycle" };
  if (depth > MAX_DEPTH) return { ok: false, logicalId, reason: "dependency_depth_exceeded" };

  const deadline = opts.deadline ?? Date.now() + ENSURE_BUDGET_MS;
  if (Date.now() >= deadline) {
    if (existing) {
      return {
        ok: true,
        logicalId,
        physicalId: existing.id,
        row: existing,
        pluginId: decl.pluginId,
        enabled: true,
        partial: requirePlayable ? !hasPlayableContent(existing.id) : false,
        reason: "timeout",
      };
    }
    return { ok: false, logicalId, pluginId: decl.pluginId, enabled: true, reason: "timeout" };
  }

  const nextVisiting = new Set(visiting);
  nextVisiting.add(logicalId);
  const flightKey = `${logicalId}:${actor}:${opts.force ? "f" : "n"}`;
  const flight: EnsureFlight = { promise: null as any, timedOut: false };
  const notifyBackgroundDone = async (row: any, partial: boolean): Promise<void> => {
    if (!flight.timedOut) return;
    try {
      const { sendToUser } = await import("../ws/index.js");
      sendToUser(actor, {
        type: "playlist:generated",
        playlistId: logicalId,
        physicalId: row?.id ?? physicalPlaylistId(logicalId, actor),
        partial,
      });
    } catch {
      /* WS 不可用不影响生成结果 */
    }
  };
  const run = async (): Promise<UserPlaylistResult> => {
    try {
      const startedAt = new Date().toISOString();
      markUserPlaylistState(logicalId, actor, { status: "generating", startedAt });
      // 批量任务忙时先短暂让路,再对 SQLITE_BUSY 做应用层重试(2026-12-24 SQLite 并发优化)。
      await waitForBatchIdle(400);
      const genRes = await withSqliteBusyRetry(`SMART-SHUFFLE ${logicalId}`, () =>
        generateForUser(actor, {
          logicalId,
          force: !!opts.force,
          deadline,
          visiting: nextVisiting,
          depth: depth + 1,
        }),
      );
      const row = getUserCopyRow(logicalId, actor);
      const genPartial = !!(genRes && typeof genRes === "object" && (genRes as any).partial);
      const partial = genPartial || (row ? (requirePlayable ? !hasPlayableContent(row.id) : false) : true);
      const genStatus =
        genRes && typeof genRes === "object" && ((genRes as any).status === "generating" || (genRes as any).status === "ready")
          ? ((genRes as any).status as "generating" | "ready")
          : null;
      if (depth === 0 && genStatus === "ready") backgroundContinueCount.delete(flightKey);
      // 请求已超时且生成器因预算中断(如今日漫游返回 generating):后台用更宽预算续跑一次,
      // 完成后经 WS 通知该用户刷新(最多续跑 2 次,避免慢生成无限自触发)。
      if (depth === 0 && flight.timedOut && genStatus === "generating") {
        const n = backgroundContinueCount.get(flightKey) || 0;
        if (n < 2) {
          backgroundContinueCount.set(flightKey, n + 1);
          void ensureUserPlaylist(logicalId, actor, {
            force: true,
            deadline: Date.now() + BACKGROUND_CONTINUE_BUDGET_MS,
          }).then(async (r) => {
            if (!r?.ok) return;
            try {
              const { sendToUser } = await import("../ws/index.js");
              sendToUser(actor, {
                type: "playlist:generated",
                playlistId: logicalId,
                physicalId: r.physicalId,
                partial: !!r.partial,
              });
            } catch { /* WS 不可用不影响生成 */ }
          }).catch(() => { /* 后台续跑失败由下次请求重试 */ });
        }
      }
      if (row) {
        // 后台续跑完成:统一落 ready(除非生成器明确仍在 generating);历史缺失由 partial 标记。
        const status = genStatus === "generating" ? "generating" : "ready";
        markUserPlaylistState(logicalId, actor, {
          status,
          completedAt: status === "ready" ? new Date().toISOString() : null,
          lastGeneratedAt: new Date().toISOString(),
          partial,
        });
      }
      if (!row) {
        markUserPlaylistState(logicalId, actor, { status: "failed", completedAt: new Date().toISOString(), partial: true });
        await notifyBackgroundDone(null, true);
        return { ok: false, logicalId, pluginId: decl.pluginId, enabled: true, reason: "generated_missing" };
      }
      await notifyBackgroundDone(row, partial);
      return {
        ok: true,
        logicalId,
        physicalId: row.id,
        row,
        pluginId: decl.pluginId,
        enabled: true,
        generated: true,
        partial,
      };
    } catch (e: any) {
      const msg = e instanceof Error ? e.message : String(e ?? "");
      log.warn(`generateForUser 失败(${logicalId}, user=${actor}): ${msg}`);
      markUserPlaylistState(logicalId, actor, { status: "failed", completedAt: new Date().toISOString(), partial: true });
      const row = getUserCopyRow(logicalId, actor);
      await notifyBackgroundDone(row, true);
      if (row) {
        return {
          ok: true,
          logicalId,
          physicalId: row.id,
          row,
          pluginId: decl.pluginId,
          enabled: true,
          partial: true,
          reason: "generate_error",
        };
      }
      return { ok: false, logicalId, pluginId: decl.pluginId, enabled: true, reason: "generate_error" };
    }
  };

  // 同请求(非 force)single-flight:同一 logical:user 共享一次生成。
  // 请求级共享 deadline:到点立即返回(timeout/旧内容 partial),后台生成继续,
  // 完成后经 WS playlist:generated 定向通知该用户。
  if (!opts.force && inFlight.has(flightKey)) {
    const existingFlight = inFlight.get(flightKey)!;
    const waited = await waitFlightWithinDeadline(existingFlight, deadline);
    if (waited) return waited;
    existingFlight.timedOut = true;
    return timeoutResult(logicalId, actor, decl, requirePlayable);
  }
  const p = run().finally(() => {
    if (inFlight.get(flightKey)?.promise === p) inFlight.delete(flightKey);
  });
  flight.promise = p;
  if (!opts.force) inFlight.set(flightKey, flight);
  const waited = await waitFlightWithinDeadline(flight, deadline);
  if (waited) return waited;
  flight.timedOut = true;
  return timeoutResult(logicalId, actor, decl, requirePlayable);
}

/**
 * 删除某用户的全部插件托管物理副本及其用户状态/待匹配任务/收藏/推荐池(用户删除清理钩子)。
 * 普通自建歌单由调用方自行清理。返回删除的副本行数。
 */
export function cleanupUserPluginCopies(userId: string): { playlists: number } {
  const uid = String(userId || "").trim();
  if (!uid) return { playlists: 0 };
  try {
    const rows = sqlite
      .prepare("SELECT id FROM playlists WHERE owner_id = ? AND COALESCE(plugin_logical_id, '') != ''")
      .all(uid) as { id: string }[];
    let removed = 0;
    // 统一复用级联删除(条目/收藏/学习进度/封面占用/待匹配/推荐池),避免口径漂移。
    for (const r of rows) {
      if (deletePlaylistCascade(r.id)) removed++;
    }
    try {
      sqlite.prepare("DELETE FROM plugin_playlist_user_state WHERE user_id = ?").run(uid);
    } catch {
      /* 旧库可能无该表 */
    }
    try {
      sqlite.prepare("DELETE FROM keyword_roam_user_state WHERE user_id = ?").run(uid);
    } catch {
      /* 旧库可能无该表 */
    }
    return { playlists: removed };
  } catch (e: any) {
    log.warn(`清理用户插件副本失败(${uid}): ${e?.message || e}`);
    return { playlists: 0 };
  }
}

/** 插件卸载/声明失效清理:删除 plugin_logical_id 已不再被任何已安装插件声明的物理副本
 *  (及其关联行)。仅在插件卸载后调用,避免误删仍被声明(含停用插件)的副本。
 *  返回删除的副本行数。 */
export function pruneUndeclaredPluginPlaylists(): { playlists: number } {
  let removed = 0;
  try {
    const rows = sqlite
      .prepare("SELECT id, plugin_logical_id FROM playlists WHERE COALESCE(plugin_logical_id, '') != ''")
      .all() as Array<{ id: string; plugin_logical_id: string }>;
    const removedLogical = new Set<string>();
    for (const r of rows) {
      if (isDeclaredLogicalPlaylist(r.plugin_logical_id)) continue;
      // 统一复用级联删除(条目/收藏/学习进度/封面占用/待匹配/推荐池)。
      if (deletePlaylistCascade(r.id)) {
        removed++;
        removedLogical.add(r.plugin_logical_id);
      }
    }
    // 逻辑 id 已不再被任何插件声明 → 清理其覆盖配置/用户状态/推荐池引用并重算保留期。
    for (const logicalId of removedLogical) {
      try {
        sqlite.prepare("DELETE FROM plugin_playlist_user_state WHERE logical_id = ?").run(logicalId);
      } catch {
        /* 旧库可能无该表 */
      }
      try {
        sqlite.prepare("DELETE FROM recommend_pool WHERE source_type = 'playlist' AND source_id = ?").run(logicalId);
      } catch {
        /* 旧库可能无该表 */
      }
      try {
        onPlaylistRemoved(logicalId);
      } catch {
        /* 覆盖清理失败不影响卸载 */
      }
    }
  } catch (e: any) {
    log.warn(`清理失效插件歌单失败: ${e?.message || e}`);
  }
  return { playlists: removed };
}

/** 归一为 drizzle 行长形状(路由层按 camelCase 字段读取)。 */
export function getPlaylistDrizzleRow(id: string): any | null {
  try {
    return db.select().from(playlists).where(eqDrizzle(playlists.id, id)).get() || null;
  } catch {
    return null;
  }
}

export interface ResolvedPlaylistTarget {
  ok: boolean;
  logicalId?: string;
  physicalId?: string;
  row?: any;
  isCopy?: boolean;
  reason?: string;
}

/**
 * 上层路由统一入口:解析普通歌单 id 或插件用户级逻辑 id。
 *  - 插件用户级逻辑/物理 id → ensureUserPlaylist(按 actor 解析到本人副本)
 *  - 普通歌单 → 原样返回(id 存在,由调用方按 owner/可见性校验)
 */
export async function resolvePlaylistForActor(
  playlistId: string,
  actorUserId: string | null | undefined,
  opts: EnsureOpts = {},
): Promise<ResolvedPlaylistTarget> {
  const raw0 = String(playlistId || "").trim();
  // 路径参数中的物理 id 可能含 ':' 并被 encodeURIComponent 编码(如 pl-kw-xxx%3Au1);
  // 这里统一安全解码,查询参数/已解码的普通 id 解码后不变。
  let raw = raw0;
  try {
    raw = decodeURIComponent(raw0);
  } catch {
    raw = raw0;
  }
  if (!raw) return { ok: false, reason: "empty_playlist_id" };
  if (isDeclaredLogicalPlaylist(toLogicalPlaylistId(raw))) {
    const r = await ensureUserPlaylist(raw, actorUserId, opts);
    if (!r.ok) return { ok: false, logicalId: r.logicalId, physicalId: r.physicalId, row: r.row, isCopy: true, reason: r.reason };
    // 路由层按 drizzle camelCase 字段读取(ownerId/isPublic/pluginLogicalId ...)
    const row = (r.physicalId && getPlaylistDrizzleRow(r.physicalId)) || r.row;
    return { ok: true, logicalId: r.logicalId, physicalId: r.physicalId, row, isCopy: true };
  }
  try {
    const row = getPlaylistDrizzleRow(raw);
    if (!row) return { ok: false, reason: "not_found" };
    return { ok: true, physicalId: row.id, row, isCopy: !!row.pluginLogicalId };
  } catch {
    return { ok: false, reason: "not_found" };
  }
}
