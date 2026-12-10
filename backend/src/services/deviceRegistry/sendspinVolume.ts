// ==================== Sendspin 设备音量「持久 / MA 实时」回显取值 ====================
//
// 2026-12-10 native 链路删除（阶段二 A3）：原实现 services/sendspin/peerVolume.ts
// 是三级取值（真实 server → supervisor 镜像 → 持久库）。MA 成为唯一渲染后端后，
// 本进程不再持有 SendspinServer / supervisor，前两级恒为空，故只保留「持久库回退」
// 与「MA 实时优先」两口径（与 /status 轮询、静音写入严格对称）。
//
// 落点不变（四处共用这一个取值函数，避免各写一份 live/DB 回退逻辑而再次错位）：
//   1) peer 列表唯一出口 decoratePeersForClient（/v1/peers ＋ WS peer_snapshot）；
//   2) /v1/peers/:peerId/status 的 sendspin 分支（离线回显上次音量）；
//   3) 群组成员解析（Groups 页成员音量条）；
//   4) 写成功后的 WS peer_volume_changed 广播载荷。
import { getDeviceVolumeState, DEFAULT_SENDSPIN_VOLUME } from "./deviceState.js";
import { isMaBackend } from "../ma/config.js";

export interface SendspinVolumeSnapshot {
  volume: number;
  muted: boolean;
  /** 是否取到实时值（在线）。离线=false，供前端渲染灰态/决定是否需要「重连生效」提示。 */
  online: boolean;
}

function clampVol(v: unknown): number {
  const n = typeof v === "number" ? Math.round(v) : 100;
  return Math.min(100, Math.max(0, Number.isFinite(n) ? n : 100));
}

/** 持久库口径（离线回退 / 本进程无实时源时的唯一来源）。
 *  与 setVolumeCore/setMutedCore 的写入口径对称：都是 sendspin_device_state 的 volume/muted。 */
export function getSendspinDeviceVolume(clientId: string): SendspinVolumeSnapshot {
  if (!clientId) return { volume: DEFAULT_SENDSPIN_VOLUME, muted: false, online: false };
  const st = getDeviceVolumeState(clientId);
  return { volume: st?.volume ?? DEFAULT_SENDSPIN_VOLUME, muted: st?.muted ?? false, online: false };
}

/** MA 渲染器模式下的实时音量读取：真相在 MA player 的 volume_level/volume_muted
 *  （见 services/ma/playerVolume.ts 头注），读到则 online:true；读不到（MA 未连 /
 *  设备不在清单）回落持久库 —— 绝不改变调用方契约。 */
export async function getSendspinDeviceVolumeLive(clientId: string): Promise<SendspinVolumeSnapshot> {
  if (isMaBackend()) {
    try {
      const { readMaPlayerVolume } = await import("../ma/playerVolume.js");
      const snap = await readMaPlayerVolume("sendspin", clientId);
      if (snap) return { volume: clampVol(snap.volume), muted: snap.muted, online: true };
    } catch { /* 读不到回落持久库 */ }
  }
  return getSendspinDeviceVolume(clientId);
}

/** 给 peer 列表里的 sendspin 行补 volume/muted；其它 kind 原样返回（前端按存在性渲染）。
 *  在 decoratePeersForClient（唯一出口）里对**原始**列表调用，隐藏/打码/改名都不影响取值。 */
export function attachSendspinPeerVolumes<T extends { peerId: string; kind?: string }>(
  peers: T[],
): (T & { volume?: number; muted?: boolean })[] {
  if (!Array.isArray(peers) || peers.length === 0) return peers as (T & { volume?: number; muted?: boolean })[];
  let touched = false;
  const out = peers.map((p) => {
    if (!p || p.kind !== "sendspin") return p as T & { volume?: number; muted?: boolean };
    const clientId = typeof p.peerId === "string" && p.peerId.startsWith("sendspin:") ? p.peerId.slice(9) : "";
    if (!clientId) return p as T & { volume?: number; muted?: boolean };
    const snap = getSendspinDeviceVolume(clientId);
    touched = true;
    return { ...p, volume: snap.volume, muted: snap.muted } as T & { volume?: number; muted?: boolean };
  });
  return touched ? out : (peers as (T & { volume?: number; muted?: boolean })[]);
}
