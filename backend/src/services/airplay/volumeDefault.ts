// ==================== AirPlay 音量缺省值(无 DB 依赖) ====================
//
// 为什么单独成文件:该值同时被
//   - 主进程的 deviceState(会 import db/index,读写 airplay_device_state);
//   - **子进程**的 bridgeSession(绝不能 import db —— 那条链会在 import 时就
//     `new Database(...)`,让子进程多开一条 671MB 库的连接)。
// 共用一个常量,避免两处各写一份而悄悄漂移。
//
// P2 C10(对齐 MA `FALLBACK_VOLUME=20`):普通接收器缺省 20%。
// shairport-sync 类软件衰减接收器例外:其音量曲线把 -30..0dB 再缩放,20%(-24dB)
// 在真机 loopback 实测近乎无声(2026 年 Fix-1 证据),必须保留 80%(-6dB)兜底。
// 判定只依赖发现到的型号/名称文本,不碰 DB,主/子进程都可安全调用。
export const DEFAULT_AIRPLAY_VOLUME = 20;
/** shairport-sync 类接收器的缺省音量(Fix-1 实测安全值,勿与 MA 的 20 混用)。 */
export const SHAIRPORT_FALLBACK_VOLUME = 80;

/** 按设备家族取缺省音量:shairport-sync(型号/TXT am/名称命中)⇒ 80,其余 ⇒ 20。
 *  从未设置过音量时才会用到;已落库/组下发的值优先。 */
export function defaultVolumeForDevice(
  dev?: { model?: string; am?: string; name?: string } | null,
): number {
  const s = `${dev?.model ?? ""} ${dev?.am ?? ""} ${dev?.name ?? ""}`.toLowerCase();
  return s.includes("shairport") ? SHAIRPORT_FALLBACK_VOLUME : DEFAULT_AIRPLAY_VOLUME;
}
