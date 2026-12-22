// ==================== 旧全局共享固定推荐行迁移 ====================
//
// 升级后所有 manifest 声明 homePlaylistId(s) 的插件歌单已改为「逻辑 id + 每用户
// 物理副本」。旧版本遗留的全局共享行(id = 逻辑 id,plugin_logical_id IS NULL,
// owner = 系统归属用户)保留当天内容作为复制源:
//   1. 读旧行条目 → 归一化写入 plugin_playlist_snapshots(播种快照);
//   2. 为每个活跃用户 materialize 当天物理副本(含 buildOrder / 封面镜像 /
//      待匹配标记 / 用户状态);
//   3. 删除旧行(曲目/收藏/学习进度/封面认领/待匹配项/歌单行)。
// 迁移后解析不到就懒生成,不做只读兜底。
//
// 今日漫游(comboPlaylist)由插件自身的 migrateLegacySharedRoam 生成后删除,
// 不在本通用迁移范围内。

import { sqlite } from "../../db/index.js";
import { listInstalledPlugins, homePlaylistIdsOf, findPlaylistDeclaration } from "./identity.js";
import { getPluginConfig, getPluginManifest } from "../../plugins/registry.js";
import { localDateStr } from "./userPlaylists.js";
import { saveSnapshot, coverRefFromItems, normalizeSnapshotItems, fanoutSnapshotToUsers } from "./snapshots.js";
import { clearPlaylistCoverCache } from "../playlistCover.js";
import { systemOwnerId } from "../plugin/shared.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("LEGACY-MIGRATE");

export interface LegacyFixedMigrateResult {
  logicalId: string;
  migrated: number;
  removed: boolean;
}

/** 候选逻辑 id:已安装插件 manifest 声明的 homePlaylistId(s)(排除 comboPlaylist 插件)。 */
export function legacyFixedCandidateIds(): string[] {
  const out: string[] = [];
  try {
    for (const p of listInstalledPlugins()) {
      const caps = Array.isArray((p.manifest as any)?.capabilities) ? (p.manifest as any).capabilities : [];
      if (caps.includes("comboPlaylist")) continue;
      for (const id of homePlaylistIdsOf(p.manifest)) out.push(id);
    }
  } catch {
    /* 插件注册表不可用(极简单测):无候选 */
  }
  return Array.from(new Set(out));
}

function findLegacyRow(logicalId: string): any | null {
  try {
    const owner = systemOwnerId();
    return (
      (sqlite
        .prepare(
          `SELECT * FROM playlists
            WHERE id = ? AND COALESCE(plugin_logical_id, '') = ''
              AND (owner_id = ? OR COALESCE(source_plugin, '') <> '')`,
        )
        .get(logicalId, owner) as any) || null
    );
  } catch {
    return null;
  }
}

function readLegacyItems(legacyId: string): any[] {
  try {
    const rows = sqlite
      .prepare(
        `SELECT ps.song_id, ps.external_song_id, ps.external_title, ps.external_artist,
                ps.external_album, ps.external_duration, ps.unavailable_reason,
                s.title AS s_title, s.artist AS s_artist, s.artist_id AS s_artist_id
           FROM playlist_songs ps LEFT JOIN songs s ON s.id = ps.song_id
          WHERE ps.playlist_id = ?
          ORDER BY ps.position ASC, ps.id ASC`,
      )
      .all(legacyId) as any[];
    return rows.map((r) => ({
      songId: r.song_id || null,
      artist: r.s_artist || r.external_artist || "",
      artistId: r.s_artist_id || null,
      playable: r.song_id ? 1 : 0,
      externalSongId: r.external_song_id ?? null,
      externalTitle: r.external_title ?? r.s_title ?? null,
      externalArtist: r.external_artist ?? null,
      externalAlbum: r.external_album ?? null,
      externalDuration: r.external_duration ?? null,
      unavailableReason: r.song_id ? null : r.unavailable_reason || (r.external_title ? "曲库中未找到" : null),
    }));
  } catch {
    return [];
  }
}

function deleteLegacyRow(logicalId: string): void {
  const tx = sqlite.transaction(() => {
    sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id = ?").run(logicalId);
    for (const sql of [
      "DELETE FROM playlist_favorites WHERE playlist_id = ?",
      "DELETE FROM study_playlist_progress WHERE playlist_id = ?",
      "DELETE FROM playlist_cover_claims WHERE playlist_id = ?",
      "DELETE FROM plugin_auto_match_jobs WHERE playlist_id = ?",
    ]) {
      try {
        sqlite.prepare(sql).run(logicalId);
      } catch {
        /* 老库/极简单测可能缺表:忽略 */
      }
    }
    sqlite
      .prepare("DELETE FROM playlists WHERE id = ? AND COALESCE(plugin_logical_id, '') = ''")
      .run(logicalId);
  });
  tx();
  try {
    clearPlaylistCoverCache(logicalId);
  } catch {
    /* 忽略 */
  }
}

/** 读该逻辑歌单所属插件配置里的歌曲总数(count + schema 默认值);无该配置项返回 undefined。 */
function configuredTargetCount(logicalId: string): number | undefined {
  try {
    const decl = findPlaylistDeclaration(logicalId);
    if (!decl) return undefined;
    const manifest: any = getPluginManifest(decl.pluginId);
    const field = Array.isArray(manifest?.configSchema)
      ? manifest.configSchema.find((f: any) => f && f.key === "count")
      : null;
    if (!field) return undefined;
    const cfg = getPluginConfig(decl.pluginId) || {};
    const raw = parseInt(String(cfg.count ?? field.default ?? ""), 10);
    return Number.isFinite(raw) && raw >= 1 ? raw : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 迁移单条旧共享固定推荐行:播种快照 → 活跃用户扇出物理副本 → 删除旧行。
 * 无旧行返回 null。
 */
export function migrateLegacySharedFixedRow(logicalId: string): LegacyFixedMigrateResult | null {
  const id = String(logicalId || "").trim();
  if (!id) return null;
  const legacy = findLegacyRow(id);
  if (!legacy) return null;

  const today = localDateStr();
  let legacyDate = "";
  if (legacy.updated_at) {
    const d = new Date(legacy.updated_at);
    if (!Number.isNaN(d.getTime())) legacyDate = localDateStr(d);
  }
  // 旧行是今天生成的内容 → 快照日期记今天(当天复用);否则记旧日期(次日/下次刷新会重建)。
  const snapshotDate = legacyDate === today ? today : legacyDate || today;

  const items = normalizeSnapshotItems(readLegacyItems(id));
  const name = String(legacy.name || "插件歌单");
  const comment = String(legacy.comment || "");
  let coverArt: string | null = legacy.cover_art ?? null;
  if (!coverArt && items.length > 0) {
    try {
      coverArt = coverRefFromItems(items);
    } catch {
      coverArt = null;
    }
  }

  let migrated = 0;
  if (items.length > 0) {
    saveSnapshot(id, { name, comment, coverArt, items, snapshotDate });
    const targetCount = configuredTargetCount(id);
    const res = fanoutSnapshotToUsers(id, targetCount !== undefined ? { targetCount } : {});
    migrated = res.length;
  }

  deleteLegacyRow(id);
  try {
    log.info(`旧共享固定推荐行迁移:${id} → 活跃用户副本 ${migrated} 份,旧行已删除`);
  } catch {
    /* 忽略日志异常 */
  }
  return { logicalId: id, migrated, removed: true };
}

/** 迁移全部声明首页固定推荐的旧共享行(幂等:无旧行即跳过)。 */
export function migrateLegacySharedFixedRows(): LegacyFixedMigrateResult[] {
  const out: LegacyFixedMigrateResult[] = [];
  for (const id of legacyFixedCandidateIds()) {
    try {
      const r = migrateLegacySharedFixedRow(id);
      if (r) out.push(r);
    } catch (e: any) {
      log.warn(`迁移旧共享行 ${id} 失败: ${e?.message || e}`);
    }
  }
  return out;
}
