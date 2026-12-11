// ==================== 定期孤儿清理 ====================
//
// 目标:把「只增不删」的常驻 Map 收进有界空间。以「设备持久化表(含离线/禁用)
// + 播放器组 + 用户表」为合法 key 集合,定期删除各模块残留的孤儿 key(设备删了、
// 组删了、playerId 变了等),防长期运行内存无界增长。
//
// 与 memory/reclaim(空闲清缓存)互补:这里不依赖空闲,固定 10 分钟一轮兜底;
// 与 peer.ts 的 reconcile(设备→peer 列表)同模式,但覆盖到 eventing/QueueController/
// PlayerController 内部表。
import { getCachedDevices } from "../deviceRegistry/index.js";
import { getEventManager } from "../dlnaEventing.js";
import { getGroupManager } from "../group/index.js";
import { getAirPlayDevices } from "../deviceRegistry/airplayDevices.js";
import { getPlayerController, getQueueController } from "../player/index.js";
import { getPeerManager } from "../peer.js";
import { listKnownDeviceIds } from "../deviceRegistry/deviceState.js";
import { sweepScrobbleDedupe } from "../../plugins/scrobblers.js";
import { db } from "../../db/index.js";
import { users } from "../../db/schema.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("ORPHAN-PRUNE");

const ORPHAN_PRUNE_INTERVAL_MS = 10 * 60 * 1000; // 10 分钟一轮

/** 启动定期孤儿清理。在 index.ts 启动时调用一次。 */
export function startOrphanPruner(): void {
  // 启动后 1 分钟先跑一轮(此时设备表/组已 loadFromDb),之后每 10 分钟一轮。
  setTimeout(() => { try { pruneOrphansOnce(); } catch (e: any) { log.error("首次清理出错", { err: e?.message || e }); } }, 60_000);
  setInterval(() => { try { pruneOrphansOnce(); } catch (e: any) { log.error("清理出错", { err: e?.message || e }); } }, ORPHAN_PRUNE_INTERVAL_MS);
}

/** 执行一轮孤儿清理(供测试直接调用)。 */
export function pruneOrphansOnce(): void {
  // AirPlay 设备也注册了 QueueController/PlayerController 播放器,必须并入合法集合,
  // 否则每 10 分钟一轮的清理会把 airplay:<id> 当作孤儿删掉,导致播放中断。
  const airplayIds = getAirPlayDevices().map((d) => d.id);
  const deviceIds = new Set([...getCachedDevices().map((d) => d.id), ...airplayIds]);
  const groupIds = new Set(getGroupManager().list().map((g) => g.id));
  const userIds = new Set(db.select().from(users).all().map((u) => u.id));
  // Sendspin 客户端同理:裸 clientId 作 QueueController key 且有独立队列,
  // 不并入合法集合会被当孤儿删掉(播放中直接掐断,表现为"播完一首就停")。
  // 合法集合 = peer 注册表(deviceId 即裸 clientId,见 peer.registerSendspin)
  //          ∪ 持久设备档案(sendspin_device_state,全部行——disabled 列已退役 DROP)。
  // 只认 peer 注册表是不够的:设备断连后 peer 行虽不再被删(只置 available=false),
  // 但重启后到设备重连前这段时间里 registry 里没有它 —— 那时它的队列/播放器条目仍会
  // 被当孤儿清掉。持久档案是「这台设备存在过」的底表(只在解绑时删除),必须并入。
  const sendspinIds = new Set<string>();
  const sendspinPeerIds: string[] = [];
  for (const p of getPeerManager().list()) {
    if (p.kind === "sendspin" && p.deviceId) {
      sendspinIds.add(p.deviceId);
      sendspinPeerIds.push(p.peerId);
    }
  }
  for (const clientId of listKnownDeviceIds()) {
    if (sendspinIds.has(clientId)) continue;
    sendspinIds.add(clientId);
    sendspinPeerIds.push(`sendspin:${clientId}`);
  }
  for (const id of sendspinIds) deviceIds.add(id);

  getEventManager().pruneOrphans(deviceIds);
  getQueueController().pruneOrphans(deviceIds, groupIds);

  // PlayerController 的 key 是 playerId(local:<uid>[:<clientId>] / dlna:<deviceId> /
  // group:<groupId> / airplay:<deviceId> / sendspin:<clientId>)。
  // 本机播放器现在每个客户端实例一条(local:<uid>:<clientId>),必须把**已注册的**
  // 那些也放进合法集合,否则每 10 分钟一轮的清理会把正在播的实例当孤儿删掉。
  const playerIds = new Set<string>();
  for (const uid of userIds) playerIds.add(`local:${uid}`);
  for (const p of getPeerManager().list()) {
    if (p.kind === "local") playerIds.add(p.peerId);
  }
  for (const did of deviceIds) playerIds.add(`dlna:${did}`);
  for (const did of airplayIds) playerIds.add(`airplay:${did}`);
  for (const gid of groupIds) playerIds.add(`group:${gid}`);
  for (const pid of sendspinPeerIds) playerIds.add(pid);
  getPlayerController().pruneOrphans(playerIds);

  sweepScrobbleDedupe();
}
