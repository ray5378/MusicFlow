// ==================== 歌单级联删除（统一收口） ====================
//
// 背景（2026-12-16 A4）：`playlists` 被多张表以无 CASCADE 的外键引用：
//   - playlist_songs.playlist_id
//   - playlist_favorites.playlist_id
//   - study_playlist_progress.playlist_id
//
// 历史删除路径（REST /v1/playlist/:id、Subsonic deletePlaylist、插件 host.playlists.delete）
// 只删了 playlist_songs + playlists → 只要歌单被收藏过或有过学习播放进度，就抛
// `FOREIGN KEY constraint failed`（240 生产 playlist-cleaner 日志即此错）。
// 外键开启下必须先把所有引用行清掉再删主行，且整体放事务里避免中途失败留下半删状态。
import { sqlite } from "../db/index.js";
import { clearPlaylistCoverCache } from "./playlistCover.js";
import { onPlaylistRemoved } from "./smartShuffle/config.js";

/** 删除歌单及其全部关联行（歌单条目 / 收藏 / 学习播放进度），事务内完成。返回歌单是否存在。 */
export function deletePlaylistCascade(playlistId: string): boolean {
  const id = String(playlistId ?? "");
  if (!id) return false;
  let deletedRow: { id: string; plugin_logical_id: string | null } | undefined;
  const tx = sqlite.transaction(() => {
    const exists = sqlite
      .prepare(`SELECT id, plugin_logical_id FROM playlists WHERE id = ?`)
      .get(id) as { id: string; plugin_logical_id: string | null } | undefined;
    if (!exists) return false;
    deletedRow = exists;
    // 外键引用表（无 ON DELETE CASCADE，必须先删引用行）。
    // 同时清理插件歌单相关状态:待匹配任务/用户状态/recommend_pool 来源引用。
    sqlite.prepare(`DELETE FROM playlist_favorites WHERE playlist_id = ?`).run(id);
    sqlite.prepare(`DELETE FROM study_playlist_progress WHERE playlist_id = ?`).run(id);
    sqlite.prepare(`DELETE FROM playlist_songs WHERE playlist_id = ?`).run(id);
    try {
      sqlite.prepare(`DELETE FROM playlist_cover_claims WHERE playlist_id = ?`).run(id);
    } catch {
      /* 老库/极简单测无该表:忽略 */
    }
    try {
      sqlite.prepare(`DELETE FROM plugin_auto_match_jobs WHERE playlist_id = ?`).run(id);
    } catch {
      /* 老库/极简单测无该表:忽略 */
    }
    try {
      sqlite
        .prepare(`DELETE FROM recommend_pool WHERE source_type = 'playlist' AND source_id = ?`)
        .run(id);
    } catch {
      /* 忽略 */
    }
    sqlite.prepare(`DELETE FROM playlists WHERE id = ?`).run(id);
    return true;
  });
  const removed = tx();
  if (removed) {
    try {
      clearPlaylistCoverCache(id);
    } catch {
      /* 封面缓存清理失败不影响删除结果 */
    }
    // 普通歌单(非插件托管副本)被删除 → 清理其 playlistOverrides 并立即重算保留期清理历史。
    // 副本删除不影响逻辑 id 覆盖(其目标逻辑歌单仍存在)。
    if (!deletedRow?.plugin_logical_id) {
      try {
        onPlaylistRemoved(id);
      } catch {
        /* 覆盖清理失败不影响删除结果 */
      }
    }
  }
  return removed;
}
