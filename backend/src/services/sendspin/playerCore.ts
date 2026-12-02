// ==================== Sendspin 播放核心(跟随真实 server 进程运行) ====================
//
// protocolPlayer(in-proc 模式)与 child 子进程(childMain)共用的推流操作核心。
// 全部函数只操作 SendspinServer/SendspinGroup 内存对象,不 import QueueController /
// PlayerController / dlna control —— 那些是主进程侧的状态,由调用方(protocolPlayer
// 或 IPC 桥)负责,保证「核心逻辑跟着真实 server 走,主进程状态留在主进程」。
//
// 从 protocolPlayer.ts / dlna/announce.ts 原样抽取(行为逐行对齐,勿改时序):
//  - playCore  : group 收尾 → 置新曲元数据 → 入组宣告 → 后台起 pump(失败清理+回调)
//  - announceCore: TTS 拉取解码 → 按组时间线逐帧推 → flush 尾帧 → 音量/成员还原
import type { QueueItem } from "../player/types.js";
import type { SendspinServer, SendspinConnection, SendspinGroup } from "./server.js";
import { pumpFor, peekPump, transferPumpTo, stopGroupPump, type SongUnplayableSink } from "./streamEngine.js";
import { syncGroupBridges, clearGroupBridges, type BridgeSocketSpec } from "./bridgeAttach.js";
import { FIRST_FRAME_LEAD_US, FRAME_MS } from "./streamEngine.js";
import { nowUs } from "./clock.js";
import { SAMPLE_RATE, CHANNELS, decodeToF32 } from "./encoding.js";
import { saveDeviceVolumeState } from "./deviceState.js";
import { DEFAULT_SENDSPIN_VOLUME } from "./deviceState.js";
import { normalizePlaybackSpeed } from "../player/playbackSpeed.js";
import { createLogger } from "../../utils/logger.js";
import { markPauseStopIssued } from "../player/pauseStopSettle.js";

const log = createLogger("Sendspin");

/** 服务未运行时的内存假组(供未连接时的幂等控制;原 protocolPlayer ephemeralMap)。 */
export interface SendspinGroupLike {
  positionMs: number;
  volume: number;
  muted: boolean;
  current: { songId: string; title?: string; artist?: string; durationMs: number } | null;
}
const ephemeralMap = new Map<string, SendspinGroupLike>();
export function ephemeralGroup(clientId: string): SendspinGroupLike {
  let g = ephemeralMap.get(clientId);
  if (!g) {
    g = { positionMs: 0, volume: DEFAULT_SENDSPIN_VOLUME, muted: false, current: null };
    ephemeralMap.set(clientId, g);
  }
  return g;
}

/** pump.play 失败回调(in-proc=打日志;child=IPC 通知主进程)。 */
export type PlayFailedSink = (clientId: string, songId: string, message: string) => void;

/** 看门狗「暂停转 stop」通知 sink(in-proc=主进程直标;child=IPC 通知主进程打标)。
 *  ⚠️ markPauseStopIssued 的 Map 在**进程内存**里,而 idle_early 复查在主进程
 *  QueueController —— fork 模式下子进程原地打标永远打不进主进程的 Map
 *  (2026-09-30 真机两次复现的根因),必须经此 sink 跨进程上报。 */
export type PauseStopIssuedSink = (clientId: string) => void;
let pauseStopSink: PauseStopIssuedSink | null = null;
export function setPauseStopSink(fn: PauseStopIssuedSink | null): void {
  pauseStopSink = fn;
}

/** 用户组 → sendspin 组名映射:与单设备组(clientId 裸名)互不碰撞。
 *  路由层/组 player/测试统一走这里,不要手拼前缀。 */
export function sendspinGroupName(userGroupId: string): string {
  return `ug:${userGroupId}`;
}

/** peerId → sendspin 组名(sendspin 设备 = 裸 clientId;用户组 = `ug:<groupId>`)。
 *  非 sendspin 系(本机 / DLNA / AirPlay)返回 null。
 *
 *  ⚠️ 返回 null **不等于**「那个端不能复用服务端的解码结果」—— 它能,而且一直都在复用:
 *  解码 + 响度归一(+ per-peer DSP)这一段是**端无关**的,服务端本来就握在手里。
 *  null 只说明那端在服务端侧**没有可移交的推送泵**(GroupPump)——DLNA / 客户端走 HTTP
 *  **拉**流,出流会话绑死在各自 socket 上;要让它们复用同一段 PCM,需要的是
 *  「多消费者共享 PCM 窗口」(见 `services/audio/buffer.ts` 已备好的骨架 + AudioBuffer
 *  的两段式管道),那是**另一套机制**,不是本文件的泵移交。别把这两件事混为一谈。 */
export function sendspinGroupNameForPeer(peerId: string): string | null {
  if (peerId.startsWith("sendspin:")) return peerId.slice("sendspin:".length);
  if (peerId.startsWith("group:")) return sendspinGroupName(peerId.slice("group:".length));
  return null;
}

// ==================== 借流(泵移交):流转时复用源端已解码的流 ====================
//
// 用户在流转播放里要的是"目标端出声的位置与流转前秒级对齐,而且是**立刻**出声"。
// sendspin 天然满足这个前提:音频是服务端**推**出去的,泵持有已解码窗口 + 时间线,
// 全部归服务端所有 —— 于是"把这条流交给另一个组"只是换个下发目标(见 GroupPump.rehost)。
//
// 与「共享解码窗口」方案的区别(重要):那条路要给窗口加多消费者读指针、引用计数、
// 按最慢者淘汰;而同一时刻只有一个组在播,移交根本不需要这些 —— 零额外 PCM 内存、
// 不多起进程。下一首由目标组自己的泵起播(`play()` 里 `groupDspFilters()` 按**新组**
// 重算),自然回到该设备独立的 DSP 链路,这正是用户要的语义。

/** 借流**规格**:移交所需的最小信息。key = **目标组名**(与 srv.groups 同一命名空间)。
 *  ⚠️ 刻意**不含**登记时刻 —— 时间戳是 TTL 的记账,不是移交语义的一部分,不该出现在
 *  `handoverCore` 这类"拿着规格干活"的签名里(曾因此让类型上说不过去)。 */
export interface BorrowSpec {
  fromGroup: string;
  /** 移交时的落点(ms):源端此刻的**可听位置**(不是已推送位置)。 */
  positionMs: number;
  /** 武装时源端正在播的歌。起播时歌不同即自动放弃(见 handoverCore)。 */
  songId: string;
}

/** 武装结果(对外形状)。字段平铺是**故意的**:它同时是 fork RPC 的载荷
 *  (`sendspinSupervisor.rpc("armBorrow", …)`),嵌一层对象只是白增序列化面。 */
export interface BorrowArmed {
  armed: boolean;
  positionMs?: number;
  songId?: string;
  reason?: string;
}

/** 登记项 = 规格 ＋ 登记时刻。`at` 只活在本模块内。 */
interface BorrowEntry {
  spec: BorrowSpec;
  at: number;
}

const armedBorrows = new Map<string, BorrowEntry>();

/** 借流允许的「落点超前」上限(ms)。超过即判定窗口太浅、放弃借流。
 *
 *  与 `borrowLandingConfirmed` 的 1.5s 容差同源:交接后本来就是以此判定"落没落位",
 *  在武装阶段提前拒掉,可省掉一次白搬泵 —— 否则落点被窗口底抬高几秒,听感跳秒,
 *  且新组还要把这段缓冲重新灌回来(BUFFERING 实测 3–5s,网络差时十几秒)。 */
const BORROW_MAX_LEAD_MS = 1_500;

/** 登记有效期。武装 → 起播是同步推进的(路由里紧挨着的两步),超时即视为陈旧 ——
 *  否则一次失败的武装会污染很久以后的一次同目标起播。 */
const BORROW_TTL_MS = 15_000;

/** 武装一次「借流」:目标组下一次起播若正好要放源端**正在播的同一首**,就把源端
 *  那条流整体移交过去(见 handoverCore)。
 *
 *  返回 `armed=false` 时调用方走既有链路(起播 → 读进度 → seek),行为与改动前一致。
 *  位置读数取**可听位置**而非已推送位置:目标端要从"用户正听到的地方"接上。
 *
 *  纯判定,不动任何状态(除登记本身)—— 故可以放心在路由里先探后起播。 */
export function armBorrowCore(
  srv: SendspinServer | null,
  targetGroup: string,
  sourceGroup: string,
  overrideMs?: number | null,
): BorrowArmed {
  log.info(`[borrow] arm target=${targetGroup} source=${sourceGroup}`);
  if (!srv) return { armed: false, reason: "no-server" };
  // ⚠️ 一律 groups.get 而**不**用 srv.group():后者会凭空建一个空组。
  const gTo = srv.groups.get(targetGroup);
  const gFrom = srv.groups.get(sourceGroup);
  if (!gTo) return { armed: false, reason: "target-group-absent" };
  if (!gFrom || gFrom === gTo) return { armed: false, reason: "source-group-absent" };
  const p = peekPump(gFrom);
  if (!p || !p.active) return { armed: false, reason: "source-not-playing" };
  if (p.busy) return { armed: false, reason: "source-starting" };
  const songId = p.playingSongId;
  if (!songId) return { armed: false, reason: "source-no-song" };
  const pos = typeof overrideMs === "number" && Number.isFinite(overrideMs) && overrideMs >= 0
    ? overrideMs
    : gFrom.positionMs;
  // 可行性:窗口退不回到可听位置时,移交只会落在窗口底(超前 BORROW_MAX_LEAD_MS 以上)
  // ⇒ 不武装,让调用方走完整起播 + 正确的 seek 落点。行为与"武装失败"同构。
  const winBase = p.readableBaseMs();
  if (winBase !== null && winBase > pos + BORROW_MAX_LEAD_MS) {
    log.info(
      `[borrow] 放弃 window-too-shallow:窗口底=${winBase}ms 可听=${Math.round(pos)}ms` +
        `(超前 ${winBase - Math.round(pos)}ms > ${BORROW_MAX_LEAD_MS}ms),走完整起播`,
    );
    return { armed: false, reason: "window-too-shallow" };
  }
  armedBorrows.set(targetGroup, {
    spec: { fromGroup: sourceGroup, positionMs: pos, songId },
    at: Date.now(),
  });
  return { armed: true, positionMs: pos, songId };
}

/** 消费登记(一次性;陈旧即作废)。返回**规格**(不含时刻)。 */
function takeBorrow(groupName: string): BorrowSpec | null {
  const e = armedBorrows.get(groupName);
  if (!e) return null;
  armedBorrows.delete(groupName);
  if (Date.now() - e.at > BORROW_TTL_MS) return null;
  return e.spec;
}

/** 起播时是否该走借流(供 playCore/playGroupCore 共用;不成立返回 null 即静默回退)。 */
function borrowFor(group: SendspinGroup, item: QueueItem): BorrowSpec | null {
  const spec = takeBorrow(group.name);
  if (!spec) return null;
  if (spec.songId !== item.songId) {
    log.info(
      `[Sendspin][handover] ${group.name} ← ${spec.fromGroup} 借流放弃 song-mismatch` +
        `(源端=${spec.songId} 本次=${item.songId}),走完整起播`,
    );
    return null;
  }
  return spec;
}

export interface HandoverResult {
  ok: boolean;
  positionMs?: number;
  reason?: string;
}

/** ★ 借流核心:把源端正在播的那条流整体交给目标组。成功即返回(调用方不得再起播)。
 *
 *  顺序上有一处不能调换:必须**先**把目标成员挂进新组并排好延迟宣告,**再**搬泵 ——
 *  pushFrame 一旦指向新组就要能立刻兑现 stream/start(协议要求宣告先于音频,见
 *  SendspinGroup.flushAnnounceFor),否则新组第一帧音频会被设备当"无流数据"丢弃,
 *  表现为目标端开口就少一小段。
 *
 *  失败一律返回 ok=false 且不改变现场(调用方回退完整起播,行为与改动前一致)。 */
export function handoverCore(
  srv: SendspinServer | null,
  spec: BorrowSpec,
  targetGroup: string,
  item: QueueItem,
  conns: SendspinConnection[],
): HandoverResult {
  if (!srv) return { ok: false, reason: "no-server" };
  const gTo = srv.groups.get(targetGroup);
  const gFrom = srv.groups.get(spec.fromGroup);
  if (!gTo) return { ok: false, reason: "target-group-absent" };
  if (!gFrom || gFrom === gTo) return { ok: false, reason: "source-group-absent" };
  const p = peekPump(gFrom);
  if (!p || !p.active) return { ok: false, reason: "source-not-playing" };
  if (p.playingSongId !== item.songId) return { ok: false, reason: "song-mismatch" };
  if (p.busy) return { ok: false, reason: "source-starting" };

  // ① 目标组旧现场清干净:它可能正放着别的(新旧两泵并存 = 双流),旧编码器(含 flac
  //    的 ffmpeg 子进程)也必须杀,否则孤儿进程。与 playCore 的收尾段逐条对齐。
  stopGroupPump(gTo);
  gTo.current = null;
  gTo.frozenDurationMs = 0;
  gTo.finishPlayback({ silentState: true });
  gTo.close();
  // ② 目标组就位(先成员 + 宣告,后搬泵 —— 见上文顺序说明)。
  for (const c of conns) {
    try { c.group = gTo; gTo.add(c); } catch { /* 单成员挂载失败不挡其余 */ }
  }
  gTo.current = {
    songId: item.songId,
    title: item.title,
    artist: item.artist,
    album: item.album,
    coverArt: item.coverArt,
    mime: item.mime,
    durationMs: (item.duration ?? 0) * 1000,
  };
  for (const c of gTo.members) {
    try { c.sendGroupUpdate(); gTo.pendingAnnounces.push(c); } catch { /* ignore */ }
  }
  // ③ 搬泵(落点由 rehost 决定并回传;移交自带落点,**调用方不得再 seek**)。
  const at = transferPumpTo(gFrom, gTo, spec.positionMs);
  if (at === null) return { ok: false, reason: "transfer-failed" };
  // ④ 源端到此为止:流的归属已经交出去了,不留半截状态(与 stopCore 同语义)。
  gFrom.current = null;
  gFrom.frozenDurationMs = 0;
  gFrom.finishPlayback();
  gFrom.close();
  log.info(
    `[Sendspin][handover] 借流成功 ${gFrom.name} → ${gTo.name} song=${item.songId} ` +
      `pos=${at}ms(源端零重建:不启 ffmpeg、不 seek、不预缓冲)`,
  );
  return { ok: true, positionMs: at };
}

/** 起播核心:对应原 ProtocolPlayer.playMedia 的「推流侧」段落。同步段执行完即返回,
 *  解码/推流在 pump 内异步进行;失败经 onPlayFailed 上抛(不 throw —— 与原行为一致,
 *  playMedia 不因解码失败阻塞 QC,清理由核心内完成)。 */
export function playCore(
  srv: SendspinServer | null,
  clientId: string,
  item: QueueItem,
  onPlayFailed: PlayFailedSink = () => {},
  /** MA `play_index(seek_position=N)` 等价通道:新流从该位置起(音源 -ss)。
   *  必须在 pump.stop() 之后装填(stop 清 pendingSeekMs 属"旧上下文丢弃"语义)。 */
  seekPositionMs?: number,
  /** Phase 3 桥接:主进程 bridgePrepare 好的 socket 规格集合。
   *  undefined = 不动既有桥(旧调用方零变化);传数组 = 同步到该集合(幂等,
   *  规格未变热复用 —— seek 重建路径靠它保持桥连接,BLK-02)。 */
  bridge?: BridgeSocketSpec[],
  /** 判死回传(2026-10-28 事故修复):推流侧把某首歌判死(`stream-truncated` 提前
   *  EOF / 完整性判官)时回调,让**主进程**也能记一次负缓存 —— 子进程的 streamFallback
   *  负缓存是 module-local Map,主进程看不见(详见 streamEngine「判死跨进程回传」段)。
   *  undefined = 沿用泵上既有回传口(seek 重建路径不重复传),与 `bridge?` 同款范式。 */
  onUnplayable?: SongUnplayableSink,
  /** S1(2026-11-01):队列下一首 songId(仅提示;泵在曲末 ≤5s 预解码下一首 PCM 写 ring)。
   *  undefined = 不预取(单曲循环 / 队列末尾 / 老调用方),行为与引入前逐字节一致。 */
  nextSongId?: string,
  /** 2026-11-04 P2:主进程 `judgePlayable` 已裁决出的源行(仅**本次新曲**复用;
   *  同曲 seek 重建仍以泵自己的记账优先)。undefined = 走完整解析(旧行为)。 */
  preferRowId?: string,
  /** 倍速(2026-11-14;0.75~2,缺省 1)。缺省时行为与引入前逐字节一致。
   *
   *  语义:泵内所有时间轴(playCursor/duration/position/pendingSeek)统一是
   *  **输出流毫秒**(音频已在解码段 atempo 压缩),`seekPositionMs` 仍是**内容毫秒**,
   *  由 `armSeek` 除以倍速后落到泵时间轴。 */
  speed?: number,
  /** P0（2026-12-01）：主进程预取命中时下发的整曲内存回环地址。给了就跳过源解析
   *  （见 streamEngine.defaultSource）；undefined = 旧行为（完整 resolve）。 */
  prefetchUrl?: string,
): void {
  clearPauseState(srv, clientId);
  if (!srv) return; // 无 server 时无推流可言(原 playMedia 在 !srv 时 throw,由调用方处理)
  const conn = srv.clients.get(clientId);
  // 同一时间线推流:组 = 以 clientId 命名的组(多客户端场景由注册层归并)。
  const g = srv.group(clientId);
  const rate = normalizePlaybackSpeed(speed ?? 1);
  (g as any).playbackRate = rate;
  // 桥同步(§2.1 并行集合,绝不进 members):先于借流/起播注册,组泵首帧即可投递。
  if (bridge) syncGroupBridges(g, bridge);
  // ★ 借流:这一首若正好是源端**正在播**的那首,就把源端那条已解码的流整体接过来
  //   —— 目标端不启 ffmpeg、不 seek、不预缓冲,首帧现成即出声。不成立即静默回退。
  //   ⚠️ 倍速(2026-11-14):借来的流是按**源端倍速**生成的 PCM，与目标端倍速不一致时
  //   直接借会"声音快慢不对但进度按目标倍速走"。倍速非 1 一律不借，走完整起播。
  const arm = rate === 1 ? borrowFor(g, item) : null;
  if (arm) {
    const r = handoverCore(srv, arm, g.name, item, conn ? [conn] : []);
    if (r.ok) return;
    log.info(`[Sendspin][handover] ${clientId} ← ${arm.fromGroup} 借流放弃(${r.reason}),走完整起播`);
  }
  const pump = pumpFor(srv, g, onUnplayable);
  // 可选调用:单测的泵替身没有该方法(倍速只是新增维度,缺省 1 时行为不变)。
  pump.setPlaybackRate?.(rate);
  pump.stop(); // 打断上一首,避免重叠推流(MA:track change 丢弃旧 PushStream)
  // MA seek_position 属于**新**流:stop 之后装填,play() 起流即带 -ss 起点。
  if (seekPositionMs != null) pump.armSeek(seekPositionMs);
  // ⚠️ 换流必须**先复位旧流**再 stream/start,两种复位方式二选一:
  //   ① `stream/end`  → 流真正结束(队列空 / stop / legacy 回退路径);
  //   ② `stream/clear` → 只清缓冲、流上下文保留(切歌 keep_stream,见下方分支)。
  // 裸发 stream/start(两者都不发)会让设备把新流塞进「旧解码上下文」——它认为
  // 扬声器已在跑,不重建 ring buffer/speaker task,新流音频无从解码 → 链路上一切
  // 正常但**无声**(2026-09-17 ESPHome 真机:重发 stream/start 后只剩 codec
  // header 一行日志)。MA 真机日志同样是复位 → `Stream Started` 成对出现。
  // 关掉旧编码器同时清掉残留分段(否则旧段字节会混进新歌首帧)—— 两种路径都要。
  g.close();
  // ★ 切歌/seek 的流生命周期(MA 权威语义:`playback.py` cancel(keep_stream=True)
  //   → `PushStream.clear()`;`player.py:1454`
  //   "The spec reserves stream/end for queue-empty, not track changes"):
  //   只发 stream/clear 清设备缓冲,**绝不 stream/end**,随后新流 stream/start
  //   只更新 codec header → gapless。旧行为(切歌也发 end)会让设备拆掉解码/
  //   扬声器上下文并看到 stopped 一闪,下一首还要完整重建流。
  //   组过 keep_stream 门禁(成员里没有 legacy)走新路径;legacy 成员在场则退回
  //   `stream/end` 档(门禁在 canKeepStream 内判定)—— 与 MA 对 legacy 客户端行为一致。
  // ★ S1(2026-11-01 真机):纯桥组 members.size===0 ⇒ canKeepStream() 恒 false,
  //   起播先走 finishPlayback ⇒ 桥收 BOUNDARY{stop} ⇒ RAOP FLUSH。
  //   [2026-11-26 删除下一首预取] 旧实现靠「本曲预取已就绪 ⇒ 改走 clearPlayback
  //   保队列」避开这次 FLUSH。真机取证(240):该捷径 39 次里 34 次触发
  //   `bridge-start-seek reason=new-session-first-delivery`(丢 15 万帧 ≈3.5s)
  //   + FLUSH + 百余次 realign,净亏;而「接续」272 次、`covered` 排空 8 次
  //   全部零触发。故整条预取路径已删,这里回到只按 canKeepStream() 判定。
  if (g.canKeepStream()) {
    g.clearPlayback();
  } else {
    // MA legacy 档(keep_stream=False):只发 `stream/end` 收尾旧流,**不报 stopped**
    // (silentState)—— 避免固件把 group/update→stopped 镜像成 IDLE 锁死后续 stream/start。
    g.finishPlayback({ silentState: true });
  }
  // 发布位置:入参是**内容毫秒**,泵时间轴是输出流毫秒(倍速已压缩音频)⇒ 除以 rate。
  g.positionMs = seekPositionMs != null ? Math.max(0, Math.round(seekPositionMs / rate)) : 0;
  g.audibleStarted = false; // 起播即回可听前,poll 报 buffering 至首帧可听
  // [P0-C] 单设备起播不具备「旧曲仍在桥侧可听」的接续语义:标记一律复位。
  g.continuityHandoff = false;
  g.continuityProgressAtMs = 0;
  // 显示位置只在**换曲**时归零:同一首的续流/重锚(曲末交接、seek 后续传)
  //   保留既有值,否则「已 pin 到时长」的显示被打回真实排空点(实测 185->176)。
  //   归属判据挂在**组**上,泵换代(新实例)不会重复清零。
  if (g.displaySongId !== item.songId) {
    g.displayPositionMs = 0;
    g.displayDepthMs = null;
    g.displayLeadMs = 0;
  }
  // 当前曲元数据进组状态:status.media / queue currentMedia 据此上报,
  // 前端与 HA 靠 media.songId 变化触发歌词/封面刷新(缺了就卡在第一首)。
  g.current = { songId: item.songId, title: item.title, artist: item.artist, album: item.album, coverArt: item.coverArt, mime: item.mime, durationMs: (item.duration ?? 0) * 1000 };
  if (conn) {
    conn.group = g;
    g.add(conn); // 成员入组,推流才真正下发
    // 起播宣告:先组状态(playing),**再** stream/start —— 对齐 aiosendspin 的
    // `group/update(playing) → stream/start`(见 MA 真机:前者先到)。此前我们
    // 反着发(stream/start 在前),组状态仍 stopped 时设备端直接忽略 stream/start,
    // 无 format 不播 → ESPHome 真机一直不进入 PLAYING 的根因在此。
    //
    // ⚠️ stream/start **不能在这里立刻发**:pump.play() 要先解析网络源 + ffmpeg
    // 解码整曲,实测耗时可达 **10s**(长曲更久)。若 stream/start 先发而首块音频
    // 10s 后才到,设备侧会在等待中丢弃该流 —— 表现为收到 `Stream Started` 但
    // **不做 codec header 处理**、扬声器不启动 = 无声(2026-09-17 真机实锤)。
    // MA 的解法(player/v1.py `_pending_stream_start`)正是把这个消息**推迟到
    // 第一块音频到达时**才发 —— 我们同样用 pump 的 onFirstFrame 回调触发。
    conn.sendGroupUpdate();
    g.pendingAnnounces.push(conn);
  }
  // 后台起播:解码→按组时间线推流。不阻塞调用方(pollState 反映进度)。
  void pump.play(item.songId, nextSongId, preferRowId).catch((e) => {
    // 无可播源等:置空 current,交 QueueController 走跳过/换源。
    // MA 对齐:失败即跳歌属过渡 —— 只发 stream/end 收尾(若 start 已发),**不报
    // stopped**(报 stopped 会让固件镜像 IDLE 并锁死下一首的 stream/start)。
    g.current = null;
    g.frozenDurationMs = 0;
    g.finishPlayback({ silentState: true });
    onPlayFailed(clientId, item.songId, (e as Error)?.message || String(e));
  });
}

/** 停止核心(原 stop():打断 pump + 清组状态 + stream/end 成对收尾)。
 *  keepCurrent=true(看门狗转 stop 专用):MA 语义「stopped/paused = 可续播」——
 *  停传输、**保留曲目元数据/位置/paused 标记**,组状态继续带着 current(设备与
 *  HA 卡片的播放帧锁定不清空);stream/end 照发(设备立即静音)。
 *  用户显式 stop 仍走默认(全清,keepCurrent=false)。 */
export function stopCore(srv: SendspinServer | null, clientId: string, keepCurrent = false): void {
  clearPauseWatchdog(clientId);
  const _pg = srv?.group(clientId);
  if (_pg && !keepCurrent) _pg.paused = false;  const g = ephemeralOrReal(srv, clientId);
  // [P0-C] 真实停止(含看门狗转 stop)一律作废接续状态。
  (g as any).continuityHandoff = false;
  (g as any).continuityProgressAtMs = 0;
  if (srv) {
    const p = pumpFor(srv, srv.group(clientId));
    p.stop();
    // 真实停止(不是 playCore 的「stop → 换歌」中间态)⇒ 跨曲状态一并作废
    // (下一首提示 / 接续锚点记账)。可选调用:单测的最小泵桩只实现
    // pause/stop/resume,没有这个方法。
    p.cancelNextTrackPrefetch?.();
  }
  if (!keepCurrent) {
    g.positionMs = 0;
    g.current = null;
    (g as any).frozenDurationMs = 0;
  }
  // 流结束 + playback_state → stopped,组状态同步给客户端(自然结束走 pump)。
  const live = srv?.group(clientId);
  if (live) live.finishPlayback();
  else srv?.clients.get(clientId)?.sendGroupUpdate();
}

/** 用户组起播核心:与 playCore 同步序(收尾旧流 → 元数据 → 入组宣告 → 后台 pump),
 *  区别是组 = 用户组名映射的共享组,成员 = 在线 conn 全集,共用一个 pump 同一时间线。
 *  各成员的 stream/start 由 pushFrame 首帧前逐个兑现(pendingAnnounces),与单设备
 *  时序一致 —— 新成员首块同样拿到真实 codec_header,不走合成回退。
 *  离线成员直接跳过(回归由重连/看门狗覆盖,不在此阻塞起播)。 */
export function playGroupCore(
  srv: SendspinServer | null,
  groupName: string,
  memberIds: string[],
  item: QueueItem,
  onPlayFailed: PlayFailedSink = () => {},
  /** MA `play_index(seek_position=N)` 等价通道(用户组重建流起点)。 */
  seekPositionMs?: number,
  /** Phase 3 桥接:主进程 bridgePrepare 好的 socket 规格集合(语义同 playCore)。 */
  bridge?: BridgeSocketSpec[],
  /** 判死回传(2026-10-28 事故修复):推流侧把某首歌判死(`stream-truncated` 提前
   *  EOF / 完整性判官)时回调,让**主进程**也能记一次负缓存 —— 子进程的 streamFallback
   *  负缓存是 module-local Map,主进程看不见(详见 streamEngine「判死跨进程回传」段)。
   *  undefined = 沿用泵上既有回传口(seek 重建路径不重复传),与 `bridge?` 同款范式。 */
  onUnplayable?: SongUnplayableSink,
  /** S1(2026-11-01):队列下一首 songId(语义同 playCore;用户组同样需要预取)。 */
  nextSongId?: string,
  /** 2026-11-04 P2:语义同 playCore(主进程裁决行透传给泵,跨进程零探测复用)。 */
  preferRowId?: string,
  /** 倍速(2026-11-14;语义同 playCore:入参内容毫秒 → 泵内输出流毫秒)。 */
  speed?: number,
  /** P0(2026-12-01):语义同 playCore —— 预取命中地址,跳过源解析。 */
  prefetchUrl?: string,
): void {
  clearPauseState(srv, groupName);
  if (!srv) return;
  const g = srv.group(groupName);
  const rate = normalizePlaybackSpeed(speed ?? 1);
  (g as any).playbackRate = rate;
  // 桥同步(§2.1 并行集合):幂等,规格未变热复用(seek 重建不拆桥,BLK-02)。
  // ⚠️ 借流/重建路径都先到这里 —— 组泵照搬,桥挂在本组,原样跟随。
  if (bridge) syncGroupBridges(g, bridge);
  // ★ 借流(见 playCore 同名段落):用户组作目标时同样适用 —— 泵照搬,成员原样。
  //   倍速非 1 不借(源端流的 PCM 速率与目标端不一致,见 playCore 说明)。
  const arm = rate === 1 ? borrowFor(g, item) : null;
  if (arm) {
    const conns = memberIds
      .map((id) => srv.clients.get(id))
      .filter((c): c is SendspinConnection => !!c);
    const r = handoverCore(srv, arm, g.name, item, conns);
    if (r.ok) return;
    log.info(`[Sendspin][handover] ${groupName} ← ${arm.fromGroup} 借流放弃(${r.reason}),走完整起播`);
  }
  const pump = pumpFor(srv, g, onUnplayable);
  pump.setPlaybackRate?.(rate);
  // ★ P2/P3(2026-11-02)接续判定必须在 stop() **之前**取:
  //  - `interrupted` = 泵还在跑 ⇒ 这次起播是**手动 next/prev/seek** 打断,旧曲没播完,
  //    天然不接续(与 D6 手动语义一致,无需把 manual 透传到泵);
  //  - `pump.continuityReady` = 上一曲**自然播完**且时间线尾仍在窗口内、且没有
  //    可采纳的 S1 预取(预取有自己的精确交接点)。
  //  ⚠️ seek 判据必须与泵的 `armSeek` 完全同源:`0` 是「从头起播」(QueueController
  //    每次 playMedia 都带 0),不是 seek —— 否则自动换歌会被误判成 seek 而不接续。
  // [P0 2026-11-24] 「自然播完但 pushLoop 还没退出」不算打断:两种情形下 pump.active
  // 都是 true,但只有真正的 stop/seek 该否定接续。240 现场 17:26:07:曲末
  // `pushLoop 退出 running=true` 与 QueueController auto-advance 之间隔了 ~350ms,
  // 旧判据把这段窗口判成「手动打断」⇒ continuity=false ⇒ 清 ring ⇒ 泵锚 contig
  // 到已清空的时间线 ⇒ 两台桥同时断粮 3 分钟(证据链见 streamEngine.continuityCommitted)。
  const interrupted = pump.active && !pump.naturalEnded;
  const continuity = !interrupted && pump.continuityReady(item.songId, seekPositionMs);
  pump.stop(); // 打断上一首,避免重叠推流
  if (seekPositionMs != null) pump.armSeek(seekPositionMs);
  // ★ 接续时**什么边界消息都不能发**:
  //  - `clearPlayback` 会 BOUNDARY{track}(airplay 侧虽保留队列仍会重锚);
  //  - `finishPlayback` 会 BOUNDARY{stop} → RAOP FLUSH,截断旧曲尾。
  //  同时 ring / 水位 / 补投定时器是**跨曲同一条时间线**,不能清(见 close 注释)。
  //  其余路径行为与改前逐字节一致(切歌/seek 只 stream/clear 绝不 stream/end)。
  if (continuity) {
    g.close({ keepBridgeDelivery: true });
  } else {
    // 关旧编码器清残留分段(与 playCore 同因:无声事故)—— 两种路径都要。
    // [2026-11-26 删除下一首预取] 旧实现只在「有可采纳预取」时 keepBridgeDelivery
    // 以保住 ring 里的下曲首帧;预取路径已删,这里无条件下清(与连续时间线的
    // `continuity` 分支互斥:走这条就说明不接续,旧曲尾本就要丢)。
    g.close({ keepBridgeDelivery: false });
    // [2026-12-02 确定性切点] seek 重建必须**立即**切割(用户要即时反馈);手动换曲
    // (startMs 缺省/0)则只登记延迟切点,由泵在「新曲首帧锚点确立」的那一拍兑现 ——
    // 与桥侧新代次 BOUNDARY 同拍,所有链路共用一个内容切割点。
    // 旧行为(此处立即 clearPlayback/finishPlayback)会让直连成员先静音、AirPlay 桥
    // 40ms~数秒后才随首帧重锚 ⇒ 用户听感「airplay 之间 / sendspin 之间都不对齐」。
    const isSeekRebuild = seekPositionMs != null && seekPositionMs > 0;
    if (isSeekRebuild) {
      // 纯桥组 canKeepStream() 恒 false ⇒ 走 legacy 档。
      if (g.canKeepStream()) {
        g.clearPlayback();
      } else {
        // MA legacy 档:只发 `stream/end` 收尾旧流,**不报 stopped**(同 playCore)。
        g.finishPlayback({ silentState: true });
      }
    } else if (typeof g.deferTrackCutover === "function") {
      g.deferTrackCutover(g.canKeepStream() ? "clear" : "end");
    } else if (g.canKeepStream()) {
      // 兼容无延迟切点的组实现(单测桩):退回旧立即切割。
      g.clearPlayback();
    } else {
      g.finishPlayback({ silentState: true });
    }
    // [P0 2026-11-24] 走非接续分支 ⇒ ring 即将被清空、旧曲尾不复存在 ⇒ 必须同步撤回
    // 泵侧的接续承诺,否则泵仍把新曲首帧锚在 contig(已被清掉的内容尾)之后 ⇒ 投递
    // 窗口内一帧都没有(`bridge-servo cand=0 firstCandVsNow=33740`)⇒ 全组断粮。
    pump.dropContinuityHandover?.();
  }
  log.info(
    `[Sendspin][continuity] group=${groupName} song=${item.songId} interrupted=${interrupted} ` +
      `continuity=${continuity}`,
  );
  // 发布位置:入参是**内容毫秒**,泵时间轴是输出流毫秒(倍速已压缩音频)⇒ 除以 rate。
  g.positionMs = seekPositionMs != null ? Math.max(0, Math.round(seekPositionMs / rate)) : 0;
  g.audibleStarted = false; // 起播即回可听前,poll 报 buffering 至首帧可听
  // [P0-C] 连续性接续:新曲锚在旧曲环尾、旧曲仍在桥侧可听 ⇒ 音频连续,
  //   不能按「可听前」报 BUFFERING(240 实测换曲窗口 34.6s/35.0s 的假 BUFFERING)。
  //   只在「接续成立 + 仍有桥在消费」时置位;audibleStarted 变 true / 非接续起播
  //   / stop / seek 时清除(见 stop*Core 与 streamEngine 的 audibleStarted 写点)。
  g.continuityHandoff = false;
  g.continuityProgressAtMs = 0;
  if (continuity && g.hasBridges?.() === true) {
    g.continuityHandoff = true;
    g.continuityProgressAtMs = Date.now();
  }
  // 显示位置只在**换曲**时归零:同一首的续流/重锚(曲末交接、seek 后续传)
  //   保留既有值,否则「已 pin 到时长」的显示被打回真实排空点(实测 185->176)。
  //   归属判据挂在**组**上,泵换代(新实例)不会重复清零。
  if (g.displaySongId !== item.songId) {
    g.displayPositionMs = 0;
    g.displayDepthMs = null;
    g.displayLeadMs = 0;
  }
  g.current = { songId: item.songId, title: item.title, artist: item.artist, album: item.album, coverArt: item.coverArt, mime: item.mime, durationMs: (item.duration ?? 0) * 1000 };
  // ★ P2 接续:对**已是成员**的直连播放器不能再推 stream/start(那会重开会话/清缓冲,
  //   把这条连续时间线上的旧曲尾一起弄丢);仍在推流的连接保持原样,只对本次真正
  //   新加入的成员排队宣告。纯桥组没有直连成员,该分支天然不命中。
  const alreadyMembers = new Set(g.members);
  for (const id of memberIds) {
    const conn = srv.clients.get(id);
    if (!conn) continue;
    conn.group = g;
    g.add(conn); // 成员入组,推流才真正下发
    // 组状态先行、stream/start 延迟到首帧前兑现:与 playCore 单成员时序逐项一致。
    conn.sendGroupUpdate();
    if (!continuity || !alreadyMembers.has(conn)) g.pendingAnnounces.push(conn);
  }
  // 后台起播:解码→按组时间线推流。不阻塞调用方(pollState 反映进度)。
  void pump.play(item.songId, nextSongId, preferRowId, prefetchUrl).catch((e) => {
    // MA 对齐:同 playCore —— 失败即跳歌属过渡,只发 stream/end,**不报 stopped**。
    g.current = null;
    g.frozenDurationMs = 0;
    // [2026-12-02] 起播失败 ⇒ 未兑现的延迟切点作废(否则会在错误的流上清缓冲)。
    g.cancelDeferredTrackCutover?.();
    g.finishPlayback({ silentState: true });
    onPlayFailed(groupName, item.songId, (e as Error)?.message || String(e));
  });
}

/** 用户组停止核心:打断 pump＋清状态＋stream/end(成员保留,下次起播复用)。
 *  Phase 3:同时**清桥**(stopGroupCore 是真正的终态停止,与 seek 重建不同 ——
 *  桥的 socket 会话由主进程编排侧 bridgeStop 回收)。 */
export function stopGroupCore(srv: SendspinServer | null, groupName: string): void {
  if (!srv) return;
  const g = srv.group(groupName);
  const p = pumpFor(srv, g);
  p.stop();
  // [P0-C] 组真实停止 ⇒ 接续状态作废。
  g.continuityHandoff = false;
  g.continuityProgressAtMs = 0;
  // 组真实停止 ⇒ 跨曲状态作废(同 stopCore;playGroupCore 的 stop→换歌中间态不动)。
  // 可选调用:单测的最小泵桩没有该方法。
  p.cancelNextTrackPrefetch?.();
  clearGroupBridges(g);
  // [2026-12-02] 真实停止 ⇒ 未兑现的延迟切点一律作废。
  g.cancelDeferredTrackCutover?.();
  g.positionMs = 0;
  g.current = null;
  g.frozenDurationMs = 0;
  g.finishPlayback();
}

export interface GroupJoinResult {
  joined: boolean;
  /** true=组正在播,新成员从直播沿入流;false=组空闲,仅登记,下次起播生效。 */
  live: boolean;
  /** 播中加入时**已回填**的 chunk 数(>0 表示新成员立刻就有音频可播,无需等水位)。 */
  backfilled?: number;
}

/** 用户组成员直播沿加入:组在播 → 新成员立即拿 stream/start＋组状态,从当前
 *  cursor 收帧(与 announce 临时入流同构,无需历史);组空闲 → 仅登记。
 *  幂等(已在组内直接返回),离线 conn 返回 joined:false。 */
export function joinGroupCore(srv: SendspinServer | null, groupName: string, clientId: string): GroupJoinResult {
  if (!srv) return { joined: false, live: false };
  const conn = srv.clients.get(clientId);
  if (!conn) return { joined: false, live: false };
  const g = srv.group(groupName);
  if (g.members.has(conn)) return { joined: false, live: !!g.current };

  // MA 对齐:add_client 第一步 `await client.ungroup()` —— **一个客户端只属于一个组**。
  // 否则 conn 仍留在旧组(另一个用户组 / 它自己的独立播放组)的 `members` 里 → 旧组
  // 继续往它推音频 = 双成员 / 双流(同一首歌卡顿 + 双声叠加;2026-09-24 复盘 §8.2 row 13)。
  // 等价于 MA 的「先退旧组再入新组」,顺带让「加入群组中止原独立会话」(选项 A)自然成立。
  const old = conn.group;
  if (old && old !== g) {
    // [P0-B] 对**刚激活**的连接不要立刻向旧组发 `stream/end` + `group/update(stopped)`:
    //   240 真机取证(2026-11-29 08:04/08:15):设备拨入→activated→迁组时若收到
    //   stopped,固件会把它当成「刚连上就被服务端拒绝」并在 20–300ms 内自断 WS,
    //   随后重拨状态机 2s 一次连拨 15 发(自我竞争)。
    //   刚激活(2s 内)或旧组是该设备自己的 solo 空组 ⇒ 只静默摘除,不发边界消息;
    //   长期有效的组成员迁移(真正在播的旧组)保持原行为(stream/end + stopped)。
    const justActivated = conn.activatedAt > 0 && Date.now() - conn.activatedAt < 2_000;
    const ownSilentSolo = old.name === clientId && !old.current;
    if (justActivated || ownSilentSolo) {
      log.info(
        `[Sendspin][joinGroup] 静默摘除旧组 group=${old.name} client=${clientId} ` +
          `justActivated=${justActivated} ownSilentSolo=${ownSilentSolo}`,
      );
    } else {
      // 旧流先收尾(stream/end 成对 + 组状态 stopped),再摘出 conn —— 与 leaveGroupCore 同序。
      try { conn.sendJson("stream/end", {}); } catch { /* ignore */ }
      try { conn.sendGroupUpdate(); } catch { /* ignore */ }
    }
    old.remove(conn);
    // 清掉旧组残留的延迟宣告,避免旧组 pushFrame 给已离组 conn 重发 stream/start(双流)。
    const pa = old.pendingAnnounces;
    let pi = pa.indexOf(conn);
    while (pi >= 0) { pa.splice(pi, 1); pi = pa.indexOf(conn); }
    conn.group = null;
    // 旧组若仅此一员(独立播放组)→ 停空转 pump + 关编码器 + 从 registry 移除
    // (与 onConnectionClosed 空组清理同因;多成员用户组不动,其余成员照常播)。
    if (old.empty) {
      pumpFor(srv, old).stop();
      old.close();
      srv.groups.delete(old.name);
    }
  }

  conn.group = g;
  g.add(conn);
  if (!g.current) return { joined: true, live: false };
  conn.sendGroupUpdate();
  // ★ 不能在加入瞬间就发 stream/start:FLAC 是块编码器(约 4096 样本 ≈ 85ms),
  //   新成员的编码器要攒满一块才吐首帧,「先宣告、后等货」会留出空窗,设备据此
  //   丢弃该流 → **播放中加入的新成员无声**(2026-09-24 真机;PCM 首批即产出,
  //   所以只有 FLAC 链路暴露)。改为挂入 pendingAnnounces,由 pushFrame 在该成员
  //   首块音频就绪时兑现 —— 与起播路径(playCore/playGroupCore)语义完全一致。
  g.pendingAnnounces.push(conn);
  // ★ late-join 回填(MA/aiosendspin `on_role_join` 的等价物,见
  //   SendspinGroup.seedLateJoin):组时间线游标领先墙钟**一整个预填充水位**
  //   (30s 档 ≈ 29s),只发未来帧会让新成员空等一个水位才出声 —— 这正是
  //   2026-09-24 真机「加入新设备要很久才发出声音」。有缓存就立刻补齐(内部按
  //   「先 stream/start、后音频」的顺序兑现宣告),没缓存就退回等首帧。
  // ⚠️ 两个可选调用都为了最小桩:`seedLateJoin` 缺席(childMain 单测的假组)当 0;
  //   `backfilled` 仅在**真的回填了**才出现在返回值里,保持既有
  //   `{joined, live}` 契约不变(两个既有测试用 toEqual 比对)。
  const backfilled = g.seedLateJoin?.(conn) ?? 0;
  return backfilled > 0 ? { joined: true, live: true, backfilled } : { joined: true, live: true };
}

/** 用户组成员摘除:给该成员发 stream/end＋组状态后移出(播中摘除不断其他成员)。
 *  按 clientId 在组成员里找(不依赖 clients 表,重连换 conn 引用仍可摘)。
 *  返回是否真的摘掉了一个成员。 */
export function leaveGroupCore(srv: SendspinServer | null, groupName: string, clientId: string): boolean {
  if (!srv) return false;
  const g = srv.group(groupName);
  for (const c of [...g.members]) {
    if (c.clientId !== clientId) continue;
    try { c.sendJson("stream/end", {}); } catch { /* ignore */ }
    try { c.sendGroupUpdate(); } catch { /* ignore */ }
    g.remove(c);
    return true;
  }
  return false;
}

/** 桥集合同步核心(Phase 5,§5.2「加入/摘除 AirPlay」):
 *  把主进程下发的桥规格同步到活跃组的 bridges(幂等;热复用语义见 syncGroupBridges),
 *  并对**新加入**的桥做 late-join ring 回填(从当前/未来内容起播,不从 0 开始)。
 *  fork 经 childMain "bridgeSync" op 下发;in-proc 由 index.ts 直调。
 *  @returns 新回填帧数总数(诊断)。 */
export function bridgeSyncCore(
  srv: SendspinServer | null,
  groupName: string,
  sockets: BridgeSocketSpec[],
  factory?: Parameters<typeof syncGroupBridges>[2],
): number {
  if (!srv) return 0;
  const g = srv.group(groupName);
  const before = new Set((g.bridgeSpecs ?? []).map((s) => s.deviceId));
  syncGroupBridges(g, sockets, factory);
  let backfilled = 0;
  for (const spec of sockets) {
    if (before.has(spec.deviceId)) continue; // 热复用句柄:已在流内,不重复回填
    backfilled += g.backfillBridge(spec.deviceId);
  }
  return backfilled;
}

// ==================== 暂停:三态广播 + 自动 stop 看门狗 ====================
//
// 对齐 MA `controllers/player_queues/controller.py:733-756` 的 `_watch_pause`:
// 暂停后先最多等 5s 让暂停落地,再等 30s;仍处于 PAUSED 才 `stop()` 回收推流资源。
// MusicFlow 的 pause 是**同步置位**(不像 MA 需等设备状态回传),故 5s 落地等待
// 可以省去 —— 直接 30s 后复查 `group.paused`,期间恢复则看门狗已被取消。
//
// ⚠️ 暂停本身**不下发任何设备命令**:协议层没有给 player 的 pause 命令,
// 清缓冲的 `stream/clear` 只归 seek/切歌(见 P2),不归暂停。

/** 暂停后自动转 stop 的时限(ms)。对齐 MA 硬编码的 30s。 */
export const PAUSE_AUTO_STOP_MS = 30_000;
/** 静态输出延迟上限(ms)。对齐 MA `CONF_SENDSPIN_STATIC_DELAY` range=(0,5000)。 */
export const STATIC_DELAY_MAX_MS = 5_000;

const pauseWatchdogs = new Map<string, ReturnType<typeof setTimeout>>();

/** 取设备**实际所属**的组。
 *  ⚠️ 不能直接用 `srv.group(clientId)`:设备一旦加入用户组,`conn.group` 指向
 *  `ug:xxx`,而 `srv.group(clientId)` 返回的是**单设备组**(name=clientId) ——
 *  两者不是同一个对象。真机实测:置位到单设备组 ⇒ sendGroupUpdate 读
 *  conn.group.paused 恒为 false ⇒ 暂停后仍报 playing(2026-09-30 修复)。
 *  未入组/离线时回退单设备组,行为与改动前一致。 */
function resolveLiveGroup(srv: SendspinServer, clientId: string): SendspinGroup {
  const conn = srv.clients.get(clientId) as (SendspinConnection & { group?: SendspinGroup }) | undefined;
  const live = conn?.group;
  // Fix-2C:conn.group 必须仍在 srv.groups 注册表(身份相同)才算 live。
  // 组关闭/回收会 groups.delete(name)(server.ts),此后 conn.group 是陈旧悬挂
  // 引用,读它 = 读已死组的 current/paused(假 IDLE/假暂停视图来源之一)。
  // 失配时先扫注册表找含此连接的 ug: 组(权威重建);找不到(如热重连中 conn
  // 尚未 rejoin)回落单设备组,与旧行为一致 —— 热重连语义不受影响:rejoin 后
  // conn.group 指回在册组,直通。仅视图层,不改组管理写路径。
  if (live && typeof live === "object" && srv.groups.get(live.name) === live) return live;
  // 仅当 conn.group 存在但注册表身份校验失败(陈旧悬挂指针)才做权威重建扫描;
  // conn 从未入组时无悬挂指针可重建,直接落单设备组(与 2C 前行为一致,
  // TTS announce 的瞬态挂载 playerCore:930 也不改变视图)——
  // 同时不强迫调用方携带 groups 注册表(最小组桩免隐式依赖)。
  if (live) {
    for (const [reGrpName, reGrp] of srv.groups) {
      if (!reGrpName.startsWith("ug:")) continue;
      // members 本就是 Set<SendspinConnection>(server.ts SendspinGroup 类字段,
      // 恒有定义;守卫 ⑦ 钉的声明),直接用正式类型,不走 as unknown 链。
      if (reGrp.members.has(conn)) return reGrp;
    }
  }
  return srv.group(clientId);
}

/** 向组内全体成员(含未入组的同名裸连接)广播一次组状态。
 *  暂停/恢复必须**主动**推一帧:否则设备只能等到下一次字段变化才看得到 paused。 */
function broadcastGroupState(srv: SendspinServer | null, clientId: string, g: SendspinGroup): void {
  const done = new Set<SendspinConnection>();
  for (const c of [...g.members]) {
    done.add(c);
    try { c.sendGroupUpdate(); } catch { /* 单台失败不连累其余 */ }
  }
  const bare = g.name ? srv?.clients.get(g.name) : undefined;
  if (bare && !done.has(bare)) {
    log.info(`[conn-group-diag] broadcast bare-repoint g=${g.name} bareClientId=${clientId}`);
    try { bare.sendGroupUpdate(); } catch { /* ignore */ }
  }
}

function clearPauseWatchdog(clientId: string): void {
  const t = pauseWatchdogs.get(clientId);
  if (t) {
    clearTimeout(t);
    pauseWatchdogs.delete(clientId);
  }
}

/** 起播路径统一清理:disarm 看门狗 + 复位 paused。
 *  ⚠️ 恢复可能走**冷起播**(coldStartResume → playMedia → playCore),那条路
 *  不经过 resumePumpCore;若不在起播入口清理,paused 与看门狗都会残留,
 *  导致「已经恢复播放了,30s 后仍被自动 stop」(2026-09-30 真机修复)。 */
function clearPauseState(srv: SendspinServer | null, id: string): void {
  clearPauseWatchdog(id);
  const g = srv?.group(id);
  if (g) g.paused = false;
  const conn = srv?.clients.get(id) as (SendspinConnection & { group?: SendspinGroup }) | undefined;
  if (conn?.group) conn.group.paused = false;
}

/** 埋暂停看门狗(30s 未恢复自动转 stop,对齐 MA `_watch_pause`)。
 *  export 仅为单测(pauseStopIpc.test.ts 直测触发路径);生产入口只有 pauseCore。 */
export function armPauseWatchdog(srv: SendspinServer | null, clientId: string): void {
  clearPauseWatchdog(clientId);
  const t = setTimeout(() => {
    pauseWatchdogs.delete(clientId);
    const g = srv ? resolveLiveGroup(srv, clientId) : null;
    if (!g || !g.paused) return; // 期间已恢复 / 已停 ⇒ 不触发
    log.info(
      `[sendspin] 暂停满 ${PAUSE_AUTO_STOP_MS / 1000}s 未恢复,自动转 stop(对齐 MA _watch_pause) client=${clientId}`,
    );
    // ⚠️ 这里**不复位 g.paused**:看门狗 stop 是「暂停超时 → 停传输」,语义仍是
    // 暂停态(stopped = 可续播,MA _watch_pause 同款)—— 保留 paused + current,
    // 设备/HA 卡片的播放帧才不会被打空(2026-09-30 真机:「播放帧直接清空了」)。
    // 看门狗转 stop 打标(见 services/player/pauseStopSettle.ts):这条 stop 是我们自己
    // 拆流产生的,**不是曲目播完**。不打标的话 QueueController 的 idle_early 复查会
    // 探到「设备确实停了」→ 放行切歌(真机观感:暂停 → 缓冲播完停几秒 → 自己切下一首)。
    // ⚠️ 打标必须落在**主进程**(复查所在):fork 模式经 sink → IPC 上报,
    // in-proc 由 index.ts 接线为直标;sink 未接线时原地打标兜底(直连场景)。
    if (pauseStopSink) pauseStopSink(clientId);
    else markPauseStopIssued(clientId);
    stopCore(srv, clientId, true);
  }, PAUSE_AUTO_STOP_MS);
  // 兜底回收不该吊住 event loop(尤其子进程退出路径)。
  (t as any).unref?.();
  pauseWatchdogs.set(clientId, t);
}

/** 静态输出延迟核心:钳制到 [0, STATIC_DELAY_MAX_MS] 后下发(带宣告门禁)。
 *  未宣告 `set_static_delay` 的设备一律不发现状,返回 false(无副作用)。 */
export function setStaticDelayCore(
  srv: SendspinServer | null,
  clientId: string,
  delayMs: number,
): boolean {
  const v = Math.min(STATIC_DELAY_MAX_MS, Math.max(0, Math.round(delayMs)));
  const g = srv ? resolveLiveGroup(srv, clientId) : null;
  if (g) g.staticDelayMs = v;
  if (!srv) return false;
  let sent = false;
  for (const c of [...(g?.members ?? [])]) {
    try { if (c.sendStaticDelay(v)) sent = true; } catch { /* 单台失败不连累其余 */ }
  }
  return sent;
}

/** 暂停核心(打断节奏循环,不断连接;恢复走 resumePumpCore)。 */
export function pauseCore(srv: SendspinServer | null, clientId: string): void {
  if (!srv) return;
  const g = resolveLiveGroup(srv, clientId);
  g.paused = true;
  pumpFor(srv, g).pause();
  // Phase 5(§5.4):暂停指示下发到桥 —— airplay 侧冻结推流(不写静音/不计
  // latePackets),与「链路死亡 stalled」区分;心跳维持,不触发 stalled 误判。
  try { g.setBridgesPaused(true); } catch { /* 单桥失败不连累 */ }
  broadcastGroupState(srv, clientId, g);
  // ⚠️ 只有「真的有曲目在播」才埋看门狗。设备未起播(队列空 / 只是挂了个暂停
  // 标记)时 pause 也会走到这里,若无条件 arm,30s 后会把一台并未在播的设备
  // 误 stop —— 240 真机实测:组内设备因此被判离线(2026-09-30 修复)。
  if (g.current) armPauseWatchdog(srv, clientId);
}

/** 恢复核心:仅在「已有推流(暂停中)」时原地恢复;冷起播由主进程侧走 playMedia。 */
export function resumePumpCore(srv: SendspinServer | null, clientId: string): void {
  if (!srv) return;
  const g = resolveLiveGroup(srv, clientId);
  clearPauseWatchdog(clientId);
  if (g.paused) {
    g.paused = false;
    broadcastGroupState(srv, clientId, g);
  }
  pumpFor(srv, g).resume();
  // Phase 5(§5.4):恢复指示。暂停 ≤45s ⇒ 桥按「继续」处理(原 A/B 不动,
  // sendAt pacing 自动 rebase,drift 由 tsUs 自然重对齐);>45s ⇒ 桥按「锚点不可达」
  // 重新锚定(bridgeSession 侧判定)。
  try { g.setBridgesPaused(false); } catch { /* 单桥失败不连累 */ }
}

/** seek 核心 —— **MA 权威语义**(controllers/player_queues/controller.py `seek` @862,
 *  逐条对齐,不自创机制):
 *    ① 先发布 (elapsed_time, last_updated) 位置对 —— `pump.seek()` 里的
 *       `group.positionMs = targetMs`(防 UI 回跳);泵空闲时同时记忆起播位置。
 *    ② `play_index(current_index, seek_position)` —— **整条流重建,且走与正常起播
 *       完全相同的路径**(playCore/playGroupCore:停旧流 → stream/end 成对 → 全新
 *       音源带 -ss 起点起流 → 新时间线锚点 now + send_ahead)。MA 没有"在跑着的
 *       流里挪指针",也没有帧边界换流;设备缓冲自然耗尽后接新流即 MA 真机行为。
 *  ⚠️ 不能只写 positionMs(旧实现):pump 主循环每帧按下标重写 positionMs,
 *  光写标记会被下一帧覆盖(进度回跳、音频原地),且不钳制 duration(拖到尾直接
 *  触发播完→跳歌/停播)。 */
export function seekCore(srv: SendspinServer | null, clientId: string, seconds: number): void {
  // 入口留痕:三条下发路径(index/childMain/protocolPlayer)最终都汇到这里,
  // 钳制结果与空闲记忆必须可见 —— 否则"拖了没反应"时分不清是没下发还是被钳制。
  const t0 = Date.now();
  if (srv) {
    const g = srv.group(clientId);
    const pump = pumpFor(srv, g);
    const cur = g.current;
    // 钳制到曲目时长(MA:`max(0, min(position, duration))`)。
    const durMs = cur?.durationMs && cur.durationMs > 0 ? cur.durationMs : null;
    const targetMs = Math.max(0, Math.round(seconds * 1000));
    const clampedMs = durMs != null ? Math.min(targetMs, durMs) : targetMs;
    log.debug(`[Sendspin][seekCore] ${clientId} 请求=${seconds.toFixed(2)}s 钳制=${(clampedMs / 1000).toFixed(2)}s 有在播=${!!cur}`);
    // ① 发布位置对 + 空闲态记忆起播位置。
    // 起播窗口内 `durationMs` 可能属于**上一首** → 此时不钳制(见 GroupPump.seek 的
    // opts.clamp),否则「切歌后立刻拖到靠后位置」会被上一首时长裁短(240:140s→114s)。
    // 收口改由本轮 play() 拿到新歌时长后完成(见 GroupPump.play 的起播期间 seek 分支)。
    const busy = pump.busy;
    // ★ 记住暂停态:GroupPump.seek 内部会 `if (paused) resume()`(为了让旧循环
    //   继续锚定新位置),再叠加下面 playCore 的完整重建流 —— 两条路都会把
    //   「暂停中拖进度」变成「开始播放」。用户语义必须是:拖动只改位置,
    //   暂停态保持不变(与 DLNA/AirPlay 一致)。故在每个返回点前恢复暂停。
    const wasPaused = !!g.paused;
    pump.seek(seconds, { clamp: !busy && !!cur });
    if (!cur) {
      // 无在播曲(空闲):位置已记忆,下一次起播消费 —— MA resume_with_position 语义。
      if (wasPaused) pauseCore(srv, clientId);
      return;
    }
    // ★ 起播窗口内(音源还没就绪,但**已有一次 play 在飞**):只记起播位置,由那次 play
    //   在音源就绪后自纠(带新起点重建一次,见 GroupPump.play 的起播期间 seek 分支)。
    //   此处**绝不能**再走 ②:两个 play 会各自 ++epoch 后互掐对方刚建好的窗口,存活者
    //   拿到零输出窗口(eof=true / decoded==baseSample)→ 被当成播完 → IDLE → 15s stalled
    //   → 从 0 重投 → frozen → 放行切歌(240 日志 12:31 实锤)。
    if (busy) {
      log.debug(`[Sendspin][seekCore] ${clientId} 起播窗口内 → 只记起播位置,不再起第二个 play`);
      // 同上:pump.seek 可能已经把暂停中的旧循环 resume 了,这里补回暂停。
      if (wasPaused) pauseCore(srv, clientId);
      return;
    }
    // ② play_index 等价:走完整起播路径重建流(同一首歌、新起点)。
    const item: QueueItem = {
      songId: cur.songId,
      title: cur.title ?? "",
      artist: cur.artist ?? "",
      album: cur.album ?? "",
      coverArt: cur.coverArt ?? "",
      mime: cur.mime ?? "",
      duration: (cur.durationMs || 0) / 1000,
    };
    const onFailed: PlayFailedSink = (cid, songId, message) => {
      // seek 重建失败绝不能静默:此前 noop 导致"拖动后无声"且无任何日志,
      // 只能靠 frozen 看门狗兜底(它会用无偏移重投,见 recoverInPlace)。
      log.error(`[Sendspin][seekCore] ${cid} 重建流失败 song=${songId}: ${message}`);
    };
    if (clientId.startsWith("ug:")) {
      const memberIds = Array.from(g.members, (m) => m.clientId).filter((id): id is string => !!id);
      // 桥透传(Phase 3,seekCore 重建必须保持桥):读本组当前生效规格原样传回,
      // syncGroupBridges 对未变规格热复用句柄(不重连,BLK-02)。
      // 可选读取:最小组桩(单测)没有 bridgeSpecs 字段 —— 与流引擎对 stub 组的可选调用风格一致
      const bridgeSpecs = g.bridgeSpecs?.length > 0 ? g.bridgeSpecs : undefined;
      // ⚠️ 位置传参共 **11** 项:8=onUnplayable、9=nextSongId、10=preferRowId、11=speed。
      //    少写一个 undefined 就会让倍速滑进 preferRowId —— seek 重建后倍速静默丢失
      //    (2026-11-25 240 真机定位:`[pump][play] ... speed=1x`,用户 1.5x 拖动即回原速;
      //     `as any` 让 tsc 抓不到这个错位,故此处按项分行并标注)。
      playGroupCore(
        srv, clientId, memberIds, item, onFailed, clampedMs, bridgeSpecs,
        undefined, // onUnplayable
        undefined, // nextSongId
        undefined, // preferRowId
        (g as any).playbackRate ?? 1, // speed
      );
    } else {
      // 位置传参共 **10** 项(与 playGroupCore 的 11 项不同,勿互抄;差在 memberIds)。
      playCore(
        srv, clientId, item, onFailed, clampedMs,
        g.bridgeSpecs?.length > 0 ? g.bridgeSpecs : undefined,
        undefined, // onUnplayable
        undefined, // nextSongId
        undefined, // preferRowId
        (g as any).playbackRate ?? 1, // speed
      );
    }
    // 暂停中 seek:重建流后立刻恢复暂停(playCore 会把 pump 的 paused 置回 false)。
    if (wasPaused) pauseCore(srv, clientId);
    log.debug(`[Sendspin][seekCore] ${clientId} 已走完整起播路径重建流 ${Date.now() - t0}ms${wasPaused ? "(保持暂停)" : ""}`);
    return;
  }
  ephemeralOrReal(srv, clientId).positionMs = Math.max(0, seconds * 1000);
  log.debug(`[Sendspin][seekCore] ${clientId} 无 server,落 ephemeral 标记 ${Date.now() - t0}ms`);
}

/** 倍速热切换核心(`docs/倍速无缝切换-设计方案-20261125.md` §5 B 组)。
 *
 *  **与 MA 的差异(刻意不「对齐」)**:MA 的 `set_playback_speed`
 *  (`controllers/player_queues/controller.py:504`)改速只能
 *  「结算旧速度墙钟 → `resume()` → `play_index()`」重开整条流 —— 它是**设备来拉**的
 *  HTTP 架构,改速必然换 URL。本项目 Sendspin 是服务端**推块 + 每块带绝对可听时刻戳**,
 * 于是可以在流内换解码源:不重建泵、不发 `stream/start|clear|end`、时间戳逐帧接续,
 * 设备端感知不到换流。该能力 MA 不具备,不要再回头按 MA 的方式做(§1.2)。
 *
 *  **返回语义**:`true` = 已把 `pendingSwap` 交给泵的 pushLoop,下一拍原子完成换源;
 *  `false` = **不可热换**(没有活泵 / 起播在飞 / 建窗失败 / 并发),调用方**必须**回落
 * 「以当前位置整泵重投」的旧路径 —— 那条路有断点,但不会重复推送已发出去的内容。
 *
 *  适用范围(§4.7):`sendspin:` 单设备与 `group:` 用户组(纯 AirPlay 桥组、
 *  AirPlay+Sendspin 混合组同属「单泵多成员」)都走这里;`dlna:` / AirPlay 直投 /
 *  本机由 `sendspinGroupNameForPeer` 在上一层拒掉,不会进本函数。 */
export async function setPlaybackRateCore(
  srv: SendspinServer | null,
  groupName: string,
  rate: number,
): Promise<boolean> {
  if (!srv) return false;
  const r = normalizePlaybackSpeed(rate);
  const g = srv.groups.get(groupName) as (SendspinGroup & { playbackRate?: number }) | undefined;
  if (!g) return false;
  // 偏好先落组:seek 重建(本文件 seekCore 的两处分派)与 poll 兜底都读这个字段。
  // ⚠️ 此刻只写它、**不动泵的 rate** 是安全的:pollCore 出口的倍率
  //   `normalizePlaybackSpeed(peekPump(g)?.playbackRate ?? g.playbackRate ?? 1)`
  //   **优先读泵**,而泵在 `pendingSwap` 提交前仍是旧倍率 ⇒ 出口
  //   `posOut = positionMs × rate` 两量同源同拍,显示不会跳(§4.3 / A12)。
  (g as any).playbackRate = r;
  const pump = peekPump(g);
  if (!pump || !pump.active) {
    log.debug(`[Sendspin][rate] ${groupName}: 无活泵,改速交回落重投 ${r}x`);
    return false;
  }
  const from = pump.playbackRate;
  // 幂等:已经是这个倍率就**什么都不做**,但必须回 true。
  // 为什么不是 false:false 的语义是「你重投吧」—— 那会白断一次流。
  // 这条路径真实存在且很常见:启动/重启后客户端回灌持久化的倍率,而主进程的
  // appliedSpeed 初值是 1,于是「再设一次 1.5x」被当成改速(240 真机 2026-11-25 实测:
  // 泵本来就是 1.5x,回落重投后 `gen=reason=track` + `newgen-skip` 白丢 984ms 音频)。
  if (Math.abs(from - r) < 1e-9) {
    log.info(`[Sendspin][rate] ${groupName}: 已是 ${r}x,无需换源(不断流)`);
    return true;
  }
  const ok = await pump.switchRate(r);
  log.info(
    `[Sendspin][rate] ${groupName}: 热换 ${from}x→${r}x ${ok ? "已提交" : "被拒(调用方回落重投)"}`,
  );
  return ok;
}

/** 把当前组音量/静音**立刻**下发给设备(MA 语义:音量由设备输出级实时施加)。
 *
 *  这是「改了群组音量要等 30s 缓冲里的旧增益播完才生效」的根治点:命令是控制面
 *  (`server/command`),不携带音频,与设备缓冲深度无关。
 *  设备未宣告 volume/mute ⇒ `syncVolume` 内部判定后不发任何命令,音量继续走编码增益
 *  (改动前行为),故调用方**不需要任何分支**。
 *  srv 为空(服务未启动/子进程不在)时无事可做 —— 等真正起播时 `SendspinGroup.add`
 *  会再对齐一次。 */
function syncVolumeNow(srv: SendspinServer | null, clientId: string): void {
  if (!srv) return;
  try {
    srv.syncVolume(srv.group(clientId));
  } catch { /* 单条命令失败不影响音量落库/推送 */ }
}

/** 音量核心:**只写组音量**(Sendspin 单设备组的权威音量标度)。
 *  ⚠️ 不可同时写 conn.volume 与 group.volume —— 旧编码增益 = 两者乘积/100,
 *  双写即平方增益(拖 50 实得 25,v3.0.32 已修)。
 *  persist=true 时同步落库(按设备持久,重连恢复);`ug:` 用户组 volume 不落库
 *  (组成员关系临时,落库只认裸设备 id);announce 播报不走本函数(临时双写不持久)。 */
export function setVolumeCore(srv: SendspinServer | null, clientId: string, vol: number, persist = true): void {
  const g = ephemeralOrReal(srv, clientId);
  g.volume = Math.min(100, Math.max(0, vol));
  if (persist && !clientId.startsWith("ug:")) {
    saveDeviceVolumeState(clientId, { volume: g.volume });
  }
  syncVolumeNow(srv, clientId);
}

/** 静音核心:组与连接两侧同置(离线重连后组标记仍有效)。落库语义同 setVolumeCore。 */
export function setMutedCore(srv: SendspinServer | null, clientId: string, muted: boolean, persist = true): void {
  const g = ephemeralOrReal(srv, clientId);
  g.muted = muted;
  const conn = srv?.clients.get(clientId);
  if (conn) conn.muted = muted;
  if (persist && !clientId.startsWith("ug:")) {
    saveDeviceVolumeState(clientId, { muted });
  }
  syncVolumeNow(srv, clientId);
}

/** 轮询核心:逻辑播放状态以「组当前曲」为准(已注册播放器在投/续播即视为播放中);
 *  连接就绪与否只影响推流可达性,不改变 QueueController 的切歌/恢复判定。 */
/** 上一次对外上报(回退检测用;仅诊断,不参与取值)。 */
const lastExit = new Map<string, { disp: number; pos: number; songId: string }>();

export function pollCore(srv: SendspinServer | null, clientId: string): { playing: boolean; paused: boolean; positionMs: number; displayPositionMs: number; durationMs: number; buffering: boolean } {
  // ⚠️ 必须读**实际所属**的组(resolveLiveGroup):设备若在用户组内,
  // srv.group(clientId) 是单设备组,其 paused/current 不反映真实播放态 ——
  // 只读它会导致暂停后仍报 playing(HA 卡片进度条不锁帧、暂停键常显"播放")。
  const g = srv ? resolveLiveGroup(srv, clientId) : (ephemeralGroup(clientId) as any);
  // [conn-group-diag] 常驻观测埋点(假 IDLE 取证):conn.group 与
  // 「真正含此连接的 ug: 组」失配时打一行 —— 失配 ⇒ playing 恒 false ⇒
  // idle_early 复查(同 pollState 源)结构性确认已停放行切歌。
  if (srv && srv.groups) {
    const diagConn = srv.clients.get(clientId) as (SendspinConnection & { group?: { name?: string } }) | undefined;
    let diagTrueUg = "-";
    for (const [diagName, diagGrp] of srv.groups) {
      if (!diagName.startsWith("ug:")) continue;
      if (diagConn && diagGrp.members.has(diagConn)) { diagTrueUg = diagName; break; }
    }
    const diagConnGrp = diagConn?.group?.name ?? "-";
    if (diagTrueUg !== "-" && diagConnGrp !== diagTrueUg) {
      log.info(`[conn-group-diag] pollCore client=${clientId} conn.group=${diagConnGrp} trueUg=${diagTrueUg} playing=${!!g.current} posMs=${g.positionMs}`);
    }
  }
  // 倍率以**泵**为准（它才是真正解码/推进时间轴的那一方）；组上的字段仅作
  // 泵尚未建立时的兜底（如进程启动后还没起播就查状态）。两者不一致会让
  // 「音频按 A 倍速生成、进度按 B 倍速显示」—— 这类错不抛异常，只能靠单一口径规避。
  const rate = normalizePlaybackSpeed(peekPump(g)?.playbackRate ?? (g as any).playbackRate ?? 1);
  const posOut = Math.round(g.positionMs * rate);
  // 显示位置 = 泵维护的 displayPositionMs(可听位置 + 粘住的桥 lead,已钳到时长)。
  //   这里是**纯读取**,不再做"历史最大值"钳位 —— 那种钳位是补丁:它挡住了曲末回退,
  //   同时也把 seek 往回拖死(进度条卡在旧值直到播过它)。真正的根因在泵侧所有权
  //   (见 streamEngine 的 displaySongId/displayLeadMs 注释)。
  const dispOut = Math.round(
    (typeof (g as any).displayPositionMs === "number" ? (g as any).displayPositionMs : g.positionMs) * rate,
  );
  // [定位 2026-11-21] 出口级回退打点:任何一次对外位置下降都留痕(带内部量),
  //   用来终结「曲末进度往回跳」的猜谜 —— 之前六种猜测全没挡住,说明还有未知路径。
  {
    const l = lastExit.get(clientId);
    const sid = String((g as any).current?.songId ?? "");
    if (l && l.songId === sid && (dispOut < l.disp - 500 || posOut < l.pos - 500)) {
      const pump = peekPump(g) as any;
      log.warn(
        `[pos-back] client=${clientId} song=${sid} disp ${l.disp}->${dispOut} pos ${l.pos}->${posOut}` +
          ` g.pos=${Math.round(g.positionMs)} g.disp=${Math.round((g as any).displayPositionMs ?? -1)}` +
          ` started=${(g as any).audibleStarted} paused=${!!g.paused}` +
          ` hasCur=${!!g.current} dur=${Math.round(((g as any).current?.durationMs ?? (g as any).frozenDurationMs ?? 0))}` +
          ` cursor=${Math.round(pump?.playCursorMs ?? -1)} bridges=${(g as any).bridges?.size ?? -1}`,
      );
    }
    lastExit.set(clientId, { disp: dispOut, pos: posOut, songId: sid });
  }
  return {
    playing: !!g.current,
    paused: !!g.paused,
    // 泵时间轴是输出流毫秒(倍速已压缩音频)⇒ 换算回内容毫秒再对外。
    positionMs: posOut,
    // durationMs 本身就是内容时长(current.durationMs / frozenDurationMs 均在写入时保留内容口径)。
    durationMs: (g as any).current?.durationMs ?? (g as any).frozenDurationMs ?? 0,
    // 可听前(静默预填充/seek 重建)报 buffering:stub 组无此字段(undefined)退化 false。
    // [P0-C] 连续性接续期间音频是连续的(旧曲仍在桥侧出声),不能报 BUFFERING;
    //   仅在「接续标记有效 + 桥投递游标仍在前进」时豁免,断粮超时后自动回到 BUFFERING。
    buffering:
      !!g.current &&
      !g.paused &&
      (g as any).audibleStarted === false &&
      !((g as any).continuityHandoffLive?.() === true),
    // 显示位置(真实 + 桥 lead);无该字段的组(未起播/旧组)用 positionMs 兜底。
    displayPositionMs: dispOut,
  };
}

/** pump 是否在推流(供主进程侧 resume 判定冷起播/原地恢复)。 */
export function pumpActiveCore(srv: SendspinServer | null, clientId: string): boolean {
  if (!srv) return false;
  // ⚠️ 同 pollCore:必须读 live group。设备入用户组后,单设备组的 pump 从未起播
  // (起播走的是 live group 的 pump),若只看单设备泵会误判"未起播"→ resume 走冷起播
  // → 从 0 重头播放(2026-09-30 真机:暂停后点播放从头开始)。
  return pumpFor(srv, resolveLiveGroup(srv, clientId)).active;
}

function ephemeralOrReal(srv: SendspinServer | null, clientId: string): { positionMs: number; volume: number; muted: boolean; current: any } {
  if (!srv) return ephemeralGroup(clientId) as any;
  return srv.group(clientId) as any;
}

// ==================== TTS 播报核心(原 announceSendspin 推流侧) ====================

export interface AnnounceProbeResult {
  /** 播报前组是否正在播(主进程据此决定 playFrom 恢复)。 */
  wasPlaying: boolean;
  /** 播报前的进度(ms,主进程恢复 seek 用)。 */
  savedPos: number;
}

/** 播报现场探针:必须在主进程 qc.deactivate **之前**调用 —— deactivate 会停流并清
 *  g.current,之后再捕获恒为「未在播/进度 0」,恢复就丢了现场。fork 模式经 RPC
 *  announceProbe 下发,in-proc 由 announce.ts 直调。 */
export function announceProbeCore(srv: SendspinServer, peerId: string): AnnounceProbeResult {
  const clientId = peerId.slice("sendspin:".length);
  const g = srv.group(clientId);
  return { wasPlaying: !!g.current, savedPos: g.current ? g.positionMs : 0 };
}

export interface AnnounceCoreOptions {
  volume?: number;
  timeoutMs?: number;
  /** 播报前进度(ms):由 announceProbeCore 在 deactivate 前捕获传入;不传则现场捕获
   *  (仅直调场景成立,主进程流程必须传)。 */
  savedPos?: number;
}

export interface AnnounceCoreResult {
  targets: number;
}

/** 播报核心:拉 TTS → 解码 → 按组时间线推帧 → flush 尾帧 → 音量/成员还原。
 *  队列冻结/恢复(playFrom/seek)是主进程状态,由调用方处理。 */
export async function announceCore(
  srv: SendspinServer,
  peerId: string,
  url: string,
  opts: AnnounceCoreOptions,
): Promise<AnnounceCoreResult> {
  const clientId = peerId.slice("sendspin:".length);
  const conn = srv.clients.get(clientId);
  const g = srv.group(clientId);

  // 现场:音量(连接+组)与进度。进度优先取探针值(主进程流程在 deactivate 前捕获,
  // 此时 g.current 已被清空);直调无探针时现场捕获兜底。无 current 则进度从 0 起。
  const savedVol = conn?.volume ?? 100;
  const savedGroupVol = g.volume;
  const savedPos = opts.savedPos ?? (g.current ? g.positionMs : 0);
  try {
    if (typeof opts.volume === "number") {
      const v = Math.max(0, Math.min(100, Math.round(opts.volume)));
      if (conn) conn.volume = v;
      g.volume = v;
    }
    // 拉 TTS → 解码 48k 立体声。外链抓取 15s 超时,失败直接进恢复流程抛错。
    const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!resp.ok) throw new Error(`TTS 拉取失败: HTTP ${resp.status}`);
    const pcm = await decodeToF32(new Uint8Array(await resp.arrayBuffer()));
    // 入组(之前没在播就没成员)+ 宣告流格式,否则帧无处下发 / 客户端无格式丢弃。
    // 播完后若是新加的则摘掉,恢复播报前成员原样。
    let joined = false;
    if (conn && !g.members.has(conn)) {
      g.add(conn);
      joined = true;
    }
    if (conn) conn.announceStream();
    try {
      // 固定 20ms 喂料(960 样本/声道):播报要短延迟出首声,粒度越小越早凑满首块。
      // MA `chunk_duration_us = 25_000` 是**稳态推流**的粒度,播报属一次性短音频,
      // 粒度取 20ms 让 libFLAC 尽快凑满 4096 样本的块(≈85ms)并回调首帧。
      // ⚠️ 此处不依赖任何编码器前瞻 —— flac 走进程内 libFLAC(`LibFlacEncoder`),
      // `process_interleaved()` 同步返回、每回调恰好一帧,flush() 只用于冲尾帧。
      const frameSamples = SAMPLE_RATE * CHANNELS * 20 / 1000;
      const endCap = g.current && g.current.durationMs > 0 ? Math.max(0, g.current.durationMs - 500) : Infinity;
      let cursor = g.timelineBaseUs;
      let firstFrame = true;
      const deadline = Date.now() + (opts.timeoutMs ?? 300000);
      for (let off = 0; off < pcm.length; off += frameSamples) {
        if (Date.now() > deadline) break;
        const slice = pcm.subarray(off, Math.min(off + frameSamples, pcm.length));
        const posMs = Math.min(savedPos + Math.round((off / frameSamples) * 20), endCap);
        g.positionMs = posMs;
        // 时间戳与曲库推流同一套模型(MA `push_stream.py:1313`):
        // 首块锚在「当时墙钟 + 组公共 send_ahead」,之后**按实际产出样本数**累加。
        // 锚点必须用与帧头同源的 send_ahead,否则 delta≠0 → 设备立即吐字节 → 断流。
        if (firstFrame) {
          firstFrame = false;
          const aheadUs = g.commonSendAheadUs();
          cursor = nowUs() + BigInt(Math.max(aheadUs, FIRST_FRAME_LEAD_US));
        }
        const produced = Number(await g.pushFrame(cursor, slice)) || 0;
        cursor += BigInt(Math.round(((produced > 0 ? produced : Math.floor(slice.length / CHANNELS)) / SAMPLE_RATE) * 1_000_000));
        g.timelineBaseUs = cursor;
        await new Promise((r) => setTimeout(r, 20));
      }
      // 逼出编码器内部尚未吐出的尾帧:不 flush 则短播报可能一帧都没出去;
      // 顺带让首段拿到真实 STREAMINFO。
      for (const c of [...g.members]) {
        const enc = g.encoderFor(c);
        if (!enc.flush) continue;
        try {
          const tail = await enc.flush();
          for (const ck of tail) {
            if (!ck?.data || ck.data.length === 0) continue;
            c.sendAudio(cursor, ck.data);
            cursor += BigInt(Math.round(((ck.frameSamples ?? 0) / SAMPLE_RATE) * 1_000_000));
          }
        } catch { /* 尾帧失败不影响主流程 */ }
      }
      g.timelineBaseUs = cursor;
    } finally {
      if (joined && conn) g.remove(conn);
    }
    if (conn) conn.volume = savedVol;
    g.volume = savedGroupVol;
    // 播报期间音量被临时改过(见上 `g.volume = v`),这里是**直接还原赋值**、绕过
    // setVolumeCore ⇒ 必须显式补发一次命令,否则设备停在播报音量上再也回不来。
    syncVolumeNow(srv, clientId);
    return { targets: 1 };
  } catch (e) {
    // 失败也要把现场还原(音量/成员),否则播报一次失败永久改音量。
    if (conn) conn.volume = savedVol;
    g.volume = savedGroupVol;
    syncVolumeNow(srv, clientId);
    throw e;
  }
}
