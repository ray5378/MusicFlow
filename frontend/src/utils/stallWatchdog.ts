// Web 本地播放「无进展看门狗」纯判定（player.ts 在 250ms 进度轮询里调用）。
//
// 背景：Howler 2.2.4 html5 模式只监听 <audio>.error，不监听 stalled/waiting。
// 流在换源 / 首字节等待 / 缓冲挂起时既不 ended 也不 error → UI 永久停住、无法下一首。
// 这里检测「想播但 position 零前进」，命中即由调用方走播放失败兜底（静默自动下一首）。
//
// 阈值口径（跨仓对齐客户端 player_watchdog_policy.dart）：
//   - idle（从未拿到音源，readyState<2）：45s。Web 首字节最坏链路 =
//     服务端换源预算 15s + 整曲缓冲有界等待 8s + ffmpeg 首字节超时 15s = 38s，
//     取 45s（38s + 7s 余量）覆盖整条链，不会在慢源合法出首字节前误跳；服务端自身超时后
//     会关闭响应，看门狗只是最后兜底。客户端 idle 档 25s 不适用——客户端音源在起播前已 resolve。
//   - loading（已拿到音源 readyState>=2 但位置零前进）：30s = 客户端
//     kStreamLoadNoProgressCeilingMs（客户端 loading 档 45s），属真卡死。
export const WEB_STALL_IDLE_CEILING_MS = 45_000;
export const WEB_STALL_LOADING_CEILING_MS = 30_000;
/** position 前进超过该秒数视为有进展、复位计时（避开缓冲抖动与浮点噪声）。 */
const POS_ADVANCE_EPS_SEC = 0.3;

export type StallLevel = "idle" | "loading" | "none";
export interface StallState {
  level: StallLevel;
  since: number;
  lastPos: number;
}

export function newStallState(): StallState {
  return { level: "none", since: 0, lastPos: -1 };
}

/**
 * 推进一帧看门狗状态（原地更新 state）。
 * @param rawPos Howler seek() 的原始位置（秒）；首字节前为 0。
 * @param hasSource audio.readyState >= 2（已可播当前帧）。
 * @param now 当前时间戳（ms）。
 * @returns true = 已越过阈值，调用方应自动跳下一首。
 */
export function tickStallWatchdog(
  state: StallState,
  rawPos: number,
  hasSource: boolean,
  now: number,
): boolean {
  if (rawPos > state.lastPos + POS_ADVANCE_EPS_SEC) {
    state.lastPos = rawPos;
    if (state.level !== "none") { state.level = "none"; state.since = 0; }
    return false;
  }
  const level: "idle" | "loading" = hasSource ? "loading" : "idle";
  if (level !== state.level) { state.level = level; state.since = now; }
  const ceiling = level === "idle" ? WEB_STALL_IDLE_CEILING_MS : WEB_STALL_LOADING_CEILING_MS;
  return now - state.since >= ceiling;
}
