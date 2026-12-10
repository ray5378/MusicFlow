// ==================== DACP 遥控服务(P1-01)====================
//
// 对齐 MA/Apple AirPlay 的可观测契约:
//   - 发送端在 mDNS 广播 `_dacp._tcp`,TXT 带 `DbId=<DACP-ID>`;
//   - RAOP/AP2 的 ANNOUNCE 等请求带 `DACP-ID` 与 `Active-Remote` 头;
//   - 接收端/遥控器把按键 POST 到 `http://<sender>:<port>/ctrl-int/1/<command>`,
//     并回传 `Active-Remote` 头 ⇒ 本模块据此把命令路由到对应设备/组的播放器。
//
// 命令覆盖(Remote/ATV 常用):play / pause / playpause / stop / nextitem /
// previtem / volumeup / volumedown / setvolume / device-prevent-playback。
// 只做路由,不复制播放器语义 —— 一律走 QueueController(与服务端权威队列一致)。

import { Hono } from "hono";
import { randomBytes } from "node:crypto";
import { getSetting, setSetting } from "../settings.js";
import { PlaybackState } from "../player/types.js";
import { createLogger } from "../../utils/logger.js";
import { parseDacpVolumeReport } from "./deviceVolumeReport.js";

const log = createLogger("DACP");
const DACP_ID_KEY = "airplay.dacpId";

/** 稳定的 DACP-ID(16 位大写 hex):设备靠它与 sender 配对遥控命令。
 *  落库 settings,重启不变;非法/缺失则生成并持久化。 */
export function getDacpId(): string {
  let id = "";
  try { id = getSetting(DACP_ID_KEY) || ""; } catch { /* DB 未就绪 → 用进程内值 */ }
  if (!/^[0-9A-F]{16}$/.test(id)) {
    id = randomBytes(8).toString("hex").toUpperCase();
    try { setSetting(DACP_ID_KEY, id); } catch { /* 落库失败仍可用,只是重启会换 */ }
  }
  return id;
}

/** dacp-ID 的 TXT 快照(供 mdns.publishExtraService 用)。 */
export function dacpTxt(): Record<string, string> {
  const id = getDacpId();
  return {
    txtvers: "1",
    Ver: "1",
    DbId: id,
    "DACP-ID": id,
    OSsi: "0x10B0D00",
    OSsv: "1",
  };
}

// deviceId → 稳定的 Active-Remote(10 位十进制 u32):同一设备重建会话后仍复用,
// 避免接收端缓存旧值后与 sender 对不上(遥控全丢)。
const remoteByDevice = new Map<string, string>();
/** Active-Remote → deviceId(当前在用会话;stop/拆桥时清除)。 */
const deviceByRemote = new Map<string, string>();

export function activeRemoteForDevice(deviceId: string): string {
  let v = remoteByDevice.get(deviceId);
  if (!v) {
    v = String(randomBytes(4).readUInt32BE(0));
    remoteByDevice.set(deviceId, v);
  }
  return v;
}

export function registerDacpSession(activeRemote: string, deviceId: string): void {
  if (!activeRemote || !deviceId) return;
  deviceByRemote.set(activeRemote, deviceId);
}

export function unregisterDacpSession(deviceId: string): void {
  for (const [remote, dev] of deviceByRemote) {
    if (dev === deviceId) deviceByRemote.delete(remote);
  }
}

/** 解析请求目标:优先 Active-Remote 精确匹配;遥控器偶尔漏头 ⇒ 仅有一个会话时回落。 */
function resolveDevice(activeRemote: string | undefined): string | null {
  if (activeRemote) {
    const dev = deviceByRemote.get(activeRemote);
    if (dev) return dev;
  }
  if (deviceByRemote.size === 1) return deviceByRemote.values().next().value ?? null;
  return null;
}

const clampVolume = (v: number): number => Math.max(0, Math.min(100, Math.round(v)));

async function dispatch(deviceId: string, command: string, delta: number): Promise<boolean> {
  const { getQueueController } = await import("../player/index.js");
  const qc = getQueueController();
  // 组内设备 → 组播放器(与服务端队列/音量同一落点);单机 → 裸 deviceId。
  const groupId = qc.activeGroupOfDevice(deviceId) ?? null;
  const playerId = groupId ?? deviceId;
  const { getEffectiveBaseUrl } = await import("../dlna/control.js");
  const baseUrl = getEffectiveBaseUrl();

  switch (command) {
    case "play":
      await qc.transport(playerId, "play");
      return true;
    case "pause":
      await qc.transport(playerId, "pause");
      return true;
    case "playpause": {
      const st = await qc.getPlayerState(playerId);
      const playing = st?.playbackState === PlaybackState.PLAYING;
      await qc.transport(playerId, playing ? "pause" : "play");
      return true;
    }
    case "stop":
    case "device-prevent-playback":
      await qc.transport(playerId, "stop");
      return true;
    case "nextitem":
      await qc.next(playerId, baseUrl);
      return true;
    case "previtem":
      await qc.prev(playerId, baseUrl);
      return true;
    case "volumeup":
    case "volumedown": {
      let cur = 50;
      if (groupId) {
        const { getGroupManager } = await import("../group/index.js");
        cur = getGroupManager().getVolume(groupId);
      } else {
        const { getAirPlayStatus } = await import("./control.js");
        cur = getAirPlayStatus(deviceId).volume ?? 50;
      }
      const step = Number.isFinite(delta) && delta > 0 ? delta : 2;
      await qc.transport(playerId, "volume", clampVolume(cur + (command === "volumeup" ? step : -step)));
      return true;
    }
    case "setvolume":
      await qc.transport(playerId, "volume", clampVolume(delta));
      return true;
    default:
      return false;
  }
}

/** Hono 子应用:挂到 `/ctrl-int/1`。DACP 遥控不能带鉴权头,路由必须免鉴权。 */
export const dacpRoutes = new Hono();

/** `device-prevent-playback=1|0`(兼容 `dmcp.` 前缀)。1 = 设备被其他发送者切源,
 *  sender 应让出;0 = 复位(本仓无延迟 pause,直接忽略)。 */
export function parsePreventPlayback(command: string): 0 | 1 | null {
  const m = /^(?:dmcp\.)?device-prevent-playback=([01])$/.exec(String(command ?? ""));
  if (!m) return null;
  return m[1] === "1" ? 1 : 0;
}

dacpRoutes.all("/:command", async (c) => {
  const command = c.req.param("command") || "";
  const activeRemote = c.req.header("Active-Remote") || c.req.header("active-remote") || undefined;
  const deviceId = resolveDevice(activeRemote);
  if (!deviceId) {
    log.warn(`DACP ${command}: 无匹配会话 activeRemote=${activeRemote ?? "-"} (sessions=${deviceByRemote.size})`);
    return c.body(null, 404);
  }
  const deltaRaw = Number(c.req.query("volume") ?? c.req.query("delta") ?? "");
  // P2 D09:设备侧音量回报(`dmcp.device-volume=<dB>` / `dmcp.volume=<dB>`)
  // 不是遥控命令 —— 解析后走「采纳」链路(持久化 + 组同步、echo/Apple 过滤)。
  const volumeReport = parseDacpVolumeReport(command);
  if (volumeReport !== null) {
    let db = volumeReport;
    if (!Number.isFinite(db)) {
      // 只有「值缺失」才允许 query 兜底(`dmcp.device-volume?volume=-20`);
      // `=abc` 这类显式非法值直接 400,避免 Number("")→0 被误采纳成静音。
      const missing = /^dmcp\.(?:device-volume|volume)=?$/.test(command);
      const qRaw = c.req.query("volume");
      const queryVol = qRaw === undefined || qRaw.trim() === "" ? NaN : Number(qRaw);
      if (!missing || !Number.isFinite(queryVol)) {
        log.warn(`DACP ${command}: 音量回报值非法 device=${deviceId}`);
        return c.body(null, 400);
      }
      db = queryVol;
    }
    try {
      // [L3-b-2 2026-12-10] native 的音量回写（adoptAirPlayVolumeFromDevice → 会话
      // SET_PARAMETER 回声去重 → 写 deviceState）随 native 会话删除。MA-Only 下设备音量
      // 由 MA 的 airplay provider 自己维护，MF 侧只确认收到（否则设备会重试 DACP）。
      log.info(`DACP ${command} 已确认（MA 侧维护音量）device=${deviceId} db=${db}`);
      void db;
      return c.body(null, 200);
    } catch (e: any) {
      log.warn(`DACP ${command} 失败 device=${deviceId}: ${e?.message || e}`);
      return c.body(null, 500);
    }
  }
  // [P2 G-09/C10] 设备切源:prevent-playback=1 ⇒ 让出接收端(不抢回)。
  //   - 组内设备:从所有组摘除,组内其他成员继续;
  //   - 单机在播:停播(MA「停所有 endpoint」);
  //   - 未建流:忽略(MA 处理 Denon 建链瞬态的方式)。
  const prevent = parsePreventPlayback(command);
  if (prevent !== null) {
    if (prevent === 0) {
      log.debug(`DACP prevent-playback=0 device=${deviceId}`);
      return c.body(null, 200);
    }
    try {
      const { getQueueController } = await import("../player/index.js");
      const qc = getQueueController();
      const groupId = qc.activeGroupOfDevice(deviceId);
      if (groupId) {
        const { getGroupManager } = await import("../group/index.js");
        getGroupManager().removeDeviceFromAllGroups(deviceId);
        log.info(`DACP prevent-playback=1 → ungroup device=${deviceId} group=${groupId}`);
      } else {
        let streaming = false;
        try {
          const st = await qc.getPlayerState(deviceId);
          streaming = st?.playbackState !== PlaybackState.IDLE;
        } catch { /* 查询失败按未建流处理 */ }
        if (streaming) {
          await qc.transport(deviceId, "stop");
          log.info(`DACP prevent-playback=1 → stop device=${deviceId}`);
        } else {
          log.info(`DACP prevent-playback=1 ignored (no active stream) device=${deviceId}`);
        }
      }
      return c.body(null, 200);
    } catch (e: any) {
      log.warn(`DACP prevent-playback 失败 device=${deviceId}: ${e?.message || e}`);
      return c.body(null, 500);
    }
  }

  try {
    const ok = await dispatch(deviceId, command, Number.isFinite(deltaRaw) ? deltaRaw : NaN);
    if (!ok) {
      log.warn(`DACP ${command}: 未支持的命令 device=${deviceId}`);
      return c.body(null, 404);
    }
    log.info(`DACP ${command} → device=${deviceId} activeRemote=${activeRemote ?? "(fallback)"}`);
    return c.body(null, 200);
  } catch (e: any) {
    log.warn(`DACP ${command} 失败 device=${deviceId}: ${e?.message || e}`);
    return c.body(null, 500);
  }
});
