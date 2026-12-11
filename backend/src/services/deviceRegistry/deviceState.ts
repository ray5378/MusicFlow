// ==================== Sendspin 按设备音量持久化 ====================
//
// 表 sendspin_device_state(client_id PK, volume, muted, updated_at):
//   - 设备级全局(不跟用户):任何用户调完落同一行,重连/重启后自动恢复;
//   - 主进程直写(WAL 多进程安全);
//   - 读失败一律回退(无行/null),绝不阻断播控热路径。
//
// 2026-12-11(MA-Only 收尾):native 时代的三层机制已整块删除 ——
//   · 「解绑清库」(purgeDeviceArtifacts / deleteDeviceVolumeState):解绑由 MA 的
//     sendspin provider 执行,MF 侧没有「解绑」动作入口;
//   · 「按 hostname 认设备身份」(saveDeviceHostname / listClientIdsByHostname /
//     rememberHostnameByIp 等):hostname 唯一来源是已删除的 6053 deviceInfo 桥,
//     全仓零调用方;设备身份现在由 MA 的 clientId 唯一确定;
//   · 「拨号守卫」(saveDeviceHost / getDeviceLastHost / isHostOfDisabledDevice):
//     自建 sendspin server 的自动拨号随 native 退役,MF 不再主动拨号。
// 2026-12-11(v5.1.6):`disabled` 列与它的读写也一并删除 —— 该列只剩「读」没有
//   「写」(saveDeviceDisabled 随 native 删除,`PUT /v1/peers/:id/disabled` 对 sendspin
//   明确返回 400,sendspin 插件也不再下发禁用动作)。留着它是纯陷阱:一旦历史行
//   disabled=1,那台设备会被 peer reconcile 永久过滤且没有任何 UI 能恢复它。
// 因此本文件只剩「音量 / 静音」这一层持久化。
import { sqlite } from "../../db/index.js";
import { createLogger } from "../../utils/logger.js";
// P1 纯搬迁：已知设备 ID 读取已移到 services/deviceRegistry，此处 re-export 兼容。
import { listKnownDeviceIds } from "./index.js";
export { listKnownDeviceIds };

const log = createLogger("Sendspin");

export interface DeviceVolumeState {
  volume: number;
  muted: boolean;
}

function clampVol(v: unknown): number {
  const n = typeof v === "number" ? Math.round(v) : DEFAULT_SENDSPIN_VOLUME;
  return Math.min(100, Math.max(0, Number.isFinite(n) ? n : 100));
}

/** Sendspin 组音量的**出厂缺省值**(0-100)。
 *
 *  为什么不是 100:设备一重连,输出级音量就会被刷成这里的值;若停在 100,
 *  用户「设备硬件音量 × 组音量」里的第二把旋钮就被顶到满 —— 2026-10-05 实测:
 *  esp32-player2 设备自重启后一上线服务端就推 volume=100,听感上「音量突然非常
 *  大声」(约 3 倍)。默认压到 20 后,「从没调过音量」的设备只会安静地小声起步,
 *  用户再往上推;真正设过音量的走 `getDeviceVolumeState` 播种,不会被默认值盖掉。 */
export const DEFAULT_SENDSPIN_VOLUME = 20;

/**
 *  读某设备持久音量:无行/读失败返回 null(调用方用缺省 DEFAULT_SENDSPIN_VOLUME/false)。
 */
export function getDeviceVolumeState(clientId: string): DeviceVolumeState | null {
  try {
    if (!clientId) return null;
    const row = sqlite
      .prepare("SELECT volume, muted FROM sendspin_device_state WHERE client_id = ?")
      .get(clientId) as any;
    if (!row) return null;
    return { volume: clampVol(row.volume), muted: row.muted === 1 };
  } catch (e: any) {
    log.warn(`[device-state] 读 ${clientId} 失败: ${e?.message || e}`);
    return null;
  }
}

/** 写某设备音量/静音(按字段合并,另一字段保持):播控热路径调用,失败只记日志。 */
export function saveDeviceVolumeState(
  clientId: string,
  patch: { volume?: number; muted?: boolean },
): void {
  try {
    if (!clientId) return;
    const cur = getDeviceVolumeState(clientId);
    const volume = patch.volume === undefined ? (cur?.volume ?? DEFAULT_SENDSPIN_VOLUME) : clampVol(patch.volume);
    const muted = patch.muted === undefined ? (cur?.muted ?? false) : !!patch.muted;
    sqlite
      .prepare(
        `INSERT INTO sendspin_device_state (client_id, volume, muted, updated_at)
         VALUES (?, ?, ?, ?) ON CONFLICT(client_id) DO UPDATE SET
         volume = excluded.volume, muted = excluded.muted, updated_at = excluded.updated_at`,
      )
      .run(clientId, volume, muted ? 1 : 0, new Date().toISOString());
  } catch (e: any) {
    log.warn(`[device-state] 写 ${clientId} 失败: ${e?.message || e}`);
  }
}
