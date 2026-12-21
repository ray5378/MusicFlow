// 音流(MusicFlow)执行引擎。
// 一条音流 = 按顺序执行的「节点」列表(trigger/target/content/playmode/volume/delay),
// 节点可拖拽排序、任意位置插入、可重复。执行时:先收集所有 target 节点目标并等待任一
// 上线,再按节点顺序逐一执行;任何节点抛错 → 整个流程中止(状态 error)。
// 旧版固定配置(targets/volume/playmode/content)已作废,不再解析。
import { randomUUID as uuidv4 } from "crypto";
import { eq, and } from "drizzle-orm";
import { db } from "../../db/index.js";
import { flows } from "../../db/schema.js";
import { getPeerManager, parsePeerId } from "../peer.js";
import { getQueueManager } from "../queueCompat.js";
import { getQueueController } from "../player/index.js";
// [A3 2026-12-10] 原 dlna/control.ts 的两个入口，改为 MA 设备视图同名语义。
import { setDlnaVolume as setDeviceVolume, refreshDlnaDevices as refreshDevices } from "../ma/dlnaDeviceView.js";
import { resolveContentSongs, songsToQueueItems } from "../content.js";
import { isFixedRecommendPlaylist, ensureHomePlaylist } from "../plugin/fixedRecommend.js";
import { toLogicalPlaylistId } from "../smartShuffle/identity.js";
import { getGroupManager, splitMemberId } from "../group/index.js";
import { checkPlayTarget } from "../playTarget.js";
import { rescanAirPlayDevices } from "../ma/airplayDeviceView.js";
import { wakeOnFlowWait } from "../ma/wake.js";
import { getMaDeviceSync } from "../ma/runtime.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("INDEX");
export type FlowPlayMode = "order" | "one" | "all" | "shuffle";
export type FlowContentType = "playlist" | "album" | "artist" | "genre";

/** 音流节点:触发 / 目标设备/组 / 播放内容 / 播放模式 / 设置音量 / 延迟。
 *  节点按 nodes 数组顺序执行,可拖拽排序、任意位置插入、可重复。 */
export type FlowNode =
  | { type: "trigger"; triggerType: "webhook" }
  | { type: "target"; targets: string[] }
  | { type: "content"; contentType: FlowContentType; id: string; name?: string; startIndex?: number }
  | { type: "playmode"; mode: FlowPlayMode }
  | { type: "volume"; value: number; windowMs?: number; pollMs?: number }
  | { type: "delay"; ms: number };

export interface FlowDefinition {
  /** 按顺序执行的节点列表。旧版 targets/volume/playmode/content 字段已作废(旧格式不再解析)。 */
  nodes: FlowNode[];
  /** 等待设备上线超时(秒);0 = 无限等待 */
  waitTimeoutSec: number;
  /** 持续扫描间隔(秒),2..60 */
  scanIntervalSec: number;
}

export interface FlowRow {
  id: string;
  token: string;
  /** 对外链接绑定的「通用播放器控制」渠道 token id;空 = 未绑定,链接不可用。 */
  tokenId: string;
  /** 归属用户 id:音流按用户划分,普通用户仅见/管自己的;管理员见全部。 */
  ownerUserId: string;
  name: string;
  definition: FlowDefinition;
  enabled: boolean;
  lastRunAt: string;
  lastRunStatus: string; // waiting|playing|success|error|timeout
  lastRunError: string;
  createdAt: string;
  updatedAt: string;
}

function isValidNode(n: any): n is FlowNode {
  if (!n || typeof n !== "object") return false;
  switch (n.type) {
    case "trigger": return n.triggerType === "webhook";
    case "target": return Array.isArray(n.targets);
    case "content": return ["playlist", "album", "artist", "genre"].includes(n.contentType) && typeof n.id === "string";
    case "playmode": return ["order", "one", "all", "shuffle"].includes(n.mode);
    case "volume": return typeof n.value === "number";
    case "delay": return typeof n.ms === "number";
    default: return false;
  }
}

function parseDef(json: string): FlowDefinition {
  try {
    const raw = JSON.parse(json || "{}");
    const nodes = Array.isArray(raw.nodes) ? raw.nodes.filter(isValidNode) : [];
    return {
      nodes,
      waitTimeoutSec: typeof raw.waitTimeoutSec === "number" ? raw.waitTimeoutSec : 0,
      scanIntervalSec: typeof raw.scanIntervalSec === "number" ? raw.scanIntervalSec : 5,
    };
  } catch {
    return { nodes: [], waitTimeoutSec: 0, scanIntervalSec: 5 };
  }
}

function rowToFlow(r: any): FlowRow {
  return {
    id: r.id,
    token: r.token,
    tokenId: r.tokenId || "",
    ownerUserId: r.ownerUserId || "",
    name: r.name,
    definition: parseDef(r.definitionJson),
    enabled: r.enabled === 1,
    lastRunAt: r.lastRunAt || "",
    lastRunStatus: r.lastRunStatus || "",
    lastRunError: r.lastRunError || "",
    createdAt: r.createdAt || "",
    updatedAt: r.updatedAt || "",
  };
}

export function listFlows(ownerUserId?: string): FlowRow[] {
  if (ownerUserId) {
    return db.select().from(flows).where(eq(flows.ownerUserId, ownerUserId)).all().map(rowToFlow);
  }
  return db.select().from(flows).all().map(rowToFlow);
}

export function getFlow(id: string, ownerUserId?: string): FlowRow | undefined {
  const cond = ownerUserId
    ? and(eq(flows.id, id), eq(flows.ownerUserId, ownerUserId))
    : eq(flows.id, id);
  const r = db.select().from(flows).where(cond).get();
  return r ? rowToFlow(r) : undefined;
}

export function getFlowByToken(token: string): FlowRow | undefined {
  const r = db.select().from(flows).where(eq(flows.token, token)).get();
  return r ? rowToFlow(r) : undefined;
}

export function createFlow(ownerUserId: string, name: string, definition: FlowDefinition, tokenId = ""): FlowRow {
  const id = `flow-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const now = new Date().toISOString();
  db.insert(flows).values({
    id,
    token: uuidv4().replace(/-/g, ""),
    tokenId,
    ownerUserId,
    name,
    definitionJson: JSON.stringify(definition),
    enabled: 1,
    createdAt: now,
    updatedAt: now,
  }).run();
  return getFlow(id, ownerUserId)!;
}

export function updateFlow(id: string, ownerUserId: string | undefined, patch: { name?: string; definition?: FlowDefinition; enabled?: boolean; tokenId?: string }): FlowRow | undefined {
  const cur = getFlow(id, ownerUserId);
  if (!cur) return undefined;
  const now = new Date().toISOString();
  db.update(flows).set({
    name: patch.name ?? cur.name,
    tokenId: patch.tokenId === undefined ? cur.tokenId : patch.tokenId,
    definitionJson: patch.definition ? JSON.stringify(patch.definition) : JSON.stringify(cur.definition),
    enabled: patch.enabled === undefined ? (cur.enabled ? 1 : 0) : patch.enabled ? 1 : 0,
    updatedAt: now,
  }).where(eq(flows.id, id)).run();
  return getFlow(id, ownerUserId);
}

export function deleteFlow(id: string, ownerUserId?: string): boolean {
  const cur = getFlow(id, ownerUserId);
  if (!cur) return false;
  db.delete(flows).where(eq(flows.id, id)).run();
  return true;
}

export function setFlowEnabled(id: string, ownerUserId: string | undefined, enabled: boolean): void {
  if (!getFlow(id, ownerUserId)) return;
  db.update(flows).set({ enabled: enabled ? 1 : 0, updatedAt: new Date().toISOString() }).where(eq(flows.id, id)).run();
}

function touchRunStatus(id: string, status: string, error: string): void {
  db.update(flows).set({
    lastRunAt: new Date().toISOString(),
    lastRunStatus: status,
    lastRunError: error,
  }).where(eq(flows.id, id)).run();
}

const running = new Set<string>();

export function isFlowRunning(id: string): boolean {
  return running.has(id);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── 目标唤醒(2026-09-25;2026-12-18 混合群组补齐)────────────────────────────
// 等待阶段每轮扫描**主动催一次发现**,全程复用既有 MA 唤醒链路(不新增拨号路径):
//   - 直连 airplay 目标 → rescanAirPlayDevices()(短命 mDNS 查询;5s 节流 + in-flight 门)
//   - 直连 dlna 目标    → refreshDevices()(刷新 DLNA 台账;没有 dlna 目标时不空转)
//   - 直连 sendspin 目标 **与群组内成员** → wakeOnFlowWait(proto, target):
//       MA `musicflow/wake` 窗口(shim 每 5s 一拍:airplay 定向 mDNS + TCP 探活喂 Added、
//       sendspin connect_to_client 重拨),30s 窗到期由下一轮循环重开,上线即提前关窗。
//     群组目标必须**展开成员**:组自己的 `available` 恒 true,而成员设备得先被发现/连上
//     才可能出声(2026-12-18 真机:混合组触发音流时全员离线,40s 后 HiVi 的 AirPlay 上电,
//     但组目标不展开 → 从没给成员开过 airplay 唤醒窗 → MA 永远发现不了它)。
//     能加入混合群组的协议只有 airplay / sendspin(DLNA 已禁止入组),DLNA 成员跳过。
const WAKE_MIN_GAP_MS = 5_000; // 直连目标旧链路节流(避免叠加轰炸 mDNS)
let lastWakeAt = 0;            // 进程级节流(多条音流共享)
let airplayRescanBusy = false; // airplay 重扫的 in-flight 门
let wakeLogged = false;        // 每次执行首轮打 info,之后降 debug(免得每 3s 刷屏)

interface FlowWakePlan {
  /** 直连 airplay 目标:走旧的整机重扫入口(有 5s 节流)。 */
  rescanAirplay: boolean;
  /** 直连 dlna 目标:等待阶段需要刷新 DLNA 台账。 */
  refreshDlna: boolean;
  /** 需要定向开唤醒窗的成员:群组内 airplay/sendspin 成员 + 直连 sendspin 目标。 */
  members: Array<{ kind: "airplay" | "sendspin"; target: string }>;
}

/** 把目标集合翻译成唤醒计划。组目标展开成员(只取能入组的 airplay/sendspin)。 */
function buildWakePlan(targets: Set<string>): FlowWakePlan {
  const plan: FlowWakePlan = { rescanAirplay: false, refreshDlna: false, members: [] };
  const devices = getMaDeviceSync()?.currentDevices ?? [];
  for (const pid of targets) {
    const p = parsePeerId(pid);
    if (!p) continue;
    if (p.kind === "airplay") {
      plan.rescanAirplay = true;
      continue;
    }
    if (p.kind === "dlna") {
      plan.refreshDlna = true;
      continue;
    }
    if (p.kind === "sendspin") {
      // 直连 sendspin:shim 按 client id / ws URL 重拨,传成员 id 即可。
      plan.members.push({ kind: "sendspin", target: p.id });
      continue;
    }
    if (p.kind !== "group") continue;
    const group = getGroupManager().get(p.id);
    for (const m of group?.memberIds ?? []) {
      const ref = splitMemberId(m);
      if (!ref) continue;
      if (ref.kind === "airplay") {
        // AirPlay 窗开在 MA universal player id 上(shim 自己按 protocol_parent_id
        // 下钻到协议子播放器);快照里查不到时退回成员 id —— shim 找不到 player
        // 会退回 provider 级 replay(全局重发现),仍能把刚上电的设备带回来。
        const dev = devices.find((d) => d.kind === "airplay" && d.deviceId === ref.id);
        plan.members.push({ kind: "airplay", target: dev?.maPlayerId || ref.id });
      } else if (ref.kind === "sendspin") {
        // Sendspin 必须传协议侧 client id(shim 的 get_client_url 只认 client id/ws URL),
        // 不能用 universal `up...` id;快照 protocolId 优先,缺省用成员 id 本身(clientId)。
        const dev = devices.find((d) => d.kind === "sendspin" && d.deviceId === ref.id);
        plan.members.push({ kind: "sendspin", target: dev?.protocolId || ref.id });
      }
    }
  }
  // 同窗口(proto:target)去重,组内重复成员/多目标叠加时只开一次。
  const seen = new Set<string>();
  plan.members = plan.members.filter((m) => {
    const key = `${m.kind}:${m.target}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return plan;
}

/** 主动唤醒目标设备(成员窗口 await 下发;直连旧链路节流 + 非阻塞)。失败静默:下一轮还会来。 */
async function wakeTargets(plan: FlowWakePlan, flowName: string): Promise<void> {
  const did: string[] = [];
  if (plan.members.length > 0) {
    const results = await Promise.allSettled(
      plan.members.map((m) => wakeOnFlowWait(m.kind, m.target)),
    );
    const opened = results.filter((r) => r.status === "fulfilled" && r.value).length;
    if (opened > 0) did.push(`成员唤醒×${opened}`);
  }
  if (plan.rescanAirplay) {
    const now = Date.now();
    if (now - lastWakeAt >= WAKE_MIN_GAP_MS) {
      lastWakeAt = now;
      if (!airplayRescanBusy) {
        airplayRescanBusy = true;
        void rescanAirPlayDevices()
          .catch(() => { /* ignore */ })
          .finally(() => { airplayRescanBusy = false; });
        did.push("airplay 重扫");
      }
    }
  }
  if (did.length === 0) return;
  if (!wakeLogged) {
    wakeLogged = true;
    log.info(`[flow ${flowName}] 等待阶段主动发现目标:${did.join(" + ")}`);
  } else {
    log.debug(`[flow ${flowName}] 等待阶段主动发现目标:${did.join(" + ")}`);
  }
}

/** 目标此刻是否「可播」。与「peer 是否 available」的区别在**群组与 AirPlay**:
 *
 *  两者的「peer 行可用」都不代表「真能出声」 —— 组行 `available` **恒 true**
 *  (peer.ts「组恒可见」的展示约定:不因成员掉线而整行不可用/消失);
 *  AirPlay 设备档案持久化,离线也仍留在列表里。
 *
 *  判据不在这里算,统一问 `playTarget.checkPlayTarget()`(单一真相源,播放层的
 *  QueueController 起播前查的是**同一个**函数):组 = 有没有在线成员;
 *  AirPlay = discovery 的 available;dlna/sendspin 乐观放行。
 *
 *  🔴 判为「未就绪」时音流**继续等待**(并持续催发现),而不是把内容投进不可播的目标 ——
 *  投进去的后果不是「静默不播」,而是 QueueController 反复 cast 失败 →
 *  `castFailStreak++` + `handleDecision("stalled")` 自我续 loop → **边失败边切歌**:
 *  2026-09-25 真机实测,组零成员 + 大歌单,6 分钟空转 787 次 `无在线成员,无法播放`,
 *  idx 从 293 被一路推到 49(视感 = 疯狂切歌)。这违背「没播放器在线就不开始播放」的
 *  长久行为,故在此拦死(等待到有 ≥1 个在线才继续)。 */
function isTargetReady(pid: string): boolean {
  return checkPlayTarget(pid).playable;
}

/**
 * 异步执行一条音流。同一时间同一流程只允许一个运行实例(重复触发直接跳过)。
 * 执行过程:
 *   1) 校验节点列表非空 + 至少一个 target 节点;
 *   2) 状态 → waiting:持续扫描(主动 refreshDevices + 读 peer 可用性),
 *      直到任一目标上线(waitTimeoutSec=0 时无限等待);
 *   3) 状态 → playing:按顺序遍历节点执行(target 并集 → content 解析+播放 →
 *      playmode / volume / delay 任意组合),任何节点失败即中止;
 *   4) 状态 → success / error / timeout,结果写回 flows 表。
 */
export async function executeFlow(flowId: string, baseUrl: string): Promise<"started" | "already-running"> {
  if (running.has(flowId)) return "already-running";
  const flow = getFlow(flowId);
  if (!flow) return "started"; // 不存在的情况由调用方处理
  running.add(flowId);
  setTimeout(() => {
    runInternal(flow.id, baseUrl).catch((e: any) => {
      log.error("流程执行失败", { flow: flow.name, err: e?.message || e });
      touchRunStatus(flow.id, "error", e?.message || "执行异常");
    }).finally(() => running.delete(flowId));
  }, 0);
  return "started";
}

async function runInternal(flowId: string, baseUrl: string): Promise<void> {
  const flow = getFlow(flowId);
  if (!flow) return;
  const def = flow.definition;
  const pm = getPeerManager();
  const qm = getQueueManager();
  const qc = getQueueController();

  const nodes = def.nodes || [];
  if (nodes.length === 0) {
    touchRunStatus(flowId, "error", "音流未配置节点(旧版固定配置已作废,请在编辑器中重新搭建节点流程)");
    return;
  }

  // 收集所有 target 节点声明的目标(并集,可多个 target 节点)。
  const declaredTargets = new Set<string>();
  for (const n of nodes) {
    if (n.type === "target") {
      for (const t of n.targets || []) {
        if (parsePeerId(t)) declaredTargets.add(t);
      }
    }
  }
  if (declaredTargets.size === 0) {
    touchRunStatus(flowId, "error", "未配置目标设备/组节点");
    return;
  }

  // 阶段 1:持续扫描等待任一目标上线(保留原等待语义)。
  touchRunStatus(flowId, "waiting", "");
  const intervalMs = Math.max(2, Math.min(60, def.scanIntervalSec || 5)) * 1000;
  const deadline = def.waitTimeoutSec > 0 ? Date.now() + def.waitTimeoutSec * 1000 : 0;
  let online: string[] = [];
  wakeLogged = false; // 本次执行的首轮唤醒打 info,之后降 debug
  while (true) {
    // 每轮重算唤醒计划:组员可能随时被用户编辑;设备快照也在变。
    const plan = buildWakePlan(declaredTargets);
    // DLNA 台账只在目标本身含 dlna 时才刷(MA-Only 下 refreshDlnaDevices 会开一个
    // 30s DLNA 唤醒窗并阻塞最多 5s 等扫描结果 —— 组目标全是 airplay/sendspin 时
    // 每轮空转它只会拖慢等待循环、对组员发现毫无帮助,还会刷无关的 DLNA 唤醒窗)。
    if (plan.refreshDlna) {
      try { await refreshDevices(); } catch { /* 扫描失败下一轮重试 */ }
    }
    // 主动催一次发现(见上方 wakeTargets 注释):混合群组按成员逐个开 airplay/sendspin
    // 唤醒窗;直连 airplay 仍走旧重扫入口(5s 节流)。
    await wakeTargets(plan, flow.name);
    // 目标解析:本机播放器对外只有 local:<userId>(临时端 ID 不外露),这里按该用户
    // 已注册的客户端实例解析成真实 peerId;客户端还没连上时保留原样下一轮再试。
    online = [...declaredTargets]
      .map((pid) => pm.resolveVisiblePeerId(pid))
      .filter((pid) => isTargetReady(pid));
    if (online.length > 0) break;
    if (deadline > 0 && Date.now() >= deadline) break;
    await sleep(intervalMs);
  }
  if (online.length === 0) {
    touchRunStatus(flowId, "timeout", `等待设备上线超时(${def.waitTimeoutSec || 0}s),未找到可用目标`);
    return;
  }

  // 阶段 2:按顺序遍历节点执行。任何节点抛错 → 整个流程中止(状态 error)。
  touchRunStatus(flowId, "playing", "");
  const activeTargets = new Set<string>(online); // 当前目标集:target 节点并集 ∩ 在线
  const nameOf = (pid: string) => pm.get(pid)?.name || pid;
  const parseOrThrow = (pid: string) => {
    const p = parsePeerId(pid);
    if (!p) throw new Error(`无效目标:${pid}`);
    return p;
  };
  try {
    for (const node of nodes) {
      switch (node.type) {
        case "trigger": {
          // 触发匹配在路由层完成(webhook token / 手动执行);节点本身无副作用,
          // 作为流程的触发声明存在(未来可扩展 schedule 等其它触发类型)。
          break;
        }
        case "target": {
          for (const pid of node.targets || []) {
            if (!activeTargets.has(pid) && isTargetReady(pid)) activeTargets.add(pid);
          }
          break;
        }
        case "content": {
          if (activeTargets.size === 0) throw new Error("播放内容节点执行时无在线目标(请把目标设备/组节点放在播放内容之前)");
          // 固定推荐歌单(今日漫游/今日推荐/本地推荐/类合等)自愈:按流程 owner 解析
          // 到其用户级物理副本,缺失或暂无内容时进程内直调插件钩子生成。
          let ensuredPlaylistId: string | null = null;
          if (node.contentType === "playlist" && isFixedRecommendPlaylist(node.id)) {
            const ensure = await ensureHomePlaylist(node.id, flow.ownerUserId);
            if (!ensure.ok) throw new Error(`推荐歌单「${node.name || node.id}」未就绪:${ensure.reason || "生成失败"}`);
            ensuredPlaylistId = ensure.physicalId || null;
          }
          const resolved = await resolveContentSongs(node.contentType || "playlist", ensuredPlaylistId || node.id, flow.ownerUserId);
          if (!resolved || resolved.rows.length === 0) {
            throw new Error(`内容解析失败:${node.name ? `「${node.name}」` : "所选内容"}无可播放歌曲`);
          }
            const items = songsToQueueItems(resolved.rows);
          // 队列来源上下文保留逻辑 id;队列归属流程 owner。
          const logicalPlaylistId = node.contentType === "playlist" ? toLogicalPlaylistId(node.id) : node.id;
          const contentContext = node.contentType === "playlist" ? `playlist:${logicalPlaylistId}` : undefined;
          for (const pid of activeTargets) {
            const parsed = parseOrThrow(pid);
            await qm.playFrom(parsed.id, items, node.startIndex || 0, baseUrl, contentContext, undefined, flow.ownerUserId);
            log.debug(`流程 ${flow.name} 已播放 ${nameOf(pid)} → 「${resolved.name}」`);
          }
          break;
        }
        case "playmode": {
          for (const pid of activeTargets) {
            const parsed = parseOrThrow(pid);
            qm.setPlayMode(parsed.id, node.mode);
          }
          break;
        }
        case "volume": {
          // 常规路径:直接发一次 SetVolume 就完事,不回读、不对账(与播放器音量接口
          // 同一条后端链路)。dlna 目标 → setDeviceVolume;group → 组内成员扇出。
          const value = Math.max(0, Math.min(100, Math.round(node.value)));
          for (const pid of activeTargets) {
            const parsed = parseOrThrow(pid);
            try {
              if (parsed.kind === "dlna") {
                await setDeviceVolume(parsed.id, value);
                log.debug(`流程 ${flow.name} 已设置音量 ${nameOf(pid)} → ${value}%`);
              } else if (parsed.kind === "group") {
                await qc.transport(parsed.id, "volume", value);
              }
            } catch (e: any) {
              log.warn(`[flow ${flow.name}] ${nameOf(pid)} 音量 ${value}% 设置失败,继续执行下一节点:${e?.message || e}`);
            }
          }
          break;
        }
        case "delay": {
          const ms = Math.max(0, Math.min(3600000, Math.round(node.ms || 0)));
          if (ms > 0) await sleep(ms);
          break;
        }
      }
    }
    touchRunStatus(flowId, "success", "");
  } catch (e: any) {
    touchRunStatus(flowId, "error", e?.message || String(e));
    log.warn(`[flow ${flow.name}] 节点执行失败:${e?.message || e}`);
  }
}