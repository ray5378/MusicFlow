// ==================== Online song service (import from source providers) ====================
//
// Turns a source-provider search result into a DB `songs` row of type="web":
//   - the stream is served by /rest/stream proxying song.url (built by the
//     provider's streamUrl(), i.e. go-music-dl /music/download?stream=1)
//   - covers are cached locally like imported playlists
//   - artist/album rows are created/updated to match the rest of the library
//
// Write path is split into PLAN + FLUSH so a whole batch of DB writes (new
// artist/album rows, song rows, count refreshes) commits as chunked
// transactions with multi-row VALUES inserts instead of one autocommit per
// song — cuts SQLite statement-compile and commit overhead on large
// go-music-dl 歌单/私人歌单导入 significantly. Behavior is unchanged.

import { v4 as uuidv4 } from "uuid";
import { db, sqlite } from "../../../db/index.js";
import { songs, artists, albums } from "../../../db/schema.js";
import { eq, inArray, and, isNotNull } from "drizzle-orm";
import { cacheRemoteCover, copyOnlineCoverToRef } from "../../playlistCover.js";
import { invalidateArtistList } from "../../../utils/artistListCache.js";
import { translate } from "../../../i18n.js";
import { getOnlineProvider, getSourcePluginConfig, OnlineSongResult } from "./index.js";
import { batchConcurrency, interactiveConcurrency, sleepBetweenBatch } from "../../plugin/batchPacer.js";
import { runCoverBackfill, withCoverLimit } from "../../covers.js";
import { createLogger } from "../../../utils/logger.js";
import { emitImportedSongs } from "./importTriggerHook.js";
import { newGroupId, normalizeGroupText } from "../../../utils/songGroup.js";
import { songGroupEnabled, groupKeyForConfig, findGroupForSongConfig } from "../../plugin/core/songGroup.js";

const log = createLogger("online-import");

// 封面下载全局限流(≤2 并发)与封面后台回填见 covers.ts。
// 批量写放分块事务,chunk 间也让行,兼容交互路径在主进程跑的场景。

// ---------------------------------------------------------------------------
// Batch-scoped artist/album planning.
// Instead of a SELECT + INSERT per song (N round-trips over songs/albums/
// artists), a bulk caller preloads the referenced artist/album names into
// name->id maps so repeated songs become pure cache hits. `planArtist`/
// `planAlbum` NEVER write: an existing name is looked up (cache, then DB on a
// miss when the preload was skipped), and a genuinely-new name gets a fresh id
// and a place-holder pushed into the `pending` collector — the actual INSERT
// happens once, in the transaction flush. Maps/collectors are scoped to a
// single import call (bounded by list size) and thrown away after, so no
// persistent cache leaks out of the batches.
// ---------------------------------------------------------------------------
function planArtist(name: string, artistIds: Map<string, string>, pending: { id: string; name: string }[]): string {
  if (!name) return "";
  if (artistIds.has(name)) return artistIds.get(name)!;
  const existing = db.select().from(artists).where(eq(artists.name, name)).get();
  if (existing) {
    artistIds.set(name, existing.id);
    return existing.id;
  }
  const id = uuidv4();
  artistIds.set(name, id);
  pending.push({ id, name });
  return id;
}

function planAlbum(
  name: string | undefined,
  artistId: string,
  artist: string,
  albumIds: Map<string, string>,
  pending: { id: string; name: string; artistId: string | null; artist: string }[],
): string | null {
  if (!name) return null;
  if (albumIds.has(name)) return albumIds.get(name)!;
  const existing = db.select().from(albums).where(eq(albums.name, name)).get();
  if (existing) {
    albumIds.set(name, existing.id);
    return existing.id;
  }
  const id = uuidv4();
  albumIds.set(name, id);
  pending.push({ id, name, artistId: artistId || null, artist });
  return id;
}

// ---------------------------------------------------------------------------
// PLAN stage — figures out everything needed for one song without writing.
// Returns a dedup marker, or the fully-resolved insert params for a brand-new
// song. Async only for the cover download (network); DB is not written here.
// ---------------------------------------------------------------------------
interface PlannedSong {
  id: string;
  params: Record<string, any>;
  albumId?: string | null;
  artistId?: string;
}

interface PlanResult {
  success: boolean;
  deduped?: boolean;
  songId?: string;
  cover?: string;
  error?: string;
  planned?: PlannedSong;
}

async function planSongInsert(
  providerId: string,
  song: OnlineSongResult,
  configured: ReturnType<typeof getSourcePluginConfig>,
  provider: ReturnType<typeof getOnlineProvider>,
  dedupPreloaded: boolean,
  existingFingerprints: Map<string, string>,
  artistsPending: { id: string; name: string }[],
  albumsPending: { id: string; name: string; artistId: string | null; artist: string }[],
  artistIds: Map<string, string>,
  albumIds: Map<string, string>,
  coverUrls: Map<string, string>,
  nowIn?: string,
): Promise<PlanResult> {
  if (!configured || !provider) return { success: false, error: translate("errors.online.notConfigured") };

  const fingerprint = `${providerId}:${song.source}:${song.id}`;
  let existing = existingFingerprints.get(fingerprint);
  if (!existing && !dedupPreloaded) {
    // Single-song call sites (e.g. match.ts), or a batch whose batched preload
    // was skipped (empty list / over-parameterized), don't have the map seeded —
    // look the fingerprint up so repeated matches return the SAME song row.
    // A successful batch preload already covered every fingerprint in the list,
    // so one that is missing here is genuinely new — skip this per-song SELECT.
    const row = db.select().from(songs).where(eq(songs.fingerprint, fingerprint)).get();
    if (row) existing = row.id;
  }
  if (existing) {
    existingFingerprints.set(fingerprint, existing);
    return { success: true, songId: existing, deduped: true };
  }

  // 同曲多源归组(服务端插件开关,默认开):与已有歌曲(本地/WebDAV 核心曲库或
  // 其它平台行)按「规范化标题 + 歌手 + 专辑 + 时长 ±容差」并入同一组。组内
  // 保留所有行——web 行保留作备选源,播放层可按开关优选用本地/WebDAV 源。
  // 插件关闭时 groupId/groupKey 恒为 null:新歌不再入组,平铺 + 按原源播放。
  // 未知时长(duration=0)不参与容差比较,保守新建组,避免误合并不同版本。
  const nt = normalizeGroupText(song.name || "");
  const na = normalizeGroupText(song.artist || "");
  let groupId: string | null = null;
  let groupKey: string | null = null;
  if (songGroupEnabled() && (nt || na)) {
    groupKey = groupKeyForConfig(song.name || "", song.artist || "", song.album || "");
    try {
      const candidates = sqlite.prepare(
        "SELECT id, group_id, duration FROM songs WHERE group_key = ?"
      ).all(groupKey) as { id: string; groupId: string | null; duration: number | null }[];
      groupId = findGroupForSongConfig(candidates, song.duration || null) ?? newGroupId();
    } catch {
      groupId = newGroupId();
    }
  }

  // 批量导入时由外层波循环传共享时间戳,省去每首一次 new Date() 序列化(N 次→1 次);
  // 单首调用(importOnlineSong)不传,这里回退即时生成。
  const now = nowIn ?? new Date().toISOString();
  const songId = uuidv4();
  // Reserve the fingerprint BEFORE any await so concurrent duplicates in the
  // same list collapse onto this id (no double-insert), even while covers load.
  existingFingerprints.set(fingerprint, songId);

  const artistId = planArtist(song.artist, artistIds, artistsPending);
  const albumId = planAlbum(song.album, artistId, song.artist, albumIds, albumsPending);

  // Cache the remote cover locally (like imported playlists). A whole playlist
  // often shares one cover URL — memoize the first downloaded ref per URL in
  // this call and reuse its bytes (local file copy) for later songs, so the
  // same image isn't re-fetched over the network once per song. Map is scoped
  // to a single import call (bounded by distinct covers) and discarded after.
  let coverArt: string | null | undefined;
  if (song.cover) {
    const memoRef = coverUrls.get(song.cover);
    if (memoRef) coverArt = copyOnlineCoverToRef(memoRef, songId);
    if (!coverArt) {
      const cached = await withCoverLimit(() => cacheRemoteCover(song.cover, songId));
      if (cached) {
        coverArt = cached;
        coverUrls.set(song.cover, cached);
      }
      // 封面下载走全局限流(≤2 并发),避免批量匹配时网络洪峰挤占前台请求。
    }
  }

  // Referer 只在 bilibili 需要;其余 source 的 stream_headers 恒为空对象,直接用常量
  // 字符串,避免每首歌各做一次 JSON.stringify(大歌单时 N 次序列化)。
  const streamHeadersJson = song.source === "bilibili"
    ? JSON.stringify({ Referer: "https://www.bilibili.com/" })
    : "{}";

  return {
    success: true,
    songId,
    cover: coverArt || undefined,
    planned: {
      id: songId,
      albumId,
      artistId,
      params: {
        id: songId,
        title: song.name || "Unknown",
        artist: song.artist || "",
        artistId: artistId || null,
        album: song.album || "",
        albumId,
        duration: song.duration || 0,
        contentType: "audio/mpeg",
        suffix: "mp3",
        path: `web:${providerId}:${song.source || providerId}`,
        coverArt: coverArt || null,
        playCount: 0,
        discNumber: 1,
        track: 0,
        genre: "",
        size: 0,
        fingerprint,
        type: "web",
        // streamUrl 是可选能力:纯曲库核实源(huawei-chart 等,能搜索核实但无公开
        // 直链)没有该方法——此前无条件调用直接抛 "provider.streamUrl is not a
        // function" 整首导入失败。此时回落候选自带 url(通常为空),播放首触发
        // streamFallback 空直链兜底解析并回写(见 streamFallback.resolveEmptyUrlStream)。
        url: typeof provider.streamUrl === "function" ? provider.streamUrl(configured, song) : (song.url || null),
        streamHeaders: streamHeadersJson,
        sourceData: JSON.stringify({
          provider: providerId,
          source: song.source,
          remoteId: song.id,
          extra: song.extra || null,
          cover: song.cover || "",
        }),
        pluginEntry: providerId,
        groupId,
        groupKey,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

// Run async workers over a list, bounding the number in flight at once. The
// loop is pull-based (shared index counter) so workers stay busy without
// launching all promises upfront.
async function workerLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<(R | null)[]> {
  const results = new Array(items.length).fill(null) as (R | null)[];
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

// ---------------------------------------------------------------------------
// FLUSH stage — commit all planned DB writes as chunked transactions with
// multi-row VALUES inserts (artists/albums first, then songs, then the
// aggregate count refreshes), sleeping between chunks so an interactive
// main-process import never blocks the event loop for the whole batch.
// ---------------------------------------------------------------------------
const TX_CHUNK = 500;
// refreshCounts 落库用的小分块:单条 CASE update 的列数多(albums 每行 4 参数),
// 需保证参数总数 < SQLite 999 上限。
const COUNT_UPD_CHUNK = 100;
const nowIso = () => new Date().toISOString();

/** Insert the newly-appended artists/albums (from the given indices onward),
 *  in chunked multi-row transactions. Artists always flush before albums so the
 *  albums' `artistId` FK is satisfied. Returns the new "already inserted" tails
 *  so the next call only writes the delta — keeps the peak resident set small
 *  when songs are flushed incrementally instead of all at the end. */
function flushArtistAlbumTail(
  pendingArtists: { id: string; name: string }[],
  pendingAlbums: { id: string; name: string; artistId: string | null; artist: string }[],
  fromArtists: number,
  fromAlbums: number,
): { artists: number; albums: number } {
  const t = nowIso();
  for (let off = fromArtists; off < pendingArtists.length; off += TX_CHUNK) {
    const chunk = pendingArtists.slice(off, off + TX_CHUNK);
    db.transaction(() => {
      if (chunk.length) {
        db.insert(artists).values(chunk.map((c) => ({ id: c.id, name: c.name, albumCount: 0, createdAt: t, updatedAt: t }))).run();
      }
    });
  }
  invalidateArtistList();
  for (let off = fromAlbums; off < pendingAlbums.length; off += TX_CHUNK) {
    const chunk = pendingAlbums.slice(off, off + TX_CHUNK);
    db.transaction(() => {
      if (chunk.length) {
        db.insert(albums).values(chunk.map((c) => ({ id: c.id, name: c.name, artistId: c.artistId, artist: c.artist, year: 0, songCount: 0, duration: 0, createdAt: t, updatedAt: t }))).run();
      }
    });
  }
  return { artists: pendingArtists.length, albums: pendingAlbums.length };
}

/** gate="verify" 时的在线交叉比对:委托 crossVerifySongs(match.ts,动态 import 避免
 *  与其「service.ts 导入」形成静态环)。provider 缺 search 能力时降级放行并记警告
 *  (没有比对对象无从核实,与门禁「有比对对象才谈命中」语义一致)。 */
async function gateVerify(
  providerId: string,
  configured: Record<string, any> | null | undefined,
  provider: any,
  list: OnlineSongResult[],
  opts?: { interactive?: boolean },
): Promise<{ verified: OnlineSongResult[]; rejected: number; libraryHits?: (string | null)[]; verifiedAt?: number[] }> {
  if (!provider || typeof provider.search !== "function" || !configured) {
    log.warn("provider 无 search 能力,门禁 verify 降级为直接入库(无比对对象)", { providerId, count: list.length });
    return { verified: list, rejected: 0 };
  }
  const { crossVerifySongs } = await import("./match.js");
  const r = await crossVerifySongs(providerId, configured, provider, list, { interactive: opts?.interactive });
  if (r.rejected > 0) log.warn("门禁 verify 拒导计数", { providerId, total: list.length, rejected: r.rejected });
  return r;
}

/**
 * 入库门禁模式(hardening,SPEC §1.6.2):
 * - "verify"(默认):本函数内部先跑 crossVerifySongs 在线交叉比对,只有通过
 *   导入门禁的候选才落库——未来新增调用方即使忘了挂门禁,运行时也兜得住;
 * - "verified":调用方已逐首门禁核实(remoteImport/recommendImport/discovery 补全/
 *   auto-match 等既有路径),直接入库,避免双倍网络搜索;
 * - "skip":契约豁免道——用户亲选(歌曲搜索「加入库」,SPEC 明文视为已验证)。
 *   仅显式传本值才放行,审计时可 grep "gate: \"skip\""。
 * provider 无 search 能力(测试假 provider/未配置源)时 verify 降级为原样导入并记
 * 警告——没有比对对象时无从核实,与门禁「有比对对象才谈命中」的语义一致。
 */
export type ImportGateMode = "verify" | "verified" | "skip";

export async function importOnlineSong(
  providerId: string,
  song: OnlineSongResult,
  opts?: { playlistId?: string; userId?: string; gate?: ImportGateMode },
): Promise<{ success: boolean; songId?: string; deduped?: boolean; error?: string; cover?: string }> {
  // 解析一次配置与 provider,避免单首也逐 song 反复查 plugins 表 + 注册表。
  const configured = getSourcePluginConfig(providerId);
  const provider = getOnlineProvider(providerId);

  if ((opts?.gate ?? "verify") === "verify") {
    const g = await gateVerify(providerId, configured, provider, [song], { interactive: true });
    // 库内已有 → 直接复用旧行,不导入重复 web 行
    const localHit = g.libraryHits?.[0];
    if (localHit) {
      return { success: true, songId: localHit, deduped: true };
    }
    if (!g.verified.length) {
      return { success: false, error: `未通过导入门禁(标题/歌手/专辑/时长校验),拒导 ${g.rejected} 首` };
    }
    song = g.verified[0]!;
  }

  const existingFingerprints = new Map<string, string>();
  const artistIds = new Map<string, string>();
  const albumIds = new Map<string, string>();
  const artistsPending: { id: string; name: string }[] = [];
  const albumsPending: { id: string; name: string; artistId: string | null; artist: string }[] = [];

  const plan = await planSongInsert(providerId, song, configured, provider, false, existingFingerprints, artistsPending, albumsPending, artistIds, albumIds, new Map<string, string>());
  if (!plan.success) return { success: false, error: plan.error };
  if (plan.deduped) return { success: true, songId: plan.songId, deduped: true };

  const insertedAlbums = new Set<string>();
  const insertedArtists = new Set<string>();
  if (plan.planned?.albumId) insertedAlbums.add(plan.planned.albumId);
  if (plan.planned?.artistId) insertedArtists.add(plan.planned.artistId);

  flushArtistAlbumTail(artistsPending, albumsPending, 0, 0);
  if (plan.planned) await flushSongs([plan.planned]);
  await refreshCounts(insertedAlbums, insertedArtists);

  return { success: true, songId: plan.songId, deduped: false, cover: plan.cover };
}

export async function importOnlineSongs(
  providerId: string,
  songList: OnlineSongResult[],
  opts?: { playlistId?: string; userId?: string; interactive?: boolean; gate?: ImportGateMode },
): Promise<{ added: number; deduped: number; failed: number; rejected?: number; songs: { id: string; title: string; fingerprint: string }[] }> {
  // 硬化门禁(默认 "verify"):先在线交叉比对,只放行通过导入门禁的候选。
  const configured = getSourcePluginConfig(providerId);
  const provider = getOnlineProvider(providerId);
  if ((opts?.gate ?? "verify") === "verify") {
    const g = await gateVerify(providerId, configured, provider, songList, opts);
    const localHits = g.libraryHits;
    const localHitCount = localHits ? localHits.filter(Boolean).length : 0;
    if (!g.verified.length) {
      if (localHitCount > 0 && localHits) {
        // 全部库内命中 → 直接复用旧行,不发起在线搜索/不重复入库
        const songs = songList
          .map((s, i) => {
            const sid = localHits[i];
            return sid ? { id: sid, title: s.name || "", fingerprint: `${providerId}:${s.source}:${s.id}` } : null;
          })
          .filter((x): x is { id: string; title: string; fingerprint: string } => !!x);
        return { added: 0, deduped: songs.length, failed: 0, songs };
      }
      log.warn("整批未通过导入门禁,拒导", { providerId, total: songList.length, rejected: g.rejected });
      return { added: 0, deduped: 0, failed: 0, rejected: g.rejected, songs: [] };
    }
    songList = g.verified;
  }

  // One batched dedup query instead of one SELECT per song.
  const existingFingerprints = new Map<string, string>();
  let dedupPreloaded = false;
  try {
    const fingerprints = songList.map(s => `${providerId}:${s.source}:${s.id}`);
    // 超大歌单下整批 IN 参数可能超 SQLite 变量上限(999)而抛错降级为逐条
    // 去重。按 TX_CHUNK 分块预载,使任意大小歌单都保持"一次批量扫描"——去重
    // 不再因歌单变长退化,CPU 不会随之回升。
    for (let off = 0; off < fingerprints.length; off += TX_CHUNK) {
      const slice = fingerprints.slice(off, off + TX_CHUNK);
      for (const row of db.select().from(songs).where(inArray(songs.fingerprint, slice)).all()) {
        if (row.fingerprint) existingFingerprints.set(row.fingerprint, row.id);
      }
    }
    dedupPreloaded = fingerprints.length > 0;
  } catch (e) {
    // 引擎不支持/意外错误时优雅降级:去重退回逐 plan 兜底,仍正确。
    log.error("fingerprint 预载失败,退回逐条去重", { providerId, stage: "dedup-preload", err: (e as Error)?.message || e });
  }

  // Preload the artist/album names actually referenced by this list into
  // name->id maps (one batched scan instead of a SELECT/INSERT per song).
  // Falls back gracefully: planArtist/planAlbum re-check the DB on a miss, so
  // even if this preload is skipped correctness (and dedup) is preserved.
  const artistIds = new Map<string, string>();
  const albumIds = new Map<string, string>();
  try {
    const wantArtists = [...new Set(songList.map((s) => (s.artist || "").trim()).filter(Boolean))];
    // 同上:distinct 歌手也可能超 IN 参数上限,分块扫描保持批量。
    for (let off = 0; off < wantArtists.length; off += TX_CHUNK) {
      const slice = wantArtists.slice(off, off + TX_CHUNK);
      for (const r of db.select({ id: artists.id, name: artists.name }).from(artists).where(inArray(artists.name, slice)).all()) {
        if (r.name) artistIds.set(r.name, r.id);
      }
    }
    const wantAlbums = [...new Set(songList.map((s) => (s.album || "").trim()).filter(Boolean))];
    for (let off = 0; off < wantAlbums.length; off += TX_CHUNK) {
      const slice = wantAlbums.slice(off, off + TX_CHUNK);
      for (const r of db.select({ id: albums.id, name: albums.name }).from(albums).where(inArray(albums.name, slice)).all()) {
        if (r.name) albumIds.set(r.name, r.id);
      }
    }
  } catch (e) {
    // 超限/引擎不支持 inArray 时优雅降级:planArtist/Album 逐 miss 回查 DB,仍正确。
    log.error("歌手/专辑预载失败,退回逐条解析", { providerId, stage: "entity-preload", err: (e as Error)?.message || e });
  }

  const artistsPending: { id: string; name: string }[] = [];
  const albumsPending: { id: string; name: string; artistId: string | null; artist: string }[] = [];
  const insertedAlbums = new Set<string>();
  const insertedArtists = new Set<string>();
  // 批内封面去重:URL→已下载 ref,同一封面只网络拉取一次,其余本地复制字节。
  const coverUrls = new Map<string, string>();

  let added = 0, deduped = 0, failed = 0;
  const songsOut: { id: string; title: string; fingerprint: string }[] = [];
  // 本轮**新入库**（非去重命中）的网络歌曲行 id：这批必须过一轮下载流程（见函数末尾）。
  const addedSongIds: string[] = [];

  // 交互操作(用户前端导入)用档位基础并发全速跑,不受 interactive 退让影响;
  // 后台批量(每日推荐同步/自动匹配)用 batchConcurrency()——交互窗口内自动压到 1。
  const conc = opts?.interactive ? interactiveConcurrency() : batchConcurrency();

  // PLAN 按 TX_CHUNK 分波:每波规划完立即落库(先补写本波新增的歌手/专辑保证
  // FK,再写歌曲)并丢弃该波的 params——把峰值常驻内存从"整列表 O(N)"压到
  // "单波 O(TX_CHUNK)"。去重所用的 name→id 映射与封面 memo 仍按整批累积
  // (仅小字符串),跨波正确性(去重/单行)不变。
  // created/updated 时间戳共享一个秒级 now,替代每首 new Date() 序列化。
  const waveNow = nowIso();
  let artFlushed = 0, albFlushed = 0;
  for (let off = 0; off < songList.length; off += TX_CHUNK) {
    const slice = songList.slice(off, off + TX_CHUNK);
    const planned: PlannedSong[] = [];
    const results = await workerLimit(slice, conc, async (s) => {
      try {
        const plan = await planSongInsert(providerId, s, configured, provider, dedupPreloaded, existingFingerprints, artistsPending, albumsPending, artistIds, albumIds, coverUrls, waveNow);
        if (plan.success && plan.songId) {
          if (plan.deduped) deduped++;
          else {
            added++;
            // 只做收集：要不要下、下哪些、哪些该被挡，全部由 fetch 层的下载闸判定。
            addedSongIds.push(plan.songId);
          }
          if (plan.planned) {
            planned.push(plan.planned);
            if (plan.planned.albumId) insertedAlbums.add(plan.planned.albumId);
            if (plan.planned.artistId) insertedArtists.add(plan.planned.artistId);
          }
          return { id: plan.songId, title: s.name, fingerprint: `${providerId}:${s.source}:${s.id}` };
        }
        failed++;
        return null;
      } catch (e) {
        failed++;
        log.error("在线歌曲导入失败", { providerId, songId: s.id, source: s.source, name: s.name, err: (e as Error)?.message || e });
        return null;
      }
    });
    for (const r of results) if (r) songsOut.push(r);

    // 本波落库:先写新增歌手/专辑尾巴,再写本波歌曲(分块事务内多行插入)。
    const ts = flushArtistAlbumTail(artistsPending, albumsPending, artFlushed, albFlushed);
    artFlushed = ts.artists; albFlushed = ts.albums;
    await flushSongs(planned);
    if (off + TX_CHUNK < songList.length) await sleepBetweenBatch();
  }

  // 若有导入的歌曲缺封面,后台限量补全(≤2 并发,不阻塞本流程)。
  // P0 直通导入(onlineSongFromExternalId)构造的歌曲恒无封面,靠这里自动补齐。
  if (songsOut.length > 0) {
    void runCoverBackfill(songsOut.map((r) => r.id)).catch((e: unknown) =>
      log.error("封面后台回填失败", { providerId, count: songsOut.length, err: (e as Error)?.message || e }),
    );
  }

  // 计数聚合更新(每个触达的专辑/歌手一次,聚合 SQL 取最新值)。
  await refreshCounts(insertedAlbums, insertedArtists);

  // ==================== 入库即入队：网络歌曲必须过一轮下载流程 ====================
  //
  // 产品定调 2026-10-11（最根本的一条）：**任何**入库的网络歌曲都必须自动走一轮下载。
  // 这里是最上游、唯一的「平台歌曲落库」收口点 —— 插件歌单导入 / 单曲导入 / 每日推荐
  // 同步 / 跨源匹配 / 发现页全部经本函数，故在这里广播一次即可覆盖全部导入路径，
  // 不需要（也不应该）在各调用点重复接线。
  //
  // 判定与执行全部下沉到 fetch 层（services/fetch/importTrigger.ts，经启动时挂载的钩子）：
  //   - 下载总开关 `fetch.enabled` 关闭 → 导入照常，完全不下载；
  //   - 「本地 / WebDAV 已有实体文件」「时长不匹配」→ 由既有下载闸自动挡住；
  //   - 失败只记日志，**绝不影响导入本身的成功返回**。
  emitImportedSongs(addedSongIds, { providerId });

  return { added, deduped, failed, songs: songsOut };
}

// Chunked flush with a chance to yield between chunks (async wrapper).
async function flushSongs(pendingSongs: PlannedSong[]): Promise<void> {
  for (let off = 0; off < pendingSongs.length; off += TX_CHUNK) {
    const chunk = pendingSongs.slice(off, off + TX_CHUNK);
    db.transaction(() => {
      if (chunk.length) db.insert(songs).values(chunk.map((c) => c.params) as any).run();
    });
    if (off + TX_CHUNK < pendingSongs.length) await sleepBetweenBatch();
  }
}

// Count refreshes are few (one per distinct album/artist touched), but on a big
// go-music-dl playlist that is still hundreds of COUNT(*) scans. Collapse all of
// them into ONE grouped aggregate per entity kind (GROUP BY album_id / artist_id)
// instead of one aggregate query per album/artist — N queries -> 2. Results are
// still a full recompute (an album can also hold pre-existing library songs), so
// behavior is unchanged.
async function refreshCounts(albumIds: Set<string>, artistIds: Set<string>): Promise<void> {
  const albumsList = [...albumIds];
  const artistsList = [...artistIds];

  // Each IN(...) list is capped at TX_CHUNK so the parameterized statement stays
  // within SQLite's variable limit; every chunk is one grouped scan, not one query
  // per id. The count write-back itself is ALSO batched — single CASE UPDATE per
  // COUNT_UPD_CHUNK instead of one UPDATE per album/artist (the old per-id loop
  // ran hundreds of prepare+run on a big go-music-dl playlist).
  for (let off = 0; off < albumsList.length; off += TX_CHUNK) {
    const chunk = albumsList.slice(off, off + TX_CHUNK);
    db.transaction(() => {
      const placeholders = chunk.map(() => "?").join(",");
      const rows = sqlite
        .prepare(`SELECT album_id AS id, COUNT(*) AS cnt, COALESCE(SUM(duration),0) AS dur FROM songs WHERE album_id IN (${placeholders}) GROUP BY album_id`)
        .all(...chunk) as { id: string; cnt: number; dur: number }[];
      const byId = new Map(rows.map((r) => [r.id, r]));
      const t = nowIso();
      for (let u = 0; u < chunk.length; u += COUNT_UPD_CHUNK) {
        const sub = chunk.slice(u, u + COUNT_UPD_CHUNK);
        const ids = sub.map(() => "?").join(",");
        const songCases = sub.map(() => "WHEN ? THEN ?").join(" ");
        const durCases = sub.map(() => "WHEN ? THEN ?").join(" ");
        // 两个 CASE 的占位符各自成段:先放 songCount 的 (id,cnt) 组,再放
        // duration 的 (id,dur) 组,再 updatedAt、IN。不能交错 push,否则绑定错位。
        const songArgs: any[] = [];
        const durArgs: any[] = [];
        for (const a of sub) {
          const r = byId.get(a);
          songArgs.push(a, Number(r?.cnt || 0));
          durArgs.push(a, Math.round(Number(r?.dur || 0)));
        }
        sqlite
          .prepare(`UPDATE albums SET song_count = CASE id ${songCases} END, duration = CASE id ${durCases} END, updated_at = ? WHERE id IN (${ids})`)
          .run(...songArgs, ...durArgs, t, ...sub);
      }
    });
    if (off + TX_CHUNK < albumsList.length) await sleepBetweenBatch();
  }
  for (let off = 0; off < artistsList.length; off += TX_CHUNK) {
    const chunk = artistsList.slice(off, off + TX_CHUNK);
    db.transaction(() => {
      const placeholders = chunk.map(() => "?").join(",");
      const rows = sqlite
        .prepare(`SELECT artist_id AS id, COUNT(*) AS cnt FROM albums WHERE artist_id IN (${placeholders}) GROUP BY artist_id`)
        .all(...chunk) as { id: string; cnt: number }[];
      const byId = new Map(rows.map((r) => [r.id, r]));
      const t = nowIso();
      // 每行 2 参数(WHEN id THEN cnt)+ updatedAt + IN,整块(≤500)会 3n+1 超
      // SQLite 999 上限,同样按 COUNT_UPD_CHUNK 细分。
      for (let u = 0; u < chunk.length; u += COUNT_UPD_CHUNK) {
        const sub = chunk.slice(u, u + COUNT_UPD_CHUNK);
        const cntCases = sub.map(() => "WHEN ? THEN ?").join(" ");
        const ids = sub.map(() => "?").join(",");
        const args: any[] = [];
        for (const a of sub) args.push(a, Number(byId.get(a)?.cnt || 0));
        sqlite
          .prepare(`UPDATE artists SET album_count = CASE id ${cntCases} END, updated_at = ? WHERE id IN (${ids})`)
          .run(...args, t, ...sub);
      }
    });
    if (off + TX_CHUNK < artistsList.length) await sleepBetweenBatch();
  }
}

// ==================== Batch import (mirror scanner.ts counts) ====================
//
// Per-song findOrCreate is gone — replaced by planArtist/planAlbum (one
// SELECT/INSERT per unique name, reused across the whole list, committed in
// the flush) and multi-row song inserts. Count refresh collapses all touched
// albums/artists into two grouped aggregates (GROUP BY) instead of one
// aggregate query per album/artist.