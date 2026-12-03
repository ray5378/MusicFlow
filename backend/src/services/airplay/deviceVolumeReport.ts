// ==================== 设备音量回报(DACP dmcp.*)(P2 D09)====================
//
// 接收端/Apple TV 通过 DACP 把设备侧音量回报给 sender:
//   `POST /ctrl-int/1/dmcp.device-volume=<dB>`(主音量旋钮)
//   `POST /ctrl-int/1/dmcp.volume=<dB>`(音量按键)
// dB 为线性标度 0..-30dB(每点 0.3dB),-144 = 静音。
//
// 采纳规则(对齐 MA player.py/update_volume_from_device):
//   ① 距本机上次下发音量 <2s ⇒ 视为 echo,忽略;
//   ② manufacturer=apple(HomePod/ATV 的 DACP 有 ~5s 延迟)⇒ 忽略,避免旧值回灌;
//   ③ 其余换算成 0..100 采纳(持久化 + 同步组桥,不回发本设备)。
// 本文件纯函数(时钟由调用方注入),便于单测。
export const AIRPLAY_VOLUME_MUTE_DB = -144;
/** 本机刚发过音量后,这段时间内的设备回报一律当 echo。 */
export const DEVICE_VOLUME_ECHO_MS = 2_000;

/** 解析 DACP 命令名里的音量回报。
 *  - 不是 `dmcp.*` 音量命令 ⇒ null(继续走普通命令路由);
 *  - 是但值缺失/非法 ⇒ NaN(路由据此回 400);
 *  - 合法 ⇒ dB 数值。 */
export function parseDacpVolumeReport(command: string): number | null {
  const m = /^dmcp\.(?:device-volume|volume)(?:=(.*))?$/.exec(String(command ?? ""));
  if (!m) return null;
  const raw = (m[1] ?? "").trim();
  if (!raw) return NaN;
  const db = Number(raw);
  return Number.isFinite(db) ? db : NaN;
}

export interface DeviceVolumeReportContext {
  now: number;
  lastLocalCommandAt?: number;
  /** 设备是否为 Apple(manufacturer=apple 或 model 为 AudioAccessory / AppleTV 系列)。 */
  isApple: boolean;
  echoWindowMs?: number;
}

export type DeviceVolumePlan =
  | { apply: false; reason: "echo" | "apple" }
  | { apply: true; volume: number; muted: boolean };

/** dB → 计划。不做持久化/组同步(副作用留给 control),保证纯函数可测。 */
export function planDeviceVolumeReport(db: number, ctx: DeviceVolumeReportContext): DeviceVolumePlan {
  if (ctx.lastLocalCommandAt !== undefined && ctx.now - ctx.lastLocalCommandAt < (ctx.echoWindowMs ?? DEVICE_VOLUME_ECHO_MS)) {
    return { apply: false, reason: "echo" };
  }
  if (ctx.isApple) return { apply: false, reason: "apple" };
  const muted = db <= AIRPLAY_VOLUME_MUTE_DB;
  const volume = muted
    ? 0
    : Math.max(0, Math.min(100, Math.round(((db + 30) / 30) * 100)));
  return { apply: true, volume, muted };
}
