// Sendspin ProtocolPlayer — 把每个 Sendspin 客户端(或客户端组)接入统一队列/传输
// 机制(UniversalPlayer + QueueController),与 DLNA 设备完全同构。音频由
// services/sendspin/server.ts 的 SendspinGroup 一次性解码→逐客户端编码→同一时间线
// 推流驱动;本文件把 ProtocolPlayer 契约映射到推流核心上。
//
// 双模式(2026-09-18 起,sendspin 运行时 fork 到专属子进程):
//  - **in-proc**(单测/子进程自身):直接调 playerCore(操作 server 内存对象);
//  - **fork**(生产主进程):命令经 supervisor RPC 转发到子进程;推流侧状态
//    (positionMs/current/音量)全部在子进程,主进程只发指令 + 收轮询。
// 与 DLNA 一样,报给上游的 mediaUri 复用 createCastSession 的 token 流地址(供
// PlayerController 检测曲目切换),真正音频走内部推流,不依赖设备回连拉流。
// castSession / QueueController / PlayerController 都是**主进程状态**,两种模式都留在本侧。
import { PlaybackState, type PlayerState, type ProtocolPlayer, type QueueItem } from "../player/types.js";
import { normalizePlayContext, type PlayContext, type PlayBridge, type PlayMediaOptions } from "../player/playContext.js";
import { createCastSession, getEffectiveBaseUrl } from "../dlna/control.js";
import { getPlaybackSpeed } from "../player/playbackSpeed.js";
import { getServer } from "./runtime.js";
import { isForkMode } from "./mode.js";
import {
  playCore,
  stopCore,
  pauseCore,
  resumePumpCore,
  seekCore,
  setVolumeCore,
  pollCore,
  pumpActiveCore,
  sendspinGroupName,
  ephemeralGroup,
  type SendspinGroupLike,
} from "./playerCore.js";
import { sendspinSupervisor } from "./supervisor.js";
import { getGroupManager, splitMemberId } from "../group/index.js";
import { createLogger } from "../../utils/logger.js";
import type { BridgeSocketSpec } from "./bridgeAttach.js";

// debug:协议层边界日志。sendspin 的 seek 有 in-proc / fork 两条实现、以及
// 用户组单发第三种入口,统一在这里打「目标秒数 + 模式 + 耗时」—— 拖动后无声时
// 先用这一行确认「指令有没有到达协议层」,再看下游 playerCore/streamEngine 的 [seek] 行。
const log = createLogger("Sendspin");

/** 该 sendspin client 此刻是否真的在线且就绪(见 ProtocolPlayer.isAvailable 注释)。
 *  双模式统一走 getSendspinFront():fork 是镜像代理,in-proc 是真 server。
 *  用「连接派生」判定(与 onlineSendspinMembers 同口径):client 不在列表 / ready=false
 *  即视为不在线 —— 此时 cast 会投进 ephemeral 组,没声音但状态显示"在播",最坏。 */
async function sendspinClientAvailable(clientId: string): Promise<boolean> {
  try {
    const { getSendspinFront } = await import("./index.js");
    const c = (getSendspinFront() as any)?.clients?.get(clientId) as any;
    return !!c && c.ready !== false;
  } catch {
    return false;
  }
}

/** 单个 sendspin 客户端抽象成一个 ProtocolPlayer。 */
export function createSendspinProtocolPlayer(clientId: string): ProtocolPlayer {
  if (isForkMode()) return createSendspinProxyPlayer(clientId);
  return createSendspinInprocPlayer(clientId);
}

// ==================== 用户组 player(多房间共享 pump) ====================
//
// 组内 sendspin 成员共用一个推流管线(`ug:<groupId>` 组＋单 pump 同一时间线),
// 与"每成员一个 pump"的扇出有本质区别 —— 后者不同步。
// 双模式:命令经 index.ts fork-aware helper(内部已分流),本文件不直接碰 server,
// 因此 in-proc/proxy 无需两套实现(与单设备 player 的双实现不同)。
// ⚠️ ./index.js 只许动态导入(禁环见 runtime.ts 注释);playerCore/group 静态可。

/** 组内 sendspin 在线成员(裸 clientId)。命名空间写法与裸写法都认作 sendspin。 */
async function onlineSendspinMembers(userGroupId: string): Promise<string[]> {
  const g = getGroupManager().get(userGroupId);
  if (!g) return [];
  const ids = g.memberIds
    .map(m => splitMemberId(m))
    .filter(s => s !== null && s.kind === "sendspin")
    .map(s => (s as { id: string }).id);
  if (ids.length === 0) return [];
  const { getSendspinFront } = await import("./index.js");
  const front = getSendspinFront();
  if (!front) return [];
  return ids.filter(id => {
    const c = front.clients.get(id) as any;
    return !!c && c.ready !== false;
  });
}

/** 用户组抽象成一个 ProtocolPlayer(仅覆盖组内 sendspin 成员;dlna 成员由组 player 另行扇出)。 */
export function createSendspinGroupPlayer(
  userGroupId: string,
  /** 活跃桥路由(纯 AirPlay 桥组用):冷启/续播时必须带给泵,否则空 sendspin
   *  成员会被判成「无在线成员」而拒绝起播(240 实测:暂停在曲末 → 点播放 500)。 */
  defaultBridge?: { sockets: BridgeSocketSpec[] },
): ProtocolPlayer {
  const playerId = `group:${userGroupId}`;
  const groupName = sendspinGroupName(userGroupId);
  return {
    playerId,
    async playMedia(item: QueueItem, baseUrlArg: string | PlayContext, startMsArg = 0, bridgeArg?: PlayBridge, optsArg?: PlayMediaOptions) {
      // 契约 v1/v2 归一(阶段 5.3)。
      const norm = normalizePlayContext(baseUrlArg, startMsArg, bridgeArg, optsArg);
      const { baseUrl, startMs, opts } = norm;
      const members = await onlineSendspinMembers(userGroupId);
      // 调用方没带桥规格时用构造期登记的活跃路由(续播路径没有 bridge 参数)。
      const bridge = (norm.bridge ?? defaultBridge) as { sockets: BridgeSocketSpec[] } | undefined;
      // v4.9.3 方向 A:纯 AirPlay 桥组(无直连 sendspin 成员)也起泵 —— 桥是唯一
      // 消费者;带 bridge 规格时空成员放行,不再抛「无在线 sendspin 成员」。
      if (members.length === 0 && !bridge) {
        throw new Error(`组 ${userGroupId} 无在线 sendspin 成员,无法播放`);
      }
      // castSession/token 是主进程状态(track_changed 检测用),必须本侧生成。
      const streamUrl = createCastSession(item.songId, playerId, baseUrl).streamUrl;
      const { sendspinGroupPlay, sendspinGroupTransport } = await import("./index.js");
      // ug 组懒创建缺省 volume=100:起播前先灌 GroupManager 持久值(空组/重启后一致)。
      try { await sendspinGroupTransport(groupName, "volume", getGroupManager().getVolume(userGroupId)); }
      catch { /* 回填失败不挡起播,status 仍回持久值 */ }
      // Phase 3:bridge 规格原样透传(index.ts fork/in-proc 双路都不丢弃)。
      // S1:下一首预取提示同样透传(泵在曲末 ≤5s 预解码下一首,见 streamEngine)。
      // 2026-11-04:主进程裁决出的可播行也一并透传,子进程泵据此跳过二次探测。
      // 倍速:组内一律按组倍速;单机桥(`__bridge_solo:<dev>`)由桥 player 显式传设备倍速
      // (它的组名不是设备 id,直接读注册表会恒取到 1x)。
      const playSpeed = typeof opts?.speed === "number" ? opts.speed : getPlaybackSpeed(userGroupId);
      await sendspinGroupPlay(groupName, members, item, startMs, bridge, opts?.nextSongId, opts?.resolvedRowId, playSpeed);
      schedulePlayingReport(playerId, item.duration ?? 0);
      return { mediaUri: streamUrl };
    },
    async stop() {
      // 改法1(组停统一语义):必须走 sendspinGroupStop(fork→groupStop op / in-proc→
      // stopGroupCore,双路都清桥)。原走 transport stop → 子进程 stopCore 是**单客户端
      // 停流语义,不清桥** ⇒ fork 下组桥 BridgeMember 停止后仍按 5-30s 退避无限重连
      // (post-stop reconnect leak,attempt 无上限)。in-proc 本就清桥,fork 对齐后两侧
      // 一致;顺序照旧(stopGroupCore 内 clearGroupBridges 先于 finishPlayback,勿调序)。
      const { sendspinGroupStop } = await import("./index.js");
      await sendspinGroupStop(groupName);
    },
    async pause() {
      const { sendspinGroupTransport } = await import("./index.js");
      await sendspinGroupTransport(groupName, "pause");
    },
    async resume() {
      const { sendspinGroupPumpActive, sendspinGroupTransport } = await import("./index.js");
      if (await sendspinGroupPumpActive(groupName).catch(() => false)) {
        await sendspinGroupTransport(groupName, "resume");
        return;
      }
      await coldStartResume(
        createSendspinGroupPlayer(userGroupId, defaultBridge),
        userGroupId,
        (msg) => log.warn(msg),
        defaultBridge,
      );
    },
    async seek(seconds: number) {
      const { sendspinGroupTransport } = await import("./index.js");
      const t0 = Date.now();
      log.debug(`[seek] group=${groupName} 目标=${seconds.toFixed(2)}s 模式=用户组单发 → 下发`);
      await sendspinGroupTransport(groupName, "seek", seconds);
      log.debug(`[seek] group=${groupName} 目标=${seconds.toFixed(2)}s 下发完成 ${Date.now() - t0}ms`);
    },
    async setVolume(vol: number) {
      const { sendspinGroupTransport } = await import("./index.js");
      // ug: 组音量先落 player_groups(无成员也持久);子进程侧 setVolumeCore 仍不写
      // sendspin_device_state(ug 不是设备行),两层各管各的。
      try { getGroupManager().setVolume(userGroupId, vol); } catch { /* 库失败不挡下发 */ }
      await sendspinGroupTransport(groupName, "volume", vol);
    },
    /** 组内至少有一个 sendspin 成员在线才可 cast(与 onlineSendspinMembers 同口径)。 */
    async isAvailable() {
      return (await onlineSendspinMembers(userGroupId).catch(() => [])).length > 0;
    },
    async pollState(): Promise<PlayerState> {
      const { sendspinGroupPoll } = await import("./index.js");
      // 与单设备 proxy 同款:探不到(pump 组缺席 / 子进程不可用)必须标记 unavailable,
      // 不能冒充 IDLE(理由见 createSendspinProxyPlayer.pollState 注释)。
      let unavailable = false;
      const st = await sendspinGroupPoll(groupName).catch(() => {
        unavailable = true;
        return { playing: false, paused: false, positionMs: 0, durationMs: 0, buffering: false };
      });
      return {
        playerId,
        playbackState: st.paused ? PlaybackState.PAUSED
          : st.playing ? ((st as any).buffering ? PlaybackState.BUFFERING : PlaybackState.PLAYING)
          : PlaybackState.IDLE,
        position: st.positionMs / 1000,
        ...(typeof (st as any).displayPositionMs === "number" ? { displayPosition: (st as any).displayPositionMs / 1000 } : {}),
        duration: st.durationMs / 1000,
        updatedAt: Date.now(),
        unavailable,
      };
    },
  };
}

// ==================== 共用主进程侧动作 ====================

/** 起播即推 media_changed(HA 卡片歌词/封面即时跟随,不必等 2s 轮询;
 *  对齐 DLNA castToDevice 的 media_changed + player_refresh)。
 *  经 QueueController 事件总线 → ws 转发(device_id=裸 clientId)。
 *  player/index 动态导入:避免 sendspin/protocolPlayer 在模块初始化期被
 *  静态拉入 player/index → sendspin 的模块环。 */
function emitMediaChanged(clientId: string, item: QueueItem): void {
  void import("../player/index.js").then(({ getQueueController }) => {
    try {
      getQueueController().emit("media_changed", clientId, {
        songId: item.songId,
        title: item.title,
        artist: item.artist,
        album: item.album,
        coverArt: item.coverArt,
      });
    } catch { /* 控制器未就绪时忽略 */ }
  }).catch(() => {});
}

/** 服务端权威起播即上报 PLAYING:sendspin 没有 GENA/秒级上报,PlaybackTracker 只能靠
 *  QueueController 每 5s 的轮询喂 PLAYING。曲目短于轮询间隔(如 3s 测试曲)时,唯一那次
 *  轮询常在自然结束后才到 → lastPlaying 从没置位 → 自然结束(auto-advance)永不触发,
 *  队列卡死(见 streamEngine.ts 头部注)。这里在起播瞬间 push 一次 PLAYING,让
 *  tracker 立即记下 lastPlaying(并关闭乐观窗口),之后 poll 到 IDLE 即确定性 advance。
 *  ⚠️ 必须异步(setTimeout 0)上报:playCurrent 在 `await player.playMedia(...)` 之后
 *  同步调用 resetTracker(清掉"上一首"的 lastPlaying 防误 advance)。若这里同步上报,
 *  刚置上的 lastPlaying 会被 resetTracker 清掉 → 自然结束的 IDLE 又无 lastPlaying →
 *  卡死(见 QueueController.playCurrent 注释)。setTimeout 回调是宏任务,必然晚于
 *  resetTracker(该同步调用所在的微任务),从而保住本首的 PLAYING。 */
function schedulePlayingReport(playerId: string, durationSec: number): void {
  setTimeout(() => {
    // player/index 一律动态导入(同 emitMediaChanged):protocolPlayer 现在是插件侧
    // 静态依赖,若在此静态拉入 player/index,会在 builtins → 插件 → protocolPlayer →
    // player/index → QueueController → source/online → builtins 处形成 ESM 初始化环。
    void import("../player/index.js").then(({ getPlayerController }) => {
      try {
        getPlayerController().reportState({
          playerId,
          playbackState: PlaybackState.PLAYING,
          position: 0,
          duration: durationSec,
          updatedAt: Date.now(),
        });
      } catch { /* 控制器未就绪时忽略 */ }
    }).catch(() => {});
  }, 0);
}

/** resume 的冷起播段(两种模式共用):无推流在跑 = 真正起播,从 QC 队列取当前曲
 *  → playMedia。原地恢复(暂停中)的判定与动作由各模式自己先做。 */
export async function coldStartResume(
  self: ProtocolPlayer,
  clientId: string,
  warn: (msg: string) => void,
  /** 桥路由:纯 AirPlay 桥组(无直连 sendspin 成员)续播时必须带,否则泵拒绝起播。 */
  bridge?: { sockets: BridgeSocketSpec[] },
): Promise<void> {
  // player/index 动态导入,理由同 schedulePlayingReport(避免插件侧静态依赖成环)。
  const { getQueueController } = await import("../player/index.js");
  const qc = getQueueController();
  const snap = qc.snapshot(clientId);
  const item = snap.currentIndex >= 0 ? snap.items[snap.currentIndex] : undefined;
  if (!item) {
    warn(`sendspin resume: ${clientId} 无当前曲(队列空或未选曲),忽略`);
    return;
  }
  // 只带 songId 的 item 需补全元数据(coverArt/mime 等),否则组状态缺字段。
  const fullItem = await qc.resolveItem(item);
  // 续播落点:暂停/看门狗转 stop 后 group.positionMs 仍保留(keepCurrent),
  // 必须从此位置续播,否则"暂停后点播放从头开始"(2026-09-30 真机)。
  // 位置由各模式 player 自己的 pollState 读回(组/单设备/in-proc 口径一致)。
  let startMs = 0;
  try {
    const st = await self.pollState();
    startMs = Math.max(0, Math.round((st.position ?? 0) * 1000));
  } catch { /* 读不到位置就用 0(从头),不挡起播 */ }
  if (startMs > 0) {
    log.debug(`[Sendspin] coldStartResume ${clientId} 从 ${startMs}ms 续播(暂停位置)`);
  }
  await self.playMedia(fullItem, getEffectiveBaseUrl(), startMs, bridge);
}

// ==================== in-proc 模式(单测/子进程自身) ====================

function createSendspinInprocPlayer(clientId: string): ProtocolPlayer {
  const playerId = `sendspin:${clientId}`;
  return {
    playerId,
    async playMedia(item: QueueItem, baseUrlArg: string | PlayContext, startMsArg = 0, _bridge?: PlayBridge, optsArg?: PlayMediaOptions) {
      // 契约 v1/v2 归一(阶段 5.3)。
      const { baseUrl, startMs, opts } = normalizePlayContext(baseUrlArg, startMsArg, _bridge, optsArg);
      const srv = getServer();
      if (!srv) throw new Error(`sendspin server not running: ${clientId}`);
      // mediaUri:token 流地址,仅供 track_changed 检测;音频走内部推流。
      const streamUrl = createCastSession(item.songId, clientId, baseUrl).streamUrl;
      // 当前曲元数据已在 playCore 写入组状态(status.media / queue currentMedia 据此上报)。
      emitMediaChanged(clientId, item);
      playCore(srv, clientId, item, (cid, songId, message) => {
        srv.log("warn", `sendspin play ${songId} failed(client=${cid}): ${message}`);
      }, startMs, undefined, undefined, opts?.nextSongId, opts?.resolvedRowId, getPlaybackSpeed(clientId));
      schedulePlayingReport(playerId, item.duration ?? 0);
      return { mediaUri: streamUrl };
    },
    async stop() {
      stopCore(getServer(), clientId);
    },
    async pause() {
      pauseCore(getServer(), clientId);
    },
    async resume() {
      const srv = getServer();
      if (!srv) return;
      // 已在推流(暂停中) → 原地恢复即可,不动流(不会重发 stream/start)。
      if (pumpActiveCore(srv, clientId)) {
        resumePumpCore(srv, clientId);
        return;
      }
      // 无推流在跑(冷起播 / 上次 stop 之后)=**真正的起播**。
      //
      // ⚠️ 这里曾只调 pump.resume()(空操作),后果是「点播放没声音」:
      //   POST /peers/:id/play → transport("play") → player.resume();
      //   而 resumePlayback() 见 q.isActive=true 直接早退(currentIndex 有效但从未起播),
      //   于是没有 playMedia、没有 stream/start、没有 pump → 全链路静默
      //   (2026-09-17 ESPHome 真机实测:服务端无 pushFrame、设备端停在 IDLE)。
      //   对照 DLNA:它的 resume() = playDevice()(重发 SetAVTransportURI)= 真起播,
      //   所以 DLNA 从未暴露这个缺口 —— sendspin 必须自己补上「冷起播走 playMedia」。
      await coldStartResume(
        createSendspinInprocPlayer(clientId),
        clientId,
        (msg) => srv.log("warn", msg),
      );
    },
    async seek(seconds: number) {
      log.debug(`[seek] client=${clientId} 目标=${seconds.toFixed(2)}s 模式=in-proc → seekCore`);
      seekCore(getServer(), clientId, seconds);
    },
    async setVolume(vol: number) {
      // 只写**组音量**(Sendspin 单设备组的权威音量标度;详见 setVolumeCore 注释)。
      setVolumeCore(getServer(), clientId, vol);
    },
    isAvailable() { return sendspinClientAvailable(clientId); },
    async pollState(): Promise<PlayerState> {
      const st = pollCore(getServer(), clientId);
      return {
        playerId,
        // 暂停态必须如实上报 PAUSED:否则 HA 卡片误以为在播 → 进度条按墙钟插值
        // (每轮 poll 前进一步又下一轮回弹),且暂停键常显"播放"。PlaybackTracker 已
        // 把 PAUSED 当瞬态(不计切歌),故不会触发 v1~v4 已修的自动切歌。
        playbackState: st.paused ? PlaybackState.PAUSED
          : st.playing ? ((st as any).buffering ? PlaybackState.BUFFERING : PlaybackState.PLAYING)
          : PlaybackState.IDLE,
        position: st.positionMs / 1000,
        ...(typeof (st as any).displayPositionMs === "number" ? { displayPosition: (st as any).displayPositionMs / 1000 } : {}),
        duration: st.durationMs / 1000,
        updatedAt: Date.now(),
      };
    },
  };
}

// ==================== fork 模式(生产主进程:命令 RPC → 子进程) ====================

function createSendspinProxyPlayer(clientId: string): ProtocolPlayer {
  const playerId = `sendspin:${clientId}`;
  const transport = (op: string, arg?: number) =>
    sendspinSupervisor.rpc("transport", { clientId, op, arg });
  return {
    playerId,
    async playMedia(item: QueueItem, baseUrlArg: string | PlayContext, startMsArg = 0, _bridge?: PlayBridge, optsArg?: PlayMediaOptions) {
      // 契约 v1/v2 归一(阶段 5.3)。
      const { baseUrl, startMs, opts } = normalizePlayContext(baseUrlArg, startMsArg, _bridge, optsArg);
      // castSession/token 是主进程状态(track_changed 检测用),必须留在本侧生成。
      const streamUrl = createCastSession(item.songId, clientId, baseUrl).streamUrl;
      emitMediaChanged(clientId, item);
      // P0（2026-12-01）：主进程查预取索引，命中就把「整曲已在内存」的回环地址随
      // playMedia 下发 —— 子进程据此跳过 resolvePlayableRow（240 实测 8.8s）。
      const prefetchUrl = await import("../source/prefetchCache.js")
        .then((m) => m.prefetchHit(item.songId))
        .catch(() => null);
      // 子进程做推流侧全部动作(收尾旧流 → 元数据 → 入组宣告 → 后台 pump);
      // RPC 只等同步段返回,解码/推流异步进行(与 in-proc 时序一致)。
      await sendspinSupervisor.rpc("playMedia", {
        clientId, item, streamUrl, seekPositionMs: startMs,
        ...(opts?.nextSongId ? { nextSongId: opts.nextSongId } : {}),
        // 2026-11-04 P2:主进程已裁决的源行透传子进程,避免 fork 侧二次完整探测。
        ...(opts?.resolvedRowId ? { preferRowId: opts.resolvedRowId } : {}),
        // 预取命中(整曲在内存)—— 子进程走内存回环,不再解析/回源。
        ...(prefetchUrl ? { prefetchUrl } : {}),
        // 倍速(2026-11-14):子进程据此给解码 af 追加 atempo,并把泵时间轴按输出流口径推进。
        ...(getPlaybackSpeed(clientId) !== 1 ? { speed: getPlaybackSpeed(clientId) } : {}),
      });
      schedulePlayingReport(playerId, item.duration ?? 0);
      return { mediaUri: streamUrl };
    },
    async stop() {
      await transport("stop");
    },
    async pause() {
      await transport("pause");
    },
    async resume() {
      // 已在推流(暂停中)→ 原地恢复;否则冷起播(队列在主进程,必须本侧取当前曲)。
      const active = await sendspinSupervisor.rpc<boolean>("pumpActive", { clientId }).catch(() => false);
      if (active) {
        await transport("resume");
        return;
      }
      await coldStartResume(
        createSendspinProxyPlayer(clientId),
        clientId,
        (msg) => log.warn(msg),
      );
    },
    async seek(seconds: number) {
      const t0 = Date.now();
      log.debug(`[seek] client=${clientId} 目标=${seconds.toFixed(2)}s 模式=fork → RPC transport`);
      try {
        await transport("seek", seconds);
      } catch (e: any) {
        // 子进程不在/重启窗口 → RPC 抛错。原实现直接冒泡给路由,日志里看不出根因。
        log.warn(`[seek] client=${clientId} 目标=${seconds.toFixed(2)}s RPC 失败 ${Date.now() - t0}ms: ${e?.message || e}`);
        throw e;
      }
      log.debug(`[seek] client=${clientId} 目标=${seconds.toFixed(2)}s RPC 返回 ${Date.now() - t0}ms`);
    },
    async setVolume(vol: number) {
      await transport("volume", vol);
    },
    isAvailable() { return sendspinClientAvailable(clientId); },
    async pollState(): Promise<PlayerState> {
      // ⚠️ 子进程不在(崩溃重启窗口 / RPC 25s 超时)时**必须**带 unavailable 标记,
      // 不能像旧实现那样 `.catch()` 成 {playing:false,positionMs:0} —— 那等于向
      // PlayerController 撒谎"设备报 IDLE",会凭空造出 PLAYING→IDLE 迁移 →
      // tracker 判自然结束 → 切歌;stalled 通道还会把它计成"连续卡死"→ 第 2 次放行切歌。
      // 真机后果:子进程心跳停摆的那 95s 里位置归零、曲目乱跳(2026-09-21 实测 3 次)。
      // 标记后由 QueueController 决定:不喂 tracker、不计数、等子进程回归后续播。
      let unavailable = false;
      const st = await sendspinSupervisor
        .rpc<{ playing: boolean; paused: boolean; positionMs: number; durationMs: number }>("poll", { clientId })
        .catch(() => {
          unavailable = true;
          return { playing: false, paused: false, positionMs: 0, durationMs: 0, buffering: false };
        });
      return {
        playerId,
        playbackState: st.paused ? PlaybackState.PAUSED
          : st.playing ? ((st as any).buffering ? PlaybackState.BUFFERING : PlaybackState.PLAYING)
          : PlaybackState.IDLE,
        position: st.positionMs / 1000,
        ...(typeof (st as any).displayPositionMs === "number" ? { displayPosition: (st as any).displayPositionMs / 1000 } : {}),
        duration: st.durationMs / 1000,
        updatedAt: Date.now(),
        unavailable,
      };
    },
  };
}
