// 组协议播放器（MA-Only）＋ 组状态/成员工具 ＋ 桥路由编排（过渡层）。
//
// 2026-12-09 L3-a：native `GroupProtocolPlayer`（逐成员 DLNA/AirPlay cast + sendspin
// 组泵 + 桥 prepare/reentry/degrade）已整块删除。组播放由 MA 的 sync_group 承担，
// 本文件只保留三类东西：
//   ① createGroupProtocolPlayer → MA 播放器（唯一实现）；
//   ② 组状态派生（getGroupStatus）与成员在线/leader 工具（路由层与 GroupManager 共用）；
//   ③ 桥路由编排（bridgeJoinMember / bridgeLeaveMember / reconcile …）—— MA 下所有
//      入口都被 `isAirplayBridgeEnabled()=false` 短路；待 L3-b 删掉 control.ts 的
//      native 传输后，连同这些编排一并摘除。
import { getGroupManager, splitMemberId } from "./index.js";
import { isDeviceAvailable, getEffectiveBaseUrl } from "../dlna/control.js";
import { BRIDGE_SECONDARY_FAILURE_GUARD_MS } from "../airplay/rates.js";
import { getAirPlayStatus, isAirplayBridgeEnabled, isBridgeOwned, hasActiveSession, bridgePrepareDevice, bridgeStopDevice, selectAirPlayBridgeProtocol, bridgePcmFormatForDevice } from "../airplay/control.js";
import { isAirPlayDeviceDisabled } from "../deviceRegistry/airplayRecords.js";
import { bridgeSocketPath } from "../airplay/bridgeChannel.js";
import { shouldEvictDeadBridgeMember } from "../airplay/bridgeSource.js";
import { dataPlaneRehandshakeConfigFromEnv, nextDataPlaneRehandshake, type DataPlaneRehandshakeState } from "../airplay/dataPlaneLiveness.js";
import { probeAirplayAlive } from "../airplay/raopProbe.js";
import { getAirPlayDevice, rescanAirPlayDevices } from "../airplay/discovery.js";
import type { BridgeSocketSpec } from "../sendspin/bridgeAttach.js";
import { bridgeNowPlayingFromItem, type BridgeMetadataPayload } from "../airplay/metadata.js";
import { getSendspinFront, sendspinGroupBridgeSync } from "../sendspin/index.js";
import { sendspinGroupName } from "../sendspin/playerCore.js";
import { PlaybackState, type ProtocolPlayer, type QueueItem } from "../player/types.js";
import { createLogger } from "../../utils/logger.js";
import { isMaBackend } from "../ma/config.js";
import { getMaDeviceSync } from "../ma/runtime.js";
import { createMaProtocolPlayer, type MaPlaybackSource } from "../ma/player.js";
import { readMaGroupMuted } from "../ma/groupMute.js";
import { mintStableMemStreamUrl } from "../source/stableStreamToken.js";
import { randomBytes } from "node:crypto";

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
      // [2026-12-10 B 方案补齐] airplay leader 不再铸 /rest/airplay/stream：
      // 那条是 MF 自己的 ffmpeg 滤镜链，MA 拿到的只会是被 MF 处理过的字节，
      // 组的音色/编码就绕过了 MA 的 output plan（240 实测：组 mediaUri 仍是
      // /rest/airplay/stream/…，单设备却已是 /rest/membuf/…）。
      // 统一铸原始字节地址，让 MA 对 syncgroup leader 自己跑 DSP 与编码。
      // [2026-12-08 稳定地址] 与单设备 mint 同款：只铸无状态签名 URL，取字节下沉到
      // /rest/membuf/:token 请求时(预取命中 → 内存直出;miss → 回源整曲,单飞去重)。
      // 旧的「mint 时整曲下载 + 随机 token」在 MF 重启后全是死链 —— MA 每 10s 重试
      // 恒 403，MA 侧表现为整组无法播放(240 事故)。URL 只由 songId 决定 ⇒ 恒定。
      // ⚠️ 必须用传入的 baseUrl 拼对外地址，绝不用 loopbackBase()：MA 是独立容器。
      return mintStableMemStreamUrl(baseUrl, item.songId);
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

/** 组协议播放器（唯一实现）：MA-Only。
 *
 *  native `GroupProtocolPlayer`（逐成员 DLNA/AirPlay 扇出 + sendspin 组泵 + 桥路由
 *  prepare / reentry / degrade）已整块删除（2026-12-09 L3-a）。MA 的 sync_group 承担
 *  同步播放，MF 只保留组定义、队列权威与编排。签名不变，调用方无需改动。
 */
export function createGroupProtocolPlayer(groupId: string): ProtocolPlayer {
  return createMaGroupPlayer(groupId);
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
    // 组自身的 muted 在 MA 里恒为 null（syncgroup 不持有静音态，240 实测
    // syncgroup_amzkmtzh: volume_level/volume_muted 都是 null），必须从**在线成员**
    // 派生 —— 这正是旧实现恒回 false、HA 卡片与客户端「静音不回显」的根因
    // （见 ma/groupMute.ts 文件头）。
    const [st, muted] = await Promise.all([
      createMaGroupPlayer(groupId).pollState(),
      readMaGroupMuted(groupId),
    ]);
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
      muted: muted ?? false,
      updatedAt: st.updatedAt,
    };
  }
  // MA-Only（2026-12-09 L3-a）：native 泵/桥状态源已随播放器删除，
  // 非 MA 后端不再有组状态可读，回 STOPPED 兜底（调用方仅见空组快照）。
  return { state: "STOPPED", position: 0, duration: 0, volume: persistedVolume, muted: false, updatedAt: Date.now() };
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
    // 单机伪组（soloBridgeRoutes）已随 native 播放器删除（2026-12-09 L3-a），
    // activeBridgeRoutes 现在只覆盖用户组。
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
