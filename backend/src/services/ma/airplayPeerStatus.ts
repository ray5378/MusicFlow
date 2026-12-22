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
import { getMaClient, getMaDeviceSync } from "./runtime.js";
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
  /** 实时当前曲 songId（MA mediaSongId；流转起点校正/客户端接回定位用）。 */
  songId?: string;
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
  const liveSongId = st.mediaSongId || undefined;
  try {
    const { getQueueController } = await import("../player/index.js");
    const qsnap: any = getQueueController().snapshot(playerId);
    const items = Array.isArray(qsnap?.items) ? qsnap.items : [];
    let idx = typeof qsnap?.currentIndex === "number" ? qsnap.currentIndex : -1;
    // 优先按 MA 实报当前曲对齐（镜像 currentIndex 可能滞后一拍）。
    if (liveSongId) {
      const hit = items.findIndex((it: any) => it?.songId === liveSongId);
      if (hit >= 0) idx = hit;
    }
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
    ...(liveSongId ? { songId: liveSongId } : {}),
  };
}

/**
 * 同一台物理设备上的 AirPlay 是否正有输出（按 MA 的 player 归属判定）。
 *
 * 用途：`dlna/control.ts::stopDevice` 的互斥保护 —— Linkplay/HiVi 类设备的 DLNA Stop
 * 会**连带停掉同一台设备正在输出的 AirPlay**（2026-10-22 真机：流转到 HiVi 后客户端
 * 立刻 reset 源端「主卧」→ reset → stopDevice → 设备收到 DLNA Stop ⇒ AirPlay 刚出声
 * 就静音，而服务端进度继续走，用户观感「有进度无声，拖一下进度又有声」）。
 *
 * 判据为什么是 MA player 归属而不是 IP：MA 把同一台设备的 airplay / dlna / sendspin
 * 挂在**同一个 player 对象**上（2026-12-10 240 实测 `players/all`：HiVi 的 `upf61d7e4a`
 * 同时带 `airplay:ap00226cffa0c0` 与 `dlna:uuid:FF310013-…`）。`maPlayerId` 就是这份
 * 归属关系，比拿 IP 字符串比对更稳（多网卡 / DHCP 换址 / IPv6 都会让 IP 比对静默失效）。
 *
 * 语义边界：PAUSED 也算「在输出」—— 会话仍占着设备音频通路，DLNA Stop 同样会误杀。
 * 读不到（MA 未连接 / 设备不在清单 / 单次 RPC 失败）一律返回 false：按旧口径停设备，
 * 绝不因为探测失败而永久跳过 Stop（那会让用户「点了停止却停不下来」）。
 */
export async function hasActiveMaAirPlayOnSameDevice(dlnaDeviceId: string): Promise<boolean> {
  const snap = getMaDeviceSync()?.currentDevices ?? [];
  const self = snap.find((d) => d.kind === "dlna" && d.deviceId === dlnaDeviceId);
  if (!self?.maPlayerId) return false;
  const siblings = snap.filter((d) => d.kind === "airplay" && d.maPlayerId === self.maPlayerId);
  if (siblings.length === 0) return false;
  const client = getMaClient();
  if (!client) return false;
  for (const ap of siblings) {
    try {
      const player = await client.command<Record<string, unknown>>("players/get", {
        player_id: ap.maPlayerId,
      });
      // 与 playerStatus.ts::stateText 同口径：state / playback_state / status 三选一，
      // 对象形态取 .value（MA 部分 provider 的 state 是枚举对象）。
      const raw = player.state ?? player.playback_state ?? player.status;
      const text =
        raw && typeof raw === "object"
          ? String((raw as Record<string, unknown>).value ?? "")
          : String(raw ?? "");
      const state = text.toLowerCase();
      if (state === "playing" || state === "paused") return true;
    } catch {
      /* 单台读失败不致命：按「不活跃」处理，绝不因探测失败而跳过 Stop */
    }
  }
  return false;
}
