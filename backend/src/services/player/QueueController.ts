// 队列管理 + 切歌决策。对照 MA player_queues/controller.py:
//   - on_player_update → _handle_playback_progress_report → play_index
//   - mark_ended(保留 items)
//
// 接管原 QueueManager 的决策职责；兼容层见 services/queueCompat.ts（纯数据层）。
import { EventEmitter } from "events";
import { eq } from "drizzle-orm";
import { db, sqlite } from "../../db/index.js";
import { albums, deviceQueues, groupQueues, songs } from "../../db/schema.js";
import { PlayMode, PlayerState, PlaybackState, QueueItem, QueueSnapshot } from "./types.js";
import { UniversalPlayer } from "./UniversalPlayer.js";
import { getPlayerController } from "./index.js";
// [A3 2026-12-10] native DLNA 子树删除：base 取 baseUrl，设备在线态/对齐改走 MA 视图
// 与 MA 的「起播即落位」（见 rejoinMembers）。
import { getEffectiveBaseUrl } from "../baseUrl.js";
import { resolveRendererDetailed, rendererResolveThrow } from "./bindings.js";
import { PROTOCOL_AIRPLAY, PROTOCOL_DLNA, PROTOCOL_SENDSPIN } from "./protocols.js";
import { getCachedPlayability } from "../source/online/streamFallback.js";
import { getPreProbeScheduler } from "./preProbeScheduler.js";
import { prefetchSong, prefetchUpcoming, releasePrefetchBucket } from "../source/prefetchCache.js";
import { releaseSongMemStreams } from "../source/bufferedFetch.js";
import { preheatNextOnDrain, resetDrainPreheat } from "./drainPreheat.js";
import { getContentJudgeSettings } from "../contentJudge/config.js";
import { createGroupProtocolPlayer, getGroupStatus, hasOnlineMember, noteGroupSourcePending } from "../group/protocolPlayer.js";
import { checkPlayTarget } from "../playTarget.js";
import { getGroupManager } from "../group/index.js";
import { isMaBackend } from "../ma/config.js";
import { suffixToMime } from "../queueCompat.js";
import type { TrackDecision } from "./PlaybackTracker.js";
import { createLogger } from "../../utils/logger.js";
// 阶段 5:队列随机播放统一走智能随机门面(停用/异常回退普通 Fisher-Yates)。
// pluginAccess 与算法层只依赖 db/config/identity,不反向 import 队列,无循环。
import { smartShuffleApi } from "../pluginAccess.js";
import { recordPlay } from "../playHistory.js";
import { markSeekIssued, withinSeekSettle, logSeekSettleSuppressed, clearSeekSettle } from "./seekSettle.js";
import { withinPauseStopSettle, clearPauseStop, markPauseStopIssued } from "./pauseStopSettle.js";
import { getPlaybackSpeed, setPlaybackSpeed, normalizePlaybackSpeed } from "./playbackSpeed.js";
import { noteStudyPlayback } from "../study/progress.js";
import { prefetchCoverForSongById } from "../covers.js";

const log = createLogger("QueueController");

/** 「成功播放」的判定线（毫秒）：播够这么久 ⇒ 这首是好歌（见 clearRepeatDeadIfHealthy）。
 *  取 30s 与事故里的「30s 截断」正好同量级，故清零时**必须**叠加「当前没被判死」这个条件。 */
const REPEAT_ONE_HEALTHY_PLAY_MS = 30_000;

/** [B 2026-12-12] 「MA 已在这首上起播」的采纳窗口：MA 说出来已在播、且位置还很小，
 *  才认为是「同一次起播的另一半」而不是「用户已经在听第 3 分钟」。
 *  超这个值一律不采纳 ⇒ 交回原逻辑（重投），避免把正在进行的播放误判成刚起播。 */
const NATIVE_ADOPT_MAX_POS_MS = 5_000;

/** `advance` 决策时等 MA「自己前进」的观察窗（ms）。
 *
 *  MA 队列里垫着预灌项时，曲末它自己 `_play_index(next)`；同一时刻 MF 的 tracker
 *  也因为「上一首到时长 + IDLE」判 `advance`。两条通道都成立 ⇒ MA 记一次、MF 再 cast
 *  一次 = 同一首播两遍（240 实测 MA 播放记录两条、开头再从头）。窗口用来让第一条通道
 *  先把 `mediaSongId` 换到新曲，再决定要不要重投。
 *  `MF_MA_ADVANCE_WAIT=0` 关掉（回旧行为）；负数视为关闭。
 */
const MA_SELF_ADVANCE_WAIT_MS = (() => {
  const raw = process.env.MF_MA_ADVANCE_WAIT;
  if (raw === undefined || raw === "") return 1_200;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 1_200;
})();

/** 观察窗内的查询间隔（ms）。120 ≈ MA 起流到回报新 `mediaSongId` 的常见量级。 */
const MA_SELF_ADVANCE_POLL_MS = 120;

/** PlayerController 用 "dlna:<deviceId>" / "group:<groupId>" 作 playerId;
 *  QueueController 内部用裸 id。此函数在 handleDecision 入口剥前缀,
 *  保持 QueueController 全程用裸 id 作 key(设备队列存 device_queues,组队列存 group_queues)。 */
function stripPlayerPrefix(playerId: string): string {
  if (playerId.startsWith("dlna:")) return playerId.slice(5);
  if (playerId.startsWith("group:")) return playerId.slice(6);
  if (playerId.startsWith("airplay:")) return playerId.slice(8);
  if (playerId.startsWith("sendspin:")) return playerId.slice(9);
  return playerId;
}

/**
 * 给 playCurrent 里「理论上可能永不返回」的 await 加硬顶(2026-10-21 240 现网事故)。
 *
 * 事故形态:HiVi 的 `advancing` 被一次 `playCurrent` 永久占用 ——
 * `next`/`play` 全部在 `if (this.advancing.has(id)) return` 处被**静默吞掉**
 * (接口仍回 `{"success":true}`,日志里连 playCurrent 都没有),用户观感就是
 * 「一直卡在同一首,点别的歌也没反应」。poll 循环同样跳过该设备,所以连状态都不再上报。
 *
 * 无法取消底层调用(socket/SQLite 无取消语义),所以这里只保证**调用方一定会继续**:
 * 超时后按调用方给的兜底值返回,原 promise 的迟到结果/异常被就地吞掉
 * (迟到的 rejection 不得变成 unhandledRejection —— 那会直接杀进程)。
 */
function withTimeout<T>(
  p: Promise<T>,
  ms: number,
  label: string,
  fallback: () => T,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // 先把迟到分支吃掉(与下面的 race 各挂一个 handler,互不影响)。
  p.catch(() => { /* 超时后迟到失败:忽略 */ });
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      log.warn(`[QueueController][timeout] ${label}: 超过 ${ms}ms 未返回,强制继续(避免 advancing 永久占用)`);
      resolve(fallback());
    }, ms);
    timer.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

interface QueueData {
  items: QueueItem[];
  currentIndex: number;
  playMode: PlayMode;
  isActive: boolean;
  ended: boolean;  // 对照 MA mark_ended
  /** **内容来源标记**(纯内存,不持久化),形如 `playlist:<playlistId>`。
   *
   *  由起播入口在播「歌单/专辑/艺人」等内容时写入,播单曲 / 清空时置空。
   *  用途:播放触发的后台自动匹配(runPlaylistAutoMatch)跑完后,据此**精确**判断
   *  「这条队列还是刚才那个歌单吗」,再决定能否把新匹配到的曲目追加到队尾。
   *
   *  为什么必须在内存里记而不是查库:三张队列表(device_queues / group_queues /
   *  local_queues)**都没有来源字段**,服务端无法从数据侧确证队列归属;而靠
   *  「队列长度 + 首曲 id」快照去猜会误判(用户中途加一首就对不上;两个同长度的
   *  歌单还会撞车)。内存标记则天然精确,且**进程重启即失效 = 绝不补错队列**。 */
  contentContext?: string;
  /** **本次播放归属用户**(纯内存,不持久化)。学习音频播放到远端(DLNA/组/AirPlay/
   *  sendspin)时,服务端据此把学习记录写到该用户名下;为空则跳过(如设备队列没有
   *  登录用户上下文,由控制端上报)。记录按用户隔离,不同用户互不可见。 */
  ownerUserId?: string;
  /** 洗牌序(一轮内不重复的队列 index 序列)与位置;随队列重建,不持久化。
   *  与 web 端播放器(v1.7.43 洗牌序)语义对齐:随机播放 = 固定序列一轮不重复。 */
  shuffleOrder?: number[];
  shufflePos?: number;
  shuffleLen?: number;
}

/** 「可听显示延迟」持有(4.11.12)。
 *
 *  泵路径(混合组 / AirPlay 桥 / sendspin)在**内容推完**时就判 advance 并切
 *  currentIndex,而设备侧还有一段缓冲没播(240 实测约 9.8s)。若立刻广播新
 *  currentIndex/currentMedia,Web / HA / 客户端会在上一首还能听见的时候就显示
 *  下一首的封面歌名。这里把**显示**按住到旧曲真正播完:
 *   - `until`   = 旧曲可听结束时刻(由最后一次 PLAYING 位置外推);
 *   - `releaseAt` = 硬顶(until + 5s),设备迟迟不进入新曲时也要放开;
 *   - snapshot / status 出口在持有期间返回旧曲(index/media)与推算位置。
 *  用户主动操作(play/pause/stop/seek/next/prev/清队列)一律立即清除。 */
interface DisplayHold {
  index: number;
  item: QueueItem;
  /** 旧曲时长(秒)。 */
  duration: number;
  /** 旧曲可听结束的绝对时刻(ms)。 */
  until: number;
  /** 硬顶释放时刻(ms)。 */
  releaseAt: number;
  /** 设持有时设备上报的位置(秒):新曲 position 从 0 重新走 ⇒ `< 该值` 即已换曲。 */
  posAtSet: number;
  /** 设持有时的绝对时刻(ms):外推旧曲显示位置用。 */
  setAt: number;
  /** 设持有时的倍速:旧曲尾按 speed 倍速播完,墙钟剩余 = 内容剩余 / speed。 */
  speed: number;
  /** 设持有时洗牌位置,快照回显与之对齐。 */
  shufflePos: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** 仅用于「新曲是否已经出声」的轻量观察定时器(400ms)。不喂 tracker、不参与切歌判定,
   *  只为把封面/歌名的切换时延从"一个轮询周期(最长 5s)"压到亚秒级。 */
  watchTimer?: ReturnType<typeof setInterval> | null;
}

interface PlayerControllerLike {
  beginOptimistic(playerId: string, mediaUri: string): void;
  /** cast 命令**送达后**起 5s「等设备确认 PLAYING」计时(乐观窗口阶段 2,见 PlayerController)。
   *  可选:纯内存操作,测试替身未实现时静默跳过(= 只保留阶段 1 的瞬态屏蔽),绝不影响起播。 */
  armOptimisticTimeout?(playerId: string): void;
  endOptimistic(playerId: string): void;
  reportState(state: any): void;
  /** 切歌后重置 tracker,避免上一首的 PLAYING→IDLE 迁移再次触发 advance。 */
  resetTracker(playerId: string): void;
  /** 起播前注入当前曲已知时长(秒),供结束判定使用。 */
  setExpectedDuration(playerId: string, seconds: number): void;
  /** 源侧「取源中/源就绪」闸门(可选:测试替身未实现时静默跳过)。
   *  打开期间 tracker 不累计 IDLE 卡死墙钟、tick 不返回 stalled —— 见 PlayerController。 */
  noteSourcePending?(playerId: string, pending: boolean): void;
  isSourcePending?(playerId: string): boolean;
  /** 曲末提前预解析下一首(C 方案)的注入点。**可选**:测试替身未实现时静默跳过,
   *  行为与改动前完全一致(tracker 侧钩子为 null,一次都不回调)。 */
  onPositionAdvance?: (playerId: string, posSec: number, durSec: number) => void;
}

/** judgePlayable 裁决出的「可播源行」提示有效期(ms)。短 TTL:只服务本次起播,
 *  超时/换曲即弃用 —— 复用它是为了省一次探测,不是为了保证可播(旧行仍可能被下架)。 */
const RESOLVED_ROW_HINT_TTL_MS = 15_000;

/** 冷启动预热结论有效期(ms)。与 resolvedRowHints 同档:只服务「同一首歌的本次起播」,
 *  过期即重新裁决 —— 预热只是为了省一次重复探测,绝不代表「可播性长期有效」。 */
const WARM_VERDICT_TTL_MS = 15_000;
/** 预热结论表条目上限:预热只在流转/起播入口调用,量极小,留个兜底上限防止无界增长。 */
const WARM_VERDICT_MAX = 200;
/** 判官等「在途预热」的预算(ms)。
 *
 *  为什么要有预算而不是无限等(240 实测 2026-11-10):流转路径上判官是 cast **之前**
 *  的第一步,没有可重叠的其它工作 —— 冷判决实测 1167ms,无限等就等于把它原样留在
 *  关键路径上(HTTP 1789ms,与不预热几乎一样)。预算用尽即按「未知即放行」先起播,
 *  与判官本来的宽容尾巴**同一语义**;预热继续在后台跑完,它的探测会把各行探测记忆
 *  焐热,出流侧随后那次解析几乎零成本(实测 reuse-active/probe-ok 均为 ms 级)。 */
const WARM_JUDGE_WAIT_MS = 300;

/** 跨曲连续「卡死→切歌」上限:超过即停队列。
 *  取值 3:一首失败可能是源抖动;三首连续失败说明这一队里当前区域整体不可播
 *  (240 真机:整段网络源歌曲),继续往下走只会拖垮事件循环,不会恢复播放。 */
const STALL_SKIP_LIMIT = 3;

/** 冷启动宽限:新 AirPlay 会话在 timing 心跳到达前会合法静音
 *  (airplay-bridge: clock-stalled timingCount=0 ⇒ anchoring anyway),此间 tracker
 *  报 PLAYING + pos=0 + 无 mediaUri,与"假在播/流已死"同形。240 真机 2026-11-28:
 *  纯AP组→HiVi 流转在起播 1.2s 内被 stallCount 攒满 2 次 → stall-skip 切到下一首
 *  从 0 播(采样 [47.8,0.2,2.2,4.2])。起播后 8s 内 stalled 只重置 tracker,
 *  不计数、不重投、不切歌;8s 后仍按原有 15s/2 次逻辑兜底。 */
const COLD_START_GRACE_MS = 8000;

/** 源就绪后至少静音多久才允许 stalled 重投(2026-11-29 240)。
 *  与 PlaybackTracker.STALL_TIMEOUT_MS 同值:卡死判据只从「源就绪」起算,
 *  取源耗时(judgePlayable/resolve/桥 prepare/泵取流)一律不计入。
 *  乐观窗口的 5s stalled(cast 已返回但设备还没报 PLAYING)也走这条闸:
 *  源刚就绪 5s 就重投,等于把还在拉流/建桥的会话打断。 */
const STALL_AFTER_SOURCE_READY_MS = 15_000;

export class QueueController extends EventEmitter {
  private queues = new Map<string, QueueData>();
  private players = new Map<string, UniversalPlayer>();
  private ctrls = new Map<string, PlayerControllerLike>();
  private advancing = new Set<string>();
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  /** F2:自适应轮询——轮询在途时不再排下一轮(避免 1s 档重叠跑飞)。 */
  private pollBusy = false;
  /** F2:本轮轮询发现任一活跃播放器进入「曲末前 20s」→ 下一轮切 1s 缩短换歌等待。 */
  private pollNearEnd = false;
  /** startPollLoop 里那个自重生 tick 的引用(供 nudgePoll 立刻催一轮)。 */
  private pollTickFn: (() => void) | null = null;
  // 服务器端定时暂停（sleep timer），key = 裸 deviceId/groupId。到点立即暂停。
  private sleepTimers = new Map<string, { timer: NodeJS.Timeout; deadline: number }>();
  /** 同一首连续卡死计数(key=裸 id):stalled 重投只兜一次 transient,
   *  同一首连续卡死第 2 次即放行切歌,而不是 2-3 秒无限重播(见 handleDecision)。 */
  private stallCounters = new Map<string, { songId: string | undefined; count: number }>();
  /**
   * 单曲循环防死循环（2026-10-27 240 生产事故）：同一 songId **连续被判死**的次数。
   *
   * 事故形态：插件源只给 30s 截断音频，播放侧把「提前 EOF」当自然播完 → auto-advance，
   * 而 `playMode="one"` 的 `pickNext` 返回 `currentIndex` ⇒ **又从头播同一首**，30s 一轮
   * 无限循环（用户听到的是「歌每 30 秒重播一次」）。
   *
   * 现在：同一首连续第 2 次被判死 ⇒ 单曲循环下不再重播它，直接换下一首（无下一首则停）。
   * 计数在「成功播放 ≥30s 且当前没有被判死」后清零（见 clearRepeatDeadIfHealthy）——
   * 偶发一次失败的好歌不该被永久放逐。
   *
   * key = songId（不是 deviceId）：同一首在哪个设备上都一样是坏源，且本表的唯一用途
   * 是「别无限重播它」，跨设备共享没有副作用。
   */
  private repeatDeadStrikes = new Map<string, number>();
  /** 跨曲连续「卡死→放行切歌」计数(key=裸 id)。
   *  stallCounters 按「同一首」计数、切歌即归 1 —— 整队都是慢源/死源时挡不住它
   *  一首接一首往下走。2026-10-21 240 真机:主卧连续跳过 20+ 首,每首都要
   *  judgePlayable(10s)+resolve(20s)+整曲缓冲,事件循环被拖到 /status 12s、
   *  HA 卡片与客户端全部超时(用户观感 =「容器崩溃/连不上」)。
   *  达到上限即**停队列**(而不是把整圈走完),等源恢复或用户手动继续。 */
  private stallSkipStreak = new Map<string, number>();
  /** 每设备最近一次 playCurrent 的起播时刻(冷启动宽限用)。 */
  private playStartedAt = new Map<string, number>();
  /** 每设备最近一次「开始取源」与「源就绪(cast 成功返回)」的时刻(ms)。
   *  ① 卡死阈值只从 sourceReadyAt 起算(源侧耗时不计入);
   *  ② stalled/D7 日志分开打 sourceWaitMs / sourceReady(2026-11-29 240 事故)。 */
  private sourceFetchStartedAt = new Map<string, number>();
  private sourceReadyAt = new Map<string, number>();
  /** 连续 cast **抛错**计数(key=裸 id),只在 cast 成功返回时清零。
   *  与 stallCounters 互补:后者按「同一首」计数,而 songId 一变就归 1 ——
   *  整队每首都投不出去时,它会在 all/shuffle 下随切歌不断重置 → 无界绕圈。
   *  这个计数跨曲累积,上限 = 一整圈(stallCounters 允许每首 2 次,故取 2×曲数),
   *  达到即判「整队都投不出去」,停止推进等负缓存过期(与 playCurrent 的 skipLimit 同口径)。 */
  private castFailStreak = new Map<string, number>();
  /** 各 player 最近一次**成功**读到的播放位置(秒)。两处用途:
   *  ① 链路丢失(frozen / 子进程僵死)后回归时,把播放位置拉回用户离开的地方,
   *     而不是从头播(= 用户眼里的"归零");
   *  ② frozen 判定后重投的落点。 */
  private lastPos = new Map<string, number>();
  /** MA 组「成员状态噪声导致组读成 IDLE」的原位续播次数（每首上限 3 次，防真停时死循环）。 */
  private groupIdleRetry = new Map<string, number>();
  /** MA 后端「用户暂停」时的内容位置(秒,key=裸 id)。**只在 transport(op=pause) 落笔**,
   *  transport(op=play) 消费后立即删除,stop / 新播放会话同样清。
   *
   *  为什么必须单独记:MA 的 pause 是「停传输、保留队列」
   *  (ma-ref player_queues/controller.py:1119 `pause()` → `queue.resume_pos = corrected_elapsed_time`),
   *  之后 pollState 立刻读回 IDLE(player idle / queue idle),tracker 判 idle_early、
   *  15s 后再判 stalled —— 两条通道都会「放行切歌 / 重投」,用户观感就是
   *  「一按暂停就从头重播」。拦下切歌后,恢复播放必须由 MF 侧**从暂停位置重投**
   *  (MA 的 resume 只对 MA 自己拉的流有效;MF 是推流端,流的起点只能由 MF 决定)。 */
  private pauseResumePos = new Map<string, number>();
  /** 最近一次**成功 cast** 实际使用的倍速（裸 id）。出流（DLNA flow/单曲、sendspin 泵、
   *  AirPlay 桥 PCM）都是 cast 时由 ffmpeg 一次性编码的，运行中改不了 —— 恢复播放前
   *  必须据此判断「设备上那条流是不是按当前偏好编码的」，不同就得重投。 */
  private appliedSpeed = new Map<string, number>();
  /** 最后一次**PLAYING**采样(位置/时长/时刻),供 advance 时外推旧曲还能听多久。
   *  与 lastPos 分开:lastPos 只记位置(链路恢复/冻结用),这里还要时长与时间戳。
   *  songId(2026-12-17):采样属于哪首歌。advance 设 displayHold 前必须校验它==旧曲,
   *  否则一首从未播出(付费/404)的歌会拿上一首的残留采样算出虚假尾巴,把 UI 显示
   *  钉在旧曲,而音频已切下一首 ⇒「显示 A 播放 B」。 */
  private lastPlaying = new Map<string, { pos: number; dur: number; at: number; disp?: number; songId?: string }>();
  /** 最近一拍从设备读到的「当前播的歌 id」（MA 从出流 token 反解）。
   *  预灌后 MA 会自己切歌，track_changed 分支靠它在 MF 队列里定位、只同步不重投。 */
  private lastMediaSongId = new Map<string, string>();
  /** 可听显示延迟持有(key=裸 id)。见 DisplayHold 注释。 */
  private displayHold = new Map<string, DisplayHold>();
  /** judgePlayable 刚裁决出的可播源行(key=裸 id):起播时透传给 player,
   *  让 sendspin fork 子进程直接命中该行(零探测)。
   *
   *  为什么需要:主进程 `judgePlayable → resolvePlayableRow` 会走一次播放优选,
   *  子进程 `streamEngine.defaultSource` 又走一次 —— `playableCache` 是**进程内 Map**,
   *  不跨 fork 共享。240 实测每首换歌因此多付 3.5s,内容就绪 10.1s,桥边界垫 2.8~3.1s
   *  静音并把显示持有顶到 15.5s(采样 #7 P2)。本表只存 songId 匹配的短 TTL 提示,
   *  起播消费后立即删除,绝不影响「不把不知道当成死的」判定语义。 */
  private resolvedRowHints = new Map<string, { songId: string; rowId: string; at: number }>();
  /** 冷启动预热结论(key=songId):`warmPlayability` 写入、`judgePlayable` 消费。
   *  生命周期极短(见 WARM_VERDICT_TTL_MS),只为「即将起播的这几首」服务。 */
  /** 判官对某首歌是否只是「未知即放行 / 宽容尾巴」（没有确定可播行）。
   *  playCurrent 起播时读取并立即删除；用于隔离 MA 队列，避免当前曲实际出流失败时
   *  MA 自动跳到预灌的下一首，而 MF 仍显示当前曲（2026-12-22 240 全屋《黄梅戏》/《喜欢你》）。 */
  private judgeUncertain = new Set<string>();
  private warmVerdicts = new Map<string, { verdict: "skip" | "play"; rowId?: string; uncertain?: boolean; at: number }>();
  /** 在途预热(key=songId):单飞去重 —— 同一首绝不跑第二份探测(不加大源站压力)。 */
  private warmInflight = new Map<string, Promise<void>>();
  /** 探测到「链路/子进程不可用」的 player(key=裸 id):记下当时的播放位置。
   *  期间**不接受任何决策**(不切歌、不计数、不重投),等恢复后一次性续播。
   *
   *  为什么必须这样:fork 模式 sendspin 子进程僵死的那 95s 里,主进程对它的每个 RPC
   *  都 25s 超时,而旧实现把"读不到"当成"设备报 IDLE"处理 → 凭空造出 PLAYING→IDLE
   *  迁移 → advance 切歌;stalled 通道还会把它计进"连续卡死",第 2 次直接放行切歌。
   *  用户观感 = 进度条归零 + 曲目乱跳(2026-09-21 真机实测 3 次)。 */
  private linkLost = new Map<string, { pos: number; at: number; reason: string }>();
  /** 正由 flow 会话(连续流,P3-1)驱动的设备:设备拉的是**一条多曲流**,
   *  它报的 position/duration 不再对应单曲 → 切歌决策由出流侧在曲目边界静默推进
   *  (见 flowAdvance / handleDecision 入口的拦截)。 */
  private flowOwned = new Set<string>();
  /** 队列侧本地时钟（2026-11-05 曲末预热**双触发**之一）：本代次起播的 songId +
   *  起播墙钟 + 起点秒。
   *
   *  为什么需要:设备位置上报不可靠 —— 5s 采样粒度、约 10s 缓冲延迟，部分设备干脆
   *  不报位置。只看设备位置时，「曲末前 N 秒」这个窗口可能整首都不出现（240 现场:
   *  dur=262s 那首零 `DrainPreheat` 行，换歌只能等 IDLE 后现算，33s 空窗）。
   *  这里用 cast 成功时刻 + 墙钟自己推算进度，与设备位置**取或**。
   *
   *  ⚠️ 只喂曲末预热（旁路、只读、幂等），绝不参与切歌/结束判定 —— 后者的唯一
   *  真相仍是 PlaybackTracker。 */
  private queueClock = new Map<string, { songId: string; atMs: number; baseSec: number }>();
  /** 队列版本号(key=裸 id):每次 `queue_changed` 自增一格。
   *  客户端控制远端时每 2s 轮询 /status,据此判断「队列是否真的变了」——
   *  只有变了才去拉 /queue,替代此前每 2s 无条件整包重拉(4.12.9)。 */
  private queueRevisions = new Map<string, number>();
  /** 起播项的 entryKey(阶段 5 晚到可播曲补齐):整队替换时记录起播曲身份。
   *  自动匹配补齐据此判断「当前游标是否仍停在起播项」——是则插游标后(下一首即播),
   *  否则(已切歌/跳播)追加剩余序列尾部。进程内存态,重启即失效=放弃精确补齐。 */
  private startEntryKey = new Map<string, string>();

  constructor() {
    super();
    this.setMaxListeners(50);
    // 任何对外可见的队列变更都会走 queue_changed(换歌/增删/排序/播放模式/预探测),
    // 在这里统一计数,避免在 20+ 个 emit 点各插一行。
    // 注意快照本身是 emit 前构造的,故事件里带的 revision 是**变更前**的值;
    // 客户端以 /status 的读数为准,不会因此漏一拍。
    this.on("queue_changed", (id: string) => {
      const key = stripPlayerPrefix(id);
      this.queueRevisions.set(key, (this.queueRevisions.get(key) ?? 0) + 1);
    });
    // 预探测状态变化 → 用既有的 queue_changed 重发一次快照即可,
    // **不新增事件类型**(快照里带 preProbe,两个下发通道都是展开语法,自动透传)。
    // 多监听:PeerManager 也会注册一份(本机链路走 peer_queue_changed),互不顶替。
    //
    // ⚠️ 只为**本控制器持有的队列**重发(裸 deviceId / groupId)。
    // 预探测调度器是全局的,本机(local)链路也用它,而本机队列按**完整 peerId** 调度
    // (`local:<userId>:<clientId>`) —— 不设这道守卫的话,本机预探测状态一变就会从这里
    // 发出一条 `queue_changed`,把带明文 clientId 的完整 peerId 塞进 WS 的 `device_id`
    // (既违反「clientId 永不出服务端」,语义也是错的:本机队列的状态通道是 PeerManager 的
    // `peer_queue_changed`,Web/客户端据此镜像;`queue_changed` 是设备型事件)。
    // 2026-09-15 实测:客户端起播触发本机预探测 → WS 收到
    // `queue_changed device_id=local:<uid>:app-xxxxxxxx`。
    getPreProbeScheduler().addOnChange((id: string) => {
      if (!this.queues.has(id)) return;
      this.emit("queue_changed", id, this.snapshot(id));
    });
  }

  /** 触发一次预探测(fire-and-forget;调度器内部做防抖/冷却/合并)。 */
  private schedulePreProbe(playerId: string): void {
    getPreProbeScheduler().schedule(playerId, () => this.queues.get(playerId));
  }

  /**
   * 触发一次「下一首预缓冲」(fire-and-forget;闸门/去重/并发都在 prefetchCache 内部)。
   *
   * 与 schedulePreProbe 并排但**互不干涉**:那个管「有没有源」(写 streamFallback 可播性
   * 缓存),本方法管「源慢不慢」(写 membuf)。预取**绝不**写可播性缓存 —— 把「慢」误判成
   * 「无源」会让客户端白跳歌。
   *
   * 「下一首是谁」由 prefetchCache 内部统一走 peekUpcomingPositions(四种 playMode 全覆盖、
   * 只读不改队列状态),这里不自己推算。
   */
  private schedulePrefetch(playerId: string): void {
    const q = this.queues.get(playerId);
    // 洗牌序列先就绪再算「下一首」(2026-11-18)：prefetchUpcoming 直接读 q 的
    // shuffleOrder，而序列此前只在**真切歌**（shuffleNextIndex）时才惰性重建 ⇒
    // 队列增删后到下一次切歌之间，预取一直按**过期序列**取位置，灌的是不会播的歌
    // (240 现场:实际播 9b7c115f,预取却灌 efb30357)。这里与预探测共用同一个重建
    // 入口，语义不变（重建后 shuffleLen = items.length，同一次增删只重建一次）。
    if (q) this.ensureShuffleForLookahead(q);
    // 按播放器分桶（2026-12-01）：每个在播队列各一份预取，互不抢队头。
    prefetchUpcoming(q, undefined, playerId);
  }

  /**
   * 曲末提前预解析下一首（C 方案，2026-10-28）：tracker 的**位置推进**通知在队列侧的落点。
   *
   * 与 schedulePrefetch 的分工（互补，不是替代）：
   *   · schedulePrefetch（队列变动时）→ prefetchUpcoming：解决「源慢不慢」（整曲字节）。
   *     它**不调** `resolvePlayableRow`，所以 `[RESOLVE-AUDIO]` 那 1030ms 一直没被排掉。
   *   · 本方法（**曲末前 30 秒**，见 drainPreheat.ts 的 DRAIN_PREHEAT_LEAD_MS）→ preheatNextOnDrain：补 `resolvePlayableRow`
   *     （+ 让 prefetchSong 再跑一次，它自带闸门与去重）。实测那次换歌的 2.34s
   *     「音源就绪」正是这两段。
   *
   * 永不抛、永不阻塞：内部全 fire-and-forget（红线见 drainPreheat.ts 文件头）。
   */
  private notePositionAdvance(playerId: string, posSec: number, durSec: number): void {
    try {
      const id = stripPlayerPrefix(playerId);
      // 学习记录(服务端权威写入):与曲末预热无关,flow 会话也要记 ——
      // 投屏/群组/网页控制时控制端可能根本不活着,只能由服务端落库。
      this.noteStudyProgress(id, posSec, durSec);
      // flow 会话驱动的设备：它拉的是一条**多曲连续流**，设备侧 position/duration 不对应
      // 单曲（见 handleDecision 入口的 flowOwned 拦截），「下一首」由出流侧在曲目边界
      // 自己推进 —— 这里的预解析没有意义，且会把整队里不该播的歌提前探一遍。
      if (this.flowOwned.has(id)) return;
      preheatNextOnDrain(id, this.queues.get(id), posSec * 1000, durSec * 1000);
    } catch (e: any) {
      log.debug(
        `[QueueController][drain-preheat] ${playerId}: 预热排程异常（已忽略）: ${String(e?.message || e).slice(0, 120)}`,
      );
    }
  }

  /** 学习歌单来源 id（`playlist:<id>`）；其它来源返回 undefined。 */
  private studyPlaylistIdOf(q: QueueData): string | undefined {
    const ctx = q.contentContext;
    return ctx?.startsWith("playlist:") ? ctx.slice("playlist:".length) : undefined;
  }

  /**
   * 服务端上报一条学习进度（节流/入库都在 services/study/progress）。
   *
   * 归属：队列的 `ownerUserId`（起播请求的登录用户）。记录按用户隔离，
   * 不写音乐播放历史。拿不到用户（纯设备队列）就不写，交给控制端上报。
   * 纯旁路：任何异常都吞掉，绝不打断播放。
   */
  private noteStudyProgress(id: string, posSec: number, durSec: number, force = false): void {
    try {
      const q = this.queues.get(id);
      if (!q || !q.isActive || q.currentIndex < 0 || !q.ownerUserId) return;
      const item = q.items[q.currentIndex];
      if (!item || item.kind !== "study") return;
      // 位置口径与预热一致：协议层 pollState 已把 flow 的流出流秒换算成当前曲
      // 内容秒（见 dlna/control.ts getDeviceStatus），这里直接用，不能二次换算。
      const dur = this.knownDuration(item) || durSec || 0;
      noteStudyPlayback({
        userId: q.ownerUserId,
        songId: item.songId,
        positionSec: posSec,
        durationSec: dur,
        playlistId: this.studyPlaylistIdOf(q),
        force,
      });
    } catch (e: any) {
      log.debug(`[QueueController][study] ${id}: 学习进度忽略: ${String(e?.message || e).slice(0, 120)}`);
    }
  }

  /** 切曲/暂停/停止/清队列时把**当前曲的最后位置**强制落库(仅学习进度)。
   *  音乐播放历史不走这里:它由服务端出流记录(/rest/stream 认证拉流 + cast 成功点),
   *  不采信设备侧上报的位置/进度(用户 2026-12-21 纠偏)。 */
  private flushStudyProgress(id: string): void {
    try {
      const q = this.queues.get(id);
      if (!q || q.currentIndex < 0) return;
      const item = q.items[q.currentIndex];
      if (!item || item.kind !== "study" || !q.ownerUserId) return;
      const dur = this.knownDuration(item) || this.lastPlaying.get(id)?.dur || 0;
      const raw = Math.max(this.lastPos.get(id) ?? 0, this.lastPlaying.get(id)?.pos ?? 0);
      const pos = dur > 0 ? Math.min(dur, raw) : raw;
      noteStudyPlayback({
        userId: q.ownerUserId,
        songId: item.songId,
        positionSec: pos,
        durationSec: dur,
        playlistId: this.studyPlaylistIdOf(q),
        force: true,
      });
    } catch (e: any) {
      log.debug(`[QueueController][study] ${id}: 学习进度补报忽略: ${String(e?.message || e).slice(0, 120)}`);
    }
  }

  /**
   * 曲末预热双触发之「队列侧时钟」（2026-11-05）。
   *
   * 触发口径：设备位置上报（notePositionAdvance）**或** 本方法算出的本地进度，
   * 任一进入曲末窗口即预热。两者都汇到同一个 `preheatNextOnDrain`，幂等标记保证
   * 只真跑一次，所以重复触发零成本。
   *
   * 为什么必须有一条不依赖设备采样的路径:240 现场设备 5s 采样 + 约 10s 缓冲，报出的
   * 位置永远比真实进度晚，「曲末前 9s」整首都没进过窗口。cast 成功的那一刻就是最可靠
   * 的时间原点（playCurrent 落笔）。
   *
   * 红线:纯旁路、永不抛、永不阻塞；绝不参与切歌判定。
   */
  private noteQueueClockAdvance(deviceId: string): void {
    try {
      const q = this.queues.get(deviceId);
      if (!q || !q.isActive || q.currentIndex < 0) return;
      const item = q.items[q.currentIndex];
      if (!item) return;
      const clock = this.queueClock.get(deviceId);
      if (!clock || clock.songId !== item.songId) return; // 时钟基准已过期(跨曲了)
      const durSec = this.knownDuration(item);
      if (!(durSec > 0)) return;
      const posSec = Math.max(0, clock.baseSec + (Date.now() - clock.atMs) / 1000);
      this.notePositionAdvance(deviceId, posSec, durSec);
    } catch (e: any) {
      log.debug(
        `[QueueController][drain-preheat] ${deviceId}: 队列侧时钟预热异常（已忽略）: ${String(e?.message || e).slice(0, 120)}`,
      );
    }
  }

  registerPlayer(playerId: string, player: UniversalPlayer, ctrl: PlayerControllerLike): void {
    this.players.set(playerId, player);
    this.ctrls.set(playerId, ctrl);
    // C 方案（曲末提前预解析下一首）：把队列侧能力挂到 PlayerController 上。
    // 四条注册路径（DLNA/组/AirPlay/sendspin 客户端）都汇到这里，故「纯 sendspin 组」
    // 同样受益，不需要按组类型区分。playerId 带协议前缀，原样透传 —— 由
    // notePositionAdvance 统一 stripPlayerPrefix，与其余决策路径同一口径。
    if (ctrl) {
      ctrl.onPositionAdvance = (pid: string, posSec: number, durSec: number) =>
        this.notePositionAdvance(pid, posSec, durSec);
    }
  }

  /** DLNA 设备发现后注册:创建 UniversalPlayer + 绑定 DLNA ProtocolPlayer。
   *  QueueController 内部用裸 deviceId 作 key(与路由/DB 一致);
   *  UniversalPlayer/ProtocolPlayer 内部用 "dlna:<deviceId>" 作 playerId(与 PlayerController 一致)。 */
  registerDlnaDevice(deviceId: string, name: string): void {
    if (this.players.has(deviceId)) return;
    const up = new UniversalPlayer(`dlna:${deviceId}`, name);
    // 阶段 5.5:经绑定唯一解析点取播放器。开关关闭时 = 单条 {dlna, priority:100},
    // 与改动前 `createRendererPlayer(PROTOCOL_DLNA, ...)` 逐项等价。
    const resolved = resolveRendererDetailed(deviceId, PROTOCOL_DLNA);
    if (!resolved.ok) {
      log.debug("[QueueController] DLNA 设备无播放器工厂，跳过注册", {
        deviceId,
        code: resolved.error.code,
        retryable: resolved.error.retryable,
      });
      return;
    }
    up.attachProtocol(resolved.resolved.player);
    this.registerPlayer(deviceId, up, getPlayerController());
    log.info(`[QueueController] registered DLNA device: ${deviceId} (${name})`);
  }

  /** 组创建后注册:创建 UniversalPlayer + 绑定 GroupProtocolPlayer(扇出到在线成员)。
   *  内部用裸 groupId 作 key;成员增删实时从 GroupManager 读取。 */
  registerGroupPlayer(groupId: string, name: string): void {
    if (this.players.has(groupId)) return;
    const up = new UniversalPlayer(`group:${groupId}`, name);
    up.attachProtocol(createGroupProtocolPlayer(groupId));
    this.registerPlayer(groupId, up, getPlayerController());
    log.info(`[QueueController] registered group player: ${groupId} (${name})`);
  }

  /** 孤儿清理:删除已不在设备表/组表中的注册播放器与队列(key=裸 deviceId/groupId,
   *  设备/组删除后残留)。由 memory/pruneOrphans 定期调用;合法集合为空时不动(防误删)。 */
  pruneOrphans(validDeviceIds: Set<string>, validGroupIds: Set<string>): void {
    if (validDeviceIds.size === 0 && validGroupIds.size === 0) return;
    const valid = new Set<string>([...validDeviceIds, ...validGroupIds]);
    for (const k of this.players.keys()) {
      if (valid.has(k)) continue;
      this.players.delete(k);
      this.ctrls.delete(k);
      this.queues.delete(k);
      this.stallCounters.delete(k);
      this.castFailStreak.delete(k);
      this.linkLost.delete(k);
      this.lastPos.delete(k);
      this.lastPlaying.delete(k);
      this.pauseResumePos.delete(k);
      this.displayHold.delete(k);
      this.clearSleepTimer(k);
    }
  }

  /** AirPlay 设备发现后注册:创建 UniversalPlayer + 绑定 AirPlay ProtocolPlayer。
   *  与 registerDlnaDevice 完全同构 —— 队列/切歌/恢复全走同一套 QueueController。 */
  registerAirPlayDevice(deviceId: string, name: string): void {
    if (this.players.has(deviceId)) return;
    const up = new UniversalPlayer(`airplay:${deviceId}`, name);
    // MA-Only:单机与组都走 MA 的 protocol player(见 ma/player.ts);本进程既无
    // 「单成员伪组桥」,也没有桥/直连两条实现 —— 这里只按 peerId 解析渲染器工厂。
    const resolved = resolveRendererDetailed(deviceId, PROTOCOL_AIRPLAY);
    if (!resolved.ok) {
      log.debug("[QueueController] AirPlay 设备无播放器工厂，跳过注册", {
        deviceId,
        code: resolved.error.code,
        retryable: resolved.error.retryable,
      });
      return;
    }
    up.attachProtocol(resolved.resolved.player);
    this.registerPlayer(deviceId, up, getPlayerController());
    log.info(`[QueueController] registered AirPlay device: ${deviceId} (${name})`);
  }

  /** 注销全部 AirPlay player 与其队列(AirPlay 插件关闭时调用,零残留)。
   *  players 的 key 是裸 deviceId(registerAirPlayDevice 传入),按 player.playerId
   *  前缀判断是否为 AirPlay(UniversalPlayer.playerId = "airplay:<deviceId>")。 */
  unregisterAirPlayDevices(): void {
    for (const key of Array.from(this.players.keys())) {
      const up = this.players.get(key);
      if (!up || !up.playerId.startsWith("airplay:")) continue;
      this.players.delete(key);
      this.ctrls.delete(key);
      this.queues.delete(key);
      this.clearSleepTimer(key);
      log.info(`[QueueController] unregistered AirPlay device: ${key}`);
    }
  }

  /** Sendspin 客户端连接后注册:创建 UniversalPlayer + 绑定 Sendspin ProtocolPlayer。
   *  与 registerDlnaDevice/registerAirPlayDevice 完全同构 —— 队列/切歌/恢复全走同一套
   *  QueueController,满足服务端权威的所有播放模式/自动换源/跳过。 */
  registerSendspinDevice(clientId: string, name: string): void {
    if (this.players.has(clientId)) return;
    const up = new UniversalPlayer(`sendspin:${clientId}`, name);
    const resolved = resolveRendererDetailed(clientId, PROTOCOL_SENDSPIN);
    if (!resolved.ok) {
      log.debug("[QueueController] Sendspin 客户端无播放器工厂，跳过注册", {
        clientId,
        code: resolved.error.code,
        retryable: resolved.error.retryable,
      });
      return;
    }
    up.attachProtocol(resolved.resolved.player);
    this.registerPlayer(clientId, up, getPlayerController());
    log.info(`[QueueController] registered Sendspin client: ${clientId} (${name})`);
  }

  /** 注销全部 Sendspin player 与其队列(Sendspin 插件关闭时调用,零残留)。 */
  unregisterSendspinDevices(): void {
    for (const key of Array.from(this.players.keys())) {
      const up = this.players.get(key);
      if (!up || !up.playerId.startsWith("sendspin:")) continue;
      this.players.delete(key);
      this.ctrls.delete(key);
      this.queues.delete(key);
      this.clearSleepTimer(key);
      log.info(`[QueueController] unregistered Sendspin client: ${key}`);
    }
  }

  /** 对注册播放器下发传输控制(dlna=单设备,group=扇出)。 */
  async transport(playerId: string, op: "play" | "pause" | "stop" | "seek" | "volume", arg?: number): Promise<void> {
    playerId = stripPlayerPrefix(playerId);
    const player = this.players.get(playerId);
    if (!player) throw new Error(`未注册的播放器: ${playerId}`);
    // 用户主动传输操作 = 新的意图,立即放开「可听显示延迟」(音量不影响显示)。
    if (op !== "volume") this.clearDisplayHold(playerId);
    // seek 会瞬间改写「这一首还剩多久」:立刻刷新可听采样,否则曲末 advance 可能拿
    // 上一次轮询的旧位置外推,把「剩余」误算成整首(显示被长期按住)。
    if (op === "seek" && typeof arg === "number") {
      const q = this.queues.get(playerId);
      const item = q && q.currentIndex >= 0 ? q.items[q.currentIndex] : undefined;
      const dur = item ? this.knownDuration(item) : 0;
      if (dur > 0) this.lastPlaying.set(playerId, { pos: Math.max(0, arg), dur, at: Date.now(), songId: item?.songId });
    }
    // debug:传输命令入口留痕。拖动进度条时这里是"一次拖动实际发了几个 seek"的第一手证据
    // (前端有 250ms 防抖,但连拖/多点仍可能并发下发;tid 相同即为同一个请求链)。
    const t0 = Date.now();
    log.debug(`[QueueController][transport] ${playerId} op=${op} arg=${arg}`);
    // seek 冷静期打标必须在**下发之前**:请求在途/重定位进行中就可能有一拍状态上报
    // 落进"设备非 PLAYING"的真空里(见 services/player/seekSettle.ts 顶部注释)。
    if (op === "seek") {
      markSeekIssued(playerId);
      // 队列侧时钟跟着 seek 落点重锚(曲末预热双触发)；没有基准就不建(等 playCurrent)。
      const clock = this.queueClock.get(playerId);
      if (clock && typeof arg === "number") {
        this.queueClock.set(playerId, { songId: clock.songId, atMs: Date.now(), baseSec: Math.max(0, arg) });
      }
      // ★ S1(2026-11-01 真机):seek 本身就是"这一拍的用户意图",起播/重投留下的
      //   5s「等设备确认 PLAYING」乐观窗口必须就此作废。
      //   窗口开着时 reportState 会**吞掉**非 PLAYING 上报(只回一行"窗口内忽略"),
      //   而近曲末 seek(剩余 ≤ 预取长度)会立刻触发 S1 跳过排空 → 泵在 seek 后
      //   60ms 内收尾并把位置钉到时长;那一拍 IDLE(pos=时长)正好被窗口吞掉,
      //   5s 到点误判 stalled → stall-reinvest 从 0s 重投(真机:seek 183s 被打回
      //   0s,auto i=0 空等 35s)。seek 后的状态真空由 seekSettle(8s)负责,
      //   窗口留着只会制造误判。
      this.ctrls.get(playerId)?.endOptimistic?.(player.playerId);
    }
    // C 方案：seek 改写了「这一首还剩多久」，上一轮的曲末预热标记随之作废 ——
    // 用户可能从尾部拖回开头再听到一次曲末，那时要能重新预热（幂等标记按 player 记）。
    if (op === "seek") resetDrainPreheat(playerId);
    // stop / play 会丢弃当前播放上下文(位置归零或重投),旧的 seek 时刻不再有意义 ——
    // 清掉,避免新上下文里的合法 idle_early 被一条陈旧记录压住。
    // 「暂停看门狗转 stop」的持久标记同理(见 pauseStopSettle.ts 顶部):恢复播放/
    // 显式停止都是新播放会话,不清会把新会话里合法的 idle_early 复查一直压住。
    if (op === "stop" || op === "play") { clearSeekSettle(playerId); clearPauseStop(playerId); }
    try {
      if (op === "play") {
        // 暂停期间改倍速：设备上那条流仍是旧速率编码，直接 resume 会「听到旧速率、
        // 进度按新速率走」。按当前内容位置用新倍速重投一条流（与 setPlaybackSpeed 同语义）。
        const qPlay = this.queues.get(playerId);
        const wantSpeed = getPlaybackSpeed(playerId);
        const appliedSpeed = this.appliedSpeed.get(playerId) ?? 1;
        // MA-only：MA 侧不存在「设备上的速率」，speedChanged 恒不成立 —— 否则恢复播放时
        // 会因持久化偏好(如 1.5)与 appliedSpeed(1) 不等而触发整泵重投（22~30s 卡顿）。
        const speedChanged = !isMaBackend() && Math.abs(wantSpeed - appliedSpeed) > 1e-9;
        if (speedChanged && qPlay && qPlay.isActive && qPlay.currentIndex >= 0 && !this.advancing.has(playerId)) {
          const resumeSec = Math.max(0, this.lastPos.get(playerId) ?? this.lastPlaying.get(playerId)?.pos ?? 0);
          log.info(
            `[QueueController][speed] ${playerId}: 恢复时倍速 ${appliedSpeed}x→${wantSpeed}x，`
            + `以新倍速从 ${resumeSec.toFixed(2)}s 重投`,
          );
          this.advancing.add(playerId);
          try {
            await this.playCurrent(playerId, getEffectiveBaseUrl(), Math.round(resumeSec * 1000), "speed");
          } finally {
            this.advancing.delete(playerId);
          }
          log.debug(`[QueueController][transport] ${playerId} op=play(重投) 完成 ${Date.now() - t0}ms`);
          return;
        }
        // MA 后端（2026-12-10 240 真机）：暂停后再播放必须**从暂停位置重投**，
        // 只发 players/cmd/play 不够。
        //   · MA 的 pause 停的是传输、保留队列（ma-ref player_queues/controller.py:1119
        //     `queue.resume_pos = corrected_elapsed_time`），MF 侧 5s poll 随后读回 IDLE；
        //   · MA 恢复时只能重新拉 MF 的 /rest/membuf 流，而**流的起点由 MF 决定**
        //     （裸 URL 不编 timeOffset），照原样 resume 就是「从 0s 重放同一首」。
        // 因此按暂停快照走 playCurrent(startMs)：与倍速重投同一姿势，MA 侧
        // playMedia 之后的「起播落位 seek」（ma/player.ts）会把进度对齐到快照。
        const pausedSec = isMaBackend() ? this.pauseResumePos.get(playerId) : undefined;
        if (pausedSec !== undefined) {
          this.pauseResumePos.delete(playerId);
          const qResume = this.queues.get(playerId);
          if (qResume && qResume.isActive && qResume.currentIndex >= 0 && !this.advancing.has(playerId)) {
            log.info(
              `[QueueController][pause] ${playerId}: MA 恢复播放 → 从 ${pausedSec.toFixed(2)}s 重投当前曲`,
            );
            this.advancing.add(playerId);
            try {
              await this.playCurrent(playerId, getEffectiveBaseUrl(), Math.round(pausedSec * 1000), "resume-pause");
            } finally {
              this.advancing.delete(playerId);
            }
            log.debug(`[QueueController][transport] ${playerId} op=play(暂停恢复) 完成 ${Date.now() - t0}ms`);
            return;
          }
          log.info(`[QueueController][pause] ${playerId}: 无活跃队列,暂停快照丢弃,退回 MA 原生播放`);
        }
        await player.resume();
        // F1:复播也注入本曲已知时长(否则 tracker.expectedDuration 恒 0 → 曲末预热 C 与
        // overrun 本地节拍结束兜底算不出窗口 → 换歌只能等 5s 轮询)。与 playCurrent 同口径:
        // flow 会话设备注入 0;队列尚未定当前曲则跳过,留给 playCurrent 自己(cast 前必注入)。
        const q = this.queues.get(playerId);
        if (q && q.currentIndex >= 0 && q.items[q.currentIndex]) {
          this.primeExpectedDuration(player.playerId, playerId, q.items[q.currentIndex]);
          // 复播 = 时钟重新起算:位置取 lastPos / 末次 PLAYING 读数,拿不到就按 0。
          const resumeSec = Math.max(0, this.lastPos.get(playerId) ?? this.lastPlaying.get(playerId)?.pos ?? 0);
          this.queueClock.set(playerId, {
            songId: q.items[q.currentIndex].songId,
            atMs: Date.now(),
            baseSec: resumeSec,
          });
        }
      }
      else if (op === "pause") {
        // MA 后端（2026-12-10 240 真机）：MA 只有「停传输 + 保留队列」这一种暂停语义
        // （ma-ref player_queues/controller.py:1119），pollState 随即读回 IDLE
        // （player idle / queue idle，进度仍留在 queue.elapsed_time）。不登记的话：
        //   · idle_early 复查 → 「复查确认已停,放行切歌」；
        //   · 15s 后 tick 的 IDLE 墙钟累积 → stalled 通道再放行一次。
        // 两条通道都指向「重投/切歌」，用户观感 = 「一按暂停就从头重播、自己换下一首」。
        // 这里做两件事：
        //   ① 记暂停位置（先读实时状态，读不到退 5s 轮询的末次读数），供恢复重投；
        //   ② 打「非曲目结束」持久标记 —— idle_early / stalled 两处已有
        //      withinPauseStopSettle 守卫，无需新增判据。
        if (isMaBackend()) {
          let resumeSec = Math.max(0, this.lastPos.get(playerId) ?? this.lastPlaying.get(playerId)?.pos ?? 0);
          try {
            const live = await player.pollState();
            if (live && !(live as any).unavailable && Number.isFinite(live.position)) {
              resumeSec = Math.max(resumeSec, live.position);
            }
          } catch { /* 读不到实时位置：退回 5s 轮询的末次读数 */ }
          this.pauseResumePos.set(playerId, resumeSec);
        }
        await player.pause();
        // 打标放在 pause 成功之后：暂停本身失败就不该留标记，否则会误压后续合法的
        // idle_early（标记持久到下一次 play/stop/playCurrent）。
        if (isMaBackend()) markPauseStopIssued(playerId);
        this.queueClock.delete(playerId);
        this.flushStudyProgress(playerId);
      }
      else if (op === "stop") {
        // 显式停止 = 丢弃播放上下文，暂停快照随之作废（下次播放从队列当前位置起播）。
        this.pauseResumePos.delete(playerId);
        await player.stop();
        this.queueClock.delete(playerId);
        this.flushStudyProgress(playerId);
      }
      else if (op === "seek") await player.seek(arg!);
      else if (op === "volume") await player.setVolume(arg!);
    } catch (e: any) {
      // 失败按 warn 出(不吞):"拖动后没法播"的第一现场就在这里。
      log.warn(`[QueueController][transport] ${playerId} op=${op} arg=${arg} 失败 ${Date.now() - t0}ms`, { err: e?.message || e });
      throw e;
    }
    log.debug(`[QueueController][transport] ${playerId} op=${op} arg=${arg} 完成 ${Date.now() - t0}ms`);
  }

  /** 读取当前倍速（裸 id / 带前缀 id 均可）。 */
  getPlaybackSpeed(playerId: string): number {
    return getPlaybackSpeed(stripPlayerPrefix(playerId));
  }

  /** 最近一次成功 cast 实际编码使用的倍速（从未 cast 过按 1 计）。
   *  出流速率不可运行中改变，调用方据此判断「设备上那条流还是不是当前偏好的速率」。 */
  getAppliedSpeed(playerId: string): number {
    return this.appliedSpeed.get(stripPlayerPrefix(playerId)) ?? 1;
  }

  /**
   * 设置倍速（2026-11-14）。**语义 = 用新倍速从当前位置重投当前曲**：
   *
   * 为什么不是「运行中改变量」：所有出流（DLNA flow / sendspin 泵 / AirPlay 桥的
   * PCM）都是在 cast 时由 ffmpeg 一次性生成的，atempo 只能落在生成参数里。改倍速
   * 必须重建这条流，否则设备侧听到的还是旧速率（进度换算却已按新速率走 = 音画不同步）。
   *
   * 落点取 **内容时间** 的当前位置：`lastPos` / `lastPlaying` 都是内容秒（各协议的
   * pollState 已在协议层把输出流秒换算回内容秒，见 playbackSpeed.ts 注释）。
   *
   * 队列未激活 / 当前无曲 ⇒ 只记偏好，下一次 cast 自然生效（与客户端行为一致）。
   * `advancing` 在途时同样只记偏好 —— 正在起播的那次 cast 会读取注册表，
   * 而重复进入 playCurrent 会互相打断（历史上造成过窗口互掐）。
   */
  async setPlaybackSpeed(playerId: string, speed: number): Promise<number> {
    // MA-only 兜底（路由层已拦，这里防其它内部调用触发整泵重投）：MA 没有无缝倍速能力，
    // 改速只能断流重开整条流（player_queues/controller.py:504），240 实测会阻塞 22~30s
    // 且实际速度不变。直接保持 1x，不写偏好、不重投。
    if (isMaBackend()) {
      log.info(`[QueueController][speed] ${playerId}: MA 后端不支持倍速，保持 1x（不重投）`);
      return 1;
    }
    // 重投姿势按协议分派：DLNA 设备（Linkplay/MUZO 实测）对「同一 URI 仅 timeOffset
    // 变化」的重投会停在旧位置不动（PLAYING 但 RelTime 恒等），而「从 0 cast + 原生
    // Seek」可靠 —— 与 recoverInPlace 同款姿势。组/桥走原路径（泵能按 offset 重起）。
    const rawPlayerId = playerId;
    playerId = stripPlayerPrefix(playerId);
    const next = setPlaybackSpeed(playerId, speed);
    log.info(`[QueueController][speed] ${playerId}: 倍速 → ${next}x`);
    this.emit("queue_changed", playerId, this.snapshot(playerId));
    const q = this.queues.get(playerId);
    if (!q || !q.isActive || q.currentIndex < 0) return next;
    if (this.advancing.has(playerId)) {
      log.info(`[QueueController][speed] ${playerId}: 起播在途，${next}x 由本次 cast 生效`);
      return next;
    }
    // 落点取「真实现场」：lastPos / lastPlaying 只在 5s 一轮的 poll 里更新，用户
    // 起播几秒内就切倍速时两者都还是空的 ⇒ 落点 0 = 从头重放（2026-11-14 230 实测
    // `[DLNA][cast] BEGIN ... seek=0s`，设备收到的 URI 也没有 timeOffset）。
    // 这里向播放器要一次实时状态：position 已是**内容秒**，且能区分「暂停/停止」——
    // 那两种情况下重投会把用户暂停的设备强行拉起，故只记偏好、不重投。
    let posSec = Math.max(
      0,
      this.lastPos.get(playerId) ?? 0,
      this.lastPlaying.get(playerId)?.pos ?? 0,
    );
    const livePlayer = this.players.get(playerId);
    if (livePlayer) {
      try {
        const live = await livePlayer.pollState();
        if ((live as any)?.unavailable) {
          log.info(`[QueueController][speed] ${playerId}: 链路不可用，${next}x 于链路恢复后生效`);
          return next;
        }
        if (live && live.playbackState !== PlaybackState.PLAYING) {
          log.info(`[QueueController][speed] ${playerId}: 当前 ${live.playbackState}，${next}x 于下次起播生效`);
          return next;
        }
        if (live && typeof live.position === "number" && live.position >= 0) posSec = live.position;
      } catch {
        /* 读不到现场就退回缓存读数（不因一次读失败放弃变速） */
      }
    }
    // 夹紧到当前曲时长内：位置已到曲尾时按原值重投会立刻 EOF。
    const curDurSec = this.knownDuration(q.items[q.currentIndex]);
    if (curDurSec > 0) posSec = Math.min(posSec, Math.max(0, curDurSec - 1));
    // ★ 热换源优先(方案 §5 B7):sendspin 泵 / 用户组(含纯 AirPlay 桥组、AirPlay+Sendspin
    // 混合组)都属于「单泵多成员」,可以**在流内换解码源** —— 不重建泵、不发
    // `stream/start|clear|end`、时间戳逐帧接续,于是设备端没有断点(实测旧路径 1.66s 里
    // 有 1.45s 花在桥换代 + 100 次 realign,全由整泵重建引起)。
    // DLNA / AirPlay 直投 / 本机在服务端侧没有推送泵(设备来拉的 HTTP 架构),
    // `sendspinGroupNameForPeer` 直接返回 null ⇒ 落到下面的整泵重投。那是拉流模型的
    // 天花板,不追(§4.7 适用范围矩阵)。
    if (await this.tryHotRateSwitch(playerId, rawPlayerId, next)) {
      // 必须同步 appliedSpeed:否则用户「暂停→继续」时 transport(play) 会以为
      // 设备上还是旧速率,又白重投一次(见上面 transport(play) 的 speedChanged 分支)。
      this.appliedSpeed.set(playerId, next);
      log.info(`[QueueController][speed] ${playerId}: ${next}x 已热换(不重建流,不断点)`);
      return next;
    }
    log.info(`[QueueController][speed] ${playerId}: 以 ${next}x 从 ${posSec.toFixed(2)}s 重投`);
    this.advancing.add(playerId);
    try {
      // 一律带位置重投:Linkplay 的 SOAP Seek 被判不可靠会转成 reseekByRecast,
      // 「从 0 cast + seek」等于多一次从头,反而更差(240 实测)。
      await this.playCurrent(playerId, getEffectiveBaseUrl(), Math.round(posSec * 1000), "speed");
    } catch (e: any) {
      // 重投失败不能静默：用户会看到「选了倍速但没动静」。
      log.warn(`[QueueController][speed] ${playerId}: 以 ${next}x 重投失败: ${e?.message || e}`);
    } finally {
      this.advancing.delete(playerId);
    }
    return next;
  }

  /** 尝试「泵内热换倍速」。返回 `true` = 已接单，**调用方不得再重投**。
   *
   *  判据是 `sendspinGroupNameForPeer(带前缀 peerId)` —— 与本仓既有的「泵移交 /
   *  pumpActive」同一口径，不另造协议判定表：它把 `sendspin:<id>` → `<id>`、
   *  `group:<gid>` → `ug:<gid>`，其余（DLNA / AirPlay 直投 / 本机）返回 `null`。
   *  `null` 即「服务端侧没有推送泵」⇒ 只能走整泵重投（会断一次，拉流架构使然）。
   *
   *  `rawPlayerId` 作兜底：路由/集成传进来的 id 可能不带前缀，而
   *  `this.players` 里的 `UniversalPlayer.playerId` **一定**带前缀，优先用它。
   *
   *  异常一律回落重投而不外抛：用户点了倍速就必须生效，不能因为热换通道出问题
   *  变成「选了但没动静」（旧实现正是靠重投保底，这个兜底不能丢）。 */
  private async tryHotRateSwitch(
    playerId: string,
    rawPlayerId: string,
    rate: number,
  ): Promise<boolean> {
    // [MA-Only 2026-12-10] 热换 sendspin 组泵倍速是 native 专属捷径（免整泵重投）。
    // MA 是唯一渲染后端后本进程没有泵可改：倍速由 ma 播放器自身执行，这里恒
    // 返回 false ⇒ 调用方走既有「整泵重投」兜底（与 native 走不通时同一条路径）。
    void playerId; void rawPlayerId; void rate;
    return false;
  }

  /** 归一化倍速（路由层入参校验用，避免把 0.9 这类值直接下发）。 */
  static normalizeSpeed(value: unknown): number {
    return normalizePlaybackSpeed(value);
  }

  /** 读取已注册播放器的实时状态(供 /status 路由;sendspin 等无 SOAP 的设备)。
   *  playerId 支持裸 id 或带前缀,返回 undefined 表示未注册。 */
  async getPlayerState(playerId: string): Promise<PlayerState | undefined> {
    playerId = stripPlayerPrefix(playerId);
    const player = this.players.get(playerId);
    if (!player) return undefined;
    return player.pollState();
  }

  /** Fallback poll:对照 MA force_poll,GENA 不可用时主动 poll 设备状态上报 PlayerController。
   *  间隔 5s(MA 是 30s,本地设备事件支持差,用 5s 平衡)。 */
  startPollLoop(baseUrl: () => string): void {
    if (this.pollTimer) return;
    // F2:自适应轮询。曲末前 20s 切到 1s,否则 5s(对照 MA force_poll 30s,本地 5s 平衡)。
    // 自重生 setTimeout 而非固定 setInterval:① 轮询在途时不重排下一轮(pollBusy 双保险);
    // ② 近曲末动态提速。硬约束:无活跃播放器 / 时长未知(dur<=0)一律 5s,绝不乱提速。
    const tick = () => {
      if (this.pollBusy) { this.pollTimer = setTimeout(tick, 5000) as any; return; }
      this.pollBusy = true;
      this.pollNearEnd = false;
      this.pollAllDevices(baseUrl).catch(() => {}).finally(() => {
        this.pollBusy = false;
        const next = this.pollNearEnd ? 1000 : 5000;
        this.pollTimer = setTimeout(tick, next) as any;
      });
    };
    this.pollTickFn = tick;
    this.pollTimer = setTimeout(tick, 5000) as any;
  }

  /** 立刻催一轮设备轮询(不等下一次 setTimeout)。
   *
   *  [2026-11-27] 曲末泵收尾时由 streamEngine 调用:泵读到解码 EOF 后立刻置空
   *  `group.current`,于是 `pollState()` 现场读到的就是 IDLE —— 而客户端 `/status`
   *  也是现场读泵(不读本控制器的缓存),所以「泵收尾 → 队列 advance」这段空窗里,
   *  对外一律是 STOPPED + 冻结进度 + 空 media,客户端表现为「暂停」。
   *  advance 依赖本控制器的设备轮询(5s 档;曲末 1s 档在「泵生产超前消费 30s + 元数据
   *  时长虚高」下未必进得去),实测空窗 2.8s。催一轮把窗口压到毫秒级。
   *
   *  幂等:未 startPollLoop 或轮询在途(pollBusy)时直接返回,绝不重入。
   */
  nudgePoll(): void {
    const tick = this.pollTickFn;
    if (!tick || this.pollBusy) return;
    if (this.pollTimer) { clearTimeout(this.pollTimer as any); this.pollTimer = null; }
    tick();
  }

  private async pollAllDevices(_baseUrl: () => string): Promise<void> {
    for (const [deviceId, player] of this.players) {
      const q = this.queues.get(deviceId);
      if (!q || !q.isActive || q.currentIndex < 0) continue;
      // 曲末预热双触发之「队列侧时钟」:不等设备上报,按 cast 时刻 + 墙钟推算位置。
      // 放在 advancing 守卫**之前** —— 换歌在途时预热同样该做(它只读、幂等)。
      this.noteQueueClockAdvance(deviceId);
      if (this.advancing.has(deviceId)) continue;
      try {
        const state = await player.pollState();
        // 链路不可用(子进程僵死/重启窗口、RPC 超时)→ **绝不能**把这读数喂给 tracker:
        // 它带着 playbackState=IDLE 的占位值,会凭空造出 PLAYING→IDLE 迁移 → 误判自然
        // 结束 → 切歌 → 位置归零。这里只登记"链路丢了 + 当时的播放位置",等恢复后续播。
        if ((state as any).unavailable) {
          this.noteLinkLost(deviceId, "poll 不可用");
          log.debug(`[QueueController][poll] t=${Date.now()} ${deviceId}: 链路不可用,跳过上报`);
          continue;
        }
        // 广播这次采样(sendspin 组没有自带 state_changed,见 broadcastState 注释)。
        this.broadcastState(deviceId, state);
        // 链路从"丢"回到"通":先把这一轮的真实状态上报掉,再触发续播。
        // 注意这里只**查**不删 —— 位置快照留在 linkLost 里,由 resumeAfterLinkRecovery
        // 取用(它自己负责清)。先删就会把"离开时的播放位置"丢掉,续播只能从头播。
        const wasLost = this.linkLost.has(deviceId);
        // [2026-11-20] 只记录 PLAYING 的位置:IDLE 那一刻泵会把 positionMs 强设成 duration
        //   (streamEngine 的播完上报 100%),若也写进 lastPos,下面 advance 决策里的
        //   holdRemain = dur - lastPos 恒为 0 ⇒ 不设 displayHold ⇒ 上一首还有缓冲没响完
        //   就切了封面(用户报「上一首没播完就切封面」)。hold=0 次实测即此因。
        {
          // 只排除「IDLE 且位置已顶到曲尾」这一种读数:那是泵播完时把 positionMs
          // 强设成 duration 的结果(streamEngine 播完上报 100%),写进 lastPos 会让
          // advance 决策的 holdRemain 恒为 0 ⇒ 不设 displayHold ⇒ 上一首还有缓冲
          // 没响完就切封面(用户报的现象,hold 实测 0 次即此因)。
          // IDLE 但位置在曲中(链路恢复/设备被外部停)仍要记,续播靠它。
          const p = typeof state.position === "number" ? state.position : 0;
          const d = typeof state.duration === "number" ? state.duration : 0;
          const atTail = state.playbackState === PlaybackState.IDLE && d > 0 && p >= d - 0.5;
          if (!atTail && p > 0) this.lastPos.set(deviceId, p);
        }
        // 可听显示延迟:设备已进入新曲(position 重新从小值走)或到硬顶 → 放开显示。
        this.maybeReleaseDisplayHold(deviceId, state);
        if (state.playbackState === PlaybackState.PLAYING) {
          // 曲末归零：位置从曲末突降为 0（MA 曲末把 elapsed_time 归零，2026-12-10 实测
          // 15:22:26 pos 264.4→0 而 state 仍报 playing）。这是「本曲已播完」的信号，
          // 不是「回到开头」；写进 lastPlaying 会让随后的 IDLE 复查拿到 pos=0
          // ⇒ max(0,0) 远小于 dur ⇒ 必判 idle_early 慢路径（多等一轮 5s 轮询）。
          // 这里保护的是**所有后端**：任何设备在曲末报 0 都不该污染 lastPlaying。
          const lpPrev = this.lastPlaying.get(deviceId);
          const lpPos = typeof state.position === "number" ? state.position : 0;
          const lpDur = typeof state.duration === "number" ? state.duration : 0;
          const lpZeroAtTail = lpPos === 0 && lpDur > 0 && (lpPrev?.pos ?? 0) >= lpDur - 5;
          if (!lpZeroAtTail) {
            this.lastPlaying.set(deviceId, {
              pos: typeof state.position === "number" ? state.position : 0,
              // 显示口径(桥组 = 可听位置 + 设备 lead)。hold 是**显示**机制,外推必须与
              //   显示同口径,否则接管那一刻会按"真实位置"重算 ⇒ 进度当场往回掉
              //   (实测 257 -> 256.28;lead 在场时可掉 2.05s)。
              disp: typeof state.displayPosition === "number" ? state.displayPosition : undefined,
              dur: typeof state.duration === "number" ? state.duration : 0,
              at: Date.now(),
              // 2026-12-17:标记采样属于队列当前曲,供 advance/displayHold 校验跨曲误用。
              songId: q.items[q.currentIndex]?.songId,
            });
          }
        }
        // F2:标记「曲末前 20s」→ 下一轮轮询切 1s 缩短换歌等待。dur<=0(未知时长)
        // 或 position<=0(还没开始走)则不判曲末,保持 5s。
        // [2026-11-27] 阈值 20s → max(45s, 15% 时长):泵被背压限在生产超前消费约 30s
        //   (sendspin 窗口上限 30000ms),曲末时 pump 先读到 EOF 并把 group.current 置空
        //   ⇒ pollState 立刻报 IDLE,而消费游标还差 ~30s;元数据时长又常比实际内容长几秒,
        //   合计误差可达 35s。按 20s 判则这一档**永远进不去** ⇒ EOF 后要干等满 5s 周期才
        //   advance。这段「已无泵但未切歌」的窗口对外是 STOPPED + 冻结进度 + 空 media,
        //   客户端表现为「暂停」：240 实测 2026-11-27 02:51:03.4 EOF → 02:51:06.2 才
        //   IDLE→advance(空窗 2.8s,/status 连续 5 次 state=STOPPED pos=192.4 title=null)。
        //   45s 覆盖 30s 背压 + 元数据误差,超长曲再按 15% 放宽,空窗压到 ≤1s。
        const nearItem = q.items[q.currentIndex];
        const nearDur = nearItem ? this.knownDuration(nearItem) : 0;
        const nearEndMargin = Math.max(45, nearDur * 0.15);
        // 位置归零时用上一拍已知位置判曲末：否则 MA 曲末归零会让 1s 提速直接失效
        // （`state.position > 0` 守卫短路），轮询退回 5s —— 这 5 秒是本次问题的全部浪费。
        // lastPos 在上方有 `p > 0` 守卫，归零不会写进去，是干净的历史值。
        const posForNear = state.position > 0 ? state.position : (this.lastPos.get(deviceId) ?? 0);
        if (nearDur > 0 && posForNear > 0 && nearDur - posForNear <= nearEndMargin) this.pollNearEnd = true;
        // 记下「设备当前播的是哪首歌」：MA 预灌后设备会自己切歌，track_changed 分支
        // 要靠它判断「MA 已经走到 MF 队列的下一首」⇒ 只同步 currentIndex，不重新 cast。
        if (state.mediaSongId) this.lastMediaSongId.set(deviceId, state.mediaSongId);
        // state.playerId 已是 "dlna:<deviceId>",直接上报 PlayerController。
        this.ctrls.get(deviceId)?.reportState(state);
        // 轮询快照:debug 级(5s × N 设备,info 下太吵)。排障"进度条回退/不动"时
        // 这条是设备侧的真相来源(与前端 UI 显示的位置对不上即为上报/外推问题)。
        log.debug(`[QueueController][poll] t=${Date.now()} ${deviceId}: state=${state.playbackState} pos=${state.position} dur=${state.duration}`);
        if (wasLost) void this.resumeAfterLinkRecovery(deviceId);
      } catch (e: any) {
        log.warn(`[QueueController][poll] ${deviceId}: ${e?.message || e}`);
      }
    }
  }

  /** 登记「链路不可用」并记住当时的播放位置(幂等:已有记录只刷新位置)。 */
  private noteLinkLost(deviceId: string, reason: string): void {
    const prev = this.linkLost.get(deviceId);
    const pos = this.lastPos.get(deviceId) ?? prev?.pos ?? 0;
    this.linkLost.set(deviceId, { pos, at: prev?.at ?? Date.now(), reason });
  }

  /** 链路恢复(子进程重启完成 / 设备重新可读)后就地续播当前首。
   *
   *  为什么需要它:上面那条"链路不可用期间不接受任何决策"的护栏把误切歌挡住了,
   *  代价是这段时间里没人推进队列 —— 必须有人负责把播放接回去,否则用户看到的是
   *  "卡住后彻底不动了"(比误切歌好,但仍然不对)。
   *  姿势沿用已删的组离线看门狗:先在播则不重复 cast,cast 后把位置
   *  拉回离开时的秒数。 */
  private async resumeAfterLinkRecovery(deviceId: string): Promise<void> {
    const lost = this.linkLost.get(deviceId);
    const q = this.queues.get(deviceId);
    const player = this.players.get(deviceId);
    if (!q || !player || !q.isActive || q.ended || q.currentIndex < 0) {
      this.linkLost.delete(deviceId);
      return;
    }
    if (this.advancing.has(deviceId)) return; // 保留 linkLost,下一拍再试
    // 链路恢复 ≠ 设备回来了:fork 模式 sendspin 子进程重启后要重新拨号、设备要重新入组,
    // 这中间 `poll` 会合法地回 IDLE。此刻盲目 cast 会投进一个不存在的连接(没声音,
    // 状态却显示在播)→ 30s 后又被冻结看门狗判死 → 第 2 次直接放行切歌(曲目乱跳)。
    // 所以先问一句设备在不在;不在就**保留** linkLost,等下一拍(5s 后)再试。
    try {
      const proto = (player as any).getProtocol?.();
      if (proto?.isAvailable && !(await proto.isAvailable())) {
        log.info(`[QueueController] ${deviceId}: 链路恢复但设备尚未回来,等待…`);
        return;
      }
    } catch { return; }
    this.linkLost.delete(deviceId);
    // 已在播(用户手动恢复 / 设备自己接上了)→ 不打断。
    try {
      const st = await player.pollState();
      if (!(st as any).unavailable && st.playbackState === PlaybackState.PLAYING) {
        log.info(`[QueueController] ${deviceId}: 链路恢复但已在播,跳过自动续播`);
        return;
      }
    } catch { return; }
    const pos = lost?.pos ?? this.lastPos.get(deviceId) ?? 0;
    log.warn(`[QueueController] ${deviceId}: 链路恢复(丢失原因:${lost?.reason ?? "-"}),续播当前首@${Math.round(pos)}s`);
    await this.recoverInPlace(deviceId, pos);
  }

  /** 重启后恢复:对照原 QueueManager.resumeActive。设备有活跃队列时续播当前首。 */
  async resumeActive(deviceId: string, baseUrl: string): Promise<void> {
    deviceId = stripPlayerPrefix(deviceId);
    const q = this.queues.get(deviceId);
    if (!q || !q.isActive || q.currentIndex < 0) return;
    if (!this.players.has(deviceId)) return; // 设备未注册(可能离线)
    if (this.advancing.has(deviceId)) return;
    this.advancing.add(deviceId);
    try {
      await this.playCurrent(deviceId, baseUrl, undefined, "resume-active");
    } finally {
      this.advancing.delete(deviceId);
    }
    this.schedulePreProbe(deviceId); this.schedulePrefetch(deviceId);
  }

  /** 由 PlayerController.onDecision 调用。playerId 形如 "dlna:<deviceId>" / "group:<groupId>"。 */
  async handleDecision(decision: TrackDecision, playerId: string): Promise<void> {
    // 内部触发路径没有 HTTP 请求上下文,用统一解析函数取 LAN 可达的 base URL
    // (避免落入 0.0.0.0 导致设备拉不到流,见 control.ts 顶部注释)。
    const baseUrl = getEffectiveBaseUrl();
    // PlayerController 用 "dlna:<deviceId>" / "group:<groupId>" 作 key;QueueController 用裸 id。
    const id = stripPlayerPrefix(playerId);
    // 组模式接管:成员设备在组播放期间不再响应个人队列决策(组的决策由组 tracker
    // 经 "group:<gid>" 前缀发出,在此正常处理)。对照 MA:组激活后成员不可单独播放。
    if (this.isMemberOfActiveGroup(id)) return;
    const q = this.queues.get(id);
    if (!q) return;

    // P3-1:flow 会话驱动的设备 —— 它拉的是一条多曲连续流,设备侧上报的 position/duration
    // 不再对应单曲,tracker 必然算出"该切歌",但那条流自己会接着播下一首。此时重投
    // SetAVTransportURI 会打断正在播的流(听感 = 每次切歌都断一次)。队列推进改由出流侧
    // 在曲目边界调 `flowAdvance()` 静默完成,切歌决策在这里一律吞掉。
    // `ended` 不吞:流自然结束(= 会话跑完)时仍要走 markEnded,否则 UI 永远停在"播放中"。
    // `idle_early` 也吞:同一原因 —— 这条流的位置/时长不对应单曲,按单曲时长的判据在这里无意义。
    if (this.flowOwned.has(id)
        && (decision === "advance" || decision === "track_changed" || decision === "idle_early")) return;

    if (decision === "idle_early") {
      // seek 冷静期:刚下发过 seek → 后端正在按新的 `-ss` 重起 ffmpeg,这段时间设备
      // **必然**有一小段非 PLAYING。若照常走下面的复查,几乎必然探到非 PLAYING →
      // 误判"设备确实停了" → 放行切歌 → 位置归零(用户观感:「拖动后进度条跳回去了」)。
      // 真机实证见 services/player/seekSettle.ts 顶部。冷静期内一律按真空撤销。
      if (withinSeekSettle(id)) {
        this.ctrls.get(id)?.resetTracker(playerId);
        logSeekSettleSuppressed(playerId, "idle_early");
        return;
      }
      // IDLE 但进度远未到已知时长 → 高度怀疑是误报(SOAP 抖动 / 链路瞬断)。
      // 不直接切歌:立刻复查一次设备真实状态 ——
      //   · 复查到 PLAYING → 确认误报,重置 tracker 后静默返回(这首歌继续播);
      //   · 复查仍非 PLAYING → 设备确实停了(用户按停 / 真的播不动),放行切歌。
      // 没有这道复查的话,真停了的场景要等 60s 的 stalled 兜底才推进。
      try {
        const st = await this.players.get(id)?.pollState();
        // 读不到真实状态(子进程僵死/重启窗口、链路 RPC 超时)→ **绝不能**按"设备确实
        // 停了"放行切歌 —— 那正是"进度条归零 / 曲目乱跳"的来源。登记链路丢失,等恢复续播。
        if ((st as any)?.unavailable) {
          this.noteLinkLost(id, "idle_early 复查不可用");
          this.ctrls.get(id)?.resetTracker(playerId);
          log.warn(`[QueueController][idle_early] ${playerId}: 链路不可用,复查不到真实状态 → 暂不放行`);
          return;
        }
        if (st?.playbackState === PlaybackState.PLAYING) {
          this.ctrls.get(id)?.resetTracker(playerId);
          this.groupIdleRetry.delete(id);
          log.warn(`[QueueController][idle_early] ${playerId}: IDLE 误报已撤销(pos=${Math.round(st.position)}/${Math.round(st.duration)}),继续播放`);
          return;
        }
        // [MA-Only 2026-12-10] 原 Fix-2A「第二状态源」读的是 native 共享组泵的
        // pumpActive，随 sendspin 运行时删除。MA 下 group 的真实状态由
        // readMaPlayerStatus（组从 leader 派生）给出，正是上面 pollState 的来源，
        // 故不再有独立反证通道；设备真停依既有 frozen 重投 / stalled 复查兜底推进。
      } catch (e: any) {
        // Fix-2B:不对称保护补齐 —— 与上方 unavailable 分支同口径。pollState
        // 抛错(链路瞬断/子进程重启窗口)≠设备真停,异常不能被解释成曲目结束
        // (位置归零/曲目乱跳)。登记链路丢失,等下轮复查/stalled 兜底;真停场景
    // 多等一个 5s 周期,符合「宁可慢一拍不能误切」。
        this.noteLinkLost(id, "idle_early 复查抛错");
        this.ctrls.get(id)?.resetTracker(playerId);
        log.warn(`[QueueController][idle_early] ${playerId}: 复查抛错 → 暂不放行(等下轮复查)`, { err: e?.message || e });
        return;
      }
      // 暂停看门狗转停(对齐 MA `_watch_pause`,见 services/player/pauseStopSettle.ts):
      // 这条 IDLE 是看门狗「暂停满 30s 未恢复 → 自动 stop」拆流产生的,**不是曲目播完**;
      // 复查确认已停是必然结果。MA 语义:转 stop 只停传输,队列留在当前曲(stopped=可续播),
      // 队列推进只由曲目真结束驱动。放行切歌的话,用户观感就是
      // 「暂停 → 缓冲播完停几秒 → 自己切下一首」。
      if (withinPauseStopSettle(id)) {
        this.ctrls.get(id)?.resetTracker(playerId);
        log.warn(`[QueueController][idle_early] ${playerId}: 暂停会话(看门狗转停/用户暂停,非曲目结束) → 保留队列位置,不切歌`);
        return;
      }
      // MA 组:成员侧的命令/断连会让 MA 清掉整组输出协议,组播放器随之读成 IDLE,
      // 但队列仍在当前曲且远未播完 —— 这是**成员状态噪声**,不是曲目结束。
      // 原位续播当前曲(同曲同位置),既不切歌,也不让在线成员掉队。
      // 每首最多 3 次,真停时仍按原逻辑放行,避免重投死循环。
      if (isMaBackend() && playerId.startsWith("group:")) {
        const item = q.currentIndex >= 0 ? q.items[q.currentIndex] : undefined;
        const dur = Number(item?.duration ?? 0);
        const pos = this.lastPos.get(id) ?? 0;
        // 已到曲末（距结束 ≤5s）：这是正常播完，不是成员状态噪声。继续「原位续播」
        // 会把同一首在末尾反复重投（实测 3 次、每次重开流），用户听到的换歌等待
        // 从 ~2s 放大到 15s+。这里直接放行给下面的正常切歌逻辑。
        if (dur > 0 && pos >= dur - 5) {
          log.warn(
            `[QueueController][idle_early] ${playerId}: 曲末 IDLE(pos=${Math.round(pos)}/${Math.round(dur)}) → 按播完切歌`,
          );
        } else {
          const retried = (this.groupIdleRetry.get(id) ?? 0) + 1;
          this.groupIdleRetry.set(id, retried);
          if (retried <= 3) {
            this.ctrls.get(id)?.resetTracker(playerId);
            log.warn(
              `[QueueController][idle_early] ${playerId}: MA 组成员状态噪声 → 原位续播当前曲@${Math.round(pos)}s(第${retried}次)`,
            );
            await this.recoverInPlace(id, pos);
            return;
          }
          log.warn(`[QueueController][idle_early] ${playerId}: 原位续播已试 3 次仍停 → 按原逻辑处理`);
        }
      }
      log.warn(`[QueueController][idle_early] ${playerId}: 复查确认已停,放行切歌`);
    }
    // MA 组「末段 IDLE」:成员状态变化(如 HiVi 切 AUX、断流)让 MA 清掉整组协议时,
    // 若正落在曲末一小段内,tracker 会按「末段 IDLE = 播完」判 advance → 提前切歌。
    // 只要还没真正到时长,先把当前曲原位续上;真播完(pos≈dur)再交给正常切歌。
    if (isMaBackend() && playerId.startsWith("group:") && decision === "advance") {
      const item = q.currentIndex >= 0 ? q.items[q.currentIndex] : undefined;
      const dur = Number(item?.duration ?? 0);
      const pos = this.lastPos.get(id) ?? 0;
      if (dur > 0 && pos > 0 && pos < dur - 5) {
        const retried = (this.groupIdleRetry.get(id) ?? 0) + 1;
        if (retried <= 3) {
          this.groupIdleRetry.set(id, retried);
          this.ctrls.get(id)?.resetTracker(playerId);
          log.warn(
            `[QueueController][advance] ${playerId}: 末段 IDLE 但未到时长(pos=${Math.round(pos)}/${Math.round(dur)}) → 原位续播当前曲(第${retried}次)`,
          );
          await this.recoverInPlace(id, pos);
          return;
        }
        log.warn(`[QueueController][advance] ${playerId}: 原位续播已试 3 次仍停 → 按原逻辑切歌`);
      }
    }
    if (decision === "advance" || decision === "track_changed" || decision === "idle_early") {
      // 预灌对齐优先（2026-12-10）：MA 队列里垫着下一首时，MA 会自己切过去。
      // 此时只同步 currentIndex，绝不能重投（会打断已在播的歌并多跳一首）。
      //
      // [2026-12-12 根因修复] `advance` 也必须走这条。
      //
      // MA 的曲末自然前进（队列里垫着预灌项 ⇒ 它自己 `_play_index(next)`）与 MF 的
      // tracker 判 `advance` 是**两条独立通道**，两者都会发生：MA 那边已经起流、
      // 记了一次播放，MF 再 cast 一次就是同一首播两遍（MA 播放记录两条、
      // 第二次重建流还要静音几秒 —— 用户 2026-12-12「开头静音可能是两次播放造成的」）。
      //
      // 不会吞掉真正的 advance：`alignMaNativeTrack` 在「MA 还在当前曲」时
      // `idx === q.currentIndex` ⇒ 直接返回 false（`currentIndex` 此时尚未被
      // `pickNext` 改动），仍然走正常切歌。只有「MA 已经站在后面某一首上」才对齐。
      if (
        (decision === "track_changed" || decision === "advance")
        && this.alignMaNativeTrack(id, q)
      ) return;
      // 对齐失败时先把「为什么不认」记下来 —— 这条日志是排查「又重投了一次」的
      // 第一手证据（align 内部各短路分支已各自打点）。
      // [2026-12-12 根因] advance 时 `alignMaNativeTrack` 必然 false —— 它读的
      // `lastMediaSongId` 由 1s 一次的 poll 刷新，而 advance 决策发生在两次 poll 之间，
      // 此刻它**还是上一首**，于是 `idx === q.currentIndex` ⇒ 直接返回 false。
      // 于是「MA 自己前进」与「MF 判 advance 重投」两条通道都执行：MA 记一次播放，
      // MF 再 cast 一次 = 同一首播两遍（用户 2026-12-12「MA 记录两条」「11 秒后从头」）。
      // 这里主动问 MA「你现在站在哪一首」，在窗口内等到它动了就采纳，不再重投。
      // 覆盖 `advance` 与「同曲 track_changed」两种：240 实测（2026-12-12 15:13:53）
      // 组队列曲末上报 `PLAYING→PLAYING pos=0 dur=268`（**同一首**，《樱花树下》268s），
      // tracker 判 track_changed ⇒ MF 立刻重投下一首；而 MA 那一侧其实已经自己前进、
      // 只是这一拍 `elapsed_time/current_item` 还是旧值。重投把刚起的流又搅一次，
      // 听感就是「曲末回到开头播一下才切歌」。同曲判据在 `adoptMaSelfAdvance` 里。
      if ((decision === "advance" || decision === "track_changed") && isMaBackend()) {
        if (this.advancing.has(id)) return;
        this.advancing.add(id);
        try {
          if (await this.adoptMaSelfAdvance(id, q)) return;
        } finally {
          this.advancing.delete(id);
        }
      }
      // 新曲目重新给「原位续播」预算。
      this.groupIdleRetry.delete(id);
      if (this.advancing.has(id)) return;
      this.advancing.add(id);
      try {
        const endedSongId: string | undefined =
          q.currentIndex >= 0 ? q.items[q.currentIndex]?.songId : undefined;
        let nextIdx = this.pickNext(q, decision === "track_changed");
        // 单曲循环防死循环：`pickNext` 在 "one" 模式下永远返回 currentIndex，
        // 若这首刚被判死（30s 截断 / 无源），重播它就是用户听到的「每 30 秒重播一次」。
        // 连续第 2 次判死 ⇒ 换下一首（无下一首则停 + warn）。其它 playMode 行为不变。
        if (q.playMode === "one" && this.repeatOneGuard(id, endedSongId)) {
          const alt = this.nextDistinctIndex(q);
          if (alt === -1) {
            log.warn(
              `[QueueController][repeat-one] ${id}: ${endedSongId ?? "-"} 连续判死但队列无下一首，停止推进`,
            );
            this.reportAllUnplayable(id);
            return;
          }
          nextIdx = alt;
          log.info(`[QueueController][repeat-one] ${id}: ${endedSongId} 连续判死，改播 idx=${alt}(不再重播)`);
        }
        if (nextIdx === -1) {
          if (!this.shouldSuppressGroupEnd(id)) this.markEnded(id);
          return;
        }
        // 可听显示延迟(A 方案,4.11.12):泵路径在「内容推完」就 advance,而设备还有
        // 缓冲没播。用最后一次 PLAYING 采样外推旧曲还可听多久;>1s 才按旧曲显示,
        // 纯原生路径(真播完才 advance)remain≈0 ⇒ 不设持有,行为不变。
        if (decision === "advance" && nextIdx !== q.currentIndex) {
          const holdIndex = q.currentIndex;
          const holdItem = holdIndex >= 0 ? q.items[holdIndex] : undefined;
          if (holdItem) {
            const sample = this.lastPlaying.get(id);
            // 2026-12-17(显示/音频不一致根因):displayHold 用最后一次 PLAYING 采样外推
            // 「旧曲还可听多久」。若旧曲从未真正播出(付费/404 起播失败),采样残留的是
            // 上一首歌的位置/时长,会算出几秒~几分钟的虚假尾巴,把 UI 显示钉在旧曲
            // (TIME ZONE),而音频已切下一首(《倒带》) ⇒ 用户以为匹配错歌。
            // 采样带 songId 后:仅当它属于旧曲(或旧数据无 songId,保守兼容)才据此设 hold;
            // 跨曲采样一律不设 ⇒ 显示立即跟随队列切到真正出声的新曲。
            const sampleMatchesOld =
              !!sample && (!sample.songId || sample.songId === holdItem?.songId);
            const holdDur = this.knownDuration(holdItem) || sample?.dur || 0;
            let holdPosAtSet = 0;
            let holdRemain = 0;
            if (holdDur > 0 && sample && sampleMatchesOld) {
              holdPosAtSet = Math.min(holdDur, (sample.disp ?? sample.pos) + (Date.now() - sample.at) / 1000);
              // ★ 用「本轮 poll 刚上报的位置」钳住外推值(2026-11-14 240 混合组实测)。
              //   泵在曲末会一次推满(位置从 190 跳到 202),而 lastPlaying 只在 PLAYING
              //   采样里刷新,最多落后一个采样周期 ⇒ 按外推值算 remain 会多按 ~10s:
              //   声音已进下一首,显示还停在旧曲(用户反馈的「进度还在上一首」)。
              //   本次决策正是这轮 poll 触发的,lastPos 已是同一时刻的真实读数 ——
              //   设备都报「到曲尾」了就不该再按旧曲显示。
              const livePos = this.lastPos.get(id) ?? 0;
              if (livePos > holdPosAtSet) holdPosAtSet = Math.min(holdDur, livePos);
              holdRemain = holdDur - holdPosAtSet;
            }
            if (holdRemain > 1) {
              // pickNext 已在洗牌模式下推进过 shufflePos;显示旧曲时回退一格(重建绕回时
              // 拿不准,客户端以 currentIndex 为准,shufflePos 仅作镜像)。
              const holdShufflePos = q.playMode === "shuffle"
                ? Math.max(-1, (q.shufflePos ?? 0) - 1)
                : (q.shufflePos ?? -1);
              this.setDisplayHold(id, holdIndex, holdItem, holdDur, holdRemain, holdPosAtSet, holdShufflePos);
            } else {
              this.clearDisplayHold(id, true);
            }
          }
        } else {
          this.clearDisplayHold(id, true);
        }
        this.flushStudyProgress(id);
        q.currentIndex = nextIdx;
        q.ended = false;
        // [A5 2026-12-11] 上一首离播 ⇒ 标记其 membuf 条目到期(15s 宽限后由清扫删除)，
        // 不必等 120s 空闲回收。单曲循环重播「同一首」时不释放 —— 下一首就是它自己。
        if (endedSongId && endedSongId !== q.items[nextIdx]?.songId) {
          releaseSongMemStreams(endedSongId);
        }
        await this.playCurrent(id, baseUrl, undefined, "auto-advance");
        this.persist(id);
        this.emit("queue_changed", id, this.snapshot(id));
        // 切歌后重算预探测窗口(滑动缓冲:头随播放消费,尾持续补探)。
        this.schedulePreProbe(id); this.schedulePrefetch(id);
      } finally {
        this.advancing.delete(id);
      }
      return;
    }
    if (decision === "ended") {
      if (!this.shouldSuppressGroupEnd(id)) this.markEnded(id);
      return;
    }
    if (decision === "frozen") {
      // 设备报 PLAYING 但位置冻结(链路活着、音频不前进)。**就地重投当前首 + 拉回位置**,
      // 而不是切歌 —— 切歌正是用户抱怨的"进度条归零 / 曲目乱跳"。
      // 判据与真机依据见 PlaybackTracker.FREEZE_TIMEOUT_MS。
      if (!q.isActive || q.ended) return;
      if (this.advancing.has(id)) return;
      // 冷启动宽限(2026-11-28 240):新会话 timing 未就绪的合法静音不得计入卡死。
      const startedAt = this.playStartedAt.get(id);
      if (startedAt && Date.now() - startedAt < COLD_START_GRACE_MS) {
        this.ctrls.get(id)?.resetTracker(playerId);
        log.debug(`[QueueController][stalled] ${playerId}: 冷启动宽限 ${Math.round((Date.now() - startedAt) / 1000)}s<8s,不计数不切歌`);
        return;
      }
      // 链路本身就丢了(子进程僵死)→ 交给恢复路径,别在这里叠一次重投。
      if (this.linkLost.has(id)) return;
      // 暂停看门狗转停(见 pauseStopSettle.ts):设备被我们自己 stop 后位置冻结,
      // tracker 必然报 frozen —— 预期状态,不复查不重投更不切歌。
      if (withinPauseStopSettle(id)) {
        this.ctrls.get(id)?.resetTracker(playerId);
        log.warn(`[QueueController][frozen] ${playerId}: 暂停会话(看门狗转停/用户暂停,非冻结死机) → 不重投不切歌`);
        return;
      }
      // seek 冷静期:刚下发过 seek 时位置本就不该动(ffmpeg 正按新的 -ss 重起),
      // 此刻判 frozen 是误报 → 撤销,并清掉已派发的信号让检测重新武装。
      if (withinSeekSettle(id)) {
        this.ctrls.get(id)?.resetTracker(playerId);
        logSeekSettleSuppressed(playerId, "frozen");
        return;
      }
      // 与 idle_early 对称的反证:复查一次,位置确实在推进 → 是误报(采样粒度),
      // 撤销并重新武装,不打扰正在播的这首。
      try {
        const st = await this.players.get(id)?.pollState();
        const base = this.lastPos.get(id) ?? 0;
        if (st && !(st as any).unavailable
            && st.playbackState === PlaybackState.PLAYING
            && st.position > base + 0.5) {
          this.lastPos.set(id, st.position);
          this.ctrls.get(id)?.resetTracker(playerId);
          log.info(`[QueueController][frozen] ${playerId}: 位置已恢复推进(pos=${Math.round(st.position)}),撤销`);
          return;
        }
      } catch (e: any) {
        log.warn(`[QueueController][frozen] ${playerId}: 复查失败`, { err: e?.message || e });
      }
      // 同一首连续计数(与 stalled 共用):重投 1 次兜瞬时僵死,第 2 次说明这首就是推不动
      // → 放行切歌。没有这个上限的话,一首死源会每 30s 重投一次,永远原地打转。
      const frozenSongId: string | undefined =
        q.currentIndex >= 0 ? q.items[q.currentIndex]?.songId : undefined;
      const prevFz = this.stallCounters.get(id);
      const frozenCount = prevFz && prevFz.songId === frozenSongId ? prevFz.count + 1 : 1;
      this.stallCounters.set(id, { songId: frozenSongId, count: frozenCount });
      if (frozenCount >= 2 && frozenSongId !== undefined) {
        const nextIdx = this.pickNext(q, false);
        if (nextIdx !== -1 && nextIdx !== q.currentIndex) {
          log.warn(`[QueueController] ${id}: ${frozenSongId} 冻结重投 ${frozenCount} 次仍不动,放行切歌`);
          this.stallCounters.delete(id);
          this.advancing.add(id);
          try {
            this.flushStudyProgress(id);
            q.currentIndex = nextIdx;
            q.ended = false;
            await this.playCurrent(id, baseUrl, undefined, "stall-frozen");
            this.persist(id);
            this.emit("queue_changed", id, this.snapshot(id));
            this.schedulePreProbe(id); this.schedulePrefetch(id);
          } finally {
            this.advancing.delete(id);
          }
          return;
        }
      }
      log.warn(`[QueueController][frozen] ${playerId}: PLAYING 但位置冻结@${Math.round(this.lastPos.get(id) ?? 0)}s,就地重投并拉回位置`);
      await this.recoverInPlace(id, this.lastPos.get(id) ?? 0);
      return;
    }
    if (decision === "stalled") {
      // 已结束 / 未激活的队列不重投(2026-09-21 新增护栏)。
      // 卡死阈值从(生产里不可达的)60s 降到 15s 后这条路径才**真正可达**,而它原先
      // 全程不看 q.isActive/q.ended —— 触发时会把一个「整队已播完」的队列重新 cast 起来。
      // 放在最前:先于任何 pollState / 计数 / 重投,零副作用。
      if (!q.isActive || q.ended) return;
      if (this.advancing.has(id)) return;
      // ── 源侧闸门(2026-11-29 240,看门狗不能只看桥侧等待) ──────────────────
      // ① 本曲还在取源(playCurrent 未返回):设备报的是上一首的 IDLE,不是卡死。
      //    重投/重建路由/stop 正在用的桥会话都会把还在准备的这条流打断(实测整曲静音)。
      //    直接重置 tracker 忽略,等 cast 返回后再按 15s 判。
      if (this.ctrls.get(id)?.isSourcePending?.(playerId)) {
        this.ctrls.get(id)?.resetTracker(playerId);
        const waitMs = Date.now() - (this.sourceFetchStartedAt.get(id) ?? Date.now());
        log.warn(`[QueueController][stalled] ${playerId}: 源未就绪(sourceReady=false sourceWaitMs=${waitMs}) → 不重投不切歌,重置 tracker`);
        return;
      }
      // ② 源刚就绪不足 15s(乐观窗口 5s 超时 / 残留 tick):只重置,不重投。
      //    卡死阈值必须从源就绪起算 —— 取源/建桥的耗时不能算成"设备没出声"。
      const readyAt = this.sourceReadyAt.get(id);
      if (readyAt !== undefined && Date.now() - readyAt < STALL_AFTER_SOURCE_READY_MS) {
        this.ctrls.get(id)?.resetTracker(playerId);
        log.warn(`[QueueController][stalled] ${playerId}: 源就绪仅 ${Date.now() - readyAt}ms < ${STALL_AFTER_SOURCE_READY_MS}ms → 不重投,重置 tracker`);
        return;
      }
      // 暂停看门狗转停(见 pauseStopSettle.ts):设备被我们自己 stop 后位置冻结,
      // tracker 必然报 stalled —— 预期状态,不重投不切歌(2026-09-30 真机:idle_early
      // 已拦住,但「连续卡死 2 次放行切歌」正是从这条通道绕过去的)。
      if (withinPauseStopSettle(id)) {
        this.ctrls.get(id)?.resetTracker(playerId);
        log.warn(`[QueueController][stalled] ${playerId}: 暂停会话(看门狗转停/用户暂停,非卡死) → 不重投不切歌`);
        return;
      }
      // 冷启动宽限(2026-11-28 240):新会话 timing 未就绪的合法静音不得计入卡死。
      // 240 实测:起播后 0.59s 即被判 stalled → stall-reinvest,再过 0.5s 攒满 2 次
      // 放行切歌,目标从 0 重播下一首(采样 [47.8,0.2,2.2,4.2])。
      const startedAt = this.playStartedAt.get(id);
      if (startedAt && Date.now() - startedAt < COLD_START_GRACE_MS) {
        this.ctrls.get(id)?.resetTracker(playerId);
        log.debug(`[QueueController][stalled] ${playerId}: 冷启动宽限 ${Math.round((Date.now() - startedAt) / 1000)}s<8s,不计数不切歌`);
        return;
      }
      // 回归修复:乐观窗口 5s 未确认 PLAYING 会触发 stalled,但 HiVi 等真实设备的
      // PLAYING 确认(GENA 或 5s 轮询,cast 期间 advancing 还会跳过轮询)常晚于 5s。
      // 此时盲目重投会把"已在播放"的设备打断 → 歌曲前几秒无限重复。
      // 先轮询设备真实状态:确在播放 → 静默关闭乐观窗口并重置 tracker,绝不重投。
      try {
        const state = await this.players.get(id)?.pollState();
        // 链路不可用(子进程僵死/重启窗口、RPC 25s 超时)→ 既不能重投也不能切歌:
        //  · 重投会把命令抛进一个已经堵死的 IPC,只会再造一次 25s 超时;
        //  · 切歌(下面的连续卡死计数)正是"曲目乱跳 + 位置归零"的来源。
        // 正确动作是**什么都不做**,登记链路丢失,等子进程回归后 resumeAfterLinkRecovery
        // 续播当前首。真机依据:心跳停摆的 95s 里正是这条路径放行了切歌(2026-09-21)。
        if ((state as any)?.unavailable) {
          this.noteLinkLost(id, "stalled 复查不可用");
          this.ctrls.get(id)?.resetTracker(playerId);
          log.warn(`[QueueController][stalled] ${playerId}: 链路不可用(子进程/链路丢失),不重投也不切歌,等恢复续播`);
          return;
        }
        if (state?.playbackState === PlaybackState.PLAYING) {
          // 假在播防线(2026-10-08 240 真机「月满西楼」群组卡死根因):群组流死亡后
          // 设备可保持 PLAYING pos=0 mediaUri=空 —— tracker 判 stalled 后复查到这里,
          // 旧逻辑误判「确在播放」清掉卡死计数 → 每 15s 循环,永不重投永不切歌。
          // PLAYING 但无 mediaUri 且 pos=0 ⇒ 不是真在播,不清计数,落到下方连续
          // 卡死计数(第 1 次重投兜 transient,第 2 次放行切歌)。
          if (!state.mediaUri && (state.position ?? 0) === 0) {
            log.warn(`[QueueController][stalled] ${playerId}: PLAYING 但无 mediaUri 且 pos=0(假在播,流已死) → 不清计数,走重投/切歌自愈`);
          } else {
            this.ctrls.get(id)?.endOptimistic(playerId);
            this.ctrls.get(id)?.resetTracker(playerId);
            // 确认在播:清掉卡死计数(之前若有抖动攒的数作废)与跨曲连跳计数。
            this.stallCounters.delete(id);
            this.stallSkipStreak.delete(id);
            return;
          }
        }
      } catch (e: any) {
        log.warn("切歌前状态检查失败,继续播放", { playerId, err: e?.message || e });
      }
      // 同一首连续卡死计数:第 1 次重投兜 transient,第 2 次起放行切歌。
      // 否则死源(404/解码失败)会 2-3 秒无限重播同一首,队列永远不推进。
      const q0 = this.queues.get(id);
      const curSongId: string | undefined =
        q0 && q0.currentIndex >= 0 ? q0.items[q0.currentIndex]?.songId : undefined;
      const prev = this.stallCounters.get(id);
      const stallCount = prev && prev.songId === curSongId ? prev.count + 1 : 1;
      this.stallCounters.set(id, { songId: curSongId, count: stallCount });
      if (stallCount >= 2 && curSongId !== undefined) {
        const q = this.queues.get(id);
        if (q) {
          const nextIdx = this.pickNext(q, false);
          if (nextIdx !== -1 && nextIdx !== q.currentIndex) {
            // ── 跨曲熔断:连续 N 首「卡死→切歌」= 当前区域整体不可播 ──
            // 继续走完整圈只会不断触发 judgePlayable/resolve/整曲缓冲,
            // 把事件循环拖死(240:主卧连跳 20+ 首后 /status 12s、HA 与客户端全超时)。
            const streak = (this.stallSkipStreak.get(id) ?? 0) + 1;
            this.stallSkipStreak.set(id, streak);
            if (streak >= STALL_SKIP_LIMIT) {
              log.warn(`[QueueController] ${id}: 连续 ${streak} 首卡死,停止推进(等源恢复或用户手动继续)`);
              this.stallSkipStreak.delete(id);
              this.stallCounters.delete(id);
              this.ctrls.get(id)?.resetTracker(playerId);
              q.isActive = false;
              q.ended = true;
              this.persist(id);
              this.emit("queue_changed", id, this.snapshot(id));
              try { await this.players.get(id)?.stop?.(); } catch { /* 设备停止失败不影响熔断 */ }
              return;
            }
            log.warn(`[QueueController] ${id}: ${curSongId} 连续卡死 ${stallCount} 次,放行切歌`);
            this.stallCounters.delete(id);
            this.advancing.add(id);
            try {
              q.currentIndex = nextIdx;
              q.ended = false;
              await this.playCurrent(id, baseUrl, undefined, "stall-skip");
              this.persist(id);
              this.emit("queue_changed", id, this.snapshot(id));
              this.schedulePreProbe(id); this.schedulePrefetch(id);
            } finally {
              this.advancing.delete(id);
            }
            return;
          }
        }
      }
      const readyAtFinal = this.sourceReadyAt.get(id);
      log.warn(`[QueueController][stalled] ${playerId}: 源已就绪(sourceReady=${readyAtFinal !== undefined}`
        + `${readyAtFinal !== undefined ? ` 静音 ≥${Math.round((Date.now() - readyAtFinal) / 1000)}s` : ""}) → 重投当前首(优先暖复用现有 token)`);
      this.advancing.add(id);
      try {
        await this.playCurrent(id, baseUrl, undefined, "stall-reinvest");
      } finally {
        this.advancing.delete(id);
      }
      return;
    }
  }

  /** 设备是否属于某个"正在播放"的组。组播放期间其个人队列决策一律忽略。
   *  设备可同时属于多个组,只要任一所属组的队列激活即视为受组控制。 */
  /** 设备所属的、**正在播放**的组（无则 undefined）。设备可同时属于多个组，取第一个
   *  队列处于激活态的。**对外公开**：HTTP 层的「显式操控成员 ⇒ 自动脱离」靠它定位
   *  该把设备从哪个组摘出来；`isMemberOfActiveGroup` 亦复用本方法，判定单源。 */
  activeGroupOfDevice(deviceId: string): string | undefined {
    const gids = getGroupManager().groupsOfDevice(deviceId);
    return gids.find(gid => !!this.queues.get(gid)?.isActive);
  }

  private isMemberOfActiveGroup(deviceId: string): boolean {
    return this.activeGroupOfDevice(deviceId) !== undefined;
  }

  /** 悬挂时清空组的 tracker 状态(lastPlaying):成员回归后 leader 报 NO_MEDIA_PRESENT→
   *  IDLE 时,若 lastPlaying 还在,tracker 会误判"曲目结束"而 deactivate 队列(此时成员已在线,
   *  shouldSuppressGroupEnd 拦不住),看门狗将无法续播。清空后单发 IDLE 不触发 ended。 */
  resetGroupTracker(groupId: string): void {
    groupId = stripPlayerPrefix(groupId);
    this.ctrls.get(groupId)?.resetTracker(`group:${groupId}`);
  }

  private markEnded(playerId: string): void {
    const q = this.queues.get(playerId);
    if (!q) return;
    q.ended = true;
    q.isActive = false;
    this.persist(playerId);
    this.emit("queue_changed", playerId, this.snapshot(playerId));
  }

  /** 整队无源:停止推进并上报。**不 markEnded、不删队列** —— 保留现场,
   *  等负缓存(45s TTL)过期后,下一次推进(用户操作 / 设备决策)自然重试。
   *  与「扫描枯竭」共用同一状态位 preProbe.exhausted,Web 端只需认一个布尔值。 */
  private reportAllUnplayable(playerId: string): void {
    getPreProbeScheduler().markAllUnplayable(playerId); // 内部经 onChange 广播 queue_changed
    this.persist(playerId);
  }

  /** 组队列的"结束"决策在成员全离线时应被抑制:那是 leader 离线导致的假 IDLE,
   *  队列要保留给看门狗做"悬挂 + 成员回归自动恢复"。在线判定跨 kind
   *  (dlna 可达或 sendspin 在线任一)。 */
  private shouldSuppressGroupEnd(id: string): boolean {
    if (!getGroupManager().get(id)) return false;
    return !hasOnlineMember(id);
  }

  /** 单曲循环「判死即原地重播」的护栏（2026-10-27，见 repeatDeadStrikes 注释）。
   *
   *  @returns 本次是否必须**换一首**（true = 不许再重播当前曲）。 */
  private repeatOneGuard(playerId: string, songId: string | undefined): boolean {
    if (!songId) return false;
    this.clearRepeatDeadIfHealthy(playerId, songId);
    if (!this.isSongUnplayable(songId)) return false; // 没被判死 ⇒ 正常重播，不动计数
    const n = this.bumpRepeatDeadStrike(songId);
    if (n < 2) return false; // 第 1 次：给一次重播机会（上游偶发截断会自愈）
    log.warn(
      `[QueueController][repeat-one] repeat-one-dead ev=repeat-one-dead song=${songId} consecutive=${n}`,
    );
    return true;
  }

  /** 被判死计数 +1 并回传累计值（playCurrent 的判跳路径与 repeatOneGuard 共用一个表）。 */
  private bumpRepeatDeadStrike(songId: string): number {
    const n = (this.repeatDeadStrikes.get(songId) ?? 0) + 1;
    this.repeatDeadStrikes.set(songId, n);
    return n;
  }

  private isSongUnplayable(songId: string): boolean {
    return getCachedPlayability(songId) === "unplayable";
  }

  /** 「成功播放 ≥30s」⇒ 这首其实是好歌，清掉连判死计数（避免偶发失败被累积成放逐）。
   *
   *  ⚠️ 附加条件「当前没被判死」不能省：30s 截断的坏歌**恰好也能播到 30s**
   *  （240 事故就是 30.0s），只按时长清零等于刚建好的防护当场自毁。 */
  private clearRepeatDeadIfHealthy(playerId: string, songId: string | undefined): void {
    if (!songId) return;
    if ((this.lastPos.get(playerId) ?? 0) < REPEAT_ONE_HEALTHY_PLAY_MS) return;
    if (this.isSongUnplayable(songId)) return;
    this.repeatDeadStrikes.delete(songId);
  }

  /** 单曲循环下「换掉当前这首」的落点：顺序取下一首（绕回队首）；
   *  单曲队列（length<=1）⇒ -1 = 无可跳。 */
  private nextDistinctIndex(q: QueueData): number {
    const n = q.items.length;
    if (n <= 1) return -1;
    const cur = q.currentIndex;
    if (cur < 0) return 0;
    return (cur + 1) % n;
  }

  /** **只读**预判「下一首」下标(S1 下一首预解码用;`pickNext` 的纯函数版)。
   *
   *  为什么不能直接复用 `pickNext`:`shuffleNextIndex` 会**推进** `q.shufflePos`
   *  (那是真实切歌的动作)。起播时顺手调一次会把洗牌游标多走一格 ⇒ 后面真正的
   *  自动切歌再调一次就**跳掉一首**,客户端镜像的 shuffleOrder 也对不上
   *  (既有用例「后续自动切歌沿服务端 shuffleOrder 走」直接失败)。
   *  这里只回答「按现状态接下来会放哪首」:
   *  - 洗牌序列已到尾 / 待重建(下一拍才会重建出新顺序)⇒ -1(不预取,宁可少预取
   *    也不预取错歌);
   *  - 单曲循环 ⇒ -1(下一首就是当前曲,没有预取意义)。
   *  @returns 下一首下标;-1 = 无可预取对象 */
  /** MA 预灌项：当前曲之后 N 首（order / all / shuffle 都支持，单曲循环不预灌）。
   *
   *  为什么洗牌也要做：用户默认就是 shuffle（240 现场 `group_queues.play_mode=shuffle`），
   *  只做 order 等于预灌从不生效。洗牌下标必须沿**已就绪的** `shuffleOrder` 取 ——
   *  序列未就绪（长度不一致 / shufflePos<0）时直接返回空，**绝不在预灌时惰性重建**：
   *  那会让「下一首」预告在用户没切歌时自己变（rebuildShuffle 是随机的）。
   *
   *  `all`（列表循环）绕回队首时按 songId 去重，避免把当前曲当垫底歌重复投一遍。
   *
   *  ⚠️ 必须过滤已判死(unplayable)的曲目：MA 会对每条预灌 URL 自己 ffprobe，
   *  判死曲恒 502，而 502 会打死 MA 的 sendspin playback task —— 见 push 内事故记录。
   *
   *  开关：`MF_MA_PRELOAD_N`，缺省 3；设 0 关闭（回滚用，与改动 2/3 同开同关）。
   */
  private preloadItemsFor(q: QueueData): QueueItem[] {
    if (!isMaBackend()) return [];
    const raw = process.env.MF_MA_PRELOAD_N;
    const n = raw === undefined ? 3 : Number(raw);
    if (!Number.isFinite(n) || n <= 0) return [];
    const want = Math.floor(n);
    const total = q.items.length;
    if (total === 0 || q.currentIndex < 0 || q.currentIndex >= total) return [];
    if (q.playMode === "one") return []; // 单曲循环没有「下一首」可预灌

    const out: QueueItem[] = [];
    const seen = new Set<string>([q.items[q.currentIndex]?.songId ?? ""]);
    const push = (it: QueueItem | undefined): void => {
      if (!it || out.length >= want) return;
      if (it.songId && seen.has(it.songId)) return;
      // 已判死(unplayable)的曲目**不得**进预灌列表(2026-12-12)。
      // 判死的正确时机是入队前：一旦预灌给 MA，MA 的 StreamFeeder 会拿这条 membuf
      // URL 自己 ffprobe，而 MF 的判死分支恒回 502 ⇒ MA 抛 InvalidDataError，把
      // sendspin 的 playback task 整个打死 ⇒ 正在播的曲末静音到 duration 结束。
      // 240 实测两次同型：Whiplash(aespa) 184s，下一首 3e827238 已判死，
      // 00:13:48 `Background task failed: playback`，pos155/184 起无声；
      // 23:55:02 同理(下一首 72043518)。跳过后面补位由循环条件继续取，不影响数量。
      if (it.songId && this.isSongUnplayable(it.songId)) return;
      if (it.songId) seen.add(it.songId);
      out.push(it);
    };

    if (q.playMode === "shuffle") {
      // 洗牌序列**不持久化**（group_queues 只有 items_json/current_index/play_mode），
      // 进程重启后 shuffleOrder 为空。这里就地惰性就绪 —— 与 shuffleNextIndex 的
      // `ensureShuffleReady` 同一条路径、同一语义（rebuildShuffle 把当前曲钉在序列头），
      // 只是把重建提前到起播这一刻；否则重启后到第一次真切歌之前预灌恒为空。
      this.ensureShuffleReady(q);
      const order = q.shuffleOrder || [];
      const pos = q.shufflePos ?? -1;
      if (q.shuffleLen !== total || order.length === 0 || order.length > total || pos < 0) return [];
      for (let k = pos + 1; k < order.length && out.length < want; k++) {
        push(q.items[order[k]]);
      }
      return out;
    }

    // order / all：线性往后取；all 到队尾绕回队首（已按 songId 去重）
    for (let k = 1; k <= total && out.length < want; k++) {
      const idx = q.currentIndex + k;
      if (idx >= total) {
        if (q.playMode !== "all") break;
        push(q.items[idx % total]);
      } else {
        push(q.items[idx]);
      }
    }
    return out;
  }

  /** MA 预灌场景下「设备已自己切歌」的对齐：把 currentIndex 挪到 MA 正在播的那首。
   *
   *  返回 true = 已对齐，调用方**不得再 cast**。为什么不能走原 track_changed 路径：
   *  那条路会 `pickNext` 再 `playCurrent`，在预灌场景下等于把 MA 已经在播的歌重新
   *  投一遍 —— 打断当前曲，而且 pickNext 会多跳一首（240 实测 16:02 的错位）。
   */
  private alignMaNativeTrack(id: string, q: QueueData, liveSongId?: string): boolean {
    // [2026-12-12 根因] `songId` 优先用调用方**刚读到**的那一个。
    //
    // `lastMediaSongId` 由 1s 一次的 poll 刷新，决策却落在两次 poll 之间 ⇒ 这一拍它
    // 常常还是**上一首**，`idx === q.currentIndex` ⇒ 直接 false ⇒ MF 又 cast 一次
    // （240 实测 15:46:16.838 组队列自切到 8a92bc34 后 6ms 仍 cast，pos 5 秒只走到
    //  1.53s = 流被重启）。观察窗里已经有实时读数，就必须用它。
    const songId = liveSongId || this.lastMediaSongId.get(id) || "";
    if (!songId) {
      log.debug(`[QueueController][align] ${id}: 无实时 songId（poll 还没刷到）→ 不对齐`);
      return false;
    }
    const idx = q.items.findIndex((it) => it.songId === songId);
    if (idx < 0) {
      // MF 队列里没有这首 → 走原逻辑
      log.debug(`[QueueController][align] ${id}: MA 播的 ${songId} 不在 MF 队列 → 不对齐`);
      return false;
    }
    if (idx === q.currentIndex) {
      // 没变化
      log.debug(`[QueueController][align] ${id}: MA 仍在当前曲 ${songId}(idx=${idx}) → 不对齐`);
      return false;
    }
    const expect = this.peekNext(q);              // 只读预判，不推进洗牌序列
    // [A 2026-12-12] 「正常前进」不能只认「恰好等于下一首」。
    //
    // MA 会自己跳过**它判死的曲目**一路往前，落点必然比 MF 的 expect 更远；而 MF 的
    // 判死缓存与 MA 是两套（MA 靠 502 标 available=False，MF 靠源码探测/负缓存），
    // 两边进度天然可能错开。只认精确相等就把「MA 跳过死曲」误判成「非正常前进」，
    // 于是 MF 又独立跳一遍同样的死曲，最后**重投** MA 已经在播的那首。
    //
    // 240 实测 00:58:53（SWIM 开头播两遍）：上一首曲末，MA 连跳 6 首死曲自切到
    // idx=3119 并已起流（pos=0.62）；MF 的 expect 是 3113 ⇒ 对账失败 ⇒ MF 又跳那
    // 6 首 ⇒ cast 3119 ⇒ MA 二次 requested playback（间隔 1.7s）⇒ 开头重复，
    // 并把设备 WS 打成 1006。
    //
    // 放宽判据只在「被跨过的区间全是本机已判死曲目」时成立 ⇒ 用户手动跳到后面的
    // 好歌（区间里存在可播曲）仍然走原逻辑，用户意图不会被这条吞掉。
    let why = "";
    if (idx !== expect) {
      const span = this.nativeSkipSpan(q, expect, idx);
      if (!span) return false;
      // 只报「播放序列里实跳了几首」。洗牌模式下 `idx - expect` 是队列下标差，与播放
      // 顺序无关：240 实测曾打成「跨过 1183 首 / 1596 首」，实际只跳了 2 / 3 首
      // （判据本身按 shuffleOrder 取区间是对的，错的只是这个数），排查时极易被带偏成
      // 「跨了半个队列」的假 bug。两个数一起给，反查时能立刻看出是哪种错位。
      why = `（跳过 ${span.length} 首已判死曲，队列下标 ${expect}→${idx}）`;
    }
    this.applyNativeAlign(id, q, idx, songId, why);
    return true;
  }

  /** `advance` 的 MA 自切观察窗：MA 已经自己前进就采纳，不让 MF 再 cast 一次。
   *
   *  三重判据，全部成立才采纳：
   *    1. MF 确实还有下一首（`peekNext ≥ 0`）—— 否则 MA 不可能自切，别白等；
   *    2. 窗口内 MA 报的 `mediaSongId` 变了（= 它真的动了，而不是卡在旧曲）；
   *    3. 变了之后 `alignMaNativeTrack` 认这个位置（含「跨过已判死曲」的放宽判据）。
   *  失败（超时 / 没动 / 位置不认）一律返回 false，调用方照旧走原逻辑重投 ——
   *  这条路径只做「少投一次」，绝不做「该投不投」。
   *
   *  `advance` 与「同曲 `track_changed`」都走这条（调用方已按条件派进来）：
   *  240 实测 2026-12-12 15:13:53 组队列曲末上报 `PLAYING→PLAYING pos=0 dur=268`
   *  （**同一首**《樱花树下》）也落进 `track_changed`，而 MA 那一侧此刻常常已经自己
   *  前进、只是这一拍 `elapsed_time/current_item` 还是旧值 —— 与 `advance` 完全同源。
   *  判据 2 的「同曲」护栏（`before === curSongId`）把这种读数滞后与本场景绑定，
   *  设备真的换到别的曲目时 `before !== curSongId` ⇒ 立刻 return false 走原逻辑。
   */
  private async adoptMaSelfAdvance(id: string, q: QueueData): Promise<boolean> {
    if (MA_SELF_ADVANCE_WAIT_MS <= 0) return false;
    const curSongId = q.currentIndex >= 0 ? q.items[q.currentIndex]?.songId ?? "" : "";
    if (!curSongId) return false;
    // [2026-12-12 根因 v2] 旧实现有两个前置短路，任一命中就**根本没去读 MA**：
    //   ① `before !== curSongId` —— 用 1s 前的 `lastMediaSongId` 当「MA 现在在哪」；
    //   ② `expect < 0` —— 洗牌序列这一拍拿不到下一首就放弃。
    // 240 实测 15:46:16.832（组队列自然切歌）两条都命中过：evaluate 判 track_changed
    // 后 **6ms** 就 cast 了新曲 8a92bc34，而 MA 那一侧其实已经自己起流（pos=0.97）——
    // 重投把刚起的流打回 0（5 秒后 pos 只到 1.53s）。听感就是「自动切下一首时重投」。
    //
    // 现在改成：**先无条件读一次 MA 的实时位置**（MA 后端的 pollState 是 fresh read），
    //   · MA 已经在别的曲上 → 直接尝试对齐（不再问 `lastMediaSongId`）；
    //   · MA 还在当前曲    → 才进观察窗等它动（此时才需要 `expect ≥ 0`）。
    // 仍然「只少投一次，绝不少投该投的」：对齐本身还要过 `alignMaNativeTrack` 的
    // 「前进且合法」判据（含跨过已判死曲的放宽区间），不认就照旧 cast。
    const expect = this.peekNext(q);
    const start = Date.now();
    const deadline = start + MA_SELF_ADVANCE_WAIT_MS;
    let waited = false;
    do {
      let st: PlayerState | undefined;
      try {
        st = await this.players.get(id)?.pollState?.();
      } catch {
        st = undefined;
      }
      const now = st?.mediaSongId || this.lastMediaSongId.get(id) || "";
      if (!now) {
        log.debug(`[QueueController][advance] ${id}: 读不到 MA 当前曲 → 不等待，照常走原逻辑`);
        return false;
      }
      this.lastMediaSongId.set(id, now);
      if (now !== curSongId) {
        if (this.alignMaNativeTrack(id, q, now)) {
          log.info(
            `[QueueController][advance] ${id}: MA 已自切(${Date.now() - start}ms 内)→ 只同步不重投`,
          );
          return true;
        }
        // 读到新曲但对账不认（用户跳到别处 / 跨过了可播曲）→ 立即交回原逻辑。
        return false;
      }
      if (expect < 0) {
        log.debug(`[QueueController][advance] ${id}: MA 仍在当前曲且无下一首预判 → 不等待`);
        return false;
      }
      waited = true;
      await new Promise((r) => setTimeout(r, MA_SELF_ADVANCE_POLL_MS));
    } while (Date.now() < deadline);
    if (waited) {
      log.debug(
        `[QueueController][advance] ${id}: 观察窗 ${MA_SELF_ADVANCE_WAIT_MS}ms 内 MA 未动 → 照常走原逻辑`,
      );
    }
    return false;
  }

  /** [A 2026-12-12] MA 自切跨过若干曲目时，返回**被跨过的曲目下标**；不该认则 null。
   *
   *  三重判据，全部成立才认：
   *   1. 必须往前（idx > expect）—— 往回/乱跳交回原逻辑；
   *   2. 区间内每一首都必须**在本机被判死** —— 只要有一首可播，
   *      就说明这不是「跳过错过的死源」，而是用户跳转或两边数据错位；
   *   3. 洗牌模式按 `shuffleOrder` 的**序列位置**取区间（队列下标顺序 ≠ 播放顺序）。
   *
   *  之所以返回数组而不是布尔：调用方的日志要报「实跳几首」，而这个数**只能**由
   *  区间长度给（洗牌下 `idx - expect` 与播放顺序无关，实测差 3 个数量级）。
   */
  private nativeSkipSpan(q: QueueData, expect: number, idx: number): number[] | null {
    if (expect < 0 || idx <= expect) return null;
    const between: number[] = [];
    if (q.playMode === "shuffle") {
      const order = q.shuffleOrder || [];
      // 序列与队列不同步 ⇒ 播放顺序不可信，一律不认（与 peekNext 的重建判据同口径）。
      if (q.shuffleLen !== q.items.length || order.length === 0 || order.length > q.items.length) return null;
      const from = order.indexOf(expect);
      const to = order.indexOf(idx);
      if (from < 0 || to <= from) return null;
      for (let k = from; k < to; k++) between.push(order[k] ?? -1);
    } else {
      for (let k = expect; k < idx; k++) between.push(k);
    }
    if (between.length === 0) return null;
    const allDead = between.every((i) => {
      const sid = q.items[i]?.songId;
      return !!sid && this.isSongUnplayable(sid);
    });
    return allDead ? between : null;
  }

  /** [B 2026-12-12] 该不该采纳「MA 已在播」的位置：返回要采纳的 idx，-1 = 不采纳。
   *
   *  为什么与 A 并存：A 在 track_changed 阶段按「区间内全判死」对账，依赖 MF 的判死
   *  缓存与 MA 同步；缓存滞后或 lastMediaSongId 尚未刷新时 A 会 false，但 MA 其实
   *  已经在新曲上起播了。此时再 cast 就是开头播两遍。
   *
   *  三重护栏：
   *   1. 只对 source=auto-advance 的调用方生效（由调用方判，方法本身不含 source）；
   *   2. pos ≤ NATIVE_ADOPT_MAX_POS_MS（刚起播）；取 deviceId/playerId 两种键的
   *      较大值 —— 取小值会把「真在播中段」误判成刚起播；
   *   3. MA 落在更靠后 ⇒ 还要求「MF 认为该投的那首在本机也判死」，否则可能是把
   *      好歌静默跳过，宁可重投也不替用户做决定。
   */
  private nativeAdoptIndex(deviceId: string, q: QueueData): number {
    const maSongId = this.lastMediaSongId.get(deviceId) ?? "";
    const curIdx = q.currentIndex;
    if (!maSongId || curIdx < 0) return -1;
    const maIdx = q.items.findIndex((it, i) => i >= curIdx && it.songId === maSongId);
    if (maIdx < 0) return -1;
    const playerId = this.players.get(deviceId)?.playerId;
    const maPos = Math.max(
      this.lastPos.get(deviceId) ?? 0,
      playerId ? (this.lastPos.get(playerId) ?? 0) : 0,
    );
    if (maPos > NATIVE_ADOPT_MAX_POS_MS) return -1;
    if (maIdx === curIdx) return maIdx;
    return this.isSongUnplayable(q.items[curIdx]?.songId ?? "") ? maIdx : -1;
  }

  /** MA 已自切到 idx（含「已在播、不重投」）时统一落账：同步游标/洗牌游标/时长注入，
   *  释放上一首的内存流，补灌尾部，**不 cast**。
   *
   *  被两个入口共用：
   *   - `alignMaNativeTrack`（track_changed 对账通过）
   *   - `playCurrentInner` 的 B 兜底（A 判据漏判、但 MA 确实已在播）
   */
  private applyNativeAlign(
    id: string,
    q: QueueData,
    idx: number,
    songId: string,
    why: string,
  ): void {
    log.info(
      `[QueueController][track_changed] ${id}: MA 已自切到 idx=${idx}(${songId})，只同步不重投${why}`,
    );
    this.clearDisplayHold(id, true);
    this.flushStudyProgress(id);
    // 洗牌模式下 shufflePos 是「序列游标」，不跟着挪就会与 currentIndex 脱节：
    // 下一次 peekNext 会返回刚播过的那首（预判/预灌全错），所以按序列位置对齐。
    if (q.playMode === "shuffle") {
      const order = q.shuffleOrder || [];
      const at = order.indexOf(idx);
      if (at >= 0) q.shufflePos = at;
    }
    const prevSongId = q.currentIndex >= 0 ? q.items[q.currentIndex]?.songId : undefined;
    q.currentIndex = idx;
    q.ended = false;
    // [A5 2026-12-11] 上一首已确定离播 ⇒ 立即标记其 membuf 条目到期(15s 宽限后由清扫
    // 删除)，不必等 120s 空闲回收。宽限是为了避开上一首 ffmpeg 读尾巴时的 403 断流。
    if (prevSongId && prevSongId !== songId) releaseSongMemStreams(prevSongId);
    // [P0 2026-12-11] 自切后必须**重注入本曲时长**：tracker.expectedDuration 此刻还留着
    // **上一首**的值，曲末外推拿它做判定 ⇒ 新曲播到旧曲时长就被判 advance。240 实测：
    // 「位置外推 284s ≥ 时长 276s」→ 提前 8s 判结束 → 重投回源 → 用户听到曲中静音几秒。
    // 与 playCurrent / transport("play") 走同一条注入路径（flowOwned、currentIndex<0
    // 两种例外都在 primeExpectedDuration 内部处理）。
    const alignPlayerId = this.players.get(id)?.playerId;
    if (alignPlayerId) this.primeExpectedDuration(alignPlayerId, id, q.items[idx]);
    this.persist(id);
    this.emit("queue_changed", id, this.snapshot(id));
    this.schedulePreProbe(id);
    this.schedulePrefetch(id);
    // 滚动补灌：MA 自切吃掉一首垫底，这里按新的 currentIndex 补满尾部。
    // 不 cast、不碰当前曲（协议侧只发 REPLACE_NEXT）；失败一律吞掉。
    const refill = this.preloadItemsFor(q);
    if (refill.length > 0) {
      void Promise.resolve(this.players.get(id)?.preload?.(refill, getEffectiveBaseUrl())).catch(
        () => {},
      );
      log.debug(`[QueueController][preload] ${id}: 自切后补灌 ${refill.length} 首`);
    }
  }

  /**
   * 起播后对账（2026-12-22 240 全屋错位）：cast 返回后读一次 MA 实际 `mediaSongId`。
   * 只有「MA 已经前移到队列更后面的曲目（预灌项或洗牌序列后续）」才采纳；
   * 读到 cast 之前的旧曲（MA 还没应用新命令）或更靠前的曲目一律不采纳，避免误判。
   */
  private async reconcileMaAfterCast(
    id: string,
    q: QueueData,
    requestedSongId: string,
    preCastMaSongId: string,
    preloadIds: Set<string>,
  ): Promise<{ adoptedIndex: number; actualSongId: string } | null> {
    if (!isMaBackend()) return null;
    const player = this.players.get(id);
    if (!player || typeof player.pollState !== "function") return null;
    let st: PlayerState | null = null;
    try {
      st = await withTimeout(
        player.pollState(),
        1_200,
        `${id} post-cast pollState`,
        () => null as PlayerState | null,
      );
    } catch {
      return null;
    }
    const actual = st?.mediaSongId || "";
    if (!actual || actual === requestedSongId) return null;
    // 读到的仍是 cast 之前那首（MA 尚未应用新命令）⇒ 不是前移，不能采纳。
    if (preCastMaSongId && actual === preCastMaSongId) return null;
    const idx = q.items.findIndex((it) => it.songId === actual);
    if (idx < 0 || idx === q.currentIndex) return null;
    let forward = preloadIds.has(actual);
    if (!forward) {
      if (q.playMode === "shuffle" && q.shuffleOrder?.length) {
        const curPos = q.shuffleOrder.indexOf(q.currentIndex);
        const actPos = q.shuffleOrder.indexOf(idx);
        forward = curPos >= 0 && actPos > curPos;
      } else {
        forward = idx > q.currentIndex;
      }
    }
    if (!forward) return null;
    this.applyNativeAlign(id, q, idx, actual, "（起播后 MA 实际已前移，采纳实际位置）");
    return { adoptedIndex: idx, actualSongId: actual };
  }

  private peekNext(q: QueueData): number {
    const n = q.items.length;
    if (n === 0 || q.currentIndex < 0) return -1;
    if (q.playMode === "one") return -1;
    if (q.playMode === "shuffle") {
      const order = q.shuffleOrder || [];
      const pos = q.shufflePos ?? -2;
      // 与 shuffleNextIndex 的「重建」判据同一口径:序列与队列不同步 / 走到尾 ⇒ 这一轮
      // 的下首取决于重建结果(随机),预判不可靠 ⇒ 放弃预取。
      if (q.shuffleLen !== n || order.length === 0 || order.length > n || pos + 1 >= order.length) return -1;
      return order[pos + 1] ?? -1;
    }
    if (q.currentIndex + 1 < n) return q.currentIndex + 1;
    return q.playMode === "all" ? 0 : -1;
  }

  private pickNext(q: QueueData, nativeGapless: boolean): number {
    const n = q.items.length;
    if (n === 0) return -1;
    if (q.playMode === "one") return q.currentIndex;
    if (q.playMode === "shuffle") return this.shuffleNextIndex(q);
    if (q.playMode === "all") {
      if (q.currentIndex + 1 < n) return q.currentIndex + 1;
      return 0;
    }
    // order
    if (q.currentIndex + 1 < n) return q.currentIndex + 1;
    return -1;
  }

  /** 重建洗牌序列:队列 index 打乱(一轮内不重复)。
   *  keepCurrent:当前曲保留在序列头部——随机起播/跳播/队列增删后"上一首"
   *  仍能沿序列回退(旧实现把当前曲排除出序列且 pos=-1,导致随机起播曲成为
   *  "序列外"孤曲,自动切歌后 prev 要求 pos>0 而切不回去)。
   *
   *  阶段 5:随机播放统一走 smartShuffleApi().buildOrder(按用户 play_history 分层
   *  约束洗牌)。仅当队列有「歌单来源 + 归属用户」时能用该上下文调算法;无来源
   *  (单曲点播/测试直设队列)或插件停用/异常时回退原 Fisher-Yates,语义完全不变。 */
  private rebuildShuffle(q: QueueData, opts?: { keepCurrent?: boolean }): void {
    const n = q.items.length;
    const idxs: number[] = [];
    for (let i = 0; i < n; i++) {
      if (opts?.keepCurrent && i === q.currentIndex) {
        idxs.unshift(i); // 当前曲固定在序列头
      } else {
        idxs.push(i);
      }
    }
    // 优先智能随机(有歌单上下文 + 归属用户时);返回合法序列则采用。
    if (this.trySmartShuffleOrder(q, idxs, opts)) return;
    // 回退:Fisher-Yates。keepCurrent 保留头部锚点(只洗 1..n-1);
    // 非锚点(整队新起播随机)全量洗牌,head 也参与随机。
    if (opts?.keepCurrent) {
      for (let i = 1; i < idxs.length; i++) {
        const j = 1 + Math.floor(Math.random() * i);
        [idxs[i], idxs[j]] = [idxs[j], idxs[i]];
      }
    } else {
      for (let i = idxs.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [idxs[i], idxs[j]] = [idxs[j], idxs[i]];
      }
    }
    q.shuffleOrder = idxs;
    q.shufflePos = opts?.keepCurrent && q.currentIndex >= 0 ? 0 : -1; // 当前曲在新序列头
    q.shuffleLen = n;
  }

  /** 尝试用智能随机门面重排 idxs(按 entryKey 稳定映射)。成功并写回 q 返回 true;
   *  无歌单上下文/无归属用户/插件停用/返回非法序列均返回 false(由调用方回退)。 */
  private trySmartShuffleOrder(q: QueueData, idxs: number[], opts?: { keepCurrent?: boolean }): boolean {
    try {
      const ctx = String(q.contentContext || "");
      if (!ctx.startsWith("playlist:")) return false;
      const playlistId = ctx.slice("playlist:".length);
      const userId = String(q.ownerUserId || "");
      if (!playlistId || !userId) return false;
      // 学习歌单(kind='study')不套歌单智能随机策略:回退普通随机。
      const kindRow = sqlite.prepare("SELECT kind FROM playlists WHERE id = ? OR plugin_logical_id = ? LIMIT 1").get(playlistId, playlistId) as any;
      if (kindRow?.kind === "study") return false;
      // entryKey:item 自带优先(重复曲目区分),否则 songId + 位置兜底。
      const keyFor = (idx: number) => {
        const it = q.items[idx] as any;
        return typeof it?.entryKey === "string" && it.entryKey
          ? it.entryKey
          : `q:${it?.songId || "x"}#${idx}`;
      };
      // artistId 优先从条目取;旧队列/精简条目缺失时按 songId 批量回查 songs.artist_id。
      const artistIdBySong = new Map<string, string>();
      const missingIds = new Set<string>();
      for (const idx of idxs) {
        const it = q.items[idx] as any;
        if (it?.songId && !it?.artistId) missingIds.add(String(it.songId));
      }
      if (missingIds.size > 0) {
        try {
          const arr = Array.from(missingIds);
          const rows = sqlite
            .prepare(`SELECT id, artist_id FROM songs WHERE id IN (${arr.map(() => "?").join(",")})`)
            .all(...arr) as Array<{ id: string; artist_id: string | null }>;
          for (const r of rows) if (r.artist_id) artistIdBySong.set(String(r.id), String(r.artist_id));
        } catch { /* 回查失败回退 artist 名 */ }
      }
      const items = idxs.map((idx) => {
        const it = q.items[idx] as any;
        return {
          entryKey: keyFor(idx),
          songId: it?.songId,
          artist: it?.artist,
          artistId: it?.artistId || artistIdBySong.get(String(it?.songId ?? "")) || undefined,
        };
      });
      const keepAnchor = !!opts?.keepCurrent && q.currentIndex >= 0;
      const result = smartShuffleApi().buildOrder({
        userId,
        playlistId,
        items,
        mode: keepAnchor ? "anchor" : "shuffle",
        anchorEntryKey: keepAnchor ? keyFor(q.currentIndex) : undefined,
      });
      if (!result || !Array.isArray(result.order) || result.order.length === 0 || result.order.length > items.length) return false;
      // entryKey → 原 index 映射(重复曲目按各自 key 精确区分)。
      const idxByKey = new Map<string, number>();
      for (const idx of idxs) idxByKey.set(keyFor(idx), idx);
      const ordered = result.order.map((k) => idxByKey.get(String(k)));
      if (ordered.some((v) => v === undefined)) return false;
      const used = new Set<number>();
      for (const v of ordered) { if (used.has(v!)) return false; used.add(v!); }
      q.shuffleOrder = ordered as number[];
      q.shufflePos = keepAnchor ? 0 : -1; // 锚点/起播曲钉在序列头
      q.shuffleLen = q.items.length;
      return true;
    } catch {
      return false; // 算法异常一律回退普通随机,不阻塞播放
    }
  }

  /** 条目的稳定身份:自带 entryKey 优先,否则 songId+位置兜底。
   *  与 trySmartShuffleOrder 的 keyFor 同口径(重复曲目按各自 key 精确区分)。 */
  private entryKeyOf(it: QueueItem | undefined, idx: number): string {
    const k = (it as any)?.entryKey;
    return typeof k === "string" && k ? k : `q:${it?.songId || "x"}#${idx}`;
  }

  /** 为整组 items 生成稳定身份序列(阶段 5 增量维护)。
   *  与 entryKeyOf 同口径,但缺省 key 用「同 songId 第 n 次出现」而非数组下标 ——
   *  这样拖拽/增删后同一条目的 key 不随位置漂移,可用于增量重映射。 */
  private keysFor(items: QueueItem[]): string[] {
    const seen = new Map<string, number>();
    return items.map((it) => {
      const explicit = (it as any)?.entryKey;
      if (typeof explicit === "string" && explicit) return explicit;
      const base = `q:${it?.songId || "x"}`;
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      return `${base}#${n}`;
    });
  }

  /** 条目稳定 entryKey 协议(阶段 0 / line 429):服务端为队列条目生成并随 items_json
   *  持久化;已有唯一 entryKey 保留(插件生成的 `${songId}#${i}` 等),缺省/重复的按
   *  「同 songId 第 n 次出现」补齐并保证队列内唯一。返回是否新分配了 key。 */
  private ensureEntryKeys(items: QueueItem[]): boolean {
    const used = new Set<string>();
    let changed = false;
    // 第一遍:保留唯一且非空的显式 entryKey;重复/空的先清掉待重新分配。
    for (const it of items) {
      const k = (it as any)?.entryKey;
      if (typeof k === "string" && k && !used.has(k)) { used.add(k); continue; }
      if (k !== undefined) (it as any).entryKey = undefined;
    }
    // 第二遍:缺省的按「同 songId 第 n 次出现」补齐,跳过已占用 key。
    for (const it of items) {
      const k = (it as any)?.entryKey;
      if (typeof k === "string" && k) continue;
      const base = `q:${it?.songId || "x"}`;
      let n = 0, key = "";
      do { key = `${base}#${n}`; n++; } while (used.has(key));
      used.add(key);
      (it as any).entryKey = key;
      changed = true;
    }
    return changed;
  }

  /** 记录起播项 entryKey(整队替换时调用)。 */
  private noteStartEntry(playerId: string, q: QueueData): void {
    const key = this.entryKeyOf(q.items[q.currentIndex], q.currentIndex);
    this.startEntryKey.set(stripPlayerPrefix(playerId), key);
  }

  /** 队列增删(长度变化)后序列失效 → 惰性重建(保留当前曲)。 */
  private ensureShuffleReady(q: QueueData): void {
    if (q.shuffleLen !== q.items.length) this.rebuildShuffle(q, { keepCurrent: true });
  }

  /**
   * 触发预探测前的洗牌序就绪(2026-09-11 修复)。
   *
   * `peekUpcomingPositions` 的 shuffle 分支依赖 `shuffleOrder`,而它此前**只在
   * 「真的推进」(shuffleNextIndex)时才惰性重建**。于是那些「改队列/改模式后立即
   * 触发预探测」的路径(enqueue / setPlayMode / removeAt)会拿着空或过期的序列去扫
   * → shuffle 模式下 lookahead 静默扫 0 个位置。
   *
   * 实测(同一台设备、同为 shuffle):`queue/play`(playFrom→setQueue 已物化序列)
   * 扫 4 个位置;`queue/enqueue`(从不物化)扫 0 个。修复即把既有的惰性重建提前到
   * 被预探测看见的时刻 —— 不引入新的洗牌语义,重建结果与 shuffleNextIndex 一致。
   */
  private ensureShuffleForLookahead(q: QueueData): void {
    if (q.playMode === "shuffle") this.ensureShuffleReady(q);
  }

  /** 洗牌序下一首:沿序列前进,播完一轮自动重洗;无可播返回 -1。 */
  private shuffleNextIndex(q: QueueData): number {
    this.ensureShuffleReady(q);
    const order = q.shuffleOrder || [];
    if ((q.shufflePos ?? -2) + 1 >= order.length) {
      this.rebuildShuffle(q, { keepCurrent: true });
      if (!q.shuffleOrder || q.shuffleOrder.length === 0) return -1;
      // 重建后当前曲在序列头(pos=0):下一首取第 2 位(避开当前曲);仅 1 首则重播当前。
      q.shufflePos = 0;
      if (q.shuffleOrder.length > 1) q.shufflePos++;
      return q.shuffleOrder![q.shufflePos!];
    }
    q.shufflePos = (q.shufflePos ?? -1) + 1;
    return q.shuffleOrder![q.shufflePos!];
  }

  /**
   * 冷启动预热(2026-11-10):把「这首歌能不能播、走哪一行」的裁决提前到流转/起播的
   * **准备阶段**,与建会话、整曲预取、成员路由重算并行跑。
   *
   * 实测依据(240 真机打点,2026-11-10 群组→AirPlay):HTTP 关键路径上冷判决
   * (`judgePlayable → resolvePlayableRow`)独占 **1521ms**(WebDAV 24MB FLAC 的
   * 本行探测 + 优选换行),而这段时间之后才轮到只花 474ms 的建会话 —— 两者本无因果,
   * 纯属串行。预热即把这段裁决挪到前排并行,判官随后**零等待**命中结论。
   *
   * 边界(**只预热,不改判定口径**):
   *   - 内部跑的就是判官同一段代码(decidePlayable),结论原样复用,不新增任何判死条件;
   *   - 单飞去重:同一首的并发调用共享同一份探测,不加大源站压力;
   *   - 结论 15s 内有效(与 resolvedRowHints 同档),过期即重新裁决;
   *   - fire-and-forget:绝不抛出、绝不阻塞调用方。
   */
  warmPlayability(songId: string): void {
    if (!songId) return;
    try {
      if (this.warmInflight.has(songId)) return;
      const prev = this.warmVerdicts.get(songId);
      if (prev && Date.now() - prev.at < WARM_VERDICT_TTL_MS) return;
      const p = this.decidePlayable({ songId } as QueueItem)
        .then((r) => {
          this.warmVerdicts.set(songId, { ...r, at: Date.now() });
          this.pruneWarmVerdicts();
        })
        .catch(() => { /* 预热失败:静默回到「不预热」的老行为 */ })
        .finally(() => { this.warmInflight.delete(songId); });
      this.warmInflight.set(songId, p);
    } catch { /* 预热绝不能影响调用方 */ }
  }

  /** 预热结论表按写入顺序淘汰(只留最近的 WARM_VERDICT_MAX 条)。 */
  private pruneWarmVerdicts(): void {
    while (this.warmVerdicts.size > WARM_VERDICT_MAX) {
      const oldest = this.warmVerdicts.keys().next().value;
      if (oldest === undefined) return;
      this.warmVerdicts.delete(oldest);
    }
  }

  /** 取「本次起播」可用的预热结论(过期即弃)。 */
  private takeWarmVerdict(songId: string): { verdict: "skip" | "play"; rowId?: string; uncertain?: boolean } | null {
    const w = this.warmVerdicts.get(songId);
    if (!w) return null;
    if (Date.now() - w.at >= WARM_VERDICT_TTL_MS) {
      this.warmVerdicts.delete(songId);
      return null;
    }
    return { verdict: w.verdict, rowId: w.rowId, ...(w.uncertain ? { uncertain: true } : {}) };
  }

  /**
   * 判断某首是否应**跳过**。只有「明确的、未过期的不可播判定」才允许跳 ——
   * 无记录 / 已过期 / 网络异常一律视为未知 → 照常播放。
   *
   * **绝不把「不知道」当成「死的」** —— 这是 2026-09-11 拆除永久拉黑时定下的边界。
   */
  private async judgePlayable(item: QueueItem, deviceId?: string): Promise<"skip" | "play"> {
    this.judgeUncertain.delete(item.songId);
    // 0) 预热结论(流转/起播准备阶段已并行算好)⇒ 零等待。
    //    裁决行照旧透传给 player(preferRowId),避免把 resolve 成本转移到出流侧。
    //    ★ 在途也要等(2026-11-10 实测):只认「已完成」的话,判官会自己再跑一份
    //      同样的探测(两路并行),关键路径上一点没省 —— 240 出网实测只省 411ms。
    //      这里改成等同一份在途探测收敛,判官与预热**共用一次**裁决(单飞)。
    //      但**只等 WARM_JUDGE_WAIT_MS**:判官在流转路径上就是 cast 之前的第一步,
    //      没有任何可重叠的工作,无限等等于把 1.2s 原样留在关键路径(实测 1789ms)。
    //      预算用尽 ⇒ 按「未知即放行」先起播(与宽容尾巴同语义),后台复核继续跑。
    //      等待上界由 playCurrent 外层 withTimeout 兜住,不会新增无兜底的 await。
    const warmInflight = this.warmInflight.get(item.songId);
    if (warmInflight) {
      let settled = false;
      await Promise.race([
        warmInflight.then(
          () => { settled = true; },
          () => { settled = true; /* 预热内部已兜异常,按「已结束」继续 */ },
        ),
        new Promise<void>((resolve) => { setTimeout(resolve, WARM_JUDGE_WAIT_MS).unref?.(); }),
      ]);
      if (!settled) {
        log.info(
          `[QueueController][judge] ${item.songId}: 预热 ${WARM_JUDGE_WAIT_MS}ms 内未收敛 ⇒ 先放行(后台复核继续)`,
        );
        this.judgeUncertain.add(item.songId);
        return "play";
      }
    }
    const warm = this.takeWarmVerdict(item.songId);
    if (warm) {
      if (warm.verdict === "play" && warm.rowId && deviceId) {
        this.resolvedRowHints.set(deviceId, { songId: item.songId, rowId: warm.rowId, at: Date.now() });
      }
      if (warm.verdict === "play" && warm.uncertain) this.judgeUncertain.add(item.songId);
      log.debug(`[QueueController][judge] ${item.songId}: 命中预热结论(${warm.verdict})`);
      return warm.verdict;
    }
    const r = await this.decidePlayable(item, deviceId);
    if (r.verdict === "play" && r.rowId && deviceId) {
      this.resolvedRowHints.set(deviceId, { songId: item.songId, rowId: r.rowId, at: Date.now() });
    }
    if (r.verdict === "play" && r.uncertain) this.judgeUncertain.add(item.songId);
    return r.verdict;
  }

  /** 可播性裁决的唯一实现(判官与预热共用,口径只此一份)。返回判官结论 +
   *  裁决出的可播行(供调用方写成 resolvedRowHints)。 */
  private async decidePlayable(item: QueueItem, deviceId?: string): Promise<{ verdict: "skip" | "play"; rowId?: string; uncertain?: boolean }> {
    // 1) 缓存判定(预探测的成果)→ 零成本。热路径上多数歌在这里就返回了。
    //    正缓存(1 小时 TTL)不盲信:扫描时活、播时死是常态(直链下架),在线直链
    //    做一次短超时复核 —— 与预探测扫描共用 recheckOnlineDirect(同一把尺子)。
    const cached = getCachedPlayability(item.songId);
    if (cached === "unplayable") return { verdict: "skip" };
    if (cached === "playable") {
      let songRow: any = null;
      try {
        songRow = db.select().from(songs).where(eq(songs.id, item.songId)).get();
      } catch { /* 读库异常按原判放行 */ }
      const { recheckOnlineDirect, evictStreamFallbackCache, ensurePlayableStream } =
        await import("../source/online/streamFallback.js");
      const rc = await recheckOnlineDirect(songRow, 2500);
      if (rc !== "gone") return { verdict: "play", rowId: songRow?.id };
      // 直链明确已死:逐出正缓存,找兄弟/远程替代;无替代 → skip。
      // 这是知识(404 照妖镜),不是"未知" —— 不违"不把不知道当成死的"边界。
      evictStreamFallbackCache(item.songId);
      try {
        if (await ensurePlayableStream(songRow ?? { id: item.songId }, 8000)) return { verdict: "play" };
      } catch { /* 落到跳过 */ }
      log.info(`[QueueController][judge] ${item.songId}: 直链已死且无替代,跳过`);
      return { verdict: "skip" };
    }

    let songRow: any;
    try {
      songRow = db.select().from(songs).where(eq(songs.id, item.songId)).get();
    } catch {
      return { verdict: "play", uncertain: true };
    }
    if (!songRow) return { verdict: "play", uncertain: true };

    // 2) 统一裁决(与 /rest/stream 同口径,见 source/resolveAudio):
    //    快缓存 → 优选换行(含验证) → 本行探测 → 本行复核。
    //    definitive(本地文件确死)直接判 skip;未知走宽容尾巴(旧语义不变)。
    const { resolvePlayableRow } = await import("../source/resolveAudio.js");
    // ---- 第六闸:起播前完整性预检(2026-10-28 240 事故) ----
    // 事故:预取 lookahead=1 只覆盖「下一首」,而 auto-advance 连跳两首死歌后落到的那首
    // **首次不在预取窗口** ⇒ 负缓存 unknown ⇒ 直接播 ⇒ 用户听到 60s 试听片段;要等
    // 18:29:06 主进程自己的预取跑完才判死。这一闸补的就是「落点歌首次起播前先判一次」。
    if ((await this.precheckIntegrity(item.songId, songRow, deviceId)) === "skip") {
      log.info(`[QueueController][judge] ${item.songId}: 起播前完整性预检判死,跳过`);
      return { verdict: "skip" };
    }
    const r = await resolvePlayableRow(item.songId);
    if (r.row) return { verdict: "play", rowId: r.row.id };
    if (r.definitive) {
      log.info(`[QueueController][judge] ${item.songId}: 确定无源(${r.reason}),跳过`);
      return { verdict: "skip" };
    }
    log.info(`[QueueController][judge] ${item.songId}: 无可播行(${r.reason}),进宽容尾巴`);
    // 返回 null 时再确认是「没有源」还是「网络抖动」—— 抖动不跳,照常试播。
    if (getCachedPlayability(item.songId) === "unplayable") return { verdict: "skip" };
    return { verdict: "play", uncertain: true };
  }

  /** 起播前完整性预检(第六闸,2026-10-28):负缓存 unknown 的**网络源**在起播前先触发
   *  一次预取,**有界等**它的判官结论 —— 判死 ⇒ skip。
   *
   *  四条触发条件缺一不可(保守,绝不误杀):
   *    ① 负缓存 unknown —— 已有结论的不重复劳动(正/负都由别处负责);
   *    ② 网络源(`type==="web"` 或 `path` 以 `web:` 开头)—— 本地文件不存在试听片段;
   *    ③ 曲库 `duration > 0` —— **无基准不杀**,与判官自身同一条原则;
   *    ④ 判官永久开启不可关闭（不再检查总开关）。
   *
   *  等待上界 `precheckWaitMs`(默认 3000ms,`0` = 关闸),**严格小于** playCurrent 外层
   *  `withTimeout(...,25_000,...)`;超时 / 预取异常 / 仍判定不出 ⇒ 一律返回 "play"。
   *  2026-10-21 240 事故就是 playCurrent 被一次 await 永久占用(HiVi 卡在《亲爱的你啊》),
   *  所以这里复用 withTimeout:超时必然继续,且不新增任何无兜底的 await。 */
  private async precheckIntegrity(songId: string, songRow: any, bucketId?: string): Promise<"skip" | "play"> {
    try {
      const cfg = getContentJudgeSettings();
      const waitMs = Math.max(0, Math.min(9000, Number(cfg.precheckWaitMs) || 0));
      if (waitMs <= 0) return "play";
      // ① 负缓存:已有**确定**结论的不重复劳动 —— playable 直接放行(否则每首都要等
      //   一次预取,把起播白白拖慢 3s);unplayable 直接跳过(与 judgePlayable 尾巴同判)。
      //   只有 unknown / transient(弱信号的软失败)才值得在起播前再判一次。
      const known = getCachedPlayability(songId);
      if (known === "unplayable") return "skip";
      if (known !== "unknown" && known !== "transient") return "play";
      const dur = Number(songRow?.duration || 0);
      if (!(dur > 0)) return "play"; // 无基准不杀
      const isNet = songRow?.type === "web" || String(songRow?.path || "").startsWith("web:");
      if (!isNet) return "play";
      // 复用预取自己的 single-flight(同一首不会起第二份下载),只等它落地。
      await withTimeout(prefetchSong(songId, bucketId), waitMs, `precheck ${songId}`, () => undefined);
      return getCachedPlayability(songId) === "unplayable" ? "skip" : "play";
    } catch {
      return "play"; // 预检绝不阻断起播
    }
  }

  /** 就地恢复当前首:把播放位置拉回 `pos` 秒（**不切歌**）。
   *
   *  多条自愈路径共用:
   *    ① tracker 判 `frozen` —— 设备报 PLAYING 但位置冻结(链路活着、音频不前进);
   *    ② `idle_early` 复查确认已停(含 MA 组成员状态噪声、暂停看门狗转停);
   *    ③ 链路/子进程丢失后回归(linkLost 已登记)。
   *  共同点:**不该切歌,只该把当前这首重新推起来**。切歌正是用户抱怨的"进度条归零 /
   *  曲目乱跳",所以恢复一律围绕当前曲做。
   *
   *  [2026-12-12 A 方案实测修正] **MA 后端只 seek,不重投**:
   *
   *  MA 的 `players/cmd/seek` 落到 `player_queues.seek()`
   *  → `_play_index(index, position, fade_in=False)`(player_queues/controller.py:866-892),
   *  自带 resume、直接按位置起流 —— 一条命令就完成「回到断点继续播」。
   *  对照 MA 官方出处: `music_assistant/controllers/player_queues/controller.py:892`。
   *
   *  旧实现(先 `play_media` 再 seek)在 A 方案的 provider URI 下有两处硬伤:
   *    1. cast 只能从 0 起流 —— provider URI(`opensubsonic--musicflow://track/<id>`)
   *       无法像旧 membuf URL 那样带 `timeOffset`,于是每次续播都要「先从头播
   *       0.2~2.5s、再跳到目标位置」,用户听到的就是「同一首歌反复从头开始」;
   *    2. 重投期间 MA 回报 pos=0,tracker 把它读成 `track_changed`,MF 随即
   *       `pickNext` 切下一首 → 「从头 → 切走 → 又回来」的循环。
   *  240 实测 2026-12-12 14:26(`5d998443` 播到 129s):
   *    `[recover] 已重投并拉回位置@129s` → `[tracker] pos=0 → track_changed`
   *    → `[cast] idx=1016 song=f6ec544d`。
   *
   *  因此 MA 后端先走「只 seek」;只有 seek 自己失败(空组 / 队列不 active /
   *  item 无 duration)才回退到旧路径 —— 那时至少保证能出声。
   *  `pos <= 1`(本来就在开头)仍走重投:从头播就是目标位置,无需校准。
   *
   *  seek 前必须 markSeekIssued:否则随后的重定位真空会被 `idle_early` 判成
   *  "真结束"→ 又切歌(见 seekSettle.ts)。 */
  private async recoverInPlace(deviceId: string, pos: number): Promise<void> {
    const player = this.players.get(deviceId);
    const ctrl = this.ctrls.get(deviceId);
    if (!player || !ctrl) return;
    if (this.advancing.has(deviceId)) return;
    const playerId = player.playerId;

    // MA:一条 seek 就够(MA 内部按位置重建流 + resume),不要先 cast。
    if (isMaBackend() && pos > 1) {
      this.advancing.add(deviceId);
      try {
        markSeekIssued(deviceId);
        await player.seek(pos);
        // 不写 lastPos:那是「设备告诉我们」的位置,不是我们的意图(理由见旧注释)。
        log.info(
          `[QueueController][recover] ${playerId}: 就地 seek 拉回位置@${Math.round(pos)}s(不重投)`,
        );
        return;
      } catch (e: any) {
        log.warn(
          `[QueueController][recover] ${playerId}: 就地 seek 失败(${e?.message || e}) → 回退重投`,
        );
      } finally {
        this.advancing.delete(deviceId);
      }
    }

    this.advancing.add(deviceId);
    try {
      await this.playCurrent(deviceId, getEffectiveBaseUrl(), undefined, "recover-in-place");
      // 减 1s 抵消 cast 的启动开销(设备真正出声常晚于 Play 命令),避免定位略超前。
      const target = Math.max(0, pos - 1);
      if (target > 1) {
        markSeekIssued(deviceId);
        try {
          await player.seek(target);
          // ⚠️ 不要在这里写 lastPos:那是「**设备告诉我们**的最后位置」,不是我们的意图。
          // 写了会把补偿 seek 的目标当成新的基线,下一次 frozen 复查就会把设备仍在报的
          // 旧读数(高于 seek 目标)误判成"位置恢复了"→ 撤销 → 冻结永远修不掉。
          // 真机依据:重投到 172.6s、设备仍报 173.6s → 复查判"已推进"→ 取消恢复。
          log.info(`[QueueController][recover] ${playerId}: 已重投并拉回位置@${Math.round(target)}s`);
        } catch (e: any) {
          log.warn(`[QueueController][recover] ${playerId}: 重投成功但位置拉回失败(从头播):${e?.message || e}`);
        }
      } else {
        log.info(`[QueueController][recover] ${playerId}: 已重投(位置 0,无需校准)`);
      }
    } finally {
      this.advancing.delete(deviceId);
    }
  }

  /** cast 超时收尾:尽力收回设备侧半开会话,再抛错交给 playCurrent 的 catch。
   *
   *  为什么必须 stop:playMedia 不可取消,超时只是「不再等」;底层 RTSP 握手/socket
   *  可能仍在飞。若放任不管,下一次 cast 会与这条幽灵会话并存 —— 单会话设备
   *  (HiVi/Linkplay)会一直停在旧通道,表现就是「流转后无声 / 接续失败」。
   *  stop 走设备闸,排在仍在飞的 cast 之后执行,正好在幽灵会话建立完成时把它拆掉。 */
  private abortTimedOutCast(
    player: { stop(): Promise<void> },
    playerId: string,
    songId: string,
    timeoutMs: number,
  ): never {
    log.error(`[QueueController][cast] ${playerId} cast 超 ${timeoutMs}ms 未返回 song=${songId},判失败并回收设备会话`);
    void player.stop().catch(() => { /* 回收失败不阻塞失败分支 */ });
    throw new Error(`playMedia 超过 ${timeoutMs}ms 未返回(cast 挂死)`);
  }

  /**
   * 起播入口(源侧闸门的外壳,2026-11-29 240)。
   *
   * 「取源」的范围 = playCurrent 的**全部**前置工作:judgePlayable 判跳 → resolveItem →
   * cast(组内还含桥 prepare / 泵起流)。这段时间设备仍会报**上一首**的 IDLE,
   * 旧逻辑把它算进 15s 卡死 → 源还没好就重投/拆桥(整曲静音 88s)。
   *
   * 现在进入即对 tracker 打开 sourcePending 闸门(卡死墙钟不累计、tick 不报 stalled),
   * 组还同步对外报 BUFFERING(pos=0)。cast 成功返回/失败/任何早退都在 finally 关闭,
   * 卡死阈值从关闭时刻(源就绪)重新起算。
   */
  private async playCurrent(
    deviceId: string,
    baseUrl: string,
    startPositionMs?: number,
    source = "direct",
    manual = false,
    /** prev 专用：落点现场被判死时，跳过循环的方向（forward=推进方向，backward=往回）。
     *  仅手动「上一首」传 backward —— 其余起播来源必须保持 forward（auto-advance 语义）。 */
    skipDir: "forward" | "backward" = "forward",
    /** 整队切换（playFrom）：起播前让 MA 清空旧队列与音频缓存，见 PlayMediaOptions.queueSwitch。 */
    queueSwitch = false,
  ): Promise<void> {
    const player = this.players.get(deviceId);
    const ctrl = this.ctrls.get(deviceId);
    if (!player || !ctrl) return;
    const playerId = player.playerId;
    const isGroup = playerId.startsWith("group:");
    // 起播漏斗 = 新的播放会话：暂停快照到此作废（与 clearPauseStop 同生命周期），
    // 否则「暂停后点下一首/跳转」会把旧快照带进新会话。
    this.pauseResumePos.delete(deviceId);
    this.sourceFetchStartedAt.set(deviceId, Date.now());
    ctrl.noteSourcePending?.(playerId, true);
    if (isGroup) noteGroupSourcePending(deviceId, true);
    try {
      await this.playCurrentInner(deviceId, baseUrl, startPositionMs, source, manual, skipDir, queueSwitch);
    } finally {
      ctrl.noteSourcePending?.(playerId, false);
      if (isGroup) noteGroupSourcePending(deviceId, false);
    }
  }

  private async playCurrentInner(
    deviceId: string,
    baseUrl: string,
    startPositionMs?: number,
    source = "direct",
    /** D6/P1(2026-10-31):仅用户手动 next/prev 为 true —— AirPlay 桥据此把下一次
     *  track 边界标成「用户操作」(1 次 FLUSH + ts 回拨),其余起播来源一律 false。 */
    manual = false,
    skipDir: "forward" | "backward" = "forward",
    /** 整队切换（playFrom）：起播前让 MA 清空旧队列与音频缓存（见 PlayMediaOptions.queueSwitch）。 */
    queueSwitch = false,
  ): Promise<void> {
    const q = this.queues.get(deviceId);
    const player = this.players.get(deviceId);
    const ctrl = this.ctrls.get(deviceId);
    if (!q || !player || !ctrl) return;
    // 冷启动宽限**只对 AirPlay 生效**:新 RAOP 会话在 timing 心跳到达前会合法静音
    // (timingCount=0),与"假在播"同形;DLNA/sendspin 起播后没有这种沉默期,它们的
    // 卡死是真卡死 —— 一并宽限会绕过「重投封顶/放行切歌」的保护。
    // 组按成员判定(含 AirPlay 成员的组同样可能有桥冷启动的合法静音)。
    if (this.needsColdStartGrace(deviceId)) this.playStartedAt.set(deviceId, Date.now());
    else this.playStartedAt.delete(deviceId);
    log.info(`[QueueController][playCurrent] source=${source} dev=${deviceId} idx=${q.currentIndex} song=${q.items[q.currentIndex]?.songId ?? "-"}`);

    // ── 硬限制:**目标没有在线播放器,就不开始播放** ───────────────────────
    // 定稿 2026-09-25(用户):这是长久以来的既有行为,判据由 playTarget.checkPlayTarget
    // 单点给出(群组=组内无在线成员;AirPlay=设备不在线;dlna/sendspin 乐观放行)。
    //   • **不起播**:连 cast 都不发(playMedia 里那条「无在线成员」throw 是第二道保险);
    //   • **不推进队列**:绝不能落到下面的 cast 失败分支 —— 那条路会 castFailStreak++
    //     并把每一拍交给 handleDecision("stalled")(放行切歌)⇒ 整队被反复失败推着走完。
    //     2026-09-25 真机:组零成员 + 大歌单,6 分钟空转 787 次 `无在线成员,无法播放`,
    //     idx 从 293 一路被推到 49(视感 = 疯狂切歌);
    //   • **不计失败**:队列保持 isActive「悬挂」,成员/设备回归后由 group watchdog 的
    //     resumeActive 重新投递(A5 起 watchdog 已删,恢复由 MA sync_group 承担)。
    // deviceId 是裸 id(QueueController 全程用裸 id 作 key,见 stripPlayerPrefix 注释)。
    {
      const chk = checkPlayTarget(deviceId);
      if (!chk.playable) {
        log.info(`[QueueController][playCurrent] ${deviceId}: ${chk.reason},不开始播放(等设备回归)`);
        return;
      }
    }

    // 起播漏斗:任何「开始播一首曲」(手动上下曲/跳转/自动推进/恢复重投)都汇于此。
    // 旧的「暂停看门狗转 stop」标记到此为止 —— 新会话里 idle_early 恢复原有裁决
    // (见 pauseStopSettle.ts 顶部注释)。放在 checkPlayTarget 之后:目标不可播、
    // 尚未真正起播时,标记保留(播放器仍处于看门狗 stop 态)。
    clearPauseStop(deviceId);

    // ==================== 不可播裁决 + 跳过循环 ====================
    //
    // **2026-09-11 拍板:留队列跳过,不再摘除。**
    //
    // 旧行为是「探不到就 removeAt 摘掉」,三个副作用:
    //   1. 队列在播放中自己变短,与客户端 / Web 上看到的队列视图对不上;
    //   2. 长度一变,下次 shuffleNextIndex 会 ensureShuffleReady → rebuildShuffle
    //      整段重排 —— 用户听感是「随机播放听着听着顺序全变了」;
    //   3. 不可逆:源恢复后该曲也回不来了(与「说不定以后就有有效源」冲突)。
    //
    // ⚠️ 旧实现的**隐式终止条件**是「摘除后队列越来越短,绕几圈自然收敛」。
    //    改成留队列之后这个条件消失了 —— 整队死源 + all/shuffle = 无限循环。
    //    所以必须有**绕过圈上限(= 队列长度)**。客户端早已有同款上限
    //    (dlna_manager.dart 的 probeSkips >= _queue.length),服务端此前缺失。
    const skipLimit = Math.max(1, q.items.length);
    let skips = 0;
    let currentUncertain = false;
    let item = q.currentIndex >= 0 ? q.items[q.currentIndex] : undefined;
    while (item) {
      // 可播性裁决可能走网络探测(在线直链复核 / 优选换行);一旦某条链路挂死,
      // 这里就是 advancing 永久占用的入口(2026-10-21 240:HiVi 卡在《亲爱的你啊》)。
      // 超时按「未知」处理 = 照常试播,与既有「不把不知道当成死的」语义一致。
      // 2026-12-17(换源预算 6s→15s):外层必须 > 内部换源预算 + 起播前完整性预检(waitMs≤9s),
      // 否则 15s 换源还没跑完就被外层按「未知即放行」截断,又回到「宽容尾巴→真实出流 404→跳歌」。
      // 取 25s = 15s 换源 + 9s 预检余量 + 1s 抖动;不用 45s 是避免投屏设备(10~15s 超时)提前断连。
      let judgeTimedOut = false;
      const verdict = await withTimeout(
        this.judgePlayable(item, deviceId),
        25_000,
        `${deviceId} judgePlayable(${item.songId})`,
        () => {
          judgeTimedOut = true;
          return "play" as const;
        },
      );
      if (verdict === "play") {
        currentUncertain = judgeTimedOut || this.judgeUncertain.has(item.songId);
        this.judgeUncertain.delete(item.songId);
        break;
      }
      this.judgeUncertain.delete(item.songId);

      if (skips >= skipLimit) {
        log.warn(`[QueueController][playCurrent] ${deviceId}: 整队无源(已跳过 ${skips} 首),停止推进`);
        this.reportAllUnplayable(deviceId);
        return;
      }
      // [prev-backward 2026-12-12] 手动「上一首」的落点若在起播时才被判死，必须继续
      // **往回**找；沿用 pickNext（前进方向）会绕回当前曲 ⇒ 听感「从头再播一遍」。
      // 反向找不到可播曲 ⇒ 保持原地不动（不起播、不改游标），而不是报整队无源。
      if (skipDir === "backward") {
        const back = this.prevPlayableTarget(q);
        if (!back) {
          log.warn(`[QueueController][playCurrent] ${deviceId}: 反向无可播曲，保持当前曲 idx=${q.currentIndex}`);
          return;
        }
        q.currentIndex = back.index;
        if (back.shufflePos !== undefined) q.shufflePos = back.shufflePos;
        skips++;
        item = q.items[q.currentIndex];
        continue;
      }
      let nextIdx = this.pickNext(q, false);
      // 单曲循环 + 判跳 = 死循环（2026-10-27）：`pickNext("one")` 恒等于 currentIndex，
      // 于是「判死 → 跳 → 又判死」原地打转。同一首连续第 2 次被判死 ⇒ 换下一首。
      if (nextIdx === q.currentIndex && q.playMode === "one") {
        const n = this.bumpRepeatDeadStrike(item.songId);
        if (n >= 2) {
          const alt = this.nextDistinctIndex(q);
          if (alt !== -1) {
            log.warn(
              `[QueueController][repeat-one] repeat-one-dead ev=repeat-one-dead song=${item.songId} consecutive=${n}` +
                ` ⇒ 单曲循环下不再重播，改播 idx=${alt}`,
            );
            nextIdx = alt;
          } else {
            log.warn(
              `[QueueController][repeat-one] repeat-one-dead ev=repeat-one-dead song=${item.songId} consecutive=${n}` +
                ` ⇒ 队列无下一首，停止推进`,
            );
            this.reportAllUnplayable(deviceId);
            return;
          }
        }
      }
      if (nextIdx === -1 || nextIdx === q.currentIndex) {
        // order 播到末尾 / one 模式:无处可跳 → 停止推进。
        log.warn(`[QueueController][playCurrent] ${deviceId}: 无可跳位置(数列末尾/单曲循环),停止推进`);
        this.reportAllUnplayable(deviceId);
        return;
      }
      log.info(`[QueueController][playCurrent] ${deviceId}: song ${item.songId} 无可用音源,跳过(留在队列)`);
      q.currentIndex = nextIdx;
      skips++;
      item = q.items[q.currentIndex];
    }
    if (!item) return;
    if (skips > 0) {
      // 跳过改了游标 → 立即同步(客户端 / Web / HA 的界面要跟上)。
      this.persist(deviceId);
      this.emit("queue_changed", deviceId, this.snapshot(deviceId));
      // 跳曲后补预取:预取链通常还指着刚被判死的曲目,被跳到的新当前曲没有暖缓存,
      // 现场取源会把换歌空窗拉到十几秒(2026-11-04 240 实测 16.8s → 桥断音 5.8s)。
      // fire-and-forget,不阻塞起播;失败由预取模块记负缓存。
      void prefetchSong(item.songId, deviceId).catch(() => { /* 预取失败不挡起播 */ });
      this.schedulePrefetch(deviceId);
    }

    // [B 2026-12-12] 兜底：MA 已经在这首（或更靠后的曲目）上起播了，别再投一次。
    //
    // A 从对账侧堵住了主路径；这里再挡两种漏网：
    //   ① MF 判死缓存与 MA 不同步 → A 的区间判据不成立，但两边最终仍落在同一首；
    //   ② track_changed 时 `lastMediaSongId` 还是旧值 → A 直接 return false。
    // 判据只认「MA 在播的就是这首（或更靠后）且刚起播（pos ≤ 5s）」，且只对
    // source=auto-advance 生效 —— 用户手动跳转/重播永远不受影响。
    //
    // 为什么必须有它：240 实测 00:58:53，重投让 MA 二次 requested playback（间隔
    // 1.7s），用户听到开头播两遍，设备 WS 还被 rebuild 打成 1006。
    if (source === "auto-advance") {
      const adopt = this.nativeAdoptIndex(deviceId, q);
      if (adopt >= 0) {
        const maSongId = this.lastMediaSongId.get(deviceId) ?? "";
        this.applyNativeAlign(
          deviceId,
          q,
          adopt,
          maSongId,
          adopt === q.currentIndex
            ? "（已在播，不重投）"
            : "（MA 已跳死曲到更靠后，采纳其位置）",
        );
        return;
      }
    }

    // 只带 songId 的 item(HA/脚本下发)补全元数据,否则 castToDevice 的
    // buildDidlLite/escapeXml 会因 title/mime 缺失抛错。
    const fullItem = await this.resolveItem(item);
    // PlayerController 的 key 取 player 自身完整 id(dlna:<id> 或 group:<gid>)。
    const playerId = player.playerId;
    log.info(`[QueueController][playCurrent] t=${Date.now()} ${playerId}: idx=${q.currentIndex} songId=${item.songId}`);
    // 播放触发后台补封面（不阻塞起播，不依赖客户端是否请求 getCoverArt）。
    prefetchCoverForSongById(item.songId);
    try {
      // 注入本曲已知时长(供结束判定)。必须在 cast 之前:castToDevice 期间的
      // GENA 瞬态也会喂给 tracker,那时就要有正确的时长;且 resetTracker 不清此值。
      // flow 会话驱动的设备注入 0(= 未知):它拉的是一条多曲连续流,设备侧的
      // position/duration 不对应单曲,按单曲时长判定必然误判(见 flowOwned 注释)。
      // 用可选调用:这是纯内存注入,即便调用方(测试替身)未实现该方法,也绝不能
      // 影响起播 —— 静默跳过即退化为"时长未知"(= 改动前的行为)。
      // F1:抽出 primeExpectedDuration 两处共用(transport("play") 复播也走这套)。
      this.primeExpectedDuration(playerId, deviceId, fullItem);
      // 乐观窗口必须在 cast 之前开启:castToDevice 内部 Stop→SetAVTransportURI→Play
      // 会触发 GENA STOPPED/TRANSITIONING/PLAYING 事件。若窗口在 cast 之后才开,
      // 设备在 cast 期间上报的 PLAYING 会先于窗口开启到达 → 窗口永远等不到 PLAYING
      // → 5s 超时 → stalled → 重播当前首 → 死循环。
      // 对照 MA:命令发出前先把 _attr_playback_state = PLAYING(乐观设态)。
      ctrl.beginOptimistic(playerId, "pending");
      // debug:cast 三连(Stop→SetAVTransportURI→Play)的起点 + 目标流地址。
      // 拖动"投不出去"时,配合下面完成行的耗时能看出是设备慢还是链路断了。
      const castT0 = Date.now();
      log.debug(`[QueueController][cast] ${playerId} 起点 idx=${q.currentIndex} song=${fullItem.songId} baseUrl=${baseUrl} dur=${this.knownDuration(fullItem)}`);
      // cast 内部含 RTSP 握手 / 设备 SOAP / 令牌落库;任何一步挂死都会让 advancing 永不释放。
      // 30s 硬顶(设备侧单步超时 8s,这里覆盖多步串联的最坏情况),超时走下面的失败分支。
      //
      // ⚠️ 兜底回调**绝不能 throw**:withTimeout 是在 setTimeout 里调 fallback 的,那里
      // 抛错等于未捕获异常 → **整个后端进程退出**(2026-10-21 现场:HiVi 流转时 cast
      // 挂 30s → Node 直接崩,容器重启,API 报 connection refused,所有设备播放全断)。
      // 正确姿势:超时先返回 null,再在**本 async 函数内**抛错 —— 这样才落进下面的
      // catch(cast 失败分支:计失败链 + 派 stalled 走重投/切歌)。
      // MF_CAST_TIMEOUT_MS 是测试接缝(缩短等待),生产不设即 30s。
      const castTimeoutMs = Number(process.env.MF_CAST_TIMEOUT_MS) > 0
        ? Number(process.env.MF_CAST_TIMEOUT_MS)
        : 30_000;
      // 起点只对**本次要起播的那一首**有意义:中途跳过了死源后就不能再套用。
      const castStartMs = skips > 0 ? undefined : startPositionMs;
      // S1(2026-11-01,下一首预解码):把**队列下一首**的 songId 一并交给 player(只用 id,
      // 元数据由下次真正起播再补)。用只读的 `peekNext`(**不能**用 pickNext —— 洗牌
      // 模式会推进 shufflePos,起播顺手走一格会让真正切歌跳曲,见 peekNext 注释);
      // 与自动推进同源(同一套 playMode 规则)⇒ 预取的就是接下来要播的那首;
      // 单曲循环 / order 末尾 / 洗牌序列待重建 ⇒ -1 ⇒ 不传(没有可预取的对象)。
      // 其它协议实现忽略该字段(DLNA 拉流无需预取),故对非 bridge 路由是零行为变化。
      const nextIdx = this.peekNext(q);
      const nextSongId = nextIdx >= 0 && nextIdx !== q.currentIndex
        ? q.items[nextIdx]?.songId
        : undefined;
      // ★ 裁决行透传(2026-11-04 P2):judgePlayable 刚定位到的可播源行交给 player,
      //   sendspin 泵(fork 子进程)直接复用 —— 否则子进程会把同一首再完整探测一次。
      //   只认 songId 一致且 TTL 内的提示;取用即删(避免旧行串到下一首)。
      const hint = this.resolvedRowHints.get(deviceId);
      if (hint) this.resolvedRowHints.delete(deviceId);
      const resolvedRowId = hint && hint.songId === fullItem.songId && Date.now() - hint.at <= RESOLVED_ROW_HINT_TTL_MS
        ? hint.rowId
        : undefined;
      // MA 预灌：把当前曲之后 N 首一并交给 player（其它协议忽略该字段）。
      // 目的：MA 队列永不空 ⇒ flow 不断 ⇒ AirPlay 桥不销毁（11.8s → 291ms）。
      // 但当前曲只是「未知即放行/宽容尾巴」时禁止预灌，并让 MA 用 REPLACE 清空尾部：
      // 当前曲真实出流可能 404，MA 会自己跳到下一首，而 MF 仍显示当前曲（2026-12-22 错位）。
      const preloadItems = currentUncertain ? [] : this.preloadItemsFor(q);
      if (currentUncertain) {
        log.info(
          `[QueueController][preload] ${playerId}: 当前曲 ${fullItem.songId} 为宽容尾巴/未知放行`
          + ` ⇒ 关闭 MA 预灌并清尾部，避免出流失败后 MA 自跳到下一首`,
        );
      }
      log.debug(
        `[QueueController][preload] ${playerId} mode=${q.playMode} idx=${q.currentIndex}/${q.items.length}`
        + ` shuffle=${q.shufflePos ?? -1}/${q.shuffleLen ?? -1}/${(q.shuffleOrder || []).length}`
        + ` -> ${preloadItems.length} 首`,
      );
      const castOpts = (manual || nextSongId || resolvedRowId || preloadItems.length > 0 || currentUncertain || queueSwitch)
        ? {
            ...(manual ? { manual: true } : {}),
            ...(nextSongId ? { nextSongId } : {}),
            ...(resolvedRowId ? { resolvedRowId } : {}),
            ...(preloadItems.length > 0 ? { preloadItems } : {}),
            ...(currentUncertain ? { isolateCurrent: true } : {}),
            ...(queueSwitch ? { queueSwitch: true } : {}),
          }
        : undefined;
      const preCastMaSongId = this.lastMediaSongId.get(deviceId) || "";
      const { mediaUri } = (await withTimeout(
        player.playMedia(fullItem, baseUrl, castStartMs, castOpts),
        castTimeoutMs,
        `${playerId} playMedia(${fullItem.songId})`,
        () => null as { mediaUri: string } | null,
      )) ?? this.abortTimedOutCast(player, playerId, fullItem.songId, castTimeoutMs);
      // 源就绪时刻 = cast 成功返回(拿到 mediaUri)。卡死阈值只从这里开始累计
      // (PlaybackTracker.noteSourcePending(false) 在 playCurrent 外壳的 finally 落笔;
      //  这里同时留一份给 stalled 分类日志与「源就绪未满 15s 不重投」的闸门)。
      this.sourceReadyAt.set(deviceId, Date.now());
      const srcWaitMs = Date.now() - (this.sourceFetchStartedAt.get(deviceId) ?? castT0);
      log.debug(`[QueueController][cast] ${playerId} 完成 ${Date.now() - castT0}ms sourceWaitMs=${srcWaitMs} sourceReady=true mediaUri=${mediaUri}`);
      // cast 命令已送达 → 断开连续失败链(下面的 catch 才计失败)。
      this.castFailStreak.delete(deviceId);
      // 起播后对账（2026-12-22 240 全屋《黄梅戏》显示/《喜欢你》出声）：
      // MA 可能在当前曲出流失败时自己跳到队列更后面的曲目（预灌项或旧尾部）。
      // cast 返回后立刻读一次 MA 实际 mediaSongId；如果已经前移到更后面的曲目，
      // 采纳它的位置并同步前端，而不是继续按原曲写历史/等 tracker 3 分钟后才纠正。
      const preloadIds = new Set(preloadItems.map((it) => it.songId).filter(Boolean));
      if (currentUncertain || preloadIds.size > 0) {
        const reconciled = await this.reconcileMaAfterCast(
          deviceId,
          q,
          fullItem.songId,
          preCastMaSongId,
          preloadIds,
        );
        if (reconciled) {
          const actualItem = q.items[reconciled.adoptedIndex];
          log.warn(
            `[QueueController][playCurrent] ${playerId}: 起播后 MA 实际曲目已前移`
            + ` requested=${fullItem.songId} actual=${reconciled.actualSongId}`
            + ` idx=${reconciled.adoptedIndex}，已采纳实际位置`,
          );
          this.sourceReadyAt.set(deviceId, Date.now());
          if (q.ownerUserId && reconciled.actualSongId && actualItem?.kind !== "study") {
            recordPlay(q.ownerUserId, reconciled.actualSongId, { trigger: "cast" });
          }
          this.appliedSpeed.set(deviceId, getPlaybackSpeed(deviceId));
          ctrl.armOptimisticTimeout?.(playerId);
          this.queueClock.set(deviceId, {
            songId: reconciled.actualSongId,
            atMs: Date.now(),
            baseSec: 0,
          });
          ctrl.resetTracker(playerId);
          resetDrainPreheat(deviceId);
          return;
        }
      }
      // 播放历史由服务端出流记录(用户 2026-12-21 纠偏:不采信设备侧进度上报)。
      // 投屏/群组由服务端把流推出去(cast 成功)时按队列归属记一条;出流那一刻就知道
      // 「出了哪首歌给哪个用户」,无需等设备回报位置/时长。10min 去重窗口由 recordPlay
      // 吸收 seek 重投 / 恢复重投 / 预取后正式播放等重复出流。学习音频不写音乐历史。
      // 宽容尾巴/未知放行的当前曲可能实际 404（MA 不会出流）：不在这里提前写它的历史，
      // 等 /rest/stream 真正出流时由出流侧记录实际播放的那一首。
      if (!currentUncertain && q.ownerUserId && fullItem.songId && fullItem.kind !== "study") {
        recordPlay(q.ownerUserId, fullItem.songId, { trigger: "cast" });
      }
      // 记下本次出流实际编码用的倍速（恢复播放时据此判断要不要重投，见 transport(play)）。
      this.appliedSpeed.set(deviceId, getPlaybackSpeed(deviceId));
      // 乐观窗口阶段 2:命令已送达,现在才起 5s「等设备确认 PLAYING」计时。
      // 拆开的理由见 PlayerController 文件头 —— 合在一起时那 5s 会被 Stop→SetURI→Play
      // 三次 SOAP 往返吃掉,判出的 stalled 只是「命令还没发出去」。
      ctrl.armOptimisticTimeout?.(playerId);
      // 队列侧时钟基准(曲末预热双触发):cast 已送达,从这里起按墙钟推算本曲进度。
      // 起点用 castStartMs(0 或 seek 落点),与设备即将播放的位置同源。
      this.queueClock.set(deviceId, {
        songId: fullItem.songId,
        atMs: Date.now(),
        baseSec: (castStartMs ?? 0) / 1000,
      });
      // cast 命令已发出,重置 tracker:清掉上一首的 prev 状态 + 残留去抖,
      // 避免上一首的 PLAYING→IDLE 迁移再次触发 advance(对照 MA play_index 后清 prev_state)。
      // 乐观窗口保持开启,等设备上报 PLAYING 确认成功(cast 期间已屏蔽瞬态 IDLE)。
      ctrl.resetTracker(playerId);
      // C 方案（曲末提前预解析下一首）：新的一代播放开始 → 清掉上一代的预热标记。
      // 换歌本身不需要它（标记按 songId 比，换歌自然失配），这条是为了「同一首被手动重播 /
      // stalled 重投后再听一次曲末」也能再预热一次。清标记零成本，预热本身仍由
      // prefetchCache 的去重与闸门兜底，不会因此多下字节。
      resetDrainPreheat(deviceId);
      void mediaUri;
    } catch (e: any) {
      log.warn(`${playerId} 投送失败`, { err: e?.message || e });
      // cast 失败 ≠ 源就绪:清掉就绪时刻,避免「源就绪未满 15s 不重投」的闸门把
      // 失败后的正常重试/切歌也挡住(失败分支本身已有 castFailStreak 封顶)。
      this.sourceReadyAt.delete(deviceId);
      ctrl.endOptimistic(playerId);
      // 竞态兜底(2026-09-25):起播前的硬限制判据过关、但 cast 期间成员掉光/设备掉线 ⇒
      // 这**不是**「投不出去」,而是「现在没人可投」。必须在这里再问一次同一个判据并挂起:
      // 若落到下面的失败分支,castFailStreak 会一路累加到 2×曲数、每拍还放行一次切歌,
      // 整队空转消耗掉(真机实测 6 分钟 787 次)。同时清掉已累积的失败链,
      // 免得设备刚回归就被「整队投不出去」挡住。
      {
        const chk = checkPlayTarget(deviceId);
        if (!chk.playable) {
          this.castFailStreak.delete(deviceId);
          log.info(`[QueueController][playCurrent] ${playerId}: ${chk.reason}(cast 期间掉线),不推进`);
          return;
        }
      }
      // cast 失败**不能静默**:endOptimistic 关掉了乐观窗口的兜底,若这里什么都不做,
      // 这首既不会重投也不会切歌 —— 队列就此停死(设备瞬时离线时表现为"再也不播了")。
      // 先按「一整圈」封顶:stallCounters 允许每首 2 次重投,故连续失败上限取 2×曲数,
      // 到顶说明整队都投不出去 → 停止推进,等负缓存(45s)过期后由用户操作自然重试。
      const streak = (this.castFailStreak.get(deviceId) ?? 0) + 1;
      this.castFailStreak.set(deviceId, streak);
      if (streak >= Math.max(2, 2 * q.items.length)) {
        log.warn(`[QueueController][playCurrent] ${deviceId}: 连续 ${streak} 次 cast 失败,整队投不出去,停止推进`);
        this.reportAllUnplayable(deviceId);
        return;
      }
      // 交给既有 stalled 通道:pollState 复查 → 每首最多重投 1 次 → 第 2 次放行切歌。
      // 必须延到下一个宏任务:此刻调用方的 `advancing` 尚未释放(playCurrent 是在
      // try/finally 里被 await 的),直接调会被 handleDecision 的 advancing 守卫吞掉。
      setTimeout(() => { void this.handleDecision("stalled", playerId); }, 0);
    }
  }

  /** 当前曲的已知时长(秒):队列项自带 → 曲库兜底 → 0(未知)。
   *  只用曲库/队列项的值,不采信设备自报 duration(有设备恒 0 或乱报)。 */
  private knownDuration(item: QueueItem): number {
    if (typeof item.duration === "number" && item.duration > 0) return item.duration;
    try {
      const row = db.select({ duration: songs.duration }).from(songs).where(eq(songs.id, item.songId)).get();
      if (typeof row?.duration === "number" && row.duration > 0) return row.duration;
    } catch { /* 库不可读 → 未知 */ }
    return 0;
  }

  /** F1:把「本曲已知时长」注入 PlayerController.tracker(供结束判定 + 曲末预热窗口)。
   *  抽出来两处共用:playCurrent(cast 前)与 transport("play" 复播)。
   *  - flow 会话设备注入 0(多曲连续流,单曲时长无意义,见 flowOwned 注释);
   *  - 队列尚未定当前曲(currentIndex<0)则跳过,留给 playCurrent 自己(cast 前必注入);
   *  - 用可选调用:测试替身未实现 setExpectedDuration 时静默退化(= 改动前行为)。 */
  private primeExpectedDuration(playerId: string, deviceId: string, item: QueueItem): void {
    const q = this.queues.get(deviceId);
    if (!q || q.currentIndex < 0) return;
    this.ctrls.get(deviceId)?.setExpectedDuration?.(playerId, this.flowOwned.has(deviceId) ? 0 : this.knownDuration(item));
  }

  /** 当前所有活跃队列的「在播 songId」集合。
   *
   *  [P1 2026-12-11] 供 `services/source/bufferedFetch` 的在播驻留使用：MA 的 ffmpeg
   *  常一次读完整曲进自己的缓冲，此后 ≥120s 不再请求 membuf —— 空闲回收会把条目删掉，
   *  MA 之后 seek/重连同一条 URL 时 miss，落进「整曲回源」阻塞(240 实测 3.5s 静音)。
   *  由 `services/player/index.ts` 反向注册进 source 层，避免 source→player 的非法依赖。 */
  nowPlayingSongIds(): Set<string> {
    const out = new Set<string>();
    for (const q of this.queues.values()) {
      if (!q.isActive || q.ended || q.currentIndex < 0) continue;
      const songId = q.items[q.currentIndex]?.songId;
      if (songId) out.add(songId);
    }
    return out;
  }

  /** 「队列后续窗口」的 songId —— membuf 的 STANDBY 态(A1′ 2026-12-11)。
   *  背景：MA 的 StreamFeeder 会在曲末前**约 95 秒**预打开下一首，命中内存条目后静置
   *  待播；此时它既不在播(旧 pin 管不到)又已被读过一次(旧策略 120s 空闲即杀)，
   *  真正切过去时 miss ⇒ 整曲回源。240 一小时实测 3 次，间隔恒为 95s。
   *  窗口取 2 首：MA 是乱序/推荐序自切，真实预打开目标不可预测，`currentIndex+1`
   *  单点反而容易猜漏；多留的一首最坏只多占 240s(受 STANDBY 空闲阈值回收)。
   *  不做 wrap：未播到的队尾不算候选，避免"预取好的歌被换队列后还占着内存"。 */
  standbySongIds(): Set<string> {
    const out = new Set<string>();
    for (const q of this.queues.values()) {
      if (!q.isActive || q.ended || q.currentIndex < 0) continue;
      for (let k = 1; k <= 2; k++) {
        const it = q.items[q.currentIndex + k];
        if (!it) break;
        if (it.songId) out.add(it.songId);
      }
    }
    return out;
  }

  /** 只带 songId 的 item(HA/脚本/持久化恢复)在 cast 前补全元数据。
   *  public:sendspin 的 ProtocolPlayer.resume() 冷起播要自行补全后再 playMedia
   *  (见 protocolPlayer.ts 注释),不能只依赖 playCurrent 内部调用。 */
  async resolveItem(item: QueueItem): Promise<QueueItem> {
    if (item.title && item.mime) return item;
    try {
      const s = db.select().from(songs).where(eq(songs.id, item.songId)).get();
      if (!s) return item;
      // 专辑艺术家/年份在 albums 表。单曲解析,一次点查即可。
      const al = s.albumId ? db.select().from(albums).where(eq(albums.id, s.albumId)).get() : undefined;
      return {
        songId: item.songId,
        title: item.title || s.title || "未知",
        artist: item.artist ?? s.artist ?? undefined,
        album: item.album ?? s.album ?? undefined,
        albumId: item.albumId ?? s.albumId ?? undefined,
        mime: item.mime || suffixToMime(s.suffix || ""),
        coverArt: item.coverArt ?? s.coverArt ?? undefined,
        duration: typeof item.duration === "number" ? item.duration : typeof s.duration === "number" ? s.duration : undefined,
        kind: item.kind ?? s.kind ?? undefined,
        // 0 / 空串在库里代表"未知",归一成 undefined —— 否则 HA 会老老实实
        // 显示出「第 0 轨」「0 年」。
        track: item.track ?? (s.track || undefined),
        discNumber: item.discNumber ?? (s.discNumber || undefined),
        albumArtist: item.albumArtist ?? (al?.artist || s.artist || undefined),
        year: item.year ?? (al?.year || undefined),
        genre: item.genre ?? (s.genre || al?.genre || undefined),
      };
    } catch {
      return item;
    }
  }

  // ==================== 公共 API(供路由调用,保持原 QueueManager 形状)====================
  /** 仅设数据,不触发播放(供测试 + playFrom 复用)。
   *  `contentContext` 可选:不传表示**清空**来源(点播单曲等无来源队列),
   *  播放触发的后台自动匹配据此跳过补齐。 */
  setQueue(playerId: string, items: QueueItem[], startIndex: number, baseUrl: string, contentContext?: string, ownerUserId?: string, freshShuffle = false): void {
    playerId = stripPlayerPrefix(playerId);
    // 整队替换 = 用户新意图,放开旧的显示延迟。
    this.clearDisplayHold(playerId);
    // 整队替换 → 旧队列上的 flow 会话作废（它的曲目列表已经不是这条队列了）。
    this.flowOwned.delete(playerId);
    // 整队替换 → 上一轮队列攒的连续 cast 失败计数一起作废(新队列是一次全新的尝试)。
    this.castFailStreak.delete(playerId);
    let q = this.queues.get(playerId);
    if (!q) { q = { items: [], currentIndex: -1, playMode: "shuffle", isActive: false, ended: false }; this.queues.set(playerId, q); }
    q.contentContext = contentContext ?? undefined;
    // 严格按用户隔离:归属用户随**每一次整队替换**一起确定,不保留上一条队列的
    // 归属(否则上一用户的播放可能把记录记到下一个播放入口上)。
    // 内部续播/恢复(DLNA 重新 announce、flow 接管、延迟测试)必须显式带上
    // getOwnerUserId(id) 原样回传,保证会话延续时归属不丢。
    q.ownerUserId = ownerUserId;
    q.items = items;
    // 阶段 0 entryKey 协议:服务端为条目补齐稳定 entryKey(随 items_json 持久化)。
    this.ensureEntryKeys(q.items);
    q.currentIndex = Math.max(-1, Math.min(items.length - 1, startIndex));
    this.noteStartEntry(playerId, q);
    if (q.playMode === "shuffle" && items.length > 1) {
      if (freshShuffle) {
        // 整队新起播随机:不锚定首项,由插件 head 选起播(当前曲=序列头,pos=0)。
        this.rebuildShuffle(q, { keepCurrent: false });
        if (Array.isArray(q.shuffleOrder) && q.shuffleOrder.length === items.length) {
          q.currentIndex = q.shuffleOrder[0] ?? 0;
          q.shufflePos = 0;
        }
      } else {
        this.rebuildShuffle(q, { keepCurrent: true });
      }
    } else {
      // 顺序/单曲模式或单曲队列:清掉旧洗牌序列,避免之后切 shuffle 时误用旧下标/旧游标。
      q.shuffleOrder = undefined;
      q.shufflePos = undefined;
      q.shuffleLen = 0;
    }
    q.isActive = true;
    q.ended = false;
    // 整队替换 → 旧队列的预探测状态(含枯竭告警)全部作废。
    getPreProbeScheduler().clear(playerId);
    this.persist(playerId);
    this.emit("queue_changed", playerId, this.snapshot(playerId));
    this.schedulePreProbe(playerId); this.schedulePrefetch(playerId);
  }

  /** 读队列的**内容来源标记**(无则 undefined)。
   *  播放触发的后台自动匹配(runPlaylistAutoMatch)据此判断「这条队列还是刚才那个
   *  歌单吗」——只有标记一致才允许把新匹配到的曲目补进队尾,避免补错队列。 */
  getContentContext(playerId: string): string | undefined {
    return this.queues.get(stripPlayerPrefix(playerId))?.contentContext;
  }

  /**
   * 晚到可播曲精确入队(阶段 5 / line 519):自动匹配把 stub 补成可播后,由服务端
   * 把这些新曲补进**正在播的队列**。相比朴素 enqueue(一律追加队尾),这里按
   * 「当前游标是否仍停在起播项 + 有无播放进度」决定插入位置:
   *   - 未开播/未前进(当前曲仍起播项、无进度、未切歌/跳播)→ 插游标后(下一首即播);
   *   - 已开播/已切歌 → 追加剩余序列尾部(非 shuffle 队尾,不在当前轮插队)。
   *
   * 三重安全闸门:① contentContext 必须与起播时一致(用户没切内容);② queue_rev
   * 必须与调用方记录的一致(补齐等待期间队列没被用户增增删/跳播);③ 按 songId
   * 去重(已在队列的曲目不重复补)。任一不满足即放弃,绝不补错队列。
   *
   * 实现要点:shuffleOrder 存的是 items 下标,splice 插队会使所有下标偏移。故新曲
   * 一律 push 到 items 队尾(既有下标不变),只把新下标按位置插进 shuffleOrder ——
   * 「插游标后」=插到 shufflePos+1,「剩余序列尾部」=追加到 shuffleOrder 末尾。
   */
  appendMatchedItems(
    playerId: string,
    items: QueueItem[],
    opts: { contentContext: string; expectedRev?: number; baseUrl?: string },
  ): { appended: number; skipped?: "no-queue" | "context-mismatch" | "rev-changed" } {
    const bare = stripPlayerPrefix(playerId);
    const q = this.queues.get(bare);
    if (!q) return { appended: 0, skipped: "no-queue" };
    // 闸门① :用户没切内容。
    if (this.getContentContext(bare) !== opts.contentContext) return { appended: 0, skipped: "context-mismatch" };
    // 闸门② :补齐等待期间队列没被改动。
    if (typeof opts.expectedRev === "number" && this.queueRevision(bare) !== opts.expectedRev) {
      return { appended: 0, skipped: "rev-changed" };
    }
    // 闸门③ :按 songId 去重(stub 不入队:resolve 阶段只返回已绑定歌曲,这里不接收 stub)。
    const have = new Set(q.items.map((i) => i.songId));
    const extra = items.filter((it) => !have.has(it.songId));
    if (extra.length === 0) return { appended: 0 };

    // 判定「未开播/未前进」:当前曲仍是起播项 + 无播放进度(位置/起播时刻均无)。
    const startKey = this.startEntryKey.get(bare);
    const curKey = this.entryKeyOf(q.items[q.currentIndex], q.currentIndex);
    const onStartItem = !!startKey && startKey === curKey;
    const pos = Math.max(this.lastPos.get(bare) ?? 0, this.lastPlaying.get(bare)?.pos ?? 0);
    const startedAt = this.playStartedAt.get(bare);
    const hasProgress = pos > 0.5 || (startedAt !== undefined && Date.now() - startedAt > 8000);
    const insertAfterCursor = onStartItem && !hasProgress;

    // push 到 items 队尾:既有下标完全不变,避免 shuffleOrder 全量重映射。
    const base = q.items.length;
    q.items.push(...extra);
    this.ensureEntryKeys(q.items); // 新条目补齐稳定 entryKey
    const newIdx = extra.map((_, i) => base + i);

    if (q.playMode === "shuffle" && Array.isArray(q.shuffleOrder) && q.shuffleLen === base) {
      if (insertAfterCursor) {
        // 插到当前曲之后:下一首即播(锚点之后、其余未播之前)。
        const at = Math.min(Math.max((q.shufflePos ?? -1) + 1, 0), q.shuffleOrder.length);
        q.shuffleOrder.splice(at, 0, ...newIdx);
      } else {
        // 追加剩余序列尾部:当前轮播完已排曲目后才轮到,不插队。
        q.shuffleOrder.push(...newIdx);
      }
      q.shuffleLen = q.items.length;
    } else if (insertAfterCursor && q.playMode !== "shuffle") {
      // 顺序模式且未开播:插到当前曲之后。用精确下标切片把刚 push 的 extra 从队尾
      // 搬到 currentIndex+1(不用对象引用 filter,避免与队列既有条目同引用时误删)。
      q.items.splice(base, extra.length);           // 撤掉刚 push 的 extra
      const at = Math.min(q.currentIndex + 1, q.items.length);
      q.items.splice(at, 0, ...extra);
    }

    this.persist(bare);
    this.emit("queue_changed", bare, this.snapshot(bare));
    this.schedulePreProbe(bare); this.schedulePrefetch(bare);
    return { appended: extra.length };
  }

  /** 读队列的**归属用户**(学习记录按用户隔离;无则 undefined)。
   *  内部续播/恢复(announce/flow/延迟测试)用它把归属原样带回 setQueue。 */
  getOwnerUserId(playerId: string): string | undefined {
    return this.queues.get(stripPlayerPrefix(playerId))?.ownerUserId;
  }

  /** 恢复队列归属用户(内部续播/恢复路径在 playFrom/setQueue 之后回填)。 */
  setOwnerUserId(playerId: string, userId?: string): void {
    const q = this.queues.get(stripPlayerPrefix(playerId));
    if (q) q.ownerUserId = userId;
  }

  /**
   * 用新队列替换当前队列并从 `startIndex` 开始播放。
   *
   * **起点归属（2026-09-14 拍板，对齐纯 web 前端）：随机洗牌的唯一权威在服务端，
   * 起播位置「整列表播放」时服务端随机挑首，「指定某首」时调用方说了算。**
   *
   * 分界线：起播是"整列表播放"还是"指定某首"，以 `startIndex` 是否**指向居中的
   * 具体一首**为准 ——
   * - `startIndex` 为 `null`/`undefined`/负数/`0`（未给起点，或默认从第 1 首开始）
   *   → 视为**整列表播放**：shuffle 且多于 1 首时，服务端随机挑首（随机只发生在
   *   服务端这一处，客户端不再自行洗牌；与纯 web 前端 `localPlayQueue`/`castPlayQueue`
   *   的"整列表 shuffle 无条件随机"一致）;
   * - `startIndex` 为**正整数**（如音流/HA 投"这首歌单的第 N 首"）与**恢复断点**
   *   （`snapshot().currentIndex` 续播）→ 调用方明确指定了居中某首，**必须尊重**，
   *   不随机化起播位置。
   *
   * 历史 bug（2026-09-10 曾反向修过一次，现已按上拆解重新收敛）：本方法曾在
   * shuffle 下无条件 `Math.random() * items.length` 自行挑首，把调用方指定的居中
   * 起点整个丢掉（客户端投歌单第 560/3117/3206 首却播了别的）。修正为只对
   * "整列表播放"随机，居中指定的仍尊重。
   *
   * 后续自动切歌一律走服务端 `shuffleOrder`（`pickNext`/`rebuildShuffle`），
   * 并通过 `snapshot().shuffleOrder` 下发，客户端镜像显示。
   */
  /** 该播放端是否需要「冷启动宽限」(见 playCurrent 里的 playStartedAt)。
   *  仅 AirPlay(单机或含 AirPlay 成员的组):其新会话 timing 未就绪时是合法静音。 */
  private needsColdStartGrace(deviceId: string): boolean {
    const up = this.players.get(deviceId);
    if (!up) return false;
    if (up.playerId.startsWith("airplay:")) return true;
    if (up.playerId.startsWith("group:")) {
      return (getGroupManager().get(deviceId)?.memberIds ?? []).some(m => m.startsWith("airplay:"));
    }
    return false;
  }

  /** 组起播互斥(P2):一个成员同时只能被一个组驱动。
   *
   *  起播目标组前,把「与目标组共享成员」的其他活跃组停掉;目标组各成员名下还活着
   *  的单机队列也一并置停(组接管后它们不再被组驱动,留着会被 tracker / 预探测继续
   *  推进,与组播形成两套现场 = 同组成员"双推")。
   *
   *  设备级互斥由 HTTP 层的 detachFromActiveGroups 负责;这里只解决「组 vs 组」。
   *  停组走与 POST /peers/group:<id>/stop 相同的 fanOut(成员传输 stop + 拆桥)。
   */
  private async stopConflictingGroupsForStart(groupId: string): Promise<void> {
    const gm = getGroupManager();
    const target = gm.get(groupId);
    if (!target) return; // 不是组 → 单设备路径各自处理
    const bareOf = (m: string) => { const i = m.indexOf(":"); return i >= 0 ? m.slice(i + 1) : m; };
    const targetMembers = new Set((target.memberIds ?? []).map(bareOf));
    if (targetMembers.size === 0) return;
    // 目标组当前不可播(成员全离线)⇒ 绝不能先停源组:playCurrent 会直接返回、
    // 目标不会起播,源却已停 ⇒ 全军覆没。等成员回归后由 watchdog 再起。
    if (!checkPlayTarget(groupId).playable) return;
    for (const [qid, q] of [...this.queues]) {
      if (qid === groupId || !q.isActive) continue;
      const other = gm.get(qid);
      if (other) {
        const shares = (other.memberIds ?? []).some(m => targetMembers.has(bareOf(m)));
        if (!shares) continue;
      } else if (!targetMembers.has(qid)) {
        continue;
      }
      this.stopPlayback(qid);
      try {
        await this.transport(qid, "stop");
        log.info(`[QueueController][exclusive] 起播组 ${groupId}: 停掉冲突的 ${other ? "组" : "成员队列"} ${qid}`);
      } catch (e: any) {
        log.warn(`[QueueController][exclusive] 起播组 ${groupId}: 停 ${qid} 失败(忽略): ${e?.message || e}`);
      }
    }
  }

  async playFrom(
    playerId: string,
    items: QueueItem[],
    startIndex: number | null | undefined,
    baseUrl: string,
    contentContext?: string,
    /** 起播即落位(毫秒):流转/带进度起播时把起点交给**这一次** cast,
     *  不再「先起播、再 seek」。AirPlay 的 seek 是完整重建会话,对 HiVi 这类
     *  单会话设备连续两次建会话会让第二次 RECORD 永久等待(2026-10-21 真机)。 */
    startPositionMs?: number,
    /** 本次播放归属用户(学习记录按用户隔离;不传则沿用队列已有归属)。 */
    ownerUserId?: string,
    /** honorStart=true:调用方明确指定了具体起点(流转 / 整队推送 / 按 songId 点播),
     *  即使下标为 0 也必须尊重,不得被 shuffle 的「整列表随机挑首」改写。
     *  不传时保持旧语义:startIndex<=0 视为整列表播放。 */
    opts?: { honorStart?: boolean },
  ): Promise<number> {
    playerId = stripPlayerPrefix(playerId);
    this.clearDisplayHold(playerId);
    // 组起播互斥:先停掉与本组共享成员的其他活跃组(避免两组同时出声)。
    await this.stopConflictingGroupsForStart(playerId);
    const mode = this.queues.get(playerId)?.playMode ?? "shuffle";
    const explicitStart =
      typeof startIndex === "number" && Number.isInteger(startIndex) && startIndex >= 0 && startIndex < items.length;
    const honorStart = opts?.honorStart === true && explicitStart;
    // 整列表播放 = 未给起点 / startIndex<=0（默认从第 1 首开始）。指定居中某首(>0)则尊重。
    // honorStart 时即使起点是第 0 首也按显式起点起播(流转/整队推送/点播第一首的确定性)。
    const listStart = !honorStart && !(typeof startIndex === "number" && Number.isInteger(startIndex) && startIndex > 0);
    // 整列表播放 + 随机模式 + 多于 1 首 → 由 smartShuffle buildOrder 选 head(见 setQueue freshShuffle);
    // 无歌单上下文/插件停用时 setQueue 回退 Fisher-Yates 后同样取序列头。
    const freshShuffle = listStart && mode === "shuffle" && items.length > 1;
    const idx = honorStart ? (startIndex as number) : (!listStart ? (startIndex as number) : 0);
    // 起播落位同样刷新可听采样(与 transport seek 同口径),避免首曲曲末外推用旧值。
    // 只在**带进度起播**(startPositionMs>0)时注入:从 0 起播时不写 pos=0 的假采样 ——
    // 那会让「曲目提前结束」(短曲/截断音源)在 advance 时按整首时长外推,凭空把显示
    // 按住几分钟;同时清掉上一首遗留采样,避免跨曲误用。
    {
      const item = idx >= 0 ? items[idx] : undefined;
      const dur = item ? this.knownDuration(item) : 0;
      const startSec = Math.max(0, (startPositionMs ?? 0) / 1000);
      if (dur > 0 && startSec > 0) this.lastPlaying.set(playerId, { pos: startSec, dur, at: Date.now(), songId: item?.songId });
      else this.lastPlaying.delete(playerId);
    }
    this.setQueue(playerId, items, idx, baseUrl, contentContext, ownerUserId, freshShuffle);
    if (!this.advancing.has(playerId)) {
      this.advancing.add(playerId);
      // 整队切换：第 7 参 queueSwitch=true，让 MA 起播前先清空旧队列与音频缓存。
      try { await this.playCurrent(playerId, baseUrl, startPositionMs, "direct", false, "forward", true); }
      finally { this.advancing.delete(playerId); }
      this.schedulePreProbe(playerId); this.schedulePrefetch(playerId);
    }
    // 返回**实际起播下标**（可能是服务端随机的），供路由如实回执。
    return this.queues.get(playerId)?.currentIndex ?? idx;
  }

  /** 用户从媒体库点某首歌 → 加入队列后"跳播"到该曲。即使处于随机模式也严格尊重
   *  指定索引(随机只作用于后续自动续播,显式"播这首歌"不应被随机化)。
   *  与 playFrom 的区别:playFrom 是**整队替换**并定位到起点,本方法只移动游标。 */
  async jumpTo(playerId: string, index: number, baseUrl: string): Promise<void> {
    playerId = stripPlayerPrefix(playerId);
    this.clearDisplayHold(playerId);
    const q = this.queues.get(playerId);
    if (!q) return;
    if (!Number.isInteger(index) || index < 0 || index >= q.items.length) return;
    // 跳播总是从 0 起播:删掉旧采样即可(理由同 playFrom 的 startPositionMs=0 分支),
    // 不能在 0 位置写假采样。
    this.lastPlaying.delete(playerId);
    if (this.advancing.has(playerId)) return;
    this.advancing.add(playerId);
    try {
      this.flushStudyProgress(playerId);
      q.currentIndex = index;
      q.isActive = true;
      q.ended = false;
      // 阶段 5 增量维护:跳播只定位 shufflePos 到目标曲在现有序列中的位置,不改剩余序列。
      // 目标 key 若不在当前序列(序列失效/目标被排除)才兜底重建并把当前曲钉到序列头。
      if (q.playMode === "shuffle") {
        if (Array.isArray(q.shuffleOrder) && q.shuffleOrder.length === q.items.length) {
          const keys = this.keysFor(q.items);
          const targetKey = keys[index];
          const targetPos = q.shuffleOrder.findIndex((oi) => keys[oi] === targetKey);
          if (targetPos >= 0) q.shufflePos = targetPos;
          else this.rebuildShuffle(q, { keepCurrent: true });
        } else {
          this.rebuildShuffle(q, { keepCurrent: true });
        }
      }
      await this.playCurrent(playerId, baseUrl);
      this.persist(playerId);
      this.emit("queue_changed", playerId, this.snapshot(playerId));
      this.schedulePreProbe(playerId); this.schedulePrefetch(playerId);
    } finally {
      this.advancing.delete(playerId);
    }
  }

  setPlayMode(playerId: string, mode: PlayMode): void {
    playerId = stripPlayerPrefix(playerId);
    const q = this.queues.get(playerId); if (!q) return;
    const wasShuffle = q.playMode === "shuffle";
    q.playMode = mode;
    if (mode === "shuffle") {
      const hasUsable =
        Array.isArray(q.shuffleOrder) && q.shuffleOrder.length > 0 && q.shuffleOrder.length <= q.items.length && q.shuffleLen === q.items.length;
      if (!wasShuffle || !hasUsable) {
        // 切到 shuffle:按当前曲锚定重算,不复用旧序列/旧游标(文档 3.4/line 519)。
        if (q.items.length > 0) {
          this.rebuildShuffle(q, { keepCurrent: q.currentIndex >= 0 });
          if (q.currentIndex < 0) {
            q.currentIndex = q.shuffleOrder?.[0] ?? 0;
            q.shufflePos = 0;
          }
        } else {
          q.shuffleOrder = undefined;
          q.shufflePos = undefined;
          q.shuffleLen = 0;
        }
      } else {
        // 已是 shuffle 且序列可用:保持既有序列(仅补缺失/过期)。
        this.ensureShuffleForLookahead(q);
      }
    } else {
      // 离开 shuffle:清空序列,避免下次切回复用旧游标/跨队列同长度误用。
      q.shuffleOrder = undefined;
      q.shufflePos = undefined;
      q.shuffleLen = 0;
    }
    this.persist(playerId);
    this.emit("queue_changed", playerId, this.snapshot(playerId));
    // 改播放模式 → 窗口位置整体重算。**重算 ≠ 重探**:已探过的曲直接复用缓存,
    // 只补缺口。同时清掉枯竭冷却 —— 队列构成/顺序变了,旧的"大面积无源"结论作废。
    getPreProbeScheduler().clearCooldown(playerId);
    this.schedulePreProbe(playerId); this.schedulePrefetch(playerId);
  }

  async next(playerId: string, baseUrl: string): Promise<void> {
    playerId = stripPlayerPrefix(playerId);
    this.clearDisplayHold(playerId);
    const q = this.queues.get(playerId); if (!q) return;
    const idx = this.pickNext(q, false);
    if (idx === -1) { this.markEnded(playerId); return; }
    if (this.advancing.has(playerId)) return;
    this.advancing.add(playerId);
    try { this.flushStudyProgress(playerId); q.currentIndex = idx; q.ended = false; q.isActive = true; await this.playCurrent(playerId, baseUrl, undefined, "direct", true); this.persist(playerId); this.emit("queue_changed", playerId, this.snapshot(playerId)); this.schedulePreProbe(playerId); this.schedulePrefetch(playerId); }
    finally { this.advancing.delete(playerId); }
  }

  async prev(playerId: string, baseUrl: string): Promise<void> {
    playerId = stripPlayerPrefix(playerId);
    this.clearDisplayHold(playerId);
    const q = this.queues.get(playerId); if (!q) return;
    if (this.advancing.has(playerId)) return;
    this.advancing.add(playerId);
    try {
      this.flushStudyProgress(playerId);
      q.isActive = true; q.ended = false;
      if (q.playMode === "one") {
        await this.playCurrent(playerId, baseUrl, undefined, "direct", true);
      } else {
        // 刻意**不**调 ensureShuffleReady：它只在「序列长度 ≠ 队列长度」时 rebuildShuffle
        // (keepCurrent ⇒ 当前曲顶到序列头)，而重建恰好让「上一首」无路可退。
        // 序列未就绪的情形由 prevPlayableTarget 自己退化成顺序回溯。
        const target = this.prevPlayableTarget(q);
        if (!target) {
          // 反向方向已没有可播曲（order 到头部 / shuffle 到序列头）：保持当前播放不动。
          // 旧实现这里仍会 playCurrent —— 等于把当前曲从头再播一遍，正是
          // 2026-12-12 用户报的「点上一首却从头播当前曲」。
          log.info(`[QueueController][prev] ${playerId}: 反向无可播曲，保持当前曲 idx=${q.currentIndex}`);
        } else {
          q.currentIndex = target.index;
          if (target.shufflePos !== undefined) q.shufflePos = target.shufflePos;
          // skipDir="backward"：落点若在起播时才被现场判死，跳过循环必须继续往回找，
          // 不能沿用前进方向的 pickNext（那会绕回当前曲）。
          await this.playCurrent(playerId, baseUrl, undefined, "direct", true, "backward");
        }
      }
      this.persist(playerId); this.emit("queue_changed", playerId, this.snapshot(playerId));
      this.schedulePreProbe(playerId); this.schedulePrefetch(playerId);
    } finally { this.advancing.delete(playerId); }
  }

  /** prev 的落点：沿**反向**方向找最近一首未判死的曲目（跳过死歌）。
   *
   *  2026-12-12 用户实测：点「上一首」听到的是当前曲从头再播一遍。根因是旧实现
   *  只做 `currentIndex--` / `shufflePos--`，若那一格是已判死曲，`playCurrentInner`
   *  的跳过循环只能朝**前进方向**（`pickNext(q,false)`）找可播位置，于是又落回
   *  当前曲。用户定稿语义：**上一首 = 上一首真实可播的曲，不含死歌**。
   *
   *  边界（与既有语义保持一致）：
   *    • 只认本机已有判死结论；`unknown`/`transient` 仍当可播（不擅自放逐，交起播时现场判）；
   *    • order 到头部**不绕回**（返回 null，调用方保持当前播放不动）；
   *    • all 到头部绕到队尾继续反向找（跳过当前曲本身）；
   *    • shuffle 按 `shuffleOrder` 反向走，并回传新的 shufflePos —— 否则下次 prev
   *      会重复停在同一个死歌格上；
   *    • shuffle 的序列未就绪 / pos 错位时退化为顺序回溯，**不重洗**（见分支内注释）。
   */
  private prevPlayableTarget(q: QueueData): { index: number; shufflePos?: number } | null {
    const n = q.items.length;
    if (n === 0) return null;
    const playable = (i: number): boolean => {
      const it = q.items[i];
      return !!it && !this.isSongUnplayable(it.songId);
    };
    if (q.playMode === "shuffle") {
      const order = q.shuffleOrder || [];
      // ① 序列与队列未对齐（从未洗牌 / 增删曲后过期）⇒ 退回顺序语义反向前一首。
      //    此处**绝不** rebuildShuffle：重建后当前曲被顶到序列头 pos=0，反向无位置，
      //    用户点「上一首」会毫无反应。保留旧序列，等下一次真正 next 时再重洗。
      if (q.shuffleLen !== n || order.length === 0 || order.length > n) {
        for (let i = q.currentIndex - 1; i >= 0; i--) if (playable(i)) return { index: i };
        return null;
      }
      // ② shufflePos 与 currentIndex 可能错位：跳播(jumpTo 虽会重建)、MA 自切对账、
      //    以及旧版「只同步 currentIndex 不挪 pos」的历史状态都会留下旧 pos。
      //    与 applyNativeAlign 同口径 —— 先信 pos，位置对不上就以序列中实际位置为准。
      const pos0 = q.shufflePos ?? -1;
      const at = order[pos0] === q.currentIndex ? pos0 : order.indexOf(q.currentIndex);
      if (at < 0) {
        for (let i = q.currentIndex - 1; i >= 0; i--) if (playable(i)) return { index: i };
        return null;
      }
      // ③ 沿序列反向找最近可播；到头不绕回（与「已在序列头部:不绕回」既有语义一致）。
      for (let p = at - 1; p >= 0; p--) {
        const idx = order[p];
        if (idx !== undefined && playable(idx)) return { index: idx, shufflePos: p };
      }
      return null;
    }
    for (let i = q.currentIndex - 1; i >= 0; i--) if (playable(i)) return { index: i };
    if (q.playMode === "all") {
      for (let i = n - 1; i >= 0; i--) {
        if (i === q.currentIndex) continue;
        if (playable(i)) return { index: i };
      }
    }
    return null;
  }


  /** opts.skipDeviceStop(E3):只清服务端队列,不下发设备端 Stop。
   *  用于「桥刚接管同 host AirPlay」后卡片对源端 DLNA 的 reset —— 设备端 Stop 会
   *  让固件输入仲裁把通路顶回 DLNA(RTSP 活着、timing 照答,但音频不渲染,240 实证)。 */
  clear(playerId: string, opts?: { skipDeviceStop?: boolean; skipMediaClear?: boolean }): void {
    playerId = stripPlayerPrefix(playerId);
    this.clearDisplayHold(playerId);
    // 清队列前把当前学习音频的最后位置落库(记录不依赖控制端是否还活着)。
    this.flushStudyProgress(playerId);
    this.flowOwned.delete(playerId); // 队列清空 → 进行中的 flow 会话作废
    this.queueClock.delete(playerId); // 队列侧时钟随队列一起作废
    this.startEntryKey.delete(playerId); // 队列清空 → 起播项身份作废
    const q = this.queues.get(playerId); if (!q) return;
    // 清空队列同时停止实际播放(dlna=stopDevice,group=扇出各成员)。
    // 成员设备个人清空不打断归属的进行中群组播放。
    if (!opts?.skipDeviceStop && !this.isMemberOfActiveGroup(playerId)) {
      this.players.get(playerId)?.stop().catch(() => {});
    }
    q.items = []; q.currentIndex = -1; q.isActive = false; q.ended = false;
    q.ownerUserId = undefined; // 队列清空 → 归属用户一并失效,避免下次队列串记录
    q.shuffleOrder = []; q.shufflePos = -1; q.shuffleLen = 0;
    // 清队列同时清掉设备端的媒体缓存,避免 status 返回上一首残留(组场景清各成员)。
    // skipMediaClear:流转源端已被目标接管时只清队列数据,不能把目标端正在显示的
    // 媒体(同一成员)一并抹掉。
    // [A3 2026-12-10] `clearCurrentMedia`（native DLNA 的设备媒体台账）随子树删除：
    // MA-Only 下当前曲一律由 MA player 状态 + MF 权威队列派生，没有本进程台账可清。
    // 队列清空 → 预探测状态一并清掉。必须赶在发快照**之前**,
    // 否则下发的快照还带着已失效的 exhausted 提示。
    getPreProbeScheduler().clear(playerId);
    this.persist(playerId);
    this.emit("queue_changed", playerId, this.snapshot(playerId));
    // 媒体已清空:显式推送,让所有客户端(HA 卡片/Web)立即清掉封面/歌词/进度,
    // 不必等下一轮 status 轮询自愈。skipMediaClear 时不推(目标端仍在显示)。
    if (!opts?.skipMediaClear) this.emit("media_changed", playerId, undefined);
    // 清队列同时取消该目标的定时暂停(队列都没了,timer 失效)。
    this.clearSleepTimer(playerId);
  }

  /** 队列版本号(单调递增):客户端据此判断「队列是否真的变了」,见 QueueSnapshot.revision。 */
  queueRevision(playerId: string): number {
    return this.queueRevisions.get(stripPlayerPrefix(playerId)) ?? 0;
  }

  snapshot(playerId: string): QueueSnapshot {
    playerId = stripPlayerPrefix(playerId);
    const q = this.queues.get(playerId);
    // 可听显示延迟持有期间:队列内部已经切到下一首(用于预取/预探测),但**对外显示**
    // 必须还是旧曲 —— 直到旧曲真正播完才放开(见 DisplayHold 注释)。
    const hold = this.displayHold.get(playerId);
    return {
      items: q?.items || [],
      currentIndex: hold ? hold.index : (q?.currentIndex ?? -1),
      playMode: q?.playMode || "shuffle",
      isActive: q?.isActive || false,
      ended: q?.ended || false,
      // 队列版本号:客户端轮询 /status 比对它,只有变了才拉 /queue(4.12.9)。
      revision: this.queueRevision(playerId),
      // 权威洗牌序列随快照下发,客户端只做镜像(见 QueueSnapshot 文档)。
      shuffleOrder: q?.shuffleOrder || [],
      shufflePos: hold ? hold.shufflePos : (q?.shufflePos ?? -1),
      // 预探测状态位(仅 Web 端消费;HA 卡片不读该字段 → 天然不显示)。
      preProbe: getPreProbeScheduler().status(playerId),
      // 倍速(2026-11-14):权威在服务端注册表,下发仅供各端回显。
      speed: getPlaybackSpeed(playerId),
    };
  }

  // ==================== 可听显示延迟（4.11.12 A 方案） ====================

  /** 设持有:显示按住旧曲,直到 `until`(可听结束)或硬顶 `releaseAt`。 */
  private setDisplayHold(
    id: string,
    index: number,
    item: QueueItem,
    duration: number,
    remainSec: number,
    posAtSet: number,
    shufflePos: number,
  ): void {
    this.clearDisplayHold(id, true); // 先摘旧持有(不发事件)
    const now = Date.now();
    // 倍速:remainSec 是**内容秒**,设备按 speed 倍速播完这段尾料,墙钟时长 = 内容秒/speed。
    // 不折算的直接后果(2026-11-14 240 巡检):2x 下按 1x 时长持有,声音早进下一首,
    // 进度条还在旧曲爬 —— 倍速越高滞后越大。
    const speed = getPlaybackSpeed(id);
    const wallRemainMs = (Math.max(0, remainSec) * 1000) / (speed > 0 ? speed : 1);
    // 可听显示延迟的观测点(2026-11-20):封面/歌名提不提前切,全看这条 hold 是否设上。
    log.info(
      `[QueueController][display-hold] ${id}: 旧曲「${item.title ?? "-"}」还可听 ` +
        `${remainSec.toFixed(1)}s(内容)/${(wallRemainMs / 1000).toFixed(1)}s(墙钟)` +
        ` posAtSet=${posAtSet.toFixed(1)} idx=${index}`,
    );
    const until = now + wallRemainMs;
    const hold: DisplayHold = {
      index,
      item,
      duration,
      until,
      // [2026-11-20] 硬顶 = 旧曲可听尾 + 新曲启动宽限。实测自然换歌:旧曲尾 8.5s +
      //   新曲 BUFFERING 起播 ≈8.5s ⇒ 从设 hold 到真正出声约 17s。原来只 +5s(总 13.5s),
      //   会在新曲出声前 3s 就放开封面(用户报「上一首没播完就切封面」的残余 3 秒)。
      //   正常路径由 maybeReleaseDisplayHold(新曲 position 重新从小值走)提前放开,
      //   这里只做兜底,放宽到 20s 不会让封面多停留(判据通常先命中,最多晚一个 poll 周期)。
      releaseAt: until + 20000,
      posAtSet,
      setAt: now,
      speed,
      shufflePos,
      timer: null,
    };
    hold.timer = setTimeout(() => {
      if (this.displayHold.get(id) === hold) this.clearDisplayHold(id, false, "hard-timeout");
    }, Math.max(0, hold.releaseAt - now) + 1);
    // [2026-11-21] 封面切换时延:此前只靠 5s 轮询发现「设备已进入新曲」,实测新曲出声后
    //   **3.1s** 封面才切(用户报「切歌时切换不够及时」)。这里起一个只做 hold 释放判定的
    //   轻量轮询(400ms):它不写 lastPos/lastPlaying、不调 handleDecision,因此不会影响
    //   切歌判定(避免再踩「poll 侧再造触发器」的链式跳歌)。
    hold.watchTimer = setInterval(() => {
      if (this.displayHold.get(id) !== hold) return;
      void (async () => {
        try {
          const st = await this.players.get(id)?.pollState();
          if (st) this.maybeReleaseDisplayHold(id, st);
        } catch { /* 读不到不影响主轮询 */ }
      })();
    }, 400);
    hold.watchTimer?.unref?.();
    hold.timer.unref?.();
    this.displayHold.set(id, hold);
    log.info(
      `[QueueController][display-hold] ${id}: 旧曲 idx=${index} song=${item.songId} 还可听 ${remainSec.toFixed(1)}s(显示延迟到 +${Math.round(until - now)}ms,硬顶 +${Math.round(hold.releaseAt - now)}ms)`,
    );
  }

  /** 解析「设备是否已进入新曲」,满足即放开显示并广播新快照。
   *  判据:新曲 position 从 0 重新走 ⇒ `position > 0 && position < posAtSet`(旧曲位置已接近曲末)。
   *  硬顶兜底放在 setDisplayHold 的定时器里。 */
  /** 把一次采样广播到 ws(EventManager 的 `state_changed`)。
   *  sendspin 组**从不发**这个事件(只有 DLNA GENA 会发),于是 App/Web/HA 三个界面
   *  都只能靠轮询:HA 30s、App 数秒 ⇒「切歌后新曲进度不是从 00 开始」。
   *  这里在每次轮询后补发一次,让状态推送这条链对 sendspin 组也成立。 */
  broadcastState(deviceId: string, state: any): void {
    if (!state) return;
    void import("../dlnaEventing.js")
      .then(({ getEventManager }) => {
        getEventManager().emit("state_changed", deviceId, {
          ...state,
          // ws 侧按 `state`(字符串)下发;PlayerState 里叫 playbackState。
          state: state.playbackState ?? state.state,
        });
      })
      .catch(() => { /* 事件层不可用不影响播放 */ });
  }

  /** 事件驱动地放开显示持有(泵上报「新曲真正出声」时调用)。
   *  与 maybeReleaseDisplayHold 的区别:不依赖任何采样,RPC 一到就放开,
   *  把「封面/进度切到新曲」的时延从 1~2s 压到毫秒级。 */
  releaseDisplayHold(playerId: string, reason: string): void {
    this.clearDisplayHold(stripPlayerPrefix(playerId), false, reason);
  }

  private maybeReleaseDisplayHold(deviceId: string, state: any): void {
    const hold = this.displayHold.get(deviceId);
    if (!hold) return;
    const pos = state?.position;
    if (typeof pos === "number" && pos > 0 && pos < hold.posAtSet) {
      this.clearDisplayHold(deviceId, false, `设备已进入新曲(pos=${pos.toFixed(1)})`);
    }
  }

  /** 清除持有。silent=true 用于「设新持有前先摘旧」「非 advance 分支」—— 不广播,
   *  避免多打一拍快照;真正放开时广播 queue_changed 并让客户端重拉状态。 */
  private clearDisplayHold(id: string, silent = false, reason = "released"): void {
    const hold = this.displayHold.get(id);
    if (!hold) return;
    this.displayHold.delete(id);
    if (hold.timer) clearTimeout(hold.timer);
    if (hold.watchTimer) clearInterval(hold.watchTimer);
    if (silent) return;
    log.info(`[QueueController][display-hold] ${id}: 放开显示(${reason}) → idx=${this.queues.get(id)?.currentIndex ?? -1}`);
    // 放开瞬间立刻推一次状态:此刻新曲刚出声(position≈0),界面能马上从 00:00 起走;
    // 否则要等下一次轮询(HA 30s / App 数秒)才看到,表现为"新曲不是从 00 开始"。
    // audible-started 由泵侧事件驱动,调用方会广播精确的起播值(0/seek 目标);
    //   这里再补一次采样反而会把那个精确值覆盖成 1~2s 的轮询读数。
    if (reason !== "audible-started") {
      void (async () => {
        try {
          const st = await this.players.get(id)?.pollState();
          if (st) this.broadcastState(id, st);
        } catch { /* 读不到就靠下一轮轮询 */ }
      })();
    }
    this.emit("queue_changed", id, this.snapshot(id));
    // 状态类出口(WS state / peers status)由客户端重拉;DLNA 设备用 player_refresh
    // 触发一次主动刷新。动态 import 防 QueueController ↔ eventing 的加载环。
    void import("../dlnaEventing.js")
      .then(({ getEventManager }) => getEventManager().emit("player_refresh", id, { reason: "display_hold_released" }))
      .catch(() => { /* 刷新通道不可用:客户端轮询兜底 */ });
  }

  /** 对外**状态出口**用的覆盖:持有期间返回旧曲媒体 + 按可听时间轴外推的位置/时长。
   *  无持有返回 undefined(= 各出口保持原有取值)。 */
  displayHoldState(playerId: string):
    | { media: { songId: string; title: string; artist?: string; album?: string; coverArt?: string }; position?: number; duration: number }
    | undefined {
    const id = stripPlayerPrefix(playerId);
    const hold = this.displayHold.get(id);
    if (!hold) return undefined;
    // 位置按「设持有时的位置 + 已流逝墙钟 × 倍速」外推(内容秒)。
    // 用 until/remain 反推只适用于 1x;倍速下旧曲尾按 speed 播,进度也必须按 speed 走。
    const elapsedSec = (Date.now() - hold.setAt) / 1000;
    const position = Math.max(0, Math.min(hold.duration, hold.posAtSet + elapsedSec * hold.speed));
    // [2026-11-20] 进度冻结只在「旧曲确实还有内容没响完」期间成立(now < until)。
    //   硬顶放宽到 +20s 后,旧曲 8.3s 就响完了,若还继续冻结,进度条/歌词会卡在曲末
    //   十几秒而声音早已进了新曲 —— 用户报的「歌词进度全是落后的」。
    //   媒体仍持有到新曲出声,所以封面不会提前切;进度到点就交还给真实值。
    // [2026-11-20] 冻结进度的窗口 = 「旧曲还有内容没响完」**或**「队列还没前进」。
    //   只看 until 会留一个 2 秒空档:泵的内容轴已进新曲(position 归 0/dur=新曲),
    //   而队列 advance 还差一个 poll 周期才发生(currentIndex 仍是旧曲) —— 实测
    //   22:36:02 出现 status=0/183 而 queue=清明雨上(219) 的错配。
    //   补上「队列未前进就继续按旧曲显示」,两个出口就始终同曲同进度。
    const q = this.queues.get(id);
    const queueAdvanced = !q || q.currentIndex !== hold.index;
    const audible = Date.now() < hold.until || !queueAdvanced;
    // [2026-11-27] 旧曲内容已响完且队列已前进 ⇒ **整个 hold 失效**,而不是只交还 position。
    //   只交还 position 会留下「旧曲封面 + 新曲 position(0)」的错配:240 实测 2026-11-27
    //   02:51:37 出口给出 pos=221 → 0 / dur=226 → 225 而 media 仍是旧曲,UI 上就是
    //   「进度条突然归零但歌名没变」。整条放开后 media/position/duration 同源于新曲,
    //   交接处是一次干净的切歌(封面比出声早不足 1s,不可察)。
    //   注意判据仍是 audible(内容还有没有没响完)——「上一首没播完就切封面」的老问题
    //   不会回来:那时 audible 为 true,media 照旧持有。
    if (!audible) return undefined;
    return {
      media: {
        songId: hold.item.songId,
        title: hold.item.title || "未知",
        artist: hold.item.artist,
        album: hold.item.album,
        coverArt: hold.item.coverArt,
      },
      position,
      duration: hold.duration,
    };
  }

  // ==================== flow mode（P3-1：把队列连续曲目拼成一条不间断流） ====================
  // 出流侧（`/rest/dlna/stream/:token`、`/rest/stream?flow=1`）在起会话 / 结束时调用下面
  // 三个方法。它们只动队列状态,不发任何传输指令 —— 设备拉的就是同一条流。

  /** 标记/解除「该设备正由 flow 会话驱动」。会话结束（含客户端断开）必须传 false。 */
  setFlowOwned(playerId: string, owned: boolean): void {
    const id = stripPlayerPrefix(playerId);
    if (owned) this.flowOwned.add(id);
    else this.flowOwned.delete(id);
  }

  isFlowOwned(playerId: string): boolean {
    return this.flowOwned.has(stripPlayerPrefix(playerId));
  }

  /**
   * flow 会话走到第 `index` 首：静默把队列位置推过去。
   *
   * 调用时机是**可听位置跨过曲目边界**（出流路由用播放端真实进度/编码器内容
   * 时间轴换算），不是「开始编码下一首」那一刻 —— 后者会提前一个交叉淡入窗口
   * 广播快照，Web/HA 卡片就会在上一首还没放完时显示下一首。
   *
   * 为什么"静默"：设备拉的是同一条流，重投 `SetAVTransportURI` 会打断正在播的流
   * （听感就是每次切歌都断一次）。所以这里只改 `currentIndex` 并广播快照，
   * 让 Web / HA / 客户端跟上真实播放位置（ICY 元数据不经过这里，仍在生成边界）。
   * 越界（播放途中队列被用户改短）直接忽略，避免把位置推到不存在的曲目上。
   */
  flowAdvance(playerId: string, index: number): void {
    const id = stripPlayerPrefix(playerId);
    const q = this.queues.get(id);
    if (!q || index < 0 || index >= q.items.length) return;
    if (q.currentIndex === index && !q.ended) return;
    q.currentIndex = index;
    q.ended = false;
    this.persist(id);
    this.emit("queue_changed", id, this.snapshot(id));
    this.schedulePreProbe(id); this.schedulePrefetch(id);
  }

  /** Append items without switching playback. If the queue was empty, start
   *  playing from the first appended item. 对照原 QueueManager.enqueue。 */
  async enqueue(playerId: string, items: QueueItem[], baseUrl: string, ownerUserId?: string): Promise<void> {
    playerId = stripPlayerPrefix(playerId);
    let q = this.queues.get(playerId);
    if (!q) {
      q = { items: [], currentIndex: -1, playMode: "shuffle", isActive: false, ended: false };
      this.queues.set(playerId, q);
    }
    if (ownerUserId) q.ownerUserId = ownerUserId;
    // 增量维护(加歌插游标后):记录入队前的序列,新曲 push 到 items 队尾(既有下标不变),
    // 只把新下标插进 shuffleOrder 的游标后 —— 下一首即播,不整体重排。
    const keysBefore = this.keysFor(q.items);
    const orderBefore = Array.isArray(q.shuffleOrder) ? q.shuffleOrder.slice() : null;
    const posBefore = q.shufflePos ?? -1;
    const base = q.items.length;
    q.items.push(...items);
    this.ensureEntryKeys(q.items); // 新条目补齐稳定 entryKey(随 items_json 持久化)
    const newIdx = items.map((_, i) => base + i);
    if (q.currentIndex < 0 && q.items.length > 0) {
      q.currentIndex = 0;
      q.isActive = true;
      q.ended = false;
      this.noteStartEntry(playerId, q); // 空队列首次入队 = 本次起播项
      await this.playCurrent(playerId, baseUrl);
    }
    if (q.playMode === "shuffle" && orderBefore && orderBefore.length === keysBefore.length
        && q.items.length > 0) {
      const at = Math.min(Math.max(posBefore + 1, 0), orderBefore.length);
      q.shuffleOrder = [...orderBefore.slice(0, at), ...newIdx, ...orderBefore.slice(at)];
      q.shuffleLen = q.items.length;
      // 当前曲不变 → shufflePos 不变(新曲排在它后面,下一首即播)。
    } else {
      // 空队列/序列不合法 → 兜底重建,预探测前先物化。
      this.ensureShuffleForLookahead(q);
    }
    this.persist(playerId);
    this.emit("queue_changed", playerId, this.snapshot(playerId));
    this.schedulePreProbe(playerId); this.schedulePrefetch(playerId);
  }

  /** Remove a single item by index and keep playback coherent. 对照原
   *  QueueManager.removeAt:删的是当前项则续播同 index 的下一首。
   *
   *  **2026-09-11 起它只服务「用户主动删歌」** —— 播放链路的坏源不再走摘除,
   *  改为留队列 + 短 TTL 跳过(见 playCurrent)。长度变化必须重算洗牌序,
   *  故一并触发预探测窗口重算。 */
  removeAt(playerId: string, index: number, baseUrl: string): void {
    playerId = stripPlayerPrefix(playerId);
    this.clearDisplayHold(playerId);
    const q = this.queues.get(playerId); if (!q) return;
    if (index < 0 || index >= q.items.length) return;
    if (index === q.currentIndex) this.flushStudyProgress(playerId);
    // 增量维护(删歌删 key 重映射):在 splice 前按 entryKey 精确移除被删条目并重映射
    // 剩余下标,不整体重排 —— 用户删歌后其余歌曲的相对播放顺序应保持不变。
    this.ensureEntryKeys(q.items); // entryKey 协议:老队列无 key 先补发
    const keysBefore = this.keysFor(q.items);
    const removedKey = keysBefore[index];
    const orderBefore = Array.isArray(q.shuffleOrder) ? q.shuffleOrder.slice() : null;
    const posBefore = q.shufflePos ?? -1;
    q.items.splice(index, 1);
    if (index < q.currentIndex) {
      q.currentIndex--;
    } else if (index === q.currentIndex) {
      if (q.items.length === 0) {
        q.currentIndex = -1;
        q.isActive = false;
        q.ended = true;
      } else if (q.currentIndex >= q.items.length) {
        q.currentIndex = q.items.length - 1;
      }
      this.playCurrent(playerId, baseUrl).catch(() => {});
    }
    // shuffle 序增量维护:仅当旧序列合法(长度匹配)时按 key 重映射;否则惰性重建。
    if (q.playMode === "shuffle" && orderBefore && orderBefore.length === keysBefore.length
        && q.items.length > 0) {
      const keysAfter = this.keysFor(q.items);
      const idxAfter = new Map<string, number>();
      keysAfter.forEach((k, i) => { if (!idxAfter.has(k)) idxAfter.set(k, i); });
      const remapped: number[] = [];
      for (const oi of orderBefore) {
        const k = keysBefore[oi];
        if (k === removedKey) continue;     // 被删条目 → 从序列移除
        const ni = idxAfter.get(k);
        if (ni !== undefined && !remapped.includes(ni)) remapped.push(ni);
      }
      // 游标:按当前曲 key 重新定位(删的若在已播区,游标前移一位)。
      const curKey = q.currentIndex >= 0 ? keysAfter[q.currentIndex] : undefined;
      const curPos = curKey !== undefined ? remapped.indexOf(idxAfter.get(curKey) ?? -1) : -1;
      q.shuffleOrder = remapped;
      q.shuffleLen = q.items.length;
      q.shufflePos = curPos >= 0 ? curPos : Math.max(-1, Math.min(posBefore, remapped.length - 1));
    } else {
      // 长度变了 → 洗牌序失效;预探测前先物化。
      this.ensureShuffleForLookahead(q);
    }
    this.persist(playerId);
    this.emit("queue_changed", playerId, this.snapshot(playerId));
    this.schedulePreProbe(playerId); this.schedulePrefetch(playerId);
  }

  /** 拖拽排序:搬移一条,当前播放曲目下标跟随到新位置(不打断播放)。
   *
   *  阶段 5 增量维护:shuffle 模式下「只按拖拽结果重排剩余未播序列」——
   *  游标及已播部分(序列头..shufflePos)保持不动,把 items 的新顺序映射到
   *  未播段即可,不整体重算(不调 buildOrder)。下次重算时机(新建/切 shuffle/
   *  一轮播完)才恢复智能顺序。 */
  reorder(playerId: string, from: number, to: number): void {
    playerId = stripPlayerPrefix(playerId);
    const q = this.queues.get(playerId); if (!q) return;
    if (from < 0 || from >= q.items.length || to < 0 || to >= q.items.length || from === to) return;
    this.ensureEntryKeys(q.items); // entryKey 协议:老队列无 key 先补发
    const keysBefore = this.keysFor(q.items);
    const orderBefore = Array.isArray(q.shuffleOrder) ? q.shuffleOrder.slice() : null;
    const posBefore = q.shufflePos ?? -1;
    const currentKeyBefore = q.currentIndex >= 0 ? keysBefore[q.currentIndex] : undefined;
    const moved = q.items[from];
    q.items.splice(from, 1);
    q.items.splice(to, 0, moved);
    const keysAfter = this.keysFor(q.items);
    // 当前播放曲目按**身份**重新定位:拖的不是当前曲时保持当前曲不变(旧实现用
    // indexOf(moved) 会在拖其它曲时把当前曲错切到被拖曲)。
    q.currentIndex = currentKeyBefore !== undefined ? keysAfter.indexOf(currentKeyBefore) : -1;
    if (q.currentIndex < 0 && q.items.length > 0) q.currentIndex = Math.max(0, Math.min(to, q.items.length - 1));
    // 长度未变,但「下标 → 歌曲」的映射变了。shuffle 下增量重映射未播段,保持游标与已播不动。
    if (q.playMode === "shuffle" && orderBefore && orderBefore.length === keysBefore.length
        && q.items.length > 0) {
      const idxAfter = new Map<string, number>();
      keysAfter.forEach((k, i) => { if (!idxAfter.has(k)) idxAfter.set(k, i); });
      // 已播段 = 序列头..游标(含当前曲),不参与重排。
      const playedIdx = new Set<number>();
      for (let p = 0; p <= posBefore && p < orderBefore.length; p++) {
        const k = keysBefore[orderBefore[p]];
        const ni = idxAfter.get(k);
        if (ni !== undefined) playedIdx.add(ni);
      }
      // 未播段按 items 新顺序排列(index 升序且不在已播集合中)。
      const remaining: number[] = [];
      for (let i = 0; i < q.items.length; i++) if (!playedIdx.has(i)) remaining.push(i);
      // 保持已播段的原播放顺序,拼接新未播段。
      const head: number[] = [];
      for (let p = 0; p <= posBefore && p < orderBefore.length; p++) {
        const k = keysBefore[orderBefore[p]];
        const ni = idxAfter.get(k);
        if (ni !== undefined && !head.includes(ni)) head.push(ni);
      }
      const cursorKey = keysAfter[q.currentIndex];
      const cursorNewIdx = idxAfter.get(cursorKey) ?? -1;
      const newPos = head.indexOf(cursorNewIdx);
      q.shuffleOrder = [...head, ...remaining];
      q.shuffleLen = q.items.length;
      q.shufflePos = newPos >= 0 ? newPos : Math.max(0, head.length - 1);
    } else if (q.playMode === "shuffle") {
      // 序列不合法 → 兜底整体重建(保留当前曲在序列头)。
      this.rebuildShuffle(q, { keepCurrent: true });
    }
    this.persist(playerId);
    this.emit("queue_changed", playerId, this.snapshot(playerId));
    this.schedulePreProbe(playerId); this.schedulePrefetch(playerId);
  }

  /** Mark a device inactive without clearing the queue. 对照原 QueueManager.deactivate。 */
  deactivate(playerId: string): void {
    playerId = stripPlayerPrefix(playerId);
    this.flowOwned.delete(playerId); // 停投 → flow 会话由出流侧 abort（这里先摘所有权）
    this.queueClock.delete(playerId); // 停止投递 → 时钟基准失效
    const q = this.queues.get(playerId); if (!q) return;
    q.isActive = false;
    this.persist(playerId);
    this.emit("queue_changed", playerId, this.snapshot(playerId));
  }

  /** 用户主动停止(HA 的 turn_off / media_stop,Web 的停止按钮)。
   *
   *  必须冻结队列自动推进,否则:设备收到 Stop 后进入 STOPPED,PlaybackTracker
   *  看到 PLAYING→IDLE 且队列还有下一首,会判定"这首自然放完了"从而 advance,
   *  于是用户刚停下就自动蹦出下一首。对照 announce 的处理(见 announce.ts 注释 2)。
   *
   *  与 markEnded 的区别:这里 ended 保持 false —— 队列是被用户按停的,不是播完的,
   *  items 与 currentIndex 原样保留,随后 resumePlayback() 可原地续上。
   *  resetTracker 清掉 prev 状态,避免冻结前后的残留迁移在下次播放时再触发 advance。 */
  stopPlayback(playerId: string): void {
    playerId = stripPlayerPrefix(playerId);
    // 播放结束（用户停止 / 流转源端停止 / 冲突组被停）：立即回收该播放器的预取桶与内存，
    // 不等 10 分钟桶 TTL / membuf 10 分钟 TTL（2026-12-01 用户要求）。
    try { releasePrefetchBucket(playerId); } catch { /* 回收失败不影响停止 */ }
    this.clearDisplayHold(playerId);
    this.flowOwned.delete(playerId); // 用户停止 → 会话由出流侧 abort
    this.queueClock.delete(playerId); // 用户停止 → 时钟基准失效(恢复时按 lastPos 重锚)
    const q = this.queues.get(playerId);
    this.ctrls.get(playerId)?.resetTracker(this.players.get(playerId)?.playerId ?? playerId);
    if (!q || !q.isActive) return;
    q.isActive = false;
    this.persist(playerId);
    this.emit("queue_changed", playerId, this.snapshot(playerId));
  }

  /**
   * 关停(SIGTERM)尾声:把关停前活跃的队列重新标记为 active 并落库。
   * 停机流程要发 stop/TEARDOWN,队列可能在过程中被标记 inactive(is_active=0 落库),
   * 那会让下次启动的「自动续播」因为 activeDevices() 为空而静默跳过
   * (index.ts 启动 +10s 的 resumeActive / 组 watchdog 都依赖 isActive)。
   * 这里按关停前的快照原样恢复。
   */
  retainActiveQueues(ids: string[]): void {
    for (const raw of ids) {
      const id = stripPlayerPrefix(raw);
      const q = this.queues.get(id);
      if (!q || q.isActive || q.items.length === 0) continue;
      q.isActive = true;
      this.persist(id);
    }
  }

  /** 停止后再次点播放:解冻自动推进,让这首播完还能续下一首。
   *  仅在队列"被按停"(有当前曲且未播完)时恢复;自然播完的队列不复活。 */
  resumePlayback(playerId: string): void {
    playerId = stripPlayerPrefix(playerId);
    this.clearDisplayHold(playerId);
    const q = this.queues.get(playerId); if (!q) return;
    if (q.isActive || q.ended) return;
    if (q.currentIndex < 0 || q.items.length === 0) return;
    q.isActive = true;
    this.persist(playerId);
    this.emit("queue_changed", playerId, this.snapshot(playerId));
  }

  // ==================== 服务器端定时暂停（sleep timer） ====================
  /** 设置该播放目标的定时暂停。durationMs(ms) 后立即暂停;重复调用会重置为新时长。 */
  setSleepTimer(playerId: string, durationMs: number): void {
    playerId = stripPlayerPrefix(playerId);
    this.clearSleepTimer(playerId);
    const deadline = Date.now() + Math.max(0, durationMs);
    const timer = setTimeout(() => {
      this.sleepTimers.delete(playerId);
      this.transport(playerId, "pause").catch((e: any) => {
        log.warn(`[QueueController][sleepTimer] ${playerId}: pause failed: ${e?.message || e}`);
      });
    }, Math.max(0, durationMs));
    // Node 定时器在 duration 超长时自动转轮询;不 unref,确保服务器即使无其它
    // 引用也会到点触发(单测/短时任务不宜 unref)。
    this.sleepTimers.set(playerId, { timer, deadline });
  }

  /** 取当前剩余毫秒;未设置返回 null。 */
  sleepTimerRemaining(playerId: string): number | null {
    playerId = stripPlayerPrefix(playerId);
    const t = this.sleepTimers.get(playerId);
    return t ? Math.max(0, t.deadline - Date.now()) : null;
  }

  /** 取消该目标的定时暂停。 */
  clearSleepTimer(playerId: string): void {
    playerId = stripPlayerPrefix(playerId);
    const t = this.sleepTimers.get(playerId);
    if (t) {
      clearTimeout(t.timer);
      this.sleepTimers.delete(playerId);
    }
  }

  /** 组播放中新增成员:把当前曲目 cast 给新成员并 seek 到 leader 当前进度。
   *  对照 MA Universal Group 的加入语义:仅在加入时对齐一次,不做周期漂移校正。
   *  - 组队列未激活 / 无当前曲 → 不动作(静默)
   *  - 只处理在线新成员(离线成员回归由离线 watchdog 负责)
   *  - 组处于暂停 → 新成员对齐后同步暂停(镜像组播放态)
   *  - 新成员若有个人激活队列 → 标记不激活(组激活期间成员不可单独播放,保留 items) */
  async rejoinMembers(groupId: string, newMemberIds: string[]): Promise<void> {
    groupId = stripPlayerPrefix(groupId);
    const q = this.queues.get(groupId);
    if (!q || !q.isActive || q.currentIndex < 0) return;
    const item = q.items[q.currentIndex];
    if (!item) return;
    const fullItem = await this.resolveItem(item);
    const baseUrl = getEffectiveBaseUrl();
    // [A3 2026-12-10] 在线判定改读 MA 台账视图（原 dlna/control.ts::getDevice().available）。
    // 动态导入与 rejoinMembersAirplay 同构：避免 QC ← ma ← player 的静态边在某些加载序下成环。
    const { isDlnaDeviceAvailable } = await import("../ma/dlnaDeviceView.js");
    const online = newMemberIds.filter(d => isDlnaDeviceAvailable(d));
    if (online.length === 0) return;
    // leader 当前进度与播放态(组状态派生自 leader)。
    let position = 0;
    let playState: string | undefined;
    try {
      const st = await getGroupStatus(groupId);
      if (typeof st.position === "number" && st.position > 0) position = st.position;
      playState = st.state;
    } catch (e: any) {
      log.warn("组状态查询失败,回退 position=0", { groupId, err: e?.message || e });
    }
    for (const deviceId of online) {
      try {
        const outcome = resolveRendererDetailed(deviceId, PROTOCOL_DLNA);
        if (!outcome.ok) throw rendererResolveThrow(outcome.error);
        const p = outcome.resolved.player;
        // [A3 2026-12-10] MA-Only：起点一次性编进 playMedia（MA `play_index(seek_position=N)`），
        // 与 rejoinMembersAirplay 同款 —— native 的「起播后 SOAP Seek + 落位收敛」
        // （alignDeviceToPosition）随 DLNA 子树删除；MA 的 cast 本身就「起播即落位」。
        const startMs = position > 0 ? Math.round(position * 1000) : 0;
        await p.playMedia(fullItem, baseUrl, startMs);
        const landed = startMs / 1000;
        if (playState === "PAUSED_PLAYBACK") await p.pause();
        const pq = this.queues.get(deviceId);
        if (pq?.isActive) {
          pq.isActive = false;
          this.persist(deviceId);
          this.emit("queue_changed", deviceId, this.snapshot(deviceId));
        }
        log.info(`[group] ${groupId}: 新成员 ${deviceId} 已对齐(位置 ${Math.round(landed)}s, 状态 ${playState ?? "?"})`);
      } catch (e: any) {
        log.warn(`[group] ${groupId}: 新成员 ${deviceId} 加入对齐失败: ${e?.message || e}`);
      }
    }
  }

  /** 组播放中新增 **airplay** 成员:把当前曲 cast 给新成员,起点编进本次 cast(起播即落位)。
   *  与 DLNA rejoinMembers 的差异:
   *  - 在线判定走 airplay 设备档案(getAirPlayStatus.available),非 DLNA SOAP 可达性;
   *  - 起点由 playMedia 的 startMs 一次性编进 cast,**绝不做事后校准 seek** ——
   *    AirPlay seek 是完整重建会话,先起播再 seek 会让单会话设备永久等待(2026-10-21 真机);
   *  - 组处于暂停 → 对齐后同步暂停(镜像组播放态);
   *  - 新成员若有个人激活队列 → 标记不激活(组激活期间成员不可单独播放,保留 items)。 */
  async rejoinMembersAirplay(groupId: string, newMemberIds: string[]): Promise<void> {
    groupId = stripPlayerPrefix(groupId);
    const q = this.queues.get(groupId);
    if (!q || !q.isActive || q.currentIndex < 0) return;
    const item = q.items[q.currentIndex];
    if (!item) return;
    const fullItem = await this.resolveItem(item);
    const baseUrl = getEffectiveBaseUrl();
    // 动态导入:QC ← airplay/control ← dlna/control 的静态边在某些加载序下成环(TDZ),
    // 沿用 alignGroupMembers 同构。
    const { getAirPlayStatus } = await import("../ma/airplayDeviceView.js");
    const { isAirPlayDeviceDisabled } = await import("../deviceRegistry/airplayRecords.js");
    const online = newMemberIds
      .filter(d => !isAirPlayDeviceDisabled(d) && getAirPlayStatus(d).available);
    if (online.length === 0) return;
    // leader 当前进度与播放态(组状态派生自 leader)。
    let position = 0;
    let playState: string | undefined;
    try {
      const st = await getGroupStatus(groupId);
      if (typeof st.position === "number" && st.position > 0) position = st.position;
      playState = st.state;
    } catch (e: any) {
      log.warn("组状态查询失败,回退 position=0", { groupId, err: e?.message || e });
    }
    const startMs = position > 0 ? Math.round(position * 1000) : 0;
    // [L3-b-2 2026-12-10] MA-Only：桥路由编排已删除，新成员一律按 MA 播放器直连
    // （起点编进 playMedia；D7「桥路由未激活不回落直连」随桥一起作废）。
    for (const deviceId of online) {
      try {
        {
          const outcome = resolveRendererDetailed(deviceId, PROTOCOL_AIRPLAY);
          if (!outcome.ok) throw rendererResolveThrow(outcome.error);
          const p = outcome.resolved.player;
          await p.playMedia(fullItem, baseUrl, startMs);
          if (playState === "PAUSED" || playState === "PAUSED_PLAYBACK") await p.pause();
        }
        const pq = this.queues.get(deviceId);
        if (pq?.isActive) {
          pq.isActive = false;
          this.persist(deviceId);
          this.emit("queue_changed", deviceId, this.snapshot(deviceId));
        }
        log.info(`[group] ${groupId}: airplay 新成员 ${deviceId} 已对齐(起点 ${Math.round(startMs / 1000)}s, 状态 ${playState ?? "?"})`);
      } catch (e: any) {
        log.warn(`[group] ${groupId}: airplay 新成员 ${deviceId} 加入对齐失败: ${e?.message || e}`);
      }
    }
  }

  /** List all devices that have an active (non-empty) queue. 对照原
   *  QueueManager.activeDevices — 供 Web 客户端恢复 cast 状态。 */
  activeDevices(): Array<{ deviceId: string; snapshot: QueueSnapshot }> {
    const out: Array<{ deviceId: string; snapshot: QueueSnapshot }> = [];
    for (const [id, q] of this.queues) {
      if (q.isActive && q.items.length > 0) {
        out.push({ deviceId: id, snapshot: this.snapshot(id) });
      }
    }
    return out;
  }

  /** Load all persisted queues from DB on startup. 对照原 QueueManager.loadFromDb。
   *  设备队列存 device_queues,组队列存 group_queues,都按裸 id 装入。
   *  ended 字段 DB 不存(旧表无此列),默认 false。 */
  loadFromDb(): void {
    const restore = (id: string, r: any) => {
      const items = JSON.parse(r.itemsJson || "[]") as QueueItem[];
      // 阶段 0 entryKey 协议:老行无 entryKey → 就地补发(随下次 persist 落库)。
      const keysAssigned = this.ensureEntryKeys(items);
      let shuffleOrder: number[] | undefined;
      let legacyNumericOrder = false;
      try {
        const parsed = JSON.parse(r.shuffleOrderJson || "null");
        // 只接受与条目数一致的序列,否则视为失效(重启后惰性重建)。
        if (Array.isArray(parsed) && parsed.length === items.length) {
          if (parsed.length > 0 && parsed.every((v) => typeof v === "string")) {
            // 现行格式:entryKey 列表 → 按键映射回 items 下标(重复曲目按各自 key 精确区分)。
            const idxByKey = new Map<string, number>();
            for (let i = 0; i < items.length; i++) {
              const k = (items[i] as any)?.entryKey;
              if (typeof k === "string" && k && !idxByKey.has(k)) idxByKey.set(k, i);
            }
            const mapped = parsed.map((k) => idxByKey.get(String(k)));
            if (mapped.every((v) => typeof v === "number") && new Set(mapped).size === items.length) {
              shuffleOrder = mapped as number[];
            }
          } else if (parsed.every((v) => Number.isInteger(v) && v >= 0 && v < items.length)
                     && new Set(parsed).size === items.length) {
            // 兼容旧版:下标数组(下次 persist 转成 entryKey 列表)。
            shuffleOrder = parsed as number[];
            legacyNumericOrder = parsed.length > 0;
          }
        }
      } catch { /* 序列损坏,按失效处理 */ }
      const q: QueueData = {
        items,
        currentIndex: r.currentIndex,
        playMode: (r.playMode as PlayMode) || "shuffle",
        isActive: !!r.isActive,
        ended: false,
        shuffleOrder,
        shufflePos: r.shufflePos ?? -1,
        shuffleLen: r.shuffleLen ?? 0,
      };
      // 来源/归属恢复:contentContext 供自动匹配与智能随机判定,ownerUserId 供历史归属。
      if (r.sourcePlaylistId) q.contentContext = `playlist:${r.sourcePlaylistId}`;
      if (r.ownerUserId) q.ownerUserId = r.ownerUserId;
      this.queues.set(id, q);
      if (r.queueRev) this.queueRevisions.set(stripPlayerPrefix(id), Number(r.queueRev) || 0);
      // 老行补发 entryKey / 旧数字序列 → 落库一次(items_json 带 key,序列转 entryKey 列表)。
      if (keysAssigned || legacyNumericOrder) {
        try { this.persist(id); } catch { /* 迁移落库失败不挡启动 */ }
      }
    };
    const rows = db.select().from(deviceQueues).all();
    for (const r of rows) {
      try { restore(r.deviceId, r); } catch {}
    }
    const groupRows = db.select().from(groupQueues).all();
    for (const r of groupRows) {
      try { restore(r.groupId, r); } catch {}
    }
    log.info(`[QueueController] loaded ${this.queues.size} persisted queue(s) (${groupRows.length} group) from DB`);
  }

  private persist(playerId: string): void {
    const q = this.queues.get(playerId); if (!q) return;
    const now = new Date().toISOString();
    // 阶段 5:洗牌序/游标/版本/来源/归属一并持久化,重启恢复原序列。
    const ctx = String(q.contentContext || "");
    const sourcePlaylistId = ctx.startsWith("playlist:") ? ctx.slice("playlist:".length) : null;
    // 阶段 0 entryKey 协议:调度前先给条目补发稳定 key(随 items_json 持久化);
    // shuffle_order_json 存「entryKey 列表」而非下标数组(重复曲目按各自 key 精确区分)。
    this.ensureEntryKeys(q.items);
    let shuffleOrderJson: string | null = null;
    if (q.shuffleOrder) {
      const keys = q.shuffleOrder.map((idx) => {
        const it = q.items[idx];
        return it ? this.entryKeyOf(it, idx) : null;
      });
      shuffleOrderJson = keys.every((k) => typeof k === "string" && k) ? JSON.stringify(keys) : null;
    }
    const shufflePos = q.shufflePos ?? -1;
    const shuffleLen = q.shuffleLen ?? 0;
    const queueRev = this.queueRevisions.get(stripPlayerPrefix(playerId)) ?? 0;
    const ownerUserId = q.ownerUserId || null;
    const isGroup = !!getGroupManager().get(playerId);
    if (isGroup) {
      db.insert(groupQueues).values({
        groupId: playerId,
        itemsJson: JSON.stringify(q.items),
        currentIndex: q.currentIndex,
        playMode: q.playMode,
        isActive: q.isActive ? 1 : 0,
        ownerUserId, sourcePlaylistId, shuffleOrderJson, shufflePos, shuffleLen, queueRev,
        updatedAt: now,
      }).onConflictDoUpdate({
        target: groupQueues.groupId,
        set: {
          itemsJson: JSON.stringify(q.items),
          currentIndex: q.currentIndex,
          playMode: q.playMode,
          isActive: q.isActive ? 1 : 0,
          ownerUserId, sourcePlaylistId, shuffleOrderJson, shufflePos, shuffleLen, queueRev,
          updatedAt: now,
        },
      }).run();
      return;
    }
    db.insert(deviceQueues).values({
      deviceId: playerId,
      itemsJson: JSON.stringify(q.items),
      currentIndex: q.currentIndex,
      playMode: q.playMode,
      isActive: q.isActive ? 1 : 0,
      ownerUserId, sourcePlaylistId, shuffleOrderJson, shufflePos, shuffleLen, queueRev,
      updatedAt: now,
    }).onConflictDoUpdate({
      target: deviceQueues.deviceId,
      set: {
        itemsJson: JSON.stringify(q.items),
        currentIndex: q.currentIndex,
        playMode: q.playMode,
        isActive: q.isActive ? 1 : 0,
        ownerUserId, sourcePlaylistId, shuffleOrderJson, shufflePos, shuffleLen, queueRev,
        updatedAt: now,
      },
    }).run();
  }
}
