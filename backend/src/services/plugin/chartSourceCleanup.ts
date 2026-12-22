// 一次性清理:历史导入/同步把榜单平台自身(Apple Music / 华为音乐 / 各榜单插件)
// 当成可播来源入库的 web 歌曲。它们没有真实直链,只会让歌单行显示成平台徽标。
// 这里按 deadSongPurge 的安全顺序:先把歌单条目转未匹配并回填 external_* 快照,
// 再删收藏/历史/进度/音频分析等引用,最后删 songs 行并清理孤儿专辑/艺人。
import { sqlite } from "../../db/index.js";
import { listRegistered } from "../../plugins/registry.js";
import { isChartRecommenderManifest } from "./chartRecommender.js";
import { deleteAnalysis } from "../audio/analysisStore.js";
import { deleteSongCover } from "../playlistCover.js";
import { deleteSongLyric } from "../lyricsStore.js";
import { cleanupOrphans } from "../source/scanner.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("chart-source-cleanup");
const MIGRATION_KEY = "plugin.chart-recommender-source.cleanup.v2";
export const CHART_UNMATCHED_REASON = "曲库中未找到";

export interface ChartSourceCleanupResult {
  skipped: boolean;
  scanned: number;
  cleanedSongs: number;
  convertedEntries: number;
  backfilledReasons: number;
  errors: number;
}

/** 从 source_data / fingerprint 还原榜单平台外部键(如 apple:123 / huawei:456)。 */
function deriveExternalSongId(row: any): string | null {
  try {
    const sd = row?.source_data ? JSON.parse(String(row.source_data)) : null;
    if (sd && typeof sd === "object") {
      const source = typeof sd.source === "string" ? sd.source.trim() : "";
      const remoteId = sd.remoteId != null ? String(sd.remoteId).trim() : "";
      if (source && remoteId) return `${source}:${remoteId}`;
    }
  } catch { /* 坏 JSON 回退 fingerprint */ }
  const fp = typeof row?.fingerprint === "string" ? row.fingerprint : "";
  const sep = fp.indexOf(":");
  if (sep >= 0) {
    const rest = fp.slice(sep + 1).trim();
    if (rest) return rest;
  }
  return null;
}

function markDone(): void {
  const now = new Date().toISOString();
  sqlite.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, '1', ?)
     ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at`,
  ).run(MIGRATION_KEY, now);
}

/** 清理榜单平台自身来源的 web 歌曲 → 歌单条目转未命中占位。
 *  幂等:成功后写 settings 标记,默认只跑一次;force 供测试/手动重跑。 */
export function runChartRecommenderSourceCleanup(opts?: { force?: boolean; pluginIds?: string[] }): ChartSourceCleanupResult {
  const result: ChartSourceCleanupResult = {
    skipped: false, scanned: 0, cleanedSongs: 0, convertedEntries: 0, backfilledReasons: 0, errors: 0,
  };
  try {
    if (!opts?.force) {
      const done = sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(MIGRATION_KEY) as any;
      if (done?.value === "1") {
        result.skipped = true;
        return result;
      }
    }
    // 顺手补齐历史占位条目的未命中原因(旧榜单同步写入时该列为 NULL,前端虽兜底显示
    // “未命中”,但后端导出/统计口径应与 gmdl 歌单一致)。
    const backfill = sqlite.prepare(
      `UPDATE playlist_songs
          SET unavailable_reason = ?
        WHERE playable = 0 AND song_id IS NULL
          AND (unavailable_reason IS NULL OR unavailable_reason = '')`,
    ).run(CHART_UNMATCHED_REASON);
    result.backfilledReasons = Number(backfill.changes || 0);
    const ids = (opts?.pluginIds && opts.pluginIds.length
      ? opts.pluginIds
      : listRegistered().filter((p) => isChartRecommenderManifest(p.manifest)).map((p) => p.manifest.id)
    ).filter(Boolean);
    // 插件尚未发现/注册时不要写完成标记,留给下次启动重试。
    if (!ids.length) return result;

    const ph = ids.map(() => "?").join(",");
    const fpConds = ids.map(() => "fingerprint LIKE ?").join(" OR ");
    const rows = sqlite.prepare(
      `SELECT id, title, artist, album, duration, fingerprint, source_data, plugin_entry
         FROM songs
        WHERE type = 'web' AND (plugin_entry IN (${ph}) OR ${fpConds})`,
    ).all(...ids, ...ids.map((id) => `${id}:%`)) as any[];
    result.scanned = rows.length;
    if (!rows.length) {
      markDone();
      return result;
    }

    // audio_analysis 有 FK 且自带事务:必须先于 songs 行删除,不能放进下面的大事务。
    for (const r of rows) {
      try { deleteAnalysis(String(r.id)); } catch (e: any) {
        log.warn(`删音频分析失败(忽略): ${String(e?.message || e)}`, { songId: r.id });
      }
    }

    const updEntries = sqlite.prepare(
      `UPDATE playlist_songs
          SET song_id = NULL,
              playable = 0,
              unavailable_reason = ?,
              external_song_id = COALESCE(external_song_id, ?),
              external_title = COALESCE(NULLIF(external_title, ''), ?),
              external_artist = COALESCE(external_artist, ?),
              external_album = COALESCE(external_album, ?),
              external_duration = COALESCE(external_duration, ?)
        WHERE song_id = ?`,
    );
    const delFav = sqlite.prepare("DELETE FROM user_favorite_songs WHERE song_id = ?");
    const delHistory = sqlite.prepare("DELETE FROM play_history WHERE song_id = ?");
    const delStudy = sqlite.prepare("DELETE FROM study_progress WHERE song_id = ?");
    const delStudyPlaylist = sqlite.prepare("DELETE FROM study_playlist_progress WHERE song_id = ?");
    const delRating = sqlite.prepare("DELETE FROM user_ratings WHERE item_type = 'song' AND item_id = ?");
    // 下载尝试台账是懒建表(未跑过下载时可能不存在),存在才清。
    let delAttempts: { run: (key: string) => unknown } | null = null;
    try {
      delAttempts = sqlite.prepare("DELETE FROM fetch_download_attempts WHERE song_key = ?");
    } catch { /* 表未创建 */ }
    const delSong = sqlite.prepare("DELETE FROM songs WHERE id = ?");

    const tx = sqlite.transaction(() => {
      for (const r of rows) {
        const sid = String(r.id);
        const extId = deriveExternalSongId(r);
        const durationMs = Number(r.duration) > 0 ? Math.round(Number(r.duration) * 1000) : null;
        const u = updEntries.run(
          CHART_UNMATCHED_REASON,
          extId,
          r.title ?? "",
          r.artist ?? "",
          r.album ?? "",
          durationMs,
          sid,
        );
        result.convertedEntries += Number(u.changes || 0);
        delFav.run(sid);
        delHistory.run(sid);
        delStudy.run(sid);
        delStudyPlaylist.run(sid);
        delRating.run(sid);
        delAttempts?.run(sid);
        const d = delSong.run(sid);
        result.cleanedSongs += Number(d.changes || 0);
      }
    });
    tx();

    for (const r of rows) {
      const sid = String(r.id);
      try {
        deleteSongCover(sid);
        deleteSongLyric(sid);
      } catch (e: any) {
        log.warn(`删封面/歌词失败(忽略): ${String(e?.message || e)}`, { songId: sid });
      }
    }
    try { cleanupOrphans(); } catch (e: any) {
      log.warn(`清理孤儿专辑/艺人失败(忽略): ${String(e?.message || e)}`);
    }
    markDone();
    log.info(`[chart-source-cleanup] 清理榜单平台自身来源 web 歌曲 ${result.cleanedSongs} 首，歌单条目转未匹配 ${result.convertedEntries} 条`);
  } catch (e: any) {
    result.errors++;
    log.warn(`[chart-source-cleanup] 清理失败(下次启动重试): ${String(e?.message || e)}`);
  }
  return result;
}
