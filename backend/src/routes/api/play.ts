// 自动生成 —— 由 index.ts 物理拆分而来（play 域，1 条路由）。零逻辑改动。
import type { Hono } from "hono";
import {
  BusinessErrorCode,
  apiErrorStatus,
  and,
  apiError,
  canControlPeer,
  decodePeerId,
  getDlnaBaseUrl,
  getQueueManager,
  isCastPeer,
  maskLocalPeerId,
  parsePeerId,
  pm,
  resolveBodyPeerId,
  resolveContentSongs,
  resolvePlaylistFailure,
  runPlaylistAutoMatch,
  seekPeerToSeconds,
  songsToQueueItems,
} from "./shared.js";
import { createLogger } from "../../utils/logger.js";
import { resolvePlaylistForActor } from "../../services/smartShuffle/userPlaylists.js";

const log = createLogger("PLAY");

export function registerPlay(app: Hono): void {
app.post("/v1/play", async (c) => {
  const body = await c.req.json().catch(() => ({} as any));
  const { peerId: rawPeerId, type, id, songId, startIndex, playMode, enqueue, position } = body || {};
  if (typeof rawPeerId !== "string" || typeof type !== "string" || typeof id !== "string") {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.common.needPeerTypeId"), 400);
  }
  const user = c.get("user");
  // body 里的本机 peerId 可能是**对外掩码形式**(`local:<userId>:<instanceKey>`)——调用方
  // 只会看到这个形式。必须与路径端点(`decodePeerId`)走同一套解析,否则掩码形式会被当成
  // **真实键**原样落库 → 给该实例凭空多出一条僵尸队列行,而目标实例读的是自己那条真行,
  // 于是「Web 端点歌单让某台客户端播 → 客户端毫无反应、队列看起来被吞了」(2026-09-15 实测)。
  const peerId = resolveBodyPeerId(c, rawPeerId);
  // 细粒度播放器授权:非 admin 只能投放到被授权的 peer(含自己的 local)。
  if (!canControlPeer(user?.id ?? "", !!user?.isAdmin, peerId)) {
    return c.json(apiError(BusinessErrorCode.FORBIDDEN, "errors.renderer.operationForbidden"), 403);
  }
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  // 方案收敛:Web 播放器不再是被控端,拒绝向其投放内容(列表已隐藏,这里兜底防缓存直呼)。
  if (parsed.kind === "local") {
    const target = pm.get(peerId);
    if (target?.platform === "web") {
      return c.json(apiError(BusinessErrorCode.FORBIDDEN, "errors.renderer.operationForbidden"), 403);
    }
  }
  // 队列归属与 actor:整队替换/新建队列 = 发起人立即成为归属;仅增量(enqueue)
  // 沿用队列当前归属(不改变归属);local 路径沿用既有 user_id。
  let queueOwner = "";
  if (isCastPeer(parsed)) {
    try { queueOwner = getQueueManager().getOwnerUserId(parsed.id) || ""; } catch { queueOwner = ""; }
  }
  const actorUserId = enqueue && queueOwner ? queueOwner : (user?.id ?? null);
  // 歌单内容:逻辑 id(类合/固定推荐/漫游)按 actor 解析并确保本人副本后再取曲目。
  // contentContext / 自动匹配统一使用逻辑 id(物理副本 id 归一为逻辑 id)。
  let targetId = id;
  let logicalPlaylistId = id;
  if (type === "playlist") {
    const target = await resolvePlaylistForActor(id, actorUserId);
    if (!target.ok || !target.row) return resolvePlaylistFailure(c, target);
    {
      const pl: any = target.row;
      // 可见性校验:私有歌单仅 owner/管理员可见(逻辑 id 副本已按 actor 确保为本人副本)。
      if (!pl.isPublic && pl.ownerId !== actorUserId && !user?.isAdmin && !pl.sourceUrl) {
        return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound"), apiErrorStatus(BusinessErrorCode.NOT_FOUND));
      }
      targetId = pl.id;
      logicalPlaylistId = target.logicalId || (pl.pluginLogicalId as string) || id;
    }
  }
  const resolved = await resolveContentSongs(type, targetId, actorUserId);
  if (!resolved) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.renderer.invalidTypeId", { type }), 404);
  const items = songsToQueueItems(resolved.rows);
  if (items.length === 0) return c.json(apiError(BusinessErrorCode.CONFLICT, "errors.renderer.noPlayableSongs", { name: resolved.name }), apiErrorStatus(BusinessErrorCode.CONFLICT));
  // 起点定位：优先按 songId 身份查找（与两侧排序无关）；找不到或未传时才回落
  // startIndex 行号。songId 传了但队列里没有 → 视为调用方所指的歌不在该内容中，
  // 明确返 404 而不是静默从头播（历史上 startIndex 越界静默归 0 掩盖了大量错位）。
  //
  // `start` 为 null 表示**调用方未指定起点** → 交给 QueueController.playFrom 在
  // shuffle 模式下随机挑首（随机只发生在服务端这一处，客户端不再自行洗牌）。
  //
  // 2026-09-14 起：`startIndex` 命中**居中的具体某首（>0）**在 playFrom 内严格尊重；
  // 未指定具体某首（无 songId 且 startIndex<=0）的「整列表播放」在 shuffle 下由服务端
  // 随机挑首（见 playFrom 的 listStart 判定），与纯 web 前端整列表 shuffle 行为对齐。
  // 2026-12-22 起：显式 `songId` 点播（即便命中第 0 首）视为指定具体某首，传 honorStart
  // 给 playFrom 严格尊重起点 —— 否则流转/点播第一首时会被 shuffle 随机改成别的歌。
  let start: number | null = null;
  if (typeof songId === "string" && songId.length > 0) {
    const idx = items.findIndex((it) => it.songId === songId);
    if (idx < 0) {
      return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.renderer.songNotInContent", { songId, type }), 404);
    }
    start = idx;
  } else if (typeof startIndex === "number" && startIndex >= 0 && startIndex < items.length) {
    start = Math.floor(startIndex);
  }
  const baseUrl = getDlnaBaseUrl(c);
  // 回执要给出**实际起播**位置：`start` 为 null 时由 playFrom 在 shuffle 下随机决定，
  // 故用其返回值（playFrom 内部随机后把真实下标回传），避免客户端拿到 null 无从对齐。
  let effectiveStart = start ?? 0;
  // 起始位置(流转场景:客户端把本机此刻的进度一并带过来)。
  // 调用方是本机会话的持有者,它的读数即权威 —— 这里**不**再回读服务端镜像
  // (本机上报有 TTL 与轮询间隔,反而更旧)。
  const askPosition = typeof position === "number" && Number.isFinite(position) ? Math.max(0, position) : null;
  let landedPosition: number | null = null;
  // 组 / AirPlay / Sendspin:起点必须编进**本次 cast**(playMedia 的 startMs),不能再走
  // 「先 0 秒起播、再 seek」—— 二次 seek 会让桥 newgen-skip/re-anchor,240 抓包实测
  // 起播瞬间丢 0.45s 音频(HiVi/iEAST 同时 tsJump)。V30 客户端重连后恢复进度正是
  // 走这条路径,是「重连后全屋秒卡顿」的直接触发点。
  // ⚠️ 跨设备 DLNA 仍保持「先起播再 seek」的既有例外(红线,不得统一)。
  const castStartMs =
    !enqueue && askPosition !== null && askPosition > 0
      && (parsed.kind === "group" || parsed.kind === "airplay" || parsed.kind === "sendspin")
      ? Math.round(askPosition * 1000)
      : undefined;
  if (isCastPeer(parsed)) {
    try {
      if (enqueue) {
        // 增量加歌:已有归属保持不变;空归属队列首次操作由发起人认领。
        await getQueueManager().enqueue(parsed.id, items, baseUrl, queueOwner ? undefined : (user?.id ?? undefined));
        effectiveStart = 0;
      }
      // 第 5 参 contentContext 必须传:它是 QueueData 上唯一的「这条队列来自哪个内容」
      // 标记,runPlaylistAutoMatch 靠它与 opts.contentContext 严格比对来确认队列没被换掉。
      // 漏传 => 队列上 contentContext 恒 undefined => 比对恒失败 => 补齐永远不执行。
      // 第 6 参 startPositionMs / 第 7 参 ownerUserId:起播即落位 + 本次播放归属用户。
      else effectiveStart = await getQueueManager()
        .playFrom(
          parsed.id,
          items,
          start,
          baseUrl,
          type === "playlist" ? `playlist:${logicalPlaylistId}` : undefined,
          castStartMs,
          user?.id,
          // 按 songId 点播 = 显式指定某一首(即便它是第 0 首):必须尊重起点,
          // 否则目标端处于 shuffle/新队列默认 shuffle 时会被随机挑首 → 切歌。
          { honorStart: typeof songId === "string" && songId.length > 0 },
        );
    } catch (e: any) { return c.json(apiError(BusinessErrorCode.UPSTREAM_ERROR, e.message || "errors.player.playFailed"), apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR)); }
    if (!enqueue && askPosition !== null) {
      // 起点已随 cast 落位:不再二次 seek;保留回执语义(客户端据此判断是否要兜底)。
      if (castStartMs !== undefined) landedPosition = askPosition;
      else if (await seekPeerToSeconds(peerId, askPosition)) landedPosition = askPosition;
    }
  } else {
    if (enqueue) { pm.localEnqueue(peerId, c.get("user")?.id, items); effectiveStart = 0; }
    else {
      // local 目标:起点随起播交出去(见 seekPeerToSeconds 上方注释)。
      const at = askPosition !== null && askPosition > 0 ? askPosition : undefined;
      if (at !== undefined) landedPosition = at;
      // 第 6 参歌单来源:与 cast 路径同款(type=playlist 时传逻辑/物理 id),供本机队列
      // 洗牌经 smartShuffleApi().buildOrder 取歌单上下文;非歌单内容不套歌单策略。
      pm.localPlayFrom(peerId, c.get("user")?.id, items, effectiveStart, at, type === "playlist" ? logicalPlaylistId : undefined);
    }
  }
  if (typeof playMode === "string" && ["order", "one", "all", "shuffle"].includes(playMode)) {
    const mode = playMode as "order" | "one" | "all" | "shuffle";
    if (isCastPeer(parsed)) getQueueManager().setPlayMode(parsed.id, mode);
    // 只有「未指定具体起点」(整列表播放)才允许 shuffle 重新挑序列头;
    // 带 songId / startIndex 的显式起播必须保持当前曲,不能被随机改成别的歌。
    else if (start === null && !enqueue) pm.localSetPlayMode(peerId, mode, { freshStart: true });
    else pm.localSetPlayMode(peerId, mode);
  }
  const snap = isCastPeer(parsed) ? getQueueManager().snapshot(parsed.id) : null;
  const localSnap = !isCastPeer(parsed) ? pm.getQueueSnapshot(peerId) : null;
  // 随机整队新起播时实际当前曲由服务端序列头决定(可能不是请求里的 startIndex)。
  const finalIndex = enqueue
    ? effectiveStart
    : (isCastPeer(parsed)
      ? (typeof snap?.currentIndex === "number" ? snap.currentIndex : effectiveStart)
      : (typeof localSnap?.currentIndex === "number" ? localSnap.currentIndex : effectiveStart));
  // 起播成功后再 fire-and-forget 做一次「歌单自动匹配 + 补齐」:
  // 播歌单时,此前匹配不上(门禁拦下/在线源下架)的条目会被重新搜一次,命中的追加到队尾。
  // 刻意 **不等** —— 它会去抢全局批量闸(可能被全库扫描占住),而播放已经开始,
  // 补不补都影响不到正在听的那一首(2026-09-25 收敛)。
  if (type === "playlist") {
    void runPlaylistAutoMatch(logicalPlaylistId, {
      playerId: isCastPeer(parsed) ? parsed.id : peerId,
      contentContext: `playlist:${logicalPlaylistId}`,
      baseUrl,
      // 阶段 5 精确补齐:起播后的版本号,补齐前校验队列没被用户改动过(本机用 queue_rev)。
      expectedRev: isCastPeer(parsed) ? snap?.revision : ((localSnap as any)?.queueRev),
      // 阶段 4B:按队列归属 actor 解析本人物理副本(跨用户向他人队列增量加歌时沿用队列 owner)。
      actorUserId: actorUserId ?? null,
      priority: 10,
    }).catch((e: any) => log.warn(`歌单 ${logicalPlaylistId} 自动匹配触发失败`, { err: e?.message || e }));
  }
  return c.json({
    // 回执里的 peerId 必须是**对外形式**:local 的真实行带着 clientId,直接回显会把它
    // 泄给调用方(设计约束:clientId 永不出服务端)。cast peer 的 id 无此问题,原样返回。
    success: true, peerId: parsed.kind === "local" ? maskLocalPeerId(peerId) : peerId,
    type, id, name: resolved.name,
    queued: items.length,
    startIndex: enqueue ? undefined : finalIndex,
    currentIndex: enqueue ? undefined : finalIndex,
    songId: enqueue ? undefined : (items[finalIndex]?.songId ?? (localSnap?.items as any[])?.[finalIndex]?.songId),
    // 实际落到的起始位置(秒):null = 未要求/未落上。客户端据此判断是否要对旧服务端兜底。
    position: landedPosition,
    // 权威洗牌序列(客户端镜像用,免一次额外请求):投屏/群组与本地队列共用同一套返回。
    shuffleOrder: enqueue ? undefined : (snap?.shuffleOrder ?? localSnap?.shuffleOrder),
    shufflePos: enqueue ? undefined : (snap?.shufflePos ?? localSnap?.shufflePos),
    // 队列结构版本:cast 用 QueueController revision,local 用 local_queues.queue_rev。
    queueRev: enqueue ? undefined : (isCastPeer(parsed) ? snap?.revision : ((localSnap as any)?.queueRev ?? 0)),
  });
});

// ==================== 歌单自动匹配(播放器/客户端显式触发入口) ====================
// /v1/play 内建的自动匹配只对投屏(服务端内容点播)生效:客户端**本机播放**并不走
// /v1/play,而客户端无法预知 online providerId(本地歌单没有该字段),调不了
// /v1/online/:providerId/match-playlist。故开一个 providerId 无关的入口:复用
// matchPlaylistInBackground 的「能力驱动挑选」(插件启了谁就用谁),调用方无需知道
// 源是谁。响应即时返回(只登记任务),进度由调用方重新拉歌单自行观察,不占连接。
}
