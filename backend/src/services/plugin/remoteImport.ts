// ==================== Shared remote-playlist import (歌单 / 专辑共用) ====================
//
// 歌单搜索「加入库」与专辑搜索「加入库」是同一套流程:插件 playlistSongs 拉歌曲 →
// importOnlineSongs 入库(可播在线歌曲)→ 以「平台歌单」行 upsert(合成 sourceUrl 幂等,
// 重复导入=增量更新)→ replacePlaylistSongs 全量替换条目 + refreshPlaylistCounts。
//
// 两个入口(playlistSearch.ts 与 entitySearch.ts 的专辑导入)都走这里,消除跨模块重复。
// 核心只按 capability 查插件,不写死插件 id。

import { db } from "../../db/index.js";
import { playlists } from "../../db/schema.js";
import { eq, and } from "drizzle-orm";
import { importOnlineSongs } from "../source/online/service.js";
import { crossVerifySongs, type CrossVerifyResult } from "../source/online/match.js";
import { replacePlaylistSongs, type PlaylistEntryInput } from "../source/online/recommendImport.js";
import { refreshPlaylistCounts } from "./shared.js";
import { isChartRecommenderProvider } from "./chartRecommender.js";
import { cacheRemoteCover } from "../playlistCover.js";
import { clearLibraryIndex } from "./libraryIndex.js";
import { matchSongsToLibrary } from "./libraryMatch.js";
import { markInteractiveStart, markInteractiveEnd } from "./batchPacer.js";
import { touch } from "../memory/reclaim.js";
import type { OnlineSongResult } from "../source/online/types.js";

export interface RemotePlaylistImportInput {
  providerId: string;
  /** 插件 impl 对象(须暴露 playlistSongs(config, source, id)) */
  plugin: any;
  config: Record<string, unknown>;
  userId?: string;
  source: string;
  id: string;
  name?: string;
  cover?: string;
  /** 合成 sourceUrl:幂等 upsert 键。歌单/专辑用不同 scheme(playlist:// vs album://),
   *  避免同一平台下歌单 id 与专辑 id 撞键。 */
  sourceUrl: string;
}

/** 榜单类插件的歌单导入:本地曲库 → go-music-dl 补全 → 未命中占位。
 *  不使用榜单插件自身搜索做导入核实(它只能证明“自己搜得到自己”,不是可播源)。 */
async function importChartRecommenderPlaylist(
  input: Omit<RemotePlaylistImportInput, "plugin" | "config">,
  list: any[],
): Promise<any> {
  const { providerId, userId, source, id, name, cover, sourceUrl } = input;
  const libHits = matchSongsToLibrary(list);
  const entriesByIdx: (PlaylistEntryInput | null)[] = new Array(list.length).fill(null);
  const pending: {
    idx: number;
    meta: { title: string; artist: string; album: string; durationSec: number; externalSongId: string | null };
    req: Record<string, unknown>;
  }[] = [];
  let libraryMatched = 0;

  for (let i = 0; i < list.length; i++) {
    const raw: any = list[i] || {};
    const title = String(raw.name || raw.title || "").trim();
    const artistRaw = raw.artist ?? raw.artists ?? "";
    const artist = Array.isArray(artistRaw)
      ? artistRaw.map((x: any) => String(x)).join(" / ").trim()
      : String(artistRaw).trim();
    const album = String(raw.album || "").trim();
    const durNum = Number(raw.duration || 0);
    const durationSec = Number.isFinite(durNum) && durNum > 0 ? durNum : 0;
    const trackSource = String(raw.source || source || "").trim();
    const remoteId = raw.id != null ? String(raw.id) : (raw.songId != null ? String(raw.songId) : "");
    const externalSongId = trackSource && remoteId ? `${trackSource}:${remoteId}` : (remoteId || null);
    const hit = libHits[i];
    if (hit) {
      libraryMatched++;
      entriesByIdx[i] = { id: hit, title };
      continue;
    }
    pending.push({
      idx: i,
      meta: { title, artist, album, durationSec, externalSongId },
      req: {
        title,
        artist,
        album,
        duration: durationSec,
        sourceId: "go-music-dl",
        source: trackSource,
        remoteId,
      },
    });
  }

  let completeResults: { songId: string | null }[] = [];
  if (pending.length) {
    try {
      // 动态导入避免普通(非榜单)插件导入路径加载 discovery 宿主模块。
      const { completeBatchFromSources } = await import("../../plugins/discovery.js");
      completeResults = await completeBatchFromSources(pending.map((p) => p.req));
    } catch { /* 补全异常全部按未命中占位处理,不阻塞歌单导入 */ }
  }

  let gmdlMatched = 0;
  let unmatched = 0;
  pending.forEach((p, j) => {
    const sid = completeResults?.[j]?.songId || null;
    if (sid) {
      gmdlMatched++;
      entriesByIdx[p.idx] = { id: sid, title: p.meta.title };
    } else {
      unmatched++;
      entriesByIdx[p.idx] = {
        title: p.meta.title,
        externalSongId: p.meta.externalSongId || undefined,
        externalArtist: p.meta.artist || null,
        externalAlbum: p.meta.album || null,
        // playlist_songs.external_duration 统一存毫秒(API 返回时 /1000)
        externalDuration: p.meta.durationSec > 0 ? Math.round(p.meta.durationSec * 1000) : null,
        unavailableReason: "曲库中未找到",
      };
    }
  });

  const entries = entriesByIdx.filter((e): e is PlaylistEntryInput => !!e);
  const fallbackName = (name && name.trim()) || `歌单 ${source}/${id}`;
  const existing = db.select().from(playlists)
    .where(and(eq(playlists.sourceUrl, sourceUrl), eq(playlists.ownerId, userId || "")))
    .get();

  let playlistId: string;
  if (existing) {
    playlistId = existing.id;
    const upd: any = { updatedAt: new Date().toISOString() };
    if (name && name.trim()) upd.name = fallbackName;
    db.update(playlists).set(upd).where(eq(playlists.id, playlistId)).run();
  } else {
    playlistId = `pl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    db.insert(playlists).values({
      id: playlistId,
      name: fallbackName,
      ownerId: userId || "",
      sourceUrl,
      sourcePlatform: source,
      sourcePlugin: providerId,
      externalId: id,
      coverArt: undefined,
      syncEnabled: 0,
    }).run();
  }

  await replacePlaylistSongs(playlistId, entries);
  refreshPlaylistCounts(playlistId);

  if (cover) {
    const cached = await cacheRemoteCover(cover, `pl-${playlistId}`, true);
    if (cached) db.update(playlists).set({ coverArt: cached, updatedAt: new Date().toISOString() }).where(eq(playlists.id, playlistId)).run();
  }

  return {
    success: true,
    playlistId,
    name: fallbackName,
    platform: source,
    trackCount: entries.length,
    added: libraryMatched + gmdlMatched,
    deduped: libraryMatched,
    libraryMatched,
    gmdlMatched,
    unmatched,
    failed: 0,
    rejected: 0,
    created: !existing,
  };
}

/** 拉取远程歌单/专辑歌曲并入库,以平台歌单形式持久化。返回任务结果(供异步任务回传)。 */
export async function importRemotePlaylistLike(input: RemotePlaylistImportInput): Promise<any> {
  const { providerId, plugin, config, userId, source, id, name, cover, sourceUrl } = input;
  markInteractiveStart(); // 用户交互窗口:后台批量任务让路;自身走 interactive 全速并发
  try {
    const { songs: list } = await plugin.playlistSongs(config, source, id);
    if (!Array.isArray(list) || list.length === 0) {
      throw new Error("该歌单没有可导入的歌曲");
    }
    // 榜单类插件(Apple Music/华为/QQ/酷狗/网易云/酷我/咪咕/汽水等)只提供榜单元数据,
    // 自身不是可播源:统一「本地曲库 → go-music-dl 补全 → 未命中占位」,不能把榜单平台
    // 自己入库成可播 web 歌曲(否则来源列会显示 Apple Music/华为音乐等假来源)。
    if (isChartRecommenderProvider(providerId)) {
      return await importChartRecommenderPlaylist({ providerId, userId, source, id, name, cover, sourceUrl }, list);
    }
    // 导入命中门禁 + 库内优先:crossVerifySongs 先批量匹配曲库,已入库的直接短路
    // (不在线搜索、不重复入库);未命中的才逐首在线交叉比对(标题+歌手+专辑+时长全命中才导)。
    const cv = await crossVerifySongs(providerId, config, plugin, list, { interactive: true });
    const verified = cv.verified;
    const rejected = cv.rejected;

    const entries: { id: string; title: string }[] = [];
    let libraryMatched = 0;
    let imp: { added: number; deduped: number; failed: number; songs: { id: string; title: string; fingerprint?: string }[] };

    if (Array.isArray(cv.libraryHits) && Array.isArray(cv.verifiedAt)) {
      // 新版跨核实结果:libraryHits 与入参等长;verifiedAt 让 verified 能还原到原顺序
      const matchedByIdx = new Map<number, string>();
      cv.libraryHits.forEach((sid, i) => { if (sid) matchedByIdx.set(i, sid); });
      // 在线核实通过的候选再匹配一次库内(其元数据可能更准确) — 命中的同样直接绑旧行
      const verifiedLibHits = matchSongsToLibrary(verified);
      const toImport: OnlineSongResult[] = [];
      verified.forEach((s, j) => {
        const idx = cv.verifiedAt![j];
        if (idx == null) return;
        const hit = verifiedLibHits[j];
        if (hit) matchedByIdx.set(idx, hit);
        else toImport.push(s);
      });
      imp = await importOnlineSongs(providerId, toImport, { userId, interactive: true, gate: "verified" });
      // importOnlineSongs 按入参顺序返回成功项;用指纹映射还原到原歌单顺序
      const impByFp = new Map<string, { id: string; title: string }>();
      for (const r of imp.songs || []) {
        if (r.fingerprint) impByFp.set(r.fingerprint, r);
      }
      const verifiedAt = cv.verifiedAt;
      for (let i = 0; i < list.length; i++) {
        const srcSong: any = list[i];
        const hit = matchedByIdx.get(i);
        if (hit) {
          entries.push({ id: hit, title: String(srcSong?.name || srcSong?.title || "") });
          continue;
        }
        const j = verifiedAt.indexOf(i);
        if (j < 0) continue; // 在线门禁拒导
        const cand = verified[j]!;
        const r = impByFp.get(`${providerId}:${cand.source}:${cand.id}`);
        if (r) entries.push({ id: r.id, title: r.title || cand.name || String(srcSong?.name || "") });
      }
      libraryMatched = matchedByIdx.size;
    } else {
      // 兼容旧 crossVerifySongs 桩/实现(未返回 libraryHits/verifiedAt):保持原行为
      const libHits = matchSongsToLibrary(verified);
      const matchedIds = new Map<number, string>(); // verified 下标 → 已有 songId
      const toImport: typeof verified = [];
      verified.forEach((s, i) => {
        const hit = libHits[i];
        if (hit) matchedIds.set(i, hit);
        else toImport.push(s);
      });
      imp = await importOnlineSongs(providerId, toImport, { userId, interactive: true, gate: "verified" });
      let impCursor = 0;
      verified.forEach((s, i) => {
        const hit = matchedIds.get(i);
        if (hit) {
          entries.push({ id: hit, title: s.name });
          return;
        }
        const imported = imp.songs[impCursor++];
        if (imported) entries.push({ id: imported.id, title: imported.title });
      });
      libraryMatched = matchedIds.size;
    }

    if (!entries.length) {
      throw new Error(
        rejected > 0
          ? `没有歌曲通过导入门禁(标题/歌手/专辑/时长校验),拒导 ${rejected} 首`
          : "歌曲入库失败,请检查在线源配置",
      );
    }

    const fallbackName = (name && name.trim()) || `歌单 ${source}/${id}`;
    const existing = db.select().from(playlists)
      .where(and(eq(playlists.sourceUrl, sourceUrl), eq(playlists.ownerId, userId || "")))
      .get();

    let playlistId: string;
    if (existing) {
      playlistId = existing.id;
      const upd: any = { updatedAt: new Date().toISOString() };
      if (name && name.trim()) upd.name = fallbackName;
      db.update(playlists).set(upd).where(eq(playlists.id, playlistId)).run();
    } else {
      playlistId = `pl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      db.insert(playlists).values({
        id: playlistId,
        name: fallbackName,
        ownerId: userId || "",
        sourceUrl,
        sourcePlatform: source,
        sourcePlugin: providerId,
        externalId: id,
        coverArt: undefined,
        syncEnabled: 0, // 搜索结果歌单默认不同步;用户可在歌单管理手动开启(由插件能力决定是否支持)
      }).run();
    }

    // 全量替换条目为本次拉取的歌曲(在线歌曲直接关联 songId,可播放;库内命中
    // 的绑已有行)。replacePlaylistSongs 内部会 clearPlaylistCoverCache 清掉旧
    // 封面,故导入封面必须在替换完成之后再缓存/回填,否则刚下载的歌单封面会被
    // 立即清空。
    await replacePlaylistSongs(playlistId, entries);
    refreshPlaylistCounts(playlistId);

    // 歌单封面:远程搜索命中时将该平台封面缓存到本地(失败静默,仍能回退到首曲封面)。
    if (cover) {
      const cached = await cacheRemoteCover(cover, `pl-${playlistId}`, true);
      if (cached) db.update(playlists).set({ coverArt: cached, updatedAt: new Date().toISOString() }).where(eq(playlists.id, playlistId)).run();
    }

    return {
      success: true,
      playlistId,
      name: fallbackName,
      platform: source,
      trackCount: entries.length,
      added: imp.added,
      deduped: imp.deduped,
      libraryMatched,
      failed: imp.failed,
      rejected,
      created: !existing,
    };
  } finally {
    clearLibraryIndex(); // 回收曲库索引缓存(避免大歌单残留内存)
    touch(); // 标记活动:搜索歌单/专辑导入
    markInteractiveEnd();
  }
}
