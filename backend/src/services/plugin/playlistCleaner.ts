// ==================== 内置插件:歌单清理 ====================
//
// 由原外置插件 playlist-cleaner(QuickJS 沙箱版)收编为内置 sync 插件。逻辑、配置项、
// 插件 id 与既有行为完全一致,历史部署的配置与启停状态原样沿用(同 id 行由
// seedPluginRows 刷新 manifest/version,保留 enabled/config)。
//
// 清理插件残留的共享歌单:仅删除插件生成的共享歌单中歌曲数低于阈值的条目
// (owner=system、非 user-scoped 副本、非固定保护),不会删除任何用户自建或用户
// 拥有的歌单,也不会删除固定推荐/用户级歌单副本。支持每日定时自动清理和手动触发。
//
// 删除走 services/playlistDelete.ts 的 deletePlaylistCascade(统一级联清引用表,
// 避免 FOREIGN KEY constraint failed);删除前按与 playlistGateway.writeCleanupDelete
// 相同的白名单做防御性拦截(与旧外置版逐条等价)。

import { deletePlaylistCascade } from "../playlistDelete.js";
import { listPluginManagedPlaylists } from "../smartShuffle/playlistGateway.js";
import { getPluginConfig } from "../../plugins/registry.js";
import { createLogger } from "../../utils/logger.js";
import type { PluginManifest } from "../../plugins/types.js";

const log = createLogger("PLAYLIST-CLEANER");

export const PLAYLIST_CLEANER_PLUGIN_ID = "playlist-cleaner";

/** 旧宿主兼容用推荐歌单 ID 前缀(仅当宿主未返回 protected/user_scoped 标记时回退)。 */
const LEGACY_RECOMMEND_PREFIXES = [
  "pl-daily-",       // 系统推荐歌单:每日推荐 pl-daily-today / 本地推荐 pl-daily-local / 今日漫游 pl-daily-roam
  "pl-random-",      // 随机歌曲 pl-random-songs(random-songs 插件维护,重建期间短暂为空)
  "pl-lf-recommend", // Last.fm 推荐(lastfm 插件维护)
  "pl-lb-recommend", // ListenBrainz 推荐(listenbrainz 插件维护)
];

/**
 * 判断是否为固定保护歌单（固定推荐 / 身份注册表声明的用户级歌单及其副本）。
 * 优先使用宿主 list() 返回的 protected / user_scoped / plugin_logical_id 标记，
 * 不再只认旧 id 前缀；仅旧宿主完全不返回这些标记时才回退旧前缀。
 */
function isProtectedPlaylist(playlist: any): boolean {
  if (!playlist || typeof playlist !== "object") return true;
  if (playlist.protected === 1 || playlist.protected === true || playlist.protected === "1") return true;
  if (playlist.user_scoped === 1 || playlist.user_scoped === true || playlist.user_scoped === "1") return true;
  if (playlist.plugin_logical_id) return true;
  const hasMarker =
    playlist.protected !== undefined ||
    playlist.user_scoped !== undefined ||
    playlist.plugin_logical_id !== undefined;
  if (!hasMarker) {
    const id = String(playlist.id || "");
    for (const prefix of LEGACY_RECOMMEND_PREFIXES) {
      if (id.indexOf(prefix) === 0) return true;
    }
  }
  return false;
}

/** 判断是否为平台/插件同步的共享歌单（source_plugin 非空）。 */
function isSourcePlaylist(playlist: any): boolean {
  return !!(playlist.source_plugin && playlist.source_plugin !== "");
}

/**
 * 可清理白名单（权限收紧）：
 * 仅允许删除 owner=system 的插件共享歌单（source_plugin 非空、非 user-scoped 副本、
 * 非固定保护）。不得删除任何用户拥有的歌单（自建、导入、各类副本都不行）。
 * 宿主 list() 视图已排除用户自建歌单，这里再按标记/归属做防御性拦截。
 */
function canCleanupPlaylist(playlist: any): boolean {
  if (!playlist || typeof playlist !== "object") return false;
  if (isProtectedPlaylist(playlist)) return false;
  if (playlist.user_scoped === 1 || playlist.user_scoped === true || playlist.user_scoped === "1") return false;
  if (playlist.plugin_logical_id) return false;
  if (!isSourcePlaylist(playlist)) return false;
  // owner=system：共享歌单归属系统（管理员）；缺失/空归属一律不删。
  if (playlist.owner_id === undefined || playlist.owner_id === null || playlist.owner_id === "") return false;
  // 宿主返回 owner_is_system 标记时必须为真；缺失该标记(旧宿主)一律不删(失败关闭)。
  const ownerIsSystem = playlist.owner_is_system;
  if (!(ownerIsSystem === 1 || ownerIsSystem === true || ownerIsSystem === "1")) return false;
  return true;
}

/** 执行一次歌单清理，返回清理结果摘要。 */
export function runPlaylistCleanup(minSongs: number, skipSource: boolean, skipRecommend: boolean): string {
  const allPlaylists = listPluginManagedPlaylists();
  let deleted = 0;
  let skipped = 0;
  const total = allPlaylists.length;

  for (const pl of allPlaylists) {
    const songCount = Number(pl.song_count) || 0;

    // 跳过歌曲数大于阈值的歌单
    if (songCount > minSongs) continue;

    // 跳过平台/插件同步歌单（默认开启时视图内全部被跳过，基本为空操作）
    if (skipSource && isSourcePlaylist(pl)) {
      skipped++;
      continue;
    }

    // 跳过固定推荐/受保护歌单（按 protected/身份注册表识别，不再只认旧前缀）
    if (skipRecommend && isProtectedPlaylist(pl)) {
      skipped++;
      continue;
    }

    // 硬约束：只允许删 owner=system、非 user-scoped 副本、非固定保护的共享歌单；
    // 任何用户拥有的歌单、受保护歌单、非插件共享歌单一律不删（与开关无关）。
    if (!canCleanupPlaylist(pl)) {
      skipped++;
      continue;
    }

    try {
      const removed = deletePlaylistCascade(String(pl.id));
      if (removed) deleted++;
      else skipped++;
    } catch (e: any) {
      log.warn(`删除歌单失败: ${pl.id} ${String(e?.message || e)}`);
    }
  }

  const summary = `清理完成: 共检查 ${total} 个插件歌单, 删除 ${deleted} 个, 跳过 ${skipped} 个 (阈值: ≤${minSongs} 首)`;
  log.info(summary);
  return summary;
}

export const playlistCleanerManifest: PluginManifest = {
  id: PLAYLIST_CLEANER_PLUGIN_ID,
  name: "歌单清理",
  version: "1.0.6",
  type: "sync",
  description:
    "清理插件残留的共享歌单：仅删除插件生成的共享歌单中歌曲数低于阈值的条目（owner=system、非用户级副本、非固定保护），不会删除任何用户自建或用户拥有的歌单，也不会删除固定推荐/用户级歌单副本。支持每日定时自动清理和手动触发。",
  capabilities: ["playlistCleanup"],
  defaultEnabled: false,
  schedules: true,
  configSchema: [
    {
      key: "minSongs",
      label: "最少歌曲数",
      type: "number",
      default: 5,
      required: true,
      help: "歌单歌曲数量小于或等于此值时会被清理删除。仅作用于可清理的插件共享歌单（owner=system、非 user-scoped 副本、非固定保护）；用户自建歌单与固定保护歌单永远不会被删除。",
    },
    {
      key: "skipSourcePlaylists",
      label: "跳过平台同步歌单",
      type: "switch",
      default: true,
      help: "开启后，会跳过由平台/插件同步的歌单（source_plugin 非空）。宿主视图内全部为插件托管/共享歌单，默认开启时清理基本为空操作；关闭后才可能清理残留的插件共享歌单。",
    },
    {
      key: "skipRecommendPlaylists",
      label: "跳过推荐歌单",
      type: "switch",
      default: true,
      help: "开启后，会跳过固定推荐与用户级歌单副本（按宿主 protected/user_scoped 标记与身份注册表识别，不再只依赖旧 id 前缀）。",
    },
  ],
  i18n: {
    en: {
      name: "Playlist Cleaner",
      description:
        "Clean up leftover shared playlists created by plugins: only plugin-generated shared playlists (owner=system, non user-scoped copies, non protected) whose song count is at or below the threshold are deleted. User-created or user-owned playlists and fixed/protected playlists are never deleted. Supports daily scheduled cleanup or manual triggering.",
      groups: {},
      fields: {
        minSongs: {
          label: "Min song count",
          help: "Playlists whose song count is less than or equal to this value are cleaned up/deleted. Only applies to cleanable plugin shared playlists (owner=system, non user-scoped copies, non protected); user-created and fixed/protected playlists are never deleted.",
        },
        skipSourcePlaylists: {
          label: "Skip platform-synced playlists",
          help: "When on, playlists synced by platform/plugin plugins (non-empty source_plugin) are skipped. The host list view only contains plugin-managed/shared playlists, so with this on by default cleanup is effectively a no-op; turn it off to clean leftover plugin shared playlists.",
        },
        skipRecommendPlaylists: {
          label: "Skip recommended playlists",
          help: "When on, fixed recommendation and user-scoped playlist copies are skipped (recognized by host protected/user_scoped markers and the identity registry, no longer only legacy id prefixes).",
        },
        scheduleEnabled: {
          label: "Participate in daily scheduled sync",
          help: "When off, the daily auto-sync will skip this plugin (the manual refresh button still works).",
        },
        runOnBoot: {
          label: "Fetch once on container startup",
          help: "When on, MusicFlow will fetch this plugin playlists once on every start/restart (keeps chart-type plugins up to date).",
        },
        batchParallel: {
          label: "Allow parallel execution",
          help: "Off (default): this plugin's scheduled/batch jobs always run serially in the global queue; On: allowed to run in parallel with other plugins that enable this switch (uses more CPU but is faster).",
        },
      },
    },
  },
  documentation: `### 功能介绍
清理插件残留的低歌曲数共享歌单。仅删除插件生成的共享歌单（owner=system、非 user-scoped 副本、非固定保护）中歌曲数小于或等于阈值的条目；用户自建/用户拥有的歌单与固定推荐歌单永远不会被删除。

### 处理逻辑
1. 通过宿主只读视图列出插件托管/共享歌单，带 protected / user_scoped / plugin_logical_id / owner_is_system 标记；
2. 歌曲数大于阈值的跳过；按配置跳过平台同步歌单与推荐/受保护歌单；
3. 硬约束白名单：仅 owner=system、source_plugin 非空、非 user-scoped 副本、非固定保护的共享歌单才允许删除（与开关无关）；
4. 删除走统一级联清理（歌单条目 / 收藏 / 学习进度等引用行），事务内完成；单条失败不影响其余。

### 使用方式
在插件详情页点击「立即执行」（手动触发），或开启每日定时任务自动清理。默认关闭（defaultEnabled=false），且默认跳过平台同步歌单，开启后基本为空操作，确认需要清理残留歌单时再调整阈值与开关。`,
};

export const playlistCleanerPlugin = {
  async runDailyJob(): Promise<string> {
    const cfg = getPluginConfig(PLAYLIST_CLEANER_PLUGIN_ID) || {};
    let minSongs = Number(cfg.minSongs);
    if (isNaN(minSongs) || minSongs < 0) minSongs = 5;
    const skipSource = cfg.skipSourcePlaylists === undefined ? true : !!cfg.skipSourcePlaylists;
    const skipRecommend = cfg.skipRecommendPlaylists === undefined ? true : !!cfg.skipRecommendPlaylists;
    return runPlaylistCleanup(minSongs, skipSource, skipRecommend);
  },
};
