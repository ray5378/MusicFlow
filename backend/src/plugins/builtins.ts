// ==================== Built-in Plugin Catalog + Bootstrap ====================
//
// The set of plugins compiled into MusicFlow, and the two-step bootstrap that
// gets them into the registry:
//
//   1. registerBuiltinPlugins()   — pure, in-memory, safe at module load
//   2. seedPluginRows()    — DB rows, deferred until the schema exists
//                                   (wired through db's onDatabaseReady hook)
//
// This module sits *above* plugins/registry.ts on purpose: it imports the plugin
// implementations, and those implementations import the registry for capability
// lookups. Keeping registration here (instead of in registry.ts) is what keeps
// that dependency graph acyclic.
//
// Adding a built-in plugin = one line in the arrays below. No core change.

import { db, sqlite, onDatabaseReady } from "../db/index.js";
import { plugins } from "../db/schema.js";
import { eq } from "drizzle-orm";
import type { PluginManifest } from "./types.js";
import { registerPlugin, listRegistered, invalidatePluginCatalog } from "./registry.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("PLUGIN");

// ---- source ----
// NOTE: go-music-dl 三合一(源/歌词/封面)改回**外置**插件(MusicFlow-plugins
// 仓库分发),随后端加固「能力推导权限」(discovery.ts 的 derivePermissions)
// 根治了外置静默失效根因后,无需再内置。外置版通过官方注册表 / 市场安装。
// ---- importer ----
import { qqImporterManifest, qqImporter } from "../services/plugin/importers/qq.js";
import { neteaseImporterManifest, neteaseImporter } from "../services/plugin/importers/netease.js";
import { nativeImporterManifest, nativeImporter } from "../services/plugin/importers/native.js";
// ---- recommender ----
import { dailyRecommendManifest, dailyRecommendPlugin } from "../services/plugin/dailyRecommend.js";
import { localRecommendManifest, localRecommendPlugin } from "../services/plugin/localRecommend.js";
import { dailyRoamManifest, dailyRoamPlugin } from "../services/plugin/dailyRoam.js";
import { randomSongsManifest, randomSongsPlugin } from "../services/plugin/randomSongs.js";
import { localPlatformRecommendManifest, localPlatformRecommendPlugin } from "../services/plugin/localPlatformRecommend.js";
import { keywordRoamManifest, keywordRoamPlugin } from "../services/plugin/keywordRoam.js";
// ---- sync ----
import { playlistSyncManifest, playlistSyncPlugin } from "../services/plugin/playlistSync.js";
import { playlistCoverRepairManifest, playlistCoverRepairPlugin } from "../services/plugin/playlistCoverRepair.js";
import { playlistCleanerManifest, playlistCleanerPlugin } from "../services/plugin/playlistCleaner.js";
// ---- lyrics / cover providers ----
// NOTE: go-music-dl 的歌词 / 封面能力随该外置 source 插件分发(capabilities 含
// lyricProvider/coverProvider),由核心按能力遍历调用,不再单独内置。
// 内置「在线标签补全」(tag-provider):独立插件,聚合 QQ音乐(默认来源) + 网易云音乐
// (QQ 拿不到时的兜底链路) 的标签(metadataProvider)+封面(coverProvider)+歌词
// (lyricProvider)能力;每个能力方法两段式:先 QQ,QQ 全部候选都没命中再走网易云。
import { tagProviderManifest, tagProviderPlugin } from "../services/plugin/tagProvider.js";
// ---- renderer (device casting) ----
import { dlnaRendererManifest, dlnaRendererPlugin } from "../services/plugin/renderers/dlna.js";
import { airplayRendererManifest, airplayRendererPlugin } from "../services/plugin/renderers/airplay.js";
import { sendspinRendererManifest, sendspinRendererPlugin } from "../services/plugin/renderers/sendspin.js";
// MA 渲染后端(配置页):承载 MA 地址/Token/控制模式,随发版内置;不提供设备。
import { maRendererManifest, maRendererPlugin } from "../services/plugin/renderers/ma.js";
// ---- artist (artist info scraping) ----
import { artistInfoManifest, artistInfoPlugin } from "../services/plugin/artistInfo.js";
// ---- core (服务端内置行为开关:多源组 / 播放优选,端侧零改动) ----
import { songGroupManifest, songGroupPlugin } from "../services/plugin/core/songGroup.js";
import { playPreferenceManifest, playPreferencePlugin } from "../services/plugin/core/playPreference.js";
import { importGateManifest, importGatePlugin } from "../services/plugin/core/importGate.js";
import { streamFallbackManifest, streamFallbackPlugin } from "../services/plugin/core/streamFallbackPlugin.js";
import { searchFallbackManifest, searchFallbackPlugin } from "../services/plugin/core/searchFallbackPlugin.js";
import { preProbeManifest, preProbePlugin } from "../services/plugin/core/preProbe.js";
import { prefetchManifest, prefetchPlugin, PREFETCH_PLUGIN_ID } from "../services/plugin/core/prefetch.js";
import {
  contentJudgeManifest,
  contentJudgePlugin,
  CONTENT_JUDGE_PLUGIN_ID,
} from "../services/plugin/core/contentJudge.js";
import { smartShuffleManifest, smartShufflePlugin } from "../services/plugin/core/smartShuffle.js";
import { monitorManifest, monitorPlugin, MONITOR_PLUGIN_ID } from "../services/plugin/core/monitor.js";
// ---- playerPage(播放器页模块:客户端 / 群组,只读强制启用,不参与播放解析) ----
import { clientPageManifest, clientPagePlugin } from "../services/plugin/playerPage/client.js";
import { groupPageManifest, groupPagePlugin } from "../services/plugin/playerPage/group.js";

export interface BuiltinPlugin {
  manifest: PluginManifest;
  impl: any;
}

export const BUILTIN_SOURCE_PLUGINS: BuiltinPlugin[] = [
  // go-music-dl 已改回外置(MusicFlow-plugins 仓库分发),此处不再内置。
];

export const BUILTIN_IMPORTER_PLUGINS: BuiltinPlugin[] = [
  { manifest: qqImporterManifest, impl: qqImporter },
  { manifest: neteaseImporterManifest, impl: neteaseImporter },
  { manifest: nativeImporterManifest, impl: nativeImporter },
];

export const BUILTIN_RECOMMENDER_PLUGINS: BuiltinPlugin[] = [
  { manifest: dailyRecommendManifest, impl: dailyRecommendPlugin },
  { manifest: localRecommendManifest, impl: localRecommendPlugin },
  // 「今日漫游」组合歌单:合并前两者输出,按 comboPlaylist 能力在调度器最后跑。
  { manifest: dailyRoamManifest, impl: dailyRoamPlugin },
  // 「随机歌曲」:全库随机实时更新歌单(客户端随心听 / 前端通用,惰性刷新)。
  { manifest: randomSongsManifest, impl: randomSongsPlugin },
  // 「本地随机(按平台)」:首页动态分区数据源(独立能力,不占 /v1/recommend)。
  { manifest: localPlatformRecommendManifest, impl: localPlatformRecommendPlugin },
  // 「关键词漫游」:按歌单名关键词归类 + 每日漫游动态歌单 + 首页「关键词」分区卡片。
  { manifest: keywordRoamManifest, impl: keywordRoamPlugin },
];

export const BUILTIN_SYNC_PLUGINS: BuiltinPlugin[] = [
  { manifest: playlistSyncManifest, impl: playlistSyncPlugin },
  // 「歌单封面修复」:手动触发,按原导入来源重新获取封面,取不到随机兜底。
  { manifest: playlistCoverRepairManifest, impl: playlistCoverRepairPlugin },
  // 「歌单清理」:原外置 playlist-cleaner 收编为内置(沿用同 id,历史配置与启停状态原样保留)。
  { manifest: playlistCleanerManifest, impl: playlistCleanerPlugin },
];

export const BUILTIN_LYRIC_PLUGINS: BuiltinPlugin[] = [];
export const BUILTIN_COVER_PLUGINS: BuiltinPlugin[] = [];
// 标签元数据 provider(metadataProvider):在线补全 轨号/碟号/年份/风格/专辑艺人 等标签。
export const BUILTIN_METADATA_PLUGINS: BuiltinPlugin[] = [
  { manifest: tagProviderManifest, impl: tagProviderPlugin },
];

export const BUILTIN_RENDERER_PLUGINS: BuiltinPlugin[] = [
  // MA 渲染后端:只承载 Web 插件页配置(地址/Token/控制模式),不提供设备。
  { manifest: maRendererManifest, impl: maRendererPlugin },
  { manifest: dlnaRendererManifest, impl: dlnaRendererPlugin },
  { manifest: airplayRendererManifest, impl: airplayRendererPlugin },
  { manifest: sendspinRendererManifest, impl: sendspinRendererPlugin },
];

/** 内置渲染器 id 集合(airplay / sendspin / dlna)。
 *  用户裁决 2026-11-27:渲染器一律不可停用,toggle 路由按此集合幂等置 1。 */
export const BUILTIN_RENDERER_IDS = new Set(BUILTIN_RENDERER_PLUGINS.map((b) => b.manifest.id));

export const BUILTIN_ARTIST_PLUGINS: BuiltinPlugin[] = [
  { manifest: artistInfoManifest, impl: artistInfoPlugin },
];

// ---- playerPage:播放器页模块提供者(显式内置,只读强制启用,§20.6.2) ----
export const BUILTIN_PLAYER_PAGE_PLUGINS: BuiltinPlugin[] = [
  { manifest: clientPageManifest, impl: clientPagePlugin },
  { manifest: groupPageManifest, impl: groupPagePlugin },
];

/** 内置 playerPage 插件 id 集合:toggle 幂等置 1、不可删除、不参与播放解析。
 *  用字面量而非 manifest 派生,避免 builtins ↔ 插件实现的循环初始化顺序问题。 */
export const BUILTIN_PLAYER_PAGE_IDS = new Set(["client-page", "group-page"]);

// ---- core (服务端内置行为插件:多源组 / 播放优选,端侧零改动,可随时开关) ----
export const BUILTIN_CORE_PLUGINS: BuiltinPlugin[] = [
  { manifest: songGroupManifest, impl: songGroupPlugin },
  { manifest: playPreferenceManifest, impl: playPreferencePlugin },
  // 导入命中门禁:在线导入/匹配的统一关卡(配置项:专辑一致/时长容差)。
  { manifest: importGateManifest, impl: importGatePlugin },
  // 换源兜底:播放原链失效时的替代源开关/时长容差覆写(config-only,逻辑在核心)。
  { manifest: streamFallbackManifest, impl: streamFallbackPlugin },
  // 预探测:提前扫出「接下来 N 首已确认可播」填进滑动缓冲(config-only,逻辑在核心)。
  { manifest: preProbeManifest, impl: preProbePlugin },
  // 搜索兜底:某源插件搜索空/报错时自动改用其它已启用源插件再试(config-only,逻辑在核心)。
  { manifest: searchFallbackManifest, impl: searchFallbackPlugin },
  // 预取调度(2026-12-20):预取配置卡片搬进插件,强制启用不可停用。
  { manifest: prefetchManifest, impl: prefetchPlugin },
  // 内容确定性判官:播放/下载/洗版统一内容判定,配置独立在本插件,强制启用不可停用。
  { manifest: contentJudgeManifest, impl: contentJudgePlugin },
  // 智能随机播放(2026-12-21):独立内置插件,可单独启停;算法/配置在 services/smartShuffle。
  { manifest: smartShuffleManifest, impl: smartShufflePlugin },
  // 运行监控(2026-12-28):全局巡检参数与五类总开关,强制启用不可停用。
  { manifest: monitorManifest, impl: monitorPlugin },
];

/** 只读强制启用、不可停用的内置插件 id 集合(toggle 幂等置 1、种子行拉回 1)。
 *  DLNA 等渲染器/播放器页模块另有专门集合;含预取调度与内容确定性判官。 */
export const BUILTIN_FORCE_ENABLED_IDS = new Set([PREFETCH_PLUGIN_ID, CONTENT_JUDGE_PLUGIN_ID, MONITOR_PLUGIN_ID]);

/** All built-in plugins (any type). */
export const BUILTIN_PLUGINS: BuiltinPlugin[] = [
  ...BUILTIN_SOURCE_PLUGINS,
  ...BUILTIN_IMPORTER_PLUGINS,
  ...BUILTIN_RECOMMENDER_PLUGINS,
  ...BUILTIN_SYNC_PLUGINS,
  ...BUILTIN_LYRIC_PLUGINS,
  ...BUILTIN_COVER_PLUGINS,
  ...BUILTIN_METADATA_PLUGINS,
  ...BUILTIN_RENDERER_PLUGINS,
  ...BUILTIN_ARTIST_PLUGINS,
  ...BUILTIN_PLAYER_PAGE_PLUGINS,
  ...BUILTIN_CORE_PLUGINS,
];

let registered = false;

/** Register all built-in plugins into the in-memory registry.
 *
 *  PURE: touches no database. This may run at *module load* time, which happens
 *  before `initDatabase()` in the entry file and in unit tests — so doing DB
 *  work here would hit "no such table: plugins". Row seeding is deferred to
 *  seedPluginRows() via the db-ready hook. Idempotent. */
export function registerBuiltinPlugins(): void {
  if (registered) return;
  registered = true;
  for (const { manifest, impl } of BUILTIN_PLUGINS) {
    registerPlugin(manifest, impl);
  }
  // Seed rows as soon as the schema is ready (immediately, if it already is).
  onDatabaseReady(seedPluginRows);
}

/** Default config object derived from a manifest's configSchema. */
function defaultConfigFor(manifest: PluginManifest): Record<string, any> {
  const cfg: Record<string, any> = {};
  for (const f of manifest.configSchema) {
    if (f.default !== undefined) cfg[f.key] = f.default;
  }
  if (!("baseUrl" in cfg)) cfg.baseUrl = "";
  return cfg;
}

/** Seed DB rows for every registered plugin that doesn't have one yet.
 *
 *  MUST run after the schema exists (i.e. after `initDatabase()`).
 *  Manifest-driven: adding a built-in plugin needs no core change and no
 *  hardcoded plugin name. Idempotent — existing rows are left untouched so user
 *  config/enabled state survives restarts.
 *
 *  升级同步：已存在的**内置**插件行若 DB manifest 是旧快照（例如升级前播种的
 *  configSchema 为空、新增了配置项），刷新 manifest + version 列，让升级部署
 *  对新增配置项立即可见；用户 enabled / config / description 一律保留。
 *  外置插件的行不在此刷新（其 manifest 以安装包为准）。 */
/**
 * A4 一次性迁移：**破坏性清理类插件**（capability=playlistCleanup）manifest 默认
 * defaultEnabled=false 时，历史版本可能已把它们以 enabled=1 写进库（240 实测
 * playlist-cleaner enabled=1，每日任务反复报 FOREIGN KEY constraint failed）。
 * 首次启动时把它们关掉一次；之后管理员再手动启用不再覆盖（用 settings 标记只跑一次）。
 */
const DEFAULT_OFF_CLEANUP_MIGRATION_KEY = "plugin.default_off_cleanup_v1";
function migrateDefaultOffCleanupPlugins(now: string): void {
  try {
    const done = sqlite
      .prepare(`SELECT value FROM settings WHERE key = ?`)
      .get(DEFAULT_OFF_CLEANUP_MIGRATION_KEY) as { value?: string } | undefined;
    if (done?.value === "1") return;
    for (const { manifest } of listRegistered()) {
      const caps = Array.isArray(manifest.capabilities) ? manifest.capabilities : [];
      if (manifest.defaultEnabled !== false || !caps.includes("playlistCleanup")) continue;
      const r = db
        .update(plugins)
        .set({ enabled: 0, updatedAt: now })
        .where(eq(plugins.name, manifest.id))
        .run();
      if (Number((r as any)?.changes ?? 0) > 0) {
        log.warn(`[PLUGIN] 清理插件 ${manifest.id} 声明 defaultEnabled=false，已按默认关闭（一次性迁移）`);
      }
    }
    sqlite
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, '1', ?)
         ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at`,
      )
      .run(DEFAULT_OFF_CLEANUP_MIGRATION_KEY, now);
  } catch (e) {
    log.warn(`默认关闭清理插件迁移失败(忽略): ${String((e as any)?.message || e)}`);
  }
}

/** 一次性迁移入口：必须在**外置插件登记入库之后**调用（见 index.ts 启动流程）。
 *  内置行播种发生在 initDatabase 的 db-ready 钩子里，早于外置插件发现；若在那里跑，
 *  会漏掉 playlist-cleaner 等外置清理插件并把标记写成已完成（240 热补丁实测踩中）。 */
export function runDefaultOffCleanupPluginMigration(now?: string): void {
  migrateDefaultOffCleanupPlugins(now ?? new Date().toISOString());
}

/** 旧 settings 键 prefetch.settings → core-prefetch 插件配置的一次性迁移(幂等)。
 *  2026-12-20 整张「预取 + 判官」卡片搬进 core-prefetch 插件:升级部署若曾存过旧配置,
 *  原样保留旧值搬进插件 config(不悄悄回默认);新部署直接用 manifest 默认值(8s/15s)。 */
const PREFETCH_MIGRATION_FLAG = "plugin.prefetch.migrated.v1";
const PREFETCH_LEGACY_KEYS = [
  "lookahead", "concurrency", "budgetRatio", "deadlineSec", "stallSec", "entryTtlSec",
  "maxAltSources", "integrityEnabled", "integrityDeltaSec", "integrityBitrateDeltaSec",
  "minAudioKB", "precheckWaitMs",
];
function migrateLegacyPrefetchSettings(now: string): void {
  try {
    const done = sqlite.prepare(`SELECT value FROM settings WHERE key = ?`).get(PREFETCH_MIGRATION_FLAG) as any;
    if (done?.value === "1") return;
    const row = db.select().from(plugins).where(eq(plugins.name, PREFETCH_PLUGIN_ID)).get() as any;
    if (!row) return;
    const legacyRaw = sqlite.prepare(`SELECT value FROM settings WHERE key = ?`).get("prefetch.settings") as any;
    if (legacyRaw?.value) {
      try {
        const legacy = JSON.parse(String(legacyRaw.value));
        if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) {
          let cfg: Record<string, any> = {};
          try { cfg = JSON.parse(row.config || "{}") || {}; } catch { cfg = {}; }
          let touched = false;
          for (const k of PREFETCH_LEGACY_KEYS) {
            if (legacy[k] !== undefined && legacy[k] !== null) { cfg[k] = legacy[k]; touched = true; }
          }
          if (touched) {
            db.update(plugins).set({ config: JSON.stringify(cfg), updatedAt: now }).where(eq(plugins.name, PREFETCH_PLUGIN_ID)).run();
            invalidatePluginCatalog();
            log.info("旧配置 prefetch.settings 已迁移进 core-prefetch 插件配置(保留旧值)");
          }
        }
      } catch { /* 坏 JSON ⇒ 忽略,保持插件默认 */ }
    }
    sqlite.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, '1', ?)
      ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at`).run(PREFETCH_MIGRATION_FLAG, now);
  } catch (e: any) {
    log.warn(`prefetch.settings 迁移失败(忽略): ${String(e?.message || e)}`);
  }
}

/** core-prefetch 中历史判官字段 → core-content-judge 的一次性迁移(幂等)。
 *  判官已拆成独立内置插件；升级部署若在旧 core-prefetch 里存过判官开关/阈值/预检等待，
 *  原样搬到新插件 config，并从旧插件配置移除，避免两处配置漂移。 */
const CONTENT_JUDGE_MIGRATION_FLAG = "plugin.contentJudge.migrated.v1";
const CONTENT_JUDGE_LEGACY_KEY_MAP: Array<[string, string]> = [
  ["integrityDeltaSec", "durationDeltaSec"],
  ["integrityBitrateDeltaSec", "bitrateDeltaSec"],
  ["minAudioKB", "minAudioKB"],
  ["precheckWaitMs", "precheckWaitMs"],
];
/**
 * 已删除的旧字段：判官永久开启不可关闭、无标签允许下载已移除 ⇒ 迁移/清理时丢弃不写入。
 * allowTaglessPlayback 是保留的唯一播放例外（默认 true），不再丢弃。
 */
const CONTENT_JUDGE_DROPPED_KEYS = [
  "integrityEnabled",
  "enabled",
  "allowTaglessDownload",
];
function migrateContentJudgeSettings(now: string): void {
  try {
    const newRow = db.select().from(plugins).where(eq(plugins.name, CONTENT_JUDGE_PLUGIN_ID)).get() as any;
    if (!newRow) return;
    let newCfg: Record<string, any> = {};
    try { newCfg = JSON.parse(newRow.config || "{}") || {}; } catch { newCfg = {}; }
    let newTouched = false;
    // 即使迁移标记已完成，也持续清理旧配置里的已删除字段（enabled / allowTaglessDownload）。
    for (const k of CONTENT_JUDGE_DROPPED_KEYS) {
      if (k in newCfg) {
        delete newCfg[k];
        newTouched = true;
      }
    }
    const oldRow = db.select().from(plugins).where(eq(plugins.name, PREFETCH_PLUGIN_ID)).get() as any;
    let oldTouched = false;
    let oldCfg: Record<string, any> = {};
    if (oldRow) {
      try { oldCfg = JSON.parse(oldRow.config || "{}") || {}; } catch { oldCfg = {}; }
      for (const k of CONTENT_JUDGE_DROPPED_KEYS) {
        if (k in oldCfg) {
          delete oldCfg[k];
          oldTouched = true;
        }
      }
    }
    const done = sqlite.prepare(`SELECT value FROM settings WHERE key = ?`).get(CONTENT_JUDGE_MIGRATION_FLAG) as any;
    if (done?.value === "1") {
      if (newTouched) {
        db.update(plugins).set({ config: JSON.stringify(newCfg), updatedAt: now }).where(eq(plugins.name, CONTENT_JUDGE_PLUGIN_ID)).run();
      }
      if (oldTouched) {
        db.update(plugins).set({ config: JSON.stringify(oldCfg), updatedAt: now }).where(eq(plugins.name, PREFETCH_PLUGIN_ID)).run();
      }
      if (newTouched || oldTouched) invalidatePluginCatalog();
      return;
    }
    if (oldRow) {
      for (const [oldKey, newKey] of CONTENT_JUDGE_LEGACY_KEY_MAP) {
        const oldVal = oldCfg[oldKey];
        if (oldVal !== undefined && oldVal !== null) {
          if (newCfg[newKey] === undefined || newCfg[newKey] === null) {
            newCfg[newKey] = oldVal;
            newTouched = true;
          }
          delete oldCfg[oldKey];
          oldTouched = true;
        }
      }
      if (oldTouched) {
        db.update(plugins).set({ config: JSON.stringify(oldCfg), updatedAt: now }).where(eq(plugins.name, PREFETCH_PLUGIN_ID)).run();
      }
    }
    if (newTouched) {
      db.update(plugins).set({ config: JSON.stringify(newCfg), updatedAt: now }).where(eq(plugins.name, CONTENT_JUDGE_PLUGIN_ID)).run();
      log.info("旧 core-prefetch 判官配置已迁移进 core-content-judge 插件配置");
    }
    // 旧 settings 键 prefetch.settings 里的判官字段一并清掉（配置已统一到本插件）。
    try {
      const legacyRow = sqlite.prepare(`SELECT value FROM settings WHERE key = ?`).get("prefetch.settings") as any;
      if (legacyRow?.value) {
        const legacy = JSON.parse(String(legacyRow.value));
        if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) {
          let legacyTouched = false;
          for (const [oldKey] of CONTENT_JUDGE_LEGACY_KEY_MAP) {
            if (oldKey in legacy) {
              delete legacy[oldKey];
              legacyTouched = true;
            }
          }
          for (const k of CONTENT_JUDGE_DROPPED_KEYS) {
            if (k in legacy) {
              delete legacy[k];
              legacyTouched = true;
            }
          }
          if (legacyTouched) {
            sqlite.prepare(`UPDATE settings SET value = ?, updated_at = ? WHERE key = ?`)
              .run(JSON.stringify(legacy), now, "prefetch.settings");
          }
        }
      }
    } catch { /* 坏 JSON ⇒ 忽略 */ }
    if (newTouched || oldTouched) invalidatePluginCatalog();
    sqlite.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, '1', ?)
      ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at`).run(CONTENT_JUDGE_MIGRATION_FLAG, now);
  } catch (e: any) {
    log.warn(`core-prefetch 判官配置迁移失败(忽略): ${String(e?.message || e)}`);
  }
}

export function seedPluginRows(): number {
  const now = new Date().toISOString();
  let inserted = 0;
  // 2026-12-16: 原实现先只查 name 再在内置插件循环里逐个 db.select().from(plugins).where(...)
  // 复查整行（fast-anything startup：seedPluginRows io-in-loop，20+ 次额外查询 + 大 JSON 解析）。
  // 改为一次取回并按 name 建 Map 复用。
  const rowByName = new Map<string, any>();
  for (const r of db.select().from(plugins).all() as any[]) rowByName.set(r.name, r);
  const existing = new Set(rowByName.keys());
  const builtinIds = new Set(BUILTIN_PLUGINS.map((b) => b.manifest.id));
  for (const { manifest } of listRegistered()) {
    if (existing.has(manifest.id)) {
      if (builtinIds.has(manifest.id)) {
        const row = rowByName.get(manifest.id);
        // 内置 playerPage / 预取判官插件只读强制启用:升级时即使历史行被关过也拉回 1。
        if (row && (manifest.type === "playerPage" || BUILTIN_FORCE_ENABLED_IDS.has(manifest.id)) && !row.enabled) {
          db.update(plugins).set({ enabled: 1, updatedAt: now }).where(eq(plugins.name, manifest.id)).run();
        }
        if (row && row.manifest !== JSON.stringify(manifest)) {
          db.update(plugins)
            .set({ manifest: JSON.stringify(manifest), version: manifest.version, updatedAt: now })
            .where(eq(plugins.name, manifest.id))
            .run();
        }
      }
      continue;
    }
    db.insert(plugins)
      .values({
        id: manifest.id,
        name: manifest.id,
        version: manifest.version,
        description: manifest.description || "",
        manifest: JSON.stringify(manifest),
        // Source plugins stay off until configured (they need a baseUrl);
        // built-in importer/recommender/sync plugins replace previously-
        // hardcoded core paths and must be on by default, or importing a
        // playlist / daily recommend would silently stop working.
        enabled: manifest.defaultEnabled ? 1 : 0,
        // core-prefetch / core-content-judge 播种空配置:字段缺省由配置门面逐字段回落
        // env/默认,保留部署期 env 覆盖能力(旧配置迁移会按需合并进显式字段);UI 配置
        // 弹窗打开时按 manifest 默认值回填。
        config: JSON.stringify(
          manifest.id === PREFETCH_PLUGIN_ID || manifest.id === CONTENT_JUDGE_PLUGIN_ID
            ? {}
            : defaultConfigFor(manifest),
        ),
        createdAt: now,
        updatedAt: now,
      })
      .run();
    inserted++;
  }
  migrateLegacyPrefetchSettings(now);
  migrateContentJudgeSettings(now);
  return inserted;
}
