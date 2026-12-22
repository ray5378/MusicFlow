// MA 式 player 状态类型。对照 MA 的 PlaybackState + PlayerState + CompareState。
//
// 注意 `PreProbeStatus` 是 **type-only import**（编译后擦除）—— 与
// preProbeScheduler ↔ types 之间不构成运行时循环。
import type { PreProbeStatus } from "./preProbeScheduler.js";
import type { PlayContext, PlayMediaOptions } from "./playContext.js";

/** 播放状态机。对照 MA PlaybackState。 */
export enum PlaybackState {
  IDLE = "IDLE",            // 设备 STOPPED / NO_MEDIA_PRESENT
  PLAYING = "PLAYING",
  PAUSED = "PAUSED",
  BUFFERING = "BUFFERING",  // TRANSITIONING 映射到这里(屏蔽瞬态,见 PlaybackTracker)
}

/** Player 当前状态快照。对照 MA PlayerState(精简版)。 */
export interface PlayerState {
  playerId: string;          // dlna:<deviceId> (未来 universal:<id>)
  playbackState: PlaybackState;
  position: number;          // 秒(判定用:真实可听位置)
  /** 对外显示用位置(秒)。缺省时用 position —— 只有桥组会带上「距离开播」的 lead。 */
  displayPosition?: number;
  duration: number;          // 秒
  mediaUri?: string;         // 当前流 URL,用于检测曲目切换
  /**
   * 当前正在播的**歌 id**（从 MA 的出流 URL 里反解签名 token 得来，2026-12-10）。
   *
   * 为什么需要：MA 模式给设备的流地址是 `/rest/membuf/<token>`，token 里就编着 songId。
   * 预灌后 MA 会自己切到队列里的下一首，MF 必须能判断「MA 现在播的到底是哪首」才能
   * 只同步 currentIndex、不重新 cast（否则会打断已在播的歌并多跳一首）。
   */
  mediaSongId?: string;
  updatedAt: number;         // ms epoch,状态最后一次刷新
  /**
   * 该读数**不是**设备真实状态,而是「链路/子进程不可用」时的占位(2026-09-21)。
   *
   * 为什么必须显式标记(fork 模式 sendspin 实测的「位置归零 / 曲目乱跳」根因):
   * `createSendspinProxyPlayer.pollState()` 在 RPC 失败时 `.catch()` 成
   * `{playing:false, positionMs:0}` → 上报给 PlayerController 后**凭空造出**
   * 一条 `PLAYING → IDLE` 迁移。而 cast 时 `schedulePlayingReport` 刚置过
   * lastPlaying=PLAYING,于是 tracker 把它判成"自然结束" → `advance` → 切歌;
   * 若走 `stalled` 通道则被计入"连续卡死"→ 第 2 次放行切歌。
   * 两者都表现为用户看到的**进度条归零 / 曲目乱跳**。
   *
   * 消费方约定(违反即重新引入该 bug):
   *   · `QueueController.pollAllDevices` —— **不得**把它 reportState 给 tracker;
   *   · `handleDecision` 的复查分支 —— 不得据它判定"设备确实停了";
   *   · 它只表示"这次读不到",不表示"设备在 IDLE"。
   */
  unavailable?: boolean;
  /**
   * 当前生效的倍速（2026-11-14）。1 = 原速。
   *
   * 语义：**内容时间**下的倍率。设备/泵按 `position/duration` 换算后上报，
   * 因此该字段只用于展示（下拉框回显），不参与任何时间换算 —— 换算的唯一
   * 来源是 services/player/playbackSpeed.ts 的注册表。
   */
  speed?: number;
}

/** 状态迁移比较快照。对照 MA CompareState。PlaybackTracker 据此判断。 */
export interface CompareState {
  playbackState: PlaybackState;
  mediaUri?: string;
  position: number;
  duration: number;
  updatedAt: number;
}

export function toCompareState(s: PlayerState): CompareState {
  return {
    playbackState: s.playbackState,
    mediaUri: s.mediaUri,
    position: s.position,
    duration: s.duration,
    updatedAt: s.updatedAt,
  };
}

/** 队列播放模式。对照本地原有 PlayMode(order/one/all/shuffle)。 */
export type PlayMode = "order" | "one" | "all" | "shuffle";

export interface QueueItem {
  songId: string;
  /** 稳定条目身份(阶段 5):跨歌单重复曲目按 entryKey 区分,shuffle 序列/增量映射据此定位。
   *  缺省时消费方按 songId 生成兼容键。 */
  entryKey?: string;
  title: string;
  artist?: string;
  /** 歌手身份 id(songs.artist_id):智能随机同歌手间隔优先按 id 判定,缺失回退 artist。 */
  artistId?: string;
  album?: string;
  albumId?: string;
  mime: string;
  coverArt?: string;
  duration?: number;
  /** 歌曲类型(study = 学习音频);随队列快照返回,客户端据此写学习进度。 */
  kind?: string;
  // 以下为展示用扩展元数据(HA 的 media_track / media_album_artist 等需要)。
  // 全部可选:只带 songId 的精简队列项(HA 点播 / flow / 持久化恢复)会在 cast 前
  // 由 QueueController.resolveItem 补齐。
  track?: number;        // 曲目号
  discNumber?: number;   // 碟号
  albumArtist?: string;  // 专辑艺术家(取自 albums 表,缺失时退化为 artist)
  year?: number;         // 发行年份(取自 albums 表)
  genre?: string;        // 流派
}

/**
 * 渲染器设备健康(阶段 5.4 / V19)。
 *
 * 存在的意义:此前只有 `isAvailable()` 一个布尔,无法区分「设备离线」「设备在线
 * 但还没配置好」「协议插件根本没加载」三种"不出声"。这三种对用户的处置完全不同
 * (等待 / 去配对配置 / 去启用插件),UI 必须能区分。
 */
export interface RendererHealth {
  /** 设备此刻是否可用(能接收投递)。 */
  available: boolean;
  /** 设备在线但还不能正常出声(如 AP2 未配对、凭据缺失),需要用户操作。 */
  needsSetup?: boolean;
  /** 机器可读原因(offline / disabled / ap2-unpaired / plugin-not-loaded / ...)。 */
  setupReason?: string;
  /** 最近一次错误(已脱敏,可直接展示)。 */
  lastError?: string | null;
}

/** 协议端点接口:DLNA / 未来 Cast 都实现这个。对照 MA 协议 player 契约。 */
export interface ProtocolPlayer {
  playerId: string;
  /** 执行播放一首(Stop→Set→wait→Play)。返回上报用的 mediaUri。
   *  Phase 3 桥接(可选第 4 参):组路由为 bridge 时,主进程把 bridgePrepare 好
   *  的 socket 规格传给 sendspin 组 player(其余协议实现忽略该参数)。
   *  可选第 5 参 `opts.manual`(2026-10-31 D6/P1):**仅用户手动 next/prev 为 true**
   *  —— AirPlay 桥据此把下一次 track 边界标成「用户操作」(1 次 FLUSH + ts 回拨);
   *  自动推进 / 恢复重投 / 外部 API 一律不传(保持纯内容替换)。
   *  可选第 5 参 `opts.nextSongId`(2026-11-01 S1):队列**下一首**的 songId(不知道/不适用
   *  ⇒ 不传)。sendspin 泵据此在曲末 ≤5s 用**独立解码器**预取下一首 PCM,按**沿用当前
   *  组时间线**的连续 ts 写入 pcm:100 ring,让切歌边界不再断粮(见 streamEngine 预取段)。
   *  只传 id 不传整项:泵侧只用它取源,元数据(subtitle/封面)由真正的起播再写。
   *  可选第 5 参 `opts.resolvedRowId`(2026-11-04):`judgePlayable` 在主进程已裁决出的
   *  可播源行 id。sendspin 泵(fork 子进程)据此直接复用该行、跳过整段播放优选 ——
   *  子进程的 `playableCache` 是**进程内 Map**,主进程的裁决结果在那边看不见,不传
   *  就等于每首换歌被两个进程各探测一次(240 实测多付 3.5s,桥边界空窗 2.8~3.1s)。
   *  只在 `songId` 一致时有效;其它协议实现忽略该字段。 */
  /**
   * 协议可选的**滚动预灌**：把队列尾部的后续曲目补进设备侧（MA 用）。
   *
   * 与 playMedia 里的预灌同一套语义，区别是**不重新起播** —— 当前曲已经在播，
   * 只把 `cur_index+1` 之后的待播尾部换成这批（MA 的 `REPLACE_NEXT`）。
   * 未实现的协议直接忽略（可选方法）。
   */
  preload?(items: QueueItem[], baseUrl: string): Promise<void> | void;

  playMedia(
    item: QueueItem,
    /** v1:字符串 baseUrl(位置参数形态,现网调用方);v2:PlayContext(见 playContext.ts)。
     *  两者都由各实现的 normalizePlayContext 归一,调用方用哪一版与实现无关。 */
    baseUrl: string | PlayContext,
    startMs?: number,
    /** opts 形状不变;`speed` 语义见 PlayMediaOptions —— 缺省 = 各协议读自己的注册表:
     *  DLNA/AirPlay 按设备 id、sendspin 单机按 clientId、用户组按 groupId。
     *  组内 DLNA 成员由组 player 显式传入组倍速 —— 组内所有成员必须同速,
     *  否则同一首歌在不同成员上是两种音高/时长(比不同步更难接受)。 */
    opts?: PlayMediaOptions,
  ): Promise<{ mediaUri: string }>;
  stop(): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  seek(seconds: number): Promise<void>;
  setVolume(vol: number): Promise<void>;
  /** 主动查询设备状态(SOAP poll)。GENA 事件路径不依赖此方法。 */
  pollState(): Promise<PlayerState>;
  /**
   * 设备此刻是否**真的在线**(可以接收 cast)。可选 —— 未实现即「未知」,调用方按可用处理
   * (保持与引入该方法之前完全一致的行为)。
   *
   * 为什么需要它(2026-09-21):链路(子进程/连接)恢复后要自动续播当前首,但
   * 「链路恢复」≠「设备回来了」—— fork 模式 sendspin 子进程重启后,它要重新拨号、
   * 设备要重新入组,这中间 `poll` 会合法地返回"IDLE"(对未知 client 不抛错,
   * 走 ephemeral 组)。此时盲目 cast 会投进一个不存在的连接:没声音 → 30s 后又被
   * 冻结看门狗判死 → 第 2 次直接放行切歌(曲目乱跳)。所以续播前必须先问一句
   * "设备真的在吗"。
   */
  isAvailable?(): boolean | Promise<boolean>;
  /**
   * 设备健康(阶段 5.4,可选)。未实现 = 未知(核心不展示 health 字段,行为零变化)。
   * 优先级低于插件级 `RendererPlugin.getDeviceHealth`(后者由 provider 拥有设备)。
   */
  getHealth?(): RendererHealth | Promise<RendererHealth | null> | null;
}

/** 队列快照(对照原 QueueSnapshot,新增 ended 字段)。 */
export interface QueueSnapshot {
  items: QueueItem[];
  currentIndex: number;
  playMode: PlayMode;
  isActive: boolean;
  ended: boolean;
  /**
   * 队列最近一次变动的时间(毫秒时间轴;仅本机快照下发,投屏/群组快照缺省)。
   * 供客户端启动恢复做「本地会话文件 vs 服务端队列」新鲜度竞速:本地文件
   * 可能因历史 bug(恢复卡死压制落盘/写卡死)整体陈旧,无脑信任本地会把
   * 服务端较新的队列反杀掉。旧后端无此字段 → 客户端按 0 处理 → 本地优先,
   * 行为与旧版一致。
   */
  updatedAt?: number;
  /**
   * 队列版本号(单调递增,任何对外可见的队列变更都会自增)。
   *
   * 用途(4.12.9):客户端控制远端设备时每 2s 轮询 `/status` 镜像进度,原本
   * 同一拍还会**无条件整包重拉** `/queue`(4216 首的群组队列单次 404,654 B)。
   * 现在 `/status` 带回该版本号,客户端只在它变化时才拉一次当前曲附近的窗口。
   *
   * 与 updatedAt 的分工:updatedAt 是时间戳且只有本机队列快照有;revision 由
   * QueueController 统一维护,投屏/群组/AirPlay/Sendspin 同款,只用于比较。
   * 旧后端无此字段 → 客户端退回按 `media.songId` 判断换歌。
   */
  revision?: number;
  /** 本机队列结构版本(local_queues.queue_rev;投屏/群组使用 revision)。 */
  queueRev?: number;
  /**
   * 本次起播的**起始位置**(秒);**仅一次性下发**,服务端广播后即清。
   *
   * 用途:流转/带进度起播时,本机端(local)的音频会话活在客户端进程里,
   * 服务端无法替它 seek —— 只能把这个起点随当次快照交出去,由客户端
   * 在跟随起播后落到该位置(见 routes/api 的 transfer-from / play)。
   * 非下发态(普通起播/轮询)该字段恒缺省,客户端按 0 处理。
   */
  startPosition?: number;
  /**
   * 随机播放的**权威洗牌序列**（队列下标数组，一轮内不重复）与当前位置。
   *
   * 为什么必须下发（2026-09-10）：
   * 洗牌序列此前只存在于服务端内存，客户端（Flutter / HA / 卡片）各自实现了
   * 一份自己的洗牌逻辑 → **两份随机序列必然不一致** → 客户端显示/预测的
   * 「下一首」与设备实际播放的不是同一首歌，用户观感是「推的不是当前播放的歌」。
   *
   * 现约定：**洗牌序列的唯一权威在服务端**，客户端只做镜像（对齐 SPEC）。
   * - `shuffleOrder` 非 shuffle 模式或队列未就绪时为空数组；
   * - 客户端据此渲染队列面板顺序 / 预测下一首，**不得自行生成**；
   * - 纯离线队列（服务端无从知晓，如本地已缓存列表）例外，由客户端本地洗牌。
   */
  shuffleOrder?: number[];
  /** 当前曲在 `shuffleOrder` 中的位置；-1 表示未就绪。 */
  shufflePos?: number;
  /** 洗牌序列版本号:服务端每次重建(整队替换/长度变化/显式重洗/重启后重建)+1。
   *  客户端缓存序列时据此检测换版 —— epoch 变了必须重新定位当前曲在序列中的位置。 */
  shuffleEpoch?: number;
  /**
   * 服务端预探测状态位（2026-09-11）。
   *
   * 由 QueueController 从 `PreProbeScheduler.status()` 填入，随快照自动下发 ——
   * `GET /v1/peers/:id/queue` 与 WS `queue_changed`/`peer_queue_changed`
   * 都用展开语法透传，**无需新增事件类型**。
   *
   * 消费方约定：**仅 Web 端**渲染（右上角持久轻提示 + 缓冲水位）；
   * HA 卡片不读该字段 ⇒ 天然不显示，不必改一行代码。
   *
   * `exhausted` 在冷却到期后由 `status()` 自动回落为 false ——
   * 提示随状态消失，不留一条与事实不符的告警。
   */
  preProbe?: PreProbeStatus;
  /**
   * 该队列/播放器当前生效的倍速（2026-11-14；0.75/1/1.25/1.5/1.75/2）。
   *
   * 权威在服务端（`services/player/playbackSpeed.ts` 注册表 + settings 持久化），
   * 随快照下发仅供客户端回显与本地预判；客户端**不得**据此自行变速（本地播放的
   * 倍速由客户端播放器自己负责，服务端字段只描述「远端设备」）。
   */
  speed?: number;
}
