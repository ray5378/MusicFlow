// 组协议 player:实现 ProtocolPlayer 接口,对组内在线成员扇出命令。
// 仿 MA Universal Group(全部成员并发播同一 URL,无漂移校正):
//   - 成员按 kind 分流:dlna/airplay 逐成员 cast(各设备自拉流);sendspin 子集走**一个**
//     共享 pump(ug:<groupId> 组＋单时间线,多房间同步,见 sendspin/playerCore)。
//     混编组各播各的,roughly 同时起播,不做跨协议采样级对齐(MA 桥接语义同)。
//   - playMedia/stop/pause/resume/seek/setVolume → dlna/airplay 扇出 ＋ sendspin 组单发
//   - pollState → leader 派生(leader 可能是 sendspin/airplay 成员)
//   - 成员离线自动跳过;成员增删实时读取 GroupManager,无需重新注册
import { getGroupManager, splitMemberId } from "./index.js";
import { createDlnaProtocolPlayer, getDevice, getDeviceStatus, isDeviceAvailable, getEffectiveBaseUrl } from "../dlna/control.js";
import { getPlaybackSpeed } from "../player/playbackSpeed.js";
import { getBridgeLeadMs } from "../airplay/bridgeSession.js";
import { BRIDGE_SECONDARY_FAILURE_GUARD_MS } from "../airplay/rates.js";
import { createAirPlayPlayerForDevice } from "../airplay/protocolPlayer.js";
import { getAirPlayStatus, isAirPlayDeviceDisabled, isAirplayBridgeEnabled, isBridgeOwned, hasActiveSession, bridgePrepareDevice, bridgeStopDevice, bridgeManualDevice, selectAirPlayBridgeProtocol, bridgePcmFormatForDevice } from "../airplay/control.js";
import { bridgeSocketPath } from "../airplay/bridgeChannel.js";
import { shouldEvictDeadBridgeMember } from "../airplay/bridgeSource.js";
import { dataPlaneRehandshakeConfigFromEnv, nextDataPlaneRehandshake, type DataPlaneRehandshakeState } from "../airplay/dataPlaneLiveness.js";
import { isReceiverTakeoverError } from "../airplay/takeover.js";
import { raopProbeDevice, probeAirplayAlive, retryBridgePrepareWithProbe, isBridgeHandshakeDeviceError } from "../airplay/raopProbe.js";
import { getSetting } from "../settings.js";
import { TIMING_CAPABILITY_SETTING_PREFIX } from "../airplay/ipcProtocol.js";
import { fragileJoinDelayMsFromEnv, shouldStaggerFragileJoin } from "./fragileJoin.js";
import { getAirPlayDevice, rescanAirPlayDevices } from "../airplay/discovery.js";
import { airplayLinkAvailability } from "../airplay/bridgeHealth.js";
import type { BridgeSocketSpec } from "../sendspin/bridgeAttach.js";
import { bridgeNowPlayingFromItem, type BridgeMetadataPayload } from "../airplay/metadata.js";
import { getSendspinFront, sendspinGroupBridgeSync } from "../sendspin/index.js";
import { sendspinGroupName } from "../sendspin/playerCore.js";
import { PlaybackState, type PlayerState, type ProtocolPlayer, type QueueItem } from "../player/types.js";
import { normalizePlayContext, type PlayContext, type PlayBridge, type PlayMediaOptions } from "../player/playContext.js";
import { createLogger } from "../../utils/logger.js";
import { isMaBackend } from "../ma/config.js";
import { getMaDeviceSync } from "../ma/runtime.js";
import { createMaProtocolPlayer, type MaPlaybackSource } from "../ma/player.js";
import { createAirPlaySession } from "../airplay/session.js";
import { randomBytes } from "node:crypto";
import { toDecisecond } from "../../utils/progressPrecision.js";

// ---- Phase 3/5:活跃桥路由(§5.1 路由快照 + §5.5 owner token)----
// groupId → 已成功 bridgePrepare 的设备/token(流内不切路由;seek 重建不重 prepare,
// 自然切歌/新 playMedia 重建路由)。模块级:跨 player 实例共享,流内成员变化
// (bridgeJoinMember/bridgeLeaveMember)与 airplay 子进程重启(rebuildBridgeRoutes)都要读它。
const activeBridgeRoutes = new Map<string, BridgeSocketSpec[]>();

/** deviceId → 最近一次桥建立失败原因（D7：仅该台失败，状态可读、不回落直连）。
 *  成功建立即清除；仅作观测面，播放决策一律以 activeBridgeRoutes 为准。 */
const bridgeUnavailable = new Map<string, { at: number; reason: string }>();

/** 查询某台设备最近一次桥建立失败原因（未失败 = undefined）。 */
export function getBridgeUnavailableReason(deviceId: string): { at: number; reason: string } | undefined {
  return bridgeUnavailable.get(deviceId);
}

// ---- 组「源侧未就绪」闸门(2026-11-29 240 事故) ----
// QueueController.playCurrent 进入即置 pending、cast 成功返回/失败即清。用途:
//   ① 对外状态:取源期间组必须报 BUFFERING(pos=0),不能沿用上一首的 IDLE
//      (旧行为会让 PlaybackTracker 把这 15s 当成"卡死",进而重投/拆桥);
//   ② 桥 prepare 分类:cap 在源就绪前过期属于非设备原因,不判 D7。
// 纯内存、无依赖:group/protocolPlayer 与 QueueController 都可静态引用(不成环)。
const groupSourcePending = new Map<string, number>();

/** 标记组是否正在取源。pending=true 记开始时刻(供 sourceWaitMs 日志)。 */
export function noteGroupSourcePending(groupId: string, pending: boolean): void {
  if (pending) groupSourcePending.set(groupId, Date.now());
  else groupSourcePending.delete(groupId);
}

export function isGroupSourcePending(groupId: string): boolean {
  return groupSourcePending.has(groupId);
}

/** 组当前曲目的桥 Now Playing(文本/时长/封面绝对 URL),供 bridgePrepare 下发。
 *  playMedia 起播直接传 `item`(此时快照的 currentIndex 可能被 DisplayHold 按在
 *  旧曲上);播中加入/重建/resume 等无 item 的路径才回落到组队列快照。失败返回
 *  undefined —— 元数据缺失绝不能阻断建桥。 */
async function groupBridgeNowPlaying(
  groupId: string,
  item?: QueueItem,
  baseUrl?: string,
): Promise<BridgeMetadataPayload | undefined> {
  let it: QueueItem | undefined = item;
  if (!it) {
    try {
      const { getQueueController } = await import("../player/index.js");
      const snap = getQueueController().snapshot(`group:${groupId}`);
      if (snap && snap.currentIndex >= 0) it = snap.items[snap.currentIndex];
    } catch {
      return undefined;
    }
  }
  return bridgeNowPlayingFromItem(it, baseUrl ?? getEffectiveBaseUrl());
}

/** 生成新的桥会话 token(§5.5 owner token;与 playMedia 路径同一格式)。 */
const newBridgeToken = (): string => randomBytes(12).toString("hex");

/** 单台桥准备的硬顶(ms):冷建 / 暖复用。
 *  离线设备的 `bridgePrepare` 内会先让位同 host DLNA(STOP SOAP)再走 RTSP,
 *  任一步都可能等到网络超时;实测一台离线设备独占约 9s,把整组取源拖后。
 *  正常设备冷建 <1s、暖复用 <300ms,这里只是异常兜底,不参与正常时序。
 *
 *  2026-11-29 240 事故后统一放宽到 8~10s,且**超时不再一律判 D7**:
 *  那次 warm-reuse prepare 在 airplay 子进程里是**立刻返回**的(日志 53.265 打印后
 *  无任何等待),5s 的 cap 却在 17.7s 才触发 —— 主进程事件循环被取源拖住,计时器
 *  整体后移,桥本身是好的。超时被当成"设备失败"→ 拆掉正在用的暖会话 → 整曲静音。
 *  现在超时只算「非设备原因」:不判 D7、不进负缓存,源就绪后重 prepare 一次。 */
const BRIDGE_PREPARE_COLD_CAP_MS = 10_000;
const BRIDGE_PREPARE_WARM_CAP_MS = 8_000;
/** [2026-12-04] 30s → 10min：曲目间隔通常 3~5min，30s 负缓存每首都会过期，
 *  离线成员于是每首都要重新吃一遍握手超时（240 实测单次 4.3~7.4s，切曲空洞 6s）。 */
const BRIDGE_PREPARE_NEGATIVE_TTL_MS = 10 * 60_000;
/** 距上次 mDNS/会话活动超过该值 = 可疑成员：起播前先做 500ms 轻探活，
 *  不再让死设备吃满 10s 冷建预算。 */
const BRIDGE_PREPARE_SUSPECT_STALE_MS = 60_000;
const BRIDGE_PREPARE_FAST_PROBE_MS = 500;
/** 无失败史的「久未活动」成员：用默认 1.2s，避免空闲网络设备 500ms 内来不及应答被误杀。 */
const BRIDGE_PREPARE_STALE_PROBE_MS = 1_200;
/** 有失败史的成员后续冷建上限：即使轻探活误判可达，也不再把起播拖过 4s。 */
const BRIDGE_PREPARE_SUSPECT_COLD_CAP_MS = 4_000;
/** 连续失败达到该次数 → 临时摘组/冷却，只保留每曲 500ms 轻探活等待恢复。 */
const BRIDGE_PREPARE_QUARANTINE_FAILS = 3;
/** 设备类失败后的 TEARDOWN 探测上限(原默认 6s,离线设备会白等到超时)。 */
const BRIDGE_PREPARE_PROBE_CAP_MS = 1_500;
/** cap 计时器"被拖后"的容差(ms):setTimeout 到点回调里 Date.now() 已晚于 cap 超过
 *  这个值 ⇒ 主进程事件循环被别的活(取源/解码/DB)占住,不是桥慢。仅用于日志与分类。 */
const BRIDGE_PREPARE_TIMER_LAG_TOLERANCE_MS = 1_500;

/** Promise 硬顶:超时 reject(调用方按失败处理)。定时器 unref,不阻止进程退出。 */
function capPromise<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`bridge-prepare-timeout(${label}, ${ms}ms)`)), ms);
    timer.unref?.();
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

/** 该组当前是否走桥接路由(§5.2 流内成员变化的路由判定依据)。 */
export function isBridgeRouteActive(groupId: string): boolean {
  return (activeBridgeRoutes.get(groupId)?.length ?? 0) > 0;
}

/** [2026-12-04] 关停用:列出当前桥路由上的会话(deviceId + token,按 token 去重)。
 *  退出前由 gracefulShutdown 逐个 `bridgeStop` 等设备回 TEARDOWN,而不是只发不等。 */
export function listActiveBridgeTeardownTargets(): Array<{ deviceId: string; token: string }> {
  const out: Array<{ deviceId: string; token: string }> = [];
  const seen = new Set<string>();
  for (const route of activeBridgeRoutes.values()) {
    for (const sp of route) {
      if (!sp.token || seen.has(sp.token)) continue;
      seen.add(sp.token);
      out.push({ deviceId: sp.deviceId, token: sp.token });
    }
  }
  return out;
}

/** 该 AirPlay 设备当前挂在哪个**群组**的桥路由上(没有 → null)。
 *
 *  用途:成员级 `/v1/peers/airplay:<dev>/status` 的状态派生。桥播放时音频来自
 *  群组泵(`ug:<gid>`),主进程 AirPlay 会话表里没有这台设备的会话 —— 只能按
 *  路由反查组名再从泵取状态(单机桥另有 soloBridgeRoutes,由 airplay 侧先查)。 */
export function groupIdOfBridgeMember(deviceId: string): string | null {
  for (const [gid, route] of activeBridgeRoutes) {
    if (route.some((r) => r.deviceId === deviceId)) return gid;
  }
  return null;
}

/** 播中加入一台 AirPlay 到桥路由(§5.2:「bridgePrepare + 从 pump ring 回填,
 *  不 rejoinMembersAirplay」)。桥路由未激活时返回 false(调用方回落 legacy join)。
 *  抛错 = bridgePrepare 失败(调用方按 MAJ-07 降级:回落 solo cast)。 */
export async function bridgeJoinMember(
  groupId: string,
  deviceId: string,
  /** 无既有路由时是否允许新建(设备上线补桥专用:调用方已确认组在播)。
   *  默认 false = 保持旧契约(只自愈「已有桥会话但登记缺失」,绝不给空闲组挂孤儿桥)。 */
  allowRouteInit = false,
  /** [2026-12-04] 恢复期抑制初始音量(设备上线补桥/数据面重建):避免 RECORD 后
   *  立刻 SET_PARAMETER volume 把刚恢复的会话再次打掉。 */
  opts?: { suppressInitialVolume?: boolean },
): Promise<boolean> {
  let route = activeBridgeRoutes.get(groupId);
  let createdRoute = false;
  // 自愈(2026-10-27):容器重启后 resume-active 恢复的桥可能没有路由登记
  // (PUT delays 实测 isBridgeRouteActive=false ⇒ 重建不触发 ⇒ 补偿改值失效)。
  // 路由缺失不再一票否决:现场初始化空路由走完整 join —— 子进程 prepare 自带
  // 「拆同 deviceId 旧会话」,泵 sync 自动停旧句柄起新句柄并回填,链路自洽。
  if (!route) {
    if (!isAirplayBridgeEnabled()) return false;
    // 只自愈「设备确实有桥会话在跑」的情形(登记缺失的恢复桥/泄漏桥);
    // 组未在播或设备无桥时保持旧契约 false —— 否则会给空闲组挂一座孤儿桥。
    // allowRouteInit(设备上线补桥,2026-11-12):容器重启后本曲起播时该设备还没被 mDNS
    // 发现 ⇒ 整条流没有路由;设备上线后必须能新建一条,否则只能等下一首 playMedia。
    if (!allowRouteInit && !isBridgeOwned(deviceId)) return false;
    route = [];
    activeBridgeRoutes.set(groupId, route);
    createdRoute = true;
  }
  if (!isAirplayBridgeEnabled()) return false;
  if (route.some((r) => r.deviceId === deviceId)) return true; // 已在路由内,幂等
  const token = newBridgeToken();
  bridgeSocketPath(deviceId, token); // <100B 断言(与 playMedia 路径同源)
  // 协议**逐成员**选(AP1 设备 raop / 已配对 AP2 设备 ap2-realtime),不是组级:
  // 同一组里 AP1 与 AP2 成员各按自己的协议出声(选择点唯一 = control.ts)。
  const protocol = selectAirPlayBridgeProtocol(deviceId);
  try {
    // v4.18.12:必须带组音量 —— 缺省时子进程回落到设备库里的陈旧音量,
    // 任何一次重连(看门狗/子进程重启)都会把用户调好的音量打回旧值。
    await bridgePrepareDevice(deviceId, token, protocol, groupId, {
      initialVolume: getGroupManager().getVolume(groupId),
      // P2 F06:播中加入的设备同样要拿到当前曲目 Now Playing。
      metadata: await groupBridgeNowPlaying(groupId),
      suppressInitialVolume: opts?.suppressInitialVolume === true,
      // [2026-12-04] 恢复期补桥:等组泵首帧再握手(RECORD 紧贴首包)。
      deferHandshakeUntilFirstAudio: opts?.suppressInitialVolume === true,
    });
  } catch (e) {
    // 新建的空路由必须回收:否则 activeBridgeRoutes.has(gid) 恒真,resume 的
    // ensureBridgeRouteOnResume 会误判「路由还在」而永不重建。
    if (createdRoute && route.length === 0) activeBridgeRoutes.delete(groupId);
    throw e;
  }
  const spec: BridgeSocketSpec = { deviceId, socketPath: bridgeSocketPath(deviceId, token), token, protocol, pcmFormat: bridgePcmFormatForDevice(deviceId, protocol) };
  route.push(spec);
  const groupName = sendspinGroupName(groupId);
  const r = await import("../sendspin/index.js");
  // 改法(洞 D2):泵侧 sync 失败必须**回滚本次加入**。
  // 否则路由里会留下「主进程已 prepare、泵侧不知道」的半挂桥 —— 调用方按 MAJ-07 回落
  // solo cast,设备既被桥占用又走 solo cast;而且因为登记还在,60s 对账
  // (reconcileBridgeRoutesOnce 以「路由登记」为事实源)永远认为它合法、不会兜底摘除
  // (与 D1 同一失效面:设备被 owner=bridge 永久占用,只能重启)。
  // 语义:回滚后仍把原始错误抛给调用方(它据此降级 solo cast)。
  let sync: Awaited<ReturnType<typeof r.sendspinGroupBridgeSync>>;
  try {
    sync = await r.sendspinGroupBridgeSync(groupName, [...route]);
  } catch (e) {
    const idx = route.findIndex((x) => x.deviceId === deviceId && x.token === token);
    if (idx >= 0) route.splice(idx, 1);
    if (createdRoute && route.length === 0) activeBridgeRoutes.delete(groupId); // 同上:空路由不保留
    // 摘会话失败(子进程没跑/已断)不回滚错误语义,交对账兜底,保持 best-effort。
    await bridgeStopDevice(token, deviceId).catch(() => { /* ignore */ });
    log.warn(
      `[group][bridge] ${groupId}: 播中加入失败(泵侧 sync 异常)→ 已回滚 device=${deviceId}: ${(e as Error)?.message || e}`,
    );
    throw e;
  }
  log.info(`[group][bridge] ${groupId}: 播中加入 device=${deviceId} sync=${sync.synced} backfill=${sync.backfilled} frames`);
  return true;
}

/** 播中摘除一台 AirPlay(§5.2:「bridgeStop(device);设备回到可 cast 状态」)。
 *  幂等:不在路由内返回 false。 */
export async function bridgeLeaveMember(groupId: string, deviceId: string): Promise<boolean> {
  const route = activeBridgeRoutes.get(groupId);
  if (!route) return false;
  const idx = route.findIndex((r) => r.deviceId === deviceId);
  if (idx < 0) return false;
  const [removed] = route.splice(idx, 1);
  const groupName = sendspinGroupName(groupId);
  const r = await import("../sendspin/index.js");
  // 改法3(洞 C):泵侧摘句柄**未确认**(sync 抛错 / fork 下 supervisor 未运行静默
  // no-op → confirmed=false)时**推迟 bridgeStopDevice** —— 否则句柄没摘成、sock 先
  // unlink,BridgeMember 顶着死路径无限退避重连(单侧孤儿)。推迟后设备被桥多占用
  // ≤2 个对账周期(60s 对账兜底摘除),远好于永久孤儿。
  const sync = await r.sendspinGroupBridgeSync(groupName, [...route]).catch(() => null);
  if (sync?.confirmed) {
    await bridgeStopDevice(removed.token, deviceId);
    log.info(`[group][bridge] ${groupId}: 播中摘除 device=${deviceId}(设备回到可 cast 状态)`);
  } else {
    log.warn(`[group][bridge] ${groupId}: 泵侧摘句柄未确认(${sync ? "confirmed=false" : "sync 异常"}),推迟 bridgeStop 交对账兜底 device=${deviceId} token=${removed.token}`);
  }
  return true;
}

/** [P1-09] 原生 cast 抢占桥设备(对齐 MA「native 优先」):
 *  ① 取消 P1-08 的 5s/30s 重入 —— 否则刚被用户手册 cast 的设备会被自动抢回桥;
 *  ② 命中组路由 ⇒ `bridgeLeaveMember`(摘泵句柄 + bridgeStop + 清 owner);
 *  ③ 未命中(单机桥/路由已摘)⇒ 返回 false,由调用方用 owner token 兜底 bridgeStop。
 *  返回 true = 已走组路由路径(仍可能因泵侧未确认而推迟 bridgeStop,调用方需复查 owner)。 */
export async function releaseBridgeForNativeCast(deviceId: string): Promise<boolean> {
  cancelBridgeReentry(deviceId);
  let groupId: string | null = null;
  for (const [gid, route] of activeBridgeRoutes) {
    if (route.some((r) => r.deviceId === deviceId)) { groupId = gid; break; }
  }
  if (groupId === null) return false;
  const left = await bridgeLeaveMember(groupId, deviceId).catch((e) => {
    log.warn(`[group][bridge] ${groupId}: native 抢占摘桥异常 device=${deviceId}: ${(e as Error)?.message || e}`);
    return false;
  });
  bridgeUnavailable.set(deviceId, { at: Date.now(), reason: "native-takeover" });
  log.info(`[group][bridge] ${groupId}: 原生 cast 抢占 → 摘桥 device=${deviceId} left=${left}`);
  return left;
}

/** airplay 子进程重启后的桥路由重建(§5.2「airplay 子进程崩溃」行):
 *  逐设备用**原 token** 重发 bridgePrepare(同 socketPath ⇒ 泵侧 BridgeMember
 *  退避重连即接上,BOUNDARY{rehost} 新 generation 自动产生)。幂等、全 best-effort。 */
/** 只重建某一台设备的桥路由（子进程崩溃重启后调用；不碰组里其他设备）。 */
export async function rebuildBridgeRouteForDevice(deviceId: string): Promise<boolean> {
  const groupId = groupIdOfBridgeMember(deviceId);
  if (!groupId) return false;
  await bridgeLeaveMember(groupId, deviceId).catch(() => false);
  // [2026-12-04] 数据面重建属于恢复期:不重推初始音量(见 bridgeRecovery.ts)。
  return bridgeJoinMember(groupId, deviceId, false, { suppressInitialVolume: true });
}

export async function rebuildBridgeRoutes(onlyGroupId?: string): Promise<number> {
  let ok = 0;
  for (const [groupId, route] of activeBridgeRoutes) {
    // 只重建指定组:改「按组延迟补偿」时用,避免顺带把别的组的桥也断一下。
    if (onlyGroupId && groupId !== onlyGroupId) continue;
    // P2 F06:子进程重启重建发生在曲中 —— 必须把当前曲目元数据一并补回,
    // 否则设备 Now Playing 停在旧曲/空白。
    const nowPlaying = await groupBridgeNowPlaying(groupId);
    for (const spec of route) {
      try {
        await bridgePrepareDevice(spec.deviceId, spec.token, spec.protocol, groupId, {
          initialVolume: getGroupManager().getVolume(groupId),
          metadata: nowPlaying,
        });
        ok++;
      } catch (e) {
        log.warn(`[group][bridge] ${groupId}: 子进程重启重建失败 device=${spec.deviceId}: ${(e as Error)?.message || e}`);
      }
    }
  }
  if (activeBridgeRoutes.size > 0 && !onlyGroupId) {
    log.info(`[group][bridge] 子进程重启重建: ${ok}/${[...activeBridgeRoutes.values()].reduce((n, r) => n + r.length, 0)} 座桥已重锚定`);
  } else if (onlyGroupId) {
    log.info(`[group][bridge] ${onlyGroupId}: 延迟补偿变更 → 重建 ${ok} 座桥重锚定`);
  }
  return ok;
}

/** 运行期降级(Phase 6b · T04):某座 **AP2** 桥的链路断了(`ev=link-loss` /
 *  连续发送错误达 `AP2_SEND_ERROR_LIMIT` / RTSP 被对端拆除)。
 *
 *  动作(顺序固定):
 *   ① 定位登记该 token 的组(路由登记 = 主进程侧事实源);
 *   ② `bridgeLeaveMember` 摘泵句柄 + `bridgeStopDevice` 拆会话 + **清 owner=bridge**
 *     (确认不到时兜底直调 bridgeStopDevice,绝不让设备被桥永久占用);
 *   ③ 该设备**本流**回落 solo cast(`createAirPlayProtocolPlayer.playMedia(当前曲)`)。
 *
 *  ⚠️ **绝不在会话内切协议**:中途换协议 = 中途换锚点(RTP 映射/对齐器全作废),
 *  同组其它成员会当场错位。要换协议只能「摘桥 → 重建 → 新锚点」,即本函数做的事。
 *  ⚠️ 幂等:token 已不在任何路由里 ⇒ 返回 false(重复上报无害)。
 */
export async function degradeBridgeMember(deviceId: string, token: string, reason: string): Promise<boolean> {
  let groupId: string | null = null;
  for (const [gid, route] of activeBridgeRoutes) {
    if (route.some((r) => r.deviceId === deviceId && r.token === token)) {
      groupId = gid;
      break;
    }
  }
  if (groupId === null) return false;
  const left = await bridgeLeaveMember(groupId, deviceId).catch((e) => {
    log.warn(`[group][bridge] ${groupId}: 降级摘桥异常(继续兜底) device=${deviceId}: ${(e as Error)?.message || e}`);
    return false;
  });
  if (!left) {
    // 摘桥未确认(泵侧未回执/同步抛错):直接拆会话清 owner,宁可让设备回可 cast 状态。
    await bridgeStopDevice(token, deviceId).catch(() => { /* ignore */ });
  }
  // D7：桥降级**不回落 solo cast**——清干净桥/owner 后，本设备标记为「本曲不可用」，
  // 下一首起播重新走桥（prepare 成功即自动恢复）。
  bridgeUnavailable.set(deviceId, { at: Date.now(), reason: `bridge-degraded: ${reason}` });
  log.warn(`[group][bridge] ${groupId}: 链路断 → 摘桥 device=${deviceId} reason=${reason}(D7:本曲不播放,下曲重新建桥)`);
  // [P1-08] 瞬断不再整曲静默:5s/30s 两拍重入(复用上线补桥路径);
  // 被接管(让位)不重入 —— 绝不抢回其他发送者的设备。
  cancelBridgeReentry(deviceId);
  if (isSecondaryFailureAfterRejoin(bridgeRejoinedAtMs.get(deviceId), Date.now())) {
    // [2026-12-04 对齐 MA] 重入成功 30s 内又降级 ⇒ 不是瞬断,本曲不再重入
    // (MA `_last_rejoin` 守卫:刚放回去又放弃,leave out 等下次播放)。
    log.warn(`[group][bridge] ${groupId}: 重入后 30s 内二次故障 ⇒ 本曲不再重入 device=${deviceId} reason=${reason}(对齐 MA BRIDGE_TRANSPORT_RECOVERY_GUARD_SECONDS)`);
  } else if (shouldScheduleBridgeReentry(reason)) {
    scheduleBridgeReentry(deviceId, groupId, 0);
  } else {
    log.info(`[group][bridge] ${groupId}: 让位模式不重入 device=${deviceId} reason=${reason}`);
  }
  return true;
}

/** AP2 降级看门狗周期(ms):远小于 60s 对账周期 —— 链路断是**出声中断**,
 *  等一个对账周期用户听到的就是「突然没了」。 */
export const BRIDGE_DEGRADE_POLL_MS = 5_000;

/** [P1-08] link-loss 后本曲重入延迟(对齐 MA 的 5s/30s 两拍):两次都失败即本曲放弃,
 *  下曲 prepare 自动恢复。 */
export const BRIDGE_REENTRY_DELAYS_MS = [5_000, 30_000] as const;

/** 纯函数:第 attempt(0 起)次重入延迟;越界 ⇒ null(放弃本曲)。 */
export function nextBridgeReentryDelayMs(attempt: number): number | null {
  return attempt >= 0 && attempt < BRIDGE_REENTRY_DELAYS_MS.length
    ? BRIDGE_REENTRY_DELAYS_MS[attempt]!
    : null;
}

/** 纯函数:该降级原因是否允许本曲重入。
 *  ① 被接管(P1-07)`receiver-taken-over:*` 必须让位,绝不重入抢回;
 *  ② [2026-12-04 对齐 MA] `bridge-gave-up:*` = 恢复后 30s 内二次故障,本曲放弃,
 *     下曲 prepare 重建(MA 对同一设备 leave out,不立即 re-join)。 */
export function shouldScheduleBridgeReentry(reason: string): boolean {
  if (reason.startsWith("receiver-taken-over")) return false;
  if (reason.startsWith("bridge-gave-up")) return false;
  return true;
}

/** 本曲重入定时器(每设备至多一个;新曲/离线/重入成功/让位都会取消)。 */
const bridgeReentryTimers = new Map<string, { timer: NodeJS.Timeout; groupId: string; attempt: number }>();

/** 取消某设备已排程的本曲重入(幂等)。 */
export function cancelBridgeReentry(deviceId: string): void {
  const t = bridgeReentryTimers.get(deviceId);
  if (!t) return;
  clearTimeout(t.timer);
  bridgeReentryTimers.delete(deviceId);
}

function scheduleBridgeReentry(deviceId: string, groupId: string, attempt: number): void {
  cancelBridgeReentry(deviceId);
  const delay = nextBridgeReentryDelayMs(attempt);
  if (delay === null) {
    log.warn(`[group][bridge] ${groupId}: link-loss 重入用尽(${BRIDGE_REENTRY_DELAYS_MS.length} 次)device=${deviceId} → 本曲放弃,下曲重建`);
    return;
  }
  const timer = setTimeout(() => {
    bridgeReentryTimers.delete(deviceId);
    void attemptBridgeReentry(deviceId, groupId, attempt);
  }, delay);
  timer.unref?.();
  bridgeReentryTimers.set(deviceId, { timer, groupId, attempt });
  log.info(`[group][bridge] ${groupId}: link-loss 重入已排程 device=${deviceId} in ${delay}ms (${attempt + 1}/${BRIDGE_REENTRY_DELAYS_MS.length})`);
}

/** 到点重入:复用 mDNS 上线补桥路径(`notifyAirplayDeviceOnline` 自带
 *  「组在播/未暂停/成员校验」);补成则清 bridgeUnavailable,否则排下一次。 */
async function attemptBridgeReentry(deviceId: string, groupId: string, attempt: number): Promise<void> {
  // 已被新曲 prepare 清标记 / 已被其他路径重新挂回 ⇒ 无事可做。
  if (bridgeUnavailable.get(deviceId) === undefined) return;
  if (activeBridgeRoutes.get(groupId)?.some((r) => r.deviceId === deviceId)) return;
  let n = 0;
  try {
    n = await notifyAirplayDeviceOnline(deviceId);
  } catch (e) {
    log.warn(`[group][bridge] ${groupId}: link-loss 重入补桥失败 device=${deviceId}: ${(e as Error)?.message || e}`);
  }
  if (n > 0) {
    bridgeUnavailable.delete(deviceId);
    // [2026-12-04 对齐 MA] 记住重入成功时刻:30s 内再降级就不再重入(本曲放弃)。
    bridgeRejoinedAtMs.set(deviceId, Date.now());
    log.info(`[group][bridge] ${groupId}: link-loss 重入成功 device=${deviceId}(本曲剩余部分恢复出声)`);
    return;
  }
  scheduleBridgeReentry(deviceId, groupId, attempt + 1);
}

let bridgeDegradeTimer: NodeJS.Timeout | null = null;

/** 幂等启动 AP2 降级看门狗(与桥路由对账同源:由 `startBridgeRouteReconciler` 一并拉起)。 */
export function startBridgeDegradeWatchdog(intervalMs = BRIDGE_DEGRADE_POLL_MS): void {
  if (bridgeDegradeTimer !== null) return;
  bridgeDegradeTimer = setInterval(() => { void checkBridgeDegradedOnce(); }, intervalMs);
  bridgeDegradeTimer.unref?.();
}

export function stopBridgeDegradeWatchdog(): void {
  if (bridgeDegradeTimer !== null) {
    clearInterval(bridgeDegradeTimer);
    bridgeDegradeTimer = null;
  }
}

/** [P1-05 死成员淘汰] 泵侧桥句柄连续非 live 超时 / permanent-loss ⇒ 摘桥并标记本曲不可用。
 *  与 `degradeBridgeMember` 的区别:那是 airplay 侧链路断(会话知道自己死了);
 *  这里处理泵侧视角的「设备已死但没有任何一侧主动收尾」(socket 半开/设备断电无
 *  byebye/句柄僵死),旧行为只会 5s/30s 无限重连、组里永远留一个静默成员。
 *  标记走 `bridgeUnavailable`(与 D7 同语义):本曲不再重建,下一曲 prepare 成功即自动恢复。 */
export async function evictDeadBridgeMember(deviceId: string, reason: string): Promise<boolean> {
  const groupId = groupIdOfBridgeMember(deviceId);
  if (groupId === null) return false;
  cancelBridgeReentry(deviceId); // [P1-08] 死成员不走 link-loss 重入
  const left = await bridgeLeaveMember(groupId, deviceId).catch((e) => {
    log.warn(`[group][bridge] ${groupId}: 死成员摘桥异常 device=${deviceId}: ${(e as Error)?.message || e}`);
    return false;
  });
  if (!left) return false;
  bridgeUnavailable.set(deviceId, { at: Date.now(), reason: `bridge-dead: ${reason}` });
  log.warn(`[group][bridge] ${groupId}: 死成员淘汰 device=${deviceId} reason=${reason}(本曲不播放,下曲重新建桥)`);
  return true;
}

/** 单轮检查:泵侧桥事实源(`sendspinBridgeStatus`)里连续非 live / permanent-loss
 *  的成员逐个淘汰。best-effort(fork 未运行 ⇒ 空数组 ⇒ 无动作)。 */
export async function checkPumpDeadMembersOnce(): Promise<number> {
  if (activeBridgeRoutes.size === 0) return 0;
  type Row = { group: string; deviceId: string; state: string | null; downMs?: number | null; permanentLoss?: boolean };
  let rows: Row[] = [];
  try {
    const { sendspinBridgeStatus } = await import("../sendspin/index.js");
    rows = await sendspinBridgeStatus();
  } catch {
    return 0; // sendspin 子进程重启中:下一轮再看
  }
  const byKey = new Map(rows.map((r) => [`${r.group}/${r.deviceId}`, r]));
  let n = 0;
  for (const [groupId, route] of [...activeBridgeRoutes]) {
    const gname = sendspinGroupName(groupId);
    for (const spec of [...route]) {
      const row = byKey.get(`${gname}/${spec.deviceId}`);
      if (!row) continue; // 泵侧已无句柄:交给 60s 路由对账
      if (!shouldEvictDeadBridgeMember(row)) continue;
      const reason = row.permanentLoss === true
        ? "permanent-loss(socket 文件消失)"
        : `down ${Math.round((row.downMs ?? 0) / 1000)}s (state=${row.state})`;
      if (await evictDeadBridgeMember(spec.deviceId, reason)) n++;
    }
  }
  if (n > 0) log.warn(`[group][bridge] 死成员淘汰本轮 ${n} 台`);
  return n;
}

/** deviceId → 最近一次本曲重入成功时刻(ms)。[2026-12-04 对齐 MA] 重入成功后
 *  30s 内再次降级 ⇒ 不再重入(MA `_last_rejoin` 守卫:刚放回去又放弃 = 非瞬断)。 */
const bridgeRejoinedAtMs = new Map<string, number>();

/** 纯函数:是否命中「重入成功后 30s 内二次故障」守卫。 */
export function isSecondaryFailureAfterRejoin(
  lastRejoinedAtMs: number | undefined,
  nowMs: number,
): boolean {
  return typeof lastRejoinedAtMs === "number"
    && lastRejoinedAtMs > 0
    && nowMs - lastRejoinedAtMs < BRIDGE_SECONDARY_FAILURE_GUARD_MS;
}

/** 数据面重握手判定所需的最小行(来自 airplaySupervisor 的 bridgeStatus 快照)。 */
interface DataPlaneBridgeRow {
  deviceId: string;
  reconnecting?: boolean;
  paused?: boolean;
  degraded?: boolean;
  yielded?: boolean;
  gaveUpTransport?: boolean;
  dataPlaneSendErrors30s?: number;
}

/** deviceId → 连续不可达状态(模块级:跨 5s 看门狗轮次累计)。 */
const dataPlaneRehandshakeStates = new Map<string, DataPlaneRehandshakeState>();

/** [2026-12-04] 数据面持续不可达 ⇒ 对该成员做一次**整条桥路由重建**
 *  (bridgeLeave + bridgeJoin,等价人工把设备移出/加回组:全新 SETUP/RECORD +
 *  泵回填;不碰组队列与其他成员)。判定走纯状态机 `nextDataPlaneRehandshake`:
 *  持续 ≥sustainMs 才动手、冷却 120s、同一连续不可达最多 2 次、恢复即复位。
 *  env `MF_AIRPLAY_DATAPLANE_REHANDSHAKE=0` 可整体关闭。best-effort。 */
export async function checkDataPlaneRehandshakeOnce(rows: readonly DataPlaneBridgeRow[]): Promise<number> {
  const cfg = dataPlaneRehandshakeConfigFromEnv();
  const inRoute = new Set<string>();
  for (const route of activeBridgeRoutes.values()) for (const sp of route) inRoute.add(sp.deviceId);
  // 已离开桥路由的成员:清掉累计状态,避免陈旧上限挡住下一曲。
  for (const id of [...dataPlaneRehandshakeStates.keys()]) {
    if (!inRoute.has(id)) dataPlaneRehandshakeStates.delete(id);
  }
  if (!cfg.enabled) { dataPlaneRehandshakeStates.clear(); return 0; }

  let n = 0;
  const now = Date.now();
  for (const r of rows) {
    if (!r?.deviceId || !inRoute.has(r.deviceId)) continue;
    if (r.reconnecting || r.paused || r.degraded || r.yielded || r.gaveUpTransport) continue;
    const prev = dataPlaneRehandshakeStates.get(r.deviceId)
      ?? { downSinceMs: 0, attempts: 0, lastAtMs: 0, gaveUp: false };
    const { state, action } = nextDataPlaneRehandshake({
      ...prev,
      ...cfg,
      sendErrors30s: r.dataPlaneSendErrors30s ?? 0,
      nowMs: now,
    });
    dataPlaneRehandshakeStates.set(r.deviceId, state);
    if (action === "rebuild") {
      const downSec = Math.round((now - state.downSinceMs) / 1000);
      log.warn(`[group][bridge] 数据面持续不可达 ${downSec}s device=${r.deviceId} sendErr30s=${r.dataPlaneSendErrors30s ?? 0} ⇒ 强制重握手(第 ${state.attempts}/${cfg.maxAttempts} 次)`);
      const ok = await rebuildBridgeRouteForDevice(r.deviceId).catch((e) => {
        log.warn(`[group][bridge] 数据面重握手失败 device=${r.deviceId}: ${(e as Error)?.message || e}`);
        return false;
      });
      if (ok) n++;
    } else if (action === "giveup") {
      log.warn(`[group][bridge] 数据面重握手已达上限(${cfg.maxAttempts}) device=${r.deviceId} ⇒ 停止重试,等设备端口恢复/下一曲重建`);
    }
  }
  return n;
}

/** 单轮降级检查:① airplay 侧 link-loss(`degraded=true`);② 泵侧死成员(P1-05)。
 *  全程 best-effort(任一侧子进程没跑 ⇒ 该部分无动作)。 */
export async function checkBridgeDegradedOnce(): Promise<number> {
  let n = 0;
  let dpRows: DataPlaneBridgeRow[] = [];
  if (activeBridgeRoutes.size > 0) {
    try {
      const { airplaySupervisor } = await import("../airplay/supervisor.js");
      if (airplaySupervisor.isRunning()) {
        type Row = { deviceId: string; token: string; degraded?: boolean; linkLoss?: string | null; yielded?: boolean; yieldReason?: string | null; gaveUpTransport?: boolean; transportGiveUpReason?: string | null; reconnecting?: boolean; paused?: boolean; dataPlaneSendErrors30s?: number };
        let rows: Row[] = [];
        try {
          rows = await airplaySupervisor.rpc<Row[]>("bridgeStatus");
        } catch {
          rows = []; // 子进程重启中:下一轮再看
        }
        // [2026-12-04] 隔离模式(默认唯一架构)下无参 bridgeStatus 会路由到 `_legacy`,
        // 而分组桥会话都在**各设备 host**里 ⇒ 全局查询恒空,数据面重握手永远看不到错误。
        // 这里按路由内 deviceId 逐个查(带 deviceId 才会路由到对应 host)。
        const routeDevices = new Set<string>();
        for (const route of activeBridgeRoutes.values()) for (const sp of route) routeDevices.add(sp.deviceId);
        const perDevice: Row[] = [];
        await Promise.all([...routeDevices].map(async (devId) => {
          try {
            const rs = await airplaySupervisor.rpc<Row[]>("bridgeStatus", { deviceId: devId });
            for (const r of rs) if (r?.deviceId) perDevice.push(r);
          } catch { /* 单设备 host 重启中:跳过本轮 */ }
        }));
        dpRows = perDevice;
        for (const r of rows) {
          // [P1-07] 子进程已判定「被接管」⇒ 让位:摘桥 + 标记本曲不可用,不等 degraded。
          if (r?.yielded) {
            if (await degradeBridgeMember(r.deviceId, r.token, `receiver-taken-over:${r.yieldReason ?? ""}`)) n++;
            continue;
          }
          // [2026-12-04 对齐 MA] 恢复后 30s 内二次故障 ⇒ 摘桥且本曲不重入(下曲重建)。
          if (r?.gaveUpTransport) {
            if (await degradeBridgeMember(r.deviceId, r.token, `bridge-gave-up: ${r.transportGiveUpReason ?? "secondary-failure"}`)) n++;
            continue;
          }
          if (!r?.degraded) continue;
          if (await degradeBridgeMember(r.deviceId, r.token, r.linkLoss ?? "ap2-link-loss")) n++;
        }
      }
    } catch { /* 降级链失败不挡死成员淘汰 */ }
  }
  n += await checkPumpDeadMembersOnce();
  // [2026-12-04] 数据面持续不可达 ⇒ 整路由重握手(见 dataPlaneLiveness.ts 顶部注释)。
  n += await checkDataPlaneRehandshakeOnce(dpRows);
  return n;
}

/** 设备离线(mDNS byebye,§5.2):立刻从全部活跃桥路由摘除(不等重连),
 *  逐组 bridgeSync 摘泵句柄 + bridgeStop 清会话/owner;设备重新上线按「加入」处理。 */
export async function notifyAirplayDeviceOffline(deviceId: string): Promise<number> {
  cancelBridgeReentry(deviceId); // [P1-08] 离线即撤掉本曲重入;上线后由 mDNS alive 补桥
  let n = 0;
  for (const [groupId, route] of [...activeBridgeRoutes]) {
    if (!route.some((r) => r.deviceId === deviceId)) continue;
    try {
      if (await bridgeLeaveMember(groupId, deviceId)) n++;
    } catch (e) {
      log.warn(`[group][bridge] ${groupId}: 离线摘除失败 device=${deviceId}: ${(e as Error)?.message || e}`);
    }
  }
  if (n > 0) log.info(`[group][bridge] 设备离线: device=${deviceId} 已从 ${n} 个组桥路由摘除(标 offline,重连按加入处理)`);
  return n;
}

/** 设备上线(mDNS alive,§5.2「重新上线按加入处理」):把该设备补挂到**正在播放**的
 *  组桥路由 —— 与 `notifyAirplayDeviceOffline` 对称。
 *
 *  背景(2026-11-12 240 实测):容器重启后 mDNS 尚未回填,持久化设备行的 lastSeen 还是
 *  上一进程的旧值(实测 8.5h)→ playMedia 的 `getOnlineAirplayIdsTolerant` 判离线 ⇒ 整条
 *  流一座桥都没有 ⇒ AirPlay 成员**整首静默**;设备约 20s 后才被 mDNS 发现,而旧实现只处理
 *  byebye,没有任何「上线补桥」路径,只能等下一首 playMedia 才出声(现场:第一首不出声、
 *  第二首才响)。
 *
 *  幂等:已在路由内直接跳过;队列未激活(空闲组)不挂孤儿桥;泵暂停中不补(新建桥句柄
 *  没有 HEARTBEAT pause 标志),交给 resume 的 ensureBridgeRouteOnResume。
 *  @returns 补挂成功的组数(诊断用)。 */
export async function notifyAirplayDeviceOnline(deviceId: string): Promise<number> {
  if (!isAirplayBridgeEnabled() || !deviceId) return 0;
  if (isAirPlayDeviceDisabled(deviceId)) return 0;
  const { getQueueController } = await import("../player/index.js");
  let n = 0;
  for (const g of getGroupManager().list()) {
    if (!splitGroupMembers(g.id).airplay.includes(deviceId)) continue;
    if (activeBridgeRoutes.get(g.id)?.some((r) => r.deviceId === deviceId)) {
      // 已在路由内 —— 但可能是设备离线时建出来的"空壳"会话（connected 却从未锚定）。
      // 240 实测 2026-11-20 09:37：空壳会被后续每次换代 warm-reuse，同 token 复用 8 小时、
      // 全程 0 条 bridge first packet、设备整首静音。设备上线正是重建它的时机
      // （§5.2「重新上线按加入处理」）。非空壳时子进程直接返回 false，幂等。
      const rebuilt = await import("../airplay/control.js")
        .then((m) => m.bridgeReanchorDevice(deviceId))
        .catch(() => false);
      if (rebuilt) {
        n++;
        log.info(`[group][bridge] ${g.id}: 设备上线检出空壳桥会话 device=${deviceId} → 已重建 RTSP`);
      }
      continue;
    }
    let active = false;
    let index = -1;
    try {
      const q = getQueueController().snapshot(g.id);
      active = !!q?.isActive;
      index = q?.currentIndex ?? -1;
    } catch { /* 队列未装配:按未在播处理 */ }
    if (!active || index < 0) continue; // 空闲组:绝不挂孤儿桥
    const st = await import("../sendspin/index.js")
      .then((m) => m.sendspinGroupPoll(sendspinGroupName(g.id)))
      .catch(() => null);
    if (st?.paused) continue; // 暂停中:交给 resume 补建
    try {
      if (await bridgeJoinMember(g.id, deviceId, true, { suppressInitialVolume: true })) {
        n++;
        log.info(`[group][bridge] ${g.id}: 设备上线补桥 device=${deviceId}(本曲剩余部分恢复出声)`);
      }
    } catch (e) {
      // 独立通知条件 D(2026-12-02):在播组内补桥失败立即计一次链路失败 ——
      // 设备网络层在线但 AirPlay 服务端口关闭时,这是最早、最确定的信号。
      airplayLinkAvailability.note(deviceId, false);
      log.warn(`[group][bridge] ${g.id}: 上线补桥失败 device=${deviceId}: ${(e as Error)?.message || e}`);
    }
  }
  if (n > 0) log.info(`[group][bridge] 设备上线: device=${deviceId} 已补挂 ${n} 个组桥路由`);
  return n;
}

/** 组内成员按 kind 拆分(裸 id)。dlna 含历史裸写法(仅旧组,新提交已禁)。 */
export function splitGroupMembers(groupId: string): { dlna: string[]; airplay: string[]; spin: string[] } {
  const g = getGroupManager().get(groupId);
  const dlna: string[] = [];
  const airplay: string[] = [];
  const spin: string[] = [];
  if (!g) return { dlna, airplay, spin };
  for (const m of g.memberIds) {
    const s = splitMemberId(m);
    if (!s) continue;
    if (s.kind === "sendspin") spin.push(s.id);
    else if (s.kind === "airplay") airplay.push(s.id);
    else dlna.push(s.id);
  }
  return { dlna, airplay, spin };
}

/** 组内在线 sendspin 成员(裸 clientId):front clients ready 判定,不在线即跳过。 */
export function getOnlineSendspinIds(groupId: string): string[] {
  const { spin } = splitGroupMembers(groupId);
  if (spin.length === 0) return [];
  const front = getSendspinFront();
  if (!front) return [];
  return spin.filter(id => {
    const c = front.clients.get(id) as any;
    return !!c && c.ready !== false;
  });
}

/** 组内在线 airplay 成员(裸 deviceId):设备未禁用且 status.available 判定。
 *  available 来自设备档案 + 发现态(与 /v1/airplay 同源),会话不存在时回档案值。 */
export function getOnlineAirplayIds(groupId: string): string[] {
  return splitGroupMembers(groupId).airplay
    .filter(id => !isAirPlayDeviceDisabled(id) && getAirPlayStatus(id).available);
}

/** F1 容错窗上限:stale 超过此时长 = 真离线(起播剔除,不拖慢)。 */
export const AIRPLAY_STALE_TOLERANT_MS = 10 * 60 * 1000;

/** F1(2026-10-28):组 airplay 成员在线判定(stale 容错版,playMedia 起播专用)。
 *  背景(240 实证):MUZO/HiVi 类接收端空闲期停止应答 mDNS,90s staleness
 *  (discovery 读时判定)会把刚离手几分钟的设备错标 offline → getOnlineAirplayIds
 *  剔除 → prepareBridgeRoute 静默返回 null(群组 play 11ms 完成、零桥日志)。
 *  - 组含 airplay 成员但 strict 判定全部离线 ⇒ 先快速刷新一次(rescanAirPlayDevices(300))再判;
 *  - 仍不可用但 lastSeen < AIRPLAY_STALE_TOLERANT_MS ⇒ 容错按在线进桥
 *    (桥 prepare 的握手预算兜底,失败按 MAJ-07 逐设备回落 solo);
 *  - F4:桥 owner(isBridgeOwned)或有活跃投屏会话的设备豁免 staleness(会话在播 = 在线事实);
 *  - lastSeen ≥ 10min(真离线,如长期下线成员)⇒ 照旧剔除,不拖慢起播。 */
export async function getOnlineAirplayIdsTolerant(groupId: string): Promise<string[]> {
  const ids = splitGroupMembers(groupId).airplay;
  if (ids.length === 0) return [];
  const strictOnline = (): string[] =>
    ids.filter((id) => !isAirPlayDeviceDisabled(id) && getAirPlayStatus(id).available);
  let online = strictOnline();
  if (online.length === 0) {
    // 全部 strict 离线:快速刷新一次(≤300ms 窗),给「空闲静默但仍在网」的设备一次应答机会。
    await rescanAirPlayDevices(300);
    online = strictOnline();
  }
  const now = Date.now();
  // 2026-11-28 240 实测:HiVi 空闲 2h20m 后停止应答 mDNS(lastSeen 超窗)被剔除,
  // 整场 5 首静默。对「有缓存 host」的超窗成员并行做一次只读 OPTIONS(1.2s),
  // 应答即纳入;探测失败仍按原逻辑剔除,不拖慢起播。
  const probeTargets = ids.filter((id) => {
    if (online.includes(id)) return false;
    if (isAirPlayDeviceDisabled(id)) return false;
    if (isBridgeOwned(id) || hasActiveSession(id)) return false;
    const dev = getAirPlayDevice(id);
    return !!dev && !!dev.host && !!dev.port && now - dev.lastSeen >= AIRPLAY_STALE_TOLERANT_MS;
  });
  const probedAlive = new Set<string>();
  if (probeTargets.length > 0) {
    const { probeAirplayAlive } = await import("../airplay/raopProbe.js");
    const results = await Promise.all(probeTargets.map(async (id) => [id, await probeAirplayAlive(id)] as const));
    for (const [id, ok] of results) {
      if (ok) probedAlive.add(id);
    }
    log.info(`[group][route] stale 探活 ${probeTargets.length} 台: ${results.map(([id, ok]) => `${id}=${ok ? "alive" : "dead"}`).join(" ")}`);
  }
  return ids.filter((id) => {
    if (online.includes(id)) return true;
    if (isAirPlayDeviceDisabled(id)) return false;
    if (isBridgeOwned(id) || hasActiveSession(id)) return true; // F4 豁免
    if (probedAlive.has(id)) return true;
    const dev = getAirPlayDevice(id);
    if (!dev) return false;
    return now - dev.lastSeen < AIRPLAY_STALE_TOLERANT_MS;
  });
}

/** 组是否有任一在线成员(dlna / airplay / sendspin 任一)。QC 结束抑制/看门狗悬挂判定用。 */
export function hasOnlineMember(groupId: string): boolean {
  // MA 模式：在线判定以 MA 设备快照为准（本进程没有 sendspin 客户端连接；
  // 否则纯 Sendspin 组会被看门狗误判「全部离线」而中断挂起）。
  if (isMaBackend()) {
    const group = getGroupManager().get(groupId);
    if (!group) return false;
    const devices = getMaDeviceSync()?.currentDevices ?? [];
    return group.memberIds.some((member) => {
      const ref = splitMemberId(member);
      if (!ref || (ref.kind !== "airplay" && ref.kind !== "sendspin")) return false;
      return devices.some((d) => d.kind === ref.kind && d.deviceId === ref.id && d.available);
    });
  }
  if (getOnlineMemberIds(groupId).length > 0) return true;
  if (getOnlineAirplayIds(groupId).length > 0) return true;
  return getOnlineSendspinIds(groupId).length > 0;
}

/** 组 leader(固定顺序首个在线成员,跨 kind;对照 MA _select_sync_leader)。
 *  返回 kind＋裸 id;组无在线成员返回 undefined。 */
export function getGroupLeader(groupId: string): { kind: "dlna" | "sendspin" | "airplay"; id: string } | undefined {
  const g = getGroupManager().get(groupId);
  if (!g) return undefined;
  const spinOnline = new Set(getOnlineSendspinIds(groupId));
  const apOnline = new Set(getOnlineAirplayIds(groupId));
  for (const m of g.memberIds) {
    const s = splitMemberId(m);
    if (!s) continue;
    if (s.kind === "sendspin") {
      if (spinOnline.has(s.id)) return { kind: "sendspin", id: s.id };
    } else if (s.kind === "airplay") {
      if (apOnline.has(s.id)) return { kind: "airplay", id: s.id };
    } else if (isDeviceAvailable(s.id)) {
      return { kind: "dlna", id: s.id };
    }
  }
  return undefined;
}

/** 组当前在线的成员 deviceId 列表(按成员顺序)。
 *  用"实时可达性"(isDeviceAvailable,由最近一次 SOAP 成败决定)而非发现缓存里的
 *  available(10 分钟无 SSDP 才翻转)——否则断电/断网一分钟内看门狗完全无法感知成员离线。
 *  ⚠️ 仅 DLNA 成员(裸 deviceId,历史兼容);sendspin 在线成员走 getOnlineSendspinIds,
 *  任一在线判定走 hasOnlineMember。 */
const log = createLogger("group");
// [2026-12-04] 脆弱成员错峰挂桥(见 group/fragileJoin.ts)。
const GROUP_BOOT_AT_MS = Date.now();
const FRAGILE_JOIN_DELAY_MS = fragileJoinDelayMsFromEnv();
function isFragileJoinDevice(deviceId: string): boolean {
  return shouldStaggerFragileJoin(
    getSetting(TIMING_CAPABILITY_SETTING_PREFIX + deviceId, ""),
    Date.now() - GROUP_BOOT_AT_MS,
  );
}
export function getOnlineMemberIds(groupId: string): string[] {
  const g = getGroupManager().get(groupId);
  if (!g) return [];
  return g.memberIds
    .map(m => splitMemberId(m))
    .filter(s => s !== null && s.kind === "dlna")
    .map(s => (s as { id: string }).id)
    .filter(d => isDeviceAvailable(d));
}

/** 组的状态派生 leader = 固定顺序第一个在线成员(对照 MA _select_sync_leader)。
 *  保留 DLNA 专用口径(裸 deviceId,事件叠加层用);跨 kind 判定走 getGroupLeader。 */
export function getGroupLeaderDeviceId(groupId: string): string | undefined {
  return getOnlineMemberIds(groupId)[0];
}

/** v4.9.3(§互斥豁免):该桥会话是否仍归属一个「活」的用户组(组存在且设备仍是成员)。
 *  活(含 bridgePrepare 进行中窗口,此时 activeBridgeRoutes 尚未登记)⇒ 同 host
 *  DLNA 互斥豁免(接管语义);组已解散/设备已移出 ⇒ 孤儿桥会话,允许互斥回收。 */
export function isGroupBridgeSessionAttached(groupId: string, deviceId: string): boolean {
  const g = getGroupManager().get(groupId);
  if (!g) return false;
  return g.memberIds.includes(`airplay:${deviceId}`);
}

/** MA 模式下的群组播放器：MusicFlow 管组定义，MA 的 sync_group 执行同步播放。
 *
 *  - 组/成员/音量的实际下发由 `ma/groups.ts` 做差异同步（这里每次操作现确保一次）；
 *  - 出流按 leader kind 现选（混合组 Sendspin 优先，见文档 §2.3）；
 *  - `selectMaGroupLeader` / source 模块用动态导入：避免 sendspin 子进程初始化链
 *    被 settings/DB/online 模块拉进来（TDZ，见 2026-12-07 T3 事故）。
 */
function createMaGroupPlayer(groupId: string): ProtocolPlayer {
  const ensureTarget = async (): Promise<string> => {
    const { ensureMaGroupPlayer } = await import("../ma/groups.js");
    return ensureMaGroupPlayer(groupId);
  };

  const source: MaPlaybackSource = {
    mint: async (item, baseUrl) => {
      const { selectMaGroupLeader, resolveMaGroupMembers } = await import("../ma/groups.js");
      // 快照里成员短暂 available=false（重连/心跳抖动）时仍要能起流：此时退回
      // 「组内第一个可识别的成员」而不是抛错 —— 否则一次成员状态抖动就会让
      // 组换曲失败、整组停下（用户要求：成员状态变化不得改变组）。
      const leader = selectMaGroupLeader(groupId) ?? resolveMaGroupMembers(groupId)[0];
      if (!leader) throw new Error(`组内没有在线的 MA 成员: ${groupId}`);
      if (leader.kind === "airplay") {
        return createAirPlaySession(item.songId, leader.deviceId, baseUrl).streamUrl;
      }
      // [2026-12-08 切歌空档根因] 预取字节已在内存时直接复用，绝不再回源整曲重下。
      // 证据：240 双容器采样，ef20b767 曲末预热 ms=5（prefetchHit 首次即命中），
      // 但旧 mint 走 fetchRowBytes 对 WebDAV 行 fetch 整曲 → cast 起点到 MA 收到命令 2822ms。
      // 出流侧（rest/index.ts::resolveTranscodeInput）早已查 prefetchHit，
      // 唯独 MA 适配层 mint 漏网 —— 同一 songId 内存里两份字节，cast 用了新下的那份。
      // miss 才回退原路径；回环 URL 无需 passthrough 参数（MA shim 标记由 playMedia/decorateUri 补）。
      // ⚠️ 用 prefetchToken + 传入的 baseUrl 自行拼 URL，绝不用 prefetchHit()：
      // prefetchHit 返回的是 loopbackBase()=http://127.0.0.1:<port>，那是给**本容器** ffmpeg
      // 用的；MA 是独立容器，127.0.0.1 指向它自己 ⇒ 拉不到 membuf。baseUrl 是 MF 对外地址。
      const { prefetchToken } = await import("../source/prefetchCache.js");
      const prefetchedToken = prefetchToken(item.songId);
      if (prefetchedToken) return `${baseUrl.replace(/\/+$/, "")}/rest/membuf/${prefetchedToken}`;
      const [{ resolvePlayableRow, fetchRowBytes }, { registerMemStream }] = await Promise.all([
        import("../source/resolveAudio.js"),
        import("../source/bufferedFetch.js"),
      ]);
      const resolved = await resolvePlayableRow(item.songId);
      if (!resolved.row) throw new Error(`无可用音源: ${item.songId} (${resolved.reason})`);
      const bytes = await fetchRowBytes(resolved.row);
      if (!bytes || bytes.length === 0) throw new Error(`读取音源失败: ${item.songId}`);
      const token = registerMemStream(bytes, item.mime || "audio/flac", { songId: item.songId });
      if (!token) throw new Error("membuf 注册失败（内存条数/容量已满）");
      return `${baseUrl.replace(/\/+$/, "")}/rest/membuf/${token}`;
    },
    query: async (): Promise<Record<string, string>> => {
      const { selectMaGroupLeader } = await import("../ma/groups.js");
      return selectMaGroupLeader(groupId)?.kind === "sendspin"
        ? {
            musicflow_sendspin_bit_depth: "16",
            musicflow_sendspin_sample_rate: "48000",
            musicflow_sendspin_channels: "2",
          }
        : {};
    },
  };

  return createMaProtocolPlayer("sendspin", "", source, {
    playerId: `group:${groupId}`,
    resolveTarget: ensureTarget,
    groupVolume: true,
  });
}

export function createGroupProtocolPlayer(groupId: string): ProtocolPlayer {
  if (isMaBackend()) return createMaGroupPlayer(groupId);
  const playerId = `group:${groupId}`;

  async function fanOut(
    opName: string,
    op: (p: ProtocolPlayer) => Promise<unknown>,
  ): Promise<{ fulfilled: number; rejected: number }> {
    // dlna 与 airplay 成员一起逐设备扇出(airplay 用独立 cast,不进 sendspin pump)。
    // Phase 3(MAJ-06):桥占用设备(owner=bridge)的**传输类** op(stop/pause/resume/
    // seek)由组泵承担,逐成员扇出必须跳过,否则与桥会话互踩(守卫钉此语句形态)。
    const dlnaIds = getOnlineMemberIds(groupId);
    const apIds = getOnlineAirplayIds(groupId).filter((d) => !isBridgeOwned(d));
    // ⚠️ setVolume 例外(2026-10-27 真机 HiVi 音量 slider 死):音量泵不承担、桥也无
    // 其他音量路径(桥会话只在建立时收到一次 initial volume)→ 桥占用成员在 setVolume
    // 时仍要扇出。setAirPlayVolume = 先落库再 RAOP SET_PARAMETER / DLNA RenderingControl
    // 同 host 转发,纯控制链不触 RTP/时间线,与泵互不踩;过滤语句本体保持守卫钉定形态。
    if (opName === "setVolume") {
      for (const d of getOnlineAirplayIds(groupId)) {
        if (isBridgeOwned(d) && !apIds.includes(d)) apIds.push(d);
      }
    }
    if (dlnaIds.length === 0 && apIds.length === 0) {
      log.debug(`[group][${opName}] ${groupId}: 无在线 DLNA/AirPlay 成员,跳过扇出`);
      return { fulfilled: 0, rejected: 0 };
    }
    const names = [...dlnaIds, ...apIds];
    // 桥开关开时，apIds 恒为空（音乐成员全部由组泵/桥承担）；此处仅为 setVolume 的
    // 桥占用成员与 `MUSICFLOW_AIRPLAY_BRIDGE=0` 回滚路径保留扇出。
    const players = [...dlnaIds.map(d => createDlnaProtocolPlayer(d)), ...apIds.map(d => createAirPlayPlayerForDevice(d))];
    const t0 = Date.now();
    const results = await Promise.allSettled(players.map(p => op(p)));
    // debug:逐成员记录失败者 —— 原实现只打「N/M 失败」总数,查「到底是谁没跟上」
    // (组内 seek 后某台音箱停在旧位置)时无从下手。
    const failed = results
      .map((r, i) => (r.status === "rejected" ? `${names[i]}(${r.reason?.message || r.reason})` : null))
      .filter((x): x is string => x !== null);
    if (failed.length > 0) {
      log.warn(`[group][${opName}] ${groupId}: ${failed.length}/${names.length} 成员失败 ${Date.now() - t0}ms → ${failed.join(", ")}`);
    }
    return { fulfilled: results.length - failed.length, rejected: failed.length };
  }

  /** sendspin 子集单发组指令(共享 pump,非逐成员扇出)。无 sendspin 成员直接跳过。
   *  Phase 3:bridge 规格透传到组泵(v4.9.3 方向 A:纯 AP 桥组 spin=0 也有组泵,见下守卫)。 */
  async function spinOp(op: (p: ProtocolPlayer) => Promise<unknown>): Promise<void> {
    // v4.9.3 方向 A:纯 AirPlay 桥组(无 spin 成员但有活跃桥路由)的传输/音量 op
    // 也必须落到组泵 —— 桥消费泵时间线,跳过泵 = 桥不可暂停/不可停/音量不跟随。
    if (splitGroupMembers(groupId).spin.length === 0 && !activeBridgeRoutes.has(groupId)) return;
    // 动态导入:QC → 本文件 → sendspin/protocolPlayer → player/index → QC 成环,
    // 静态边会 TDZ,沿用 emitMediaChanged 同构。
    const { createSendspinGroupPlayer } = await import("../sendspin/protocolPlayer.js");
    // 把活跃桥路由交给组泵:纯 AirPlay 桥组冷启续播时,泵必须知道「桥是消费者」,
    // 否则空 sendspin 成员会被判成不可播放(240 实测 500)。
    const route = activeBridgeRoutes.get(groupId);
    await op(createSendspinGroupPlayer(groupId, route ? { sockets: route } : undefined));
  }

  // ---- Phase 3:桥接路由(§5.1 路由快照 + §5.5 owner token + MAJ-07 降级) ----
  // activeBridgeRoutes 在模块层(见文件顶部):跨 player 实例共享,供
  // bridgeJoinMember/bridgeLeaveMember/rebuildBridgeRoutes 等流内成员变化操作访问。

  /** 拆本组桥路由:逐设备 bridgeStop + 清 owner。幂等。 */
  async function teardownBridgeRoute(): Promise<void> {
    const route = activeBridgeRoutes.get(groupId);
    if (!route) return;
    activeBridgeRoutes.delete(groupId);
    // [P1-08] 组停止/换曲拆路由 ⇒ 未到点的 link-loss 重入一并取消。
    for (const r of route) cancelBridgeReentry(r.deviceId);
    await Promise.allSettled(route.map((r) => bridgeStopDevice(r.token, r.deviceId)));
  }

  /** 桥准备失败的负缓存(key=deviceId):离线/不可达设备在 TTL 内不再重复握手探测。
   *  起因(2026-11-04 240 实测):组内一台离线 AP 设备,每首歌起播前都串行等它
   *  让位 DLNA + 握手重试,累计约 9s,把泵的取源整体拖后 → 桥缓冲耗尽断音 5.8s。 */
  const bridgeProbeNegative = new Map<string, { until: number; reason: string; fails?: number }>();

  /** 记录一次桥建立失败：累计连续失败次数，达到阈值后进入临时摘组/冷却。
   *  TTL 拉长到 10min 只是兜底；真正避免每首重复等待的是 prepare 前的 500ms 轻探活。 */
  const noteBridgeFailure = (deviceId: string, reason: string): void => {
    const prev = bridgeProbeNegative.get(deviceId);
    const fails = (prev?.fails ?? 0) + 1;
    bridgeProbeNegative.set(deviceId, {
      until: Date.now() + BRIDGE_PREPARE_NEGATIVE_TTL_MS,
      reason,
      fails,
    });
    if (fails >= BRIDGE_PREPARE_QUARANTINE_FAILS) {
      log.warn(`[bridge-prepare] device=${deviceId} 连续 ${fails} 次失败 → 临时摘组/冷却`
        + ` ${Math.round(BRIDGE_PREPARE_NEGATIVE_TTL_MS / 60_000)}min(每曲 500ms 轻探活,恢复即自动回组)`);
    }
  };

  /** 延迟重试的桥(源就绪后一次):timeout 在源未就绪/主进程计时被拖后时过期,
   *  不能判 D7,也不该拆掉正在用的暖会话 —— 记在这里,等泵起流后重 prepare 一次。 */
  type DeferredBridge = { deviceId: string; protocol: BridgeSocketSpec["protocol"]; token: string; metadata?: BridgeMetadataPayload; suppressInitialVolume?: boolean };

  /** 准备桥路由:逐设备生成 token → bridgePrepare(§4.1 顺序 ①)。
   *  单设备失败(MAJ-07)→ 记入 fallback,该设备本流回落 solo cast;
   *  全部失败 → 返回 null(整组退回 legacy 路由,与 flag=0 同行为)。
   *  返回:成功规格数组 + 需回落 solo cast 的设备列表。
   *  S1(v4.10.x):握手阶段设备类失败(ECONNRESET 等,容器重建后 MUZO 固件保留
   *  半开会话的典型症状)先走「TEARDOWN 探测 + 1.5s/5s 退避重试」救回,救不回才
   *  回落 solo cast —— 现场验证过 stop→10s→play 一次成功,把该人工步骤自动化。
   *
   *  2026-11-29 240 事故后的失败分类:
   *   · 超时(bridge-prepare-timeout)= **非设备原因**:源没就绪 / 主进程计时被拖后 /
   *     桥本身正常但回复被事件循环堵住。不判 D7、不进负缓存、**不 stop 正在用的
   *     暖会话**(旧代码在 timeout 分支 bridgeStopDevice 复用 token,直接拆掉了在播的桥);
   *     记入 deferred,泵起流(源就绪)后重新 prepare 一次。
   *   · 明确握手失败(ECONNREFUSED/认证失败/设备拒绝会话)= 设备原因:S1 重试仍失败 → D7。 */
  async function prepareBridgeRoute(
    apOnline: string[],
    /** B 方案暖复用:上一条路由的 specs —— 同设备同协议沿用旧 token ⇒ 子进程暖复用会话。 */
    reuse?: BridgeSocketSpec[],
    /** 本次取源开始时刻(ms):日志用 sourceWaitMs,并区分"源未就绪"与"源就绪后失败"。 */
    sourceT0 = Date.now(),
    /** P2 F06:当前曲目 Now Playing(playMedia 传 item;其余调用点回落队列快照)。 */
    nowPlaying?: BridgeMetadataPayload,
    /** [2026-12-04] 恢复期(resume 补建)不重推初始音量。 */
    suppressInitialVolume = false,
  ): Promise<{ sockets: BridgeSocketSpec[]; failed: string[]; deferred: DeferredBridge[] } | null> {
    if (!isAirplayBridgeEnabled() || apOnline.length === 0) return null;
    // v4.9.3(§音量语义):桥会话初始音量 = player_groups 落库值(用户裁定:流转/起播
    // 绝不采用成员设备自身音量);随 bridgePrepare 下发,子进程不碰 DB。
    const groupInitialVolume = getGroupManager().getVolume(groupId);
    const sockets: BridgeSocketSpec[] = [];
    const failed: string[] = [];
    const deferred: DeferredBridge[] = [];
    // ★ 2026-11-04 P1:逐设备**并发**准备。串行时容器重启后两台设备各自命中
    //   「ECONNRESET → TEARDOWN 探测 → 退避 → 重试成功」,退避时间叠加 ⇒
    //   resume 补建桥路由 11.9s,请求到出声约 17s。设备之间不共享会话/settle,
    //   并发安全;总耗时从 sum 降为 max。
    type PrepareOne = { deviceId: string; spec?: BridgeSocketSpec; deferred?: DeferredBridge };
    const prepared = await Promise.all(apOnline.map(async (d): Promise<PrepareOne> => {
      // 协议先选(B 方案:暖复用判据含协议一致 ⇒ token 沿用与否取决于协议)。
      const protocol = selectAirPlayBridgeProtocol(d);
      // C04 后续:载体也进暖复用判据 —— hires 切换必须换 token(冷建),
      // 否则子进程沿用旧 s16 会话而父侧改投 s24 字节 ⇒ 字节宽错配。
      const pcmFormat = bridgePcmFormatForDevice(d, protocol);
      const prevSpec = reuse?.find(
        (r) => r.deviceId === d && r.protocol === protocol && (r.pcmFormat ?? "s16le") === pcmFormat,
      );
      // [2026-12-04] 失败史/长期无活动 ⇒ 起播前 500ms 轻探活。30s 负缓存对
      // 3~5min 的曲目间隔等于没有；死设备每首都要吃满握手超时，把切曲拖出 6s 空洞。
      // 现在每曲都轻探一次：不可达立即跳过（<500ms），恢复可达则清缓存正常建桥。
      const neg = bridgeProbeNegative.get(d);
      const dev = getAirPlayDevice(d);
      const canFastProbe = !!dev?.host && !!dev?.port;
      const staleForProbe = !prevSpec && canFastProbe
        && Date.now() - (dev!.lastSeen || 0) > BRIDGE_PREPARE_SUSPECT_STALE_MS;
      if (canFastProbe && (neg || staleForProbe)) {
        const alive = await probeAirplayAlive(d, neg ? BRIDGE_PREPARE_FAST_PROBE_MS : BRIDGE_PREPARE_STALE_PROBE_MS);
        if (!alive) {
          const reason = `bridge-skip(轻探活): 不可达(最后活动 ${Math.round((Date.now() - (dev!.lastSeen || 0)) / 1000)}s 前)`;
          bridgeUnavailable.set(d, { at: Date.now(), reason });
          noteBridgeFailure(d, reason);
          log.warn(`[bridge-prepare] skip device=${d} ${reason} → 本曲不播放(不拖慢起播)`);
          return { deviceId: d };
        }
        bridgeProbeNegative.delete(d);
      } else if (!prevSpec && neg && neg.until > Date.now()) {
        // 无 host（测试桩/档案缺失）时沿用旧负缓存快跳，零网络。
        const reason = `bridge-skip(负缓存): ${neg.reason}`;
        bridgeUnavailable.set(d, { at: Date.now(), reason });
        log.info(`[bridge-prepare] skip device=${d} 负缓存命中(剩余 ${Math.round((neg.until - Date.now()) / 1000)}s): ${neg.reason}`);
        return { deviceId: d };
      }
      // 同设备同协议沿用旧 token ⇒ 子进程暖复用会话(RAOP 握手零重来);否则新 token(冷启语义)。
      const token = prevSpec ? prevSpec.token : randomBytes(12).toString("hex");
      const attempt = (): Promise<{ listening: true; socketPath: string }> => {
        // socketPath 在主进程按同一实现计算(bridgeSocketPath,<100B 断言在此抛)。
        bridgeSocketPath(d, token);
        // v4.9.4:settle 只在冷建(新 token)时做;warm 复用(同 token 哑会话)不等待 ——
        // 快路径,DLNA 早已让位(本组上一首即在播)。
        return bridgePrepareDevice(d, token, protocol, groupId, { initialVolume: groupInitialVolume, settleDlna: !prevSpec, metadata: nowPlaying, suppressInitialVolume: suppressInitialVolume && !prevSpec, deferHandshakeUntilFirstAudio: suppressInitialVolume && !prevSpec });
      };
      const suspect = !prevSpec && bridgeProbeNegative.has(d);
      const capMs = prevSpec
        ? BRIDGE_PREPARE_WARM_CAP_MS
        : (suspect ? Math.min(BRIDGE_PREPARE_COLD_CAP_MS, BRIDGE_PREPARE_SUSPECT_COLD_CAP_MS) : BRIDGE_PREPARE_COLD_CAP_MS);
      const t0 = Date.now();
      try {
        await capPromise(attempt(), capMs, `device=${d}`);
        bridgeProbeNegative.delete(d);
        return { deviceId: d, spec: { deviceId: d, socketPath: bridgeSocketPath(d, token), token, protocol, pcmFormat } };
      } catch (e) {
        const reason = (e as Error)?.message || String(e);
        const bridgeWaitMs = Date.now() - t0;
        const timerLagMs = bridgeWaitMs - capMs;
        const sourceWaitMs = Date.now() - sourceT0;
        const sourceReady = !isGroupSourcePending(groupId);
        // 硬顶超时 = 非设备原因(见函数头)。绝不在这里 stop:
        //  - 暖复用 token 就是**正在出声**的那条会话,stop 会直接静音整曲(240 事故);
        //  - 冷建 token 若迟到成功,由对账/停止路径兜底回收,不在此刻冒险。
        if (reason.startsWith("bridge-prepare-timeout")) {
          log.warn(`[group][bridge] ${groupId}: bridgePrepare 超时(非设备原因,不判 D7) device=${d}`
            + ` sourceWaitMs=${sourceWaitMs} bridgeWaitMs=${bridgeWaitMs} timerLagMs=${timerLagMs > 0 ? timerLagMs : 0}`
            + ` timerLagged=${timerLagMs > BRIDGE_PREPARE_TIMER_LAG_TOLERANCE_MS}`
            + ` sourceReady=${sourceReady} warm=${!!prevSpec} → 源就绪后重 prepare`);
          // 暖复用超时:旧会话仍在监听(没 stop 就不会断),**继续沿用旧规格**起播,
          // 同时登记一次源就绪后的重确认。丢掉 spec 会让本曲整段没有桥(240 事故)。
          return { deviceId: d, spec: prevSpec, deferred: { deviceId: d, protocol, token, metadata: nowPlaying, suppressInitialVolume } };
        }
        // [P1-07] 被其他发送者接管(403/470/receiver_closed)⇒ 立即让位:
        // 不探测、不重试、不抢回(MA _yield_to_other_sender);本曲该设备不播放,下曲再试。
        if (isReceiverTakeoverError(e)) {
          const why = `receiver-taken-over: ${reason}`;
          bridgeUnavailable.set(d, { at: Date.now(), reason: why });
          noteBridgeFailure(d, why);
          log.warn(`[group][bridge] ${groupId}: 设备被其他发送者占用 device=${d} → 本曲不抢回: ${reason}`);
          return { deviceId: d };
        }
        // S1:仅握手阶段设备类失败值得重试(AP2 凭据缺失等语义错误重试必复现)。
        if (isBridgeHandshakeDeviceError(reason)) {
          const recovered = await retryBridgePrepareWithProbe({
            reason,
            // 探测本身也压到 1.5s:默认 6s 对离线设备纯属白等。
            probe: () => raopProbeDevice(d, BRIDGE_PREPARE_PROBE_CAP_MS),
            attempt: () => capPromise(attempt(), BRIDGE_PREPARE_COLD_CAP_MS, `retry device=${d}`),
            onRetry: (n, probe) => log.info(`[bridge-prepare] retry#${n} device=${d} probe=${probe.reachable ? "ok" : "unreachable"}(options=${probe.optionsStatus ?? "-"} teardown=${probe.teardownStatus ?? "-"}) reason=${reason}`),
            onGiveUp: (n, probe) => log.warn(`[bridge-prepare] retry#${n} device=${d} probe 不可达(${probe.detail}) → 放弃重试,本流回落 solo cast`),
            onFail: (n, err) => log.warn(`[bridge-prepare] retry#${n} 仍失败 device=${d}: ${(err as Error)?.message || err}`),
            onRecovered: (n) => log.info(`[bridge-prepare] retry#${n} 成功 device=${d},桥会话已建立`),
          });
          if (recovered) {
            bridgeProbeNegative.delete(d);
            return { deviceId: d, spec: { deviceId: d, socketPath: bridgeSocketPath(d, token), token, protocol, pcmFormat } };
          }
        }
        // D7：明确握手失败且重试无效 ⇒ 仅该台本次不播放并留可读原因；不再回落 solo cast。
        bridgeUnavailable.set(d, { at: Date.now(), reason });
        // 失败进负缓存:后续 30s 内的起播不再为这台付网络超时(成功/暖复用会清掉)。
        noteBridgeFailure(d, reason);
        log.warn(`[group][bridge] ${groupId}: bridgePrepare 失败 device=${d} → 本曲该设备不播放(D7): ${reason}`
          + ` sourceWaitMs=${sourceWaitMs} bridgeWaitMs=${bridgeWaitMs} sourceReady=${sourceReady}`);
        return { deviceId: d };
      }
    }));
    for (const r of prepared) {
      // 一台设备可能**同时**有 spec 和 deferred:暖复用超时时旧会话仍可用(保留 spec),
      // 但要在源就绪后再确认一次(deferred),两者不能二选一。
      if (r.spec) sockets.push(r.spec);
      if (r.deferred) deferred.push(r.deferred);
      else if (!r.spec) failed.push(r.deviceId);
    }
    for (const s of sockets) {
      bridgeUnavailable.delete(s.deviceId);
      bridgeRejoinedAtMs.delete(s.deviceId);
    }
    // 全部设备都是"超时待重试"时不能返回 null:null 会让纯 AP 桥组连泵都不起,
    // 源永远没法就绪,deferred 重试也永远没有时机。返回空 sockets 让泵先起流。
    if (sockets.length === 0 && deferred.length === 0) return null;
    return { sockets, failed, deferred };
  }

  /** 源就绪后的一次性重 prepare(deferred 设备)。用**原 token** 暖复用:
   *  旧会话若仍在,子进程按同 token 直接续用(零握手);不存在则冷建。
   *  成功后把规格并入当前活跃路由并 bridgeSync 给泵(ring 回填本曲剩余部分)。
   *  失败:明确握手错误才补记 D7/负缓存;超时等非设备原因只日志,不判死。 */
  async function retryDeferredBridges(entries: DeferredBridge[], sourceT0: number): Promise<void> {
    for (const e of entries) {
      const t0 = Date.now();
      const sourceWaitMs = t0 - sourceT0;
      try {
        const r = await capPromise(
          bridgePrepareDevice(e.deviceId, e.token, e.protocol, groupId, {
            initialVolume: getGroupManager().getVolume(groupId),
            // 源已在出流:绝不再对同 host DLNA 做 settle(stop),那会打断本曲。
            settleDlna: false,
            // P2 F06:沿用在初次 prepare 时解析好的元数据;缺失再回查一次队列。
            metadata: e.metadata ?? await groupBridgeNowPlaying(groupId),
            // [2026-12-04] 恢复期(源就绪后补建)不重推初始音量。
            suppressInitialVolume: e.suppressInitialVolume === true,
            // [2026-12-04] 源已出流:等泵首帧再握手,RECORD 紧贴首包(不再空窗 9~12s)。
            deferHandshakeUntilFirstAudio: true,
          }),
          BRIDGE_PREPARE_COLD_CAP_MS,
          `retry-after-source device=${e.deviceId}`,
        );
        const spec: BridgeSocketSpec = {
          deviceId: e.deviceId,
          socketPath: r.socketPath ?? bridgeSocketPath(e.deviceId, e.token),
          token: e.token,
          protocol: e.protocol,
          pcmFormat: r.pcmFormat ?? bridgePcmFormatForDevice(e.deviceId, e.protocol),
        };
        let route = activeBridgeRoutes.get(groupId);
        if (!route) { route = []; activeBridgeRoutes.set(groupId, route); }
        if (!route.some((x) => x.deviceId === e.deviceId)) route.push(spec);
        const sync = await sendspinGroupBridgeSync(sendspinGroupName(groupId), [...route]).catch(() => null);
        bridgeUnavailable.delete(e.deviceId);
        bridgeRejoinedAtMs.delete(e.deviceId);
        bridgeProbeNegative.delete(e.deviceId);
        log.info(`[group][bridge] ${groupId}: 源就绪后重 prepare 成功 device=${e.deviceId}`
          + ` sourceWaitMs=${sourceWaitMs} bridgeWaitMs=${Date.now() - t0} sourceReady=true synced=${sync?.synced ?? "-"}`);
      } catch (err) {
        const msg = (err as Error)?.message || String(err);
        const bridgeWaitMs = Date.now() - t0;
        // [P1-07] 被接管:不重试、不抢回,直接标记本曲不可用。
        if (isReceiverTakeoverError(err)) {
          const why = `receiver-taken-over: ${msg}`;
          bridgeUnavailable.set(e.deviceId, { at: Date.now(), reason: why });
          noteBridgeFailure(e.deviceId, why);
          log.warn(`[group][bridge] ${groupId}: 设备被其他发送者占用 device=${e.deviceId} → 本曲不抢回: ${msg}`);
        } else if (isBridgeHandshakeDeviceError(msg)) {
          bridgeUnavailable.set(e.deviceId, { at: Date.now(), reason: msg });
          noteBridgeFailure(e.deviceId, msg);
          log.warn(`[group][bridge] ${groupId}: 源就绪后重 prepare 明确握手失败 device=${e.deviceId}`
            + ` sourceWaitMs=${sourceWaitMs} bridgeWaitMs=${bridgeWaitMs} sourceReady=true → 本曲该设备不播放(D7): ${msg}`);
        } else {
          log.warn(`[group][bridge] ${groupId}: 源就绪后重 prepare 仍失败 device=${e.deviceId}`
            + ` sourceWaitMs=${sourceWaitMs} bridgeWaitMs=${bridgeWaitMs} sourceReady=true → 本台本曲静默(不判 D7): ${msg}`);
        }
      }
    }
  }

  /** R1 方案 A(2026-10-30):resume 前补建桥路由 —— 专治「容器重启后再点播放,
      泵只推 WS、桥成员全程静默,必须切歌才出声」。
     判据:桥开关开 && 组内有在线 AirPlay 成员 && 本组不在 activeBridgeRoutes
     (重启后 Map 空 / 桥崩溃后已摘)。命中则冷建路由(新 token)+ 登记 + 用
     bridgeSync 给泵补挂句柄(泵此刻仍暂停,resume 后按表推送)。
     返回是否补建成功。路由还在时零开销。 */
  async function ensureBridgeRouteOnResume(): Promise<boolean> {
    if (!isAirplayBridgeEnabled()) return false;
    if (activeBridgeRoutes.has(groupId)) return false; // 桥还在 = 正常 resume,不碰
    const apOnline = await getOnlineAirplayIdsTolerant(groupId);
    if (apOnline.length === 0) return false;
    // [2026-12-04] 脆弱成员(capability=none)错峰:启动窗口内先不参与首轮冷建,
    // 延后 FRAGILE_JOIN_DELAY_MS 再加入**运行中**的组流(手工摘/加已验证稳定的路径)。
    const fragileDeferred = apOnline.filter(isFragileJoinDevice);
    const immediate = fragileDeferred.length > 0 ? apOnline.filter((d) => !fragileDeferred.includes(d)) : apOnline;
    const scheduleFragileJoins = (): void => {
      if (fragileDeferred.length === 0) return;
      const t = setTimeout(() => {
        for (const d of fragileDeferred) {
          void bridgeJoinMember(groupId, d, true, { suppressInitialVolume: true })
            .then((ok) => {
              if (ok) log.info(`[group][bridge] ${groupId}: 错峰挂桥完成 device=${d}(capability=none,加入运行中流)`);
              else log.warn(`[group][bridge] ${groupId}: 错峰挂桥未命中 device=${d}(等下曲/巡检兜底)`);
            })
            .catch((e) => log.warn(`[group][bridge] ${groupId}: 错峰挂桥异常 device=${d}: ${(e as Error)?.message || e}`));
        }
      }, FRAGILE_JOIN_DELAY_MS);
      t.unref?.();
    };
    if (fragileDeferred.length > 0) {
      log.info(`[group][bridge] ${groupId}: resume 错峰挂桥 ${fragileDeferred.length} 台(capability=none)`
        + ` 延后 ${FRAGILE_JOIN_DELAY_MS}ms 加入运行中流: ${fragileDeferred.join(",")}`);
    }
    const t0 = Date.now();
    const prepared = immediate.length > 0
      ? await prepareBridgeRoute(immediate, undefined, t0, await groupBridgeNowPlaying(groupId), true)
      : null;
    if (!prepared) {
      if (fragileDeferred.length > 0) { scheduleFragileJoins(); return true; }
      log.warn(`[group][bridge] ${groupId}: resume 补建桥路由失败(全部设备 prepare 失败)→ AirPlay 成员本曲静默`);
      return false;
    }
    activeBridgeRoutes.set(groupId, prepared.sockets);
    // 泵侧补挂:此刻泵多为暂停/刚起状态,bridgeSync 只登记句柄;resume 后按表推流。
    let synced = 0;
    let confirmed = false;
    try {
      const r = await sendspinGroupBridgeSync(sendspinGroupName(groupId), prepared.sockets);
      synced = r.synced;
      confirmed = r.confirmed;
    } catch (e) {
      log.warn(`[group][bridge] ${groupId}: resume 补挂泵句柄异常: ${(e as Error)?.message || e}`);
    }
    log.info(`[group][bridge] ${groupId}: resume 补建桥路由 ${prepared.sockets.length} 台`
      + `(synced=${synced} confirmed=${confirmed}) ${Date.now() - t0}ms`
      + (prepared.failed.length > 0 ? ` ⚠️ ${prepared.failed.length} 台 prepare 失败(D7 本曲不播放):${prepared.failed.join(",")}` : "")
      + (prepared.deferred.length > 0 ? ` ⏳ ${prepared.deferred.length} 台超时待重试:${prepared.deferred.map((d) => d.deviceId).join(",")}` : ""));
    // 超时(非设备原因)的设备:resume 后泵即出流,重 prepare 一次补挂。
    if (prepared.deferred.length > 0) void retryDeferredBridges(prepared.deferred, t0);
    scheduleFragileJoins();
    return true;
  }

  return {
    playerId,
    async playMedia(
      item: QueueItem,
      baseUrlArg: string | PlayContext,
      startMsArg = 0,
      _bridge?: PlayBridge,
      optsArg?: PlayMediaOptions,
    ) {
      // 契约 v1/v2 归一(阶段 5.3);组内扇出仍走各协议 player 的 v1 位置参数。
      const { baseUrl, startMs, opts } = normalizePlayContext(baseUrlArg, startMsArg, _bridge, optsArg);
      // 取源起点:桥 prepare 失败/超时日志里的 sourceWaitMs 从这里算,并用于
      // 「源就绪(泵已起流)后重 prepare」的一次性重试(2026-11-29 240)。
      const sourceT0 = Date.now();
      const dlnaOnline = getOnlineMemberIds(groupId);
      const apOnline = await getOnlineAirplayIdsTolerant(groupId);
      const spinOnline = getOnlineSendspinIds(groupId);
      // F5(2026-11-12 240):容器重启后 mDNS 尚未回填 ⇒ 本曲一座桥都没有(AirPlay 成员整首
      // 静默)。起播同时后台补一次更宽的重扫(不阻塞起播);设备一被看见就走
      // notifyAirplayDeviceOnline 把桥补挂到本曲,不必等下一首。
      if (apOnline.length === 0 && splitGroupMembers(groupId).airplay.length > 0) {
        void rescanAirPlayDevices(2000).catch(() => { /* 重扫失败由常驻发现兜底 */ });
      }
      // F2:路由决策单行日志(格式由 check-group-invariants 钉住;ageMs 供 staleness 误判追查)。
      log.info(`[group][route] ${groupId} dlna=${dlnaOnline.length} spin=${spinOnline.length} ap=${apOnline.length} apDetail=${JSON.stringify(splitGroupMembers(groupId).airplay.map((id) => {
        const dev = getAirPlayDevice(id);
        return { id, ageMs: dev ? Date.now() - dev.lastSeen : null, online: apOnline.includes(id) };
      }))}`);
      if (dlnaOnline.length === 0 && apOnline.length === 0 && spinOnline.length === 0) {
        throw new Error(`组 ${groupId} 无在线成员,无法播放`);
      }
      // B 方案(对齐 MA warm reuse):上一条桥路由与当前在线 AirPlay 成员**同集合且
      // 协议一致** ⇒ 复用 token 且不拆会话 —— 桥子进程按「同 token 同协议」暖复用
      // (RAOP 握手/设备缓冲零重来),新曲由 BOUNDARY(track) 驱动重锚(与 seek 同路径);
      // 句柄热复用见 bridgeAttach.syncGroupBridges。成员/协议变化 ⇒ 冷启(拆旧建新)。
      const prevRoute = activeBridgeRoutes.get(groupId);
      // 逐设备复用(修 2026-11-03):此前按「在线集合必须与上一条路由**完全一致**」整条判 ——
      // 只要组里有一台 AirPlay 离线/prepare 失败(D7:240 实测 GGMM ECONNREFUSED),
      // prevRoute 就比 apOnline 少一条 ⇒ **每首歌**整组冷拆重握手 ⇒ 换歌处旧桥会话
      // closed、新端口首包才出声(抓包实测 RTP 空洞 2220ms)。
      // 改为逐设备:仍在线的旧 spec 沿用同 token ⇒ 子进程暖复用(RAOP 握手零重来,
      // 见 bridgeSession.prepare 的同 token 分支);只有「已不在线 / 协议变了」的才停旧会话,
      // 新出现的设备才走冷建。集合差异只影响差异项本身,不牵连其它成员。
      const reuseSpecs = (prevRoute ?? []).filter(
        (r) => apOnline.includes(r.deviceId) && r.protocol === selectAirPlayBridgeProtocol(r.deviceId),
      );
      const droppedSpecs = (prevRoute ?? []).filter((r) => !reuseSpecs.includes(r));
      if (droppedSpecs.length > 0) {
        log.info(`[group][bridge] ${groupId}: 逐设备复用 ${reuseSpecs.length} 台、停旧 ${droppedSpecs.length} 台`
          + `(${droppedSpecs.map((r) => r.deviceId).join(",")})`);
        await Promise.allSettled(droppedSpecs.map((r) => bridgeStopDevice(r.token, r.deviceId)));
      }
      // 路由快照(§5.1,v4.9.3 方向 A):bridgeEnabled && ap>0 → "bridge" —— 纯 AirPlay
      // 组也强制走桥(组内对齐;spin 成员有无不再作为路由条件,prepare 失败仍按 MAJ-07
      // 逐设备回落 solo cast);
      // 否则(无 AP 成员 / 桥禁用)"legacy-cast"(flag=0 时与旧行为逐字节同路径)。
      // P2 F06:用**本次 item** 解析元数据(队列快照的 currentIndex 在换曲窗口可能
      // 仍被 DisplayHold 按在旧曲上),随 bridgePrepare 下发到各设备桥会话。
      const bridgeNowPlaying = apOnline.length > 0
        ? await groupBridgeNowPlaying(groupId, item, baseUrl)
        : undefined;
      const bridgeRoute = apOnline.length > 0
        ? await prepareBridgeRoute(apOnline, reuseSpecs, sourceT0, bridgeNowPlaying)
        : null;
      // 全失败(整组退回 legacy)→ 旧会话必须回收,否则 owner=bridge 悬挂(D1 同款)。
      if (!bridgeRoute && prevRoute) await teardownBridgeRoute();
      // D6/P1:用户手动 next/prev ⇒ 给**复用中的**桥路由打 sticky「手动」标记;
      // 子进程在下一个 track boundary 执行恰 1 次 FLUSH + ts 回拨。冷建路由没有
      // 旧轨道边界可消费,不打标记。
      if (opts?.manual === true && reuseSpecs.length > 0) {
        await Promise.allSettled(reuseSpecs.map((r) => bridgeManualDevice(r.token)));
      }
      const jobs: Array<Promise<{ mediaUri: string }>> = [];
      // v4.9.3 方向 A:纯 AirPlay 桥组(sp=0 且桥路由已备)也必须起组泵 —— 泵是桥的
      // 唯一 PCM 源,不起泵桥恒静默;members 空数组由 sendspin/protocolPlayer 放行
      // (带 bridge 规格时不再抛「无在线 sendspin 成员」)。
      if (spinOnline.length > 0 || bridgeRoute) {
        // sendspin 子集共用一个 pump 同一时间线(多房间同步),不是逐成员 cast。
        jobs.push((async () => {
          const { createSendspinGroupPlayer } = await import("../sendspin/protocolPlayer.js");
          return createSendspinGroupPlayer(groupId).playMedia(
            item, baseUrl, startMs,
            bridgeRoute ? { sockets: bridgeRoute.sockets } : undefined,
            // S1:下一首预取提示原样透传(桥边界连续性靠泵侧预解码,见 streamEngine)。
            opts,
          );
        })());
      }
      // 组倍速(2026-11-14):组内所有成员必须同速(同一首歌在不同成员上不能两种音高/时长)。
      // sendspin 组泵在 sendspin/protocolPlayer 里按 groupId 读同一份注册表;DLNA 成员
      // 逐台扇出,必须**显式**传(它们自己也有独立偏好,自动读会各放各的)。
      const groupSpeed = getPlaybackSpeed(groupId);
      for (const d of dlnaOnline) jobs.push(createDlnaProtocolPlayer(d).playMedia(item, baseUrl, startMs, undefined, { speed: groupSpeed }));
      // D2/D7：桥开关开时，任何 AirPlay 成员都不允许 solo cast —— prepare 失败者
      // 仅该台本次不播放（原因记入 bridgeUnavailable），由调用方/状态面给出可读错误。
      // `MUSICFLOW_AIRPLAY_BRIDGE=0` 时 bridgeRoute 必为 null，走原有 legacy 扇出（整体回滚）。
      const apSolo = isAirplayBridgeEnabled() ? [] : apOnline;
      if (bridgeRoute) activeBridgeRoutes.set(groupId, bridgeRoute.sockets);
      if (isAirplayBridgeEnabled() && apOnline.length > 0) {
        const failedDevices = bridgeRoute ? bridgeRoute.failed : apOnline;
        if (failedDevices.length > 0) {
          log.warn(`[group][bridge] ${groupId}: ${failedDevices.length} 台 AirPlay 桥不可用，本曲不播放(D7): ${failedDevices.join(",")}`);
        }
        // 超时(非设备原因)的设备不判 D7:源就绪后按**原 token** 再 prepare 一次。
        if (bridgeRoute?.deferred.length) {
          log.warn(`[group][bridge] ${groupId}: ${bridgeRoute.deferred.length} 台桥 prepare 超时(非设备原因,不判 D7),`
            + `源就绪后重试: ${bridgeRoute.deferred.map((d) => d.deviceId).join(",")} sourceWaitMs=${Date.now() - sourceT0} sourceReady=false`);
        }
      }
      for (const d of apSolo) jobs.push(createAirPlayPlayerForDevice(d).playMedia(item, baseUrl, startMs));
      const results = await Promise.allSettled(jobs);
      const ok = results.find(r => r.status === "fulfilled");
      if (!ok) {
        // 修法(洞 D1):全成员 cast 失败 ⇒ 本组没有可用出流,必须**立刻回收桥路由**。
        // 登记(上面的 activeBridgeRoutes.set)刻意保留在 allSettled 之前 —— 那是为了
        // 保护起播窗口(对账恰好跑在起播过程中时,不能把正在建立的桥当孤儿摘掉)。
        // 但失败分支若不回收,60s 对账就以「已登记」为事实源永远认为它合法,
        // 设备被 owner=bridge 永久占用(native cast 被互斥拒 ⇒ 无声 / 音量失效 / 只能重启)。
        // ⚠️ 回收本身失败只 warn,**绝不能吞掉原始错误**(原始错误才是主错误)。
        try {
          await teardownBridgeRoute();
        } catch (e) {
          log.warn(
            `[group][cast] ${groupId}: 全成员失败后回收桥路由异常(忽略,继续抛原始错误): ${(e as Error)?.message || e}`,
          );
        }
        throw new Error(`组 ${groupId} 全部成员 cast 失败`);
      }
      const rejected = results.filter(r => r.status === "rejected");
      if (rejected.length > 0) {
        log.warn(`[group][cast] ${groupId}: ${rejected.length}/${results.length} 路播放失败`);
      }
      // 源已起流(泵 play 已派发)—— 超时设备此刻才具备"重 prepare 一次"的时机。
      // 不 await:不能为了补桥把本曲的 cast 返回再拖长(QueueController 的 30s 硬顶)。
      if (bridgeRoute?.deferred.length) void retryDeferredBridges(bridgeRoute.deferred, sourceT0);
      // 上报用的 mediaUri 取首个成功的(状态派生仍走 leader,见 pollState)。
      return (ok as PromiseFulfilledResult<{ mediaUri: string }>).value;
    },
    async stop() {
      // 组停 = 流终态:先扇出/组停(桥成员被 stopGroupCore 清桥、发 BOUNDARY{stop}),
      // 再拆桥会话(bridgeStop TEARDOWN RAOP + 清 owner)。
      await fanOut("stop", p => p.stop());
      await spinOp(p => p.stop());
      await teardownBridgeRoute();
    },
    async pause() { await fanOut("pause", p => p.pause()); await spinOp(p => p.pause()); },
    async resume() {
      // R1(2026-10-30 容器重启后续播无声):activeBridgeRoutes 是进程内 Map,重启后为空;
      // resume() 语义假设「桥路由还活着」⇒ 只 fanOut DLNA + 组泵,AirPlay 桥无人重建 ⇒
      // 泵只推 WS 客户端,桥成员全程静默,必须切歌(走 cast 路径)才恢复。
      // 这里在 resume 前补建桥路由并给泵补挂句柄(方案 A);路由还在时零开销直接返回。
      await ensureBridgeRouteOnResume();
      await fanOut("resume", p => p.resume());
      await spinOp(p => p.resume());
    },
    async seek(seconds: number) {
      // debug:组 seek 是「DLNA 扇出 + sendspin 组单发」两条独立路径 ——
      // 一条成功一条失败时,组内成员会停在两个不同时间轴(组内不同步的根因),
      // 所以这里必须把两路的结果分别打出来。
      const t0 = Date.now();
      const dlna = await fanOut("seek", p => p.seek(seconds));
      const spinCount = splitGroupMembers(groupId).spin.length;
      await spinOp(p => p.seek(seconds));
      log.debug(
        `[group][seek] ${groupId} 目标=${seconds.toFixed(2)}s DLNA ${dlna.fulfilled}/${dlna.fulfilled + dlna.rejected}`
        + ` sendspin=${spinCount} 耗时 ${Date.now() - t0}ms`,
      );
    },
    async setVolume(vol: number) {
      // 组音量先落库(无成员也持久);再扇出。路由层可能已写过,这里幂等覆盖。
      try { getGroupManager().setVolume(groupId, vol); } catch { /* 库失败不挡扇出 */ }
      await fanOut("setVolume", p => p.setVolume(vol));
      await spinOp(p => p.setVolume(vol));
    },
    async pollState(): Promise<PlayerState> {
      // 源侧未就绪(QueueController.playCurrent 取源中):必须报 BUFFERING(pos=0),
      // 不能把上一首的 IDLE 透给 PlaybackTracker —— 那会被当成"曲目自然结束/卡死"
      // (2026-11-29 240:15s 误判 stalled → 重投/拆桥 → 整曲静音)。
      if (isGroupSourcePending(groupId)) {
        return { playerId, playbackState: PlaybackState.BUFFERING, position: 0, duration: 0, updatedAt: Date.now() };
      }
      const leader = getGroupLeader(groupId);
      if (!leader) {
        // 全部成员离线:不要报 IDLE——那会被 PlaybackTracker 当作"曲目自然结束"
        // (lastPlaying→IDLE→ended)从而 deactivate 队列,看门狗就无法悬挂/恢复。
        // 报 BUFFERING 瞬态:tracker 视为瞬态屏蔽,lastPlaying 保留,等待成员回归后由
        // 看门狗 resumeActive(cast 成功会进乐观窗口 → PLAYING)。
        return { playerId, playbackState: PlaybackState.BUFFERING, position: 0, duration: 0, updatedAt: Date.now() };
      }
      if (leader.kind === "sendspin") {
        // sendspin 成员音频来自共享组 pump,状态从组 pump 派生(非单设备 pump)。
        const { createSendspinGroupPlayer } = await import("../sendspin/protocolPlayer.js");
        const s = await createSendspinGroupPlayer(groupId).pollState();
        return { ...s, playerId };
      }
      if (leader.kind === "airplay") {
        // §5.5(MAJ-06):桥占用设备的传输由组泵承担。此时该设备的 **solo 会话视图恒空**
        // (RAOP 会话归 bridge 所有,getAirPlayStatus 看不到)→ 若照旧从 AirPlay 会话派生
        // 会恒报 IDLE/STOPPED → PlaybackTracker 判"曲目自然结束" → idle_early 复查走同一条
        // 错路也非 PLAYING → 放行切歌 → clearPlayback 打断桥流 → 每 ~5s 无限重启
        // (2026-10-26 隔离环境 A/B 实测:同组仅换 memberIds 顺序,leader=sendspin 稳定
        // PLAYING 且 idle_early=0;leader=airplay 恒 STOPPED 且 idle_early 4 次/22s)。
        // 桥占用(混合组或纯 AP 桥组,v4.9.3 方向 A;桥的 PCM 源即组泵)时,状态从共享组泵派生。
        // D2：桥开关开时，组内 AirPlay leader 的状态一律从共享组泵派生 —— 不再从
        // solo 会话视图取（桥占用下该视图恒空，会误判自然结束）。
        if (isAirplayBridgeEnabled() || isBridgeOwned(leader.id)) {
          const { createSendspinGroupPlayer } = await import("../sendspin/protocolPlayer.js");
          const s = await createSendspinGroupPlayer(groupId).pollState();
          return { ...s, playerId };
        }
        // `MUSICFLOW_AIRPLAY_BRIDGE=0` 回滚：airplay leader 从设备独立会话态派生。
        const s = await createAirPlayPlayerForDevice(leader.id).pollState();
        return { ...s, playerId };
      }
      // leader 当前不可达(SOAP 失败已被 isDeviceAvailable 标记)→ 同上,不把离线默认
      // STOPPED 当成结束(仅当 getOnlineMemberIds 用的是 isDeviceAvailable 后此处防御性保留)。
      if (!isDeviceAvailable(leader.id)) {
        return { playerId, playbackState: PlaybackState.BUFFERING, position: 0, duration: 0, updatedAt: Date.now() };
      }
      // 状态从 leader 派生(对照 MA _update_attributes);mediaUri 用于 track_changed 检测。
      const s = await createDlnaProtocolPlayer(leader.id).pollState();
      return { ...s, playerId };
    },
  };
}

/** 群组 status 的 media 元数据兜底(2026-10-28 真机:流转后首曲偶发 title/cover 缺失)。
 *  根因:泵侧起播(streamEngine.play)把**上一首**的 title/artist/album/coverArt 继承给新
 *  current;上一首为空或恰好换曲时,新 current 只剩 songId+durationMs(子进程拿不到队列,
 *  无从补)。故在主进程 status 出口按 songId 从组队列回填 —— 命中即补缺字段,找不到原样返回。 */
async function enrichGroupCurrentMedia(groupId: string, media: any): Promise<any> {
  if (!media || typeof media.songId !== "string") return media;
  if (media.title && media.coverArt) return media;
  try {
    // 动态 import 与文件内其它队列访问同款(避免 group↔player 静态环)。
    const { getQueueController } = await import("../player/index.js");
    const snap = getQueueController().snapshot(`group:${groupId}`);
    const item = (snap?.items ?? []).find((it: any) => it?.songId === media.songId);
    if (!item) return media;
    return {
      ...media,
      title: media.title ?? item.title,
      artist: media.artist ?? item.artist,
      album: media.album ?? item.album,
      coverArt: media.coverArt ?? item.coverArt,
    };
  } catch { return media; }
}

/** 组状态(路由层 /v1/peers/group:<id>/status 用):leader 派生;无在线成员 STOPPED 默认值。
 *  leader 是 sendspin 成员时从共享组 pump 派生(位置/时长走组时间线,音量走组标度)。 */
// [2026-11-20] 原先这里有一个 bridgeLeadContentSec，把组状态 position 再扣一次桥 lead
//   （00def316 的修法）。它假设 sendspinGroupPoll().positionMs 是「已写入未出声」的位置，
//   但 streamEngine.audiblePositionMs 之后 positionMs 已经是「设备此刻正在响」的位置
//   （depthMs = cursorUs - nowUs 已扣掉缓冲深度）⇒ 二次扣减让对外进度恒定落后 ~2.05s：
//   歌没播完 UI 就先到不了终点，seek 落点也少 2s。
//   实证：同源 positionMs 在 sendspinPlayer.pollState 里不减 lead，自然播完时
//   pos == dur（240 近 60 分钟 15/15 次精确相等）；而本文件减了 lead 的分支会少 2~3s。
//   ⇒ 两侧统一为「直接用 positionMs」，扣减逻辑交给 audiblePositionMs 一处收口。

export async function getGroupStatus(groupId: string): Promise<{
  state: string; position: number; duration: number; volume: number; muted: boolean; media?: unknown;
  updatedAt: number;
}> {
  // 音量权威 = GroupManager 持久库值(空组/全离线也回显用户上次调节)。
  const persistedVolume = getGroupManager().getVolume(groupId);
  // 源侧未就绪(取源/cast 未返回):对外报 BUFFERING(pos=0),不要沿用上一首的 IDLE。
  // 消费端据此显示"正在缓冲",而不是"已停止"(进而停止校准或触发重播)。
  if (isGroupSourcePending(groupId)) {
    return { state: "BUFFERING", position: 0, duration: 0, volume: persistedVolume, muted: false, updatedAt: Date.now() };
  }
  // MA 模式：组状态直接读 MA 组队列（native 的 sendspin 泵/桥在 MA 模式下不存在）。
  if (isMaBackend()) {
    const st = await createMaGroupPlayer(groupId).pollState();
    const state = st.unavailable
      ? "STOPPED"
      : st.playbackState === PlaybackState.PLAYING
        ? "PLAYING"
        : st.playbackState === PlaybackState.PAUSED
          ? "PAUSED"
          : st.playbackState === PlaybackState.BUFFERING
            ? "BUFFERING"
            : "STOPPED";
    return {
      state,
      position: Math.max(0, st.position || 0),
      duration: Math.floor(st.duration || 0),
      volume: persistedVolume,
      muted: false,
      updatedAt: st.updatedAt,
    };
  }
  const leader = getGroupLeader(groupId);
  if (!leader) {
    return { state: "STOPPED", position: 0, duration: 0, volume: persistedVolume, muted: false, updatedAt: Date.now() };
  }
  if (leader.kind === "sendspin") {
    const { sendspinGroupPoll } = await import("../sendspin/index.js");
    const gname = sendspinGroupName(groupId);
    const st = await sendspinGroupPoll(gname).catch(() => ({ playing: false, paused: false, positionMs: 0, durationMs: 0, buffering: false }));
    const front = getSendspinFront();
    const gv = front?.groups.get(gname) as any;
    return {
      state: st.paused ? "PAUSED" : st.playing ? ((st as any).buffering ? "BUFFERING" : "PLAYING") : "STOPPED",
      // [D3 2026-11-26] 0.1s 精度(原 Math.floor 整秒会让消费端每 2s 校准回拽 ≤1s)。
      position: Math.max(0, toDecisecond((st as any).displayPositionMs ?? st.positionMs)),
      duration: Math.floor(st.durationMs / 1000),
      // 实时组在则回实时(刚调过),否则回持久库值(重启后 / ug 组尚未创建)。
      volume: typeof gv?.volume === "number" ? gv.volume : persistedVolume,
      muted: !!gv?.muted,
      media: await enrichGroupCurrentMedia(groupId, gv?.current),
      updatedAt: Date.now(),
    };
  }
  if (leader.kind === "airplay") {
    // §5.5 同 pollState:桥占用时 solo 会话视图恒空,必须改从共享组泵派生
    // (否则 /v1/peers/group:<id>/status 在桥播放全程恒报 STOPPED)。
    // D2:与 pollState 同名分支同一口径 —— 桥开关开时,组内 AirPlay leader 一律从
    // 共享组泵派生(不只是 isBridgeOwned);solo 会话映射只属于 `MUSICFLOW_AIRPLAY_BRIDGE=0`
    // 回滚专线。少这一条时纯 AP 组 / 桥已建但尚未登记 owner 的瞬间会回落到设备会话,
    // 位置/状态与组时间线不一致(测试「airplay solo leader(桥开关开后)→ 从组泵派生」)。
    if (isAirplayBridgeEnabled() || isBridgeOwned(leader.id)) {
      const { sendspinGroupPoll } = await import("../sendspin/index.js");
      const gname = sendspinGroupName(groupId);
      const gst = await sendspinGroupPoll(gname).catch(() => ({ playing: false, paused: false, positionMs: 0, durationMs: 0, buffering: false }));
      return {
        state: gst.paused ? "PAUSED" : gst.playing ? ((gst as any).buffering ? "BUFFERING" : "PLAYING") : "STOPPED",
        position: Math.max(0, toDecisecond((gst as any).displayPositionMs ?? gst.positionMs)),
        duration: Math.floor(gst.durationMs / 1000),
        volume: persistedVolume,
        muted: false,
        updatedAt: Date.now(),
      };
    }
    // airplay leader(非桥占用,独立 solo cast):会话态同步取值(无会话/已结束时回设备档案态,position=0)。
    const st = getAirPlayStatus(leader.id);
    const state = st.playbackState === PlaybackState.PLAYING ? "PLAYING"
      : st.playbackState === PlaybackState.PAUSED ? "PAUSED" : "STOPPED";
    return {
      state,
      position: Math.floor(st.position || 0),
      duration: Math.floor(st.duration || 0),
      volume: persistedVolume,
      muted: !!st.muted,
      updatedAt: Date.now(),
    };
  }
  const st = await getDeviceStatus(leader.id);
  // DLNA leader 的设备音量是单机标度;组音量以 GroupManager 为准(用户调的是「组」)。
  return { ...st, volume: persistedVolume };
}

// ---- 改法4:桥路由对账(检测+摘除+warn,60s 周期;第一版不做 rebuild 重建)----
// 事实源 = activeBridgeRoutes(主进程路由登记)。两侧现状:sendspin 泵侧句柄
// (sendspinBridgeStatus)/ airplay 会话侧(bridgeStatus)。登记里没有而侧上有 →
// 单侧孤儿(历史来源:摘除吞错拆 sock、空组回收不清桥、fork 组停不清桥)。
// 宽限:孤儿连续两轮(≥60s 间隔)仍在才摘 —— 避开 bridgePrepare 成功→route.push
// 之间、rebuildBridgeRoutes 重锚定中的瞬态窗口。rebuild 触发条件另行评审,本版只摘不建。
let bridgeReconcilerTimer: NodeJS.Timeout | null = null;
/** 孤儿首见时刻(key → ms epoch):连续两轮仍在才动手。 */
const bridgeOrphanFirstSeen = new Map<string, number>();
/** 宽限窗(ms):略小于一个对账周期,保证第二轮必过线。 */
const BRIDGE_RECONCILE_GRACE_MS = 55_000;

/** 幂等启动对账定时器(60s 周期)。AP2 降级看门狗(5s)一并拉起 —— 两者共用
 *  同一个启动点(index.ts 走这里),不新增启动顺序依赖。 */
export function startBridgeRouteReconciler(intervalMs = 60_000): void {
  startBridgeDegradeWatchdog();
  if (bridgeReconcilerTimer !== null) return;
  bridgeReconcilerTimer = setInterval(() => { void reconcileBridgeRoutesOnce(); }, intervalMs);
  bridgeReconcilerTimer.unref?.();
}

export function stopBridgeRouteReconciler(): void {
  stopBridgeDegradeWatchdog();
  if (bridgeReconcilerTimer !== null) {
    clearInterval(bridgeReconcilerTimer);
    bridgeReconcilerTimer = null;
  }
}

/** 测试复位(定时器 + 孤儿首见表 + 路由表)。 */
export function resetBridgeRouteReconcilerForTest(): void {
  stopBridgeRouteReconciler();
  bridgeOrphanFirstSeen.clear();
  activeBridgeRoutes.clear();
}

/** 测试注入:直接设定活跃桥路由(仅 *.test.ts;生产路由由 playMedia/bridgeJoinMember 维护)。 */
export function setBridgeRoutesForTest(routes: Map<string, BridgeSocketSpec[]>): void {
  activeBridgeRoutes.clear();
  for (const [k, v] of routes) activeBridgeRoutes.set(k, [...v]);
}

/** 单轮对账:两侧现状 vs 路由登记,超宽限的孤儿逐侧摘除 + warn。全程 best-effort。 */
export async function reconcileBridgeRoutesOnce(): Promise<void> {
  try {
    const wantedDevices = new Set<string>();
    const wantedTokens = new Set<string>();
    for (const specs of activeBridgeRoutes.values()) {
      for (const s of specs) {
        wantedDevices.add(s.deviceId);
        wantedTokens.add(`${s.deviceId}:${s.token}`);
      }
    }
    // 事实源补全(2026-11-01 单会话断裂根因):单机伪组(`__bridge_solo:<deviceId>`)
    // 的桥路由登记在 airplay/protocolPlayer 的 soloBridgeRoutes,**不**进本文件这张
    // activeBridgeRoutes(后者只覆盖用户组)。不并入 ⇒ 单机桥在 sendspin 句柄侧与
    // airplay 会话侧都被判「孤儿」,宽限后每 ~60s 摘一次**正在播**的会话:
    // 实测 17:16:17 摘句柄 → bridge link live→idle → session 断开 reason=closed →
    // 泵空转「编码器疑似失效」,并让 QueueController 判 idle_early 切歌。
    try {
      const { listSoloBridgeRoutes } = await import("../airplay/protocolPlayer.js");
      for (const s of listSoloBridgeRoutes()) {
        wantedDevices.add(s.deviceId);
        wantedTokens.add(`${s.deviceId}:${s.token}`);
      }
    } catch { /* 桥整体关闭/模块不可用 → 沿用原判据,不放大故障 */ }
    const now = Date.now();
    const { sendspinBridgeStatus, sendspinBridgeDetach } = await import("../sendspin/index.js");
    // 侧 1:sendspin 泵侧句柄(以 deviceId 对账)
    let spin: Array<{ group: string; deviceId: string }> = [];
    try { spin = await sendspinBridgeStatus(); } catch { spin = []; }
    const seenSpin = new Set<string>();
    for (const b of spin) {
      const key = `spin:${b.group}:${b.deviceId}`;
      if (wantedDevices.has(b.deviceId)) { bridgeOrphanFirstSeen.delete(key); continue; }
      seenSpin.add(key);
      if (!reapOrphan(key, now)) continue;
      const ok = await sendspinBridgeDetach(b.group, b.deviceId).catch(() => false);
      log.warn(`[group][bridge] 对账摘除孤儿句柄: side=sendspin group=${b.group} device=${b.deviceId} detached=${ok}(路由登记无此设备)`);
    }
    for (const k of [...bridgeOrphanFirstSeen.keys()]) {
      if (k.startsWith("spin:") && !seenSpin.has(k)) bridgeOrphanFirstSeen.delete(k);
    }
    // 侧 2:airplay 会话侧(以 deviceId:token 对账 —— 同设备换 token 的旧会话也算孤儿)
    const { airplaySupervisor } = await import("../airplay/supervisor.js");
    if (airplaySupervisor.isRunning()) {
      type AirSess = { deviceId: string; token: string; unreachable?: boolean };
      let sessions: AirSess[] = [];
      try { sessions = await airplaySupervisor.rpc<AirSess[]>("bridgeStatus"); } catch { sessions = []; }
      const seenAir = new Set<string>();
      for (const s of sessions) {
        const key = `air:${s.deviceId}:${s.token}`;
        if (wantedTokens.has(`${s.deviceId}:${s.token}`)) { bridgeOrphanFirstSeen.delete(key); continue; }
        seenAir.add(key);
        if (!reapOrphan(key, now)) continue;
        await bridgeStopDevice(s.token, s.deviceId).catch(() => { /* 摘会话失败下轮重试 */ });
        log.warn(`[group][bridge] 对账摘除孤儿会话: side=airplay device=${s.deviceId} token=${s.token}(路由登记无此 token)`);
      }
      for (const k of [...bridgeOrphanFirstSeen.keys()]) {
        if (k.startsWith("air:") && !seenAir.has(k)) bridgeOrphanFirstSeen.delete(k);
      }
      // 2026-12-02:capability=none 的设备不发 timing，零心跳看门狗豁免后**没有任何**
      // 「设备还在不在」的判据（240 实证 GGMM 240A64FED051 断电 78min 仍每 2s tick，
      // 6.8h 零 TEARDOWN）。桥子进程对这类设备每 60s 做只读 RTSP OPTIONS，连续 5 次
      // 不可达即把 snapshot.unreachable 置 true；这里按组摘路由 → TEARDOWN。
      const unreachable = new Set(
        sessions.filter((s) => s.unreachable === true).map((s) => s.deviceId),
      );
      for (const dev of unreachable) {
        for (const [groupId, route] of [...activeBridgeRoutes]) {
          if (!route.some((r) => r.deviceId === dev)) continue;
          const removed = await bridgeLeaveMember(groupId, dev).catch(() => false);
          log.warn(`[group][bridge] 设备不可达摘除: group=${groupId} device=${dev} removed=${removed}(capability=none, RTSP OPTIONS 连续失败)`);
        }
      }
    }
  } catch (e) {
    log.warn(`[group][bridge] 对账轮失败(下轮重试): ${(e as Error)?.message || e}`);
  }
}

/** 宽限判定:首见登记;满宽限(连续两轮仍在)返回 true 并清除登记。 */
function reapOrphan(key: string, now: number): boolean {
  const t0 = bridgeOrphanFirstSeen.get(key);
  if (t0 === undefined) {
    bridgeOrphanFirstSeen.set(key, now);
    return false;
  }
  if (now - t0 < BRIDGE_RECONCILE_GRACE_MS) return false;
  bridgeOrphanFirstSeen.delete(key);
  return true;
}
