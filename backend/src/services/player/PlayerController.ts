// Player 状态管理 + 双层去抖转发 + 乐观窗口。对照 MA:
//   - players/controller.py trigger_player_update (0.25s 去抖)
//   - call_later(0.5s) 转发到 player_queues.on_player_update
//
// 乐观窗口(两段,2026-09-21 拆开):
//   阶段 1 beginOptimistic —— cast 命令发出**前**调用,只做「屏蔽切歌瞬态」
//     (对照 MA 乐观设态:命令发出前先把 _attr_playback_state = PLAYING)。
//   阶段 2 armOptimisticTimeout —— cast **成功返回后**调用,起 5s「等设备确认 PLAYING」
//     (对照 MA PLAYBACK_START_TIMEOUT = 5.0)。
//   拆开的理由:合在一起时那 5s 覆盖了 Stop→SetAVTransportURI→Play 三次 SOAP 往返
//   (单次超时 8s),窗口必然在 cast 返回前先到点 —— 判出的 stalled 只是「命令还没发出去」,
//   语义与 MA 根本不是一回事(MA 那个 5s 从命令送达后起算)。
import { PlaybackTracker, type TrackDecision } from "./PlaybackTracker.js";
import { PlaybackState, PlayerState, toCompareState } from "./types.js";
import { touch } from "../memory/reclaim.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("PlayerController");

const DEBOUNCE_LAYER1_MS = 250;  // player 层去抖
const DEBOUNCE_LAYER2_MS = 500;  // → queue 层去抖
const PLAY_TIMEOUT_MS = 5000;    // 乐观窗口上限
// DLNA 单独放宽:投给音箱的是「整曲缓冲后回环」的实时流,网络源歌曲首字节
// 实测 10~20s(240:kuwo/soda 源 + 整曲下载)。沿用 5s 会在每次起播都判 stalled
// → 重投/切歌 → 整队被慢源推着走,并把事件循环拖到 /status 12s、HA/客户端全超时
// (2026-10-21 真机:主卧连续跳 20+ 首)。AirPlay/Sendspin 仍维持 5s。
const DLNA_PLAY_TIMEOUT_MS = 25_000;
// PLAYING 期本地节拍。对照 MA `players/controller.py:_poll_players`(3210-3216):
// MA 每 0.5s 把本地推算的 corrected_elapsed_time 推给队列侧,不等设备上报。
// 本仓设备状态采样是 5s(QueueController.startPollLoop),若结束判定只看采样点,
// 「位置到时长 + END_GRACE_MS」会被采样粒度拖成 ~10s 才生效。
const OVERRUN_TICK_MS = 500;

type DecisionFn = (decision: TrackDecision, playerId: string) => void;

interface OptimisticState {
  mediaUri: string;
  startedAt: number;
  /** 5s「等 PLAYING」窗口的定时器。cast 命令**送达前**为 null —— 见 beginOptimistic。 */
  timeoutTimer: ReturnType<typeof setTimeout> | null;
}

export class PlayerController {
  private trackers = new Map<string, PlaybackTracker>();
  private latest = new Map<string, PlayerState>();
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private forwardTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private optimistic = new Map<string, OptimisticState>();
  // 去抖窗口内 tracker 给出的最新决策;evaluate 时转发非 none 的那个。
  // 关键:tracker 在 reportState 时即时喂入,这样同一去抖窗口内的
  // PLAYING→IDLE 迁移也能被捕获(否则 evaluate 只看到合并后的 IDLE)。
  private pendingDecision = new Map<string, TrackDecision>();
  /** PLAYING 期本地节拍的定时器(见 OVERRUN_TICK_MS)。 */
  private overrunTimer: ReturnType<typeof setInterval> | null = null;
  /** 由 QueueController 注入。 */
  onDecision: DecisionFn = () => {};
  /**
   * 播放位置推进的注入点（C 方案：曲末提前预解析下一首）。
   *
   * 由 `QueueController.registerPlayer` 挂上 —— 只有队列侧才知道「下一首是谁」，也才有
   * `peekUpcomingPositions` 需要的只读队列视图。本类只做「playerId + 位置」的转述：
   * 语义（是否进窗口 / 幂等 / fire-and-forget）全在 services/player/drainPreheat.ts。
   *
   * 默认空实现 ⇒ 未注册时（单测替身 / 纯 PlayerController 用法）行为与改动前完全一致。
   * 回调**必须自己吞掉异常**：tracker 侧也兜了一层，这里是第二道保险。
   */
  onPositionAdvance: (playerId: string, posSec: number, durSec: number) => void = () => {};

  private trackerOf(playerId: string): PlaybackTracker {
    let t = this.trackers.get(playerId);
    if (!t) {
      t = new PlaybackTracker();
      // 曲末预热：把「哪个 player」缝到 tracker 的纯位置通知上。
      // 在**创建时**绑定即可 —— playerId 与 tracker 一一对应且终身不变（pruneOrphans 删掉
      // 后重建会重新绑，不会悬空）。
      t.onPositionAdvance = (posSec: number, durSec: number) =>
        this.onPositionAdvance(playerId, posSec, durSec);
      this.trackers.set(playerId, t);
    }
    return t;
  }

  /** 协议端点上报状态。0.25s 去抖后转发。 */
  reportState(state: PlayerState): void {
    touch(); // 标记活动:播放状态上报(有设备在播/切歌/seek 都算活跃)
    this.latest.set(state.playerId, state);
    // debug:设备→服务端的状态上报原始值(设备侧真相)。拖动后被"回退"的观感,
    // 多半能在这一行看到 UI 之外的真实位置序列。
    log.debug(`[PlayerController][report] ${state.playerId}: ${state.playbackState} pos=${state.position} dur=${state.duration} uri=${state.mediaUri || "-"} opt=${!!this.optimistic.get(state.playerId)}`);
    // 乐观窗口:若该 player 正在切歌,忽略 IDLE/异常上报,只接受 PLAYING(确认成功)
    const opt = this.optimistic.get(state.playerId);
    if (opt) {
      if (state.playbackState === PlaybackState.PLAYING) {
        // 切歌成功,关闭乐观窗口,让正常去抖流程处理(u1→u2 = track_changed)。
        // 对照 MA:收到 PLAYING 即确认成功,不要求 URI 精确匹配 ——
        // 设备可能不上报 CurrentTrackURI(GENA LastChange 常缺此字段),
        // 或上报的 URI 与我们的 streamUrl 不一致(设备解析/重定向),
        // 强制 URI 匹配会导致乐观窗口永远无法关闭 → 5s 超时 → stalled 死循环。
        this.clearOptimistic(state.playerId);
        // 落入下方正常去抖逻辑(不 return)
      } else {
        // 乐观窗口内忽略非 PLAYING 上报(屏蔽瞬态 STOPPED/TRANSITIONING)
        log.debug(`[PlayerController][optimistic] ${state.playerId}: 窗口内忽略 ${state.playbackState}(等待 PLAYING 确认)`);
        return;
      }
    }
    const playerId = state.playerId;
    // 即时喂 tracker:捕获去抖窗口内的状态迁移(如 PLAYING→IDLE 自然结束)。
    const decision = this.trackerOf(playerId).update(toCompareState(state));
    this.pendingDecision.set(playerId, decision);
    // F3:切歌/结束决策时间敏感 —— 跳过两层去抖立即派发。下游 QueueController.handleDecision
    // 的 `advancing` 守卫已防重入(playCurrent 期间二次 advance 被吞),无需额外一次性闸。
    // 仅 advance/track_changed/ended 走快路径;idle_early/stalled/frozen 仍走去抖
    // (它们含复查/异步判定,需窗口合并瞬态,误触发代价高)。
    if (decision === "advance" || decision === "track_changed" || decision === "ended") {
      this.pendingDecision.delete(playerId);
      // 这三个分支绝不可能是 "none"(上面 if 已排除),无需再判空。
      log.debug(`[PlayerController][evaluate] t=${Date.now()} ${playerId}: decision=${decision} (fast-path, skip debounce)`);
      this.onDecision(decision, playerId);
      return;
    }
    // 第一层去抖:250ms 内多次上报合并
    const existing = this.debounceTimers.get(playerId);
    if (existing) clearTimeout(existing);
    this.debounceTimers.set(playerId, setTimeout(() => {
      this.debounceTimers.delete(playerId);
      this.scheduleForward(playerId);
    }, DEBOUNCE_LAYER1_MS));
  }

  private scheduleForward(playerId: string): void {
    // 第二层去抖:再等 500ms 后做决策
    const existing = this.forwardTimers.get(playerId);
    if (existing) clearTimeout(existing);
    this.forwardTimers.set(playerId, setTimeout(() => {
      this.forwardTimers.delete(playerId);
      this.evaluate(playerId);
    }, DEBOUNCE_LAYER2_MS));
  }

  private evaluate(playerId: string): void {
    // 转发去抖窗口内 tracker 给出的最新非 none 决策。
    const decision = this.pendingDecision.get(playerId);
    this.pendingDecision.delete(playerId);
    if (decision && decision !== "none") {
      log.debug(`[PlayerController][evaluate] t=${Date.now()} ${playerId}: decision=${decision}`);
      this.onDecision(decision, playerId);
    }
  }

  /** 开始乐观窗口(阶段 1):cast 命令发出**前**调用。屏蔽此期间的 IDLE/STOPPED 瞬态上报。
   *  此处**不计时** —— 计时在 cast 送达后由 armOptimisticTimeout 起(见文件头注释)。 */
  beginOptimistic(playerId: string, mediaUri: string): void {
    this.clearOptimistic(playerId);
    this.optimistic.set(playerId, { mediaUri, startedAt: Date.now(), timeoutTimer: null });
  }

  /** 阶段 2:cast 命令已送达,开始 5s「等设备确认 PLAYING」计时。
   *  窗口若已在 cast 期间被 PLAYING 关掉(设备抢在 cast 返回前就报了 PLAYING),
   *  说明 cast 已经成功,不需要也不再计时。 */
  armOptimisticTimeout(playerId: string): void {
    const opt = this.optimistic.get(playerId);
    if (!opt || opt.timeoutTimer) return;
    const timeoutMs = playerId.startsWith("dlna:") ? DLNA_PLAY_TIMEOUT_MS : PLAY_TIMEOUT_MS;
    opt.timeoutTimer = setTimeout(() => {
      this.optimistic.delete(playerId);
      // debug:窗口超时 = 窗口内没等到设备报 PLAYING。这是"投出去但没播起来"的关键信号,
      // 上面还会有一条 [stalled] 决策日志;两者成对出现说明重投链路在跑。
      log.debug(`[PlayerController][optimistic] ${playerId}: 阶段2 超时(${timeoutMs}ms 未收到 PLAYING)sourceReady=${!this.isSourcePending(playerId)} → stalled`);
      this.onDecision("stalled", playerId);
    }, timeoutMs);
    log.debug(`[PlayerController][optimistic] ${playerId}: 阶段2 起 ${Math.round(timeoutMs / 1000)}s 等 PLAYING 计时`);
  }

  private clearOptimistic(playerId: string): void {
    const opt = this.optimistic.get(playerId);
    if (!opt) return;
    if (opt.timeoutTimer) clearTimeout(opt.timeoutTimer);
    this.optimistic.delete(playerId);
    log.debug(`[PlayerController][optimistic] ${playerId}: 窗口关闭(耗时 ${Date.now() - opt.startedAt}ms)`);
  }

  /** 显式结束乐观窗口(cast 失败 / 显式撤销时调)。cast **成功**不调这个 ——
   *  那时应调 armOptimisticTimeout 进入阶段 2,把窗口留给「等设备确认 PLAYING」。 */
  endOptimistic(playerId: string): void {
    this.clearOptimistic(playerId);
  }

  getLatest(playerId: string): PlayerState | undefined {
    return this.latest.get(playerId);
  }

  /**
   * 起播前注入当前曲的**已知时长(秒)**,供 PlaybackTracker 判「是否真播完」。
   *
   * 由 QueueController.playCurrent 在 cast **之前**调用(早于 resetTracker),
   * 这样 cast 期间设备上报的瞬态也带着正确时长。
   * reset()/resetTracker() **不清**此值 —— 它们是"清上一首的迁移状态",
   * 而时长属于"当前曲"的固有属性(stalled 重投同一首时仍需它)。
   */
  setExpectedDuration(playerId: string, seconds: number): void {
    this.trackerOf(playerId).setExpectedDuration(seconds);
  }

  /** 切歌后重置 tracker 的 prev 状态 + 残留去抖。对照 MA:play_index 后清空 prev_state,
   *  避免上一首的 PLAYING→IDLE 迁移在切歌瞬态再次触发 advance 决策。
   *  仅重置 tracker + pending + 去抖定时器,不清乐观窗口(由 beginOptimistic 管理),不清 latest。 */
  resetTracker(playerId: string): void {
    this.trackerOf(playerId).reset();
    this.clearPending(playerId);
  }

  /**
   * 源侧「未就绪 / 已就绪」闸门(2026-11-29 240 事故)。
   *
   * QueueController.playCurrent 进入即打开(true),cast 成功返回 / 确认 PLAYING 后关闭
   * (false)。打开期间 tracker 不累计 IDLE 卡死墙钟、tick 不返回 stalled ——
   * 否则自动切歌时「设备仍报上一首 IDLE + 本曲还在取源」会被 15s 判死,
   * 进而重投/重建路由、把正在用的桥会话拆掉(整曲静音)。
   *
   * 语义与判据全部在 PlaybackTracker,本类只做 playerId → tracker 的转述。
   */
  noteSourcePending(playerId: string, pending: boolean): void {
    this.trackerOf(playerId).noteSourcePending(pending);
  }

  isSourcePending(playerId: string): boolean {
    return this.trackerOf(playerId).isSourcePending();
  }

  reset(playerId: string): void {
    this.trackerOf(playerId).reset();
    this.latest.delete(playerId);
    this.clearPending(playerId);
    this.clearOptimistic(playerId);
  }

  /** 启动 PLAYING 期的本地节拍(对照 MA `_poll_players`)。幂等,由 index.ts 启动时调一次。
   *  节拍本身**不触设备**,只让 tracker 用「末次快照 + 墙上时钟」推进结束判定 ——
   *  否则设备采样 5s 一次时,「唱完还停着」要等采样 + 宽限 ≈ 10s 才切歌。 */
  startOverrunTicker(): void {
    if (this.overrunTimer) return;
    this.overrunTimer = setInterval(() => this.tickTrackers(Date.now()), OVERRUN_TICK_MS);
  }

  stopOverrunTicker(): void {
    if (this.overrunTimer) { clearInterval(this.overrunTimer); this.overrunTimer = null; }
  }

  private tickTrackers(now: number): void {
    for (const [playerId, tracker] of this.trackers) {
      const decision = tracker.tick(now);
      if (decision === "none") continue;
      // 去抖窗口里已有非 none 决策在等转发 → 交给它,避免同一首派发两次。
      const pending = this.pendingDecision.get(playerId);
      if (pending && pending !== "none") continue;
      // 本地节拍不经过设备事件去抖(它天生无风暴:每 tick 每 player 至多一条),
      // 而走 pendingDecision 会被窗口内后到的 reportState 用 "none" 覆盖掉。
      this.clearPending(playerId);
      log.debug(`[PlayerController][overrun] ${playerId}: decision=${decision}`);
      this.onDecision(decision, playerId);
    }
  }

  /** 清掉该 player 未派发的决策与两层去抖定时器。 */
  private clearPending(playerId: string): void {
    this.pendingDecision.delete(playerId);
    const d = this.debounceTimers.get(playerId); if (d) { clearTimeout(d); this.debounceTimers.delete(playerId); }
    const f = this.forwardTimers.get(playerId); if (f) { clearTimeout(f); this.forwardTimers.delete(playerId); }
  }

  /** 孤儿清理:删除已不在合法 playerId 集合的 tracker/最新状态/决策/乐观窗口
   *  (设备/组删除后残留,key 只增不删)。由 memory/pruneOrphans 定期调用。 */
  pruneOrphans(validPlayerIds: Set<string>): void {
    for (const k of this.trackers.keys()) if (!validPlayerIds.has(k)) this.trackers.delete(k);
    for (const k of this.latest.keys()) {
      if (validPlayerIds.has(k)) continue;
      this.latest.delete(k);
      this.pendingDecision.delete(k);
      this.clearOptimistic(k);
      const d = this.debounceTimers.get(k); if (d) { clearTimeout(d); this.debounceTimers.delete(k); }
      const f = this.forwardTimers.get(k); if (f) { clearTimeout(f); this.forwardTimers.delete(k); }
    }
  }
}
