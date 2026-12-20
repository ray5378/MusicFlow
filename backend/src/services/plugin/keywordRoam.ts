// ==================== 关键词漫游内置插件(recommender / localPlatformRecommend) ====================
//
// 用途:按「歌单名包含关键词」把歌单归到关键词虚拟分类下(不写歌曲标签、不建
// 关键词↔歌单/歌曲表),提供:
//   - 关键词配置同步(configSchema.keywords text-list,| 表示别名 OR,首词为显示名);
//   - 实时命中歌单(排除系统歌单 / 关键词漫游歌单,只匹配 kind='music');
//   - 计数缓存(共享集合 = 公开 + 导入/插件歌单;当前用户视图叠加本人私有歌单);
//   - 每个关键词每日一份去重随机动态漫游歌单(pl-kw-<keywordId>,≤1000 首,当日幂等,
//     漏跑/新关键词首次访问懒生成);
//   - 当日封面(从命中歌单随机抽一张,回退歌单首曲封面,再回退 null);
//   - 首页「关键词」分区(recommendLocal,走 /v1/local-recommend 链路)。
//
// 数据表:keywords(id, keyword_raw, keyword_display, sort_order, 计数缓存, 当日封面)。
// 动态歌单落 playlists 表(source_plugin='keyword-roam'),普通列表/搜索/REST getPlaylists
// 统一隐藏,只经关键词入口/首页卡片访问;歌单详情与曲目接口照常可用。

import crypto from "crypto";
import { sqlite } from "../../db/index.js";
import { createLogger } from "../../utils/logger.js";
import type { PluginManifest } from "../../plugins/types.js";
import { resolveCoverFile, firstPlayableCoverRef } from "../playlistCover.js";
import { todayStr, systemOwnerId } from "./shared.js";
import { SCHEDULE_FIELDS } from "./scheduleFields.js";

const log = createLogger("KEYWORD-ROAM");

export const KEYWORD_ROAM_PLUGIN_ID = "keyword-roam";
/** 动态漫游歌单在 playlists.source_plugin 上的归属标记(隐藏过滤依据)。 */
export const KEYWORD_ROAM_SOURCE_PLUGIN = "keyword-roam";
export const KEYWORD_ROAM_PLAYLIST_PREFIX = "pl-kw-";
export const KEYWORD_ROAM_MAX_SONGS = 1000;
export const DEFAULT_HOME_COUNT = 6;
export const MAX_HOME_COUNT = 50;
export const DEFAULT_KEYWORDS = [
  // 现有类合歌单(补全别名扩大召回)
  "抖音|短视频",
  "热歌|热门|爆款|最火|飙升|神曲",
  "经典|怀旧|老歌|金曲|回忆|珍藏",
  "粤语|港乐|香港|港风",
  "流行|POP|国语",
  "DJ|舞曲|慢摇|串烧|蹦迪|夜店|劲爆",
  "学习|自习|刷题|专注|背书|考试|考研",
  "车载|开车|兜风|车友|驾驶",
  // 新增:高命中主题(伤感/民谣/抒情/情歌 排前,首页默认展示前12个)
  "伤感|伤心|流泪|emo|心碎|失恋|难过",
  "民谣",
  "抒情|慢歌",
  "情歌|对唱|告白|恋爱|甜蜜|浪漫|婚礼",
  // 新增:场景/曲风/情绪/地区/音质
  "助眠|睡眠|睡前|失眠|催眠|哄睡|好梦|安眠|睡觉|卧室|白噪音|冥想",
  "新歌|上新|新曲|抢鲜|首发",
  "说唱|嘻哈|Rap|HipHop|Hip-Hop|Trap",
  "电音|电子|EDM|House|Techno|Synthwave|Funk|Disco",
  "影视|OST|原声|配乐|主题曲|插曲|电影|电视剧|古偶",
  "综艺|音综|选秀",
  "K歌|KTV|麦霸|唱歌|浴室|点唱",
  "纯音|纯音乐|轻音乐|钢琴|古典|器乐|吉他",
  "欧美|英文|英语",
  "治愈|疗愈|放松|减压|解压",
  "古风|国风|国潮|国乐|戏腔",
  "无损|HiFi|发烧|试音|煲机|DSD",
  "华语|国语",
];

const HOUSE_TAG = "[keyword-roam]";
const COUNTS_SIG_KEY = "keyword-roam:counts-signature";
const COUNTS_AT_KEY = "keyword-roam:counts-at";
const COUNTS_TTL_MS = 10 * 60_000;

export interface ParsedKeyword {
  /** 规范化 raw:别名 trim/去重后以 | 连接(如 流行|POP)。 */
  raw: string;
  /** 展示名:第一个别名。 */
  display: string;
  /** 全部别名(OR 匹配)。 */
  aliases: string[];
}

export interface KeywordRow {
  id: string;
  keyword_raw: string;
  keyword_display: string;
  sort_order: number;
  playlist_count: number;
  song_count: number;
  cover_playlist_id: string | null;
  cover_ref: string | null;
  cover_date: string | null;
  created_at: string;
  updated_at: string;
}

export interface KeywordView {
  id: string;
  raw: string;
  name: string;
  playlistCount: number;
  songCount: number;
  coverArt: string | null;
  roamPlaylistId: string;
}

export interface KeywordPlaylistItem {
  id: string;
  name: string;
  coverArt: string;
  songCount: number;
  duration: number;
  sourcePlatform: string;
  public: boolean;
  updatedAt: string;
}

interface PlaylistLiteRow {
  id: string;
  name: string;
  owner_id: string;
  is_public: number;
  cover_art: string | null;
  song_count: number;
  duration: number;
  source_platform: string | null;
  source_url: string | null;
  source_plugin: string | null;
  updated_at: string | null;
  created_at: string | null;
}

// ==================== 关键词解析 / 稳定 id ====================

/** 解析一行关键词配置:按 | 拆别名,trim、去空、去重(忽略大小写重复)、保序。 */
export function parseKeywordRaw(raw: string): ParsedKeyword | null {
  const parts = String(raw ?? "").split("|").map((s) => s.trim()).filter(Boolean);
  const aliases: string[] = [];
  const seen = new Set<string>();
  for (const p of parts) {
    const k = p.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    aliases.push(p);
  }
  if (aliases.length === 0) return null;
  return { raw: aliases.join("|"), display: aliases[0], aliases };
}

/** 规范化配置里的关键词列表(text-list 数组或换行字符串)。 */
export function normalizeKeywordList(input: unknown): ParsedKeyword[] {
  let lines: string[] = [];
  if (Array.isArray(input)) {
    lines = input.flatMap((x) => String(x ?? "").split(/\r?\n/));
  } else if (typeof input === "string") {
    lines = input.split(/\r?\n/);
  }
  const out: ParsedKeyword[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const p = parseKeywordRaw(line);
    if (!p) continue;
    const key = p.raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

/** 关键词稳定 id:kw- + sha1(raw) 前 10 位(删除后重新加回 id 不漂移)。 */
export function keywordIdFor(raw: string): string {
  const digest = crypto.createHash("sha1").update(raw).digest("hex").slice(0, 10);
  return `kw-${digest}`;
}

/** 关键词动态漫游歌单 id:pl-<keywordId>。 */
export function roamPlaylistIdFor(keywordId: string): string {
  return `pl-${keywordId}`;
}

/** 某歌单 id 是否关键词漫游动态歌单。 */
export function isKeywordRoamPlaylistId(id: string): boolean {
  return !!id && id.startsWith(KEYWORD_ROAM_PLAYLIST_PREFIX);
}

// ==================== 配置读取 ====================

export interface KeywordRoamConfig {
  keywords: ParsedKeyword[];
  homeCount: number;
  sortOrder: number;
  enabled: boolean;
}

/** 读插件行(直查 DB,不依赖 registry 的启用态缓存),返回解析后的配置。 */
export function getKeywordRoamConfig(): KeywordRoamConfig {
  let row: { enabled?: number; config?: string } | undefined;
  try {
    row = sqlite
      .prepare("SELECT enabled, config FROM plugins WHERE name = ?")
      .get(KEYWORD_ROAM_PLUGIN_ID) as any;
  } catch {
    row = undefined;
  }
  let cfg: any = {};
  if (row?.config) {
    try {
      cfg = JSON.parse(row.config) || {};
    } catch {
      cfg = {};
    }
  }
  const rawList =
    cfg.keywords !== undefined ? cfg.keywords : DEFAULT_KEYWORDS;
  const keywords = normalizeKeywordList(rawList);
  const hcRaw = parseInt(String(cfg.homeCount), 10);
  const homeCount =
    Number.isFinite(hcRaw) && hcRaw > 0 ? Math.min(hcRaw, MAX_HOME_COUNT) : DEFAULT_HOME_COUNT;
  const soRaw = parseInt(String(cfg.sortOrder), 10);
  const sortOrder = Number.isFinite(soRaw) && soRaw > 0 ? soRaw : 30;
  return { keywords, homeCount, sortOrder, enabled: !!row?.enabled };
}

export function isKeywordRoamEnabled(): boolean {
  return getKeywordRoamConfig().enabled;
}

// ==================== settings 小工具 ====================

function getSetting(key: string): string {
  try {
    const r = sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
      | { value?: string }
      | undefined;
    return r?.value ?? "";
  } catch {
    return "";
  }
}

function setSetting(key: string, value: string): void {
  try {
    sqlite
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, new Date().toISOString());
  } catch (e: any) {
    log.warn("写入 settings 失败", { key, err: e?.message || e });
  }
}

/** 歌单表签名(数量 + 最新更新时间 + 歌曲数合计):任一歌单增删改/加删歌都会变化。 */
function playlistsSignature(): string {
  const r = sqlite
    .prepare(
      "SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), '') AS m, COALESCE(SUM(song_count), 0) AS s FROM playlists",
    )
    .get() as { c: number; m: string; s: number };
  return `${r?.c ?? 0}|${r?.m ?? ""}|${r?.s ?? 0}`;
}

function touchCountsSignature(): void {
  setSetting(COUNTS_SIG_KEY, playlistsSignature());
  setSetting(COUNTS_AT_KEY, String(Date.now()));
}

// ==================== keywords 表读写 / 配置同步 ====================

export function listKeywordRows(): KeywordRow[] {
  return sqlite
    .prepare("SELECT * FROM keywords ORDER BY sort_order ASC, id ASC")
    .all() as unknown as KeywordRow[];
}

export function getKeywordRow(id: string): KeywordRow | undefined {
  return sqlite.prepare("SELECT * FROM keywords WHERE id = ?").get(id) as unknown as
    | KeywordRow
    | undefined;
}

/** 删除某关键词的动态漫游歌单及其曲目(只删 source_plugin='keyword-roam' 的行)。 */
function deleteRoamPlaylist(roamId: string): void {
  sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id = ?").run(roamId);
  sqlite
    .prepare("DELETE FROM playlists WHERE id = ? AND COALESCE(source_plugin, '') = ?")
    .run(roamId, KEYWORD_ROAM_SOURCE_PLUGIN);
  try {
    sqlite.prepare("DELETE FROM playlist_cover_claims WHERE playlist_id = ?").run(roamId);
  } catch {
    /* 旧库可能无该表,忽略 */
  }
}

/** 删除关键词行 + 动态漫游歌单(配置里移除关键词时调用)。 */
function deleteKeywordRow(row: KeywordRow): void {
  const roamId = roamPlaylistIdFor(row.id);
  sqlite.transaction(() => {
    deleteRoamPlaylist(roamId);
    sqlite.prepare("DELETE FROM keywords WHERE id = ?").run(row.id);
  })();
}

/**
 * 把插件配置的 keywords 同步进 keywords 表:
 *   - 配置里已不存在的关键词:删除 keywords 行 + 对应动态漫游歌单及其歌曲;
 *   - 新增关键词:插入行(id=kw-<sha1(raw)>);
 *   - 已有行:按配置顺序刷新 sort_order / 显示名。
 * 配置与表已一致时零写入(快速返回)。
 */
export function syncKeywordsFromConfig(): KeywordRow[] {
  const desired = getKeywordRoamConfig().keywords;
  const existing = listKeywordRows();
  const same =
    existing.length === desired.length &&
    desired.every((k, i) => {
      const r = existing[i];
      return (
        !!r &&
        r.id === keywordIdFor(k.raw) &&
        r.keyword_raw === k.raw &&
        r.keyword_display === k.display &&
        Number(r.sort_order) === i
      );
    });
  if (same) return existing;

  const now = new Date().toISOString();
  const desiredSet = new Set(desired.map((k) => k.raw));
  for (const row of existing) {
    if (!desiredSet.has(row.keyword_raw)) deleteKeywordRow(row);
  }
  const upsert = sqlite.prepare(`
    INSERT INTO keywords (id, keyword_raw, keyword_display, sort_order, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(keyword_raw) DO UPDATE SET
      keyword_display = excluded.keyword_display,
      sort_order = excluded.sort_order,
      updated_at = excluded.updated_at
    WHERE keywords.keyword_display != excluded.keyword_display
       OR keywords.sort_order != excluded.sort_order
  `);
  sqlite.transaction(() => {
    desired.forEach((k, i) => {
      upsert.run(keywordIdFor(k.raw), k.raw, k.display, i, now, now);
    });
  })();
  return listKeywordRows();
}

// ==================== 实时命中歌单查询 ====================

const SHARED_VISIBILITY_SQL =
  "(p.is_public = 1 OR (p.source_url IS NOT NULL AND p.source_url != ''))";

function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => "\\" + c);
}

/**
 * 命中某关键词的歌单(实时按名称匹配,kind='music',排除系统歌单与关键词漫游歌单)。
 *   - sharedOnly:只返回共享集合(公开 + 导入/插件歌单);
 *   - privateOwnerId:只返回该用户的私有(非共享)命中歌单;
 *   - userId:共享集合 ∪ 该用户自己的私有歌单;
 *   - 都不传:等同 sharedOnly。
 * 结果按最近更新倒序;系统固定推荐歌单(各推荐插件 manifest 声明的
 * homePlaylistId/homePlaylistIds)在 JS 层剔除。
 * 注意:此处**不得**静态 import fixedRecommend.js —— 它会经 jobRunner →
 * batch/runner → memory/reclaim → source/online/index → plugins/builtins 回到
 * builtins,形成 builtins → keywordRoam → fixedRecommend → … → builtins 循环,
 * 导致 manifest 尚在 TDZ 就被访问。改为直接按 plugins 表的 manifest 收集 id
 * (不写死 pl-daily-* 字面量,符合 check-fixed-playlist-ids 守卫)。
 */
function collectFixedHomeIds(): Set<string> {
  const ids = new Set<string>();
  try {
    const rows = sqlite.prepare("SELECT manifest FROM plugins").all() as { manifest?: string }[];
    for (const r of rows) {
      let m: any;
      try {
        m = JSON.parse(r.manifest || "{}");
      } catch {
        continue;
      }
      if (!m) continue;
      if (m.homePlaylistId) ids.add(String(m.homePlaylistId));
      if (Array.isArray(m.homePlaylistIds)) {
        for (const c of m.homePlaylistIds) {
          if (c && c.id) ids.add(String(c.id));
        }
      }
    }
  } catch {
    // plugins 表尚不存在时忽略(极端初始化阶段),由下方 source_plugin 排除兜底
  }
  return ids;
}
export function queryMatchingPlaylists(
  parsed: ParsedKeyword,
  opts: { sharedOnly?: boolean; privateOwnerId?: string; userId?: string } = {},
): PlaylistLiteRow[] {
  const likeSql = parsed.aliases.map(() => "p.name LIKE ? ESCAPE '\\'").join(" OR ");
  const params: any[] = parsed.aliases.map((a) => `%${escapeLike(a)}%`);
  const conds = [
    "p.kind = 'music'",
    "COALESCE(p.source_plugin, '') != 'keyword-roam'",
    `(${likeSql})`,
  ];
  if (opts.privateOwnerId) {
    conds.push("p.owner_id = ?");
    params.push(opts.privateOwnerId);
    conds.push(`NOT ${SHARED_VISIBILITY_SQL}`);
  } else if (opts.userId) {
    conds.push(`(${SHARED_VISIBILITY_SQL} OR p.owner_id = ?)`);
    params.push(opts.userId);
  } else {
    conds.push(SHARED_VISIBILITY_SQL);
  }
  const rows = sqlite
    .prepare(
      `SELECT p.id, p.name, p.owner_id, p.is_public, p.cover_art, p.song_count, p.duration,
              p.source_platform, p.source_url, p.source_plugin, p.updated_at, p.created_at
       FROM playlists p
       WHERE ${conds.join(" AND ")}
       ORDER BY COALESCE(p.updated_at, p.created_at) DESC, p.id ASC`,
    )
    .all(...params) as unknown as PlaylistLiteRow[];
  const fixedIds = collectFixedHomeIds();
  return rows.filter((r) => !fixedIds.has(r.id));
}

/** 收集多个歌单里可播放歌曲的去重 song_id 列表(分批 IN 查询,避免 SQLite 变量上限)。 */
export function collectDistinctSongIds(playlistIds: string[]): string[] {
  const ids = [...new Set(playlistIds.filter(Boolean))];
  if (ids.length === 0) return [];
  const seen = new Set<string>();
  const CHUNK = 400;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const ph = chunk.map(() => "?").join(",");
    const rows = sqlite
      .prepare(
        `SELECT DISTINCT song_id FROM playlist_songs
         WHERE playlist_id IN (${ph}) AND playable = 1 AND song_id IS NOT NULL`,
      )
      .all(...chunk) as { song_id: string }[];
    for (const r of rows) seen.add(r.song_id);
  }
  return [...seen];
}

function sumSongDurations(songIds: string[]): number {
  if (songIds.length === 0) return 0;
  let total = 0;
  const CHUNK = 400;
  for (let i = 0; i < songIds.length; i += CHUNK) {
    const chunk = songIds.slice(i, i + CHUNK);
    const ph = chunk.map(() => "?").join(",");
    const rows = sqlite
      .prepare(`SELECT duration FROM songs WHERE id IN (${ph})`)
      .all(...chunk) as { duration: number | null }[];
    for (const r of rows) total += r.duration || 0;
  }
  return total;
}

/** Fisher–Yates 洗牌(返回新数组)。 */
function shuffle<T>(arr: T[]): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ==================== 计数缓存 ====================

/** 全量重算所有关键词的共享集合计数(歌单数 + 去重歌曲数)。返回实际更新行数。 */
export function refreshAllKeywordCounts(): number {
  const rows = listKeywordRows();
  if (rows.length === 0) return 0;
  const now = new Date().toISOString();
  const upd = sqlite.prepare(`
    UPDATE keywords SET playlist_count = ?, song_count = ?, updated_at = ?
    WHERE id = ? AND (playlist_count != ? OR song_count != ?)
  `);
  let updated = 0;
  for (const row of rows) {
    const parsed = parseKeywordRaw(row.keyword_raw);
    const matched = parsed ? queryMatchingPlaylists(parsed, { sharedOnly: true }) : [];
    const pc = matched.length;
    const sc = pc > 0 ? collectDistinctSongIds(matched.map((m) => m.id)).length : 0;
    const r = upd.run(pc, sc, now, row.id, pc, sc);
    updated += Number(r?.changes || 0);
  }
  return updated;
}

/** 计数缓存惰性刷新:歌单签名变化(或超过 TTL)时全量重算。返回是否发生了重算。 */
export function refreshKeywordCountsIfStale(force = false): boolean {
  const sig = playlistsSignature();
  const stored = getSetting(COUNTS_SIG_KEY);
  const at = parseInt(getSetting(COUNTS_AT_KEY) || "0", 10) || 0;
  if (!force && stored === sig && at > 0 && Date.now() - at < COUNTS_TTL_MS) return false;
  refreshAllKeywordCounts();
  touchCountsSignature();
  return true;
}

/**
 * 当前用户可见范围内的关键词计数:
 * 共享集合用缓存值;若该用户有命中的私有歌单,再按「共享 ∪ 本人私有」实时重算
 * (避免把缓存值与私有部分简单相加导致重复计数)。
 */
function countsForUser(row: KeywordRow, userId?: string): { playlistCount: number; songCount: number } {
  const cachedPlaylists = Number(row.playlist_count || 0);
  const cachedSongs = Number(row.song_count || 0);
  if (!userId) return { playlistCount: cachedPlaylists, songCount: cachedSongs };
  const parsed = parseKeywordRaw(row.keyword_raw);
  if (!parsed) return { playlistCount: cachedPlaylists, songCount: cachedSongs };
  const privateRows = queryMatchingPlaylists(parsed, { privateOwnerId: userId });
  if (privateRows.length === 0) return { playlistCount: cachedPlaylists, songCount: cachedSongs };
  const sharedRows = queryMatchingPlaylists(parsed, { sharedOnly: true });
  const ids = [...new Set([...sharedRows.map((r) => r.id), ...privateRows.map((r) => r.id)])];
  return { playlistCount: ids.length, songCount: collectDistinctSongIds(ids).length };
}

// ==================== 动态漫游歌单 / 当日封面 ====================

export interface EnsureKeywordRoamResult {
  date: string;
  playlistId: string;
  total: number;
  skipped: boolean;
  matchedPlaylists: number;
}

interface PickedCover {
  ref: string | null;
  file: string | null;
  playlistId: string | null;
}

/**
 * 当日封面:从命中歌单里随机抽一张。
 *   - 优先抽歌单自身可解析封面(封面 ref = pl-<playlistId>,同时把原封面文件名写入
 *     动态歌单的 cover_art,使 pl-kw-* 封面请求也能拿到图);
 *   - 都没有则回退某张命中歌单的首曲封面 ref;
 *   - 仍没有返回 null(前端占位图)。
 */
function pickDailyCover(matched: PlaylistLiteRow[]): PickedCover {
  const order = shuffle(matched);
  for (const r of order) {
    if (r.cover_art && /\.(jpg|jpeg|png|gif|webp)$/i.test(r.cover_art) && resolveCoverFile(r.cover_art)) {
      return { ref: `pl-${r.id}`, file: r.cover_art, playlistId: r.id };
    }
  }
  for (const r of order) {
    const first = firstPlayableCoverRef(r.id);
    if (first) return { ref: first, file: null, playlistId: r.id };
  }
  return { ref: null, file: null, playlistId: null };
}

/**
 * 确保某关键词的当日动态漫游歌单存在(当日幂等;opts.force 强制重建)。
 *   - 命中歌单为 0:不保留动态歌单(删除旧行),封面清空,cover_date 记为当天;
 *   - 歌曲按 song_id 跨命中歌单去重后随机打乱,截断 ≤1000 首;
 *   - 动态歌单 is_public=1(内容只来自共享集合,详情/曲目接口对所有登录用户可用),
 *     source_plugin='keyword-roam'(普通列表/搜索/REST getPlaylists 统一隐藏)。
 */
export function ensureKeywordRoam(
  keywordId: string,
  opts?: { force?: boolean; dateStr?: string },
): EnsureKeywordRoamResult | null {
  const row = getKeywordRow(keywordId);
  if (!row) return null;
  const dateStr = opts?.dateStr || todayStr();
  const roamId = roamPlaylistIdFor(row.id);

  if (!opts?.force && row.cover_date === dateStr) {
    const pl = sqlite.prepare("SELECT song_count FROM playlists WHERE id = ?").get(roamId) as
      | { song_count?: number }
      | undefined;
    return {
      date: dateStr,
      playlistId: roamId,
      total: Number(pl?.song_count || 0),
      skipped: true,
      matchedPlaylists: Number(row.playlist_count || 0),
    };
  }

  const parsed = parseKeywordRaw(row.keyword_raw);
  const matched = parsed ? queryMatchingPlaylists(parsed, { sharedOnly: true }) : [];
  const now = new Date().toISOString();

  if (!parsed || matched.length === 0) {
    sqlite.transaction(() => {
      deleteRoamPlaylist(roamId);
      sqlite
        .prepare(
          `UPDATE keywords SET playlist_count = 0, song_count = 0,
             cover_playlist_id = NULL, cover_ref = NULL, cover_date = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(dateStr, now, row.id);
    })();
    touchCountsSignature();
    return { date: dateStr, playlistId: roamId, total: 0, skipped: true, matchedPlaylists: 0 };
  }

  const matchedIds = matched.map((m) => m.id);
  const allSongs = collectDistinctSongIds(matchedIds);
  const picked = shuffle(allSongs).slice(0, KEYWORD_ROAM_MAX_SONGS);
  const duration = sumSongDurations(picked);
  const cover = pickDailyCover(matched);
  const display = parsed.display;
  const name = `${display}·漫游`;
  const comment = `${HOUSE_TAG} ${dateStr} 类合歌单「${display}」漫游 ${picked.length} 首`;
  const owner = systemOwnerId();

  const tx = sqlite.transaction(() => {
    const existing = sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(roamId);
    if (!existing) {
      sqlite
        .prepare(
          `INSERT INTO playlists (id, name, owner_id, is_public, comment, cover_art,
             source_url, source_platform, source_plugin, external_id, sync_enabled, kind,
             created_at, updated_at)
           VALUES (?, ?, ?, 1, ?, ?, NULL, '', ?, NULL, 0, 'music', ?, ?)`,
        )
        .run(roamId, name, owner, comment, cover.file, KEYWORD_ROAM_SOURCE_PLUGIN, now, now);
    } else {
      sqlite
        .prepare(
          `UPDATE playlists SET name = ?, owner_id = ?, is_public = 1, comment = ?, cover_art = ?,
             source_url = NULL, source_platform = '', source_plugin = ?, sync_enabled = 0,
             kind = 'music', updated_at = ?
           WHERE id = ?`,
        )
        .run(name, owner, comment, cover.file, KEYWORD_ROAM_SOURCE_PLUGIN, now, roamId);
    }
    sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id = ?").run(roamId);
    const ins = sqlite.prepare(
      "INSERT INTO playlist_songs (playlist_id, song_id, position, playable, created_at) VALUES (?, ?, ?, 1, ?)",
    );
    picked.forEach((sid, pos) => ins.run(roamId, sid, pos, now));
    sqlite
      .prepare("UPDATE playlists SET song_count = ?, duration = ? WHERE id = ?")
      .run(picked.length, duration, roamId);
    sqlite
      .prepare(
        `UPDATE keywords SET playlist_count = ?, song_count = ?,
           cover_playlist_id = ?, cover_ref = ?, cover_date = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(matched.length, allSongs.length, cover.playlistId, cover.ref, dateStr, now, row.id);
  });
  tx();
  touchCountsSignature();

  return {
    date: dateStr,
    playlistId: roamId,
    total: picked.length,
    skipped: false,
    matchedPlaylists: matched.length,
  };
}

// ==================== 对外视图 ====================

/** 关键词列表(按 sort_order 升序;0 命中也返回)。插件停用时返回空 + disabled。 */
export function getKeywordsForUser(userId?: string): { items: KeywordView[]; disabled?: boolean } {
  const cfg = getKeywordRoamConfig();
  if (!cfg.enabled) return { items: [], disabled: true };
  syncKeywordsFromConfig();
  refreshKeywordCountsIfStale();
  const today = todayStr();
  const rows = listKeywordRows();
  const items: KeywordView[] = [];
  for (const row of rows) {
    let cur = row;
    if (cur.cover_date !== today) {
      try {
        ensureKeywordRoam(cur.id, { dateStr: today });
        cur = getKeywordRow(cur.id) || cur;
      } catch (e: any) {
        log.warn(`懒生成关键词漫游失败(${cur.keyword_raw})`, { err: e?.message || e });
      }
    }
    const counts = countsForUser(cur, userId);
    items.push({
      id: cur.id,
      raw: cur.keyword_raw,
      name: cur.keyword_display,
      playlistCount: counts.playlistCount,
      songCount: counts.songCount,
      coverArt: cur.cover_ref || null,
      roamPlaylistId: roamPlaylistIdFor(cur.id),
    });
  }
  return { items };
}

/** 某关键词的命中歌单分页(只返回歌单,不含歌曲)。关键词不存在返回 null。 */
export function getKeywordPlaylists(
  keywordId: string,
  userId: string | undefined,
  opts: { page?: number; pageSize?: number; query?: string } = {},
): {
  keyword: KeywordView;
  total: number;
  page: number;
  pageSize: number;
  items: KeywordPlaylistItem[];
} | null {
  let row = getKeywordRow(keywordId);
  if (!row) {
    // 关键词可能刚由配置新增但尚未同步:先同步一次再试
    if (isKeywordRoamEnabled()) {
      syncKeywordsFromConfig();
      row = getKeywordRow(keywordId);
    }
  }
  if (!row) return null;
  const parsed = parseKeywordRaw(row.keyword_raw);
  if (!parsed) return null;

  if (isKeywordRoamEnabled()) {
    const today = todayStr();
    if (row.cover_date !== today) {
      try {
        ensureKeywordRoam(row.id, { dateStr: today });
        row = getKeywordRow(row.id) || row;
      } catch (e: any) {
        log.warn(`懒生成关键词漫游失败(${row.keyword_raw})`, { err: e?.message || e });
      }
    }
  }

  const page = Math.max(1, Math.floor(Number(opts.page) || 1));
  const pageSize = Math.min(100, Math.max(1, Math.floor(Number(opts.pageSize) || 20)));
  const query = String(opts.query || "").trim().toLowerCase();
  let matched = queryMatchingPlaylists(parsed, userId ? { userId } : { sharedOnly: true });
  if (query) matched = matched.filter((p) => (p.name || "").toLowerCase().includes(query));
  const total = matched.length;
  const slice = matched.slice((page - 1) * pageSize, page * pageSize);
  const items: KeywordPlaylistItem[] = slice.map((p) => ({
    id: p.id,
    name: p.name,
    coverArt: `pl-${p.id}`,
    songCount: Number(p.song_count || 0),
    duration: Number(p.duration || 0),
    sourcePlatform: p.source_platform || "",
    public: !!p.is_public,
    updatedAt: p.updated_at || p.created_at || "",
  }));
  const counts = countsForUser(row, userId);
  const keyword: KeywordView = {
    id: row.id,
    raw: row.keyword_raw,
    name: row.keyword_display,
    playlistCount: counts.playlistCount,
    songCount: counts.songCount,
    coverArt: row.cover_ref || null,
    roamPlaylistId: roamPlaylistIdFor(row.id),
  };
  return { keyword, total, page, pageSize, items };
}

// ==================== 首页推荐(recommendLocal) ====================

export interface KeywordChannel {
  source: string;
  name: string;
  count: number;
  sortOrder: number;
  playlists: {
    id: string;
    name: string;
    coverArt: string | null;
    songCount: number;
    /** 命中歌单数(频道全量页卡片副标题用;首页截断结果可选)。 */
    playlistCount?: number;
    imported: true;
    kind: "keyword";
  }[];
}

/**
 * 首页「关键词」分区:按配置顺序取前 homeCount 个有命中的关键词,每个关键词一张
 * 歌单样式卡片(id = 对应动态漫游歌单 pl-kw-*,封面为当日抽取的命中歌单封面)。
 * 0 命中不显示;插件停用返回空 channels。
 */
export function recommendLocalKeywords(): { channels: KeywordChannel[] } {
  try {
    const cfg = getKeywordRoamConfig();
    if (!cfg.enabled) return { channels: [] };
    syncKeywordsFromConfig();
    refreshKeywordCountsIfStale();
    const today = todayStr();
    const rows = listKeywordRows();
    const picked = rows.filter((r) => Number(r.playlist_count || 0) > 0).slice(0, cfg.homeCount);
    const playlists: KeywordChannel["playlists"] = [];
    for (const row of picked) {
      let cur = row;
      if (cur.cover_date !== today) {
        try {
          ensureKeywordRoam(cur.id, { dateStr: today });
          cur = getKeywordRow(cur.id) || cur;
        } catch (e: any) {
          log.warn(`懒生成关键词漫游失败(${cur.keyword_raw})`, { err: e?.message || e });
        }
      }
      const roamId = roamPlaylistIdFor(cur.id);
      const pl = sqlite.prepare("SELECT song_count FROM playlists WHERE id = ?").get(roamId) as
        | { song_count?: number }
        | undefined;
      const songCount = Number(pl?.song_count || 0);
      if (songCount <= 0) continue;
      playlists.push({
        id: roamId,
        name: cur.keyword_display,
        coverArt: cur.cover_ref || null,
        songCount,
        playlistCount: Number(cur.playlist_count || 0),
        imported: true,
        kind: "keyword",
      });
    }
    if (playlists.length === 0) return { channels: [] };
    return {
      channels: [
        {
          source: "keyword",
          name: "类合歌单",
          count: playlists.length,
          sortOrder: cfg.sortOrder,
          playlists,
        },
      ],
    };
  } catch (e: any) {
    log.error("keyword recommendLocal failed", { err: e?.message || e });
    return { channels: [] };
  }
}

/**
 * 频道全量模式(风格页「类合歌单」/ 频道页):返回**全部**类合歌单(含 0 命中,
 * 按配置顺序),不做 homeCount 截断;每项附命中歌单数 playlistCount 与命中歌曲数
 * songCount(与 /v1/keywords 同口径,卡片副标题「N 个歌单 · M 首」)。
 * 插件停用时返回空 channels。
 */
export function recommendLocalKeywordsFull(): { channels: KeywordChannel[] } {
  try {
    const cfg = getKeywordRoamConfig();
    if (!cfg.enabled) return { channels: [] };
    syncKeywordsFromConfig();
    refreshKeywordCountsIfStale();
    const today = todayStr();
    const rows = listKeywordRows();
    const playlists: KeywordChannel["playlists"] = [];
    for (const row of rows) {
      let cur = row;
      if (cur.cover_date !== today) {
        try {
          ensureKeywordRoam(cur.id, { dateStr: today });
          cur = getKeywordRow(cur.id) || cur;
        } catch (e: any) {
          log.warn(`懒生成关键词漫游失败(${cur.keyword_raw})`, { err: e?.message || e });
        }
      }
      const counts = countsForUser(cur);
      playlists.push({
        id: roamPlaylistIdFor(cur.id),
        name: cur.keyword_display,
        coverArt: cur.cover_ref || null,
        songCount: counts.songCount,
        playlistCount: counts.playlistCount,
        imported: true,
        kind: "keyword",
      });
    }
    if (playlists.length === 0) return { channels: [] };
    return {
      channels: [
        {
          source: "keyword",
          name: "类合歌单",
          count: playlists.length,
          sortOrder: cfg.sortOrder,
          playlists,
        },
      ],
    };
  } catch (e: any) {
    log.error("keyword recommendLocal(full) failed", { err: e?.message || e });
    return { channels: [] };
  }
}

// ==================== 每日任务 ====================

/** 每日任务:同步配置 → 重算计数 → 为每个关键词生成/重建当日动态歌单与封面。 */
export function runKeywordRoamDailyJob(opts?: { force?: boolean }): string | null {
  try {
    const cfg = getKeywordRoamConfig();
    if (!cfg.enabled) return null;
    syncKeywordsFromConfig();
    refreshAllKeywordCounts();
    const dateStr = todayStr();
    const rows = listKeywordRows();
    let totalSongs = 0;
    for (const row of rows) {
      const r = ensureKeywordRoam(row.id, { force: opts?.force, dateStr });
      totalSongs += Number(r?.total || 0);
    }
    touchCountsSignature();
    if (rows.length === 0) return null;
    return `${dateStr}: ${rows.length} 个类合歌单,漫游歌单共 ${totalSongs} 首`;
  } catch (e: any) {
    log.error("keyword roam daily job failed", { err: e?.message || e });
    return null;
  }
}

// ==================== Plugin (recommender, localPlatformRecommend) ====================

export const keywordRoamManifest: PluginManifest = {
  id: KEYWORD_ROAM_PLUGIN_ID,
  name: "类合歌单漫游",
  version: "1.0.0",
  type: "recommender",
  description: "按歌单名归类类合歌单,提供类合歌单详情与每日漫游动态歌单及首页卡片",
  capabilities: ["localPlatformRecommend"],
  defaultEnabled: true,
  configSchema: [
    {
      key: "keywords",
      label: "类合歌单列表",
      type: "text-list",
      default: DEFAULT_KEYWORDS,
      resetDefault: true,
      group: "frontend",
      help: "一行一个类合歌单,支持 | 表示别名(如 流行|POP 命中歌单名含“流行”或“POP”的歌单);显示名为第一个词;行顺序即首页与风格页显示顺序,可用上下按钮调整。",
    },
    {
      key: "homeCount",
      label: "首页显示类合歌单数",
      type: "number",
      default: DEFAULT_HOME_COUNT,
      group: "frontend",
      help: "1~50,默认 6;按类合歌单配置顺序取前 N 个有命中的类合歌单。",
    },
    {
      key: "sortOrder",
      label: "首页显示顺序",
      type: "number",
      default: 30,
      group: "frontend",
      help: "数值越小越靠前(默认 30)。",
    },
    ...SCHEDULE_FIELDS,
  ],
  i18n: {
    en: {
      name: "Merged Playlist Roam",
      description:
        "Group playlists by names into merged playlists, with merged-playlist detail, daily deduplicated roam playlists and home cards",
      documentation: `### Features
Virtual keyword tags derived from playlist names: any music playlist whose name contains a configured keyword (or one of its \`|\` aliases) is grouped under that keyword. No song tags are written and no keyword↔song table is kept.

### How it works
1. The \`keywords\` config is a \`text-list\` (one keyword per line, \`|\` means OR aliases, e.g. \`流行|POP\`). The first alias is the display name.
2. Daily job (\`runDailyJob\`): syncs keywords, recomputes cached playlist/song counts, and rebuilds one deduplicated random roam playlist per keyword (\`pl-kw-<keywordId>\`, at most 1000 songs; lazily generated on first access if missed).
3. A daily cover is picked randomly from the keyword's matching playlists (falls back to the first song cover, then to the placeholder).
4. \`recommendLocal()\` returns a home channel named "类合歌单" with one playlist-style card per merged playlist (ordered by config order, limited by \`homeCount\`, cards with 0 matches hidden).

### Notes
- Only \`kind='music'\` playlists are matched; system playlists (daily / roam / random) and keyword roam playlists themselves are excluded.
- Visibility: public + imported/plugin playlists are shared; your own private playlists are added only to your own view.
- Disabling the plugin hides keyword entries and stops updating roam playlists (existing playlists are kept).`,
      fields: {
        keywords: {
          label: "Merged playlists",
          help: "One entry per line; use | for aliases (e.g. 流行|POP matches playlists containing either word). The first word is the display name; row order is the display order on Home and Styles (use the up/down buttons to reorder).",
        },
        homeCount: {
          label: "Home merged playlist count",
          help: "1–50, default 6; shows the first N merged playlists (in config order) that have matches.",
        },
        sortOrder: {
          label: "Home display order",
          help: "Smaller values appear first (default 30).",
        },
        scheduleEnabled: {
          label: "Participate in daily scheduled sync",
          help: "When off, the scheduled daily sync skips this plugin (manual refresh still works).",
        },
        runOnBoot: {
          label: "Run once on container startup",
          help: "When on, MusicFlow runs this plugin's daily job once on every startup/restart.",
        },
        batchParallel: {
          label: "Allow parallel execution",
          help: "Off (default): scheduled jobs run serially in the global queue; On: may run in parallel with other plugins that enable this switch.",
        },
      },
    },
  },
  documentation: `### 功能介绍
按「歌单名包含类合歌单词」把音乐歌单归类到类合歌单下(不写歌曲标签、不建类合歌单↔歌曲表)。支持 \`|\` 表示别名 OR(如 \`流行|POP\`),显示名为第一个词;内置默认类合歌单:抖音、热歌、经典、粤语、流行|POP、DJ、学习、车载,可删可加、可用上下按钮调整顺序,"恢复默认"仅回填表单。

### 处理逻辑
1. 配置 \`keywords\`(text-list,一行一个类合歌单)同步进 keywords 表,数组顺序即显示顺序;
2. 实时按歌单名匹配(仅 \`kind='music'\`,排除今日推荐/本地推荐/今日漫游/随机歌曲等系统歌单与类合歌单漫游歌单自身);共享集合 = 公开 + 导入/插件歌单,当前用户视图再叠加自己的私有歌单;
3. 每日任务:重算计数缓存 → 每个类合歌单生成/重建当日动态漫游歌单(跨歌单按 song_id 去重后随机,上限 1000 首,当日幂等,漏跑/新类合歌单首次访问懒生成)→ 随机抽一张命中歌单封面作为当日封面(回退首曲封面,再回退占位图);
4. \`recommendLocal()\` 输出首页「类合歌单」分区:按配置顺序取前 \`homeCount\` 个有命中的类合歌单,每个类合歌单一张歌单样式卡片(封面为当日封面,点播放 = 随机漫游,点卡片进入 = 命中歌单列表)。

### 说明
- 动态漫游歌单(\`pl-kw-<keywordId>\`,名称 \`<首词>·漫游\`)不出现在普通歌单列表/搜索/REST getPlaylists,只经类合歌单入口/首页卡片访问;
- 每次播放/随机漫游由端侧对当天动态歌单重新洗牌;投屏走 \`playMode:'shuffle'\`;
- 停用本插件后首页分区与类合歌单入口隐藏,动态歌单停止更新但保留;重新启用后恢复。`,
};

export const keywordRoamPlugin: any = {
  manifest: keywordRoamManifest,
  async runDailyJob(opts?: { force?: boolean }): Promise<string | null> {
    return runKeywordRoamDailyJob(opts);
  },
  async recommendLocal(config?: any): Promise<{ channels: KeywordChannel[] }> {
    // full:true = 频道全量模式(不按 homeCount 截断、含 0 命中)。
    if (config && config.full === true) return recommendLocalKeywordsFull();
    return recommendLocalKeywords();
  },
};
