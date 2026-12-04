// ==================== AirPlay 子进程 IPC 协议(业务载荷) ====================
//
// 通用信封来自 `../rendererHost/ipcProtocol.js`;这里只定义 AirPlay 自己的载荷:
//   - 快照:各设备的会话态(设备发现/DB/peer 都留在主进程,不进快照);
//   - 就绪信息:子进程自报已加载(无 DB,故只需一个标记);
//   - 事件:sessionEnded → 主进程上报 IDLE(等价 DLNA 的 GENA,让队列自动续播);
//   - Phase 2 桥接:bridgePrepare / bridgeStop 的载荷(§6.2,PCM 不走 JSON IPC)。
//
// ⚠️ 快照刻意**不含** PSK / token URL 之外的敏感信息;streamUrl 本身是 DLNA 的
//    短期 token 化地址,主进程已经持有,镜像一份只为 peerStatus.trackUri 用。
import type { HostToChild, ChildToHost, StateEnvelope } from "../rendererHost/ipcProtocol.js";
import type { AirplaySessionMirrorRow } from "./sessionRuntime.js";
import type { BridgePcmFormat, BridgeProtocol } from "./rates.js";
import type { BridgeMetadataPayload } from "./metadata.js";
import type { AirPlayEncryptionMode } from "./encryptionMode.js";

// 业务侧常用的载荷类型从一处透出(type-only,运行时无 import)。
export type { AirplayCastArgs, AirplaySessionMirrorRow, AirplayRuntimeHooks, AirplaySessionEndInfo } from "./sessionRuntime.js";
// 注意:`export type {...} from` 只做重导出、**不引入本地绑定**,下面 AirplayChildEvent 仍要
// 在当前作用域用到 AirplaySessionEndInfo,故必须再补一条 import type(2026-10-20 修 tsc)。
import type { AirplaySessionEndInfo } from "./sessionRuntime.js";

/** settings 键前缀:每台设备的 timing 心跳能力判定(capable|none)。
 *  主进程读写,子进程不碰 DB;键名 = 前缀 + deviceId。 */
export const TIMING_CAPABILITY_SETTING_PREFIX = "bridge.timing_capability.";

/** state 快照载荷(平铺进信封)。 */
export interface AirplaySnapshot {
  sessions: AirplaySessionMirrorRow[];
}

/** mainReady 载荷:子进程就绪标记 + 自身 pid(便于日志/排障)。 */
export interface AirplayReadyInfo {
  pid: number;
}

/** 子进程 → 主进程的业务事件。
 *  sessionEnded 现在带上 `current` / `positionSec` / `durationSec`(见 AirplaySessionEndInfo):
 *  主进程据此判断该上报 IDLE 还是**抑制**过期 IDLE(被新起播/显式 stop 取代的旧会话
 *  不得污染新曲的 tracker),并用真实落点驱动自动续播。
 *  loudnessStderr 可附解码器全量 stderr(P0-4 解析 loudnorm 用,截断传,无则省略)。 */
export type AirplayChildEvent =
  | ({ t: "sessionEnded"; deviceId: string } & AirplaySessionEndInfo)
  /** 停播空闲回收:子进程连续 afterMs 无会话/无桥 → 主进程停掉它(下次投屏懒启动)。 */
  | { t: "idleReclaim"; idleMs: number }
  /** 桥水位上报(2026-11-19,低缓冲自愈用):与 tick 同频(2s/桥)。
   *  走 process.send 单向事件 —— `bridgeStatus` RPC 会因 supervisor.running 与真实
   *  状态不同步而误报「子进程未运行」(见 rendererHost/supervisor.ts:160)。
   *  [S8 校准闭环]扩展字段:
   *   - actualSendAtUs:锚定后首块**实际发出**的墙钟 µs(null=尚未发出);
   *   - commandedAnchorUs:命令锚点 A(host µs;0=未锚);
   *   - backlogMs:入向 ring 积压(如实命名,非设备侧持有深度)——主进程据此
   *     ① 校准闭环 drift 判定 ② 转发 sendspin 做逐设备投递窗口;
   *   - firstPacketLeadUs:首包预期提前量(漂移公式分项);
   *   - isAp2:AP2 会话排除出校准判定面(执行端 no-op)。 */
  | { t: "bridgeStats"; deviceId: string; inQueueMs: number; backlogMs: number; actualSendAtUs: number | null; commandedAnchorUs: number; firstPacketLeadUs: number | null; firstFrameTsUs?: number | null; isAp2: boolean; lateTotal: number; /** [方案A 2026-11-26] 设备已收未播(ms)= tick 的 deltaUs/1000,与 backlogMs 合计才是「泵停投后桥还能撑多久」 */ deviceLeadMs: number; /** [P1-04] 相对本流起播基线的设备时钟漂移(µs,正 = 更晚出声;null = 不可测),主进程跨成员比较 >30ms 判失步 */ memberSkewUs?: number | null; /** [C-13] 本会话已施加的系统校准位移(µs,正 = 更晚出声;0 = 未校准)。memberSkew 用它算有效出声偏移并据此自动重锚 */ skewCorrectionUs?: number; /** 2026-12-01:该设备的 timing 能力判定(unknown=首次连接待判定) */ timingCapability?: "unknown" | "capable" | "none"; /** true = 本 tick 刚发生 capable↔none 变化,主进程据此落 settings(只写一次) */ timingCapabilityDirty?: boolean; /** 2026-12-02 可用性(webhook 通知):ok/unavailable + 边沿/持续时长 */ availability?: "ok" | "unavailable"; unavailableSinceMs?: number; recoveredAtMs?: number; healthyForMs?: number; consecutiveRebuildFailures?: number }
  /** 请求加压指令(2026-11-19 指令式重构)：airplay 侧判断「桥缓冲被抽干」后发出，
   *  主进程转给 sendspin 子进程，泵按 ms 把 pacing 墙钟基准前提、一次性多吐内容。
   *  与 `bridgeStats` 的区别：后者只上报水位（诊断用），本事件是**动作请求** ——
   *  判断留在发现者（airplay），执行权留给内容源头（sendspin）。 */
  | { t: "bridgePaceBump"; deviceId: string; ms: number; deficitMs?: number };

// ------------------------- Phase 2:桥接 op 载荷(§6.2) -------------------------

/** AP2 realtime 建链载荷(Phase 6b · T03;协议 = `ap2-realtime` 时必填)。
 *
 *  - `controllerId`:HAP 控制端 pairing id(主进程 settings 读;子进程**无 DB**);
 *  - `credsHex`:库内已切分凭据(`getHapCredentials` 的输出原样透传;子进程不做
 *    substring —— 切分口径只有 `ap2/hapCredentials.ts` 一处);
 *  - `latencyMin`:声明给接收端的抖动缓冲深度(样本数,缺省 `AP2_DEFAULT_LATENCY_FRAMES`)。
 *
 *  ⚠️ 只随 AP2 协议下发:RAOP 的 bridgePrepare 载荷保持原样(不多字段、不改语义)。 */
export interface BridgeAp2Payload {
  controllerId: string;
  credsHex?: { accessoryLTPK: string; controllerLTSK: string };
  latencyMin?: number;
}

/** bridgePrepare 参数(§4.1):socketPath 由主进程按 bridgeSocketPath() 计算后下发
 *  (deviceId/token 只进 hash 与 CONFIG payload,不进文件名)。
 *  Phase 3:host/port/pk/et 供桥会话向设备做 RTSP 握手(旧墙钟出声);
 *  缺省 host 时退化为 Phase 2 仅-listener 语义(dry,供落盘/测试)。 */
export interface BridgePrepareArgs {
  deviceId: string;
  socketPath: string;
  token: string;
  protocol: BridgeProtocol;
  host?: string;
  port?: number;
  pk?: string;
  et?: string;
  /** 桥 A/V 标定位移(微秒,正 = 桥整体延后)。主进程从 settings 读好下发
   *  (子进程不碰 DB);进 planBridgeAnchor 平移「内容落点」,不改 latencyFrames。 */
  anchorShiftUs?: number;
  /** AP2 realtime 建链载荷(仅 protocol 为 ap2-* 时出现)。 */
  ap2?: BridgeAp2Payload;
  /** v4.9.3(§音量语义):桥会话初始音量(0-100,player_groups 落库值,主进程算好)。
   *  undefined = 无组上下文,桥侧回落设备落库值(旧行为)。 */
  initialVolume?: number;
  /** 无组上下文(initialVolume=undefined)时的设备落库音量/静音(0-100)。
   *  2026-11-11:主进程从 airplay_device_state 解析后下发 —— 子进程不 import
   *  deviceState(那条链会拉 db/index,在 import 时就多开一条 SQLite 连接)。 */
  deviceVolume?: number;
  deviceMuted?: boolean;
  /** v4.9.4-exp4:同 host DLNA renderer id(主进程 dlnaPeerOfAirPlay 判定后下发)。
   *  ⚠️ 子进程**不得**自查注册表 —— airplay discovery 的 devices 与 DLNA
   *  cachedDevices 都在主进程,子进程里两张表恒空(240 实证:E1 开了
   *  SKIP_VOLUME_WITH_DLNA_PEER 仍照发 SET_PARAMETER)。pushInitialVolume 的
   *  Linkplay(RAOP 忽略 SET_PARAMETER)豁免唯一依据。 */
  sameHostDlnaPeer?: string;
  /** D7(2026-11-01):所属组 id —— 子进程只用它作「组时间线共享锚点」的键(same key
   *  = 同组同 gen 只允许一个锚点,内容零点/送包节拍逐 µs 同源)。子进程不碰 DB。 */
  groupKey?: string;
  /** 2026-12-01:设备是否发 RAOP timing 心跳的**持久化判定**(主进程从 settings 读好下发,
   *  子进程不碰 DB)。缺省 = 首次连接,子进程在首个会话里被动判定(零 timing 满 45s
   *  即落 none,不重建),判定结果经 bridgeStats 回传主进程固化。 */
  timingCapability?: "capable" | "none";
  /** [P1-01] DACP 遥控身份:写进 RAOP 请求头;主进程按 Active-Remote 路由遥控按键。
   *  由主进程生成/登记,子进程只透传(不碰 settings/DB)。 */
  activeRemote?: string;
  dacpId?: string;
  /** P2 F06:当前曲目 Now Playing(文本/时长/封面绝对 URL)。主进程从组队列解析
   *  后下发 —— 子进程不碰 DB/队列。桥会话在 RAOP RECORD 后、每次新代次起流时下发;
   *  AP2 出口没有元数据通道,忽略。 */
  metadata?: BridgeMetadataPayload;
  /** P2 D03:RAOP 加密模式(用户按设备设置;auto = 按 TXT `et` 判定)。
   *  主进程从 settings 解析后下发,子进程只消费。 */
  encryption?: AirPlayEncryptionMode;
  /** [B08] 设备 AirPlay 访问密码(401 Digest 认证用);主进程从 settings 解析后下发,
   *  子进程不碰 DB。缺省 = 无密码(旧行为)。 */
  raopPassword?: string;
  /** C04 后续:桥 PCM 输入载体(s16le/s24le)。主进程按设备 hires 偏好解析后下发;
   *  子进程据此解释 AUDIO 帧字节宽(缺省 = `bridgePcmFormat()`/env)。 */
  pcmFormat?: BridgePcmFormat;
  /** [2026-12-04] 恢复期不重推初始音量(设备上线补桥/数据面重建/resume 补建)。 */
  suppressInitialVolume?: boolean;
  /** [2026-12-04] 恢复期等首帧 AUDIO 再 RAOP 握手(RECORD 紧贴首包)。 */
  deferHandshakeUntilFirstAudio?: boolean;
}

/** bridgeAnnounce 参数(P2 F04):在既有桥上叠加公告(duck + 混音),不 flush/不重锚。
 *  PCM 走一次 base64 JSON RPC(公告是短音频,MB 级可接受);子进程按可听时刻混音。 */
export interface BridgeAnnounceArgs {
  deviceId: string;
  /** 48k s16le 交错立体声 PCM 的 base64。 */
  pcmBase64: string;
  /** 媒体衰减 dB(默认 -20;≤-60 视为静音)。 */
  duckDb?: number;
}

/** 撤销公告窗口(主进程超时/失败兜底);无窗口幂等。 */
export interface BridgeAnnounceStopArgs {
  deviceId: string;
}

/** bridgePrepare 返回。Phase 3:桥会话已对设备完成 RTSP 握手(或 dry 模式仅 listener);
 *  §4.1 的 announce/setup/record 明细字段与 latencyFrames 在 Phase 4 锚点接入时补全。 */
export interface BridgePreparedResult {
  listening: true;
  socketPath: string;
}

/** bridgeStop 参数:按 sessionToken 停对应 bridge listener(§6.2 token 语义)。 */
export interface BridgeStopArgs {
  token: string;
  /** 关停场景:会话正在推流时跳过 TEARDOWN,只断连接,避免把 GGMM 这类
   *  脆固件在播放中拆会话而打死其 AirPlay 守护进程。默认 false(正常停止)。 */
  skipTeardownIfStreaming?: boolean;
}

/** bridgeManual 参数(D6/P1,2026-10-31):用户手动 next/prev 的意图标记。
 *  **只置 sticky 标记、不立即 FLUSH**(与推流路径同步执行会打架);真正的
 *  1 次 RTSP FLUSH 与 ts 回拨在下一个 `track` boundary 到达时执行。 */
export interface BridgeManualArgs {
  token: string;
}

/** bridgeSetDelay 参数(D6,2026-11-01):按 deviceId 运行中改成员补偿。
 *  `shiftUs` = 该成员相对组时间线的出声偏移(正 = 更晚出声),与 `bridgePrepare.anchorShiftUs`
 *  同一口径。子进程**只平移该设备会话的 RTP↔NTP 映射**(startNtp + Δ + 立即一段 SYNC),
 *  不拆会话、不重发音频;无会话时返回 false,主进程按重建/加入兜底。 */
export interface BridgeSetDelayArgs {
  deviceId: string;
  shiftUs: number;
}

/** 主进程 → 子进程:除通用 req/stop 外无附加消息。 */
export type AirplayHostExtra = never;

export type ParentToAirplayChild = HostToChild<AirplayHostExtra>;
export type AirplayChildToParent = ChildToHost<AirplayReadyInfo, AirplaySnapshot, AirplayChildEvent>;

export type AirplayStateEnvelope = StateEnvelope<AirplaySnapshot>;
