// ==================== MA 播放器音量/静音 provider ====================
//
// P4-c ④类切换（2026-12-09）：MA 渲染器模式下本进程没有 Sendspin server/组，
// 旧 sendspin/peerVolume 只能回 sendspin_device_state 持久库陈旧值（音量条恒显示
// MA 切换前的旧值、online 恒 false）。真相在 MA player 上：
//   - 读：`players/get` 的 `volume_level`（0..100 int）+ `volume_muted`
//     （MA music_assistant/models/player.py:283-284 序列化字段名）；
//   - 写：`players/cmd/volume_mute {player_id, muted}`
//     （MA music_assistant/controllers/players/volume.py:198；volume_set 本仓
//     ma/player.ts 已在用）。
//
// 同步镜像：group/index.resolveSendspinMember 与 shared.broadcastSendspinVolume
// 是同步链路，不能 await —— /status 路由（客户端 2s 轮询）每次 readMaPlayerVolume
// 成功都顺手刷新镜像，30s TTL 内可 peek；超时视为不可用，调用方回落旧口径。
//
// 依赖纪律：顶层只 import runtime/client 这条轻链；resolvePlayerId（ma/player.js，
// 会带出 ma/groups → group/index 的重链）一律动态 import，避免给 sendspin/peerVolume、
// group/index 这类被超早加载模块的引用方制造加载环。
import { getMaClient } from "./runtime.js";

type Rec = Record<string, unknown>;

export interface MaVolumeSnapshot {
  volume: number;
  muted: boolean;
  available: boolean;
}

const mirror = new Map<string, { snap: MaVolumeSnapshot; at: number }>();
const MIRROR_TTL_MS = 30_000;

function keyOf(kind: string, deviceId: string): string {
  return `${kind}:${deviceId}`;
}

function clampVolume(raw: unknown): number {
  return Math.max(0, Math.min(100, Math.round(Number(raw ?? 0) || 0)));
}

/** 读 MA player 的音量/静音（players/get）。读不到（未连接/设备不在清单/异常）返回
 *  null，调用方回落旧口径；成功时刷新同步镜像。 */
export async function readMaPlayerVolume(
  kind: "airplay" | "dlna" | "sendspin",
  deviceId: string,
): Promise<MaVolumeSnapshot | null> {
  try {
    const client = getMaClient();
    if (!client) return null;
    const { resolvePlayerId } = await import("./player.js");
    const target = await resolvePlayerId(kind, deviceId);
    const player = await client.command<Rec>("players/get", { player_id: target });
    if (player.available === false) return null;
    const snap: MaVolumeSnapshot = {
      volume: clampVolume(player.volume_level),
      muted: player.volume_muted === true,
      available: true,
    };
    mirror.set(keyOf(kind, deviceId), { snap, at: Date.now() });
    return snap;
  } catch {
    return null;
  }
}

/** 同步读镜像（30s TTL）：只给不能 await 的调用方（resolveSendspinMember /
 *  broadcastSendspinVolume）；miss/超时返回 null，调用方回落旧口径。 */
export function peekMaPlayerVolume(
  kind: "airplay" | "dlna" | "sendspin",
  deviceId: string,
): MaVolumeSnapshot | null {
  const hit = mirror.get(keyOf(kind, deviceId));
  if (!hit || Date.now() - hit.at > MIRROR_TTL_MS) return null;
  return hit.snap;
}

/** MA 音量写（players/cmd/volume_set，0..100 int；MA controllers/players/volume.py:55-57）。
 *  成功后回读一次刷镜像；失败返回 false，调用方决定如何降级（播报 duck 失败仅记日志继续）。 */
export async function setMaPlayerVolume(
  kind: "airplay" | "dlna" | "sendspin",
  deviceId: string,
  volume: number,
): Promise<boolean> {
  try {
    const client = getMaClient();
    if (!client) return false;
    const { resolvePlayerId } = await import("./player.js");
    const target = await resolvePlayerId(kind, deviceId);
    await client.command("players/cmd/volume_set", {
      player_id: target,
      volume_level: Math.max(0, Math.min(100, Math.round(volume))),
    });
    await readMaPlayerVolume(kind, deviceId);
    return true;
  } catch {
    return false;
  }
}

/** MA 静音写（players/cmd/volume_mute）。成功后回读一次刷镜像（顺带取最新 volume，
 *  广播回显要用）；失败返回 false，调用方决定如何报错。 */
export async function setMaPlayerMute(
  kind: "airplay" | "dlna" | "sendspin",
  deviceId: string,
  muted: boolean,
): Promise<boolean> {
  try {
    const client = getMaClient();
    if (!client) return false;
    const { resolvePlayerId } = await import("./player.js");
    const target = await resolvePlayerId(kind, deviceId);
    await client.command("players/cmd/volume_mute", { player_id: target, muted });
    // 写后回读刷镜像：命令响应不带音量面，回读才能拿到最新 volume/muted 真相。
    await readMaPlayerVolume(kind, deviceId);
    return true;
  } catch {
    return false;
  }
}
