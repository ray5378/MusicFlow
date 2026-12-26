// ==================== 内容确定性判官：锚点获取（L2/L5/L8） ====================
//
// 歌词/封面生命周期必须先拿到「判官通过后的真实标签锚点」：
//   1) 已缓存锚点（web 播放/预取/换源/远程即播判过；或之前本地判过）；
//   2) 本地直读文件（l: 本地曲库 / web cachePath）：judgeFile 现判；
//   3) WebDAV（w:）：整文件取回后 judgeBuffer 现判（仅允许远程取文件的调用方开启）；
//   4) web 在线歌曲：只认锚点缓存；播放按需请求可短暂等待在途判官，列表封面不触发音频下载。
// 任何一步失败/无锚点 → 返回 null（调用方必须跳过，不写盘/不落库/不返回未验证内容）。
import { existsSync } from "node:fs";
import { judgeBuffer, judgeFile } from "./judge.js";
import { getRealTagsAnchor, rememberRealTags } from "./anchor.js";
import type { ContentJudgeRealTags } from "./types.js";
import { resolveLocalFilePath } from "../source/networkInput.js";
import { parseSongPath } from "../../utils/localSourceProbe.js";
import { wdavCtxOfSource, wdavGetWhole } from "../fetch/wdavIO.js";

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
  /** 是否允许对 WebDAV 行整文件下载后现判（列表封面请求应关闭）。 */
  allowWebdavFetch?: boolean;
}

/** 解析一首歌的真实标签锚点；无锚点返回 null（fail-closed）。 */
export async function resolveSongRealTagsAnchor(
  song: AnchorSongLike | null | undefined,
  opts: ResolveAnchorOptions = {},
): Promise<ContentJudgeRealTags | null> {
  if (!song) return null;
  // 1) 已缓存锚点
  const cached = song.id ? getRealTagsAnchor(song.id) : null;
  if (cached) return cached;
  const purpose = opts.purpose || "play";
  const want = { title: song.title, artist: song.artist, album: song.album };
  // 2) 本地直读文件（l: 本地曲库 / web cachePath）
  try {
    const localPath = await resolveLocalFilePath(song as any);
    if (localPath && existsSync(localPath)) {
      const v = await judgeFile(localPath, Number(song.duration) || 0, want, undefined, purpose);
      if (!v.dead && v.realTags) {
        if (song.id) rememberRealTags(song.id, v.realTags, "file");
        return v.realTags;
      }
      return null;
    }
  } catch {
    /* 本地判官失败 → 继续尝试缓存/网络源 */
  }
  // 3) WebDAV：整文件取回后 judgeBuffer（仅允许时）
  if (opts.allowWebdavFetch !== false) {
    try {
      const parsed = parseSongPath(song.path || "");
      if (parsed && parsed.type === "w") {
        const ctx = wdavCtxOfSource(parsed.sourceId);
        if (ctx) {
          const buf = await wdavGetWhole(ctx, parsed.filePath);
          const v = await judgeBuffer(buf, Number(song.duration) || 0, want, undefined, purpose);
          if (!v.dead && v.realTags) {
            if (song.id) rememberRealTags(song.id, v.realTags, "file");
            return v.realTags;
          }
          return null;
        }
      }
    } catch {
      /* WebDAV 取回/判官失败 → 无锚点 */
    }
  }
  // 4) web 在线歌曲：只认锚点缓存；按需播放可在途短暂等待
  if (song.id && (opts.waitMs ?? 0) > 0) {
    return waitForRealTagsAnchor(song.id, opts.waitMs);
  }
  return null;
}
