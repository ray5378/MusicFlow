// 自动生成 —— 由 index.ts 物理拆分而来（peers 域，35 条路由）。零逻辑改动。
import type { Hono } from "hono";
import { createLogger } from "../../utils/logger.js";
import { isMaBackend } from "../../services/ma/config.js";
import { readMaAirPlayPeerStatus } from "../../services/ma/airplayPeerStatus.js";
import { setMaPlayerMute } from "../../services/ma/playerVolume.js";
import { setMaGroupMuted } from "../../services/ma/groupMute.js";
import { releasePrefetchBucket } from "../../services/source/prefetchCache.js";
import {
  BusinessErrorCode,
  apiErrorStatus,
  LocalPlaybackReport,
  PEER_PATH_RESERVED,
  PlaybackState,
  alignSeekSeconds,
  and,
  announceOnPeer,
  apiError,
  apiInternalError,
  autoDetachedFromGroup,
  broadcastPeerVolume,
  canControlPeer,
  clientIdOf,
  clientIdOfLocalPeer,
  countLiveConnections,
  decodePeerId,
  decoratePeersForClient,
  detachFromActiveGroups,
  dispatchPeerCommand,
  finiteNumOrUndefined,
  getAirPlayPeerStatus,
  getDeviceStatus,
  getDlnaBaseUrl,
  getEventManager,
  getGroupLeaderDeviceId,
  getGroupStatus,
  getPeerManager,
  getQueueController,
  getQueueManager,
  getSendspinDeviceVolumeLive,
  gm,
  isAnnouncing,
  isCastPeer,
  localShuffleInfo,
  log,
  markSeekIssued,
  maskLocalPeerId,
  parsePeerId,
  pm,
  readPeerCurrentSongId,
  readPeerPositionSeconds,
  refreshDevices,
  resolveBodyPeerId,
  resolveContentSongs,
  resolveLocalPeerId,
  resolvePlaylistFailure,
  runPlaylistAutoMatch,
  songsToQueueItems,
  sanitizeClientId,
  sanitizeLabel,
  seekLog,
  seekPeerToSeconds,
  setDeviceMute,
  setDeviceVolume,
  setSendspinMemberMuted,
  shouldRefreshDevices,
  splitMemberId,
  userIdOfLocalPeer,
} from "./shared.js";
import { PERM, permMiddleware } from "./shared.js";
import { setDeviceDisabled, deleteDeviceRecord } from "../../services/deviceRegistry/dlnaRecords.js";
import { setAirPlayDisabled, deleteAirPlayDeviceRecord } from "../../services/deviceRegistry/airplayRecords.js";
import { saveAirPlayVolumeState } from "../../services/deviceRegistry/airplayVolumeState.js";
import { purgePeerPrefsAllOwners } from "../../services/playerPrefs.js";
import { getRendererCapabilities } from "../../services/pluginAccess.js";
import { attachRendererHealth } from "../../services/player/rendererHealth.js";
import { resolveRendererDetailed } from "../../services/player/bindings.js";
import { deviceConfigView, saveDeviceConfig } from "../../services/player/deviceConfig.js";
import { resolvePlaylistForActor } from "../../services/smartShuffle/userPlaylists.js";

/** 启动期设备列表的队列瘦身:保留 isActive / total / 当前曲,丢弃整条队列与内部预探测
 *  字段(preProbe / shuffleOrder)。完整响应会把每台设备整个队列的歌曲对象都带上
 *  (13 台设备实测 1.39MB,br 后仍 415KB),而启动期只用到「是否在播 / 共几首 /
 *  正在放哪首」。真实队列仍由播放器按块走 /v1/peers/:peerId/queue?offset=&size=。
 *  items 只剩当前这一首,故 currentIndex 归 0;未带 ?slim=1 的老客户端行为不变。 */
function slimQueueForStartup(q: any): any {
  if (!q || !Array.isArray(q.items)) return q;
  const items = q.items;
  const idx = typeof q.currentIndex === "number" ? q.currentIndex : -1;
  const cur = idx >= 0 && idx < items.length ? items[idx] : null;
  const { items: _items, preProbe: _preProbe, shuffleOrder: _shuffleOrder, ...rest } = q;
  return {
    ...rest,
    total: typeof q.total === "number" ? q.total : items.length,
    currentIndex: cur ? 0 : -1,
    items: cur ? [cur] : [],
  };
}

/** 阶段 5.2:按设备暴露能力位(插件声明;未声明 = 全支持)。未找到插件 → 不带字段。 */
function capabilitiesFor(protocol: string, deviceId: string): { capabilities?: string[] } {
  const caps = getRendererCapabilities(protocol, deviceId);
  return caps ? { capabilities: caps } : {};
}

export function registerPeers(app: Hono): void {
app.get("/v1/peers", (c) => {
  const user = c.get("user");
  // 客户端来拉列表 = 「用户正盯着设备列表」：距上次发现超过 60s 就后台补扫一轮
  // （fire-and-forget，不阻塞本次响应）。设备不发通告时，这一步让「打开 / 刷新列表」
  // 本身就能把刚上线的设备带出来，而不必干等周期扫描。并发由 refreshDevices 自身去重。
  if (shouldRefreshDevices()) void refreshDevices().catch(() => {});
  // 单一出口(与 WS peer_snapshot 共用):可见性 → 打码/self → 按用户级隐藏 → 改名。
  // 本机播放器的临时端 ID 由客户端以 X-MF-Client-Id 头 / ?clientId= 上报,缺省退回旧格式。
  //
  // ?includeHidden=1:侧边栏·播放器**管理页**专用 —— 隐藏的 peer 不剪掉,改打 hidden 标记。
  // 管理页的每一行都必须恒在(与 DLNA 设备行同构),否则用户拨了「隐藏」开关后行就从
  // 列表消失,再无落点取消隐藏,强刷也恢复不了(隐藏行本就不在默认响应里)。
  // 切换器 / 选择器不带该参数,行为与从前完全一致(隐藏即不出现在可选目标里)。
  const includeHidden = c.req.query("includeHidden") === "1";
  // ?slim=1:Web 启动期拉「设备列表」专用,队列压成「当前曲 + total」(见 slimQueueForStartup)。
  const slim = c.req.query("slim") === "1";
  const peers = decoratePeersForClient(pm.listWithQueues(), user?.id ?? "", !!user?.isAdmin, clientIdOf(c), includeHidden);
  // 阶段 5.4:设备型 peer 附带插件健康(离线 / 未配置 / 插件未加载)。缓存读、后台刷新,
  // 首次无缓存不带字段(纯增量)。
  const withHealth = attachRendererHealth(peers);
  return c.json({
    peers: slim ? withHealth.map((p: any) => ({ ...p, queue: slimQueueForStartup(p.queue) })) : withHealth,
  });
});

// ===== 播放器「按用户级隐藏」偏好 =====
// 每个用户可对某台设备/群组设置「不显示在我自己的播放器切换弹窗」。独立于
// 播放器授权,管理员同样受自己的隐藏影响。登录即可设置(user 恒有,故不用额外的权限门禁)。
// GET:返回我隐藏的 peerId 列表(供「播放器」页渲染开关状态)。

app.use("/v1/peers/:peerId/*", async (c, next) => {
  const peerId = c.req.param("peerId") || "";
  if (PEER_PATH_RESERVED.has(peerId)) return next();
  const user = c.get("user");
  if (canControlPeer(user?.id ?? "", !!user?.isAdmin, peerId)) return next();
  return c.json(apiError(BusinessErrorCode.FORBIDDEN, "errors.renderer.operationForbidden"), 403);
});

app.use("/v1/peers/:peerId", async (c, next) => {
  if (c.req.method !== "GET") return next(); // 只拦 GET 详情/状态查询;register/heartbeat 等走各自校验
  const peerId = c.req.param("peerId") || "";
  if (PEER_PATH_RESERVED.has(peerId)) return next();
  const user = c.get("user");
  return canControlPeer(user?.id ?? "", !!user?.isAdmin, peerId)
    ? next()
    : c.json(apiError(BusinessErrorCode.FORBIDDEN, "errors.renderer.operationForbidden"), 403);
});

// Register/refresh the calling client's local peer. Body: { name?: string }.
// name defaults to the username so the switcher shows a friendly label.
// 调用方的临时端 ID(clientId)由客户端以 X-MF-Client-Id 头 / ?clientId= 上报(也接受
// body.clientId):每个客户端实例因此各占一条独立队列,同账号多个标签页/客户端同时
// 登录互不覆盖。它只在服务端内部使用 —— 响应里的 peerId 一律打码回 local:<userId>。

app.post("/v1/peers/register", async (c) => {
  const user = c.get("user")!;
  const body = (await c.req.json().catch(() => ({}))) as any;
  const name = (body && typeof body.name === "string" && body.name) || user.username;
  const clientId = sanitizeClientId(body?.clientId) ?? clientIdOf(c);
  // 设备名片(可选):平台 + 机型/电脑名,供「播放器」页把本机实例分进
  // 「客户端」/「Web 播放器」模块并按视角显示名字。网页拿不到电脑名属正常。
  const platform = sanitizeLabel(body?.platform, 32);
  const model = sanitizeLabel(body?.model, 64);
  const peer = pm.registerLocal(user.id, name, clientId, platform, model);
  // 注册的这条必然是自己 → self 恒 true。
  return c.json({ peer: { ...peer, peerId: maskLocalPeerId(peer.peerId), self: true } });
});

// Heartbeat: keep a local peer alive. Called periodically by the Web client.

app.post("/v1/peers/:peerId/heartbeat", (c) => {
  const peerId = decodePeerId(c);
  const ok = pm.heartbeat(peerId);
  return c.json({ success: ok });
});

// 页面主动告别:关标签页时用 `fetch(..., { keepalive: true })` 通知服务端
// 「这个实例没人听了」。
//
// 它与 WS close 是**互补**的两条路,不是替代:
//   - 正常关标签页 → WS close 引用计数归零 → 秒级标离线(services/ws/index.ts);
//   - 来不及发 FIN(浏览器被强杀 / 断网)→ 本端点在 pagehide 时抢在连接拆除前发到。
//
// 为什么不早退就误伤:`mf_client_id` 存 localStorage,**同浏览器多个标签页共用同一个
// clientId**。所以「关掉一个标签页」≠「这个端下线」,必须按连接数引用计数:
// 还剩 ≥2 条活连接时直接跳过(本次告别者自己的那条可能还没断)。
//
// 只做内存态清理(在线标记 + 预探测),**队列一律不动** —— local_queues 是服务端
// 权威数据,关页面只是「没人听了」,重开靠稳定的 clientId 认领回同一条队列。

app.post("/v1/peers/:peerId/offline", (c) => {
  const peerId = decodePeerId(c);
  const uid = userIdOfLocalPeer(peerId);
  const cid = clientIdOfLocalPeer(peerId);
  // 旧格式 local:<userId>(无 clientId)或非本机 peer:没有实例维度可判,忽略。
  if (!uid || !cid) return c.json({ ok: false, offline: false, reason: "not-local-instance" }, 400);
  const live = countLiveConnections(uid, cid);
  if (live > 1) return c.json({ ok: true, offline: false, reason: "other-connections-alive", live });
  pm.markLocalOfflineByClient(uid, cid);
  return c.json({ ok: true, offline: true, live });
});

/** 只把有限数字收下,其余(undefined / NaN / 字符串)→ undefined(字段级合并时沿用旧值)。 */

app.post("/v1/peers/:peerId/local-status", async (c) => {
  const peerId = decodePeerId(c);
  const body = (await c.req.json().catch(() => ({}))) as any;
  const rawState = typeof body?.state === "string" ? body.state.toUpperCase() : "";
  const state = rawState === "PLAYING" || rawState === "PAUSED_PLAYBACK" || rawState === "STOPPED"
    ? (rawState as LocalPlaybackReport["state"])
    : undefined;
  const rep = pm.reportLocalStatus(peerId, {
    state,
    position: finiteNumOrUndefined(body?.position),
    duration: finiteNumOrUndefined(body?.duration),
    volume: finiteNumOrUndefined(body?.volume),
    songId: typeof body?.songId === "string" && body.songId ? body.songId : undefined,
  });
  if (!rep) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  return c.json({ success: true, reportedAt: rep.reportedAt });
});

// Get a peer's queue snapshot (local: from local_queues; dlna/group: from queue manager).
// offset/size 分页:items 只含当前页,total 为完整队列长度(currentIndex 恒为绝对下标)。
// 缺省 offset/size 返回全量(向后兼容)。

/** 队列 currentIndex 项 → 对外 media 形状。
 *  group / sendspin 成员的 /status 与 /queue 视图共用:泵侧 current 缺失时按主进程权威
 *  队列兜底(airplay 分支 2026-11-10 起已用同一手法,这里把口径统一出来)。
 *  durationGuardSec:对外 duration。给了就做一致性校验 —— 队列已 advance 而泵还在放
 *  上一首时(换代窗口)宁可留空,也不要错配封面/歌词。 */
function mediaFromQueueCurrent(snap: any, durationGuardSec?: number, preferredSongId?: string | null): any {
  const items = Array.isArray(snap?.items) ? snap.items : [];
  let idx = typeof snap?.currentIndex === "number" ? snap.currentIndex : -1;
  // 实时当前曲(MA mediaSongId)优先于队列镜像下标:镜像可能滞后一拍,
  // 用旧下标拼 media 会与实时 position 错配成「歌/进度对不上」。
  if (preferredSongId) {
    const hit = items.findIndex((it: any) => it?.songId === preferredSongId);
    if (hit >= 0) idx = hit;
  }
  const cur = idx >= 0 && idx < items.length ? (items[idx] as any) : undefined;
  if (!cur?.songId) return undefined;
  if (typeof durationGuardSec === "number" && durationGuardSec > 0 &&
      typeof cur.duration === "number" && cur.duration > 0 &&
      Math.abs(cur.duration - durationGuardSec) > 1) {
    return undefined;
  }
  return { songId: cur.songId, title: cur.title, artist: cur.artist, album: cur.album, coverArt: cur.coverArt };
}

/** sendspin 成员的「宿主队列」快照:泵播放时队列挂在泵组名下 ——
 *  单设备=裸 clientId,用户组=`group:<gid>`(成员表含 `sendspin:<bareId>`)。
 *  直接查裸 id 在群组场景恒空 ⇒ status/queue 的 media 与 currentMedia 全丢
 *  (2026-11-26 240 实证:group 与 ESP32 在 PLAYING 态 100% 无 songId)。 */
function sendspinMemberQueueSnap(peerId: string): any {
  const bare = peerId.slice("sendspin:".length);
  try {
    const host = gm.list().find((g: any) => (g.memberIds || []).includes(`sendspin:${bare}`));
    if (host) return pm.getQueueSnapshot(`group:${host.id}`);
  } catch { /* 组管理器不可用:回退裸 id */ }
  return pm.getQueueSnapshot(peerId);
}

app.get("/v1/peers/:peerId/queue", (c) => {
  const peerId = decodePeerId(c);
  const snap = pm.getQueueSnapshot(peerId);
  if (!snap) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  const items = Array.isArray(snap.items) ? snap.items : [];
  // dlna peer:补 currentMedia(原 QueueSnapshot 字段,新 snapshot 改用 ended)。
  const parsed = parsePeerId(peerId);
  // [A3 2026-12-10] dlna 的设备媒体台账随 native 子树删除：MA-Only 下 DLNA 的当前曲
  // 与 airplay/group 同源（MA player 状态 + MF 权威队列镜像），故改走同一兜底。
  let currentMedia = parsed
    ? parsed.kind === "dlna"
      ? mediaFromQueueCurrent(snap)
      : parsed.kind === "airplay"
        ? getAirPlayPeerStatus(parsed.id).media
        : undefined
    : undefined;
  // ★ AirPlay 桥播放时 lastCast 恒空(音频走 sendspin 单机伪组泵,从未写会话表)⇒
  //   队列视图没有「当前曲」。用队列 current 兜底,否则客户端只看到一条空队列
  //   正在播(2026-11-10 240 现场:流转成功但界面显示未播放)。
  //   2026-11-26 扩展:group 与 sendspin 成员同样必须兜底 —— fork 模式泵侧 current
  //   镜像为空时,group / ESP32 的 currentMedia 恒 null(240 实证 PLAYING 态 100%
  //   无 songId);sendspin 成员查的是「宿主组」队列(泵组名 ug:<gid>)。
  if (!currentMedia && parsed) {
    if (parsed.kind === "airplay" || parsed.kind === "group") {
      currentMedia = mediaFromQueueCurrent(snap);
    } else if (parsed.kind === "sendspin") {
      currentMedia = mediaFromQueueCurrent(sendspinMemberQueueSnap(peerId));
    }
  }
  // 可听显示延迟:上一首还可听时,队列视图的 currentMedia 也必须是旧曲(4.11.12)。
  if (parsed) {
    const hold = getQueueController()?.displayHoldState?.(parsed.id);
    if (hold) currentMedia = hold.media;
  }
  const total = items.length;
  const offset = Math.max(0, parseInt(c.req.query("offset") || "0", 10) || 0);
  const size = parseInt(c.req.query("size") || "0", 10) || 0;
  const pagedItems = size > 0 ? items.slice(offset, offset + size) : items;
  return c.json({ ...snap, items: pagedItems, total, currentMedia });
});

// Replace the queue and (for dlna/group) start playing from startIndex.
// For local peers this just persists the queue; the Web client starts Howl.
// Body: { items: QueueItem[], startIndex?: number }

app.post("/v1/peers/:peerId/queue/play", async (c) => {
  const peerId = decodePeerId(c);
  const { items, startIndex, position, playlistId, playMode } = await c.req.json().catch(() => ({} as any));
  const start = typeof startIndex === "number" ? startIndex : 0;
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  // 阶段 4B:带 playlistId 的整队起播 —— 逻辑 id 按 actor 解析/懒生成本人副本,
  // 并把逻辑来源写入队列(本地 sourcePlaylistId / 投屏 contentContext),供智能随机
  // 取歌单上下文与晚到自动匹配精确补齐。未传 items 时直接按歌单内容构建队列。
  const actorId = c.get("user")?.id ?? null;
  let queueItems: any[] | null = Array.isArray(items) ? items : null;
  let logicalPlaylistId: string | null = null;
  if (typeof playlistId === "string" && playlistId.trim()) {
    const target = await resolvePlaylistForActor(playlistId.trim(), actorId);
    if (!target.ok || !target.row) return resolvePlaylistFailure(c, target);
    const pl: any = target.row;
    if (!pl.isPublic && pl.ownerId !== actorId && !c.get("user")?.isAdmin && !pl.sourceUrl) {
      return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.playlist.notFound"), apiErrorStatus(BusinessErrorCode.NOT_FOUND));
    }
    logicalPlaylistId = target.logicalId || pl.pluginLogicalId || playlistId.trim();
    if (!queueItems) {
      const resolved = await resolveContentSongs("playlist", pl.id, actorId);
      if (!resolved || resolved.rows.length === 0) {
        return c.json(
          apiError(BusinessErrorCode.CONFLICT, "errors.renderer.noPlayableSongs", { name: resolved?.name || "" }),
          apiErrorStatus(BusinessErrorCode.CONFLICT),
        );
      }
      queueItems = songsToQueueItems(resolved.rows);
    }
  }
  if (!Array.isArray(queueItems)) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.needsItemsArray"), 400);
  const playItems = queueItems;
  // 起始位置(流转场景:整队推送时把源端进度一起带过来)。
  const askPosition = typeof position === "number" && Number.isFinite(position) ? Math.max(0, position) : null;
  // 整队推送的身份快照(debug 级,默认级别不输出)。
  // 判据:同一 start 下标下 songId[start] 是否每次都变(队列被重建)、pos 是否携带
  // (只有「带着进度交队列」的路径才带),用于定位「流转后反复重推整队」的来源。
  log.debug(
    `[queue/play] peer=${peerId} kind=${parsed.kind} client=${clientIdOf(c) ?? "-"} items=${playItems.length} start=${start} `
      + `pos=${askPosition === null ? "-" : askPosition.toFixed(2)} `
      + `songId[0]=${playItems[0]?.songId ?? "-"} songId[start]=${playItems[start]?.songId ?? "-"} `
      + `songId[start+1]=${playItems[start + 1]?.songId ?? "-"} songId[last]=${playItems[playItems.length - 1]?.songId ?? "-"} `
      + `title[start]=${playItems[start]?.title ?? "-"}`,
  );
  const baseUrl = getDlnaBaseUrl(c);
  const contentContext = logicalPlaylistId ? `playlist:${logicalPlaylistId}` : undefined;
  if (isCastPeer(parsed)) {
    // 成员被显式指派播放 → 先脱离活跃组再独立播(MA ensure_player_ungrouped)。
    await detachFromActiveGroups(parsed);
    // 组 / AirPlay / Sendspin:起点编进本次 cast,禁止「先 0 秒起播、再 seek」。
    // V30 客户端重连后用整队 + position 恢复进度会走到这里;二次 seek 会让桥
    // newgen-skip/re-anchor,表现为全屋 3 台设备起播后持续秒卡顿。
    // 跨设备 DLNA 保持既有「先起播再 seek」例外。
    const castStartMs =
      askPosition !== null && askPosition > 0
        && (parsed.kind === "group" || parsed.kind === "airplay" || parsed.kind === "sendspin")
        ? Math.round(askPosition * 1000)
        : undefined;
    try {
      // 整队推送的 startIndex 是调用方明确指定的当前曲下标(流转/兜底推送),
      // 即使为 0 也必须尊重 —— 否则目标端 shuffle 时会被随机挑首导致切歌。
      await getQueueManager().playFrom(
        parsed.id, playItems, start, baseUrl, contentContext, castStartMs, c.get("user")?.id, { honorStart: true },
      );
    } catch (e: any) { return c.json(apiInternalError(e), 500); }
    let landed: number | null = null;
    if (askPosition !== null) {
      if (castStartMs !== undefined) landed = askPosition;
      else if (await seekPeerToSeconds(peerId, askPosition)) landed = askPosition;
    }
    const hasPlayMode = typeof playMode === "string" && ["order", "one", "all", "shuffle"].includes(playMode);
    if (hasPlayMode) getQueueManager().setPlayMode(parsed.id, playMode as any);
    if (!logicalPlaylistId && !hasPlayMode) return c.json({ success: true, position: landed });
    let snap: any = null;
    try { snap = getQueueManager().snapshot?.(parsed.id) ?? null; } catch { snap = null; }
    if (logicalPlaylistId) {
      void runPlaylistAutoMatch(logicalPlaylistId, {
        playerId: parsed.id,
        contentContext: `playlist:${logicalPlaylistId}`,
        baseUrl,
        expectedRev: snap?.revision,
        actorUserId: actorId,
        priority: 10,
      }).catch((e: any) => log.warn(`歌单 ${logicalPlaylistId} 自动匹配触发失败`, { err: e?.message || e }));
    }
    return c.json({
      success: true,
      position: landed,
      currentIndex: snap?.currentIndex,
      songId: snap?.items?.[snap?.currentIndex ?? -1]?.songId,
      shuffleOrder: snap?.shuffleOrder,
      shufflePos: snap?.shufflePos,
      queueRev: snap?.revision,
    });
  }
  // local:起点随起播交出去(见 seekPeerToSeconds 上方注释)。
  if (logicalPlaylistId) {
    pm.localPlayFrom(peerId, c.get("user")!.id, playItems, start, askPosition ?? undefined, logicalPlaylistId);
  } else {
    pm.localPlayFrom(peerId, c.get("user")!.id, playItems, start, askPosition ?? undefined);
  }
  const hasPlayMode = typeof playMode === "string" && ["order", "one", "all", "shuffle"].includes(playMode);
  // 整队推送已带明确 startIndex(当前播放曲):切模式时按当前曲锚定,不得 freshStart 重挑首曲。
  if (hasPlayMode) pm.localSetPlayMode(peerId, playMode as any);
  if (!logicalPlaylistId && !hasPlayMode) return c.json({ success: true, position: askPosition });
  const localSnap: any = pm.getQueueSnapshot(peerId);
  if (logicalPlaylistId) {
    void runPlaylistAutoMatch(logicalPlaylistId, {
      playerId: peerId,
      contentContext: `playlist:${logicalPlaylistId}`,
      baseUrl,
      expectedRev: localSnap?.queueRev,
      actorUserId: actorId,
      priority: 10,
    }).catch((e: any) => log.warn(`歌单 ${logicalPlaylistId} 自动匹配触发失败`, { err: e?.message || e }));
  }
  return c.json({
    success: true,
    position: askPosition,
    currentIndex: localSnap?.currentIndex,
    songId: localSnap?.items?.[localSnap?.currentIndex ?? -1]?.songId,
    shuffleOrder: localSnap?.shuffleOrder,
    shufflePos: localSnap?.shufflePos,
    queueRev: localSnap?.queueRev,
  });
});

// 队列流转:把**另一个播放端**的队列整体搬到目标端,并从同一位置起播。
//
// 与 /queue/play 的区别:那条是「客户端把队列交给我」,这条是「服务端自己从别人那儿取」。
// 请求体**不收 items** —— 队列实体本就由服务端持有(device_queues / local_queues 的
// items_json),所以零上传、任意规模队列(几千首)都是一次请求搞定,也不存在公网入口
// 对大队列 JSON 的体积闸门问题。
//
// 目标端的写入分派与 /queue/play **完全一致**(cast → playFrom / local → localPlayFrom),
// 播放模式也随队列一起带过去,保证流转后行为与原端一致。
//
// 源端停止**不在这里做**:由客户端在成功后复用 POST /peers/:id/stop —— 与既有的
// pullPeerToLocal(读队列 → 停源 → 目标起播)同款两步语义,避免在此重写各 kind 的停止分支。
//
// Body: { from: string }  from = 源端完整对外 peerId

/** 同一台物理设备的双协议身份(AirPlay 与 DLNA 两个 peer)。
 *
 *  判据 = AirPlay 设备 host 与 DLNA renderer 的 location hostname 相同 —— 与双协议互斥
 *  (yieldSiblingDlnaForAirPlay / stopAirPlaySessionsForHost)用的是同一套映射。
 *
 *  为什么流转要单独识别:这两个 peer 是**同一台设备**,目标端起播时的互斥会把源端
 *  立刻停掉(AirPlay→DLNA 停同 host AirPlay;DLNA→AirPlay 冻结同 host DLNA 队列),
 *  之后再读源端进度只会读到 0 —— 起播落点必须在互斥发生**之前**定格。 */
async function isSamePhysicalDevice(fromPeerId: string, toPeerId: string): Promise<boolean> {
  const a = parsePeerId(fromPeerId);
  const b = parsePeerId(toPeerId);
  if (!a || !b) return false;
  const airPlayId = a.kind === "airplay" ? a.id : b.kind === "airplay" ? b.id : null;
  const dlnaId = a.kind === "dlna" ? a.id : b.kind === "dlna" ? b.id : null;
  if (!airPlayId || !dlnaId) return false;
  try {
    const { listAirPlayDevices } = await import("../../services/ma/airplayDeviceView.js");
    const { getDlnaDevice: getDevice } = await import("../../services/ma/dlnaDeviceView.js");
    const ap = listAirPlayDevices().find((d) => d.id === airPlayId);
    const dl = getDevice(dlnaId);
    if (!ap?.host || !dl?.location) return false;
    return new URL(dl.location).hostname.toLowerCase() === ap.host.toLowerCase();
  } catch {
    return false;
  }
}


app.post("/v1/peers/:peerId/queue/transfer-from", async (c) => {
  const toPeerId = decodePeerId(c);
  const { from, position: requestedPosition } = await c.req.json().catch(() => ({} as any));
  // 调用方显式给的起始位置(秒)。本机做源端时客户端的读数是**本地精确值**,且本机
  // 此刻已暂停、不再前进,比服务端镜像更新鲜,故优先用它;没传才回落到服务端读数。
  const askPosition = typeof requestedPosition === "number" && Number.isFinite(requestedPosition)
    ? Math.max(0, requestedPosition)
    : null;
  if (typeof from !== "string" || !from.trim()) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  }
  // from 是 **body 里的 peerId**,必须与 URL 参数走同一套解析(见 resolveBodyPeerId 注释):
  // 不解析就把对外掩码当真实键,查不到任何队列。
  const fromPeerId = resolveBodyPeerId(c, from.trim());
  if (fromPeerId === toPeerId) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);

  // 源端**必须真实存在**。
  // 注意:resolveLocalPeerId 对「实例键反查不到」的情况会退回「本次请求的 clientId」
  // —— 那会让一个不存在的实例静默变成「调用方自己那条」,造成自我覆盖。故这里显式再判一次:
  // local 看 PeerManager 是否持有该实例;cast 端看 QueueController 是否有它的快照
  // (getQueueSnapshot 对未注册的 cast 端返回 undefined,但对 local 会返回空快照,不能当判据)。
  // sendspin 源的队列键映射:泵播放时队列挂在**泵组名**下 —— 单设备=裸 clientId,
  // 用户组=`group:<gid>`(成员表含 `sendspin:<bareId>`)。直接查裸 id 会拿到空快照
  // ⇒ transferred 0 ⇒ 目标端空队列 ⇒ 流转后无声(240 实证,2026-10-24)。
  // 但设备可能同时是某个组的成员,而这次是**单设备直播**:队列在裸 id 下、组键为空。
  // 故先看裸 id 有没有内容,有就优先用裸 id,只有裸 id 为空才回落到组键
  // (240 实证 2026-11-28:esp32 直播时 group:12a04c2c 快照 0 首 ⇒ 流转回 0)。
  let fromQueueKey = fromPeerId;
  if (parsePeerId(fromPeerId)?.kind === "sendspin") {
    const bare = fromPeerId.slice("sendspin:".length);
    try {
      const { getGroupManager } = await import("../../services/group/index.js");
      const memberKey = `sendspin:${bare}`;
      const host = getGroupManager().list().find((g) => (g.memberIds || []).includes(memberKey));
      if (host) {
        const bareSnap = pm.getQueueSnapshot(fromPeerId);
        const bareHasItems = !!bareSnap && Array.isArray(bareSnap.items) && bareSnap.items.length > 0;
        if (!bareHasItems) fromQueueKey = `group:${host.id}`;
      }
    } catch { /* 组管理器不可用:按裸 id 走旧行为 */ }
  }
  const srcSnap = pm.getQueueSnapshot(fromQueueKey);
  const srcIsLocal = parsePeerId(fromPeerId)?.kind === "local";
  const srcExists = srcIsLocal ? !!pm.get(fromPeerId) : !!srcSnap;
  if (!srcExists) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);

  const src = srcSnap!;
  const items = Array.isArray(src.items) ? src.items : [];
  // 源端没内容:不算错误(与「搬了个空队列」等价),回 0 让调用方自行处理提示。
  if (items.length === 0) return c.json({ success: true, transferred: 0 });

  // 镜像索引:服务端队列快照里的 currentIndex,仅在拿不到「源端实报当前曲」时兜底。
  const mirrorIndex = typeof src.currentIndex === "number" && src.currentIndex >= 0 && src.currentIndex < items.length
    ? src.currentIndex
    : 0;

  const parsedTo = parsePeerId(toPeerId);
  if (!parsedTo) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  // ── 进度对齐:目标端出声的位置与流转前对齐(秒级) ────────────────────────
  // ★ 同一台设备的双协议流转(AirPlay ↔ DLNA):目标端起播时的互斥会**停掉源端**
  //   (AirPlay→DLNA 停同 host AirPlay;DLNA→AirPlay 冻结同 host DLNA 队列),
  //   之后再读源端进度只会读到 0 —— 落点必须在任何起播动作之前定格。
  //   跨设备流转也**无条件早读**(exp3):目标是群组且源与群内成员同 host(或源
  //   本身会被互斥接管)时,晚读恒 0 —— 早读是唯一救命值(case 2:主卧 DLNA →
  //   全屋组,群组 playFrom 的桥 settle 把主卧停了 → 晚读 0 → 群组从 0 播)。
  const sameDevice = await isSamePhysicalDevice(fromPeerId, toPeerId);
  const srcPosEarly = askPosition ?? await readPeerPositionSeconds(fromPeerId);
  // ★ 起点校正(索引错位):优先用源端「实报当前曲」在队列里定位下标,镜像只兜底。
  //   镜像(src.currentIndex)只在客户端主动上报队列时更新;投屏中客户端不写本机队列
  //   (_watchLocalQueue 在 activePeer 非空时直接返回),镜像会停在上一次的值。
  //   240 实证(2026-11-10):源端实报进度 23.94s、镜像 currentIndex 仍是 0 ⇒
  //   「第 1 首 + 23.94 秒」起播,客户端随即用自己的队列(48)整队重推纠正,
  //   把刚出声的 AirPlay 桥打断 —— 位置对、歌错,根因就在这一处。
  const srcSongId = await readPeerCurrentSongId(fromPeerId);
  const reportedIndex = srcSongId ? items.findIndex((it) => it?.songId === srcSongId) : -1;
  const start = reportedIndex >= 0 ? reportedIndex : mirrorIndex;
  // 起点定格快照(debug 级):srcIdx 是服务端镜像的 currentIndex,pos 是源端实报进度。
  // 两者本应对齐;若 pos 已走很远而 srcIdx 仍是 0,说明镜像落后 → 落点(歌)会错。
  log.debug(
    `[transfer] 起点定格 from=${fromPeerId} to=${toPeerId} kind=${parsedTo.kind} items=${items.length} `
      + `srcIdx=${src.currentIndex} srcSong=${srcSongId ?? "-"} hit=${reportedIndex >= 0} start=${start} `
      + `pos=${srcPosEarly === null ? "-" : srcPosEarly.toFixed(2)} sameDevice=${sameDevice} `
      + `songId[start]=${items[start]?.songId ?? "-"} title[start]=${items[start]?.title ?? "-"}`,
  );
  // 目标组是否**包含**源端设备(提前算:起播后源端会被目标组接管,晚读数不可信)。
  const targetIsGroup = parsedTo.kind === "group";
  let targetOwnsSource = false;
  if (targetIsGroup && !fromQueueKey.startsWith("group:")) {
    try {
      const { getGroupManager } = await import("../../services/group/index.js");
      const bareSrc = splitMemberId(fromPeerId)?.id ?? fromPeerId;
      targetOwnsSource = (getGroupManager().get(parsedTo.id)?.memberIds ?? [])
        .some(m => (splitMemberId(m)?.id ?? m) === bareSrc);
    } catch { /* 组不可用:按「不接管」处理 */ }
  }
  let landedPosition: number | null = null;
  // 目标是否真的可起播(组=有在线成员)。不可播时 playFrom 会静默返回、目标不起播,
  // 此时绝不能收尾源端 —— 否则「流转失败 + 源端也停了」= 完全无声。
  let targetPlayable = true;
  if (isCastPeer(parsedTo)) {
    try {
      const { checkPlayTarget } = await import("../../services/playTarget.js");
      targetPlayable = checkPlayTarget(parsedTo.id).playable;
    } catch { /* 判定不可用:按可播处理(与既有乐观放行一致) */ }
    if (!targetPlayable) log.warn(`[transfer] 目标 ${toPeerId} 当前不可播(无在线成员),只搬运队列、不动源端`);
  }
  if (isCastPeer(parsedTo)) {
    // ★ 冷启动预热(2026-11-10):落点歌的可播性裁决提前开跑,与后面的「脱离活跃组 /
    //   回流加成员 / 建会话 / 整曲预取」**并行** —— 判官随后直接命中预热结论,省掉
    //   实测 1521ms 的冷判决(240 打点:群组→AirPlay 的 HTTP 关键路径)。
    //   只预热,不改任何判定口径;失败静默(回到「不预热」的老行为)。
    try {
      const warmSongId = items[start]?.songId;
      if (typeof warmSongId === "string" && warmSongId) getQueueManager().warmPlayability(warmSongId);
    } catch { /* 预热失败不挡流转 */ }
    // exp3 回流:源端设备此前因「群组→设备」流转被**自动**摘组(autoDetachedFromGroup
    // 记录),现在又流转回**同一个组** ⇒ 先把成员加回去 —— 否则群组路由不含该成员
    // (case 3:HiVi→全屋组 → ap=0 桥无从建 → HiVi 无声)。紧跟的 playFrom 全量
    // 重算路由会把新成员编进桥,故不调 alignGroupMembers。用户手动删组无记录 →
    // 不回流(尊重配置意图);成员已在组内 → 跳过(幂等)。
    if (parsedTo.kind === "group") {
      const srcParsed = parsePeerId(fromPeerId);
      const srcKind = srcParsed?.kind;
      if (srcParsed && (srcKind === "dlna" || srcKind === "airplay" || srcKind === "sendspin")) {
        const srcBare = splitMemberId(srcKind === "sendspin" ? `sendspin:${srcParsed.id}` : srcParsed.id)?.id ?? srcParsed.id;
        const rec = autoDetachedFromGroup.get(srcBare);
        if (rec && rec.gid === parsedTo.id) {
          try {
            const { getGroupManager } = await import("../../services/group/index.js");
            if (!(getGroupManager().get(parsedTo.id)?.memberIds ?? []).includes(rec.memberKey)) {
              getGroupManager().applyMemberDelta(parsedTo.id, { add: [rec.memberKey] });
              log.info(`[transfer] 源端设备回流群组 ${parsedTo.id}: ${rec.memberKey}(自动摘组回加)`);
            }
          } catch (e: any) { log.warn(`[transfer] 回流群组失败(忽略): ${e?.message || e}`); }
        }
      }
    }
    // 流转目标是被托管成员 → 先脱离活跃组(MA ensure_player_ungrouped)。
    await detachFromActiveGroups(parsedTo);
    let startedIdx: number | null = null;
    // ★ AirPlay / 同设备 DLNA 目标:起点必须在**这一次** cast 里落位(playMedia 的 startMs),
    //   不能再走「先起播、再 seek」—— 对 AirPlay 是同一设备上的第二次完整建会话,
    //   HiVi/Linkplay 这类单会话设备会在第二次 RECORD 上永久等待(2026-10-21 真机);
    //   对同设备 DLNA 则是源端已被互斥停掉、晚读数恒为 0。sendspin 借流自带落点。
    const inCastPos = parsedTo.kind === "airplay"
      ? (askPosition ?? await readPeerPositionSeconds(fromPeerId))
      // ⚠️ 红线:跨设备 DLNA 目标必须保持「先起播再 seek」例外,早读值不得
      //    漏进 startMs(记忆铁律:DLNA 刻意例外不得统一);同设备 DLNA
      //    早读=唯一救命值(源端已被互斥停掉,晚读恒 0)。
      : (sameDevice ? srcPosEarly : null);
    // ★ 组目标:起播就带 startMs,不要「先 0 秒起播、再 seek」。
    //   组起播后的 seek 会触发桥的 newgen-skip/re-anchor,240 抓包实测在起播瞬间
    //   丢 0.45s 音频(HiVi/iEAST 同时出现 tsJump=1、gap>200ms=1),用户听到「断一下」。
    //   带 startMs 起播由泵/桥直接按内容位置锚定,无二次换代。
    //   兜底:落后 >3s 才补一次 seek(仍受 V25 校验)。
    const groupStartPos =
      parsedTo.kind === "group" && srcPosEarly !== null && srcPosEarly > 3
        ? srcPosEarly
        : null;
    // ★ AirPlay 目标 + 带起点:整曲预取**与建会话并行**(2026-11-10)。
    //   过去是「先 await 预取落地(上限 8s,实测 1427ms)再 cast」—— 这段串行白等在
    //   HTTP 关键路径上;而预取真正服务的对象是**建桥之后的回环拉流**:
    //     ① sendspin 泵源是自拉流,不经过 /rest/stream 的 membuf —— 转到 AirPlay 时
    //        回环流冷启动,web 源整曲缓冲单次 deadline 短,冷取流失败会推流饥饿
    //        (2026-10-24 240 实证:设备 PLAYING 但无数据,拖一下进度重建会话才出声);
    //     ② 但回环拉流走 /rest/stream,`bufferNetworkSource` 会先
    //        `prefetchInFlight(songId)` 搭车在途预取(有界 8s,**绝不起第二份下载**);
    //     ③ `prefetchSong` 是**同步登记**在途的 —— 只要在 cast 之前调用,桥拉流时
    //        必然能搭上这条车;桥自身的锚点 lead(≈2.5s)也足够预取在这段窗口内落地。
    //   所以改为 fire-and-forget:cast 立刻发,预取在后台跑,两者重叠省掉整段串行等待。
    if (parsedTo.kind === "airplay" && inCastPos !== null && inCastPos > 0) {
      const warmSongId = items[start]?.songId;
      if (typeof warmSongId === "string" && warmSongId) {
        try {
          const { prefetchSong, prefetchHit } = await import("../../services/source/prefetchCache.js");
          if (!prefetchHit(warmSongId)) {
            // 不 await:预取结果由桥的回环拉流搭车消费(见上 ②③),失败也不挡流转。
            void prefetchSong(warmSongId, toPeerId).catch(() => { /* 预取失败不挡流转 */ });
          }
        } catch { /* 预热失败不挡流转 */ }
      }
    }
    try {
      startedIdx = await getQueueManager().playFrom(
        parsedTo.id, items, start, getDlnaBaseUrl(c), undefined,
        inCastPos !== null && inCastPos > 0
          ? Math.round(inCastPos * 1000)
          : (groupStartPos !== null ? Math.round(groupStartPos * 1000) : undefined),
        c.get("user")?.id,
        // 流转起点由源端实报当前曲校正而来,是明确的一首(可能是第 0 首),
        // 必须尊重,不能被目标端旧 shuffle 模式随机改写。
        { honorStart: true },
      );
    } catch (e: any) { return c.json(apiInternalError(e), 500); }
    if (inCastPos !== null && inCastPos > 0) {
      // 起播即落位(AirPlay / 同设备 DLNA):**不再补 seek**,避免第二次建会话。
      landedPosition = inCastPos;
    } else {
      // 晚读数优先(跨设备时更贴近目标端真正出声的时刻);源端已被互斥停掉/被群组
      // settle 停掉(同 host 或群内成员同 host)时晚读恒 0 → 起播前的定格值兜底
      // (exp3:srcPosEarly 恒有值,自动救回)。
      // 目标组接管源端时,源端在 playFrom 里已被停/改由组驱动 —— 晚读数是「接管后的
      // 现场」,会把落点跳到别的时间轴(240 实测 +7.4s)。此时只信起播前的定格值。
      const late = askPosition
        ?? (targetOwnsSource ? null : await readPeerPositionSeconds(fromPeerId));
      const pos = late !== null && late > 0 ? late : srcPosEarly;
      if (pos !== null && pos > 0) {
        if (groupStartPos !== null) {
          // 起播已带 startMs：不再二次 seek（二次 seek 正是 0.45s 跳音的来源）。
          // 读回确认真的落位；只有明显没落位（>3s）才补一次 seek 兜底。
          await new Promise((r) => setTimeout(r, 700));
          const back = await readPeerPositionSeconds(toPeerId);
          if (back === null || Math.abs(back - pos) > 3) {
            const ok2 = await seekPeerToSeconds(toPeerId, pos);
            if (ok2) landedPosition = pos;
            log.warn(`[transfer] 组目标 startMs 未落位,补 seek: expect=${pos.toFixed(2)} back=${back}`);
          } else {
            landedPosition = pos;
          }
        } else {
        let ok = await seekPeerToSeconds(toPeerId, pos);
        // 组目标（sendspin 领跑）偶发把 seek 丢在泵启动之前：刚起播时 transport('seek')
        // 返回成功、但泵尚未消费，位置仍停在 0（240 实测 pure→mixed 方向间歇复现）。
        // 读回校验 + 一次补 seek，把「声称对齐」变成「确认对齐」。
        // 容差 3s：轮询 position 有 0.5~1s 滞后，不能把「已到 46」误判成失败。
        if (ok && parsedTo.kind === "group") {
          const back1 = await readPeerPositionSeconds(toPeerId);
          if (back1 === null || Math.abs(back1 - pos) > 3) {
            await new Promise((r) => setTimeout(r, 500));
            const back2 = await readPeerPositionSeconds(toPeerId);
            if (back2 === null || Math.abs(back2 - pos) > 3) {
              ok = await seekPeerToSeconds(toPeerId, pos);
              log.info(`[transfer] 组目标落点补 seek: expect=${pos.toFixed(2)} back=${back2}`);
            }
          }
        }
        if (ok) landedPosition = pos;
        }
      }
    }
  } else {
    // local 目标:起点必须**随起播**交出去(见 seekPeerToSeconds 上方注释)。
    const pos = askPosition ?? await readPeerPositionSeconds(fromPeerId);
    const at = pos !== null && pos > 0 ? pos : undefined;
    if (at !== undefined) landedPosition = at;
    pm.localPlayFrom(toPeerId, c.get("user")!.id, items, start, at);
    // 本机客户端(安卓/Windows):服务端只写队列 + 广播快照,真正的播放器在客户端
    // 进程里 —— 必须再下发一次 play 才会起播。web 实例按既定语义不是被控端,跳过。
    if (pm.get(toPeerId)?.platform !== "web") {
      try { dispatchPeerCommand(toPeerId, "play"); } catch { /* 投递失败不挡流转 */ }
    }
  }

  // 播放模式随队列流转(队列换了模式却留在原端会显得"没搬全")。
  // 失败不影响流转本身 —— 队列与起播已经完成。
  const srcMode = typeof src.playMode === "string" ? src.playMode : null;
  if (srcMode && ["order", "one", "all", "shuffle"].includes(srcMode)) {
    try {
      if (isCastPeer(parsedTo)) getQueueManager().setPlayMode(parsedTo.id, srcMode as any);
      else pm.localSetPlayMode(toPeerId, srcMode as any);
    } catch { /* best-effort */ }
  }

  // ── 源端收尾(P0):流转是「搬走」不是「复制」 ─────────────────────────────
  // 目标端已确认起播 ⇒ 源端必须停止。两种例外不停:
  //  ① 目标组**包含**源端设备 —— 源端播放已由目标组接管,停它等于停目标;
  //  ② 组→组且共享成员 —— playFrom 的起播互斥已在目标起播**之前**停了源组,
  //     此刻再停会把目标组刚起播的共享成员连带打停。
  {
    const srcOwnerIsGroup = fromQueueKey.startsWith("group:");
    const stoppedByExclusive =
      srcOwnerIsGroup && targetIsGroup && await groupsShareMembers(fromQueueKey.slice(6), parsedTo.id);
    if (targetPlayable) {
      // V25：源端必须「停 + 清队列」——队列已经搬到目标端，源端不得保留副本。
      // 目标已接管源端（目标组含源设备 / 组→组共享成员）时只清队列数据，
      // 不再停传输/清媒体，否则会误伤刚起播的目标端。
      await stopTransferSource(fromPeerId, fromQueueKey, {
        queueOnly: targetOwnsSource || stoppedByExclusive,
      });
    }
  }

  return c.json({ success: true, transferred: items.length, startIndex: start, position: landedPosition });
});

// 跳播到指定索引并立即播放。即使随机模式也尊重 index(随机仅作用于后续自动续播)。
// Body: { index: number }

app.post("/v1/peers/:peerId/queue/jump", async (c) => {
  const peerId = decodePeerId(c);
  const { index } = await c.req.json().catch(() => ({} as any));
  if (typeof index !== "number" || !Number.isInteger(index)) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.needIntegerIndex"), 400);
  }
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  if (isCastPeer(parsed)) {
    // 成员被显式跳播 → 先脱离活跃组(MA ensure_player_ungrouped)。
    await detachFromActiveGroups(parsed);
    try {
      await getQueueManager().jumpTo(parsed.id, index, getDlnaBaseUrl(c));
      return c.json({ success: true });
    } catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  // local: 直接设当前索引,Web 客户端 Howl 跟进播放
  pm.localSetIndex(peerId, index);
  return c.json({ success: true });
});

// Append items to the queue without switching playback.
// Body: { items: QueueItem[] }

app.post("/v1/peers/:peerId/queue/enqueue", async (c) => {
  const peerId = decodePeerId(c);
  const { items } = await c.req.json().catch(() => ({} as any));
  if (!Array.isArray(items)) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.needsItemsArray"), 400);
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  if (isCastPeer(parsed)) {
    try {
      await getQueueManager().enqueue(parsed.id, items, getDlnaBaseUrl(c), c.get("user")?.id);
      return c.json({ success: true });
    } catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  pm.localEnqueue(peerId, c.get("user")!.id, items);
  return c.json({ success: true });
});

// Clear the queue.

app.delete("/v1/peers/:peerId/queue", (c) => {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  if (isCastPeer(parsed)) {
    getQueueManager().clear(parsed.id);
  } else {
    pm.localClear(peerId);
  }
  // 清空队列 = 播放结束：立即回收该端的预取内存（localClear/clear 之外再兜一层）。
  try { releasePrefetchBucket(isCastPeer(parsed) ? parsed.id : peerId); } catch { /* 回收失败不阻断清队列 */ }
  return c.json({ success: true });
});

// Mark a cast peer's queue inactive without clearing it (Web client stops cast:
// playback stops, the queue stays in DB for later reuse / restore skipping).

app.post("/v1/peers/:peerId/queue/deactivate", (c) => {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  if (isCastPeer(parsed)) getQueueManager().deactivate(parsed.id);
  return c.json({ success: true });
});

// Remove a single item by index.

app.delete("/v1/peers/:peerId/queue/:index", async (c) => {
  const peerId = decodePeerId(c);
  const index = parseInt(c.req.param("index")!, 10);
  if (Number.isNaN(index)) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidIndex"), 400);
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  if (isCastPeer(parsed)) {
    getQueueManager().removeAt(parsed.id, index, getDlnaBaseUrl(c));
  } else {
    pm.localRemoveAt(peerId, index);
  }
  return c.json({ success: true });
});

// Reorder a queue item (drag & drop). Body: { from: number, to: number }

app.post("/v1/peers/:peerId/queue/reorder", async (c) => {
  const peerId = decodePeerId(c);
  const body = await c.req.json().catch(() => ({} as any));
  const { from, to } = body;
  if (typeof from !== "number" || typeof to !== "number" || !Number.isInteger(from) || !Number.isInteger(to)) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.needIntegerFromTo"), 400);
  }
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  if (isCastPeer(parsed)) {
    getQueueManager().reorder(parsed.id, from, to);
  } else {
    pm.localReorder(peerId, from, to);
  }
  return c.json({ success: true });
});

// 显式增量队列接口(阶段 5 / line 524):按 entryKey 做 add / remove / reorder / jump,
// 本地与投屏共用;只做增量维护,不整体重洗。返回最新序列/游标/queueRev 供新端镜像。
// Body: { op: "add", items, afterEntryKey? } | { op: "remove", entryKeys }
//     | { op: "reorder", entryKeys } | { op: "jump", entryKey }
app.post("/v1/peers/:peerId/queue/incremental", async (c) => {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  const body = await c.req.json().catch(() => ({} as any));
  const op = String(body?.op || "");
  const cast = isCastPeer(parsed);
  const readSnap = (): any => (cast ? getQueueManager().snapshot(parsed.id) : pm.getQueueSnapshot(peerId));
  const keysOf = (items: any[]): string[] => {
    const seen = new Map<string, number>();
    return (items || []).map((it) => {
      const explicit = typeof it?.entryKey === "string" && it.entryKey ? it.entryKey : "";
      if (explicit) return explicit;
      const base = String(it?.songId || "x");
      const n = seen.get(base) || 0;
      seen.set(base, n + 1);
      return `q:${base}#${n}`;
    });
  };
  const baseUrl = getDlnaBaseUrl(c);
  const userId = c.get("user")?.id || "";
  const before = readSnap();
  if (!before) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.renderer.invalidPeerId"), 404);
  if (op === "add") {
    const items = Array.isArray(body?.items) ? body.items : [];
    if (items.length === 0) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.needsItemsArray"), 400);
    const afterKey = typeof body?.afterEntryKey === "string" ? body.afterEntryKey : "";
    if (afterKey && !keysOf(before.items).includes(afterKey)) {
      return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "afterEntryKey 不存在"), 400);
    }
    if (cast) await getQueueManager().enqueue(parsed.id, items, baseUrl);
    else pm.localEnqueue(peerId, userId, items);
    // add 支持插到指定 entryKey 之后(不传则追加队尾):入队后把尾部新增项搬到锚点后。
    if (afterKey) {
      const mid = readSnap();
      const midItems = Array.isArray(mid?.items) ? mid.items : [];
      const midKeys = keysOf(midItems);
      const targetIdx = midKeys.indexOf(afterKey);
      const tailStart = midItems.length - items.length;
      if (targetIdx >= 0 && tailStart >= 0) {
        for (let k = 0; k < items.length; k++) {
          const from = tailStart + k;
          const to = targetIdx + 1 + k;
          if (from === to) continue;
          if (cast) getQueueManager().reorder(parsed.id, from, to);
          else pm.localReorder(peerId, from, to);
        }
      }
    }
  } else if (op === "remove") {
    const want: string[] = Array.isArray(body?.entryKeys) ? (body.entryKeys as any[]).map((x) => String(x)) : [];
    if (want.length === 0) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "entryKeys 不能为空"), 400);
    const keys = keysOf(before.items);
    const idxs = want.map((k: string) => keys.indexOf(k)).filter((i: number) => i >= 0).sort((a: number, b: number) => b - a);
    for (const idx of idxs) {
      if (cast) getQueueManager().removeAt(parsed.id, idx, baseUrl);
      else pm.localRemoveAt(peerId, idx);
    }
  } else if (op === "reorder") {
    const want: string[] = Array.isArray(body?.entryKeys) ? (body.entryKeys as any[]).map((x) => String(x)) : [];
    const keys = keysOf(before.items);
    const sameSet = want.length === keys.length && new Set(want).size === keys.length && want.every((k: string) => keys.includes(k));
    if (!sameSet) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "entryKeys 必须为当前队列条目的完整排列"), 400);
    const cur = keys.slice();
    for (let i = 0; i < want.length; i++) {
      const pos = cur.indexOf(want[i]);
      if (pos < 0 || pos === i) continue;
      if (cast) getQueueManager().reorder(parsed.id, pos, i);
      else pm.localReorder(peerId, pos, i);
      const [moved] = cur.splice(pos, 1);
      cur.splice(i, 0, moved);
    }
  } else if (op === "jump") {
    const key = String(body?.entryKey || "");
    const keys = keysOf(before.items);
    const idx = keys.indexOf(key);
    if (idx < 0) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "entryKey 不存在"), 404);
    if (cast) await getQueueManager().jumpTo(parsed.id, idx, baseUrl);
    else pm.localSetIndex(peerId, idx);
  } else {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "op 必须为 add/remove/reorder/jump"), 400);
  }
  const after = readSnap() || before;
  const keys = keysOf(after.items);
  const curIdx = typeof after.currentIndex === "number" ? after.currentIndex : -1;
  return c.json({
    success: true,
    queueRev: cast ? (after.revision ?? getQueueManager().queueRevision(parsed.id)) : (after.queueRev ?? 0),
    shuffleOrder: Array.isArray(after.shuffleOrder) ? after.shuffleOrder : [],
    shufflePos: typeof after.shufflePos === "number" ? after.shufflePos : -1,
    currentIndex: curIdx,
    currentEntryKey: curIdx >= 0 ? keys[curIdx] : null,
    entryKeys: keys,
  });
});

// Set the play mode (order | one | all | shuffle).
// Body: { mode: PlayMode }

app.post("/v1/peers/:peerId/play-mode", async (c) => {
  const peerId = decodePeerId(c);
  const { mode } = await c.req.json().catch(() => ({} as any));
  if (!["order", "one", "all", "shuffle"].includes(mode)) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidMode"), 400);
  }
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  if (isCastPeer(parsed)) {
    getQueueManager().setPlayMode(parsed.id, mode);
  } else {
    pm.localSetPlayMode(peerId, mode);
  }
  return c.json({ success: true });
});

/**
 * 设置播放倍速（2026-11-14）。档位与客户端一致：0.75 / 1 / 1.25 / 1.5 / 1.75 / 2。
 *
 * 语义（服务端权威）：写注册表 + settings 持久化，然后由 QueueController
 * 用新倍速**从当前位置重投当前曲**（出流在 cast 时生成，不能运行中改滤镜）。
 * 未在播时只记偏好，下一次起播生效。
 *
 * `local:*`（浏览器 / 客户端本机播放）不走这里：本地倍速由客户端播放器自己负责，
 * 服务端只回 400 提示用错了端点 —— 静默 success 会让"网页变速没反应"无从排查。
 */
app.post("/v1/peers/:peerId/speed", async (c) => {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  const body = await c.req.json().catch(() => ({} as any));
  const raw = body?.speed;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.needsSpeed"), 400);
  }
  if (parsed.kind === "local") {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.localSpeedUnsupported"), 400);
  }
  // MA-only（2026-12-09）：MA 的 set_playback_speed（player_queues/controller.py:504）只能
  // 「结算旧速度 → resume() → play_index() 重开整条流」——它是设备来拉的 HTTP 架构，改速度
  // 必须换 URL；本项目原生的无缝热换依赖 Sendspin 推块 + 每块绝对可听时刻戳，MA 侧无等价
  // 能力（streamEngine.ts:832-846 注释已载明「这是超越 MA，不是对齐 MA」）。
  // 240 实测：改倍速会回落整泵重投，接口阻塞 22~30s 且 MA 侧 playback_speed 恒不变。
  // 故直接拒绝，绝不返回假成功（否则用户以为改了、实际没变还卡住播放）。
  if (isMaBackend()) {
    return c.json(
      apiError(BusinessErrorCode.UNAVAILABLE, "errors.renderer.speedUnavailableOnMa"),
      apiErrorStatus(BusinessErrorCode.UNAVAILABLE),
    );
  }
  const speed = await getQueueController().setPlaybackSpeed(parsed.id, raw);
  return c.json({ success: true, speed });
});
// 本机洗牌序列(轻量端点:只回序列与游标,不拖全队列 items)。
// SPEC(player/types.ts):洗牌序列唯一权威在服务端,客户端只做镜像;
// 客户端 shuffle 推进前 GET 一次,epoch 变了就重新定位当前曲位置。

app.get("/v1/peers/:peerId/queue/shuffle", (c) => {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (!parsed || isCastPeer(parsed)) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  }
  const snap = pm.getQueueSnapshot(peerId);
  if (!snap) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  return c.json(localShuffleInfo(snap));
});

// 显式重洗本机队列的洗牌序列(客户端在序列尾回绕时调用,自动重洗语义)。
// 返回新序列(轻量形状,epoch +1 供客户端换版检测)。投屏/群组队列的重洗由
// QueueController 在切歌时自管,不走这里。

app.post("/v1/peers/:peerId/queue/reshuffle", (c) => {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (!parsed || isCastPeer(parsed)) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  }
  const snap = pm.reshuffleLocal(peerId);
  if (!snap) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  return c.json(localShuffleInfo(snap));
});

// 服务器端定时暂停（sleep timer）。仅对投屏/群组(链路 A)生效:播放由服务器
// 进行,只有服务器自己计时才可靠(客户端 App 关闭/掉线后定时仍生效)。
// 本机/客户端 DLNA 直投的定时由客户端本地倒计时实现,此处返回不支持。
// Body: { durationSeconds: number }
// 设 0 / 无 body 无效;DELETE 取消。

app.post("/v1/peers/:peerId/sleep-timer", async (c) => {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (!parsed || !isCastPeer(parsed)) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.castPeerOnly"), 400);
  }
  const body = await c.req.json().catch(() => ({} as any));
  const seconds = Math.floor(Number(body?.durationSeconds));
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidDuration"), 400);
  }
  getQueueManager().setSleepTimer(parsed.id, seconds * 1000);
  return c.json({ success: true, remainingMs: getQueueManager().sleepTimerRemaining(parsed.id) });
});

app.delete("/v1/peers/:peerId/sleep-timer", (c) => {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (parsed && isCastPeer(parsed)) getQueueManager().clearSleepTimer(parsed.id);
  return c.json({ success: true });
});

app.get("/v1/peers/:peerId/sleep-timer", (c) => {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (!parsed || !isCastPeer(parsed)) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.castPeerOnly"), 400);
  }
  const remaining = getQueueManager().sleepTimerRemaining(parsed.id);
  return c.json(remaining == null ? { active: false } : { active: true, remainingMs: remaining });
});

// Report the current track index for a local peer (Web client → backend).
// Body: { index: number }

app.post("/v1/peers/:peerId/queue/index", async (c) => {
  const peerId = decodePeerId(c);
  const { index } = await c.req.json().catch(() => ({} as any));
  if (typeof index !== "number") return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.needIndex"), 400);
  const parsed = parsePeerId(peerId);
  if (!parsed || parsed.kind !== "local") return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.localPeerOnly"), 400);
  pm.localSetIndex(peerId, index);
  return c.json({ success: true });
});

// ==================== Peer transport controls ====================
// 对 dlna / airplay / sendspin / group:直接命令设备。
// 对 local(安卓 / Windows / 浏览器的本机实例):**定向下发**给目标实例自己的 WS
// 连接,由它执行 —— 此处曾经是 no-op(旧假设「Web 客户端自己持有音频」,只为了让
// HA 复用同一套 URL 形状);本机实例接入播放器体系后改为真下发。
// 返回 delivered:目标离线(无 WS 连接)时为 false —— 前端据此给「设备离线」反馈,
// 而不是假装成功。队列类操作(点歌/加歌/清空/切歌)不走这里:它们直接写服务端权威
// 队列,由 peer_queue_changed 广播 + updatedAt 仲裁让目标实例跟随。
// ==================== 播放进度对齐(流转 / 带进度起播) ====================
//
// 起播接口(playFrom / localPlayFrom)**没有「起始位置」参数**,队列快照里也没有
// position 字段 —— 所以进度只能**两段式**带过去:先按既有链路起播,再把目标端
// 落到源端的进度上。
//
// 两种目标的收尾方式不同,不能混:
//   - cast(dlna / group / airplay / sendspin):起播已 await 完成,设备或推流引擎
//     已接管 ⇒ 服务端**自己 seek**,一定落在正在播的那一首上;
//   - local:音频会话活在客户端进程里,服务端只能下令;而客户端此刻**还没起播**
//     (它是收到 peer_queue_changed 之后才起播的),此时下令必然落空 ⇒ 改为在
//     localPlayFrom 时把起点塞进当次快照(startPosition),客户端起播后自行落位。
//
// seek 的分派与 POST /v1/peers/:peerId/seek **完全一致**(同一套 kind 分支),
// 保证五种 kind 的手感与既有 seek 没有任何差别。

/** 读某个播放端此刻的实时进度(秒)。读不到(未知 kind / 离线 / 无上报)→ null。 */

app.post("/v1/peers/:peerId/play", async (c) => {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  if (parsed.kind === "dlna") {
    try {
      await detachFromActiveGroups(parsed);
      getQueueController().resumePlayback(parsed.id);
      // 暂停期间改过倍速：设备上那条流还是旧速率编码，直连 playDevice 只会让设备
      // 继续拉旧流（听到旧速率、进度却按新速率走）。改走 transport("play") ——
      // QueueController 会以当前内容位置用新倍速重投一条流。
      const qc = getQueueController();
      // [A3 2026-12-10] 设备侧起播一律走 MA（players/cmd/play）：native SOAP 已删除，
      // 「倍速改了才重建」的分支因此失去意义 —— MA 自己按当前 output plan 出流。
      await qc.transport(parsed.id, "play");
      return c.json({ success: true });
    }
    catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  if (parsed.kind === "group") {
    try {
      getQueueController().resumePlayback(parsed.id);
      await getQueueController().transport(parsed.id, "play");
      return c.json({ success: true });
    }
    catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  if (parsed.kind === "airplay") {
    try {
      getQueueController().resumePlayback(parsed.id);
      await getQueueController().transport(parsed.id, "play");
      return c.json({ success: true });
    }
    catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  if (parsed.kind === "sendspin") {
    try {
      await detachFromActiveGroups(parsed);
      getQueueController().resumePlayback(parsed.id);
      await getQueueController().transport(parsed.id, "play");
      return c.json({ success: true });
    }
    catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  if (parsed.kind === "local") return c.json(dispatchPeerCommand(peerId, "play"));
  return c.json({ success: true });
});

app.post("/v1/peers/:peerId/pause", async (c) => {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  if (parsed.kind === "dlna") {
    try { await getQueueController().transport(parsed.id, "pause"); return c.json({ success: true }); }
    catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  if (parsed.kind === "group") {
    try { await getQueueController().transport(parsed.id, "pause"); return c.json({ success: true }); }
    catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  if (parsed.kind === "airplay") {
    try { await getQueueController().transport(parsed.id, "pause"); return c.json({ success: true }); }
    catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  if (parsed.kind === "sendspin") {
    try { await getQueueController().transport(parsed.id, "pause"); return c.json({ success: true }); }
    catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  if (parsed.kind === "local") return c.json(dispatchPeerCommand(peerId, "pause"));
  return c.json({ success: true });
});


/** 两个组是否共享至少一个成员(裸 id 比对)。流转收尾用它判断「源组是否已被
 *  playFrom 的起播互斥提前停掉」——已停就不再重复停,避免连带打停目标组
 *  刚起播的共享成员。 */
async function groupsShareMembers(a: string, b: string): Promise<boolean> {
  try {
    const { getGroupManager } = await import("../../services/group/index.js");
    const m = getGroupManager();
    const bare = (x: string) => splitMemberId(x)?.id ?? x;
    const setA = new Set((m.get(a)?.memberIds ?? []).map(bare));
    return (m.get(b)?.memberIds ?? []).some(x => setA.has(bare(x)));
  } catch { return false; }
}

/** 流转后源端收尾（V25）：**停 + 清队列**。
 *  流转是「搬走」不是「复制」——队列已经落到目标端，源端不得再留一份。
 *  opts.queueOnly：源端已被目标接管（目标组包含源端设备 / 组→组共享成员）。
 *  此时只清队列数据（skipDeviceStop + skipMediaClear），不再停传输/清媒体，
 *  否则会把刚起播的目标端一起打停或抹掉正在显示的媒体。 */
async function stopTransferSource(
  fromPeerId: string,
  fromQueueKey: string,
  opts: { queueOnly?: boolean } = {},
): Promise<void> {
  const parsed = parsePeerId(fromPeerId);
  if (!parsed) return;
  if (parsed.kind === "local") {
    // 本机实例：localClear + 丢弃旧状态上报；非 Web 再补一条 stop 命令。
    // Web 实例无法远程停播放器，但队列仍按流转语义清空（队列已在目标端）。
    const isWeb = pm.get(fromPeerId)?.platform === "web";
    if (isWeb) log.info(`[transfer] 源端是 Web 实例:清空服务端队列(无法远程停其播放器): ${fromPeerId}`);
    await resetPeerPlayback(parsed, fromPeerId, { dispatchLocalStop: !isWeb });
    log.info(`[transfer] 源端本机实例已停止并清空队列: ${fromPeerId}`);
    return;
  }
  const isGroupQueue = fromQueueKey.startsWith("group:");
  const ownerId = isGroupQueue ? fromQueueKey.slice(6) : parsed.id;
  const ownerParsed = isGroupQueue ? { kind: "group", id: ownerId } : parsed;
  if (opts.queueOnly) {
    clearTransferSourceQueue(ownerId);
    log.info(`[transfer] 源端队列已清空(源端已由目标接管,不停传输): ${ownerParsed.kind}:${ownerId}`);
    return;
  }
  const err = await resetPeerPlayback(ownerParsed, ownerId, {});
  log.info(`[transfer] 源端已停止并清空队列: ${ownerParsed.kind}:${ownerId}${err ? ` (停传输失败: ${err})` : ""}`);
}

app.post("/v1/peers/:peerId/stop", async (c) => {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  if (isCastPeer(parsed)) {
    // 本地停止状态**先落**(stopPlayback 幂等),设备停传输是 best-effort:
    // 设备离线 / 播放器未注册("未注册的播放器")时不能再回 500 —— 否则离线端的
    // isActive 队列既停不掉也清不掉,会一直被 tracker / preProbe / poll 反复推进
    // (实测每秒刷 idle_early,并干扰同 host 的在线设备)。
    getQueueController().stopPlayback(parsed.id);
    let transportError: string | null = null;
    try {
      if (parsed.kind === "dlna") await getQueueController().transport(parsed.id, "stop");
      else await getQueueController().transport(parsed.id, "stop");
    } catch (e: any) {
      transportError = e?.message || String(e);
      log.warn(`[stop] ${parsed.kind} ${parsed.id} 停传输失败(仍置停止): ${transportError}`);
    }
    return c.json({ success: true, ...(transportError ? { transportError } : {}) });
  }
  if (parsed.kind === "local") {
    // 本机停止 = 播放结束：立即回收预取内存（队列保留，重播时按需重新预取）。
    try { releasePrefetchBucket(peerId); } catch { /* 回收失败不阻断停止 */ }
    return c.json(dispatchPeerCommand(peerId, "stop"));
  }
  return c.json({ success: true });
});

/** 停 + 清一个端的播放（= POST /peers/:id/reset 的内核）。
 *  流转「搬走」与回收站「销毁」共用：cast 端停传输（与 /stop 同款分支与 E3 守卫）
 *  后 clear；本机端 localClear + 丢弃状态上报（必要时先给客户端下 stop）。
 *  返回传输层错误文案（供路由回执），无错误为 null。 */
async function resetPeerPlayback(
  parsed: { kind: string; id: string },
  peerId: string,
  opts: { dispatchLocalStop?: boolean } = {},
): Promise<string | null> {
  if (isCastPeer(parsed)) {
    // v5.1.6：native 桥整树删除后，「桥刚接管同 host AirPlay」的抑制窗口不存在了，
    // 原先恒 false 的 suppressDlnaDevice 分支（连同它引用的
    // MF_BRIDGE_RAOP_SUPPRESS_DLNA_RESET_AFTER_BRIDGE 开关 —— 全仓本就没有 process.env
    // 读取）一并删除：现在只剩一条「服务端复位 + 停设备传输」的常规路径。
    getQueueController().stopPlayback(parsed.id);
    let transportError: string | null = null;
    try {
      await getQueueController().transport(parsed.id, "stop");
    } catch (e: any) {
      transportError = e?.message || String(e);
      log.warn(`[reset] ${parsed.kind} ${parsed.id} 停传输失败(仍清队列): ${transportError}`);
    }
    getQueueController().clear(parsed.id);
    // MA 后端：MA 侧队列必须一起清空。「搬走不是复制」——只 stop 不清队列的话，
    // MA 里还留着整队曲目，用户之后在 MA/设备上再点播放会从残留队列续播
    // （2026-12-08 真机：流转到客户端后 MA 仍把歌播完/可续播）。
    // 组用 group id；单机反查当时的 MA player id。失败不阻断（源端已停）。
    try {
      const { isMaBackend } = await import("../../services/ma/config.js");
      if (isMaBackend()) {
        const { clearMaQueue } = await import("../../services/ma/player.js");
        const kind = parsed.kind as "airplay" | "dlna" | "sendspin" | "group";
        await clearMaQueue(kind, parsed.id).catch(() => false);
      }
    } catch { /* MA 不可用时忽略 */ }
    return transportError;
  }
  // local
  if (opts.dispatchLocalStop) {
    try { dispatchPeerCommand(peerId, "stop"); } catch { /* 投递失败不挡清队列 */ }
  }
  pm.localClear(peerId);
  pm.clearLocalStatusReport(peerId);
  return null;
}

/** 流转源端只清队列数据（不停传输、不清媒体显示）。
 *  用于「源端已被目标接管」：目标组包含源端设备 / 组→组共享成员（起播互斥已提前
 *  停源组）。此时再停/清媒体会误伤目标端。 */
function clearTransferSourceQueue(id: string): void {
  getQueueController().clear(id, { skipDeviceStop: true, skipMediaClear: true });
}

// 彻底重置一个播放端的播放状态(流转播放「搬走」/ 回收站「销毁」的源端收尾)。
//
// 与 DELETE /queue 的区别:那条只清队列实体,**运行态各留各的** ——
//   - cast 端:设备传输本身、设备端媒体缓存、洗牌序列、定时暂停、预探测;
//   - local 端:本机实例的 /local-status 上报(state / position / volume / songId)。
// 于是「队列已空」却在 GET /status 里仍被报成在播 —— 这正是流转后源端残留的来源。
// 本端点一次做完「停止 + 清空 + 清运行态」,语义 = 「这个端现在什么都没在播」。
//
// **刻意保留**:peer 注册(列表里还在,不会消失)、playMode(用户设定,
// 不该被一次搬移或销毁带走)。

app.post("/v1/peers/:peerId/reset", async (c) => {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  const transportError = await resetPeerPlayback(parsed, peerId, { dispatchLocalStop: false });
  return c.json({ success: true, ...(transportError ? { transportError } : {}) });
});

app.post("/v1/peers/:peerId/next", async (c) => {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  if (isCastPeer(parsed)) {
    try { await detachFromActiveGroups(parsed); seekLog.info(`[Peer] 手动切歌 next peerId=${peerId}`); await getQueueManager().next(parsed.id, getDlnaBaseUrl(c)); return c.json({ success: true }); }
    catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  if (parsed.kind === "local") return c.json(dispatchPeerCommand(peerId, "next"));
  return c.json({ success: true });
});

app.post("/v1/peers/:peerId/prev", async (c) => {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  if (isCastPeer(parsed)) {
    try { await detachFromActiveGroups(parsed); seekLog.info(`[Peer] 手动切歌 prev peerId=${peerId}`); await getQueueManager().prev(parsed.id, getDlnaBaseUrl(c)); return c.json({ success: true }); }
    catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  if (parsed.kind === "local") return c.json(dispatchPeerCommand(peerId, "prev"));
  return c.json({ success: true });
});

app.post("/v1/peers/:peerId/seek", async (c) => {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  // 五种 kind 的入参契约完全一致(seconds 优先,兼容 position),先统一解析再分派 ——
  // 这样日志能一次带齐 target,不必在各分支重复打。
  const body = await c.req.json().catch(() => ({} as any));
  const rawSeconds = typeof body?.seconds === "number" ? body.seconds : body?.position;
  if (typeof rawSeconds !== "number" || !Number.isFinite(rawSeconds)) {
    seekLog.debug(`[seek] 拒绝 peerId=${peerId} kind=${parsed.kind} 缺 seconds/position body=${JSON.stringify(body)?.slice(0, 120)}`);
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.needsSecondsOrPosition"), 400);
  }
  // ★ 精度守卫(最小粒度 1 秒):本路由是所有客户端(网页/卡片/客户端/HA 集成)seek 的
  //   唯一入口,只有在这里兜底才能保证「任何来源都不可能把非整秒目标送进流式引擎」。
  //   非整秒目标会让子进程按 25ms 帧栅格取帧时与窗口的毫秒基准错位 → 纯微任务自旋 →
  //   事件循环饿死 → 心跳超时被 65s 看门狗 SIGKILL(见 utils/seekGranularity.ts 的硬约束)。
  //   客户端本就下发 Duration.inSeconds(整秒),故此处对它是恒等变换。
  //   注:不走 HTTP 的内部路径(QueueController → player.seek)不受本层约束,
  //   由 streamEngine 的帧栅格对齐(alignFrameMs)+ 亚帧容错兜底。
  const seconds = alignSeekSeconds(rawSeconds);
  // debug:seek 请求入口。前端有 250ms 防抖,但"连拖/多点"仍可能并发打到后端 ——
  // 同一 tid 的多条 = 同一个请求链;不同 tid 短时间扎堆(且 target 各异)= 前端没收敛住的重投风暴。
  // 同时打印对齐前后:事后可区分「前端根本没对齐」与「后端按粒度抹掉了零头」。
  seekLog.debug(
    `[seek] 收到 peerId=${peerId} kind=${parsed.kind} target=${rawSeconds.toFixed(2)}s→${seconds}s`
      + (rawSeconds === seconds ? "" : "(已按最小粒度 1s 对齐)"),
  );
  // seek 冷静期打标:本路由是所有客户端(网页/卡片/客户端/HA 集成)seek 的唯一入口。
  // 用途:seek 重定位期间设备必然短暂非 PLAYING,此窗口内的 IDLE 不得被判成"真结束"
  // 而放行切歌 —— 否则表现就是「拖动后进度条归零」(见 services/player/seekSettle.ts)。
  // [A3 2026-12-10] dlna 不再有「不经 transport 的直连路径」：native SOAP Seek 已删除，
  // 它与 group/airplay/sendspin 走同一条 QueueController.transport（MA players/cmd/seek），
  // 因此下面的分支不再区别 kind。
  markSeekIssued(parsed.id);
  const t0 = Date.now();
  if (parsed.kind === "dlna" || parsed.kind === "group" || parsed.kind === "airplay" || parsed.kind === "sendspin") {
    try { await getQueueController().transport(parsed.id, "seek", seconds); }
    catch (e: any) { seekLog.warn(`[seek] ${parsed.kind} ${parsed.id} → ${seconds.toFixed(2)}s 失败 ${Date.now() - t0}ms: ${e?.message || e}`); return c.json(apiInternalError(e), 500); }
  } else if (parsed.kind === "local") {
    const res = dispatchPeerCommand(peerId, "seek", { seconds }) as { success: boolean; delivered?: boolean };
    // delivered=false = 目标实例没有 WS 连接(离线)或是不再被控的 web 端 ——
    // 「拖了没反应」在服务端侧最常见的根因就是这一条,必须显式打出来。
    seekLog.debug(`[seek] local ${peerId} → ${seconds.toFixed(2)}s delivered=${res?.delivered} ${Date.now() - t0}ms`);
    return c.json(res);
  }
  seekLog.debug(`[seek] 完成 peerId=${peerId} target=${seconds.toFixed(2)}s ${Date.now() - t0}ms`);
  return c.json({ success: true });
});

/** 音量/静音写成功后广播 WS peer_volume_changed(其它端音量条即时同步)。
 *  四协议共用 services/ma/peerVolumeView::broadcastPeerVolume；载荷 = 本次写入值
 *  + 协议本地持久值兜底，刻意不读 30s TTL 的 peek 镜像(会广播写前旧值)。
 *  local 实例 / 解析失败静默跳过。 */

// 音量/静音写入口的观测日志(排查"谁在什么时候把音量改成了多少"的唯一入口)。
// 不在这里做任何"按来源/时间窗丢弃请求"的过滤:那是不可接受的语义 —— 用户在
// 重启后任何时刻通过 HA 调音量都必须生效。
const log = createLogger("peers");

app.post("/v1/peers/:peerId/volume", async (c) => {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  // 音量写入口径统一在这里:一次解析、一条观测日志、一道启动期 HA 回放守卫。
  // 此前五个分支(dlna/group/airplay/sendspin/local)各解析一次 body,任何全局
  // 策略都要复制五份 —— 2026-10-21 的「重启后强制 20」正是这样漏掉的。
  const body = await c.req.json().catch(() => ({} as any));
  const volume = body?.volume;
  if (typeof volume !== "number") return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.needsVolume"), 400);
  const ua = c.req.header("user-agent") || "";
  log.info(`[peer-volume] ${peerId} <- ${volume} ua=${ua || "-"}`);
  if (parsed.kind === "dlna") {
    try {
      await setDeviceVolume(parsed.id, volume);
      // v5.1.6：四协议统一回显。此前只有 sendspin 发 WS，DLNA 端音量条要等
      // 下一轮 2s 轮询才动，HA 卡片同理；写成功后立刻用本次目标值广播。
      broadcastPeerVolume(peerId, { volume });
      return c.json({ success: true });
    }
    catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  if (parsed.kind === "group") {
    try {
      // 组音量**先落库**(无成员也持久,重启恢复);再扇出到在线成员。
      // 扇出失败不回滚库值 —— 成员全离线时仍要保住用户的调节结果。
      gm.setVolume(parsed.id, volume);
      await getQueueController().transport(parsed.id, "volume", volume);
      broadcastPeerVolume(peerId, { volume });
      return c.json({ success: true });
    }
    catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  if (parsed.kind === "airplay") {
    try {
      await getQueueController().transport(parsed.id, "volume", volume);
      // v5.1.6：补回落库。airplay_device_state 的读（airplayDeviceView::volumeOf 的
      // 「MA 镜像 → 持久库值 → 设备家族缺省」第二层）与删（airplayRecords 删设备记录）
      // 都活着，唯独写在 native 退役时丢了 —— 结果持久行冻在 native 时代的值上，
      // 客户端在 MA 镜像未预热（30s TTL）时会读到旧值。这里补回唯一写入口。
      saveAirPlayVolumeState(parsed.id, { volume });
      broadcastPeerVolume(peerId, { volume });
      return c.json({ success: true });
    }
    catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  if (parsed.kind === "sendspin") {
    try {
      await getQueueController().transport(parsed.id, "volume", volume);
      // 落库在 setVolumeCore(播控唯一咽喉)内完成;这里只管写成功后的回显广播。
      broadcastPeerVolume(peerId, { volume });
      return c.json({ success: true });
    }
    catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  if (parsed.kind === "local") {
    return c.json(dispatchPeerCommand(peerId, "volume", { volume }));
  }
  return c.json({ success: true });
});

// 播报(TTS)。Body: { url: string, volume?: number, blocking?: boolean }
// 打断当前播放放一段外链音频,播完自动回到原曲原进度(详见 dlna/announce.ts)。
// 默认非阻塞:立刻 202 返回,播报在后台跑完 —— HA 的 play_media 调用不该被一段
// 30 秒的语音卡在那里。blocking=true 时才等播报全程结束再响应。

app.post("/v1/peers/:peerId/announce", async (c) => {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  const body = await c.req.json().catch(() => ({} as any));
  const url = typeof body.url === "string" ? body.url : "";
  if (!url) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.common.urlRequired"), 400);
  const volume = typeof body.volume === "number" ? body.volume : undefined;
  // 播报预算：不传则沿用 announceViaMa 的 300s 默认。调用方（HA 自动化）常需要
  // 「只播 5 秒就收」，否则设备会被一段长 TTS 占住。
  const timeoutMs = typeof body.timeoutMs === "number" && body.timeoutMs > 0 ? body.timeoutMs : undefined;

  if (body.blocking === true) {
    try {
      const r = await announceOnPeer({ peerId, url, volume, timeoutMs });
      return c.json({ success: true, ...r });
    } catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  if (isAnnouncing(peerId)) return c.json(apiError(BusinessErrorCode.CONFLICT, "errors.renderer.announcing"), 409);
  announceOnPeer({ peerId, url, volume, timeoutMs }).catch((e: any) => {
    log.warn(`[announce] ${peerId}: ${e?.message || e}`);
  });
  return c.json({ success: true, accepted: true }, 202);
});

// 静音开关。Body: { muted: boolean }
// 与音量是两条独立的 RenderingControl 状态量:静音不动 Volume,取消静音后设备
// 自己恢复原音量。因此不能用"音量设 0 / 存旧值再还原"来模拟——那样设备侧物理
// 调音量时会把我们存的旧值弄脏。

app.post("/v1/peers/:peerId/mute", async (c) => {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  const { muted } = await c.req.json().catch(() => ({} as any));
  if (typeof muted !== "boolean") return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.needsMuted"), 400);
  const ua = c.req.header("user-agent") || "";
  log.info(`[peer-mute] ${peerId} <- ${muted} ua=${ua || "-"}`);
  if (parsed.kind === "dlna") {
    try {
      await setDeviceMute(parsed.id, muted);
      broadcastPeerVolume(peerId, { muted });
      return c.json({ success: true });
    }
    catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  if (parsed.kind === "group") {
    // MA 后端（2026-12-10）：接 MA 自己的组静音命令 `players/cmd/group_volume_mute`
    // （ma-ref controllers/players/volume.py:173 → `_mute_group_members`:595）——
    // MA 在内部逐个 mute 组成员并打 MUTE_LOCK（防「组音量变化自动解除静音」）。
    // 在 MF 侧手工逐成员重跑会漏掉 mute lock，且 MA 模式下 sendspin 成员没有
    // native 会话（旧路径假成功）。未被 MA 组覆盖的在线成员由 setMaGroupMuted
    // 补单机下发（见 ma/groupMute.ts）。
    if (isMaBackend()) {
      const res = await setMaGroupMuted(parsed.id, muted);
      if (!res) {
        return c.json(apiError(BusinessErrorCode.UPSTREAM_ERROR, "errors.group.muteUnsupported"), apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR));
      }
      if (res.total === 0) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.group.empty"), 400);
      // applied = 回读确认达到目标态的成员数（MA 对不支持 mute 的成员是静默跳过，
      // 命令返回 200 不等于设备已静音）。全员未生效才算失败。
      if (res.ok === 0) {
        return c.json(apiError(BusinessErrorCode.UPSTREAM_ERROR, "errors.group.muteUnsupported"), apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR));
      }
      broadcastPeerVolume(peerId, { muted });
      return c.json({ success: true, applied: res.ok, total: res.total });
    }
    // 组没有自己的渲染器,静音要逐台成员下发。个别成员不支持静音时不应连累
    // 其余设备,所以全部并发执行后再汇总——只有全员失败才算失败。
    // 成员按 kind 分流:dlna 走 RenderingControl,sendspin 走组/连接双置位。
    const members = gm.get(parsed.id)?.memberIds || [];
    if (members.length === 0) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.group.empty"), 400);
    const results = await Promise.allSettled(members.map(m => {
      const s = splitMemberId(m);
      if (s?.kind === "sendspin") return setSendspinMemberMuted(s.id, muted);
      // [P2 B09] AirPlay 成员必须走 AirPlay 静音通道(fork 下会转成 setVolumeDb RPC,
      // 桥会话也在这条链上)；旧实现落进 DLNA RenderingControl,桥设备永远不会静音。
      if (s?.kind === "airplay") {
        // [L3-b-2 2026-12-10] native 的 setAirPlayMuted 已删除（它只改本地音量态，
        // 设备根本不静音 —— 2026-12-10 240 实测）。MA 是唯一真源；未配置 MA 时
        // 明确失败（rejected promise，由上方 allSettled 汇总），不假装成功。
        if (!isMaBackend()) return Promise.reject(new Error(`airplay 静音需要 MA 后端: airplay:${s.id}`));
        return (async () => {
          if (!(await setMaPlayerMute("airplay", s.id, muted))) {
            throw new Error(`MA 静音下发失败: airplay:${s.id}`);
          }
        })();
      }
      return setDeviceMute(s?.id ?? m, muted);
    }));
    const ok = results.filter(r => r.status === "fulfilled").length;
    if (ok === 0) {
      const reason = results[0].status === "rejected" ? (results[0] as PromiseRejectedResult).reason : null;
      return c.json(apiError(BusinessErrorCode.UPSTREAM_ERROR, reason?.message || "errors.group.muteUnsupported"), apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR));
    }
    broadcastPeerVolume(peerId, { muted });
    return c.json({ success: true, applied: ok, total: members.length });
  }
  if (parsed.kind === "airplay") {
    try {
      // A②（2026-12-10）：MA 模式下本进程没有 RAOP 会话，native 的 setAirPlayMuted
      // 只改本地音量态 —— 接口回 success 但设备根本不静音（240 实测）。真相在 MA
      // player 上：`players/cmd/volume_mute {player_id, muted}`
      // （MA controllers/players/volume.py:198；见 ma/playerVolume.ts 文件头）。
      if (!isMaBackend()) throw new Error(`airplay 静音需要 MA 后端: airplay:${parsed.id}`);
      if (!(await setMaPlayerMute("airplay", parsed.id, muted))) {
        throw new Error(`MA 静音下发失败: airplay:${parsed.id}`);
      }
      // v5.1.6：静音与音量共用 airplay_device_state 同一行，补回落库（理由同 /volume）。
      saveAirPlayVolumeState(parsed.id, { muted });
      broadcastPeerVolume(peerId, { muted });
      return c.json({ success: true });
    }
    catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  if (parsed.kind === "sendspin") {
    // 与 DLNA RenderingControl SetMute 同语义:独立于音量的开关,取消恢复原音量。
    // 组即该客户端专属组(见 protocolPlayer),两处都置位;离线重连后组标记仍有效。
    try {
      await setSendspinMemberMuted(parsed.id, muted);
      return c.json({ success: true });
    }
    catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  return c.json({ success: true });
});

// sendspin 单成员静音(组/连接双置位,见上;用户组成员与单设备共用语义):
// 组 mute 即设备级 mute(对照 DLNA setDeviceMute 逐台下发)。
// 落库与 setMutedCore 同(路由 in-proc 直接置位不经过 core,在此补持久化)。

app.get("/v1/peers/:peerId", (c) => {
  const peerId = decodePeerId(c);
  const p = getPeerManager().get(peerId);
  if (!p) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  return c.json({ peer: { ...p, queue: getPeerManager().getQueueSnapshot(peerId) } });
});

// 解析 peerId → {protocol, deviceId};供 /resolve 诊断等非播放查询使用。
function devicePeer(c: any): { protocol: string; deviceId: string } | null {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (!parsed || parsed.kind === "local" || parsed.kind === "group") return null;
  return { protocol: parsed.kind, deviceId: parsed.id };
}

// ==================== 设备台账（协议无关，A4 2026-12-10）====================
// 原 `/v1/{dlna,airplay,sendspin}/devices/:id/disabled|delete` 随 native 端点退役。
// 「禁用/启用」「删除设备记录」属于**设备台账**职责，与张协议实现无关，统一收敛到这里。
// 权限与旧端点一致：RENDERER_MANAGE（管理设备）。sendspin 设备台账随 native 销毁，
// 归 MA 管，故这里只支持 dlna / airplay —— 其余协议返回 400（前端也不再提供该动作）。

app.put("/v1/peers/:peerId/disabled", permMiddleware(PERM.RENDERER_MANAGE), async (c) => {
  const target = devicePeer(c);
  if (!target) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  const body = (await c.req.json().catch(() => ({}))) as { disabled?: unknown };
  const disabled = body?.disabled === true;
  if (target.protocol === "dlna") setDeviceDisabled(target.deviceId, disabled);
  else if (target.protocol === "airplay") setAirPlayDisabled(target.deviceId, disabled);
  else return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  log.info(`[peers][disabled] ${target.protocol}:${target.deviceId} -> ${disabled}`);
  return c.json({ success: true, disabled });
});

app.delete("/v1/peers/:peerId", permMiddleware(PERM.RENDERER_MANAGE), (c) => {
  const target = devicePeer(c);
  if (!target) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  if (target.protocol === "dlna") deleteDeviceRecord(target.deviceId);
  else if (target.protocol === "airplay") deleteAirPlayDeviceRecord(target.deviceId);
  else return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  // v5.1.6：补回偏好清理。purgePeerPrefsAllOwners 的文档写的就是「用于解绑/删除设备」，
  // 但调用点随 native 端点退役一起丢了 —— 结果删掉的设备下次连上来会带着旧改名/隐藏
  // 「复活」，用户以为自己已经清干净。刻意清所有 owner：删除是设备级动作。
  purgePeerPrefsAllOwners(`${target.protocol}:${target.deviceId}`);
  log.info(`[peers][delete] ${target.protocol}:${target.deviceId}`);
  return c.json({ success: true });
});

// ==================== 阶段 5.7:设备级配置(插件自治) ====================
// 未声明 getDeviceConfigSchema 的插件 → supported:false + 空 schema + 空配置
// (HTTP 200,前端零新增字段)。写入顺序 = 校验 → onConfigChanged → 落库;
// 校验失败不写库、不调钩子。
// 设备配置按 peerId 的「协议:设备 id」解析。**不**用 PeerManager.parse:
// 它只认五个内置 kind,而渲染器协议已开放为 string(阶段 5.1),新协议 fixture
// 也必须能读写设备配置。首个冒号前是协议,其后整体是设备 id。
function deviceConfigPeer(c: any): { protocol: string; deviceId: string } | null {
  const peerId = decodePeerId(c);
  const idx = peerId.indexOf(":");
  if (idx <= 0 || idx === peerId.length - 1) return null;
  const protocol = peerId.slice(0, idx);
  const deviceId = peerId.slice(idx + 1);
  if (protocol === "local" || protocol === "group") return null;
  return { protocol, deviceId };
}

app.get("/v1/peers/:peerId/device-config", (c) => {
  const target = deviceConfigPeer(c);
  if (!target) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  return c.json(deviceConfigView(target.protocol, target.deviceId));
});

app.put("/v1/peers/:peerId/device-config", async (c) => {
  const target = deviceConfigPeer(c);
  if (!target) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  const body = await c.req.json().catch(() => undefined);
  const input =
    body && typeof body === "object" && !Array.isArray(body) && "config" in (body as any)
      ? (body as any).config
      : body;
  const saved = await saveDeviceConfig(target.protocol, target.deviceId, input);
  if (!saved.ok) {
    return c.json(
      {
        code: saved.error.code,
        ...(saved.error.field ? { field: saved.error.field } : {}),
        message: saved.error.message,
      },
      400,
    );
  }
  return c.json({ supported: true, config: saved.config });
});

// ==================== 阶段 5.5d:解析诊断(machine code) ====================
// 只用于诊断「为什么这台设备投不出去」;正常播放路径不依赖它。
// 返回稳定的 RendererResolveError.code,便于 UI 区分「离线」与「协议未加载」。
app.get("/v1/peers/:peerId/resolve", (c) => {
  const target = devicePeer(c);
  if (!target) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  const outcome = resolveRendererDetailed(target.deviceId, target.protocol);
  if (outcome.ok) {
    return c.json({
      ok: true,
      protocol: outcome.resolved.protocol,
      binding: outcome.resolved.binding,
    });
  }
  const err = outcome.error;
  return c.json(
    {
      success: false,
      code: err.code,
      retryable: err.retryable,
      protocol: err.protocol,
      deviceId: err.deviceId,
      ...(err.pluginId ? { pluginId: err.pluginId } : {}),
      error: err.message,
    },
    err.code === "OFFLINE" || err.code === "PLUGIN_ERROR"
      ? apiErrorStatus(BusinessErrorCode.UNAVAILABLE)
      : apiErrorStatus(BusinessErrorCode.INVALID_PARAM),
  );
});

app.get("/v1/peers/:peerId/status", async (c) => {
  const peerId = decodePeerId(c);
  const parsed = parsePeerId(peerId);
  if (!parsed) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.renderer.invalidPeerId"), 400);
  if (parsed.kind === "dlna") {
    try {
      const deviceId = parsed.id;
      const status = await getDeviceStatus(deviceId);
      const evt = getEventManager().getEventState(deviceId);
      if (evt) {
        // 新鲜度闸:GENA 事件只有在「不早于本次 SOAP 采样 15s」时才允许覆盖,
        // 否则旧缓存(上一次 Stop 写的 STOPPED)会把刚读到的 PLAYING 盖掉 ——
        // 230 实测表现为「设备 relTime 与服务端 position 完全一致,state 却对不上」。
        // 无 updatedAt 的历史样本视为新鲜(向后兼容既有测试/外部注入)。
        const evtAt = typeof evt.updatedAt === "number" ? evt.updatedAt : null;
        const fresh = evtAt === null || evtAt >= (status.updatedAt ?? 0) - 15_000;
        if (fresh && evt.state) status.state = evt.state;
        // NOTE: position/duration 一律用 SOAP 实时值(status 已含)。GENA 事件在播放中
        // 不会持续上报 RelTime,evt.position 会停在上次 seek/切歌的旧值;用它覆盖 SOAP 的真实
        // 递增 position 会把前端进度每轮询周期打回旧值,表现为进度不前进。故此处不覆盖 position/duration。
        if (fresh && typeof evt.volume === "number") status.volume = evt.volume;
        if (fresh && typeof evt.muted === "boolean") status.muted = evt.muted;
        // 事件驱动下 position 是 GENA 推送时的采样,updatedAt(EventState)比 SOAP 轮询时刻更贴近。
        if (fresh && evtAt !== null && evtAt > 0) status.updatedAt = evtAt;
      }
      // 可听显示延迟:上一首还可听时,status 仍返回旧曲与可听进度(4.11.12)。
      // [2026-11-27] hold 期间必须连 state 一起按旧曲走:hold 的前提是旧曲还在响,
      //   而 status.state 来自已换代的新泵(曲末交接窗口是 IDLE)。只换进度不换 state
      //   ⇒ 客户端「暂停 + 旧曲进度」,进度停止外推后一次跳几秒。
      const hold = getQueueController()?.displayHoldState?.(deviceId);
      if (hold) {
        status.media = hold.media;
        if (typeof hold.position === "number") {
          status.position = hold.position;
          status.duration = hold.duration;
          status.state = "PLAYING";
        }
      }
      // 队列版本号(4.12.9):客户端据此判断队列是否真的变了,只有变了才拉 /queue。
      // 此前客户端每 2s 无条件整包重拉(4216 首的群组队列 404,654 B)。
      return c.json({ ...status, ...capabilitiesFor(parsed.kind, deviceId), queueRevision: getQueueController().queueRevision(deviceId), speed: getQueueController().getPlaybackSpeed(deviceId) });
    } catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  if (parsed.kind === "group") {
    try {
      const status = await getGroupStatus(parsed.id);
      // media 兜底(2026-11-26):泵侧镜像 current 为空时按组队列 currentIndex 补。
      // 只补 media,不动 state/position/duration —— 那三项由泵时间线权威给出。
      if (!(status as any).media?.songId) {
        const fb = mediaFromQueueCurrent(pm.getQueueSnapshot(peerId), status.duration, (status as any).songId);
        if (fb) (status as any).media = fb;
      }
      const evt = getEventManager().getEventState(getGroupLeaderDeviceId(parsed.id) || "");
      if (evt) {
        if (evt.state) status.state = evt.state;
        // NOTE: position/duration 一律用 SOAP 实时值(status 已含)。GENA 事件在播放中
        // 不会持续上报 RelTime,evt.position 会停在上次 seek/切歌的旧值;用它覆盖 SOAP 的真实
        // 递增 position 会把前端进度每轮询周期打回旧值,表现为进度不前进。故此处不覆盖 position/duration。
        if (typeof evt.volume === "number") status.volume = evt.volume;
        // MA 模式没有 native GENA（evt 恒空）；即便有值也不许盖掉 MA 的成员派生值。
        if (!isMaBackend() && typeof evt.muted === "boolean") status.muted = evt.muted;
        if (typeof evt.updatedAt === "number" && evt.updatedAt > 0) status.updatedAt = evt.updatedAt;
      }
      // 与 airplay/sendspin 同一套对外词表:组长设备可能回 PAUSED / IDLE,
      // 而客户端只认 PLAYING / PAUSED_PLAYBACK / STOPPED(peer.dart)。
      if (status.state === "PAUSED") status.state = "PAUSED_PLAYBACK";
      else if (status.state === "IDLE") status.state = "STOPPED";
      // 可听显示延迟(混合组/桥组:泵内容推完就 advance,设备还有缓冲)—— 显示按住旧曲(4.11.12)。
      // [2026-11-27] 同上:hold 生效(旧曲还可听)时对外 state 必须是 PLAYING,
      //   不能沿用新泵的 IDLE(已在上方被翻成 STOPPED)。见 ws/index.ts onState 同款注释。
      const hold = getQueueController()?.displayHoldState?.(parsed.id);
      if (hold) {
        (status as any).media = hold.media;
        if (typeof hold.position === "number") {
          status.position = hold.position;
          status.duration = hold.duration;
          status.state = "PLAYING";
        }
      }
      return c.json({ ...status, queueRevision: getQueueController().queueRevision(parsed.id), speed: getQueueController().getPlaybackSpeed(parsed.id) });
    } catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  if (parsed.kind === "airplay") {
    // 统一状态词表(与 dlna/sendspin/local 对齐):客户端 peer.dart 只认
    // PLAYING / PAUSED_PLAYBACK / TRANSITIONING;AirPlay 内部的 PAUSED / IDLE
    // 会让「已暂停」在 UI 上退化成「未在播」。翻译只在本 API 出口做(内部语义不变)。
    // MA 渲染器模式下本进程没有 RAOP 会话，会话表恒空 ⇒ 改读 MA player（A① 2026-12-10）：
    // 状态/进度来自 players/get + player_queues/get，音量静音来自 players/get 的
    // volume_level / volume_muted（出处见 ma/airplayPeerStatus.ts 文件头）。
    // 也正因为 MA 不走本进程的 sendspin 桥，下面那段「桥派生覆盖」必须整段跳过 ——
    // 否则 10s 窗口内的陈旧桥状态会把 MA 的真实进度覆盖掉。
    if (isMaBackend()) {
      const ma = await readMaAirPlayPeerStatus(parsed.id);
      const st: any = {
        state: ma.state,
        position: ma.position,
        duration: ma.duration,
        volume: ma.volume,
        muted: ma.muted,
        updatedAt: ma.updatedAt,
        trackUri: ma.trackUri,
        media: ma.media,
        ...(ma.songId ? { songId: ma.songId } : {}),
      };
      if (st.state === "PAUSED") st.state = "PAUSED_PLAYBACK";
      else if (st.state === "IDLE") st.state = "STOPPED";
      // 可听显示延迟(MA 路径同样适用:曲末交接窗口由 MF 的泵持有旧曲 tail)。
      const maHold = getQueueController()?.displayHoldState?.(parsed.id);
      if (maHold) {
        st.media = maHold.media;
        st.position = maHold.position;
        st.duration = maHold.duration;
        st.state = "PLAYING";
      }
      return c.json({
        ...st,
        ...capabilitiesFor(parsed.kind, parsed.id),
        queueRevision: getQueueController().queueRevision(parsed.id),
        speed: getQueueController().getPlaybackSpeed(parsed.id),
      });
    }
    const st: any = { ...getAirPlayPeerStatus(parsed.id) };
    // v5.1.6：原「桥派生状态 + 10s 缓存兜底」整块删除 —— 那个派生入口先判
    // !isMaBackend() return null，却只在本非 MA 分支被调用，两路互斥恒为 null，
    // 缓存永远写不进。MA 分支走上面的实时读。
    if (st.state === "PAUSED") st.state = "PAUSED_PLAYBACK";
    else if (st.state === "IDLE") st.state = "STOPPED";
    // 可听显示延迟(桥路径:新旧曲交叉窗口)—— 显示按住旧曲(4.11.12)。
    const hold = getQueueController()?.displayHoldState?.(parsed.id);
    // [2026-11-27] hold 生效时 state 一并改 PLAYING:桥路由在曲末换代瞬间给的是
    //   IDLE/STOPPED(新泵还没接上),而旧曲 tail 仍在响、进度也已换成旧曲。
    //   两者不一致客户端就会「显示暂停 + 进度冻住 → 恢复时跳几秒」。
    if (hold) {
      st.media = hold.media;
      st.position = hold.position;
      st.duration = hold.duration;
      st.state = "PLAYING";
    }
    return c.json({ ...st, ...capabilitiesFor(parsed.kind, parsed.id), queueRevision: getQueueController().queueRevision(parsed.id), speed: getQueueController().getPlaybackSpeed(parsed.id) });
  }
  // sendspin:进程内播放器的实时状态(Position/Duration 由推流引擎驱动)。
  if (parsed.kind === "sendspin") {
    try {
      const st = await getQueueController().getPlayerState(parsed.id);
      if (!st) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.renderer.invalidPeerId"), apiErrorStatus(BusinessErrorCode.NOT_FOUND));
      // 音量权威 = MA player 的 volume_level（[MA-Only 2026-12-10] 本进程已无
      // sendspin 会话，原 conn.volume 每连接 trim 口径随运行时删除）。
      // 离线(MA 未连 / 设备不在清单)回退持久库值 —— 已离线端也看得到上次音量,
      // 无行则 100/false(与「首次上线缺省 100」一致)。取值口径与 peer 列表回显同源。
      const vol = await getSendspinDeviceVolumeLive(parsed.id);
      // 可听显示延迟:上一首还可听时,媒体/进度保持旧曲(4.11.12)。
      const hold = getQueueController()?.displayHoldState?.(parsed.id);
      // [2026-11-27] hold 生效时 state 必须与进度同源:泵已换到新曲,曲末交接窗口
      //   playbackState 是 IDLE/BUFFERING,而此刻响的还是旧曲 tail、进度的也是旧曲。
      //   只换进度不换 state ⇒ 客户端「显示暂停 + 进度冻结」,等 hold 结束再一次性
      //   跳到真实位置(240 实测《淘汰》4:16 冻住 → 约 7 秒后 → 4:22)。
      const holding = !!hold && typeof hold.position === "number";
      return c.json({
        state: holding ? "PLAYING"
          : st.playbackState === PlaybackState.PLAYING ? "PLAYING"
          : st.playbackState === PlaybackState.PAUSED ? "PAUSED_PLAYBACK"
          : st.playbackState === PlaybackState.BUFFERING ? "BUFFERING"
          : "STOPPED",
        position: hold ? hold.position : st.position,
        duration: hold ? hold.duration : st.duration,
        updatedAt: st.updatedAt,
        // 队列版本号(4.12.9):客户端只在它变化时才拉 /queue 窗口。
        queueRevision: getQueueController().queueRevision(parsed.id),
        // 倍速(2026-11-14):各端下拉框回显用;权威在服务端注册表。
        speed: getQueueController().getPlaybackSpeed(parsed.id),
        volume: vol.volume,
        muted: vol.muted,
        ...capabilitiesFor(parsed.kind, parsed.id),
        // 当前曲:各端靠 media.songId 变化刷新歌词/封面,缺了切歌后还挂第一首。
        // 2026-11-26 兜底:群组播放时泵组名是 ug:<gid>,裸 clientId 查 currentMedia 恒空
        // ⇒ ESP32 的 songId/封面全丢;空时按宿主组队列 currentIndex 补(duration 校验)。
        media: hold ? hold.media
          : mediaFromQueueCurrent(sendspinMemberQueueSnap(peerId), st.duration, st.mediaSongId),
      });
    } catch (e: any) { return c.json(apiInternalError(e), 500); }
  }
  // local:队列快照(权威队列)+ 本机实例上报的传输状态(state / position / duration /
  // volume)。上报是**附加**字段:对端轮询时据此镜像进度条与播放按钮;无上报(该端
  // 旧版本 / 已离线)则只得队列,前端退回「未播放」——队列镜像与恢复不受影响。
  // 注意 updatedAt 保持队列行的值(客户端用它做恢复新鲜度竞速,不能被上报时间盖掉)。
  const localSnap = pm.getQueueSnapshot(peerId);
  if (!localSnap) return c.json({});
  // 本机队列没有 QueueController 版本号,updatedAt 就是「队列行最后一次变更」的时间,
  // 语义与投屏端的 queueRevision 一致(只用于比较,不当时钟)。
  const localRev = localSnap.updatedAt ?? 0;
  const rep = pm.getLocalStatusReport(peerId);
  if (!rep) return c.json({ ...localSnap, queueRevision: localRev });
  return c.json({
    ...localSnap,
    queueRevision: localRev,
    state: rep.state,
    position: rep.position,
    duration: rep.duration,
    ...(typeof rep.volume === "number" ? { volume: rep.volume } : {}),
    reportedAt: rep.reportedAt,
    // 对端靠 media.songId 变化刷新歌词/封面(与 dlna/sendspin 同构)。
    ...(rep.songId ? { media: { songId: rep.songId } } : {}),
  });
});

// ==================== 播放器群组 API ====================
// 一个组聚合多台设备(组持队列,播放时向成员投递同一首歌,
// 仿 MA Sync Group / Universal Group)。成员勾选提交全量 memberIds(PUT),
// 移动端随时加减走增量口(POST members)。成员 id 命名空间化:
// `sendspin:<clientId>` / `dlna:<deviceId>` / 裸 id(历史数据＝DLNA)。
// 组播放控制复用 peer API:peerId = "group:<groupId>"。
}
