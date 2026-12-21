// ==================== 插件歌单写入策略网关 ====================
//
// 外置/沙箱插件经 host.playlists.* 写入歌单时,所有写方法(upsert / delete /
// updateCover / replaceEntries)统一先经 applyPluginPlaylistWritePolicy:
//   - manifest.playlistPolicy 合法值仅 user-scoped / shared-source;未声明直接
//     拒绝(fail-closed),不落库;
//   - 物理副本 id(<logical>:<userId>)一律拒绝;
//   - user-scoped:校验逻辑 id 由本插件声明 → 写最新快照(snapshot_date) →
//     扇出活跃用户副本(各自 buildOrder + 待匹配标记 + 封面镜像);delete 同步
//     删快照/全部物理副本/待匹配项;
//   - shared-source:非物理 id + 结果约束(owner=system、公开、sourceUrl)校验后
//     透传宿主既有实现。
//
// 内置插件(直写白名单)不经本网关;守卫脚本校验写方法均经此入口。

import { sqlite } from "../../db/index.js";
import { getPluginManifest } from "../../plugins/registry.js";
import { findPlaylistDeclaration } from "./identity.js";
import { physicalPlaylistId, localDateStr } from "./userPlaylists.js";
import {
  saveSnapshot,
  readSnapshot,
  deleteSnapshot,
  fanoutSnapshotToUsers,
  normalizeSnapshotItems,
  coverRefFromItems,
  coverRefForSongId,
  MaterializeResult,
} from "./snapshots.js";
import { deletePlaylistCascade } from "../playlistDelete.js";
import { cacheRemoteCover } from "../playlistCover.js";
import { systemOwnerId } from "../plugin/shared.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("PLAYLIST-GATEWAY");

export type PlaylistWriteMethod = "upsert" | "delete" | "updateCover" | "replaceEntries";
export const PLAYLIST_POLICY_VALUES = ["user-scoped", "shared-source"] as const;

export interface GatewayLegacy {
  upsert(playlistId: string, opts: any): Promise<any>;
  delete(playlistId: string): Promise<any>;
  updateCover(playlistId: string, coverSongId: string): Promise<any>;
  replaceEntries(playlistId: string, entries: any[]): Promise<any>;
}

function rejectIdBoundary(rawId: string): string {
  const id = String(rawId || "").trim();
  if (!id) throw new Error("插件歌单 id 不能为空");
  let decoded = id;
  try {
    decoded = decodeURIComponent(id);
  } catch {
    decoded = id;
  }
  // 物理副本 id 形如 <logical>:<userId>(逻辑 id 不含 ':')→ 一律拒绝
  if (decoded.includes(":")) throw new Error(`物理副本 id 不允许经插件宿主桥直接操作: ${decoded}`);
  if (decoded !== id) throw new Error(`插件歌单 id 不允许编码后的特殊字符: ${id}`);
  return id;
}

function pluginDeclares(pluginId: string, logicalId: string): boolean {
  const decl = findPlaylistDeclaration(logicalId);
  return !!decl && decl.pluginId === pluginId;
}

async function computeSnapshotCover(
  logicalId: string,
  opts: any,
  items: any[],
): Promise<string | null> {
  const coverUrl = typeof opts?.coverUrl === "string" ? opts.coverUrl.trim() : "";
  if (coverUrl && /^https?:\/\//i.test(coverUrl)) {
    try {
      const ref = await cacheRemoteCover(coverUrl, `pl-${logicalId}`, true);
      if (ref) return ref;
    } catch {
      /* 下载失败回退 */
    }
  }
  return coverRefFromItems(items as any, opts?.coverSongId ? String(opts.coverSongId) : null);
}

function snapshotRowView(logicalId: string): any {
  const snap = readSnapshot(logicalId);
  if (!snap) {
    return {
      id: logicalId,
      name: "",
      comment: "",
      cover_art: null,
      song_count: 0,
      source_plugin: null,
      plugin_logical_id: logicalId,
      user_scoped: true,
      protected: true,
    };
  }
  return {
    id: logicalId,
    name: snap.name,
    comment: snap.comment,
    cover_art: snap.coverArt,
    song_count: snap.songCount,
    duration: snap.duration,
    updated_at: snap.updatedAt,
    plugin_logical_id: logicalId,
    user_scoped: true,
    protected: true,
  };
}

async function writeUserScoped(
  pluginId: string,
  method: PlaylistWriteMethod,
  playlistId: string,
  legacy: GatewayLegacy,
  payload: { opts?: any; entries?: any[]; coverSongId?: string },
): Promise<any> {
  const logicalId = playlistId;
  if (!pluginDeclares(pluginId, logicalId)) {
    throw new Error(`插件 ${pluginId} 未声明逻辑歌单 ${logicalId},拒绝 user-scoped 写入`);
  }
  if (method === "upsert") {
    const opts = payload.opts || {};
    const existing = readSnapshot(logicalId);
    const items = normalizeSnapshotItems(Array.isArray(opts.entries) ? opts.entries : []);
    const name = String(opts.name || existing?.name || "插件歌单");
    const comment = String(opts.description ?? existing?.comment ?? "由插件生成的歌单");
    const coverArt = await computeSnapshotCover(logicalId, opts, items);
    const snap = saveSnapshot(logicalId, {
      name,
      comment,
      coverArt,
      items,
      snapshotDate: localDateStr(),
    });
    fanoutSnapshotToUsers(logicalId, {
      pluginId,
      skipAutoMatch: opts.skipAutoMatch === true,
      matchProvider: typeof opts.matchProvider === "string" ? opts.matchProvider : undefined,
      priority: 0,
    });
    return { ...snapshotRowView(logicalId), entries: snap.items.length };
  }
  if (method === "replaceEntries") {
    const existing = readSnapshot(logicalId);
    const items = normalizeSnapshotItems(Array.isArray(payload.entries) ? payload.entries : []);
    const name = existing?.name || "插件歌单";
    const comment = existing?.comment ?? "由插件生成的歌单";
    const coverArt = existing?.coverArt ?? (await computeSnapshotCover(logicalId, {}, items));
    saveSnapshot(logicalId, {
      name,
      comment,
      coverArt,
      items,
      snapshotDate: localDateStr(),
    });
    fanoutSnapshotToUsers(logicalId, { pluginId, priority: 0 });
    return snapshotRowView(logicalId);
  }
  if (method === "updateCover") {
    const coverSongId = String(payload.coverSongId || "");
    const snap = readSnapshot(logicalId);
    const nextCover = coverRefForSongId(coverSongId) || snap?.coverArt || null;
    if (!snap) {
      return { ok: true };
    }
    saveSnapshot(logicalId, {
      name: snap.name,
      comment: snap.comment,
      coverArt: nextCover,
      items: snap.items,
      snapshotDate: snap.snapshotDate,
      songCount: snap.songCount,
      duration: snap.duration,
    });
    // 封面镜像到各物理副本
    const rows = sqlite
      .prepare("SELECT id FROM playlists WHERE plugin_logical_id = ? AND owner_id <> ''")
      .all(logicalId) as { id: string }[];
    const now = new Date().toISOString();
    for (const r of rows) {
      sqlite.prepare("UPDATE playlists SET cover_art = ?, updated_at = ? WHERE id = ?").run(nextCover, now, r.id);
    }
    return { ok: true };
  }
  // delete:逻辑 delete 同步删快照/全部物理副本/待匹配项(以及可能残留的旧共享行)
  const snapDeleted = !!readSnapshot(logicalId);
  deleteSnapshot(logicalId);
  const copies = sqlite
    .prepare("SELECT id FROM playlists WHERE plugin_logical_id = ?")
    .all(logicalId) as { id: string }[];
  let removed = 0;
  for (const r of copies) {
    if (deletePlaylistCascade(r.id)) removed++;
  }
  // 旧共享行(若有,id === logicalId)一并删除
  if (deletePlaylistCascade(logicalId)) removed++;
  return snapDeleted || removed > 0;
}

function validateSharedSourceResult(pluginId: string, method: PlaylistWriteMethod, playlistId: string, result: any): void {
  if (method === "delete") return;
  if (method === "updateCover") return;
  try {
    const row = sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(playlistId) as any;
    if (!row) throw new Error("歌单写入后不存在");
    if (row.owner_id !== systemOwnerId()) throw new Error("shared-source 歌单必须归属系统");
    if (Number(row.is_public) !== 1) throw new Error("shared-source 歌单必须公开");
    if (!row.source_url) throw new Error("shared-source 歌单必须带 sourceUrl");
    if (row.source_plugin && String(row.source_plugin) !== pluginId) {
      throw new Error("shared-source 歌单归属其它插件,拒绝覆盖");
    }
  } catch (e: any) {
    log.error(`shared-source 校验失败(${pluginId}, ${playlistId}): ${e?.message || e}`);
    throw e;
  }
}

/**
 * 插件宿主桥写策略统一入口。所有写方法必须经过本函数。
 * 未声明合法 playlistPolicy 的插件一律拒绝(fail-closed)。
 */
export async function applyPluginPlaylistWritePolicy(args: {
  method: PlaylistWriteMethod;
  pluginId: string;
  playlistId: string;
  opts?: any;
  entries?: any[];
  coverSongId?: string;
  legacy: GatewayLegacy;
}): Promise<any> {
  const pluginId = String(args.pluginId || "").trim();
  const method = args.method;
  const manifest: any = getPluginManifest(pluginId);
  const policy = manifest?.playlistPolicy;
  if (policy !== "user-scoped" && policy !== "shared-source") {
    const msg = `插件 ${pluginId} 未声明合法 playlistPolicy(user-scoped/shared-source),拒绝写入歌单 ${args.playlistId}`;
    log.error(msg);
    throw new Error(msg);
  }
  const playlistId = rejectIdBoundary(args.playlistId);

  if (policy === "user-scoped") {
    return writeUserScoped(pluginId, method, playlistId, args.legacy, {
      opts: args.opts,
      entries: args.entries,
      coverSongId: args.coverSongId,
    });
  }

  // shared-source:交给宿主既有实现,再做结果约束校验(不产生用户级副本/快照)
  let result: any;
  if (method === "upsert") result = await args.legacy.upsert(playlistId, args.opts || {});
  else if (method === "replaceEntries") result = await args.legacy.replaceEntries(playlistId, args.entries || []);
  else if (method === "updateCover") result = await args.legacy.updateCover(playlistId, String(args.coverSongId || ""));
  else result = await args.legacy.delete(playlistId);
  if (method === "upsert" || method === "replaceEntries") {
    validateSharedSourceResult(pluginId, method, playlistId, result);
  }
  return result;
}

/** host.playlists.list() 新口径:仅插件托管/共享视图(排除用户自建歌单),带标记字段。 */
export function listPluginManagedPlaylists(): any[] {
  const rows = sqlite
    .prepare(
      `SELECT id, name, song_count, duration, source_platform, source_plugin, plugin_logical_id,
              owner_id, created_at, updated_at
         FROM playlists
        WHERE COALESCE(source_plugin, '') <> '' OR COALESCE(plugin_logical_id, '') <> ''
        ORDER BY created_at DESC`,
    )
    .all() as any[];
  return rows.map((r) => {
    const logical = r.plugin_logical_id || null;
    const declared = logical ? !!findPlaylistDeclaration(logical) : false;
    return {
      ...r,
      plugin_logical_id: logical,
      user_scoped: logical ? 1 : 0,
      protected: logical ? 1 : declared ? 1 : 0,
    };
  });
}
