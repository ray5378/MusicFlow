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
import { cacheRemoteCover, clearPlaylistCoverCache } from "../playlistCover.js";
import { systemOwnerId } from "../plugin/shared.js";
import { onPlaylistRemoved } from "./config.js";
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
    // delete 例外:插件可删除自己曾生成、现已不再声明的逻辑歌单(仍有快照或本人副本)。
    const ownOnDelete = method === "delete" && (
      !!readSnapshot(logicalId)
      || !!sqlite.prepare("SELECT 1 AS ok FROM playlists WHERE plugin_logical_id = ? AND source_plugin = ? LIMIT 1").get(logicalId, pluginId)
    );
    if (!ownOnDelete) {
      throw new Error(`插件 ${pluginId} 未声明逻辑歌单 ${logicalId},拒绝 user-scoped 写入`);
    }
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
  if (snapDeleted || removed > 0) {
    // 任何删除路径:清理逻辑 id 的覆盖配置(立即重算保留期/清历史)、用户状态、推荐池引用。
    try {
      clearPlaylistCoverCache(logicalId);
    } catch { /* 封面缓存清理失败不影响删除结果 */ }
    try {
      sqlite.prepare("DELETE FROM plugin_playlist_user_state WHERE logical_id = ?").run(logicalId);
    } catch { /* 旧库可能无该表 */ }
    try {
      sqlite.prepare("DELETE FROM recommend_pool WHERE source_type = 'playlist' AND source_id = ?").run(logicalId);
    } catch { /* 旧库可能无该表 */ }
    try {
      sqlite.prepare("DELETE FROM plugin_auto_match_jobs WHERE playlist_id = ?").run(logicalId);
    } catch { /* 旧库可能无该表 */ }
    try {
      onPlaylistRemoved(logicalId);
    } catch { /* 覆盖清理失败不影响删除结果 */ }
  }
  return snapDeleted || removed > 0;
}

/** shared-source 写入前预检:避免违规写入落库后才发现(事后校验只作兜底)。 */
function validateSharedSourcePreWrite(pluginId: string, playlistId: string): void {
  const row = sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(playlistId) as any;
  if (!row) return; // 新建行由 legacy 写入系统归属/公开/sourceUrl,天然满足约束
  if (row.plugin_logical_id) throw new Error("shared-source 不允许覆盖 user-scoped 副本");
  if (row.owner_id !== systemOwnerId()) throw new Error("shared-source 歌单必须归属系统");
  if (Number(row.is_public) !== 1) throw new Error("shared-source 歌单必须公开");
  // source_url 不预检:legacy.upsert/replaceEntries 会写入/回填默认 sourceUrl,结果由事后校验兜底。
  if (row.source_plugin && String(row.source_plugin) !== pluginId) {
    throw new Error("shared-source 歌单归属其它插件,拒绝覆盖");
  }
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
 * playlistCleanup 能力插件的删除例外:不要求声明 playlistPolicy,但只允许删除
 * 「owner=system、非用户级副本、非固定保护、由插件创建(source_plugin 非空)」的
 * 共享歌单;其它写方法/其它目标一律拒绝(fail-closed)。
 */
async function writeCleanupDelete(
  pluginId: string,
  playlistId: string,
  legacy: GatewayLegacy,
): Promise<any> {
  const row = sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(playlistId) as any;
  if (!row) return false;
  const sys = systemOwnerId();
  if (!sys || row.owner_id !== sys) {
    throw new Error(`清理插件 ${pluginId} 仅允许删除 owner=system 的共享歌单,拒绝删除 ${playlistId}`);
  }
  if (row.plugin_logical_id) {
    throw new Error(`清理插件 ${pluginId} 不允许删除 user-scoped 副本: ${playlistId}`);
  }
  // 必须确为插件创建/托管(source_plugin 非空),避免误删管理员本人自建歌单
  // (管理员 id 即 systemOwnerId,仅凭 owner 无法区分)。
  if (!row.source_plugin) {
    throw new Error(`清理插件 ${pluginId} 不允许删除用户自建歌单: ${playlistId}`);
  }
  if (findPlaylistDeclaration(playlistId)) {
    throw new Error(`清理插件 ${pluginId} 不允许删除固定保护歌单: ${playlistId}`);
  }
  return await legacy.delete(playlistId);
}

/**
 * 插件宿主桥写策略统一入口。所有写方法必须经过本函数。
 * 未声明合法 playlistPolicy 的插件一律拒绝(fail-closed);
 * 唯一例外是 playlistCleanup 能力的 delete(见 writeCleanupDelete)。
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
    const caps: string[] = Array.isArray(manifest?.capabilities) ? manifest.capabilities : [];
    if (method === "delete" && caps.includes("playlistCleanup") && !policy) {
      return writeCleanupDelete(pluginId, rejectIdBoundary(args.playlistId), args.legacy);
    }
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
  if (method === "upsert" || method === "replaceEntries") validateSharedSourcePreWrite(pluginId, playlistId);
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
  const sys = systemOwnerId();
  return rows.map((r) => {
    const logical = r.plugin_logical_id || null;
    // 副本必然受保护;旧共享固定推荐行按逻辑 id 声明(含停用插件)判定保护。
    const declared = logical ? !!findPlaylistDeclaration(logical) : !!findPlaylistDeclaration(r.id);
    return {
      ...r,
      plugin_logical_id: logical,
      user_scoped: logical ? 1 : 0,
      protected: logical || declared ? 1 : 0,
      owner_is_system: sys && r.owner_id === sys ? 1 : 0,
    };
  });
}
