// ==================== 首页固定卡元数据(缺卡按快照展示 + 后台 single-flight 生成) ====================
//
// 阶段 4B 展示项:每用户化后,首页固定卡对应的逻辑 id(pl-daily-today / pl-daily-local /
// pl-random-songs / 外置 pl-daily-rec-* / pl-daily-roam / pl-kw-*)在 playlists 表里
// 没有字面行,只有 <logical>:<userId> 物理副本。首页**不能**为此触发生成(列表/首页
// 不懒生成),但若直接按逻辑 id 查行会得到 missing → 前端把卡吞掉、位置跳位。
//
// 本模块提供:
//   - resolveHomeCardMeta(logicalId, userId):同步只读,按「逻辑行 → 本人物理副本 →
//     最新快照」取卡元数据(name/songCount/coverArt),位置稳定不跳位;快照兜底时标
//     generating=true(前端可显示"生成中"),不写库、不触发生成。
//   - scheduleHomeCardGeneration(logicalId, userId):异步后台 single-flight,经
//     ensureUserPlaylist(自带 inFlight + DB 幂等)生成,完成后 sendToUser 推
//     playlist:generated 事件让前端定向刷新;仅对已声明逻辑 id + 有 actor 时触发。
//
// 依赖方向:homePreload / recommend 路由 → 本模块 → userPlaylists/snapshots/ws。
// 核心不 import 插件业务文件(守卫 R4)。

import { sqlite } from "../../db/index.js";
import { getUserCopyRow, ensureUserPlaylist } from "./userPlaylists.js";
import { readSnapshot } from "./snapshots.js";
import { findPlaylistDeclaration } from "./identity.js";
import { sendToUser } from "../ws/index.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("HOME-FIXED-CARD");

export interface HomeCardMeta {
  /** 卡显示名(歌单真实名或快照名)。 */
  name: string;
  /** 可播曲目数(歌单 song_count 或快照 songCount)。 */
  songCount: number;
  /** 标准封面 ref pl-<logicalId>;无元数据时 null。 */
  coverArt: string | null;
  /** 元数据来源:row=逻辑行 / copy=本人物理副本 / snapshot=快照 / none=都没有。 */
  source: "row" | "copy" | "snapshot" | "none";
  /** true = 仅靠快照兜底(本人副本尚未生成),前端可显示"生成中"。 */
  generating: boolean;
}

/**
 * 同步只读解析固定卡元数据。绝不触发生成、不写库。
 * @param logicalId 逻辑歌单 id(声明 id 或普通歌单 id)
 * @param userId 当前用户(用于取本人物理副本);无用户时只查逻辑行+快照
 */
export function resolveHomeCardMeta(logicalId: string, userId?: string | null): HomeCardMeta {
  const id = String(logicalId || "").trim();
  const none: HomeCardMeta = { name: "", songCount: 0, coverArt: null, source: "none", generating: false };
  if (!id) return none;
  // 1) 逻辑行(shared-source 或旧共享行):直接命中
  const row = sqlite.prepare("SELECT name, song_count, cover_art FROM playlists WHERE id = ?").get(id) as any;
  if (row) {
    return {
      name: String(row.name || ""),
      songCount: Number(row.song_count) || 0,
      coverArt: `pl-${id}`,
      source: "row",
      generating: false,
    };
  }
  // 2) 本人物理副本
  if (userId) {
    const copy = getUserCopyRow(id, String(userId));
    if (copy) {
      return {
        name: String(copy.name || ""),
        songCount: Number(copy.song_count) || 0,
        coverArt: `pl-${id}`, // 对外统一逻辑 ref;getCoverArt 经 resolver 解析本人副本
        source: "copy",
        generating: false,
      };
    }
  }
  // 3) 最新快照兜底(位置稳定,标 generating)
  const snap = readSnapshot(id);
  if (snap) {
    return {
      name: String(snap.name || ""),
      songCount: Number(snap.songCount) || 0,
      coverArt: `pl-${id}`,
      source: "snapshot",
      generating: true,
    };
  }
  return none;
}

/**
 * 后台 single-flight 补充生成固定卡对应的本人副本。非阻塞(fire-and-forget),
 * 仅对已声明逻辑 id + 有 actor + 当前不新鲜时触发;ensureUserPlaylist 自带 DB 幂等
 * 与进程内 inFlight,重复调用安全。完成后按 userId 定向推 WS 刷新事件。
 * @returns true = 本轮发起了补充生成(或已有在途);false = 无需/不可生成
 */
export function scheduleHomeCardGeneration(logicalId: string, userId?: string | null): boolean {
  const id = String(logicalId || "").trim();
  const uid = String(userId || "").trim();
  if (!id || !uid) return false;
  // 只处理声明逻辑 id(固定推荐/漫游/类合/外置);普通歌单不生成。
  if (!findPlaylistDeclaration(id)) return false;
  // 后台异步,不 await;ensure 内部已保证 fresh 跳过 + inFlight 单飞 + DB 幂等。
  void ensureUserPlaylist(id, uid).then((r) => {
    if (r?.ok) {
      sendToUser(uid, { type: "playlist:generated", playlistId: id, physicalId: r.physicalId, partial: !!r.partial });
    }
  }).catch((e: any) => {
    log.warn(`固定卡后台生成失败(${id}, ${uid}): ${e?.message || e}`);
  });
  return true;
}
