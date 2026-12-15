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

/** 删除歌单及其全部关联行（歌单条目 / 收藏 / 学习播放进度），事务内完成。返回歌单是否存在。 */
export function deletePlaylistCascade(playlistId: string): boolean {
  const id = String(playlistId ?? "");
  if (!id) return false;
  const tx = sqlite.transaction(() => {
    const exists = sqlite.prepare(`SELECT id FROM playlists WHERE id = ?`).get(id);
    if (!exists) return false;
    // 外键引用表（无 ON DELETE CASCADE，必须先删引用行）。
    sqlite.prepare(`DELETE FROM playlist_favorites WHERE playlist_id = ?`).run(id);
    sqlite.prepare(`DELETE FROM study_playlist_progress WHERE playlist_id = ?`).run(id);
    sqlite.prepare(`DELETE FROM playlist_songs WHERE playlist_id = ?`).run(id);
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
  }
  return removed;
}
