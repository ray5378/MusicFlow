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
// 去重:同用户同组(songs.group_id,无组兜底 song.id)10 分钟窗口内只刷新
//   played_at,不重复插入、不重复累加 songs.playCount;playCount 只在**新插入**时 +1。
//   10min 窗口同时吸收 seek 重拉、Range 多次请求、投屏重投、同曲换源连播。
// 学习音频(kind=study)不写音乐历史(其进度走 /v1/study/progress)。

import { eq, sql } from "drizzle-orm";
import type { Database } from "better-sqlite3";
import { db, sqlite } from "../db/index.js";
import { playHistory, songs } from "../db/schema.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("PLAY-HISTORY");

/** 出流去重窗口:与 /rest/scrobble 的历史口径一致(10 分钟)。 */
export const HISTORY_DEDUPE_WINDOW_MS = 10 * 60 * 1000;

/** 组内代表源优先级:local > smb > webdav > web(与播放优选/展示合并同口径)。 */
const SOURCE_PRIORITY_SQL = `CASE s.type WHEN 'local' THEN 0 WHEN 'smb' THEN 1 WHEN 'webdav' THEN 2 WHEN 'web' THEN 3 ELSE 4 END`;

export interface RecordPlayOpts {
  /** 触发来源(仅日志/观测,不影响去重):stream | cast | scrobble。 */
  trigger?: string;
}

/**
 * 服务端出流写入一条播放历史。返回 "inserted" | "refreshed" | "skipped"。
 * 去重:同用户同组 10 分钟内已存在 → 只刷新 played_at,playCount 不重复累加。
 */
export function recordPlay(userId: string, songId: string, opts: RecordPlayOpts = {}): "inserted" | "refreshed" | "skipped" {
  const uid = String(userId || "").trim();
  const sid = String(songId || "").trim();
  if (!uid || !sid) return "skipped";
  try {
    const songRow = db.select({ id: songs.id, kind: songs.kind, groupId: songs.groupId }).from(songs).where(eq(songs.id, sid)).get() as any;
    if (!songRow || songRow.kind === "study") return "skipped"; // 未入库/学习音频不写音乐历史
    const identity = songRow.groupId || sid;
    const nowIso = new Date().toISOString();
    const windowStart = new Date(Date.now() - HISTORY_DEDUPE_WINDOW_MS).toISOString();
    const existing = sqlite.prepare(`
      SELECT h.id FROM play_history h
      JOIN songs s ON s.id = h.song_id
      WHERE h.user_id = ? AND COALESCE(s.group_id, h.song_id) = ? AND h.played_at > ?
      LIMIT 1
    `).get(uid, identity, windowStart) as { id: number } | undefined;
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

/**
 * 删源前把关联播放历史改挂到同组存活源;组内全灭才删历史行。
 * 组级去重后历史行挂在首次入历史的那个源上,直接删会导致整组历史消失。
 */
export function reassignPlayHistoryBeforeDelete(target: Database, ids: string[]): void {
  const clean = ids.filter((x): x is string => !!x);
  if (clean.length === 0) return;
  const ph = clean.map(() => "?").join(",");
  const rows = target.prepare(`
    SELECT h.rowid AS rid, h.user_id, h.song_id, h.played_at, COALESCE(s.group_id, s.id) AS identity
    FROM play_history h JOIN songs s ON s.id = h.song_id
    WHERE h.song_id IN (${ph})
  `).all(...clean) as Array<{ rid: number; user_id: string; song_id: string; played_at: string; identity: string }>;
  if (rows.length === 0) return;
  const delSet = new Set(clean);
  const aliveByGroup = new Map<string, string>();
  const pickAlive = target.prepare(`
    SELECT s.id FROM songs s
    WHERE s.group_id = ? AND s.id NOT IN (${ph})
    ORDER BY ${SOURCE_PRIORITY_SQL}, s.id LIMIT 1
  `);
  const pickAliveByGroup = (group: string): string | undefined => {
    if (aliveByGroup.has(group)) return aliveByGroup.get(group);
    const row = pickAlive.get(group, ...clean) as { id: string } | undefined;
    aliveByGroup.set(group, row?.id || "");
    return row?.id;
  };
  const findSibling = target.prepare(`
    SELECT h.rowid AS rid, h.played_at FROM play_history h JOIN songs s ON s.id = h.song_id
    WHERE h.user_id = ? AND COALESCE(s.group_id, s.id) = ? AND h.rowid != ? LIMIT 1
  `);
  const updateRow = target.prepare("UPDATE play_history SET song_id = ? WHERE rowid = ?");
  const deleteRow = target.prepare("DELETE FROM play_history WHERE rowid = ?");
  for (const r of rows) {
    const alive = r.identity && !delSet.has(r.identity) ? pickAliveByGroup(r.identity) : undefined;
    if (!alive) {
      deleteRow.run(r.rid);
      continue;
    }
    // 存量同组重复行已存在时保留较新的一条,避免改挂后同一 (user,组) 出现重复历史。
    const sibling = findSibling.get(r.user_id, r.identity, r.rid) as { rid: number; played_at: string } | undefined;
    if (sibling && String(sibling.played_at || "") >= String(r.played_at || "")) {
      deleteRow.run(r.rid);
    } else {
      if (sibling) deleteRow.run(sibling.rid);
      updateRow.run(alive, r.rid);
    }
  }
}
