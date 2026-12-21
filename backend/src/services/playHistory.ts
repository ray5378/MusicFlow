// ==================== 统一播放历史写入(recordPlay) ====================
//
// 播放历史由**服务端出流**记录,不采信设备侧上报的播放进度(用户 2026-12-21 纠偏):
//   - web / 客户端 / MA 三类认证拉流统一走 /rest/stream,服务端在出流那一刻就知道
//     「出了哪首歌给哪个用户」,直接记;MA 每播一首都带 format=raw 请求该端点。
//   - 投屏 / 群组由 QueueController 在 cast 成功(服务端把流推出去)时按队列归属
//     ownerUserId 记;这是服务端主动出流,同样不依赖设备回报的位置/时长。
//   - 服务端出流时只知道「出了哪首、出给谁」,不知道设备实际播了多久,故不做
//     min(60s,50%) 之类的进度阈值判定 —— 出流即一条播放。
//
// 去重:同用户同曲 10 分钟窗口内只刷新 played_at,不重复插入、不重复累加
//   songs.playCount;playCount 只在**新插入**时 +1。10min 窗口同时吸收 seek 重拉、
//   Range 多次请求、投屏重投 / 预取后正式播放等重复出流。
// 学习音频(kind=study)不写音乐历史(其进度走 /v1/study/progress)。

import { eq, and, gt, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { playHistory, songs } from "../db/schema.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("PLAY-HISTORY");

/** 出流去重窗口:与 /rest/scrobble 的历史口径一致(10 分钟)。 */
export const HISTORY_DEDUPE_WINDOW_MS = 10 * 60 * 1000;

export interface RecordPlayOpts {
  /** 触发来源(仅日志/观测,不影响去重):stream | cast | scrobble。 */
  trigger?: string;
}

/**
 * 服务端出流写入一条播放历史。返回 "inserted" | "refreshed" | "skipped"。
 * 去重:同用户同曲 10 分钟内已存在 → 只刷新 played_at,playCount 不重复累加。
 */
export function recordPlay(userId: string, songId: string, opts: RecordPlayOpts = {}): "inserted" | "refreshed" | "skipped" {
  const uid = String(userId || "").trim();
  const sid = String(songId || "").trim();
  if (!uid || !sid) return "skipped";
  try {
    const songRow = db.select({ id: songs.id, kind: songs.kind }).from(songs).where(eq(songs.id, sid)).get() as any;
    if (!songRow || songRow.kind === "study") return "skipped"; // 未入库/学习音频不写音乐历史
    const nowIso = new Date().toISOString();
    const windowStart = new Date(Date.now() - HISTORY_DEDUPE_WINDOW_MS).toISOString();
    const existing = db.select({ id: playHistory.id }).from(playHistory)
      .where(and(eq(playHistory.userId, uid), eq(playHistory.songId, sid), gt(playHistory.playedAt, windowStart)))
      .get();
    if (existing) {
      db.update(playHistory).set({ playedAt: nowIso }).where(eq(playHistory.id, existing.id)).run();
      return "refreshed";
    }
    db.insert(playHistory).values({ userId: uid, songId: sid, playedAt: nowIso }).run();
    db.update(songs).set({ playCount: sql`${songs.playCount} + 1` }).where(eq(songs.id, sid)).run();
    return "inserted";
  } catch (e: any) {
    log.warn(`recordPlay 失败(${uid}, ${sid}): ${e?.message || e}`);
    return "skipped";
  }
}
