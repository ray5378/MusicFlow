// ==================== 学习歌单导入核心（批量子进程可复用） ====================
//
// 主进程只负责把上传文件流式落临时文件；这里在批量子进程里：
//   ① 第一遍流式校验文件结构、歌单数上限，不写库；
//   ② 第二遍逐歌单解析/建库/合并/重建计数，并上报进度。
// 峰值内存只与当前单个歌单块有关，与文件里的歌单总数无关。
import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { playlists, playlistSongs, songs, studyPlaylistFolders, mediaSources } from "../../db/schema.js";
import { refreshPlaylistCounts } from "../plugin/shared.js";
import { ensureStudySong, getStudySource, type StudySourceRow } from "./browse.js";
import { streamStudyPlaylistsFromFile, STUDY_IMPORT_MAX_TRACKS } from "./playlistStream.js";

export const STUDY_EXPORT_APP = "MusicFlow-StudyPlaylists";
export const STUDY_IMPORT_MAX_PLAYLISTS = 200;

const FOLDER_NAME_MAX = 60;

/** 文件夹路径:用 / 分隔多级目录,空段与首尾斜杠会被清理。 */
export function normalizeFolderPath(raw: unknown): string {
  return String(raw ?? "")
    .split("/")
    .map((s) => s.trim().slice(0, FOLDER_NAME_MAX))
    .filter(Boolean)
    .slice(0, 12)
    .join("/");
}

/** 文件夹按 owner 隔离;支持 a/b 多级路径,逐级补齐父目录,存在即幂等。 */
export function ensureStudyFolder(ownerId: string, rawName: unknown): string {
  const path = normalizeFolderPath(rawName);
  if (!path || !ownerId) return path;
  let acc = "";
  for (const seg of path.split("/")) {
    acc = acc ? `${acc}/${seg}` : seg;
    const found = db.select().from(studyPlaylistFolders)
      .where(and(eq(studyPlaylistFolders.ownerId, ownerId), eq(studyPlaylistFolders.name, acc))).get();
    if (!found) {
      const now = new Date().toISOString();
      db.insert(studyPlaylistFolders).values({ ownerId, name: acc, createdAt: now, updatedAt: now }).run();
    }
  }
  return path;
}

/** 与旧路由一致的列表提取口径（旧客户端 JSON 包装体校验用）。 */
export function studyImportListOf(raw: any): any[] {
  return Array.isArray(raw?.playlists) ? raw.playlists : (Array.isArray(raw?.tracks) ? [raw] : []);
}

/** 并发受限的 map:导入时批量重入库需要读远程文件头,不能无限并发。 */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      out[idx] = await fn(items[idx]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function findStudySourceByName(name: string): StudySourceRow | null {
  if (!name) return null;
  const row = db.select().from(mediaSources)
    .where(and(eq(mediaSources.kind, "study"), eq(mediaSources.name, name))).get();
  if (!row) return null;
  let config: any = {};
  try { config = JSON.parse(row.config || "{}"); } catch { config = {}; }
  return { id: row.id, name: row.name, type: row.type, config };
}

/**
 * 导入曲目 → 本库 songId。解析顺序:
 *   1) songId 同库命中(导出后再导入最快);
 *   2) sourceId/sourceName + relPath 重入库(换库/换源 id 后仍能恢复);
 *   3) 源 + 标题 + 目录兜底(源不可达但歌曲已在库)。
 */
async function resolveImportTrack(track: any): Promise<string> {
  const songId = String(track?.songId || "").trim();
  if (songId) {
    const found = db.select({ id: songs.id }).from(songs)
      .where(and(eq(songs.id, songId), eq(songs.kind, "study"))).get();
    if (found) return found.id;
  }
  const relPath = String(track?.relPath || "").trim();
  const sourceId = String(track?.sourceId || "").trim();
  if (relPath) {
    let source: StudySourceRow | null = null;
    if (sourceId) {
      try { source = getStudySource(sourceId); } catch { source = null; }
    }
    if (!source) source = findStudySourceByName(String(track?.sourceName || "").trim());
    if (source) {
      try {
        const song = await ensureStudySong(source, relPath);
        return song.id;
      } catch { /* 源不可达/文件已删:继续走标题兜底 */ }
    }
  }
  const title = String(track?.title || "").trim();
  if (!title) return "";
  const relDir = String(track?.relDir || (relPath.includes("/") ? relPath.slice(0, relPath.lastIndexOf("/")) : "")).trim();
  const conds: any[] = [eq(songs.kind, "study"), eq(songs.title, title)];
  if (sourceId) conds.push(eq(songs.sourceId, sourceId));
  if (relDir) conds.push(eq(songs.relDir, relDir));
  const row = db.select({ id: songs.id }).from(songs).where(and(...conds)).get();
  return row?.id || "";
}

export interface StudyImportOptions {
  userId: string;
  folder?: unknown;
  signal?: AbortSignal;
  onProgress?: (payload: any) => void;
}

export interface StudyImportResult {
  success: true;
  created: number;
  merged: number;
  trackCount: number;
  matched: number;
  unmatched: number;
  playlists: Array<{ id: string; name: string; added: number; unmatched: number }>;
}

export async function importStudyPlaylistsFromFile(
  filePath: string,
  opts: StudyImportOptions,
): Promise<StudyImportResult> {
  const userId = opts.userId;
  // 第一遍：校验结构/数量上限，避免半途失败留下脏歌单或空文件夹。
  let playlistCount = 0;
  for await (const _pl of streamStudyPlaylistsFromFile(filePath, { signal: opts.signal })) {
    playlistCount++;
    if (playlistCount > STUDY_IMPORT_MAX_PLAYLISTS) {
      throw new Error(`单次最多导入 ${STUDY_IMPORT_MAX_PLAYLISTS} 个学习歌单`);
    }
  }
  if (playlistCount === 0) throw new Error("不是有效的学习歌单文件");

  // 在子目录(文件夹)内发起导入时,歌单直接归入该文件夹;根目录导入不改变已有歌单归属。
  const targetFolder = ensureStudyFolder(userId, opts.folder);
  // 同名合并按「忽略大小写」匹配，与创建/重命名的唯一性口径一致。
  // 一次载入当前用户的学习歌单并在新建时同步更新，避免每个歌单都全量查询一遍。
  const existingRows = db.select().from(playlists)
    .where(and(eq(playlists.kind, "study"), eq(playlists.ownerId, userId))).all();
  const byName = new Map<string, typeof existingRows[number]>();
  for (const p of existingRows) {
    const key = String(p.name || "").trim().toLocaleLowerCase();
    if (!byName.has(key)) byName.set(key, p);
  }

  let created = 0;
  let merged = 0;
  let totalTracks = 0;
  let matched = 0;
  let unmatched = 0;
  const results: Array<{ id: string; name: string; added: number; unmatched: number }> = [];
  let index = 0;

  for await (const rawPl of streamStudyPlaylistsFromFile(filePath, { signal: opts.signal })) {
    if (opts.signal?.aborted) throw new Error("学习歌单导入已取消");
    const name = (String(rawPl.name || "").trim() || `导入的学习歌单 ${index + 1}`).slice(0, 120);
    const tracks: any[] = Array.isArray(rawPl.tracks) ? rawPl.tracks.slice(0, STUDY_IMPORT_MAX_TRACKS) : [];
    totalTracks += tracks.length;

    const nameKey = name.toLocaleLowerCase();
    let pl = byName.get(nameKey);
    let isNew = false;
    if (!pl) {
      const id = `pl-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 6)}`;
      db.insert(playlists).values({
        id, name, ownerId: userId, kind: "study",
        isPublic: 0, comment: String(rawPl.comment || ""), folder: targetFolder,
      }).run();
      pl = db.select().from(playlists).where(eq(playlists.id, id)).get()!;
      byName.set(nameKey, pl);
      isNew = true;
    } else if (targetFolder && (pl.folder || "") !== targetFolder) {
      // 同名歌单已存在时,跟随本次导入位置移入目标文件夹。
      db.update(playlists).set({ folder: targetFolder, updatedAt: new Date().toISOString() })
        .where(eq(playlists.id, pl.id)).run();
    }

    const existing = new Set(
      db.select({ sid: playlistSongs.songId }).from(playlistSongs)
        .where(eq(playlistSongs.playlistId, pl.id)).all().map((r) => r.sid).filter(Boolean) as string[],
    );
    let pos = db.select({ n: sql<number>`count(*)` }).from(playlistSongs)
      .where(eq(playlistSongs.playlistId, pl.id)).get()?.n ?? 0;

    const resolved = await mapLimit(tracks, 4, (t) => resolveImportTrack(t));
    let added = 0;
    let missed = 0;
    for (const songId of resolved) {
      if (!songId) { missed++; continue; }
      matched++;
      if (existing.has(songId)) continue;
      db.insert(playlistSongs).values({ playlistId: pl.id, songId, position: pos++, playable: 1 }).run();
      existing.add(songId);
      added++;
    }
    unmatched += missed;
    refreshPlaylistCounts(pl.id);
    if (isNew) created++; else merged++;
    results.push({ id: pl.id, name: pl.name, added, unmatched: missed });
    index++;
    opts.onProgress?.({ stage: "study-import", done: index, total: playlistCount, current: name });
  }

  return {
    success: true,
    created,
    merged,
    trackCount: totalTracks,
    matched,
    unmatched,
    playlists: results,
  };
}
