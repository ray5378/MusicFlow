// ==================== 关键词漫游内置插件(recommender / localPlatformRecommend) ====================
//
// 用途:按「歌单名包含关键词」把歌单归到关键词虚拟分类下(不写歌曲标签),提供:
//   - 关键词配置同步(configSchema.keywords text-list,| 表示别名 OR,首词为显示名);
//   - 共享命中歌单预计算到 keyword_playlists(按歌单签名惰性重建),详情直接 JOIN 读取;
//   - 计数缓存(共享集合 = 公开 + 导入/插件歌单;当前用户视图叠加本人私有歌单);
//   - 每个关键词每日一份去重随机动态漫游歌单(pl-kw-<keywordId>,≤配置歌曲总数,当日幂等,
//     漏跑/新关键词首次访问懒生成);
//   - 当日封面(从命中歌单随机抽一张,回退歌单首曲封面,再回退 null);
//   - 首页「关键词」分区(recommendLocal,走 /v1/local-recommend 链路)。
//
// 数据表:keywords(id, keyword_raw, keyword_display, sort_order, 计数缓存, 当日封面);
// keyword_playlists(keyword_id, playlist_id, position) 共享命中关系快照。
// 动态歌单落 playlists 表(source_plugin='keyword-roam'),普通列表/搜索/REST getPlaylists
// 统一隐藏,只经关键词入口/首页卡片访问;歌单详情与曲目接口照常可用。

import crypto from "crypto";
import { sqlite } from "../../db/index.js";
import { createLogger } from "../../utils/logger.js";
import type { PluginManifest } from "../../plugins/types.js";
import { resolveCoverFile, firstPlayableCoverRef } from "../playlistCover.js";
import { todayStr } from "./shared.js";
import { SCHEDULE_FIELDS } from "./scheduleFields.js";
import { smartShuffleApi, smartShuffleAdmin } from "../pluginAccess.js";
import {
  isUserPlaylistFreshToday,
  listActiveUserIds,
  markUserPlaylistState,
  readUserPlaylistState,
} from "../smartShuffle/userPlaylists.js";
import { listDeclaredLogicalIds } from "../smartShuffle/identity.js";

const log = createLogger("KEYWORD-ROAM");

export const KEYWORD_ROAM_PLUGIN_ID = "keyword-roam";
/** 动态漫游歌单在 playlists.source_plugin 上的归属标记(隐藏过滤依据)。 */
export const KEYWORD_ROAM_SOURCE_PLUGIN = "keyword-roam";
export const KEYWORD_ROAM_PLAYLIST_PREFIX = "pl-kw-";
// 歌曲总数默认 500,可经插件配置 count 覆盖(1~2000)。
export const DEFAULT_SONG_COUNT = 500;
export const MAX_SONG_COUNT = 2000;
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
const RELATIONS_SIG_KEY = "keyword-roam:relations-signature";
const RELATIONS_AT_KEY = "keyword-roam:relations-at";
const COUNTS_TTL_MS = 10 * 60_000;
// 自动匹配/歌单同步会频繁更新歌单签名;签名变了也不允许每次请求都同步全量重算,
// 至少间隔 30s 再刷一次,避免长时间阻塞事件循环把 /keywords、/genres 一起拖超时。
const COUNTS_MIN_INTERVAL_MS = 30_000;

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

/** 关键词动态漫游歌单**逻辑 id**:pl-<keywordId>(对外统一使用)。 */
export function roamPlaylistIdFor(keywordId: string): string {
  return `pl-${keywordId}`;
}

/** 关键词动态漫游歌单**物理副本 id**:<logicalId>:<userId>(仅内部/管理员只读审计)。 */
export function roamPhysicalPlaylistIdFor(keywordId: string, userId: string): string {
  return `${roamPlaylistIdFor(keywordId)}:${String(userId || "").trim()}`;
}

/** 某歌单 id 是否关键词漫游动态歌单(兼容逻辑 id 与物理副本 id)。 */
export function isKeywordRoamPlaylistId(id: string): boolean {
  return !!id && id.startsWith(KEYWORD_ROAM_PLAYLIST_PREFIX);
}

/** 从逻辑/物理漫游歌单 id 解析 keywordId;非类合 id 返回 null。 */
export function keywordIdFromRoamId(id: string): string | null {
  const raw = String(id || "");
  if (!raw.startsWith(KEYWORD_ROAM_PLAYLIST_PREFIX)) return null;
  let rest = raw.slice(KEYWORD_ROAM_PLAYLIST_PREFIX.length);
  const colon = rest.indexOf(":");
  if (colon >= 0) rest = rest.slice(0, colon);
  if (!rest) return null;
  return `kw-${rest}`;
}

export interface KeywordRoamUserStateRow {
  keyword_id: string;
  user_id: string;
  date_str: string;
  playlist_id: string;
  generated_at: string;
}

/** 读用户级幂等状态 (keyword, user, date)。 */
export function getKeywordRoamUserState(
  keywordId: string,
  userId: string,
  dateStr: string,
): KeywordRoamUserStateRow | undefined {
  try {
    return sqlite
      .prepare("SELECT * FROM keyword_roam_user_state WHERE keyword_id = ? AND user_id = ? AND date_str = ?")
      .get(keywordId, userId, dateStr) as unknown as KeywordRoamUserStateRow | undefined;
  } catch {
    return undefined;
  }
}

// ==================== 配置读取 ====================

export interface KeywordRoamConfig {
  keywords: ParsedKeyword[];
  homeCount: number;
  sortOrder: number;
  count: number;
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
  const cntRaw = parseInt(String(cfg.count), 10);
  const count =
    Number.isFinite(cntRaw) && cntRaw >= 1 ? Math.min(cntRaw, MAX_SONG_COUNT) : DEFAULT_SONG_COUNT;
  return { keywords, homeCount, sortOrder, count, enabled: !!row?.enabled };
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

/** 删单行歌单及其所有关联(曲目/封面占位/待匹配任务/推荐池/收藏)。 */
function purgePlaylistRow(roamId: string): void {
  sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id = ?").run(roamId);
  try {
    // 外键引用:任一用户的学习进度可能引用该歌单,不清会 FK 失败。
    sqlite.prepare("DELETE FROM study_playlist_progress WHERE playlist_id = ?").run(roamId);
  } catch {
    /* 旧库可能无该表,忽略 */
  }
  try {
    sqlite.prepare("DELETE FROM playlist_cover_claims WHERE playlist_id = ?").run(roamId);
  } catch {
    /* 旧库可能无该表,忽略 */
  }
  try {
    sqlite.prepare("DELETE FROM plugin_auto_match_jobs WHERE playlist_id = ?").run(roamId);
  } catch {
    /* 旧库可能无该表,忽略 */
  }
  try {
    sqlite.prepare("DELETE FROM playlist_favorites WHERE playlist_id = ?").run(roamId);
  } catch {
    /* 旧库可能无该表,忽略 */
  }
  try {
    sqlite.prepare("DELETE FROM recommend_pool WHERE source_type = 'playlist' AND source_id = ?").run(roamId);
  } catch {
    /* 旧库可能无该表,忽略 */
  }
  sqlite.prepare("DELETE FROM playlists WHERE id = ?").run(roamId);
}

/** 删除某关键词的动态漫游歌单及其曲目(旧共享行或本人副本)。 */
function deleteRoamPlaylist(roamId: string): void {
  purgePlaylistRow(roamId);
}

/** 列出某关键词逻辑 id 对应的全部物理副本行 id(含旧共享行本身)。 */
function listRoamRowsForKeyword(keywordId: string): string[] {
  const logicalId = roamPlaylistIdFor(keywordId);
  const rows = sqlite
    .prepare(
      "SELECT id FROM playlists WHERE plugin_logical_id = ? OR id = ? OR id LIKE ?",
    )
    .all(logicalId, logicalId, `${logicalId}:%`) as { id: string }[];
  return rows.map((r) => r.id);
}

/** 删除关键词行 + 全部用户副本/状态/待匹配任务/推荐池;返回需清理 override 的逻辑 id。 */
function deleteKeywordRow(row: KeywordRow): string[] {
  const logicalId = roamPlaylistIdFor(row.id);
  const ids = new Set<string>(listRoamRowsForKeyword(row.id));
  ids.add(logicalId);
  sqlite.transaction(() => {
    for (const id of ids) purgePlaylistRow(id);
    sqlite.prepare("DELETE FROM playlists WHERE plugin_logical_id = ?").run(logicalId);
    sqlite.prepare("DELETE FROM keyword_roam_user_state WHERE keyword_id = ?").run(row.id);
    sqlite.prepare("DELETE FROM plugin_playlist_user_state WHERE logical_id = ?").run(logicalId);
    sqlite.prepare("DELETE FROM recommend_pool WHERE source_type = 'playlist' AND source_id = ?").run(logicalId);
    sqlite.prepare("DELETE FROM keywords WHERE id = ?").run(row.id);
  })();
  return [logicalId];
}

/** 删除某关键词所有用户副本(0 命中刷新时清理旧副本;保留 keywords 行与状态表)。 */
function deleteAllCopiesForKeyword(keywordId: string): void {
  const ids = listRoamRowsForKeyword(keywordId).filter((id) => id !== roamPlaylistIdFor(keywordId));
  if (ids.length === 0) return;
  sqlite.transaction(() => {
    for (const id of ids) purgePlaylistRow(id);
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
  const removedLogicalIds: string[] = [];
  for (const row of existing) {
    if (!desiredSet.has(row.keyword_raw)) removedLogicalIds.push(...deleteKeywordRow(row));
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
  // 关键词配置变化(新增/删除/重排/别名):关系快照与计数缓存立即失效,下个请求强制重算。
  try {
    sqlite.prepare("DELETE FROM keyword_playlists").run();
  } catch {
    /* 旧库尚未建关系表时忽略 */
  }
  setSetting(COUNTS_SIG_KEY, "");
  setSetting(COUNTS_AT_KEY, "0");
  setSetting(RELATIONS_SIG_KEY, "");
  setSetting(RELATIONS_AT_KEY, "0");
  // 关键词删除 → 对应逻辑歌单失效,立即重算保留期/清理历史(窗口为全局默认窗口,无逐歌单覆盖)。
  for (const lid of removedLogicalIds) {
    try {
      smartShuffleAdmin.onPlaylistRemoved(lid);
    } catch (e: any) {
      log.warn("清理已删关键词后的保留期重算失败", { logicalId: lid, err: e?.message || e });
    }
  }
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
  try {
    // 经身份注册表(含停用插件)收集所有声明的逻辑歌单 id(首页固定卡 + 类合等
    // 动态声明),不自行解析 plugins 表 manifest、不写死任何前缀。
    return new Set(listDeclaredLogicalIds());
  } catch {
    // 极端初始化阶段(注册表未就绪)忽略
    return new Set<string>();
  }
}
export function queryMatchingPlaylists(
  parsed: ParsedKeyword,
  opts: { sharedOnly?: boolean; privateOwnerId?: string; userId?: string } = {},
): PlaylistLiteRow[] {
  const likeSql = parsed.aliases.map(() => "p.name LIKE ? ESCAPE '\\'").join(" OR ");
  const params: any[] = parsed.aliases.map((a) => `%${escapeLike(a)}%`);
  const conds = [
    "p.kind = 'music'",
    // 排除全部插件托管用户级副本(plugin_logical_id 非空)与旧共享类合行(无 plugin_logical_id 的 keyword-roam)。
    "COALESCE(p.plugin_logical_id, '') = ''",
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

/** 从预计算关系表读取某关键词的共享命中歌单(JOIN playlists 取最新展示字段)。
 *  仍过滤当前可见性/插件副本/固定推荐歌单,避免关系快照过期时泄漏或误展示。 */
function querySharedMatchedFromRelations(keywordId: string): PlaylistLiteRow[] {
  const fixedIds = collectFixedHomeIds();
  const rows = sqlite
    .prepare(
      `SELECT p.id, p.name, p.owner_id, p.is_public, p.cover_art, p.song_count, p.duration,
              p.source_platform, p.source_url, p.source_plugin, p.updated_at, p.created_at
       FROM keyword_playlists kp
       JOIN playlists p ON p.id = kp.playlist_id
       WHERE kp.keyword_id = ?
         AND p.kind = 'music'
         AND COALESCE(p.plugin_logical_id, '') = ''
         AND COALESCE(p.source_plugin, '') != 'keyword-roam'
         AND ${SHARED_VISIBILITY_SQL}
       ORDER BY COALESCE(p.updated_at, p.created_at) DESC, p.id ASC`,
    )
    .all(keywordId) as unknown as PlaylistLiteRow[];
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
        `SELECT DISTINCT song_id FROM playlist_songs INDEXED BY idx_playlist_songs_playlist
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

/** 全量重算所有关键词的共享集合计数(歌单数 + 去重歌曲数)。返回实际更新行数。
 *  旧实现按关键词逐个跑 LIKE + collectDistinctSongIds,25 个关键词会反复扫歌单与
 *  playlist_songs(线上约 12s 同步阻塞)。这里改为:共享歌单只查一次、在内存里按
 *  别名匹配,命中的歌单再分块一次性取歌,按关键词累加去重集合。 */
export function refreshAllKeywordCounts(): number {
  const sig = playlistsSignature();
  const rows = listKeywordRows();
  if (rows.length === 0) {
    sqlite.prepare("DELETE FROM keyword_playlists").run();
    setSetting(RELATIONS_SIG_KEY, sig);
    setSetting(RELATIONS_AT_KEY, String(Date.now()));
    return 0;
  }
  const parsedRows = rows.map((row) => ({ row, parsed: parseKeywordRaw(row.keyword_raw) }));

  // 与 queryMatchingPlaylists(sharedOnly) 同口径的候选歌单,一次取出。
  const fixedIds = collectFixedHomeIds();
  const sharedPlaylists = sqlite
    .prepare(
      `SELECT p.id, p.name FROM playlists p
       WHERE p.kind = 'music'
         AND COALESCE(p.plugin_logical_id, '') = ''
         AND COALESCE(p.source_plugin, '') != 'keyword-roam'
         AND ${SHARED_VISIBILITY_SQL}
       ORDER BY COALESCE(p.updated_at, p.created_at) DESC, p.id ASC`,
    )
    .all() as { id: string; name: string | null }[];
  const eligible = sharedPlaylists.filter((p) => !fixedIds.has(p.id));

  const matchedPlaylists: string[][] = parsedRows.map(() => []);
  const playlistToKeywords = new Map<string, number[]>();
  for (let ki = 0; ki < parsedRows.length; ki++) {
    const parsed = parsedRows[ki].parsed;
    if (!parsed) continue;
    const aliases = parsed.aliases.map((a) => a.toLowerCase());
    for (const p of eligible) {
      const name = String(p.name || "").toLowerCase();
      if (!aliases.some((a) => name.includes(a))) continue;
      matchedPlaylists[ki].push(p.id);
      const list = playlistToKeywords.get(p.id);
      if (list) list.push(ki);
      else playlistToKeywords.set(p.id, [ki]);
    }
  }

  // 只查被任一关键词命中的歌单歌曲,一次扫描同时累加到所有命中的关键词去重集合。
  const songSets = parsedRows.map(() => new Set<string>());
  const matchedIds = [...playlistToKeywords.keys()];
  const CHUNK = 400;
  for (let i = 0; i < matchedIds.length; i += CHUNK) {
    const chunk = matchedIds.slice(i, i + CHUNK);
    const ph = chunk.map(() => "?").join(",");
    const songRows = sqlite
      .prepare(
        `SELECT playlist_id, song_id FROM playlist_songs INDEXED BY idx_playlist_songs_playlist
         WHERE playlist_id IN (${ph}) AND playable = 1 AND song_id IS NOT NULL`,
      )
      .all(...chunk) as { playlist_id: string; song_id: string }[];
    for (const sr of songRows) {
      const kis = playlistToKeywords.get(sr.playlist_id);
      if (!kis) continue;
      for (const ki of kis) songSets[ki].add(sr.song_id);
    }
  }

  const now = new Date().toISOString();
  const upd = sqlite.prepare(`
    UPDATE keywords SET playlist_count = ?, song_count = ?, updated_at = ?
    WHERE id = ? AND (playlist_count != ? OR song_count != ?)
  `);
  let updated = 0;
  for (let ki = 0; ki < parsedRows.length; ki++) {
    const { row } = parsedRows[ki];
    const pc = matchedPlaylists[ki].length;
    const sc = songSets[ki].size;
    const r = upd.run(pc, sc, now, row.id, pc, sc);
    updated += Number(r?.changes || 0);
  }

  // 同步写入关键词↔共享命中歌单关系快照,供详情分页直接 JOIN 读取。
  const delRelations = sqlite.prepare("DELETE FROM keyword_playlists");
  const insRelation = sqlite.prepare(
    "INSERT OR REPLACE INTO keyword_playlists (keyword_id, playlist_id, position, updated_at) VALUES (?, ?, ?, ?)",
  );
  const writeRelations = sqlite.transaction(() => {
    delRelations.run();
    for (let ki = 0; ki < parsedRows.length; ki++) {
      const { row } = parsedRows[ki];
      const ids = matchedPlaylists[ki];
      for (let pos = 0; pos < ids.length; pos++) {
        insRelation.run(row.id, ids[pos], pos, now);
      }
    }
  });
  writeRelations();
  setSetting(RELATIONS_SIG_KEY, sig);
  setSetting(RELATIONS_AT_KEY, String(Date.now()));
  return updated;
}

/** 详情路径用:确保 keyword_playlists 关系快照对应当前歌单签名。
 *  首次/迁移(无 marker)立即重建;之后沿用 30s 最小间隔,避免自动匹配写歌单时
 *  每个详情请求都同步重算。 */
function ensureKeywordRelationsFresh(): void {
  const sig = playlistsSignature();
  if (getSetting(RELATIONS_SIG_KEY) === sig) return;
  const at = parseInt(getSetting(RELATIONS_AT_KEY) || "0", 10) || 0;
  const age = at > 0 ? Date.now() - at : Number.POSITIVE_INFINITY;
  if (age < COUNTS_MIN_INTERVAL_MS) return;
  refreshAllKeywordCounts();
  touchCountsSignature();
}

/** 计数缓存惰性刷新:歌单签名变化(或超过 TTL)时全量重算。返回是否发生了重算。 */
export function refreshKeywordCountsIfStale(force = false): boolean {
  const sig = playlistsSignature();
  const stored = getSetting(COUNTS_SIG_KEY);
  const at = parseInt(getSetting(COUNTS_AT_KEY) || "0", 10) || 0;
  const age = at > 0 ? Date.now() - at : Number.POSITIVE_INFINITY;
  if (!force) {
    if (stored === sig && at > 0 && age < COUNTS_TTL_MS) return false;
    // 签名频繁变化(自动匹配写歌单)时限制最小刷新间隔,防止每个请求都同步重算。
    if (age < COUNTS_MIN_INTERVAL_MS) return false;
  }
  refreshAllKeywordCounts();
  touchCountsSignature();
  return true;
}

/** 统计一组歌单内可播歌曲的去重数:优先在 SQL 里 COUNT(DISTINCT),避免把
 *  数万 song_id 拉回 JS 再建 Set(私有歌单命中时线上可省 ~1s)。超过 SQLite
 *  变量上限(999)时回退到分块收集去重。 */
function countDistinctPlayableSongs(playlistIds: string[]): number {
  const ids = [...new Set(playlistIds.filter(Boolean))];
  if (ids.length === 0) return 0;
  if (ids.length <= 800) {
    const ph = ids.map(() => "?").join(",");
    const row = sqlite
      .prepare(
        `SELECT COUNT(DISTINCT song_id) AS n FROM playlist_songs INDEXED BY idx_playlist_songs_playlist
         WHERE playlist_id IN (${ph}) AND playable = 1 AND song_id IS NOT NULL`,
      )
      .get(...ids) as { n?: number } | undefined;
    return Number(row?.n || 0);
  }
  return collectDistinctSongIds(ids).length;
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
  return { playlistCount: ids.length, songCount: countDistinctPlayableSongs(ids) };
}

/** 批量计算一组关键词对当前用户的计数:私有歌单只查一次并在内存匹配,
 *  绝大多数用户没有命中私有歌单时直接复用共享缓存,避免 25 次全表 LIKE。 */
function countsForUserBatch(rows: KeywordRow[], userId?: string): Map<string, { playlistCount: number; songCount: number }> {
  const out = new Map<string, { playlistCount: number; songCount: number }>();
  let privateRows: { id: string; name: string | null }[] = [];
  if (userId) {
    const fixedIds = collectFixedHomeIds();
    privateRows = (sqlite
      .prepare(
        `SELECT p.id, p.name FROM playlists p
         WHERE p.kind = 'music'
           AND COALESCE(p.plugin_logical_id, '') = ''
           AND COALESCE(p.source_plugin, '') != 'keyword-roam'
           AND p.owner_id = ?
           AND NOT ${SHARED_VISIBILITY_SQL}`,
      )
      .all(userId) as { id: string; name: string | null }[])
      .filter((p) => !fixedIds.has(p.id));
  }
  for (const row of rows) {
    const cached = { playlistCount: Number(row.playlist_count || 0), songCount: Number(row.song_count || 0) };
    if (!userId || privateRows.length === 0) {
      out.set(row.id, cached);
      continue;
    }
    const parsed = parseKeywordRaw(row.keyword_raw);
    if (!parsed) {
      out.set(row.id, cached);
      continue;
    }
    const aliases = parsed.aliases.map((a) => a.toLowerCase());
    const privIds = privateRows
      .filter((p) => {
        const name = String(p.name || "").toLowerCase();
        return aliases.some((a) => name.includes(a));
      })
      .map((p) => p.id);
    if (privIds.length === 0) {
      out.set(row.id, cached);
      continue;
    }
    const sharedRows = queryMatchingPlaylists(parsed, { sharedOnly: true });
    const ids = [...new Set([...sharedRows.map((r) => r.id), ...privIds])];
    out.set(row.id, { playlistCount: ids.length, songCount: countDistinctPlayableSongs(ids) });
  }
  return out;
}

// ==================== 动态漫游歌单 / 当日封面 ====================

export interface EnsureKeywordRoamResult {
  date: string;
  /** 对外统一逻辑 id:pl-kw-<keywordId> */
  playlistId: string;
  /** 物理副本 id(仅内部/管理员只读审计) */
  physicalId?: string;
  userId?: string;
  total: number;
  skipped: boolean;
  matchedPlaylists: number;
  partial?: boolean;
}

interface PickedCover {
  ref: string | null;
  file: string | null;
  playlistId: string | null;
}

/**
 * 当日封面:从命中歌单里随机抽一张。
 *   - 优先抽歌单自身可解析封面(封面 ref = pl-<playlistId>,同时把原封面文件名写入
 *     副本的 cover_art,使副本封面请求也能拿到图);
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
 * 旧全局共享 pl-kw-* 行迁移:直接删除(不做只读兜底),之后按用户懒生成/每日生成衔接。
 * 仅删除真正的 keyword-roam 旧共享行:
 *   - source_plugin = 'keyword-roam';或
 *   - 无来源插件/无 source_url 且 id 以 pl-kw- 开头(极老版本遗留)。
 * 绝不能只按 id 前缀删:外置插件(如 go-music-dl 关键词入库)也使用 pl-kw-<平台>-<id>
 * 作为普通歌单 id,误删会导致这些歌单及其被类合抽中的封面一起消失。
 */
export function migrateLegacySharedKeywordRoam(): number {
  try {
    const rows = sqlite
      .prepare(
        `SELECT id FROM playlists
         WHERE COALESCE(plugin_logical_id, '') = ''
           AND (
             COALESCE(source_plugin, '') = ?
             OR (id LIKE ? AND COALESCE(source_plugin, '') = '' AND COALESCE(source_url, '') = '')
           )`,
      )
      .all(KEYWORD_ROAM_SOURCE_PLUGIN, `${KEYWORD_ROAM_PLAYLIST_PREFIX}%`) as { id: string }[];
    if (rows.length === 0) return 0;
    sqlite.transaction(() => {
      for (const r of rows) purgePlaylistRow(r.id);
    })();
    return rows.length;
  } catch {
    return 0;
  }
}

export interface KeywordSharedMeta {
  row: KeywordRow;
  matched: PlaylistLiteRow[];
  songIds: string[];
  cover: PickedCover;
  refreshed: boolean;
}

/** 共享封面文件:keywords.cover_playlist_id 指向的命中歌单自身封面文件(镜像到各副本)。 */
function sharedCoverFile(row: KeywordRow): string | null {
  if (!row.cover_playlist_id) return null;
  try {
    const pl = sqlite.prepare("SELECT cover_art FROM playlists WHERE id = ?").get(row.cover_playlist_id) as
      | { cover_art?: string | null }
      | undefined;
    const f = pl?.cover_art;
    if (f && /\.(jpg|jpeg|png|gif|webp)$/i.test(f) && resolveCoverFile(f)) return f;
  } catch {
    /* 忽略 */
  }
  return null;
}

/** 当日已存封面是否仍可用:指向的命中歌单必须还存在,且至少有一条可解析封面线索。 */
function isStoredKeywordCoverUsable(row: KeywordRow, matched: PlaylistLiteRow[]): boolean {
  if (!row.cover_playlist_id) return matched.length === 0; // 无命中才允许保持空封面
  try {
    const exists = sqlite.prepare("SELECT 1 AS ok FROM playlists WHERE id = ?").get(row.cover_playlist_id);
    if (!exists) return false;
  } catch {
    return false;
  }
  return !!row.cover_ref || !!sharedCoverFile(row);
}

/**
 * 刷新/读取关键词共享元数据(共享计数 + 当日封面 + cover_date)。
 * 不批量生成任何用户副本;cover_date 只标识共享封面/计数刷新日期,不再作为每用户幂等判据。
 */
export function refreshKeywordSharedMeta(
  keywordId: string,
  opts?: { dateStr?: string; force?: boolean },
): KeywordSharedMeta | null {
  const row = getKeywordRow(keywordId);
  if (!row) return null;
  const dateStr = opts?.dateStr || todayStr();
  const parsed = parseKeywordRaw(row.keyword_raw);
  const matched = parsed ? queryMatchingPlaylists(parsed, { sharedOnly: true }) : [];
  const songIds = collectDistinctSongIds(matched.map((m) => m.id));
  // 同日也校验已存封面:命中歌单被删除/封面失效时立即重抽,避免整个当天一直缺封面。
  const storedCoverUsable = isStoredKeywordCoverUsable(row, matched);
  const needRefresh = !!opts?.force || row.cover_date !== dateStr || !storedCoverUsable;
  if (!needRefresh) {
    const cover: PickedCover = {
      ref: row.cover_ref || null,
      file: sharedCoverFile(row),
      playlistId: row.cover_playlist_id || null,
    };
    return { row, matched, songIds, cover, refreshed: false };
  }
  const cover = pickDailyCover(matched);
  const now = new Date().toISOString();
  sqlite
    .prepare(
      `UPDATE keywords SET playlist_count = ?, song_count = ?,
         cover_playlist_id = ?, cover_ref = ?, cover_date = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(matched.length, songIds.length, cover.playlistId, cover.ref, dateStr, now, row.id);
  const fresh = getKeywordRow(row.id) || row;
  return { row: fresh, matched, songIds, cover, refreshed: true };
}

export interface EnsureKeywordRoamOpts {
  force?: boolean;
  dateStr?: string;
  deadline?: number;
  visiting?: Set<string>;
  depth?: number;
}

function loadSongMeta(ids: string[]): Map<string, { artist: string; artistId: string | null; duration: number }> {
  const out = new Map<string, { artist: string; artistId: string | null; duration: number }>();
  if (ids.length === 0) return out;
  const CHUNK = 400;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const ph = chunk.map(() => "?").join(",");
    const rows = sqlite
      .prepare(`SELECT id, artist, artist_id, duration FROM songs WHERE id IN (${ph})`)
      .all(...chunk) as Array<{ id: string; artist: string | null; artist_id: string | null; duration: number | null }>;
    for (const r of rows) {
      out.set(r.id, { artist: r.artist || "", artistId: r.artist_id || null, duration: Number(r.duration || 0) });
    }
  }
  return out;
}

/**
 * 确保某关键词对指定用户的当日漫游物理副本存在(每用户隔离):
 *   - 共享池 sharedOnly 命中歌单的去重曲目 → 本用户独立随机抽 ≤1000 首;
 *   - 按该用户历史调 smartShuffleApi().buildOrder(...) 完整智能排序(停用/异常回退抽样序);
 *   - 物理 id `pl-kw-<keywordId>:<userId>`,owner=userId,is_public=0,source_url=NULL,
 *     source_plugin='keyword-roam',plugin_logical_id='pl-kw-<keywordId>';共享封面镜像复用;
 *   - 幂等按 (keyword, user, date):keyword_roam_user_state 唯一约束 + 事务原子占位,
 *     跨主进程/batch 子进程并发安全;keywords.cover_date 不再作每用户判据。
 */
export function ensureKeywordRoam(
  keywordId: string,
  userId: string | null | undefined,
  opts?: EnsureKeywordRoamOpts,
): EnsureKeywordRoamResult | null {
  const row0 = getKeywordRow(keywordId);
  if (!row0) return null;
  const uid = String(userId || "").trim();
  if (!uid) return null;
  const dateStr = opts?.dateStr || todayStr();
  const logicalId = roamPlaylistIdFor(row0.id);
  const physicalId = roamPhysicalPlaylistIdFor(row0.id, uid);

  // 旧全局共享行删除(无兜底)
  migrateLegacySharedKeywordRoam();

  // 共享元数据按天刷新(不强制改写同日封面,保证多用户看到同一封面)
  const shared = refreshKeywordSharedMeta(row0.id, { dateStr, force: false });
  const cur = shared?.row || getKeywordRow(row0.id) || row0;
  const matched = shared?.matched || [];
  const matchedCount = matched.length;

  // 配置歌曲总数(变更时即使当天已生成也重建,保证设置立即生效)
  const desiredCount = getKeywordRoamConfig().count;
  const prevState = readUserPlaylistState(logicalId, uid);
  const countChanged = !!prevState && Number(prevState.target_count || 0) !== desiredCount;

  // 每用户幂等状态原子占位
  const claim = sqlite.transaction(() => {
    const st = sqlite
      .prepare("SELECT * FROM keyword_roam_user_state WHERE keyword_id = ? AND user_id = ? AND date_str = ?")
      .get(row0.id, uid, dateStr) as KeywordRoamUserStateRow | undefined;
    if (st && !opts?.force && !countChanged) return { claimed: false, state: st };
    sqlite
      .prepare(
        `INSERT INTO keyword_roam_user_state (keyword_id, user_id, date_str, playlist_id, generated_at)
         VALUES (?, ?, ?, ?, '')
         ON CONFLICT(keyword_id, user_id, date_str) DO UPDATE SET
           playlist_id = excluded.playlist_id, generated_at = ''`,
      )
      .run(row0.id, uid, dateStr, physicalId);
    return { claimed: true, state: null as KeywordRoamUserStateRow | null };
  })();

  if (!claim.claimed) {
    const existingCopy = sqlite
      .prepare("SELECT song_count FROM playlists WHERE id = ?")
      .get(physicalId) as { song_count?: number } | undefined;
    return {
      date: dateStr,
      playlistId: logicalId,
      physicalId,
      userId: uid,
      total: Number(existingCopy?.song_count || 0),
      skipped: true,
      matchedPlaylists: matchedCount,
    };
  }

  const now = new Date().toISOString();
  try {
    const parsed = parseKeywordRaw(cur.keyword_raw);
    if (!parsed || matched.length === 0) {
      // 0 命中:删除本人旧副本,状态标记已生成(当天不再重复)
      sqlite.transaction(() => {
        purgePlaylistRow(physicalId);
        sqlite
          .prepare(
            "UPDATE keyword_roam_user_state SET playlist_id = '', generated_at = ? WHERE keyword_id = ? AND user_id = ? AND date_str = ?",
          )
          .run(now, row0.id, uid, dateStr);
      })();
      return { date: dateStr, playlistId: logicalId, physicalId, userId: uid, total: 0, skipped: true, matchedPlaylists: 0 };
    }

    const allSongs = shared?.songIds || collectDistinctSongIds(matched.map((m) => m.id));
    const picked = shuffle(allSongs).slice(0, desiredCount);
    const meta = loadSongMeta(picked);
    const items = picked.map((sid, i) => ({
      entryKey: `${sid}#${i}`,
      songId: sid,
      artist: meta.get(sid)?.artist ?? "",
      artistId: meta.get(sid)?.artistId ?? null,
    }));
    let ordered = picked;
    try {
      const built = smartShuffleApi().buildOrder({
        userId: uid,
        playlistId: logicalId,
        items,
        mode: "shuffle",
        now: Date.now(),
      });
      if (built && Array.isArray(built.order) && built.order.length === items.length) {
        const keyToSong = new Map(items.map((it) => [it.entryKey, it.songId]));
        const mapped = built.order.map((k) => keyToSong.get(k)).filter(Boolean) as string[];
        if (mapped.length === items.length) ordered = mapped;
      }
    } catch {
      /* 插件停用/异常 → 保持随机抽样顺序,不阻塞生成 */
    }

    const duration = ordered.reduce((sum, sid) => sum + (meta.get(sid)?.duration || 0), 0);
    const display = parsed.display;
    const name = `${display}·漫游`;
    const comment = `${HOUSE_TAG} ${dateStr} 类合歌单「${display}」漫游 ${ordered.length} 首`;
    const coverFile = shared?.cover?.file ?? sharedCoverFile(cur);

    const tx = sqlite.transaction(() => {
      const existing = sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(physicalId);
      if (!existing) {
        sqlite
          .prepare(
            `INSERT INTO playlists (id, name, owner_id, is_public, comment, cover_art,
               source_url, source_platform, source_plugin, external_id, sync_enabled, favorite,
               plugin_logical_id, kind, created_at, updated_at)
             VALUES (?, ?, ?, 0, ?, ?, NULL, '', ?, NULL, 0, 0, ?, 'music', ?, ?)`,
          )
          .run(physicalId, name, uid, comment, coverFile, KEYWORD_ROAM_SOURCE_PLUGIN, logicalId, now, now);
      } else {
        sqlite
          .prepare(
            `UPDATE playlists SET name = ?, owner_id = ?, is_public = 0, comment = ?, cover_art = ?,
               source_url = NULL, source_platform = '', source_plugin = ?, external_id = NULL,
               sync_enabled = 0, favorite = 0, plugin_logical_id = ?, kind = 'music', updated_at = ?
             WHERE id = ?`,
          )
          .run(name, uid, comment, coverFile, KEYWORD_ROAM_SOURCE_PLUGIN, logicalId, now, physicalId);
      }
      sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id = ?").run(physicalId);
      const ins = sqlite.prepare(
        "INSERT INTO playlist_songs (playlist_id, song_id, position, playable, created_at) VALUES (?, ?, ?, 1, ?)",
      );
      ordered.forEach((sid, pos) => ins.run(physicalId, sid, pos, now));
      sqlite.prepare("UPDATE playlists SET song_count = ?, duration = ? WHERE id = ?").run(ordered.length, duration, physicalId);
      sqlite
        .prepare(
          "UPDATE keyword_roam_user_state SET playlist_id = ?, generated_at = ? WHERE keyword_id = ? AND user_id = ? AND date_str = ?",
        )
        .run(physicalId, now, row0.id, uid, dateStr);
    });
    tx();
    touchCountsSignature();
    try {
      markUserPlaylistState(logicalId, uid, {
        status: "ready",
        startedAt: now,
        completedAt: now,
        lastGeneratedAt: now,
        targetCount: desiredCount,
        partial: false,
      });
    } catch {
      /* 状态表缺失(极简单测)忽略 */
    }

    return {
      date: dateStr,
      playlistId: logicalId,
      physicalId,
      userId: uid,
      total: ordered.length,
      skipped: false,
      matchedPlaylists: matchedCount,
    };
  } catch (e) {
    // 失败释放占位,允许后续重试
    try {
      sqlite
        .prepare(
          "DELETE FROM keyword_roam_user_state WHERE keyword_id = ? AND user_id = ? AND date_str = ? AND generated_at = ''",
        )
        .run(row0.id, uid, dateStr);
    } catch {
      /* 忽略 */
    }
    throw e;
  }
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
  const resolved: KeywordRow[] = [];
  for (const row of rows) {
    let cur = row;
    if (cur.cover_date !== today) {
      try {
        // 列表/首页只刷新共享计数与当日封面,不批量生成任何用户副本。
        refreshKeywordSharedMeta(cur.id, { dateStr: today });
        cur = getKeywordRow(cur.id) || cur;
      } catch (e: any) {
        log.warn(`刷新关键词共享元数据失败(${cur.keyword_raw})`, { err: e?.message || e });
      }
    }
    resolved.push(cur);
  }
  const countsMap = countsForUserBatch(resolved, userId);
  const items: KeywordView[] = [];
  for (const cur of resolved) {
    const counts = countsMap.get(cur.id) || {
      playlistCount: Number(cur.playlist_count || 0),
      songCount: Number(cur.song_count || 0),
    };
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
        // 只刷新共享计数/当日封面,不批量生成任何用户副本。
        refreshKeywordSharedMeta(row.id, { dateStr: today });
        row = getKeywordRow(row.id) || row;
      } catch (e: any) {
        log.warn(`刷新关键词共享元数据失败(${row.keyword_raw})`, { err: e?.message || e });
      }
    }
    ensureKeywordRelationsFresh();
  }

  const page = Math.max(1, Math.floor(Number(opts.page) || 1));
  const pageSize = Math.min(100, Math.max(1, Math.floor(Number(opts.pageSize) || 20)));
  const query = String(opts.query || "").trim().toLowerCase();
  // 共享命中直接读预计算关系表;当前用户私有命中歌单仍实时少量合并(与旧语义一致)。
  let matched = querySharedMatchedFromRelations(row.id);
  if (userId) {
    const privateRows = queryMatchingPlaylists(parsed, { privateOwnerId: userId });
    if (privateRows.length > 0) {
      const seen = new Set(matched.map((p) => p.id));
      for (const p of privateRows) {
        if (seen.has(p.id)) continue;
        seen.add(p.id);
        matched.push(p);
      }
      matched.sort((a, b) => {
        const ta = a.updated_at || a.created_at || "";
        const tb = b.updated_at || b.created_at || "";
        if (ta !== tb) return ta < tb ? 1 : -1;
        return a.id.localeCompare(b.id);
      });
    }
  }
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
          refreshKeywordSharedMeta(cur.id, { dateStr: today });
          cur = getKeywordRow(cur.id) || cur;
        } catch (e: any) {
          log.warn(`刷新关键词共享元数据失败(${cur.keyword_raw})`, { err: e?.message || e });
        }
      }
      // 只返回逻辑 id 与共享计数/封面;不批量生成用户副本(首次播放/详情按 actor 懒生成)。
      const songCount = Math.min(cfg.count, Number(cur.song_count || 0));
      if (songCount <= 0) continue;
      playlists.push({
        id: roamPlaylistIdFor(cur.id),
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
          refreshKeywordSharedMeta(cur.id, { dateStr: today });
          cur = getKeywordRow(cur.id) || cur;
        } catch (e: any) {
          log.warn(`刷新关键词共享元数据失败(${cur.keyword_raw})`, { err: e?.message || e });
        }
      }
      const counts = countsForUser(cur);
      playlists.push({
        id: roamPlaylistIdFor(cur.id),
        name: cur.keyword_display,
        coverArt: cur.cover_ref || null,
        songCount: Math.min(cfg.count, counts.songCount),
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

/**
 * 每日任务(签名/调度器不变):同步配置 → 重算共享计数 → 刷新共享封面 →
 * 遍历「活跃用户 × 关键词」生成/重建每用户物理副本;旧全局共享 pl-kw-* 行删除。
 */
export function runKeywordRoamDailyJob(opts?: { force?: boolean }): string | null {
  try {
    const cfg = getKeywordRoamConfig();
    if (!cfg.enabled) return null;
    syncKeywordsFromConfig();
    refreshAllKeywordCounts();
    const dateStr = todayStr();
    const rows = listKeywordRows();
    migrateLegacySharedKeywordRoam();
    const users = listActiveUserIds();
    let totalSongs = 0;
    for (const row of rows) {
      const meta = refreshKeywordSharedMeta(row.id, { dateStr, force: opts?.force });
      if (!meta || meta.matched.length === 0) {
        // 0 命中:清理旧用户副本,不生成
        deleteAllCopiesForKeyword(row.id);
        continue;
      }
      for (const uid of users) {
        try {
          const r = ensureKeywordRoam(row.id, uid, { force: opts?.force, dateStr });
          totalSongs += Number(r?.total || 0);
        } catch (e: any) {
          log.warn(`每日生成类合漫游失败(${row.keyword_raw}, user=${uid})`, { err: e?.message || e });
        }
      }
    }
    touchCountsSignature();
    if (rows.length === 0) return null;
    return `${dateStr}: ${rows.length} 个类合歌单,为 ${users.length} 位活跃用户生成漫游共 ${totalSongs} 首`;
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
  playlistPolicy: "user-scoped",
  configSchema: [
    { key: "count", label: "歌曲总数", type: "number", default: DEFAULT_SONG_COUNT, help: "每个类合歌单漫游歌单的歌曲总数量(1~2000,默认 500)" },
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
2. Daily job (\`runDailyJob\`): syncs keywords, recomputes cached playlist/song counts, and rebuilds one deduplicated random roam playlist per keyword (\`pl-kw-<keywordId>\`, capped at the configured song count, default 500, 1–2000; lazily generated on first access if missed).
3. A daily cover is picked randomly from the keyword's matching playlists (falls back to the first song cover, then to the placeholder).
4. \`recommendLocal()\` returns a home channel named "类合歌单" with one playlist-style card per merged playlist (ordered by config order, limited by \`homeCount\`, cards with 0 matches hidden).

### Notes
- Only \`kind='music'\` playlists are matched; system playlists (daily / roam / random) and keyword roam playlists themselves are excluded.
- Visibility: public + imported/plugin playlists are shared; your own private playlists are added only to your own view.
- Disabling the plugin hides keyword entries and stops updating roam playlists (existing playlists are kept).`,
      fields: {
        count: {
          label: "Song count",
          help: "Total number of songs in each merged playlist roam (1–2000, default 500).",
        },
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
3. 每日任务:重算计数缓存 → 每个类合歌单生成/重建当日动态漫游歌单(跨歌单按 song_id 去重后随机,按配置「歌曲总数」截断,默认 500 首/1~2000,当日幂等,漏跑/新类合歌单首次访问懒生成)→ 随机抽一张命中歌单封面作为当日封面(回退首曲封面,再回退占位图);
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
  // 身份注册钩子:声明本插件负责的用户级逻辑歌单(核心身份注册表/统一 resolver 使用;
  // 核心不硬编码 pl-kw- 前缀)。已安装插件(含停用)仍可识别既有逻辑 id。
  // 读路径新鲜度:配置歌曲总数变化时视为不新鲜,触发按新数量重建。
  isUserPlaylistFresh(logicalId: string, userId: string, nowMs?: number): boolean {
    const uid = String(userId || "").trim();
    if (!uid || !keywordIdFromRoamId(logicalId)) return false;
    const st = readUserPlaylistState(logicalId, uid);
    if (st && Number(st.target_count || 0) !== getKeywordRoamConfig().count) return false;
    return isUserPlaylistFreshToday(logicalId, uid, nowMs);
  },
  isDeclaredUserPlaylist(logicalId: string): boolean {
    // 仅声明逻辑 id;物理副本 id `<logical>:<userId>` 交由统一归一逻辑(identity.toLogicalPlaylistId)。
    if (String(logicalId || "").includes(":")) return false;
    const kwId = keywordIdFromRoamId(logicalId);
    if (!kwId) return false;
    return !!getKeywordRow(kwId);
  },
  listDeclaredUserPlaylists(): string[] {
    return listKeywordRows().map((r) => roamPlaylistIdFor(r.id));
  },
  logicalPlaylistIdForKey(key: string): string | null {
    const kwId = String(key || "").trim();
    if (!kwId || !getKeywordRow(kwId)) return null;
    return roamPlaylistIdFor(kwId);
  },
  // 通用用户级生成钩子:核心 resolver 进程内直调;按 logicalId 判定关键词并生成本人副本。
  async generateForUser(
    userId: string,
    opts?: { logicalId?: string; force?: boolean; deadline?: number; visiting?: Set<string>; depth?: number },
  ) {
    const kwId = keywordIdFromRoamId(opts?.logicalId || "");
    if (!kwId) return null;
    return ensureKeywordRoam(kwId, userId, { force: opts?.force, deadline: opts?.deadline });
  },
};
