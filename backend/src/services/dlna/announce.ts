// 播报(announcement)服务 —— 供 HA 的 media_player.play_media(announce: true) 使用。
//
// 语义:临时打断当前播放,放一段外部音频(通常是 TTS),放完自动回到原来的歌
// 和原来的进度。HA 里这是最常用的自动化动作之一("有人按门铃了""洗衣机好了")。
//
// 为什么要单独一个编排层,而不是直接 SetAVTransportURI:
//   1. 队列自动推进会捣乱。播报结束时设备进入 STOPPED,QueueController 的
//      PlaybackTracker 会把它当成"这首放完了"从而自动切下一首。所以播报全程
//      必须先 deactivate 队列,结束后再由我们主动恢复。
//   2. 现场要完整保存:播放状态 + 进度 + 音量。播报音量通常要临时调高,
//      结束后必须还原,否则用户音乐会一直停在播报音量上。
//   3. 组播报要并发下发到全部成员,且每台设备的现场独立保存。
//
// 并发保护:同一 peer 同时只允许一个播报在跑(第二个直接拒绝),否则两次播报
// 会互相把对方保存的"原始现场"覆盖掉,最后恢复出一个错误的状态。
import {
  getDevice,
  getDeviceStatus,
  setDeviceVolume,
  playUriOnDevice,
  waitUntilStopped,
  getEffectiveBaseUrl,
} from "./control.js";
import { getQueueController } from "../player/index.js";
import { getGroupManager, splitMemberId } from "../group/index.js";
import {
  getAirPlayStatus,
  setAirPlayVolume,
  castToAirPlayDevice,
  bridgeAnnounceDevice,
  bridgeAnnounceStopDevice,
  isBridgeOwned,
  selectAirPlayBridgeProtocol,
} from "../airplay/control.js";
import { PlaybackState } from "../player/types.js";
import { isMaBackend } from "../ma/config.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("ANNOUNCE");

interface SavedState {
  deviceId: string;
  volume: number;
  wasPlaying: boolean;
  position: number;
}

const running = new Set<string>();

export function isAnnouncing(peerId: string): boolean {
  return running.has(peerId);
}

/** 播报目标：命名空间 id 拆解后的 (kind, deviceId)。 */
interface AnnounceTarget {
  kind: "dlna" | "sendspin" | "airplay";
  deviceId: string;
}

/** peerId → 目标清单。group 展开**全部**成员（三种协议都保留，不再只挑 DLNA）。
 *
 * 历史 bug（2026-12-09 修）：旧 resolveTargets 用 getDevice(memberId) 过滤，而
 * player_groups.memberIds 存的是命名空间 id（`dlna:<id>` / `airplay:<id>` /
 * `sendspin:<id>`，见 group/index.ts:91），带前缀查裸 id 的设备表必然落空 ⇒ 组播报
 * 直接报「该播放器不支持播报」，且 airplay/sendspin 成员永远收不到播报。 */
function resolveAnnounceTargets(peerId: string): AnnounceTarget[] {
  const asTarget = (kind: string, deviceId: string): AnnounceTarget =>
    ({ kind: kind as AnnounceTarget["kind"], deviceId });
  if (peerId.startsWith("group:")) {
    const g = getGroupManager().get(peerId.slice(6));
    return (g?.memberIds ?? [])
      .map((m) => splitMemberId(m))
      .filter((m): m is NonNullable<ReturnType<typeof splitMemberId>> => !!m)
      .map((m) => asTarget(m.kind, m.id));
  }
  // 单设备 peerId 必须是命名空间形态；裸 id / local: 不是可播报的 peerId（组内例外，
  // 见上面的 group 分支 —— 那里裸 id 是历史数据，按 DLNA 照播）。
  const prefixed: Array<[string, AnnounceTarget["kind"]]> = [
    ["dlna:", "dlna"],
    ["sendspin:", "sendspin"],
    ["airplay:", "airplay"],
  ];
  for (const [prefix, kind] of prefixed) {
    if (peerId.startsWith(prefix)) {
      const id = peerId.slice(prefix.length);
      return id ? [{ kind, deviceId: id }] : [];
    }
  }
  return [];
}

/** 并发键：peerId 本身 + 每个成员的命名空间 id。
 *  组播报期间组内成员被单独调用会被拒 —— 否则两次播报互相覆盖对方保存的现场。 */
function announceLockKeys(peerId: string, targets: AnnounceTarget[]): string[] {
  return [...new Set([peerId, ...targets.map((t) => `${t.kind}:${t.deviceId}`)])];
}

export interface AnnounceOptions {
  peerId: string;
  url: string;
  /** 播报音量(0-100)。不传则沿用设备当前音量。 */
  volume?: number;
  /** 播报最长等待时间,超时后强制进入恢复流程。 */
  timeoutMs?: number;
}

export async function announceOnPeer(opts: AnnounceOptions): Promise<{ targets: number }> {
  const { peerId, url } = opts;
  if (!/^https?:\/\//i.test(url)) throw new Error("播报 URL 必须是 http(s) 绝对地址");

  const targets = resolveAnnounceTargets(peerId);
  if (targets.length === 0) throw new Error("该播放器不支持播报");

  // 并发保护提到最外层：四类目标（dlna/sendspin/airplay / group 混合）共用一套锁。
  const locks = announceLockKeys(peerId, targets);
  if (locks.some((k) => running.has(k))) throw new Error("该播放器正在播报中");
  for (const k of locks) running.add(k);
  try {
    // MA-only（2026-12-09 四类目标统一）：MA 下桥不建（group/protocolPlayer.ts:952 直接
    // createMaGroupPlayer）、native 控制面早返回，因此 {dlna,sendspin,airplay}×{单设备,群组}
    // 全部收敛到同一套 MA 原语编排 —— 不再按 peerId 前缀分叉出可达性不同的通道。
    if (isMaBackend()) return await announceViaMa(peerId, targets, opts);
    return await announceNative(peerId, targets, opts);
  } finally {
    for (const k of locks) running.delete(k);
  }
}

/** 非 MA：原生通道（AirPlay 桥 duck / sendspin 原生推流 / DLNA 逐设备替换）。
 *  MA-only 架构下仅作回退；它与 MA 分支互斥，改动互不影响。 */
async function announceNative(
  peerId: string,
  list: AnnounceTarget[],
  opts: AnnounceOptions,
): Promise<{ targets: number }> {
  const { url } = opts;

  // 单 AirPlay（仅限单设备 peerId）：桥占用且在播 → duck 混音（不断流）；否则 native RAOP 会话替换。
  // 注意 list.length === 1 **不等于**单设备 —— 组只有一个成员时也是 1，必须排除 group:，
  // 否则单成员组会绕过组级通道，直接对成员起独立 cast（组时间线被打断）。
  const isSinglePeer = !peerId.startsWith("group:");
  if (isSinglePeer && list.length === 1 && list[0].kind === "airplay") {
    const deviceId = list[0].deviceId;
    // 组内成员:队列 active 在 group:<id> 上,单看 airplay:<id> 会误判为 idle。
    const qc0 = getQueueController();
    const active = qc0.activeGroupOfDevice?.(deviceId) != null || qc0.snapshot(peerId).isActive;
    // P2 F04:桥占用且 RAOP 时优先 duck 混音 —— 不 deactivate、不重建会话。
    if (active && isBridgeOwned(deviceId) && selectAirPlayBridgeProtocol(deviceId) === "raop") {
      try {
        const r = await announceAirPlayBridge(opts);
        if (r) return r;
      } catch (e: any) {
        log.warn(`[announce] 桥公告混音失败,回退独立播报:${e?.message || e}`);
      }
    }
    return await announceAirPlay(opts);
  }

  // 单 sendspin：原生推流管线（MA 下不会走到这里 —— 见 announceOnPeer 的 MA 分支）。
  // 同上：排除单成员组，否则组队列语义（qc.snapshot(group:g1)）会被当成单机处理。
  if (isSinglePeer && list.length === 1 && list[0].kind === "sendspin") {
    return await announceSendspin(opts);
  }

  // [P2 E09] 组级公告:组在播且成员**全部**是桥占用的 RAOP AirPlay 时,与 F04 单设备
  // 同语义走桥 duck 混音 —— 不 deactivate 队列、不重建会话,组时间线不中断。
  if (peerId.startsWith("group:")) {
    const group = getGroupManager().get(peerId.slice(6));
    const ids = group?.memberIds ?? [];
    const airplayIds = ids.filter(m => m.startsWith("airplay:")).map(m => m.slice(8));
    const allAirplayBridges = ids.length > 0
      && airplayIds.length === ids.length
      && airplayIds.every(d => isBridgeOwned(d) && selectAirPlayBridgeProtocol(d) === "raop");
    const snap0 = allAirplayBridges ? getQueueController().snapshot(peerId) : null;
    if (allAirplayBridges && snap0?.isActive && snap0.currentIndex >= 0) {
      const r = await announceGroupBridge(airplayIds, opts);
      if (!r) throw new Error("组播报失败:成员桥会话不可用");
      return r;
    }
  }

  // 其余：DLNA 逐设备 native 替换（历史路径）。非 MA 混合组里的 airplay/sendspin 成员
  // 没有 native 播报回退 —— 明确只覆盖 DLNA 并留日志，不静默漏播。
  const targets = list.filter(t => t.kind === "dlna" && !!getDevice(t.deviceId)).map(t => t.deviceId);
  if (targets.length === 0) throw new Error("该播放器不支持播报");
  if (targets.length !== list.length) {
    log.warn(`[announce] 非 MA 模式:仅对 ${targets.length}/${list.length} 个可发声 DLNA 成员播报(混合组里的 airplay/sendspin 与离线成员跳过)`);
  }

  const qc = getQueueController();
  const snap = qc.snapshot(peerId);
  const wasActive = snap.isActive && snap.currentIndex >= 0;

  try {
    // 1) 保存现场。逐台设备独立保存 —— 组里各成员音量可以不一样。
    const saved: SavedState[] = [];
    await Promise.all(targets.map(async (deviceId) => {
      try {
        const st = await getDeviceStatus(deviceId);
        saved.push({
          deviceId,
          volume: st.volume,
          wasPlaying: st.state === "PLAYING",
          position: st.position,
        });
      } catch {
        saved.push({ deviceId, volume: 0, wasPlaying: false, position: 0 });
      }
    }));

    // 2) 冻结队列自动推进。播报结束设备会 STOPPED,不冻结的话会被误判成切歌。
    if (wasActive) qc.deactivate(peerId);

    // 3) 调播报音量 → 播 → 等播完。任一台失败不影响其余设备。
    //    setDeviceVolume 自带「回读确认 + 重发」,此处检查各设备音量是否真正就位,
    //    未确认的记入日志(播报继续,不中断)。
    if (typeof opts.volume === "number") {
      const v = Math.max(0, Math.min(100, Math.round(opts.volume)));
      const volResults = await Promise.allSettled(targets.map(d => setDeviceVolume(d, v)));
      volResults.forEach((r, i) => {
        if (r.status === "rejected") log.warn(`[announce] ${targets[i]} 播报音量 ${v} 未确认:${(r.reason as Error)?.message || r.reason}`);
      });
    }
    const played = await Promise.allSettled(
      targets.map(d => playUriOnDevice(d, url, { title: "Announcement" })),
    );
    if (played.every(r => r.status === "rejected")) {
      throw new Error("播报下发失败:目标设备均无响应");
    }
    await Promise.allSettled(
      targets.map(d => waitUntilStopped(d, opts.timeoutMs ?? 300000)),
    );

    // 4) 还原音量。放在恢复播放之前,免得原曲先以播报音量炸出来一下。
    //    setDeviceVolume 自带确认+重发;还原失败会导致设备音量停在播报档,记日志提示。
    const restoreResults = await Promise.allSettled(
      saved
        .filter(s => typeof opts.volume === "number")
        .map(s => setDeviceVolume(s.deviceId, s.volume)),
    );
    restoreResults.forEach((r, i) => {
      if (r.status === "rejected") log.warn(`[announce] 还原音量失败(${i}):${(r.reason as Error)?.message || r.reason}`);
    });

    // 5) 恢复原曲。播报前本来就没在播的,保持安静即可 —— 播报不该顺手开始放歌。
    const anyWasPlaying = saved.some(s => s.wasPlaying);
    if (wasActive && anyWasPlaying) {
      const resumeAt = Math.max(...saved.map(s => s.position), 0);
      const baseUrl = getEffectiveBaseUrl();
      const studyOwner = qc.getOwnerUserId(peerId);
      await qc.playFrom(peerId, snap.items, snap.currentIndex, baseUrl);
      qc.setOwnerUserId(peerId, studyOwner);
      if (resumeAt > 2) {
        // 起播后设备需要一点时间就绪才吃得下 seek。
        await new Promise(r => setTimeout(r, 1200));
        await qc.transport(peerId, "seek", resumeAt).catch(() => {});
      }
    }
    return { targets: targets.length };
  } finally {
    // 并发锁由 announceOnPeer 统一释放（四类目标共用一套锁键）。
  }
}

// ==================== AirPlay 播报 ====================
//
// 同样的保存→冻结→播报→还原→恢复语义,发声通道换成 RAOP:
//   - 状态/音量经 airplay/control(音量对 LinkPlay 会转发到同机 DLNA);
//   - TTS 外链由 castToAirPlayDevice 直接起 RAOP 会话(传 streamUrl,不走曲库);
//   - 播完用状态轮询收敛(playbackState 回到 IDLE 即会话终结)。
async function announceAirPlay(opts: AnnounceOptions): Promise<{ targets: number }> {
  const { peerId, url } = opts;
  const deviceId = peerId.slice(8);
  const saved = { volume: 80, wasPlaying: false, position: 0 };
  try {
    const st = getAirPlayStatus(deviceId);
    saved.volume = st.volume;
    saved.wasPlaying = st.playbackState === PlaybackState.PLAYING;
    saved.position = st.position;
  } catch { /* 取不到按静默 idle 处理 */ }

  const qc = getQueueController();
  const snap = qc.snapshot(peerId);
  const wasActive = snap.isActive && snap.currentIndex >= 0;
  try {
    if (wasActive) qc.deactivate(peerId);
    if (typeof opts.volume === "number") {
      const v = Math.max(0, Math.min(100, Math.round(opts.volume)));
      await setAirPlayVolume(deviceId, v).catch((e: any) =>
        log.warn(`[announce] ${deviceId} 播报音量 ${v} 未确认:${e?.message || e}`));
    }
    await castToAirPlayDevice({
      deviceId,
      songId: `__announce__${Date.now()}`,
      title: "Announcement",
      streamUrl: url,
    });
    await waitUntilAirPlayIdle(deviceId, opts.timeoutMs ?? 300000);
    if (typeof opts.volume === "number") {
      await setAirPlayVolume(deviceId, saved.volume).catch((e: any) =>
        log.warn(`[announce] 还原音量失败:${e?.message || e}`));
    }
    if (wasActive && saved.wasPlaying) {
      const baseUrl = getEffectiveBaseUrl();
      const studyOwner = qc.getOwnerUserId(peerId);
      await qc.playFrom(peerId, snap.items, snap.currentIndex, baseUrl);
      qc.setOwnerUserId(peerId, studyOwner);
      if (saved.position > 2) {
        await new Promise(r => setTimeout(r, 1200));
        await qc.transport(peerId, "seek", saved.position).catch(() => {});
      }
    }
    return { targets: 1 };
  } finally {
    // 并发锁由 announceOnPeer 统一释放（四类目标共用一套锁键）。
  }
}

// ==================== 桥公告混音(P2 F04)====================
//
// MA `ANNOUNCE_FILE + ANNOUNCE_AT_UNIX_MS + ANNOUNCE_DUCK_DB`:公告与媒体在接收端
// 混音,不 flush、不重锚。本仓把混音放进 airplay 子进程的发送节拍里:
//   主进程解码 TTS → 48k s16le → bridgeAnnounce RPC → 子进程按可听时刻 duck+叠加。
// 音画延迟 ≈ 接收端保持深度 L+SAFETY(约 1.2~1.5s);已写出 socket 的包无法改写。
const ANNOUNCE_DUCK_DB = -20;
const ANNOUNCE_FIRST_AUDIBLE_MS = 1500;

/** 拉取 TTS 并解码为 48k s16le 交错立体声(与桥 PCM 格式一致)。 */
async function decodeAnnouncePcm(url: string): Promise<Int16Array> {
  const resp = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!resp.ok) throw new Error(`播报拉取失败: HTTP ${resp.status}`);
  // 复用 sendspin 的 ffmpeg 解码(任意编码 → F32/48k/立体声),不另造一份。
  const { decodeToF32, f32ToS16 } = await import("../sendspin/encoding.js");
  const f32 = await decodeToF32(new Uint8Array(await resp.arrayBuffer()));
  const s16 = f32ToS16(f32);
  return new Int16Array(s16.buffer, s16.byteOffset, s16.length >> 1);
}

/** @returns null = 该设备当前没有桥会话(调用方回退旧路径)。 */
async function announceAirPlayBridge(opts: AnnounceOptions): Promise<{ targets: number } | null> {
  const deviceId = opts.peerId.slice(8);
  const pcm = await decodeAnnouncePcm(opts.url);
  const r = await bridgeAnnounceDevice(deviceId, pcm, ANNOUNCE_DUCK_DB);
  if (!r.scheduled) return null;
  const totalMs = ANNOUNCE_FIRST_AUDIBLE_MS + r.durationMs + 500;
  const budget = Math.max(0, Math.min(totalMs, opts.timeoutMs ?? 300000));
  await new Promise((res) => setTimeout(res, budget));
  if (budget < totalMs) await bridgeAnnounceStopDevice(deviceId); // 超时截断
  return { targets: 1 };
}

/** [P2 E09] 组级桥公告:成员共用一份解码 PCM,并发下发到各自桥会话。
 *  与单设备 F04 同语义(不 flush/不重锚);首个可听时刻各自 now+1500ms,
 *  同一 host 单调钟下各子进程起点相差仅 RPC 派发延迟,足够 TTS 同播。
 *  @returns null = 全部成员都没有可混音的桥会话(调用方明确报错)。 */
async function announceGroupBridge(
  deviceIds: string[],
  opts: AnnounceOptions,
): Promise<{ targets: number } | null> {
  const pcm = await decodeAnnouncePcm(opts.url);
  const settled = await Promise.all(
    deviceIds.map(async (deviceId) => {
      try {
        return { deviceId, r: await bridgeAnnounceDevice(deviceId, pcm, ANNOUNCE_DUCK_DB) };
      } catch (e: any) {
        log.warn(`[announce] ${deviceId} 桥公告混音失败:${e?.message || e}`);
        return { deviceId, r: { scheduled: false, durationMs: 0 } };
      }
    }),
  );
  const scheduled = settled.filter(x => x.r.scheduled);
  if (scheduled.length === 0) return null;
  const durationMs = Math.max(...scheduled.map(x => x.r.durationMs));
  const totalMs = ANNOUNCE_FIRST_AUDIBLE_MS + durationMs + 500;
  const budget = Math.max(0, Math.min(totalMs, opts.timeoutMs ?? 300000));
  await new Promise((res) => setTimeout(res, budget));
  if (budget < totalMs) {
    await Promise.allSettled(scheduled.map(x => bridgeAnnounceStopDevice(x.deviceId)));
  }
  return { targets: scheduled.length };
}

/** 轮询 AirPlay 会话状态直到 IDLE(会话终结)或超时。对照 waitUntilStopped。 */
async function waitUntilAirPlayIdle(deviceId: string, budgetMs = 300000): Promise<void> {
  const deadline = Date.now() + budgetMs;
  // 起播要时间,先给 1.5s 缓冲再判定,否则读到旧 IDLE 误判成已播完。
  await new Promise(r => setTimeout(r, 1500));
  while (Date.now() < deadline) {
    try {
      const st = getAirPlayStatus(deviceId);
      if (st.playbackState === PlaybackState.IDLE) return;
    } catch { /* 设备抖动,继续等 */ }
    await new Promise(r => setTimeout(r, 500));
  }
}

// ==================== Sendspin 播报 ====================
//
// 服务端自有推流管线:TTS 外链拉回解码成 PCM,直接按组时间线推给客户端,
// 不经过曲库 pump。暂停/恢复/进度走通用 QueueController(队列冻结 + playFrom + seek)。
// 双模式:sendspin 运行时已 fork 到专属子进程 —— 推帧/编码走子进程(RPC),
// 队列冻结/恢复(QC)留主进程。in-proc(单测/子进程自身)直接调 playerCore。
async function announceSendspin(opts: AnnounceOptions): Promise<{ targets: number }> {
  const { peerId, url } = opts;
  const { isForkMode } = await import("../sendspin/mode.js");
  const qc = getQueueController();
  const snap = qc.snapshot(peerId);
  const wasActive = snap.isActive && snap.currentIndex >= 0;
  // 现场(在播?进度?)必须在 deactivate **之前**捕获 —— deactivate 会停流清 current。
  let probe: { wasPlaying: boolean; savedPos: number };
  if (isForkMode()) {
    const { sendspinSupervisor } = await import("../sendspin/supervisor.js");
    if (!sendspinSupervisor.isRunning()) throw new Error("sendspin 服务未运行");
    probe = await sendspinSupervisor.rpc("announceProbe", { peerId });
  } else {
    const { getSendspinServer } = await import("../sendspin/index.js");
    const { announceProbeCore } = await import("../sendspin/playerCore.js");
    const srv = getSendspinServer();
    if (!srv) throw new Error("sendspin 服务未运行");
    probe = announceProbeCore(srv, peerId);
  }
  try {
    if (wasActive) qc.deactivate(peerId);
    let result: { targets: number };
    if (isForkMode()) {
      const { sendspinSupervisor } = await import("../sendspin/supervisor.js");
      // 播报可能长达数分钟(TTS 长文),RPC 超时放宽到 6min(内部另有 deadline 300s)。
      result = await sendspinSupervisor.rpc(
        "announce",
        { peerId, url, volume: opts.volume, timeoutMs: opts.timeoutMs, savedPos: probe.savedPos },
        360_000,
      );
    } else {
      const { getSendspinServer } = await import("../sendspin/index.js");
      const { announceCore } = await import("../sendspin/playerCore.js");
      const srv = getSendspinServer();
      if (!srv) throw new Error("sendspin 服务未运行");
      result = await announceCore(srv, peerId, url, {
        volume: opts.volume,
        timeoutMs: opts.timeoutMs,
        savedPos: probe.savedPos,
      });
    }
    if (wasActive && probe.wasPlaying) {
      const baseUrl = getEffectiveBaseUrl();
      const studyOwner = qc.getOwnerUserId(peerId);
      await qc.playFrom(peerId, snap.items, snap.currentIndex, baseUrl);
      qc.setOwnerUserId(peerId, studyOwner);
      if (probe.savedPos > 2000) {
        await new Promise((r) => setTimeout(r, 1200));
        await qc.transport(peerId, "seek", Math.floor(probe.savedPos / 1000)).catch(() => {});
      }
    }
    return { targets: result.targets };
  } finally {
    // 并发锁由 announceOnPeer 统一释放（四类目标共用一套锁键）。
  }
}


// ==================== MA 播报（2026-12-09 播报迁 MA）====================
//
// MA-only 下原生控制面不可用（DLNA SOAP 早返回 / native sendspin server 未启动），
// 改用 MA 原语做与 native 完全同构的编排：保存现场 → 冻结队列 → duck 音量 → 播 →
// 等播完 → 还原音量 → qc.playFrom + seek 恢复原曲。MF 保持队列权威：
//   - 现场：readMaPlayerStatus（P2 playerStatus provider）+ readMaPlayerVolume（P4-c ④）
//   - duck/还原：players/cmd/volume_set（playerVolume.setMaPlayerVolume）
//   - 发声：player_queues/play_media + `builtin://track/<url>`（ma/player.ts 起播同款
//     包装 —— 裸 URL 会被 MA 当 sound_effect 几毫秒结束，见 ma/player.ts:141-144）
//   - 等完：轮询 readMaPlayerStatus，先见到 PLAYING 再等非 PLAYING（对齐
//     waitUntilStopped 的 1.5s 起播宽限，避免把「还没起播」误判成「已播完」）
// 刻意不用 MA 的 players/cmd/play_announcement：其 builtin 兜底会自行恢复 MA 队列，
// 与本函数末尾 qc.playFrom 的恢复互相踩踏（双恢复竞态）。
/** MA 编排目标：kind 覆盖 MA 侧全部三种协议（airplay 在 MA 下同样是普通 player）。 */
type MaAnnounceTarget = AnnounceTarget;

async function announceViaMa(
  peerId: string,
  targets: MaAnnounceTarget[],
  opts: AnnounceOptions,
): Promise<{ targets: number }> {
  const { readMaPlayerStatus } = await import("../ma/playerStatus.js");
  const { readMaPlayerVolume, setMaPlayerVolume } = await import("../ma/playerVolume.js");
  const { resolvePlayerId } = await import("../ma/player.js");
  const { getMaClient } = await import("../ma/runtime.js");

  const qc = getQueueController();
  const snap = qc.snapshot(peerId);
  const wasActive = snap.isActive && snap.currentIndex >= 0;

  // 1) 保存现场。状态/音量都取 MA 真值（P2/P4-c 同源 provider）；解析失败按静默 idle 处理。
  const saved: (MaAnnounceTarget & { volume: number; wasPlaying: boolean; position: number })[] = [];
  await Promise.all(targets.map(async (t) => {
    try {
      const st = await readMaPlayerStatus({
        playerId: `${t.kind}:${t.deviceId}`,
        resolveTarget: () => resolvePlayerId(t.kind, t.deviceId),
      });
      const vol = await readMaPlayerVolume(t.kind, t.deviceId);
      saved.push({
        ...t,
        volume: vol?.volume ?? 0,
        wasPlaying: st.playbackState === PlaybackState.PLAYING,
        position: st.position,
      });
    } catch (e: any) {
      log.warn(`[announce] ${t.kind}:${t.deviceId} 读现场失败,按静默 idle 处理:${e?.message || e}`);
      saved.push({ ...t, volume: 0, wasPlaying: false, position: 0 });
    }
  }));

  // 1.5) 预解析 MA player id：一台都解析不出来 = 无可发声目标，直接报错（对齐 native 语义）。
  const resolved: { target: MaAnnounceTarget; playerId: string }[] = [];
  for (const s of saved) {
    try {
      resolved.push({ target: s, playerId: await resolvePlayerId(s.kind, s.deviceId) });
    } catch (e: any) {
      log.warn(`[announce] ${s.kind}:${s.deviceId} MA 中找不到设备,跳过:${e?.message || e}`);
    }
  }
  if (resolved.length === 0) throw new Error("播报下发失败:目标设备均无响应");

  try {
    // 2) 冻结队列自动推进（MA 播报会替换 MA 队列内容,MF 侧照旧冻结防误判切歌）。
    if (wasActive) qc.deactivate(peerId);

    // 3) 调播报音量。setMaPlayerVolume 内部带回读镜像；失败记日志继续（对齐 native 口径）。
    if (typeof opts.volume === "number") {
      const v = Math.max(0, Math.min(100, Math.round(opts.volume)));
      for (const s of saved) {
        const ok = await setMaPlayerVolume(s.kind, s.deviceId, v);
        if (!ok) log.warn(`[announce] ${s.kind}:${s.deviceId} 播报音量 ${v} 未确认`);
      }
    }

    // 4) 发声：play_media + builtin://track/<url>（替换 MA 队列，播完队列空转 IDLE，
    //    不会有 MA 自动推进捣乱 —— 与 native playUriOnDevice 替换设备 AVT 同构）。
    const played = await Promise.allSettled(resolved.map(async (r) => {
      const client = getMaClient();
      if (!client) throw new Error("MA 未连接");
      await client.command("player_queues/play_media", {
        queue_id: r.playerId,
        media: `builtin://track/${opts.url}`,
      });
    }));
    if (played.every(r => r.status === "rejected")) {
      throw new Error("播报下发失败:目标设备均无响应");
    }

    // 5) 等播完。先给 1.5s 起播宽限；轮询「先见到 PLAYING、再见非 PLAYING」；
    //    15s 内从未 PLAYING 且全部 IDLE 视为起播失败,直接进入还原(别吊满预算)。
    const deadline = Date.now() + (opts.timeoutMs ?? 300000);
    await new Promise(r => setTimeout(r, 1500));
    let sawPlaying = false;
    while (Date.now() < deadline) {
      const states = await Promise.allSettled(resolved.map(r =>
        readMaPlayerStatus({
          playerId: `${r.target.kind}:${r.target.deviceId}`,
          resolveTarget: () => resolvePlayerId(r.target.kind, r.target.deviceId),
        }),
      ));
      const vals = states.map(x => x.status === "fulfilled" ? x.value.playbackState : null);
      const playing = vals.some(s => s === PlaybackState.PLAYING);
      if (playing) sawPlaying = true;
      if (sawPlaying && !playing) break;
      if (!sawPlaying && vals.every(s => s === PlaybackState.IDLE)) break;
      await new Promise(r => setTimeout(r, 500));
    }

    // 6) 还原音量。放在恢复播放之前,免得原曲先以播报音量炸出来一下（对齐 native 顺序）。
    if (typeof opts.volume === "number") {
      for (const s of saved) {
        const ok = await setMaPlayerVolume(s.kind, s.deviceId, s.volume);
        if (!ok) log.warn(`[announce] ${s.kind}:${s.deviceId} 还原音量失败`);
      }
    }

    // 7) 恢复原曲（与 native 路径同款：playFrom 重建 + seek 回原进度）。
    //    播报前本来就没在播的,保持安静即可 —— 播报不该顺手开始放歌。
    const anyWasPlaying = saved.some(s => s.wasPlaying);
    if (wasActive && anyWasPlaying) {
      const resumeAt = Math.max(...saved.map(s => s.position), 0);
      const baseUrl = getEffectiveBaseUrl();
      const studyOwner = qc.getOwnerUserId(peerId);
      await qc.playFrom(peerId, snap.items, snap.currentIndex, baseUrl);
      qc.setOwnerUserId(peerId, studyOwner);
      if (resumeAt > 2) {
        await new Promise(r => setTimeout(r, 1200));
        await qc.transport(peerId, "seek", resumeAt).catch(() => {});
      }
    }
    return { targets: resolved.length };
  } finally {
    // 并发锁由 announceOnPeer 统一释放（四类目标共用一套锁键）。
  }
}
