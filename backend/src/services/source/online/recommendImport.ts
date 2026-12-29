// ==================== Daily-recommend playlist import ====================
//
// Imports go-music-dl's 每日推荐歌单 (from /music/recommend) into MusicFlow as
// local playlists — one local playlist per recommended playlist. Imported
// playlists are tagged with sourceUrl="gmdl://recommend/<id>" and re-importing
// the same recommendation full-replaces its contents (so a fixed daily run keeps
// each local playlist as "today's recommendation").
//
// Because recommended songs are online (type="web"), each track is imported
// through importOnlineSong so it streams via the provider; the playlist entry
// links the online song directly (playable=1) instead of leaving a stub.

import { v4 as uuidv4 } from "uuid";
import { db, sqlite } from "../../../db/index.js";
import { playlists, playlistSongs } from "../../../db/schema.js";
import { eq, inArray } from "drizzle-orm";
import { getConfiguredProvider } from "./index.js";
import { importOnlineSongs } from "./service.js";
import { crossVerifySongs } from "./match.js";
import { matchSongsToLibrary } from "../../plugin/libraryMatch.js";
import { OnlinePlaylistInfo } from "./types.js";
import type { OnlineSongResult } from "./types.js";
import { cacheRemoteCover, clearPlaylistCoverCache } from "../../playlistCover.js";
import { invalidatePlatformPool } from "../../plugin/localPlatformRecommend.js";
import { refreshPlaylistCounts } from "../../plugin/shared.js";
import { getPluginManifest, listRegistered } from "../../../plugins/registry.js";
import { acquireBatchLock, sleepBetweenBatch } from "../../plugin/batchPacer.js";
import { deletePlaylistCascade } from "../../playlistDelete.js";
import { createLogger } from "../../../utils/logger.js";

const log = createLogger("recommend-sync");
export const DAILY_TAG = "每日推荐";
// The daily-recommend sourceUrl prefix is no longer hardcoded — each source
// plugin declares its own `recommendPrefix` in its manifest, so a second
// aggregator can be added without touching this file.
function recommendPrefix(providerId: string): string {
  return getPluginManifest(providerId)?.recommendPrefix ?? ""; // 无插件声明前缀时返回空(无插件则无推荐源)
}
function allRecommendPrefixes(): string[] {
  return listRegistered()
    .map((p) => p.manifest.recommendPrefix)
    .filter((p): p is string => !!p);
}
const COMMENT_PREFIX = "每日推荐歌单·";
// Keep imported playlist titles short so the inline platform tag stays visible
// in the WebUI playlist cards (names are rendered nowrap with ellipsis).
const MAX_NAME_LEN = 18;
function truncateName(name: string): string {
  const chars = [...(name || "")];
  if (chars.length <= MAX_NAME_LEN) return chars.join("");
  return chars.slice(0, MAX_NAME_LEN).join("") + "…";
}

/** Build the marker sourceUrl for a recommended playlist import (per provider). */
export function recommendSourceUrl(providerId: string, id: string): string {
  return `${recommendPrefix(providerId)}${id}`;
}

export function isDailyRecommendPlaylist(pl: any): boolean {
  return !!pl.sourceUrl && allRecommendPrefixes().some((p) => pl.sourceUrl!.startsWith(p));
}

/** Hard-delete a playlist row plus all referencing rows (收藏/学习进度/待匹配/推荐池/覆盖) and cover cache. */
export function removePlaylistRows(playlistId: string): void {
  // 统一走级联删除:避免被收藏/有学习进度时外键失败,并清理 override/保留期。
  deletePlaylistCascade(playlistId);
  clearPlaylistCoverCache(playlistId);
  // P0-3:歌单行增删 → 首页「本地随机」候选池立即失效(其余写入点靠 120s TTL 兜底)。
  invalidatePlatformPool();
}

/** Find the local playlist that already imported this recommended playlist.
 *  Without a providerId it matches any registered source plugin's prefix. */
export function findRecommendPlaylist(id: string, providerId?: string): any | null {
  if (providerId) {
    const rows = db.select().from(playlists).where(eq(playlists.sourceUrl, recommendSourceUrl(providerId, id))).all();
    return rows.find((p) => !p.pluginLogicalId) || null;
  }
  const all = db.select().from(playlists).all();
  return all.find((p) => !p.pluginLogicalId && allRecommendPrefixes().some((pref) => p.sourceUrl === `${pref}${id}`)) || null;
}

export interface PlaylistEntryInput {
  /** 可播歌曲绑定;未命中占位时为空 */
  id?: string | null;
  title: string;
  /** 榜单/外部平台歌曲键(如 apple:123 / huawei:456);占位条目用于稳定复用 */
  externalSongId?: string | null;
  externalArtist?: string | null;
  externalAlbum?: string | null;
  /** 毫秒(与 playlist_songs.external_duration 约定一致) */
  externalDuration?: number | null;
  unavailableReason?: string | null;
}

/** Update a local playlist's entry set to the given online songs *incrementally*.
 *  Already-present entries (keyed by song id / external id) are reused — only their position is
 *  corrected when it drifted — removed entries are deleted, and genuinely new
 *  ones are inserted. Avoids clearing and re-inserting the whole playlist.
 *
 *  Async: large playlists are written in TX_CHUNK-sized transactions with a
 *  sleepBetweenBatch() pause between chunks, so a few-thousand-row sync no
 *  longer blocks the event loop for one long synchronous transaction. Small
 *  diffs run as a single transaction, exactly like the old path. */
export async function replacePlaylistSongs(playlistId: string, songIds: PlaylistEntryInput[]) {
  const existingRows = db.select().from(playlistSongs)
    .where(eq(playlistSongs.playlistId, playlistId)).all();
  const existMap = new Map<string, any>();
  for (const e of existingRows) {
    const key = e.externalSongId || e.songId;
    if (key) existMap.set(key, e);
  }
  const seen = new Set<string>();
  const entryKey = (s: PlaylistEntryInput): string =>
    s.id ? String(s.id) : (s.externalSongId ? String(s.externalSongId) : `ext:${s.title}|${s.externalArtist || ""}`);

  // 一次遍历分出「新增」「position 漂移」「绑定/占位状态变化」三批,避免逐行 INSERT/UPDATE。
  const inserts: any[] = [];
  const posUpdates: { id: number; position: number }[] = [];
  const statusUpdates: {
    id: number; position: number; songId: string | null; playable: number;
    externalSongId: string | null; externalTitle: string | null; externalArtist: string | null;
    externalAlbum: string | null; externalDuration: number | null; unavailableReason: string | null;
  }[] = [];
  songIds.forEach((s, gi) => {
    const sid = s.id ? String(s.id) : null;
    const key = entryKey(s);
    seen.add(key);
    const prev = existMap.get(key);
    if (prev) {
      const desiredPlayable = sid ? 1 : 0;
      const statusChanged = (prev.songId || null) !== sid || Number(prev.playable || 0) !== desiredPlayable;
      if (statusChanged) {
        statusUpdates.push({
          id: prev.id,
          position: gi,
          songId: sid,
          playable: desiredPlayable,
          externalSongId: s.externalSongId || prev.externalSongId || null,
          externalTitle: prev.externalTitle || s.title || null,
          externalArtist: s.externalArtist ?? prev.externalArtist ?? null,
          externalAlbum: s.externalAlbum ?? prev.externalAlbum ?? null,
          externalDuration: s.externalDuration ?? prev.externalDuration ?? null,
          unavailableReason: sid ? null : (s.unavailableReason || "曲库中未找到"),
        });
      } else if (prev.position !== gi) {
        posUpdates.push({ id: prev.id, position: gi });
      }
    } else if (sid) {
      inserts.push({
        playlistId,
        songId: sid,
        position: gi,
        playable: 1,
        // external_title 保留真实歌名(该行若日后失去 song_id,未匹配匹配路径还能按名字搜回);
        // external_song_id 不再写 s.id —— 那是库内歌曲自己的 UUID,不是平台 id,
        // 写进去既无消费者,又会在导出时被当作 externalId 带出去(见 exportPlaylistEntries)。
        externalTitle: s.title,
      });
    } else {
      // 未命中占位:不可播 + 保留外部元数据,前端显示「未命中」,后续可被自动匹配补回。
      inserts.push({
        playlistId,
        songId: null,
        position: gi,
        playable: 0,
        externalSongId: s.externalSongId || null,
        externalTitle: s.title || null,
        externalArtist: s.externalArtist || null,
        externalAlbum: s.externalAlbum || null,
        externalDuration: s.externalDuration ?? null,
        unavailableReason: s.unavailableReason || "曲库中未找到",
      });
    }
  });

  const TX_CHUNK = 300;
  // 新增条目:多行 VALUES 一次插入(替代逐行 INSERT)。
  for (let off = 0; off < inserts.length; off += TX_CHUNK) {
    const chunk = inserts.slice(off, off + TX_CHUNK);
    db.transaction(() => {
      if (chunk.length) db.insert(playlistSongs).values(chunk).run();
    });
    if (off + TX_CHUNK < inserts.length) await sleepBetweenBatch();
  }

  // 绑定/占位状态变化(如重新导入后由可播变未命中,或反之):逐条更新(正常重导通常为空)。
  if (statusUpdates.length) {
    const upd = sqlite.prepare(
      `UPDATE playlist_songs
          SET song_id = ?, position = ?, playable = ?, external_song_id = ?, external_title = ?,
              external_artist = ?, external_album = ?, external_duration = ?, unavailable_reason = ?
        WHERE id = ?`,
    );
    for (let off = 0; off < statusUpdates.length; off += TX_CHUNK) {
      const chunk = statusUpdates.slice(off, off + TX_CHUNK);
      db.transaction(() => {
        for (const u of chunk) {
          upd.run(
            u.songId, u.position, u.playable, u.externalSongId, u.externalTitle,
            u.externalArtist, u.externalAlbum, u.externalDuration, u.unavailableReason, u.id,
          );
        }
      });
      if (off + TX_CHUNK < statusUpdates.length) await sleepBetweenBatch();
    }
  }

  // position 漂移的行:单条 CASE 批量更新(替代逐行 UPDATE)。只有 position 一列,
  // 单例 enum-arg 数少,分块上限可放宽到 TX_CHUNK(每行 2 参数,300 行≈600<999)。
  for (let off = 0; off < posUpdates.length; off += TX_CHUNK) {
    const chunk = posUpdates.slice(off, off + TX_CHUNK);
    const ids = chunk.map((u) => u.id);
    const args: any[] = [];
    const cases = chunk.map(() => "WHEN ? THEN ?").join(" ");
    for (const u of chunk) args.push(u.id, u.position);
    const idPh = ids.map(() => "?").join(",");
    db.transaction(() => {
      sqlite
        .prepare(`UPDATE playlist_songs SET position = CASE id ${cases} END WHERE id IN (${idPh})`)
        .run(...args, ...ids);
    });
    if (off + TX_CHUNK < posUpdates.length) await sleepBetweenBatch();
  }

  // Remove entries no longer present in the remote playlist (also chunked).
  const toDelete = existingRows.filter((e) => {
    const key = e.externalSongId || e.songId;
    return key && !seen.has(key);
  });
  // 批量删除:IN 一次删一批(替代逐行 DELETE)。
  for (let off = 0; off < toDelete.length; off += TX_CHUNK) {
    const chunk = toDelete.slice(off, off + TX_CHUNK);
    db.transaction(() => {
      if (chunk.length) {
        db.delete(playlistSongs).where(inArray(playlistSongs.id, chunk.map((e) => e.id))).run();
      }
    });
    if (off + TX_CHUNK < toDelete.length) await sleepBetweenBatch();
  }

  refreshPlaylistCounts(playlistId);
  clearPlaylistCoverCache(playlistId);
  // P0-3:歌单行增删 → 首页「本地随机」候选池立即失效(其余写入点靠 120s TTL 兜底)。
  invalidatePlatformPool();
}

export interface ImportRecommendResult {
  success: boolean;
  playlistId?: string;
  created: boolean;
  name: string;
  platform: string;
  trackCount: number;
  added: number;
  deduped: number;
  failed: number;
}

/**
 * Import (or fully replace) one recommended playlist as a local playlist.
 * If a local playlist already imported this same remote playlist, its songs are
 * replaced (full-replace "today's recommendation").
 */
export async function importRecommendPlaylist(
  providerId: string,
  info: OnlinePlaylistInfo,
  opts?: { userId?: string },
): Promise<ImportRecommendResult> {
  // D27 修复:playlists.owner_id 有外键指向 users.id。未带 userId 时旧实现把
  // owner_id 写成空串 ⇒ `FOREIGN KEY constraint failed`,整单导入失败(异常还会被
  // doSync 吞成一条「导入失败」)。这里显式拒绝并留 warn,不再落空串、不再触发 FK 异常。
  if (!opts?.userId) {
    log.warn(`[recommend-sync] 导入「${info.name}」被拒:缺少 userId(无法确定歌单归属)`);
    return { success: false, created: false, name: truncateName(info.name), platform: info.source, trackCount: 0, added: 0, deduped: 0, failed: 0 };
  }
  const configured = getConfiguredProvider(providerId);
  if (!configured?.provider.playlistSongs) {
    return { success: false, created: false, name: info.name, platform: info.source, trackCount: 0, added: 0, deduped: 0, failed: 0 };
  }

  const { songs: list } = await configured.provider.playlistSongs(configured.config, info.source, info.id);
  // 导入命中门禁 + 库内优先:crossVerifySongs 先批量匹配曲库(已入库直接短路,不搜索);
  // 未命中的才逐首搜索交叉比对(标题+歌手+专辑+时长全命中才导),拒导计入 rejected,绝不落库。
  const cv = await crossVerifySongs(providerId, configured.config, configured.provider, list);
  const verified = cv.verified;
  const rejected = cv.rejected;
  let entries: { id: string; title: string }[] = [];
  let localBound = 0;
  let imp: { added: number; deduped: number; failed: number; songs: { id: string; title: string; fingerprint?: string }[] };
  if (Array.isArray(cv.libraryHits) && Array.isArray(cv.verifiedAt)) {
    const matchedByIdx = new Map<number, string>();
    cv.libraryHits.forEach((sid, i) => { if (sid) matchedByIdx.set(i, sid); });
    const verifiedLibHits = matchSongsToLibrary(verified);
    const toImport: OnlineSongResult[] = [];
    verified.forEach((s, j) => {
      const idx = cv.verifiedAt![j];
      if (idx == null) return;
      const hit = verifiedLibHits[j];
      if (hit) matchedByIdx.set(idx, hit);
      else toImport.push(s);
    });
    const rawImp = await importOnlineSongs(providerId, toImport, { userId: opts?.userId, gate: "verified" });
    imp = rawImp;
    const impByFp = new Map<string, { id: string; title: string }>();
    for (const r of imp.songs || []) {
      if (r.fingerprint) impByFp.set(r.fingerprint, r);
    }
    for (let i = 0; i < list.length; i++) {
      const srcSong: any = list[i];
      const hit = matchedByIdx.get(i);
      if (hit) {
        entries.push({ id: hit, title: String(srcSong?.name || srcSong?.title || "") });
        continue;
      }
      const j = cv.verifiedAt.indexOf(i);
      if (j < 0) continue;
      const cand = verified[j]!;
      const r = impByFp.get(`${providerId}:${cand.source}:${cand.id}`);
      if (r) entries.push({ id: r.id, title: r.title || cand.name || "" });
    }
    localBound = matchedByIdx.size;
  } else {
    // 兼容旧 crossVerifySongs 桩/实现(未返回 libraryHits/verifiedAt):保持原行为
    imp = await importOnlineSongs(providerId, verified, { userId: opts?.userId, gate: "verified" });
    entries = (imp.songs || []).map((r) => ({ id: r.id, title: r.title }));
  }
  const dedupedTotal = (imp.deduped || 0) + localBound;
  // D28 修复:落库与返回值统一用兜底名「每日推荐」,避免「库里叫每日推荐、返回空串」不一致。
  const displayName = truncateName(info.name);
  const finalName = displayName || "每日推荐";

  // 平台歌单音乐为 0(空歌单)→ 自动删除本地对应歌单,不保留空占位。
  if (entries.length === 0) {
    const existing = findRecommendPlaylist(info.id, providerId);
    if (existing) {
      removePlaylistRows(existing.id);
      log.info(`[recommend-sync] 歌单「${displayName}」音乐为 0,已自动删除`);
    }
    return { success: false, created: false, name: finalName, platform: info.source, trackCount: 0, added: 0, deduped: 0, failed: imp.failed };
  }

  const existing = findRecommendPlaylist(info.id, providerId);
  if (existing) {
    await replacePlaylistSongs(existing.id, entries);
    db.update(playlists).set({
      name: finalName,
      comment: COMMENT_PREFIX + info.source,
      updatedAt: new Date().toISOString(),
    }).where(eq(playlists.id, existing.id)).run();
    // Existing local playlist: still refresh the cached platform cover (the
    // song-list fetch above could have failed early on last import, leaving the
    // local playlist without a cover even though the remote one exists).
    const playlistCover = await cacheRemoteCover(info.cover, `pl-${existing.id}`, true);
    if (playlistCover) db.update(playlists).set({ coverArt: playlistCover, updatedAt: new Date().toISOString() }).where(eq(playlists.id, existing.id)).run();
    return {
      success: true, playlistId: existing.id, created: false, name: finalName,
      platform: info.source, trackCount: entries.length, added: imp.added, deduped: dedupedTotal, failed: imp.failed,
    };
  }

  const id = `pl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const now = new Date().toISOString();
  db.insert(playlists).values({
    id,
    name: finalName,
    ownerId: opts?.userId || "",
    isPublic: 0,
    comment: COMMENT_PREFIX + info.source,
    coverArt: null,
    songCount: 0,
    duration: 0,
    syncEnabled: 0,
    sourcePlugin: null,
    pluginLogicalId: null,
    sourceUrl: recommendSourceUrl(providerId, info.id),
    sourcePlatform: info.source,
    externalId: info.id,
    createdAt: now,
    updatedAt: now,
  }).run();

  // Cache the platform cover into the playlist collage slot.
  if (info.cover) {
    const cached = await cacheRemoteCover(info.cover, `pl-${id}`);
    if (cached) db.update(playlists).set({ coverArt: cached }).where(eq(playlists.id, id)).run();
  }

  await replacePlaylistSongs(id, entries);
  return {
    success: true, playlistId: id, created: true, name: finalName,
    platform: info.source, trackCount: entries.length, added: imp.added, deduped: dedupedTotal, failed: imp.failed,
  };
}

export interface SyncRecommendResult {
  synced: number;
  created: number;
  failed: number;
  errors: string[];
  playlists: { id: string; name: string; trackCount: number }[];
}

/**
 * Daily full-sync of go-music-dl 每日推荐歌单.
 *
 * Safety-first ordering: fetch today's recommendations first, then import them
 * (upsert by remote id — existing playlists are updated in place, new ones are
 * created), and only afterwards delete yesterday's playlists that are no longer
 * in today's set. This way a flaky network that prevents fetching a channel
 * keeps that channel's old playlists untouched instead of deleting them first
 * and then failing to pull replacements. Some providers (e.g. kugou) only
 * return non-empty recommendations after a few warm-up calls, so fetching is
 * retried until every channel returns a non-empty list.
 */
export async function syncAllRecommendPlaylists(
  providerId: string,
  opts?: { userId?: string },
): Promise<SyncRecommendResult> {
  // 全局批量闸:与 Path B(插件 runDailyJob / jobRunner)、后台 auto-match、手动
  // 导入互斥(FIFO 排队)——修复前 Path A 不持锁,与 Path B 并发会叠加抢 CPU/带宽。
  // importRecommendPlaylist → importOnlineSongs 内部不二次取锁,无死锁。
  const release = await acquireBatchLock();
  try {
    return await doSyncAllRecommendPlaylists(providerId, opts);
  } finally {
    release();
  }
}

async function doSyncAllRecommendPlaylists(
  providerId: string,
  opts?: { userId?: string },
): Promise<SyncRecommendResult> {
  const out: { id: string; name: string; trackCount: number }[] = [];
  const errors: string[] = [];
  let created = 0;

  const configured = getConfiguredProvider(providerId);
  if (!configured?.provider.recommend || !configured?.provider.playlistSongs) {
    return { synced: 0, created: 0, failed: 1, errors: ["在线源未启用或缺少 recommend/playlistSongs"], playlists: [] };
  }

  // 1. Fetch today's recommendations per channel (retry until non-empty).
  let channels: { source: string; playlists: OnlinePlaylistInfo[] }[] = [];
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await configured.provider.recommend(configured.config);
    channels = (res.channels || []).map((ch: any) => ({ source: ch.source, playlists: ch.playlists || [] }));
    const hasAll = channels.every((ch) => ch.playlists.length > 0);
    if (hasAll) break;
    if (channels.some((ch) => ch.playlists.length > 0) && !channels.some((ch) => ch.playlists.length === 0)) break;
    if (attempt < 4) await new Promise((r) => setTimeout(r, 2500));
  }

  // Channels that came back empty this run — their local playlists are NOT
  // touched (avoid deleting old ones we failed to refresh).
  const emptyChannels = new Set<string>(channels.filter((ch) => ch.playlists.length === 0).map((ch) => ch.source));

  // D29 修复:做清理统计的 `old` 必须在**导入之前**快照 —— 旧实现放在导入之后取全表,
  // 把本次新建的歌单也计进 oldByChannel ⇒ 闸门 `current.size >= oldByChannel` 等价于
  // `n >= m + n`,只要 m>=1 就永不成立,轮换删除实际从不生效(旧歌单只增不减)。
  // 前置快照后分母回到「昨天的量」,远端下架的旧单才删得掉。
  const old = db.select().from(playlists).all().filter((p) => !p.pluginLogicalId && isDailyRecommendPlaylist(p));
  const oldByChannel = new Map<string, number>();
  for (const p of old) {
    const src = p.sourcePlatform || "";
    oldByChannel.set(src, (oldByChannel.get(src) || 0) + 1);
  }
  // 本轮导入出现失败/部分失败的渠道:不得清理其旧歌单(否则可能把还没补回的歌单清空)。
  // 与 emptyChannels 同属「导入失败不清理」主旨,双保险。
  const failedChannels = new Set<string>();

  // 2. Import every playlist of every channel (upsert: new ones created,
  //    existing ones updated in place).
  // 并发窗口:逐个歌单「拉取歌曲→导入」串行是纯网络密集(每单 1 次上游往返),
  // 走有界并发池(≤3)重叠网络等待。全程在全局批量闸内(P1 串行),不与其他
  // 批量任务叠加;导入本身仍受 importOnlineSongs 内部 batchConcurrency 节流。
  const importedKeys = new Set<{ source: string; id: string }>();
  const work: { ch: { source: string; playlists: OnlinePlaylistInfo[] }; pl: OnlinePlaylistInfo }[] = [];
  for (const ch of channels) {
    if (ch.playlists.length === 0) {
      errors.push(`${ch.source}: 该渠道无推荐歌单,保留原有歌单`);
      continue;
    }
    for (const pl of ch.playlists) work.push({ ch, pl });
  }
  const IMPORT_CONCURRENCY = 3;
  let next = 0;
  const worker = async () => {
    while (next < work.length) {
      const { ch, pl } = work[next++];
      try {
        const r = await importRecommendPlaylist(providerId, pl, opts);
        if (r.success && r.playlistId) {
          created++;
          importedKeys.add({ source: ch.source, id: String(pl.id) });
          out.push({ id: r.playlistId, name: r.name, trackCount: r.trackCount });
        } else if (r.trackCount === 0) {
          // 空歌单(音乐为 0)已在 importRecommendPlaylist 中自动删除,不算失败。
          log.info(`[recommend-sync] [${ch.source}] ${pl.name}: 空歌单,已自动删除`);
        } else {
          errors.push(`[${ch.source}] ${pl.name}: 导入失败`);
          failedChannels.add(ch.source);
        }
      } catch (e: any) {
        errors.push(`[${ch.source}] ${pl.name}: ${e.message || "导入失败"}`);
        failedChannels.add(ch.source);
      }
      // 批间让行:批量循环每批主动睡眠(batchPacer:档位 + ELD + 交互窗口内 ×4 退让),
      // 与 match.ts / importOnlineSongs 的节流保持同一套节奏。
      await sleepBetweenBatch();
    }
  };
  await Promise.all(Array.from({ length: Math.min(IMPORT_CONCURRENCY, work.length) }, () => worker()));

  // 3. Cleanup: delete local daily-recommend playlists that are NOT part of
  //    today's freshly-imported set, per channel. Channels that came back empty
  //    (or that failed to import everything) keep their old playlists.
  //    Additionally, only prune a channel when today's import count >= the old
  //    count — if we imported fewer than we had before (e.g. a flaky fetch
  //    returned a partial list), we keep the old playlists rather than deleting
  //    good playlists we then can't replace. (old/oldByChannel 已改为导入前快照,见上。)
  const importedForChannel = (source: string) => new Set(
    [...importedKeys].filter((k) => k.source === source).map((k) => k.id),
  );
  const favoritedIds = new Set(
    (sqlite.prepare("SELECT DISTINCT playlist_id FROM playlist_favorites").all() as Array<{ playlist_id?: string }>)
      .map((r) => String(r.playlist_id || ""))
      .filter(Boolean),
  );
  for (const pl of old) {
    // 用户收藏的歌单不参与轮换删除:内容每天仍随同步更新,但不会被清理。
    if (favoritedIds.has(String(pl.id))) continue;
    const src = pl.sourcePlatform || "";
    if (emptyChannels.has(src)) continue; // couldn't refresh this channel → keep old
    if (failedChannels.has(src)) continue; // D29:该渠道本轮有导入失败 → 不清理其旧单
    const current = importedForChannel(src);
    const remoteId = String(pl.externalId || pl.sourceUrl!.replace(recommendPrefix(providerId), ""));
    // Safety: only delete stale playlists when today's import is at least as
    // complete as what we previously had (partial-fetch suspects are kept).
    if (current.size > 0 && current.size >= (oldByChannel.get(src) || 0) && !current.has(remoteId)) {
      try {
        removePlaylistRows(pl.id);
        log.info(`[recommend-sync] 清理旧歌单 ${pl.name} (${src}/${remoteId})`);
      } catch (e: any) {
        errors.push(`删除旧歌单 ${pl.name}: ${e.message || "失败"}`);
      }
    }
  }

  return { synced: out.length, created, failed: errors.length, errors, playlists: out };
}