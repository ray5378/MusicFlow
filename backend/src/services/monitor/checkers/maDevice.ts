// MA 物理设备:离线(全部协议不可用 / 清单消失)与播放状态异常
// (状态读面读不到 / BUFFERING 连续 2 次进度不推进;IDLE/PAUSED 正常)。
import { readMaAirPlayPeerStatus } from "../../ma/airplayPeerStatus.js";
import { getDlnaDeviceStatus } from "../../ma/dlnaDeviceView.js";
import { readMaPlayerStatus } from "../../ma/playerStatus.js";
import { resolvePlayerId } from "../../ma/player.js";
import type { MaDiscoveredDevice } from "../../ma/devices.js";
import type { PhysicalDevice } from "../deviceAggregation.js";
import type { CheckResult } from "../types.js";
import { redactText } from "../types.js";
import { withCheckTimeout } from "./util.js";

export interface DeviceStatusSample {
  state: string;
  position: number;
  unavailable?: boolean;
}

export type DeviceStatusReader = (record: MaDiscoveredDevice) => Promise<DeviceStatusSample>;

/** 默认读面:AirPlay / DLNA / Sendspin 各按 MA 权威状态读取。 */
export const defaultReadDeviceStatus: DeviceStatusReader = async (record) => {
  if (record.kind === "airplay") {
    const st = await readMaAirPlayPeerStatus(record.deviceId);
    return { state: st.state, position: st.position, unavailable: !st.available };
  }
  if (record.kind === "dlna") {
    const st = await getDlnaDeviceStatus(record.deviceId);
    return { state: st.state, position: st.position };
  }
  const target = await resolvePlayerId("sendspin", record.deviceId);
  const st = await readMaPlayerStatus({
    playerId: `sendspin:${record.deviceId}`,
    resolveTarget: () => target,
  });
  return {
    state: st.playbackState,
    position: st.position,
    unavailable: st.unavailable,
  };
};

export interface MaDeviceCheckerOptions {
  timeoutMs: number;
  readStatus?: DeviceStatusReader;
  /** 跨轮记忆:同一设备 BUFFERING 时进度是否推进。 */
  bufferingHistory?: Map<string, { position: number; stalled: number }>;
}

/** 检查一台物理设备;device 为 null 表示已订阅但 MA 清单里已消失(按离线处理)。 */
export async function checkMaDevice(
  device: PhysicalDevice | null,
  fallbackId: string,
  fallbackName: string,
  opts: MaDeviceCheckerOptions,
): Promise<CheckResult> {
  const id = `ma-device:${device ? device.id : fallbackId}`;
  const name = device ? device.name : fallbackName;
  const history = opts.bufferingHistory ?? new Map<string, { position: number; stalled: number }>();
  const category = "ma_device" as const;

  if (!device || device.records.length === 0 || !device.available) {
    history.delete(id);
    return {
      id,
      name,
      category,
      health: "error",
      reason: "设备离线：MA 未上报该设备可用",
      meta: { scope: "device" },
    };
  }

  // 在线但状态读面读不到 / 报不可用 → 异常;IDLE / PAUSED 正常。
  const reader = opts.readStatus || defaultReadDeviceStatus;
  let lastError = "";
  let anyReadable = false;
  for (const rec of device.records) {
    const { result, timedOut } = await withCheckTimeout(category, id, name, opts.timeoutMs, async () => {
      const st = await reader(rec);
      if (st.unavailable) return { ok: false, reason: "MA 读不到该设备播放状态" };
      anyReadable = true;
      const state = String(st.state || "").toUpperCase();
      if (state === "BUFFERING") {
        const prev = history.get(id);
        const stalled = prev && Math.abs(st.position - prev.position) < 0.01 ? prev.stalled + 1 : 1;
        history.set(id, { position: st.position, stalled });
        if (stalled >= 2) {
          return { ok: false, reason: "播放状态异常：持续缓冲且进度不推进" };
        }
        return { ok: true };
      }
      history.delete(id);
      return { ok: true };
    });
    if (timedOut) return { ...result, meta: { scope: "device" } };
    if (result.health === "error") {
      lastError = result.reason;
      break;
    }
  }
  if (lastError) {
    return {
      id, name, category, health: "error",
      reason: redactText(lastError), meta: { scope: "device" },
    };
  }
  if (!anyReadable && !lastError) {
    return {
      id, name, category, health: "error",
      reason: "设备在线但所有协议状态读面均不可用",
      meta: { scope: "device" },
    };
  }
  return {
    id, name, category, health: "ok", reason: "",
    meta: { scope: "device", kinds: device.kinds },
  };
}
