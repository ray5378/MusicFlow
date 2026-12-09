// 播报(announcement)服务 —— 供 HA 的 media_player.play_media(announce: true) 使用。
//
// 语义:临时打断当前播放,放一段外部音频(通常是 TTS),放完自动回到原来的歌
// 和原来的进度。HA 里这是最常用的自动化动作之一("有人按门铃了""洗衣机好了")。
//
// MA-Only(2026-12-09):MF 不再自持任何播放通道 —— DLNA SOAP、native sendspin 推流、
// RAOP 桥混音全部退场。本文件只剩一层**编排**:存现场 → 冻结队列 → duck 音量 →
// play_media → 等播完 → 还原音量 → playFrom + seek。发声统一交给 MA 原语,
// 因此不再有按 peerId 前缀分叉的 native 分支:{dlna, sendspin, airplay} ×
// {单设备, 群组} 走同一条路。
//
// 为什么仍然需要这层编排(MA 的 players/cmd/play_announcement 不够用):
//   1. 队列自动推进会捣乱。播报结束时设备进入 STOPPED,QueueController 的
//      PlaybackTracker 会把它当成"这首放完了"从而自动切下一首 ⇒ 必须 deactivate,
//      结束后由我们主动 playFrom 恢复。
//   2. 现场要完整保存:播放状态 + 进度 + 音量。播报音量通常要临时调高,结束后必须还原,
//      否则用户音乐会一直停在播报音量上。
//   3. 组播报要并发下发到全部成员,且每台设备的现场独立保存。
//   4. MA 的 play_announcement 其 builtin 兜底会自行恢复 MA 队列,与我们末尾的
//      qc.playFrom 互相踩踏(双恢复竞态) ⇒ 刻意只用原语自编排。
//
// 并发保护:同一 peer 同时只允许一个播报在跑,且锁下沉到成员级(组播报期间组内成员
// 被单独调用会被拒),否则两次播报会互相覆盖对方保存的"原始现场"。
import { getEffectiveBaseUrl } from "./control.js";
import { getQueueController } from "../player/index.js";
import { getGroupManager, splitMemberId } from "../group/index.js";
import { PlaybackState } from "../player/types.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("ANNOUNCE");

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

/** 并发键：peerId + 队列宿主 + 每个成员的命名空间 id。
 *  组播报期间组内成员被单独调用会被拒 —— 否则两次播报互相覆盖对方保存的现场。 */
function announceLockKeys(peerId: string, targets: AnnounceTarget[], queuePeerId: string): string[] {
  return [...new Set([peerId, queuePeerId, ...targets.map((t) => `${t.kind}:${t.deviceId}`)])];
}

/** 解析「队列宿主 peerId」。
 *
 *  组成员被单独播报时，MF 队列是挂在 `group:<gid>` 上的，单看 `airplay:<id>` 会读到
 *  inactive ⇒ 不冻结也不恢复，只能靠 QueueController 的 idle_early 兜底续播（位置会漂移）。
 *  这里把宿主提到组，让保存/冻结/恢复都作用在真正持有队列的 peer 上。
 *  2026-12-09 240 实测：不修则播报 airplay 成员会把「全屋」组打成 idle_early。 */
function resolveQueuePeerId(peerId: string, targets: AnnounceTarget[]): string {
  if (peerId.startsWith("group:") || targets.length !== 1) return peerId;
  const gid = getQueueController().activeGroupOfDevice?.(targets[0].deviceId);
  return gid ? `group:${gid}` : peerId;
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

  // 队列宿主可能不是 peerId 本身（组成员 ⇒ 组 queue），锁与编排都以它为准。
  const queuePeerId = resolveQueuePeerId(peerId, targets);

  // 并发保护提到最外层：四类目标（dlna/sendspin/airplay / group 混合）共用一套锁。
  const locks = announceLockKeys(peerId, targets, queuePeerId);
  if (locks.some((k) => running.has(k))) throw new Error("该播放器正在播报中");
  for (const k of locks) running.add(k);
  try {
    // MA-Only：MF 只做编排，发声交给 MA。四类目标走同一条路，没有 native 回退分支。
    return await announceViaMa(peerId, targets, opts, queuePeerId);
  } finally {
    for (const k of locks) running.delete(k);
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
  queuePeerId: string = peerId,
): Promise<{ targets: number }> {
  const { readMaPlayerStatus } = await import("../ma/playerStatus.js");
  const { readMaPlayerVolume, setMaPlayerVolume } = await import("../ma/playerVolume.js");
  const { resolvePlayerId } = await import("../ma/player.js");
  const { getMaClient } = await import("../ma/runtime.js");

  const qc = getQueueController();
  const snap = qc.snapshot(queuePeerId);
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
    if (wasActive) qc.deactivate(queuePeerId);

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
      const studyOwner = qc.getOwnerUserId(queuePeerId);
      await qc.playFrom(queuePeerId, snap.items, snap.currentIndex, baseUrl);
      qc.setOwnerUserId(queuePeerId, studyOwner);
      if (resumeAt > 2) {
        await new Promise(r => setTimeout(r, 1200));
        await qc.transport(queuePeerId, "seek", resumeAt).catch(() => {});
      }
    }
    return { targets: resolved.length };
  } finally {
    // 并发锁由 announceOnPeer 统一释放（四类目标共用一套锁键）。
  }
}
