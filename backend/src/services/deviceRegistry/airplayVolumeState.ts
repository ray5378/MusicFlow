// AirPlay 按设备音量/静音持久化（中立层）
//
// 2026-12-10 native 整树删除：原 `services/airplay/deviceState.ts` 只依赖 DB 与两个纯函数常量，
// 与传输无关，MA-Only 下仍要「重启后回吐上次音量」这一语义（否则客户端重连会把缺省值
// 当权威回推，等同强制音量）。故原样下沉到 deviceRegistry，去掉 AP2 抖动缓冲字段
// （那是 native AP2 传输的旋钮，随子树删除）。
import { sqlite } from "../../db/index.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("AIRPLAY");

/** 从未设置过音量的 AirPlay 设备缺省值（0-100）。对齐 MA `FALLBACK_VOLUME=20`；
 *  shairport-sync 类软件衰减接收器例外，见 defaultVolumeForDevice。 */
export const DEFAULT_AIRPLAY_VOLUME = 20;
/** shairport-sync 类接收器的缺省音量（Fix-1 真机实测安全值，勿与 MA 的 20 混用）。 */
export const SHAIRPORT_FALLBACK_VOLUME = 80;

/** 按设备家族取缺省音量：型号/TXT am/名称命中 shairport ⇒ 80，其余 ⇒ 20。 */
export function defaultVolumeForDevice(
  dev?: { model?: string; am?: string; name?: string } | null,
): number {
  const s = `${dev?.model ?? ""} ${dev?.am ?? ""} ${dev?.name ?? ""}`.toLowerCase();
  return s.includes("shairport") ? SHAIRPORT_FALLBACK_VOLUME : DEFAULT_AIRPLAY_VOLUME;
}

export interface AirPlayVolumeState {
  volume: number;
  muted: boolean;
}

function clampVol(v: unknown): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : DEFAULT_AIRPLAY_VOLUME;
  return Math.min(100, Math.max(0, n));
}

/** 读某设备持久音量：无行 / 读失败 → null（调用方用 defaultVolumeForDevice）。 */
export function getAirPlayVolumeState(deviceId: string): AirPlayVolumeState | null {
  try {
    if (!deviceId) return null;
    const row = sqlite
      .prepare("SELECT volume, muted FROM airplay_device_state WHERE device_id = ?")
      .get(deviceId) as any;
    if (!row) return null;
    return { volume: clampVol(row.volume), muted: row.muted === 1 };
  } catch (e: any) {
    log.warn(`[airplay-volume] 读 ${deviceId} 失败: ${e?.message || e}`);
    return null;
  }
}

/** 写音量/静音（字段级合并：未给的字段保持原值；无行时用缺省）。失败只记日志。 */
export function saveAirPlayVolumeState(
  deviceId: string,
  patch: { volume?: number; muted?: boolean },
): void {
  try {
    if (!deviceId) return;
    const cur = getAirPlayVolumeState(deviceId);
    const volume = patch.volume === undefined ? (cur?.volume ?? DEFAULT_AIRPLAY_VOLUME) : clampVol(patch.volume);
    const muted = patch.muted === undefined ? (cur?.muted ?? false) : !!patch.muted;
    sqlite
      .prepare(
        `INSERT INTO airplay_device_state (device_id, volume, muted, ap2_latency_ms, updated_at)
         VALUES (?, ?, ?, 0, ?) ON CONFLICT(device_id) DO UPDATE SET
         volume = excluded.volume, muted = excluded.muted, updated_at = excluded.updated_at`,
      )
      .run(deviceId, volume, muted ? 1 : 0, new Date().toISOString());
  } catch (e: any) {
    log.warn(`[airplay-volume] 写 ${deviceId} 失败: ${e?.message || e}`);
  }
}

/** 删某设备持久音量行（用户**永久删除**设备时调）。失败只记日志。 */
export function deleteAirPlayVolumeState(deviceId: string): void {
  try {
    if (!deviceId) return;
    sqlite.prepare("DELETE FROM airplay_device_state WHERE device_id = ?").run(deviceId);
  } catch (e: any) {
    log.warn(`[airplay-volume] 删 ${deviceId} 失败: ${e?.message || e}`);
  }
}
