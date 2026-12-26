// ==================== 内容确定性判官：锚点获取（L2/L5/L8） ====================
//
// 作用域：判官只对在线平台（web）音频生效。本地磁盘 / SMB / WebDAV 是自有可信音源，
// 不调用 judgeFile/judgeBuffer；它们的歌词/封面直接跳过 L1 与判官凭证。
//
// 在线 web 歌曲必须拿到「判官通过后的真实标签锚点」（无标签播放例外不产生锚点）：
//   1) 已缓存锚点（web 播放/预取/换源/远程即播判过）；
//   2) web 行已缓存到本地的文件（cachePath）：judgeFile 现判；
//   3) web 在线歌曲：只认锚点缓存；播放按需请求可短暂等待在途判官，列表封面不触发音频下载。
// 任何一步失败/无锚点 → 返回 null（调用方必须跳过，不写盘/不落库/不返回未验证内容）。
import { existsSync } from "node:fs";
import { judgeFile } from "./judge.js";
import { getRealTagsAnchor, rememberRealTags } from "./anchor.js";
import { isOnlineJudgeSong } from "./scope.js";
import type { ContentJudgeRealTags } from "./types.js";
import { resolveLocalFilePath } from "../source/networkInput.js";

export interface AnchorSongLike {
  id?: string | null;
  type?: string | null;
  path?: string | null;
  url?: string | null;
  cachePath?: string | null;
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  duration?: number | null;
  [k: string]: any;
}

export async function waitForRealTagsAnchor(
  songId: string | number | null | undefined,
  waitMs = 800,
): Promise<ContentJudgeRealTags | null> {
  const hit = getRealTagsAnchor(songId);
  if (hit) return hit;
  const deadline = Date.now() + Math.max(0, waitMs);
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    const h = getRealTagsAnchor(songId);
    if (h) return h;
  }
  return null;
}

export interface ResolveAnchorOptions {
  /** 判官用途（默认 play：要求真实标签齐全）。 */
  purpose?: "play" | "download";
  /** web 歌曲在途判官等待上限（ms；0 = 不等待，列表封面请求用）。 */
  waitMs?: number;
  /** 历史兼容字段：判官不再对 WebDAV 现判（本地/SMB/WebDAV 一律不经过判官）。 */
  allowWebdavFetch?: boolean;
}

/**
 * 非在线音源（本地 / SMB / WebDAV）的可信锚点：直接取曲库元数据，不读音频、不跑判官。
 * 仅用于歌词/封面候选的 L1 归属核对；缺标题或歌手时返回 null（宁可不取在线歌词/封面）。
 */
function trustedAnchorFromSong(song: AnchorSongLike): ContentJudgeRealTags | null {
  const title = String(song.title || "").trim();
  const artist = String(song.artist || "").trim();
  if (!title || !artist) return null;
  const dur = Number(song.duration);
  return {
    title,
    artist,
    album: String(song.album || "").trim(),
    albumArtist: String(song.albumArtist || "").trim(),
    trackNo: null,
    trackTotal: null,
    year: null,
    genre: "",
    lyric: "",
    hasCover: false,
    durationSec: Number.isFinite(dur) && dur > 0 ? dur : null,
  };
}

/** 解析一首歌的真实标签锚点；无锚点返回 null（fail-closed）。 */
export async function resolveSongRealTagsAnchor(
  song: AnchorSongLike | null | undefined,
  opts: ResolveAnchorOptions = {},
): Promise<ContentJudgeRealTags | null> {
  if (!song) return null;
  // 非在线音源（本地/SMB/WebDAV）：绝不调用判官；用曲库元数据作为可信锚点。
  if (!isOnlineJudgeSong(song)) {
    return trustedAnchorFromSong(song);
  }
  // 1) 已缓存锚点
  const cached = song.id ? getRealTagsAnchor(song.id) : null;
  if (cached) return cached;
  const purpose = opts.purpose || "play";
  const want = { title: song.title, artist: song.artist, album: song.album };
  // 2) 在线 web 行已缓存到本地的文件（cachePath）：judgeFile 现判
  try {
    const localPath = await resolveLocalFilePath(song as any);
    if (localPath && existsSync(localPath)) {
      // 锚点解析不属于「无标签允许播放」例外：无标签文件不得成为歌词/封面锚点或写库。
      const v = await judgeFile(localPath, Number(song.duration) || 0, want, undefined, purpose, {
        allowTaglessPlayback: false,
      });
      if (!v.dead && v.realTags) {
        if (song.id) rememberRealTags(song.id, v.realTags, "file");
        return v.realTags;
      }
      return null;
    }
  } catch {
    /* 本地判官失败 → 继续尝试缓存/等待在途判官 */
  }
  // 3) web 在线歌曲：只认锚点缓存；按需播放可在途短暂等待
  if (song.id && (opts.waitMs ?? 0) > 0) {
    return waitForRealTagsAnchor(song.id, opts.waitMs);
  }
  return null;
}
