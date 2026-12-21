// ==================== 固定推荐歌单注册表与统一 ensure ====================
//
// 插件无用户主语的推荐歌单(首页固定卡/组合歌单/类合等)统一为「逻辑 id + 每用户
// 物理副本」:逻辑 id 由已安装插件(含停用)的 manifest.homePlaylistId(s) 或
// impl.isDeclaredUserPlaylist 声明;物理副本 `<logicalId>:<userId>`。
//
// 本模块提供:
//   isFixedRecommendPlaylist(id)  — 逻辑 id 或用户级物理副本 id 均受固定推荐保护
//   ensureHomePlaylist(id, actorUserId, opts) — 按 actor 确保本人物理副本存在且有可播
//     内容;先查已有行,缺失/空时进程内直调启用插件 generateForUser 钩子(不经
//     runPluginJob,不轮询 90s);停用插件冻结保留已有行、不生成。
//
// 契约:
//   - 核心其它代码一律不得写死 pl-daily-* 等字面量;识别只经身份注册表(含停用插件);
//   - 固定推荐逻辑 id 与用户级物理副本不可被删除/改名(由上层按本模块判定)。

import { sqlite } from "../../db/index.js";
import { isDeclaredLogicalPlaylist } from "../smartShuffle/identity.js";
import {
  ENSURE_BUDGET_MS,
  ensureUserPlaylist,
  getUserCopyRow,
  hasPlayableContent,
  isUserPlaylistFreshToday,
  parsePhysicalPlaylistId,
  physicalPlaylistId,
} from "../smartShuffle/userPlaylists.js";

/** 某 id 是否固定推荐歌单(声明逻辑 id 或用户级物理副本 id)。 */
export function isFixedRecommendPlaylist(id: string): boolean {
  const raw = String(id || "").trim();
  if (!raw) return false;
  if (isDeclaredLogicalPlaylist(raw)) return true;
  return !!parsePhysicalPlaylistId(raw);
}

export { hasPlayableContent };

export interface EnsureResult {
  ok: boolean;
  reason?: string;
  triggered?: boolean;
  logicalId?: string;
  physicalId?: string;
  partial?: boolean;
}

async function waitForRow(physicalId: string, deadline: number): Promise<any | null> {
  for (;;) {
    const row = sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(physicalId) as any;
    if (row && hasPlayableContent(physicalId)) return row;
    if (Date.now() >= deadline) return row || null;
    await new Promise((r) => setTimeout(r, 200));
  }
}

export interface EnsureHomeOpts {
  force?: boolean;
  /** 请求级共享 deadline(绝对时间戳 ms);缺省为当前时间 + 1800ms。 */
  deadline?: number;
  /** 兼容旧调用:无 deadline 时的等待上限。 */
  timeoutMs?: number;
}

/**
 * 确保固定推荐/用户级逻辑歌单对 actor 的物理副本存在且有可播内容。
 * actorUserId 必传(HTTP 当前用户 / 队列 owner / Flows 流程 owner / 任务参数)。
 */
export async function ensureHomePlaylist(
  playlistId: string,
  actorUserId: string | null | undefined,
  opts: EnsureHomeOpts = {},
): Promise<EnsureResult> {
  const raw = String(playlistId || "").trim();
  if (!raw) return { ok: false, reason: "非固定推荐歌单,不做自动生成" };
  const physical = parsePhysicalPlaylistId(raw);
  const logicalId = physical ? physical.logicalId : raw;
  if (!physical && !isDeclaredLogicalPlaylist(logicalId)) {
    return { ok: false, reason: "非固定推荐歌单,不做自动生成" };
  }
  const actor = String(actorUserId || "").trim();
  if (!actor) {
    return { ok: false, reason: "缺少 actorUserId,无法解析用户级固定推荐歌单", logicalId };
  }
  if (physical && physical.userId !== actor) {
    return { ok: false, logicalId, physicalId: raw, reason: "跨用户访问固定推荐歌单被拒绝" };
  }

  const physId = physical ? raw : physicalPlaylistId(logicalId, actor);
  if (!opts.force) {
    const existing = getUserCopyRow(logicalId, actor);
    if (existing && hasPlayableContent(existing.id) && isUserPlaylistFreshToday(logicalId, actor)) {
      return { ok: true, logicalId, physicalId: existing.id };
    }
  }

  const deadline = opts.deadline ?? Date.now() + Math.min(opts.timeoutMs ?? ENSURE_BUDGET_MS, 90000);
  const res = await ensureUserPlaylist(logicalId, actor, {
    force: !!opts.force,
    deadline,
    requirePlayable: true,
  });
  if (res.ok) {
    return {
      ok: true,
      triggered: !!res.generated,
      logicalId,
      physicalId: res.physicalId || physId,
      partial: !!res.partial,
    };
  }
  const reasonMap: Record<string, string> = {
    timeout: "等待生成超时(推荐歌单仍在后台生成中),可稍后重试",
    disabled_missing: "固定推荐歌单所属插件已停用且无已有副本",
    no_generator: "无可用插件生成该歌单(插件未启用?)",
    generate_error: "生成该歌单失败,请稍后重试",
    forbidden_cross_user: "跨用户访问固定推荐歌单被拒绝",
    no_actor: "缺少 actorUserId,无法解析用户级固定推荐歌单",
    generated_missing: "生成后仍未找到歌单行",
    dependency_cycle: "歌单生成依赖成环,已跳过",
  };
  // 生成钩子可能异步占位尚未落内容:在剩余预算内短暂等待行出现。
  if (Date.now() < deadline) {
    const row = await waitForRow(physId, deadline);
    if (row && hasPlayableContent(physId)) {
      return { ok: true, triggered: true, logicalId, physicalId: physId };
    }
  }
  return {
    ok: false,
    triggered: true,
    logicalId,
    physicalId: physId,
    reason: reasonMap[res.reason || ""] || `生成失败: ${res.reason || "unknown"}`,
  };
}
