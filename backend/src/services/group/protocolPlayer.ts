// 组协议播放器（MA-Only）＋ 组状态/成员工具。
//
// 2026-12-09 L3-a：native `GroupProtocolPlayer`（逐成员 DLNA/AirPlay cast + sendspin
// 组泵 + 桥 prepare/reentry/degrade）已整块删除。组播放由 MA 的 sync_group 承担，
// 本文件只保留两类东西：
//   ① createGroupProtocolPlayer → MA 播放器（唯一实现）；
//   ② 组状态派生（getGroupStatus）与成员在线/leader 工具（路由层与 GroupManager 共用）；
//
// 2026-12-10 L3-b-2：桥路由编排（activeBridgeRoutes / bridgeJoinMember /
// bridgeLeaveMember / degrade / reentry / reconcile …）已整块删除。它们只服务
// native 桥（MF 自建 airplay 子进程 + sendspin 组泵），MA 下 `isAirplayBridgeEnabled()`
// 恒 false 早已全部短路，属死路。现在本文件只剩 ① 与 ②。
import { getGroupManager, splitMemberId } from "./index.js";
import { isDeviceAvailable } from "../dlna/control.js";
import { getAirPlayStatus, isBridgeOwned, hasActiveSession } from "../airplay/control.js";
import { isAirPlayDeviceDisabled } from "../deviceRegistry/airplayRecords.js";
import { getAirPlayDevice, rescanAirPlayDevices } from "../airplay/discovery.js";
import { getSendspinFront } from "../sendspin/index.js";
import { PlaybackState, type ProtocolPlayer } from "../player/types.js";
import { createLogger } from "../../utils/logger.js";
import { isMaBackend } from "../ma/config.js";
import { getMaDeviceSync } from "../ma/runtime.js";
import { createMaProtocolPlayer, type MaPlaybackSource } from "../ma/player.js";
import { readMaGroupMuted } from "../ma/groupMute.js";
import { mintStableMemStreamUrl } from "../source/stableStreamToken.js";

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
