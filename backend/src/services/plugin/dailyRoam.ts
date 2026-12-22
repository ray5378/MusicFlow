// Daily-roam「今日漫游」组合歌单生成器(每用户物理副本)。
//
// 职责:为每个活跃用户在其私有物理歌单 `pl-daily-roam:<userId>` 中生成「今日漫游」
// 组合歌单(目标歌曲总数可配置 count,默认 500 首):
//   1. 配置来源 sourcePlaylists(默认逻辑 id pl-daily-today + pl-daily-local,经统一
//      resolver 解析到当前用户副本并确保生成);
//   2. 四个优先类合歌单(按默认关键词 id,经身份注册表钩子解析逻辑 id);
//   3. 全部类合歌单(身份注册表枚举,不自行拼 pl-kw- 前缀);
//   4. 全库随机(kind='music'、可播放)。
// 排序统一调用 smartShuffleApi().buildOrder(...),本文件不实现第二份分层/间隔算法。
// 当天幂等(comment 含日期),force 强制重建;依赖插件停用/缺失跳过该级,不报错。
import { sqlite } from "../../db/index.js";
import { getPluginConfig } from "../../plugins/registry.js";
import type { ComboPlaylistPlugin, PluginManifest } from "../../plugins/types.js";
import { todayStr } from "./shared.js";
import { pickDailyRotatedCover, syncCoverClaim } from "../playlistCover.js";
import { SCHEDULE_FIELDS } from "./scheduleFields.js";
import { smartShuffleApi } from "../pluginAccess.js";
import {
  findDeclaredLogicalIdForKey,
  findPlaylistDeclaration,
  isDeclaredLogicalPlaylist,
  listDeclaredLogicalIds,
} from "../smartShuffle/identity.js";
import {
  ensureUserPlaylist,
  isUserPlaylistFreshToday,
  listActiveUserIds,
  physicalPlaylistId,
  markUserPlaylistState,
  parsePhysicalPlaylistId,
  readUserPlaylistState,
} from "../smartShuffle/userPlaylists.js";
import { migrateLegacySharedFixedRows } from "../smartShuffle/legacyMigration.js";

export const DAILY_ROAM_PLUGIN_ID = "daily-roam";
export const ROAM_PLAYLIST_ID = "pl-daily-roam";
export const ROAM_TAG = "[daily-recommend-roam]";
const NAME_ROAM = "今日漫游";
// 歌曲总数默认 500,可经插件配置 count 覆盖(1~2000)。
export const DEFAULT_SONG_COUNT = 500;
export const MAX_SONG_COUNT = 2000;

// 默认组合来源:每日推荐 + 本地推荐(逻辑 id 是插件间稳定契约)。
const DEFAULT_SOURCES = ["pl-daily-today", "pl-daily-local"];
// 四个优先类合关键词 id(仅内部匹配常量;逻辑 id 一律经身份注册表钩子解析)。
const PRIORITY_KEYWORD_IDS = ["kw-fcada73f13", "kw-54d5bc9160", "kw-7949f4cdf2", "kw-b63d633a0d"];

export interface RoamResult {
  date: string;
  playlistId: string;
  logicalId?: string;
  userId?: string;
  name: string;
  total: number;
  sources: string[];
  skipped: boolean;
  partial?: boolean;
  status?: "ready" | "generating";
}

export interface RoamGenerateOpts {
  force?: boolean;
  deadline?: number;
  visiting?: Set<string>;
  depth?: number;
}

/** 读配置的源歌单 id 列表(playlist-multi);非法/为空时回落默认两张固定推荐。 */
function loadSources(): string[] {
  try {
    const cfg = getPluginConfig(DAILY_ROAM_PLUGIN_ID) || {};
    const ids = Array.isArray(cfg.sourcePlaylists)
      ? cfg.sourcePlaylists.filter((x: any) => typeof x === "string" && x.length > 0)
      : [];
    return (ids.length > 0 ? ids : DEFAULT_SOURCES).map((x: string) => normalizeRoamSourceId(x));
  } catch {
    return DEFAULT_SOURCES;
  }
}

/** 读配置的歌曲总数(1~2000,默认 500);非法/未配置回落默认。 */
function loadTargetCount(): number {
  try {
    const cfg = getPluginConfig(DAILY_ROAM_PLUGIN_ID) || {};
    const raw = parseInt(String(cfg.count), 10);
    if (Number.isFinite(raw) && raw >= 1) return Math.min(raw, MAX_SONG_COUNT);
    return DEFAULT_SONG_COUNT;
  } catch {
    return DEFAULT_SONG_COUNT;
  }
}

/** 配置来源保存时归一:插件托管逻辑/物理 id 一律归一为逻辑 id。 */
export function normalizeRoamSourceId(raw: string): string {
  const id = String(raw || "").trim();
  if (!id) return id;
  if (isDeclaredLogicalPlaylist(id)) return id;
  const phys = parsePhysicalPlaylistId(id);
  if (phys) return phys.logicalId;
  return id;
}

// 确保当前用户的物理漫游歌单行存在(首次创建)。
function ensureRoamPlaylistRow(userId: string): any {
  const physicalId = physicalPlaylistId(ROAM_PLAYLIST_ID, userId);
  let row = sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(physicalId) as any;
  const now = new Date().toISOString();
  if (!row) {
    sqlite.prepare(`
      INSERT INTO playlists (id, name, owner_id, is_public, comment, cover_art, source_url, source_plugin, source_platform, external_id, sync_enabled, favorite, plugin_logical_id, kind, created_at, updated_at)
      VALUES (?, ?, ?, 0, ?, NULL, NULL, ?, NULL, NULL, 0, 0, ?, 'music', ?, ?)
    `).run(physicalId, NAME_ROAM, userId, ROAM_TAG, DAILY_ROAM_PLUGIN_ID, ROAM_PLAYLIST_ID, now, now);
    row = sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(physicalId) as any;
  } else if (row.name !== NAME_ROAM || row.owner_id !== userId || row.plugin_logical_id !== ROAM_PLAYLIST_ID) {
    sqlite.prepare("UPDATE playlists SET name = ?, owner_id = ?, is_public = 0, plugin_logical_id = ?, updated_at = ? WHERE id = ?")
      .run(NAME_ROAM, userId, ROAM_PLAYLIST_ID, now, physicalId);
    row = sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(physicalId) as any;
  }
  return row;
}

interface RoamEntry {
  songId: string;
  duration: number;
  artist: string | null;
  artistId: string | null;
}

// 收集单个歌单的可播放音乐条目(按 position 顺序)。
function collectSourceEntries(playlistId: string): RoamEntry[] {
  const rows = sqlite.prepare(`
    SELECT ps.song_id AS songId, COALESCE(s.duration, 0) AS duration,
           s.artist AS artist, s.artist_id AS artistId
    FROM playlist_songs ps
    JOIN songs s ON ps.song_id = s.id
    WHERE ps.playlist_id = ? AND ps.playable = 1 AND ps.song_id IS NOT NULL
      AND s.path IS NOT NULL AND COALESCE(s.kind, 'music') = 'music'
    ORDER BY ps.position ASC
  `).all(playlistId) as RoamEntry[];
  return rows;
}

/**
 * 第 4 级补足:全库随机抽取可播放音乐曲目(O(remain) 采样,避免大表 ORDER BY RANDOM()).
 * 过滤口径与补足规则一致:path/suffix 非空、kind='music'、排除已收录曲目。
 */
function pickRandomLibraryEntries(limit: number, exclude: Set<string>): RoamEntry[] {
  if (limit <= 0) return [];
  const baseFrom =
    "FROM songs s WHERE s.path IS NOT NULL AND s.suffix IS NOT NULL AND COALESCE(s.kind, 'music') = 'music'";
  const select = `SELECT s.id AS songId, COALESCE(s.duration, 0) AS duration, s.artist AS artist, s.artist_id AS artistId ${baseFrom}`;
  const meta = sqlite.prepare(`SELECT COUNT(*) AS n, MIN(s.rowid) AS minR, MAX(s.rowid) AS maxR ${baseFrom}`).get() as {
    n: number;
    minR: number | null;
    maxR: number | null;
  };
  if (!meta?.n || meta.maxR == null) return [];

  // 曲库规模接近请求量:全量取回后随机索引抽取(不做整表随机排序)。
  if (meta.n <= limit * 2 + exclude.size) {
    const rows = sqlite.prepare(select).all() as RoamEntry[];
    if (rows.length === 0) return [];
    const picked: RoamEntry[] = [];
    const usedIdx = new Set<number>();
    const maxTry = rows.length * 2 + 10;
    for (let t = 0; t < maxTry && picked.length < limit && usedIdx.size < rows.length; t++) {
      const i = Math.floor(Math.random() * rows.length);
      if (usedIdx.has(i)) continue;
      usedIdx.add(i);
      if (!exclude.has(rows[i].songId)) picked.push(rows[i]);
    }
    return picked;
  }

  const minRowid = meta.minR ?? 1;
  const span = meta.maxR - minRowid + 1;
  // rowid 区间相对请求量很小(空洞极少):小结果集直接随机排序,代价可控。
  if (span <= limit * 4 + exclude.size) {
    const rows = sqlite.prepare(`${select} ORDER BY RANDOM() LIMIT ?`).all(limit + exclude.size) as RoamEntry[];
    return rows.filter((r) => !exclude.has(r.songId)).slice(0, limit);
  }

  // 大曲库:rowid 范围过采样(2x 吸收删除空洞),按 rowid 索引取行,不足再补一批。
  const picked = new Map<string, RoamEntry>();
  const usedRowids = new Set<number>();
  let attempt = 0;
  while (picked.size < limit && attempt < 4) {
    attempt++;
    const want = (limit - picked.size) * 2 + exclude.size;
    const rowids = new Set<number>();
    for (let i = 0; i < want; i++) {
      rowids.add(minRowid + Math.floor(Math.random() * span));
    }
    const arr = [...rowids].filter((r) => !usedRowids.has(r));
    for (const r of arr) usedRowids.add(r);
    for (let i = 0; i < arr.length; i += 500) {
      const batch = arr.slice(i, i + 500);
      const ph = batch.map(() => "?").join(",");
      const rows = sqlite.prepare(`${select} AND s.rowid IN (${ph})`).all(...batch) as RoamEntry[];
      for (const r of rows) {
        if (picked.size >= limit) break;
        if (exclude.has(r.songId) || picked.has(r.songId)) continue;
        picked.set(r.songId, r);
      }
      if (picked.size >= limit) break;
    }
  }
  return [...picked.values()];
}

/** 为指定用户生成/确保「今日漫游」物理副本(目标 500 首,逐级按需 ensure)。 */
export async function generateRoamPlaylistForUser(userId: string, opts: RoamGenerateOpts = {}): Promise<RoamResult> {
  const uid = String(userId || "").trim();
  const dateStr = todayStr();
  if (!uid) {
    return { date: dateStr, playlistId: ROAM_PLAYLIST_ID, name: NAME_ROAM, total: 0, sources: [], skipped: true };
  }
  const physicalId = physicalPlaylistId(ROAM_PLAYLIST_ID, uid);
  const row = ensureRoamPlaylistRow(uid);
  const targetTotal = loadTargetCount();

  // 当天幂等(force 跳过):源歌单在漫游之后又更新或封面撞车 → 跟随重建自愈。
  if (!opts.force && (row.comment || "").includes(dateStr)) {
    const configuredSources = loadSources().map(normalizeRoamSourceId);
    const sourcePhysicalIds = configuredSources
      .filter((s) => isDeclaredLogicalPlaylist(s))
      .map((s) => physicalPlaylistId(s, uid))
      .filter((id) => !!sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(id));
    const srcRows = sourcePhysicalIds.map(
      (id) => sqlite.prepare("SELECT cover_art, updated_at FROM playlists WHERE id = ?").get(id) as any,
    );
    const srcNewer = srcRows.some((s) => s && s.updated_at > row.updated_at);
    const coverClash = !!row.cover_art && srcRows.some((s) => s && s.cover_art === row.cover_art);
    const prevState = readUserPlaylistState(ROAM_PLAYLIST_ID, uid);
    const countChanged = !!prevState && Number(prevState.target_count || 0) !== targetTotal;
    if (!srcNewer && !coverClash && !countChanged) {
      syncCoverClaim(physicalId, dateStr, row.cover_art);
      return { date: dateStr, playlistId: ROAM_PLAYLIST_ID, logicalId: ROAM_PLAYLIST_ID, userId: uid, name: NAME_ROAM, total: 0, sources: [], skipped: true };
    }
  }

  // 同步 ensure 由调用方传入请求级共享 deadline;每日任务(无 deadline)不受 1.8s 预算限制。
  const deadline = typeof opts.deadline === "number" && Number.isFinite(opts.deadline) ? opts.deadline : Number.POSITIVE_INFINITY;
  const visiting = new Set(opts.visiting || []);
  visiting.add(ROAM_PLAYLIST_ID);
  const depth = opts.depth ?? 0;

  const merged: RoamEntry[] = [];
  const seen = new Set<string>();
  const sourceNames: string[] = [];
  const processedLogical = new Set<string>();
  let partial = false;
  let timedOut = false;

  const addEntries = (list: RoamEntry[]): void => {
    for (const e of list) {
      if (merged.length >= targetTotal) return;
      if (!e?.songId || seen.has(e.songId)) continue;
      seen.add(e.songId);
      merged.push(e);
    }
  };

  const collectLogical = async (logicalId: string, label?: string): Promise<boolean> => {
    if (processedLogical.has(logicalId)) return false;
    processedLogical.add(logicalId);
    if (Date.now() >= deadline) {
      timedOut = true;
      partial = true;
      return false;
    }
    // 依赖插件停用/缺失 → 跳过该级(不读取冻结副本、不触发生成)。
    const decl = findPlaylistDeclaration(logicalId);
    if (!decl || !decl.pluginEnabled) return false;
    const res = await ensureUserPlaylist(logicalId, uid, {
      deadline,
      visiting,
      depth: depth + 1,
      requirePlayable: false,
    });
    if (!res.ok || !res.physicalId) {
      if (res.reason === "timeout" || res.reason === "dependency_cycle" || res.reason === "dependency_depth_exceeded") {
        if (res.reason === "timeout") timedOut = true;
        partial = true;
      }
      return false;
    }
    if (res.reason === "timeout" || res.partial) {
      if (res.reason === "timeout") timedOut = true;
      partial = true;
    }
    const entries = collectSourceEntries(res.physicalId);
    if (entries.length > 0) {
      sourceNames.push(label || res.row?.name || logicalId);
      addEntries(entries);
    }
    return entries.length > 0;
  };

  // ---- 第 1 级:配置来源歌单 ----
  for (const rawSrc of loadSources()) {
    if (merged.length >= targetTotal || timedOut) break;
    const src = normalizeRoamSourceId(rawSrc);
    if (!src) continue;
    if (isDeclaredLogicalPlaylist(src)) {
      await collectLogical(src);
      continue;
    }
    const phys = parsePhysicalPlaylistId(src);
    if (phys) {
      // 旧物理 id:跨用户私有副本一律跳过
      if (phys.userId !== uid) continue;
      await collectLogical(phys.logicalId);
      continue;
    }
    const pl = sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(src) as any;
    if (!pl) continue;
    if (pl.owner_id !== uid && !pl.is_public && !pl.source_url) continue;
    const entries = collectSourceEntries(src);
    if (entries.length > 0) {
      sourceNames.push(pl.name || src);
      addEntries(entries);
    }
  }

  // ---- 第 2 级:四个优先类合歌单(逻辑 id 经身份注册表钩子解析) ----
  for (const kwId of PRIORITY_KEYWORD_IDS) {
    if (merged.length >= targetTotal || timedOut) break;
    const logical = findDeclaredLogicalIdForKey(kwId);
    if (logical) await collectLogical(logical);
  }

  // ---- 第 3 级:全部类合歌单(identity 枚举 scope 声明) ----
  if (merged.length < targetTotal && !timedOut) {
    for (const logical of listDeclaredLogicalIds()) {
      if (merged.length >= targetTotal || timedOut) break;
      if (processedLogical.has(logical)) continue;
      const decl = findPlaylistDeclaration(logical);
      if (!decl || decl.kind !== "scope" || !decl.pluginEnabled) continue;
      await collectLogical(logical);
    }
  }

  // ---- 第 4 级:全库随机(kind='music' 可播放,过滤已收录) ----
  if (merged.length < targetTotal && !timedOut && Date.now() < deadline) {
    const remain = targetTotal - merged.length;
    addEntries(pickRandomLibraryEntries(remain, seen));
  }

  // 没有任何可播放内容:保留旧歌单,不报错(等源歌单生成后再重建)。
  if (merged.length === 0) {
    return {
      date: dateStr,
      playlistId: ROAM_PLAYLIST_ID,
      logicalId: ROAM_PLAYLIST_ID,
      userId: uid,
      name: NAME_ROAM,
      total: 0,
      sources: loadSources(),
      skipped: true,
      partial: timedOut || partial,
    };
  }

  // ---- 统一智能排序(head 打乱起播 + tail 沉底 + 歌手间隔) ----
  const entryKeyOf = (e: RoamEntry, i: number) => `${e.songId}#${i}`;
  const keyToEntry = new Map<string, RoamEntry>();
  const items = merged.map((e, i) => {
    const key = entryKeyOf(e, i);
    keyToEntry.set(key, e);
    return { entryKey: key, songId: e.songId, artist: e.artist ?? "", artistId: e.artistId ?? null };
  });
  let ordered = merged;
  try {
    const built = smartShuffleApi().buildOrder({
      userId: uid,
      playlistId: ROAM_PLAYLIST_ID,
      items,
      mode: "shuffle",
      now: Date.now(),
    });
    if (built && Array.isArray(built.order) && built.order.length === items.length) {
      ordered = built.order.map((k) => keyToEntry.get(k)).filter(Boolean) as RoamEntry[];
    }
  } catch {
    /* 插件停用/异常 → 保持来源顺序,不阻塞生成 */
  }

  // ---- 写回物理歌单(事务) ----
  const now = new Date().toISOString();
  const tx = sqlite.transaction((list: RoamEntry[]) => {
    sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id = ?").run(physicalId);
    const insert = sqlite.prepare("INSERT INTO playlist_songs (playlist_id, song_id, position, playable, created_at) VALUES (?, ?, ?, 1, ?)");
    list.forEach((it, pos) => insert.run(physicalId, it.songId, pos, now));
  });
  tx(ordered);

  const totalDuration = ordered.reduce((s, e) => s + (e.duration || 0), 0);
  let cover: string | null = null;
  if (ordered.length > 0) {
    cover = pickDailyRotatedCover(physicalId, { dateStr });
  }
  const label = sourceNames.length > 0 ? sourceNames.join(" + ") : "全库随机";
  sqlite.prepare("UPDATE playlists SET song_count = ?, duration = ?, cover_art = ?, comment = ?, updated_at = ? WHERE id = ?")
    .run(ordered.length, totalDuration, cover, `${ROAM_TAG} ${dateStr} 合并自「${label}」`, now, physicalId);

  // status:超时中断=generating(后台/下次可续跑);完成但曲库确实不足=ready + partial。
  const isPartial = ordered.length < targetTotal || partial || timedOut;
  markUserPlaylistState(ROAM_PLAYLIST_ID, uid, {
    status: timedOut ? "generating" : "ready",
    startedAt: now,
    completedAt: timedOut ? null : now,
    lastGeneratedAt: now,
    targetCount: targetTotal,
    partial: isPartial,
  });

  return {
    date: dateStr,
    playlistId: ROAM_PLAYLIST_ID,
    logicalId: ROAM_PLAYLIST_ID,
    userId: uid,
    name: NAME_ROAM,
    total: ordered.length,
    sources: loadSources(),
    skipped: false,
    partial: isPartial,
    status: timedOut ? "generating" : "ready",
  };
}

/** 旧共享 pl-daily-roam 行迁移:为活跃用户生成物理副本后删除旧共享行。 */
export async function migrateLegacySharedRoam(): Promise<{ migrated: number; removed: boolean }> {
  const legacy = sqlite.prepare("SELECT * FROM playlists WHERE id = ? AND plugin_logical_id IS NULL").get(ROAM_PLAYLIST_ID) as any;
  if (!legacy) return { migrated: 0, removed: false };
  let migrated = 0;
  for (const uid of listActiveUserIds()) {
    const r = await generateRoamPlaylistForUser(uid, { force: false });
    if (!r.skipped && r.total > 0) migrated++;
  }
  const tx = sqlite.transaction(() => {
    sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id = ?").run(ROAM_PLAYLIST_ID);
    // 旧共享行可能被收藏/有学习进度/封面认领/待匹配/推荐池引用:删主行前先清引用(FK 安全)。
    for (const pSql of [
      "DELETE FROM playlist_favorites WHERE playlist_id = ?",
      "DELETE FROM study_playlist_progress WHERE playlist_id = ?",
      "DELETE FROM playlist_cover_claims WHERE playlist_id = ?",
      "DELETE FROM plugin_auto_match_jobs WHERE playlist_id = ?",
      "DELETE FROM recommend_pool WHERE source_type = 'playlist' AND source_id = ?",
    ]) {
      try {
        sqlite.prepare(pSql).run(ROAM_PLAYLIST_ID);
      } catch {
        /* 老库/极简单测可能缺表:忽略 */
      }
    }
    sqlite.prepare("DELETE FROM playlists WHERE id = ? AND plugin_logical_id IS NULL").run(ROAM_PLAYLIST_ID);
  });
  tx();
  return { migrated, removed: true };
}

// ==================== Plugin (recommender, comboPlaylist) ====================

export const dailyRoamManifest: PluginManifest = {
  id: DAILY_ROAM_PLUGIN_ID,
  name: "今日漫游",
  version: "1.0.0",
  type: "recommender",
  description: "合并「每日推荐」与「本地推荐」生成「今日漫游」组合歌单(去重)",
  capabilities: ["comboPlaylist"],
  defaultEnabled: true,
  playlistPolicy: "user-scoped",
  configSchema: [
    { key: "count", label: "歌曲总数", type: "number", default: DEFAULT_SONG_COUNT, help: "生成的今日漫游歌曲总数量(1~2000,默认 500)" },
    {
      key: "sourcePlaylists",
      label: "组合来源歌单",
      type: "playlist-multi",
      help: "从这些歌单合并生成「今日漫游」(默认:每日推荐 + 本地推荐,可多选、可搜索)。至少保留 1 个。",
      default: DEFAULT_SOURCES,
    },
    { key: "showOnHome", label: "在首页显示", type: "switch", default: true, help: "是否把本插件生成的歌单固定在首页顶部展示(按下方位次排序)" },
    { key: "homePosition", label: "首页显示位次", type: "number", default: 1, help: "首页顶部固定展示的第几张(1 起)。0 = 未固定。与其它开了「在首页显示」的插件位次不能重复,保存时会自动校验。" },
  ],
    ...SCHEDULE_FIELDS,
  // 插件侧 i18n 字典:默认文案即中文,故 zh 省略、只补 en。前端按当前界面语言取用。
  i18n: {
    en: {
      name: "Today's Roam",
      description:
        "Merge Daily Recommendation and Local Recommendation into the Today's Roam combined playlist (deduplicated)",
      documentation: `### Features
Merges other recommended playlists into the "Today's Roam" combined playlist (fixed id: \`pl-daily-roam\`) — the pinned card at the top of the home page.

### How it works
1. After the daily / local recommendations are generated, the scheduler calls this plugin's \`runDailyJob()\` via the \`comboPlaylist\` capability;
2. Reads the configured "combination source playlists" (default: Daily Recommendation + Local Recommendation), merges all playable entries and deduplicates by song;
3. Rebuilds "Today's Roam" (replacing the previous day's version).

### Notes
- **Configurable sources**: add/remove source playlists in the plugin settings (two fixed recommended playlists by default).
- **Song count**: configurable via \`count\` (1–2000, default 500); still ordered by the Smart Shuffle plugin at generation time.`,
      fields: {
        count: {
          label: "Song count",
          help: "Total number of songs in Today's Roam (1–2000, default 500).",
        },
        sourcePlaylists: {
          label: "Combination source playlists",
          help: "Merge these playlists to build Today's Roam (default: Daily Recommendation + Local Recommendation, multi-select, searchable). At least 1 required.",
        },
        showOnHome: {
          label: "Show on home",
          help: "Whether to pin this plugin's generated playlist at the top of the home page (ordered by home position).",
        },
        homePosition: {
          label: "Home display position",
          help: "The position (1-based) of this plugin's fixed card at the home top. 0 = not pinned. Cannot duplicate another plugin's position; auto-validated on save.",
        },
        scheduleEnabled: {
          label: "Participate in daily scheduled sync",
          help: "When off, the scheduled daily sync skips this plugin (manual refresh still works).",
        },
        runOnBoot: {
          label: "Run once on container startup",
          help: "When on, MusicFlow runs this plugin's playlist once on every startup/restart to keep it fresh.",
        },
        batchParallel: {
          label: "Allow parallel execution",
          help: "Off (default): this plugin's scheduled/batch jobs always run serially in the global queue; On: allowed to run in parallel with other plugins that enable this switch (uses more CPU but is faster).",
        },
      },
    },
  },
  // 首页展示时对应的固定歌单(核心按此聚合首页固定卡,不写死歌单 id)。
  homePlaylistId: ROAM_PLAYLIST_ID,
  documentation: `### 功能介绍
合并其他推荐歌单生成「今日漫游」组合歌单（固定 id：\`pl-daily-roam\`），首页顶部固定展示的就是它。

### 处理逻辑
1. 调度器在每日推荐 / 本地推荐生成之后,按 \`comboPlaylist\` 能力调用本插件的 \`runDailyJob()\`;
2. 读取配置的「组合来源歌单」(默认:每日推荐 + 本地推荐),合并所有**可播放**条目并按歌曲去重;
3. 重建「今日漫游」歌单(覆盖当天旧版)。

### 说明
- **歌曲总数可配置**:配置项 \`count\`(1~2000,默认 500),生成时仍统一经智能随机插件排序;
- **组合来源可配置**:在插件设置页可增删来源歌单(默认两张固定推荐);
- 来源歌单全部为空时保留旧内容,不报错;
- 停用本插件后「今日漫游」不再更新,但两个源歌单照常生成。`,
};

async function runRoamDailyJob(opts?: { force?: boolean }): Promise<string | null> {
  try {
    migrateLegacySharedFixedRows();
  } catch {
    /* 忽略 */
  }
  await migrateLegacySharedRoam();
  const users = listActiveUserIds();
  let totalUsers = 0;
  let totalSongs = 0;
  for (const uid of users) {
    try {
      const r = await generateRoamPlaylistForUser(uid, { force: opts?.force });
      if (!r.skipped && r.total > 0) {
        totalUsers++;
        totalSongs += r.total;
      }
    } catch {
      /* 单个用户失败不阻塞其它用户 */
    }
  }
  if (totalUsers === 0) return null;
  return `${todayStr()}: 为 ${totalUsers} 位活跃用户生成今日漫游 (共 ${totalSongs} 首)`;
}

export const dailyRoamPlugin: ComboPlaylistPlugin = {
  manifest: dailyRoamManifest,
  async runDailyJob(opts?: { force?: boolean }): Promise<string | null> {
    return runRoamDailyJob(opts);
  },
  async generateForUser(userId: string, opts?: { force?: boolean; deadline?: number; visiting?: Set<string>; depth?: number }) {
    return generateRoamPlaylistForUser(userId, opts);
  },
  /**
   * 读路径新鲜度:今日已生成且源歌单未更新/无封面撞车才算新鲜;否则返回 false,
   * 让 ensureUserPlaylist 立即调 generateForUser 走自愈重建(不等到每日任务)。
   */
  isUserPlaylistFresh(logicalId: string, userId: string, nowMs?: number): boolean {
    const uid = String(userId || "").trim();
    if (!uid) return false;
    if (logicalId !== ROAM_PLAYLIST_ID) return isUserPlaylistFreshToday(logicalId, uid, nowMs);
    const physicalId = physicalPlaylistId(ROAM_PLAYLIST_ID, uid);
    const row = sqlite
      .prepare("SELECT id, comment, cover_art, updated_at FROM playlists WHERE id = ?")
      .get(physicalId) as any;
    if (!row) return false;
    const configuredSources = loadSources().map(normalizeRoamSourceId);
    const sourcePhysicalIds = configuredSources
      .filter((s) => isDeclaredLogicalPlaylist(s))
      .map((s) => physicalPlaylistId(s, uid))
      .filter((id) => !!sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(id));
    const srcRows = sourcePhysicalIds.map(
      (id) => sqlite.prepare("SELECT cover_art, updated_at FROM playlists WHERE id = ?").get(id) as any,
    );
    const srcNewer = srcRows.some((s) => s && s.updated_at > row.updated_at);
    const coverClash = !!row.cover_art && srcRows.some((s) => s && s.cover_art === row.cover_art);
    if (srcNewer || coverClash) return false;
    const st = readUserPlaylistState(ROAM_PLAYLIST_ID, uid);
    if (st && Number(st.target_count || 0) !== loadTargetCount()) return false;
    return isUserPlaylistFreshToday(ROAM_PLAYLIST_ID, uid, nowMs);
  },
  async generateComboPlaylist(opts?: { force?: boolean }) {
    const summary = await runRoamDailyJob(opts);
    return summary ? { ok: true, summary } : { ok: true, skipped: true };
  },
};
