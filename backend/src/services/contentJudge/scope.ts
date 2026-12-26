// ==================== 内容确定性判官：作用域（仅在线平台） ====================
//
// 判官只针对「在线平台」来源的音频内容（web 歌曲行 / web: 路径 / 远程即播 / 在线下载候选）。
// 本地磁盘、SMB、WebDAV 属于用户自有/可信音源：播放、预取、标签修复、歌词/封面锚点解析
// 一律不调用判官（judgeFile/judgeBuffer），避免用在线内容判据拦截自有曲库。
export function isOnlineJudgeSong(song: any): boolean {
  if (!song) return false;
  const type = String(song.type || "").trim().toLowerCase();
  if (type === "web") return true;
  const path = String(song.path || "");
  return path.startsWith("web:");
}
