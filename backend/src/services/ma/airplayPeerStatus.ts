// ==================== MA 模式下 AirPlay 对端状态 provider ====================
//
// A①（2026-12-10）：`/v1/peers/airplay:<id>/status` 过去一律读 native 的 RAOP
// 会话表（airplay/control.ts::getAirPlayPeerStatus）。MA 渲染器模式下本进程**没有**
// RAOP 会话，会话表恒空 ⇒ 对外恒报 IDLE/STOPPED 且 media 为空，客户端显示「未播放」，
// 而声音其实正在响。同一缺陷还连带两处：
//   · shared.readPeerPositionSeconds —— 拿 0 当流转目标起播位置；
//   · shared.readPeerCurrentSongId   —— 拿不到当前曲，回落到镜像下标。
//
// 真相在 MA player 上：与 DLNA 的 P2/P3（dlna/control.ts 的 isMaBackend 分支）同源，
// 一律走 `readMaPlayerStatus`（ma/playerStatus.ts，P2 纯抽取，组/单机共用）。
//
// 字段口径（全部注明 MA 出处，改一处必须回来同步注释）：
//   · 播放态/进度/时长 —— `players/get` + `player_queues/get`
//     （MA music_assistant/controllers/players/player_queues.py 的 elapsed_time 语义）；
//   · 音量/静音 —— `players/get` 的 `volume_level` / `volume_muted`
//     （MA music_assistant/models/player.py:283-284 序列化字段名；见 ma/playerVolume.ts）；
//   · 「MA 拿不到曲目时长」的兜底 —— 见 playerStatus.ts 的 MF 权威队列兜底注释
//     （2026-12-09 真机实证：裸 URL 直发给 MA，streamdetails.duration=null）。
//
// 依赖纪律：不 import 协议子树（airplay/discovery 等）——设备身份/名字从 MA 同步快照
// 取（ma/devices.ts 的 currentDevices），避免 native → MA 的反向依赖，也让本文件在
// 后续 L3-b-③ 删掉 native 子树时能原地存活。
import { getMaDeviceSync } from "./runtime.js";
import { readMaPlayerStatus } from "./playerStatus.js";
import { readMaPlayerVolume } from "./playerVolume.js";

/** 与 airplay/control.ts::getAirPlayPeerStatus 同形的对外状态（state 用**内部**
 *  词表 PLAYING/PAUSED/IDLE/BUFFERING，由 routes/api/peers.ts 统一翻成客户端词表）。 */
export interface MaAirPlayPeerStatus {
  state: string;
  position: number;
  duration: number;
  volume: number;
  muted: boolean;
  updatedAt: number;
  trackUri: string;
  available: boolean;
  media?: {
    songId: string;
    title?: string;
    artist?: string;
    album?: string;
    coverArt?: string;
  };
}

/** MA 快照里这台 AirPlay 设备的显示名与可用性（快照缺失时给保守值）。 */
function snapshotOf(deviceId: string): { name: string; available: boolean; found: boolean } {
  const hit = getMaDeviceSync()?.currentDevices?.find(
    (d) => d.kind === "airplay" && d.deviceId === deviceId,
  );
  return {
    name: hit?.name || deviceId,
    available: hit ? hit.available !== false : false,
    found: !!hit,
  };
}

/**
 * 读 MA 侧这台 AirPlay 设备的真实播放状态。
 *
 * 读不到就**不冒充**（与 playerStatus.ts 同纪律）：`available=false` 且 state=IDLE，
 * 让调用方按「离线/未知」处理，而不是假装设备停了。
 */
export async function readMaAirPlayPeerStatus(deviceId: string): Promise<MaAirPlayPeerStatus> {
  const playerId = `airplay:${deviceId}`;
  const snap = snapshotOf(deviceId);
  const base: MaAirPlayPeerStatus = {
    state: "IDLE",
    position: 0,
    duration: 0,
    volume: 0,
    muted: false,
    updatedAt: Date.now(),
    trackUri: "",
    available: snap.available,
  };

  // resolvePlayerId 会带出 ma/groups → group/index 的重链，动态 import 规避加载环
  // （与 ma/playerVolume.ts 顶部注释同款取舍）。
  const { resolvePlayerId } = await import("./player.js");

  let target = "";
  try {
    target = await resolvePlayerId("airplay", deviceId);
  } catch {
    // MA 清单里约不到这台设备（快照陈旧 / 设备被 MA 摘除）：不抛错，按「不可用」返回，
    // 让 /status 走离线态。**必须以 resolve 失败为准判不可用** —— 快照里的 available
    // 只是上一轮 players/all 的观察值，约不到 = 现在控制不了它，报可用就是在骗客户端。
    return { ...base, available: false };
  }

  const [st, vol] = await Promise.all([
    readMaPlayerStatus({ playerId, resolveTarget: () => target }).catch(() => null),
    readMaPlayerVolume("airplay", deviceId).catch(() => null),
  ]);

  // 音量：MA 读不到时回落 0/false 而不是 80 —— 与本文件「不冒充」纪律一致；
  // 客户端拿到 available=false 本来就不会把音量当权威（见 control.ts volumeStateOf 注释
  // 「重启后 volumeState 为空必须回持久值」的同款考虑，MA 模式下持久值由 MA 自己持有）。
  const volume = vol?.volume ?? 0;
  const muted = vol?.muted ?? false;
  const available = vol?.available ?? (st ? !st.unavailable : false);

  if (!st) {
    return { ...base, volume, muted, available };
  }

  // 当前曲：MA 侧 mediaUri 是 MF mint 的出流地址（streamdetails.item_id/path），
  // 客户端只用它判「是否换了流」；曲目元数据一律以 MF 权威队列为准（MA 裸流直发
  // 拿不到 song metadata，与 playerStatus.ts 的时长兜底同一前提）。
  let media: MaAirPlayPeerStatus["media"];
  let duration = st.duration;
  try {
    const { getQueueController } = await import("../player/index.js");
    const qsnap: any = getQueueController().snapshot(playerId);
    const items = Array.isArray(qsnap?.items) ? qsnap.items : [];
    const idx = typeof qsnap?.currentIndex === "number" ? qsnap.currentIndex : -1;
    const cur = idx >= 0 && idx < items.length ? (items[idx] as any) : undefined;
    if (cur?.songId) {
      media = {
        songId: cur.songId,
        title: cur.title,
        artist: cur.artist,
        album: cur.album,
        coverArt: cur.coverArt,
      };
    }
    if (!duration && typeof cur?.duration === "number" && cur.duration > 0) duration = cur.duration;
  } catch {
    /* 队列读不到不致命：media 留空，让客户端按 media.songId 缺失走兜底刷新 */
  }

  return {
    state: st.playbackState,
    position: st.position,
    duration,
    volume,
    muted,
    updatedAt: st.updatedAt || Date.now(),
    trackUri: st.mediaUri || "",
    available,
    ...(media ? { media } : {}),
  };
}
