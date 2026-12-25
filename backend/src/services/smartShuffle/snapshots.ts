// ==================== 插件歌单内部快照服务 ====================
//
// plugin_playlist_snapshots 主键 logical_id 保存插件最新一次生成期状态
// (name/comment/cover/items/updated_at/snapshot_date)。该表不进入列表/接口/
// resolver/封面/收藏;只被「外置宿主桥 user-scoped 扇出」与「新用户/超期用户
// 从快照复制」以及「daily-recommend 当天共享快照」使用。
//
// 清理口径:仅逻辑 delete / 插件卸载 / 声明失效后清理;不按天删有效逻辑 id。

import { sqlite } from "../../db/index.js";
import { smartShuffleApi } from "../pluginAccess.js";
import { markUserPlaylistState, listActiveUserIds, physicalPlaylistId } from "./userPlaylists.js";
import { isDeclaredLogicalPlaylist, findPlaylistDeclaration } from "./identity.js";
import { pickDailyRotatedCover, syncCoverClaim, resolveCoverFile } from "../playlistCover.js";
import { enqueueAutoMatchJob, removeAutoMatchJob } from "./autoMatchQueue.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("PLUGIN-SNAPSHOT");

export interface SnapshotItem {
  entryKey: string;
  songId?: string | null;
  artist?: string;
  artistId?: string | null;
  playable?: number;
  externalSongId?: string | null;
  externalTitle?: string | null;
  externalArtist?: string | null;
  externalAlbum?: string | null;
  externalDuration?: number | null;
  unavailableReason?: string | null;
  [k: string]: any;
}

export interface SnapshotRecord {
  logicalId: string;
  name: string;
  comment: string;
  coverArt: string | null;
  items: SnapshotItem[];
  songCount: number;
  duration: number;
  snapshotDate: string;
  updatedAt: string;
}

function deriveEntryKey(item: any, index: number): string {
  const explicit = item?.entryKey;
  if (typeof explicit === "string" && explicit) return explicit;
  const ext = item?.externalSongId ?? item?.external_song_id;
  if (ext != null && String(ext).trim()) return `e:${String(ext).trim()}`;
  const sid = item?.songId ?? item?.song_id;
  if (sid != null && String(sid).trim()) return `s:${String(sid).trim()}`;
  const title = item?.externalTitle ?? item?.external_title ?? item?.title ?? "";
  const artist = item?.externalArtist ?? item?.external_artist ?? item?.artist ?? "";
  return `k:${String(title).trim().toLowerCase()}|${String(artist).trim().toLowerCase()}#${index}`;
}

/** 归一化条目:补齐唯一 entryKey,保留外部/本地字段(供快照存储与复制)。 */
export function normalizeSnapshotItems(entries: any[]): SnapshotItem[] {
  const out: SnapshotItem[] = [];
  const used = new Set<string>();
  (Array.isArray(entries) ? entries : []).forEach((raw, i) => {
    if (!raw || typeof raw !== "object") return;
    const item: SnapshotItem = { ...raw } as any;
    let key = deriveEntryKey(item, i);
    if (used.has(key)) {
      let n = 2;
      while (used.has(`${key}#${n}`)) n++;
      key = `${key}#${n}`;
    }
    used.add(key);
    item.entryKey = key;
    const sid = item.songId ?? (item as any).song_id;
    item.songId = sid != null && String(sid).trim() ? String(sid) : null;
    const extId = item.externalSongId ?? (item as any).external_song_id;
    item.externalSongId = extId != null && String(extId).trim() ? String(extId) : null;
    const extTitle = item.externalTitle ?? (item as any).external_title;
    item.externalTitle = extTitle != null && String(extTitle) !== "" ? String(extTitle) : null;
    const extArtist = item.externalArtist ?? (item as any).external_artist;
    item.externalArtist = extArtist != null ? String(extArtist) : null;
    const extAlbum = item.externalAlbum ?? (item as any).external_album;
    item.externalAlbum = extAlbum != null ? String(extAlbum) : null;
    const extDur = item.externalDuration ?? (item as any).external_duration;
    const d = extDur != null ? Number(extDur) : NaN;
    item.externalDuration = Number.isFinite(d) ? d : null;
    out.push(item);
  });
  return out;
}

export function readSnapshot(logicalId: string): SnapshotRecord | null {
  const id = String(logicalId || "").trim();
  if (!id) return null;
  try {
    const row = sqlite.prepare("SELECT * FROM plugin_playlist_snapshots WHERE logical_id = ?").get(id) as any;
    if (!row) return null;
    let items: SnapshotItem[] = [];
    try {
      const parsed = JSON.parse(String(row.items_json || "[]"));
      items = Array.isArray(parsed) ? parsed : [];
    } catch {
      items = [];
    }
    return {
      logicalId: row.logical_id,
      name: row.name || "",
      comment: row.comment || "",
      coverArt: row.cover_art ?? null,
      items,
      songCount: Number(row.song_count || items.length || 0),
      duration: Number(row.duration || 0),
      snapshotDate: row.snapshot_date || "",
      updatedAt: row.updated_at || "",
    };
  } catch {
    return null;
  }
}

export function saveSnapshot(
  logicalId: string,
  data: {
    name: string;
    comment?: string;
    coverArt?: string | null;
    items: any[];
    snapshotDate?: string;
    songCount?: number;
    duration?: number;
  },
): SnapshotRecord {
  const id = String(logicalId || "").trim();
  if (!id) throw new Error("snapshot logicalId required");
  const items = normalizeSnapshotItems(data.items || []);
  const now = new Date().toISOString();
  const snapshotDate = String(data.snapshotDate ?? "");
  const songCount = data.songCount != null ? Number(data.songCount) : items.length;
  const duration = data.duration != null ? Number(data.duration) : estimateItemsDuration(items);
  sqlite
    .prepare(
      `INSERT INTO plugin_playlist_snapshots
         (logical_id, name, comment, cover_art, items_json, song_count, duration, snapshot_date, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(logical_id) DO UPDATE SET
         name = excluded.name,
         comment = excluded.comment,
         cover_art = excluded.cover_art,
         items_json = excluded.items_json,
         song_count = excluded.song_count,
         duration = excluded.duration,
         snapshot_date = excluded.snapshot_date,
         updated_at = excluded.updated_at`,
    )
    .run(id, String(data.name || ""), String(data.comment ?? ""), data.coverArt ?? null, JSON.stringify(items), songCount, duration, snapshotDate, now);
  return {
    logicalId: id,
    name: String(data.name || ""),
    comment: String(data.comment ?? ""),
    coverArt: data.coverArt ?? null,
    items,
    songCount,
    duration,
    snapshotDate,
    updatedAt: now,
  };
}

export function deleteSnapshot(logicalId: string): void {
  try {
    sqlite.prepare("DELETE FROM plugin_playlist_snapshots WHERE logical_id = ?").run(String(logicalId || ""));
  } catch {
    /* ignore */
  }
}

/** 清理声明已失效/插件已卸载的快照(不按天删有效逻辑 id)。返回清理数量。 */
export function pruneOrphanSnapshots(): number {
  let removed = 0;
  try {
    const rows = sqlite.prepare("SELECT logical_id FROM plugin_playlist_snapshots").all() as { logical_id: string }[];
    for (const r of rows) {
      if (!isDeclaredLogicalPlaylist(r.logical_id)) {
        sqlite.prepare("DELETE FROM plugin_playlist_snapshots WHERE logical_id = ?").run(r.logical_id);
        removed++;
      }
    }
  } catch {
    /* ignore */
  }
  return removed;
}

function estimateItemsDuration(items: SnapshotItem[]): number {
  const ids = items.map((it) => it.songId).filter(Boolean) as string[];
  const durMap = loadSongDurations(ids);
  let total = 0;
  for (const it of items) {
    if (it.songId && durMap.has(it.songId)) total += durMap.get(it.songId) || 0;
    else if (it.externalDuration != null) total += (Number(it.externalDuration) || 0) / 1000;
  }
  return Math.round(total);
}

function loadSongDurations(ids: string[]): Map<string, number> {
  const out = new Map<string, number>();
  if (ids.length === 0) return out;
  const uniq = Array.from(new Set(ids));
  for (let i = 0; i < uniq.length; i += 400) {
    const chunk = uniq.slice(i, i + 400);
    const ph = chunk.map(() => "?").join(",");
    const rows = sqlite.prepare(`SELECT id, duration FROM songs WHERE id IN (${ph})`).all(...chunk) as any[];
    for (const r of rows) out.set(String(r.id), Number(r.duration || 0));
  }
  return out;
}

function loadSongMeta(ids: string[]): Map<string, { artist: string; artistId: string | null; duration: number }> {
  const out = new Map<string, { artist: string; artistId: string | null; duration: number }>();
  if (ids.length === 0) return out;
  const uniq = Array.from(new Set(ids));
  for (let i = 0; i < uniq.length; i += 400) {
    const chunk = uniq.slice(i, i + 400);
    const ph = chunk.map(() => "?").join(",");
    const rows = sqlite
      .prepare(`SELECT id, artist, artist_id, duration FROM songs WHERE id IN (${ph})`)
      .all(...chunk) as any[];
    for (const r of rows) {
      out.set(String(r.id), { artist: r.artist || "", artistId: r.artist_id || null, duration: Number(r.duration || 0) });
    }
  }
  return out;
}

/** 从歌曲取封面 ref(歌曲封面优先,回落专辑封面;文件不存在返回 null)。 */
export function coverRefForSongId(songId: string | null | undefined): string | null {
  const sid = String(songId || "").trim();
  if (!sid) return null;
  try {
    const row = sqlite
      .prepare(
        `SELECT s.cover_art AS songCover, a.cover_art AS albumCover
           FROM songs s LEFT JOIN albums a ON a.id = s.album_id WHERE s.id = ?`,
      )
      .get(sid) as any;
    const ref = row ? (row.songCover && String(row.songCover).trim() ? String(row.songCover) : row.albumCover || null) : null;
    if (ref && resolveCoverFile(ref)) return ref;
  } catch {
    /* ignore */
  }
  return null;
}

/** 从条目里取第一首可播歌曲的可用封面(供快照封面计算)。 */
export function coverRefFromItems(items: SnapshotItem[], preferSongId?: string | null): string | null {
  if (preferSongId) {
    const c = coverRefForSongId(preferSongId);
    if (c) return c;
  }
  for (const it of items.slice(0, 60)) {
    if (!it.songId) continue;
    const c = coverRefForSongId(it.songId);
    if (c) return c;
  }
  return null;
}

export interface MaterializeUserCopyOpts {
  logicalId: string;
  userId: string;
  name: string;
  comment?: string;
  items: any[];
  /** 显式封面 ref;不传/undefined 且 pickRotatedCover=false 时写入 null。 */
  coverArt?: string | null;
  /** true 时写入条目后按每天轮换规则挑封面(每日推荐)。 */
  pickRotatedCover?: boolean;
  dateStr?: string;
  pluginId?: string | null;
  lastGeneratedAt?: string;
  skipAutoMatch?: boolean;
  matchProvider?: string;
  priority?: number;
  enqueueMatch?: boolean;
  markState?: boolean;
  syncCover?: boolean;
  mode?: "shuffle" | "daily";
  /** 插件配置的目标歌曲总数(写入用户状态表 target_count,供配置变更检测);缺省=实际条目数。 */
  targetCount?: number;
}

export interface MaterializeResult {
  physicalId: string;
  songCount: number;
  playableCount: number;
  stubCount: number;
  coverArt: string | null;
}

/**
 * 把一组条目(快照/快照+本人池)materialize 成某用户的物理副本:
 *  - 逻辑 id 物理化 <logical>:<userId>,owner=userId,is_public=0,plugin_logical_id=logical,
 *    副本字段归零(source_platform/external_id/sync_enabled/favorite/source_url);
 *  - 生成时 buildOrder(按用户历史)重排;插件停用/异常回退原序;
 *  - 写条目(stub 保持 playable=0 供待匹配),刷新计数/封面,写待匹配标记。
 */
export function materializeUserCopy(opts: MaterializeUserCopyOpts): MaterializeResult {
  const uid = String(opts.userId || "").trim();
  const logicalId = String(opts.logicalId || "").trim();
  if (!uid || !logicalId) throw new Error("materializeUserCopy requires userId/logicalId");
  const physicalId = physicalPlaylistId(logicalId, uid);
  const now = new Date().toISOString();
  const items = normalizeSnapshotItems(opts.items || []);

  // 歌曲元数据(存在性/歌手/时长)
  const songIds = items.map((it) => it.songId).filter(Boolean) as string[];
  const meta = loadSongMeta(songIds);
  const prepared = items.map((it) => {
    const m = it.songId ? meta.get(it.songId) : undefined;
    const playable = m ? 1 : 0;
    return {
      ...it,
      // 快照里可能残留已被扫描/清理删除的 songId;playlist_songs.song_id 有外键,
      // 未命中本地曲库时必须清空,否则物化歌单会抛 FOREIGN KEY constraint failed。
      songId: m ? it.songId : null,
      artist: m?.artist ?? it.artist ?? "",
      artistId: m?.artistId ?? it.artistId ?? null,
      playable,
      unavailableReason: playable ? null : it.unavailableReason ?? (it.externalTitle ? "曲库中未找到" : null),
    } satisfies SnapshotItem;
  });

  // 智能排序(生成时 buildOrder);插件停用/异常回退原序。
  let ordered: SnapshotItem[] = prepared;
  try {
    const built = smartShuffleApi().buildOrder({
      userId: uid,
      playlistId: logicalId,
      items: prepared.map((it) => ({
        entryKey: it.entryKey,
        songId: it.songId,
        artist: it.artist ?? "",
        artistId: it.artistId ?? null,
      })),
      mode: (opts.mode === "daily" ? "anchor" : "shuffle") as any,
      now: Date.now(),
    });
    if (built && Array.isArray(built.order) && built.order.length === prepared.length) {
      const byKey = new Map(prepared.map((it) => [it.entryKey, it]));
      const mapped = built.order.map((k: string) => byKey.get(k)).filter(Boolean) as SnapshotItem[];
      if (mapped.length === prepared.length) ordered = mapped;
    }
  } catch {
    /* 插件停用/异常 → 保持原序 */
  }

  const playableCount = ordered.filter((it) => it.playable === 1).length;
  const stubCount = ordered.length - playableCount;
  const duration = Math.round(
    ordered.reduce((sum, it) => {
      if (it.playable === 1 && it.songId) return sum + (meta.get(it.songId)?.duration || 0);
      return sum + (Number(it.externalDuration || 0) || 0) / 1000;
    }, 0),
  );

  const tx = sqlite.transaction(() => {
    const existing = sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(physicalId) as any;
    if (!existing) {
      sqlite
        .prepare(
          `INSERT INTO playlists (id, name, owner_id, is_public, comment, cover_art,
             source_url, source_platform, source_plugin, external_id, sync_enabled, favorite,
             plugin_logical_id, kind, created_at, updated_at)
           VALUES (?, ?, ?, 0, ?, NULL, NULL, '', ?, NULL, 0, 0, ?, 'music', ?, ?)`,
        )
        .run(physicalId, String(opts.name || "插件歌单"), uid, String(opts.comment ?? ""), opts.pluginId ?? null, logicalId, now, now);
    } else {
      sqlite
        .prepare(
          `UPDATE playlists SET name = ?, owner_id = ?, is_public = 0, comment = ?,
             source_url = NULL, source_platform = '', source_plugin = ?, external_id = NULL,
             sync_enabled = 0, favorite = 0, plugin_logical_id = ?, kind = 'music', updated_at = ?
           WHERE id = ?`,
        )
        .run(String(opts.name || "插件歌单"), uid, String(opts.comment ?? ""), opts.pluginId ?? null, logicalId, now, physicalId);
    }
    sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id = ?").run(physicalId);
    // 分块多行 INSERT(每块 50 首):保持单事务原子性,缩短写锁持有时间
    // (2026-12-24 SQLite 并发优化;11 列 × 50 = 550 个绑定参数,远低于上限)。
    const INSERT_CHUNK = 50;
    for (let off = 0; off < ordered.length; off += INSERT_CHUNK) {
      const chunk = ordered.slice(off, off + INSERT_CHUNK);
      const ph = chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").join(",");
      const args: any[] = [];
      chunk.forEach((it, j) => {
        args.push(
          physicalId,
          it.songId ?? null,
          off + j,
          it.playable === 1 ? 1 : 0,
          it.externalSongId ?? null,
          it.externalTitle ?? null,
          it.externalArtist ?? null,
          it.externalAlbum ?? null,
          it.externalDuration ?? null,
          it.playable === 1 ? null : it.unavailableReason ?? null,
          now,
        );
      });
      sqlite
        .prepare(
          `INSERT INTO playlist_songs
             (playlist_id, song_id, position, playable, external_song_id, external_title,
              external_artist, external_album, external_duration, unavailable_reason, created_at)
           VALUES ${ph}`,
        )
        .run(...args);
    }
    sqlite
      .prepare("UPDATE playlists SET song_count = ?, duration = ?, updated_at = ? WHERE id = ?")
      .run(ordered.length, duration, now, physicalId);
    try {
      sqlite.prepare("DELETE FROM plugin_auto_match_jobs WHERE playlist_id = ?").run(physicalId);
    } catch {
      /* ignore */
    }
  });
  tx();

  // 封面:每日推荐按天轮换(写入新条目后挑);其余(外置宿主桥)镜像快照封面。
  let cover: string | null = opts.coverArt ?? null;
  if (opts.pickRotatedCover) {
    cover = ordered.length > 0 ? pickDailyRotatedCover(physicalId, { dateStr: opts.dateStr }) : null;
  }
  sqlite.prepare("UPDATE playlists SET cover_art = ? WHERE id = ?").run(cover, physicalId);
  if (opts.syncCover && opts.dateStr) {
    try {
      syncCoverClaim(physicalId, opts.dateStr, cover);
    } catch {
      /* ignore */
    }
  }

  if (opts.enqueueMatch !== false && ordered.length > 0) {
    enqueueAutoMatchJob(physicalId, {
      priority: opts.priority ?? 0,
      skipAutoMatch: opts.skipAutoMatch,
      matchProvider: opts.matchProvider,
    });
  } else {
    removeAutoMatchJob(physicalId);
  }

  if (opts.markState !== false) {
    markUserPlaylistState(logicalId, uid, {
      status: "ready",
      startedAt: now,
      completedAt: now,
      lastGeneratedAt: opts.lastGeneratedAt ?? now,
      targetCount: opts.targetCount ?? ordered.length,
      partial: playableCount === 0 && ordered.length > 0,
    });
  }

  return { physicalId, songCount: ordered.length, playableCount, stubCount, coverArt: cover };
}

/** 把快照扇出给全部活跃用户(可传入自定义 userIds)。 */
export function fanoutSnapshotToUsers(
  logicalId: string,
  opts: {
    userIds?: string[];
    skipAutoMatch?: boolean;
    matchProvider?: string;
    priority?: number;
    pluginId?: string | null;
    /** 插件配置的目标歌曲总数(透传给 materializeUserCopy,供配置变更检测)。 */
    targetCount?: number;
  } = {},
): MaterializeResult[] {
  const snap = readSnapshot(logicalId);
  if (!snap || snap.items.length === 0) return [];
  const decl = findPlaylistDeclaration(logicalId);
  const pluginId = opts.pluginId ?? decl?.pluginId ?? null;
  const users = opts.userIds && opts.userIds.length ? opts.userIds : listActiveUserIds();
  const out: MaterializeResult[] = [];
  for (const uid of users) {
    try {
      out.push(
        materializeUserCopy({
          logicalId,
          userId: uid,
          name: snap.name,
          comment: snap.comment,
          items: snap.items,
          coverArt: snap.coverArt,
          pluginId,
          lastGeneratedAt: snap.snapshotDate ? `${snap.snapshotDate}T12:00:00` : undefined,
          skipAutoMatch: opts.skipAutoMatch,
          matchProvider: opts.matchProvider,
          priority: opts.priority ?? 0,
          targetCount: opts.targetCount,
        }),
      );
    } catch (e: any) {
      log.warn(`fanout ${logicalId} -> ${uid} 失败: ${e?.message || e}`);
    }
  }
  return out;
}
