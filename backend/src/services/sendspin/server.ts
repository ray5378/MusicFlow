// ==================== Sendspin 服务端 (WebSocket 监听 + Noise initiator) ====================
//
// 服务器是 Sendspin 协议里的 **监听方 + Noise initiator**:
//   - 用 `ws` 的 `WebSocketServer` 监听 `:38927/sendspin`,接受客户端拨入;
//   - 明文 TEXT 期:收 `client/init` → 回 `server/init`（prologue = 二者原文拼接）;
//   - 服务端做 initiator:写 msg1（负载 `{psk_id, psk_category}`）→ 读 msg2（明文 `{}`）;
//   - 之后进入加密 transport 期(JSON 帧 = [0x00]+json;二进制帧由调用方带类型字节);
//   - post-handshake:server/hello → client/hello → server/activate → 业务数据。
//
// 分组同步推流保留:解码 → **按 (codec, gain) 分组编码(同组只编一次)** →
// 按组公共时间戳下发(group.pushFrame)。

import { paceBumpBus } from "./paceBumpBus.js";
import { LEGACY_V41514 } from "./legacyMode.js";
import {
  SendStallMonitor,
  SEND_STALL_ENTER_BYTES,
  SEND_STALL_EXIT_BYTES,
} from "./sendStallMonitor.js";
import { createLogger, type LogLevel } from "../../utils/logger.js";

/** 加压准入阈值（ms）：ring 里「当前代次、未投过、未过期」的帧总时长超过此值，
 *  说明内容堆着投不出去 —— 瓶颈在投递而非供给，补无用。
 *
 *  240 实测 2026-11-19 19:37（健康态，88 个采样）：稳定在 4250~4325ms（±75ms）；
 *  18:42 死锁态 ring 里堆了 30s 未投内容。取 8s = 正常值的 ~2 倍余量，
 *  既能吸收投递抖动，又远低于真卡住时的量级。 */
const BRIDGE_BUMP_MAX_DELIVERABLE_MS = 8_000;
import WebSocket, { WebSocketServer } from "ws";
import { randomBytes } from "node:crypto";
import { loadOrCreateIdentity, type Identity } from "./identity.js";
import { clearGroupBridges } from "./bridgeAttach.js";
// 广播投递闭环（纯函数）：投递窗口与泵加速闸门都由「各设备已消费水位」反推。
import {
  BEHIND_GRACE_US,
  DELIVER_LOOKAHEAD_US,
  PUMP_LOOKAHEAD_DEFAULT_US,
} from "./contentDemand.js";
import { playerIsolationEnabled } from "../playerHost/isolationFlag.js";
import { getDeviceVolumeState, DEFAULT_SENDSPIN_VOLUME } from "./deviceState.js";
import { asInitiator, handshakePayload1, type NoiseSession, type NoiseSuite } from "./handshake.js";
import { packJsonBody, unpackJsonBody, packAudioChunk, type JsonMessage } from "./framing.js";
import {
  WS_PATH,
  WS_PORT,
  PROTOCOL_VERSION,
  BIN_JSON,
  BIN_FRAGMENT_MORE,
  BIN_FRAGMENT_END,
  MAX_TRANSPORT_PLAINTEXT,
  MAX_REASSEMBLED_BYTES,
  SENTINEL_PSK_HEX,
  PREFILL_BUFFER_MIN_MS,
  PREFILL_BUFFER_MAX_MS,
  LATE_JOIN_MARGIN_US,
  LATE_JOIN_KEEP_PAST_US,
  LATE_JOIN_RING_MAX_US,
  BRIDGE_PUSH_TICK_MS,
  BRIDGE_PUSH_HORIZON_US,
  BRIDGE_PUSH_FLOOR_US,
  BRIDGE_BACKFILL_MAX_US,
  BRIDGE_TRACK_LEAD_COLD_US,
  BRIDGE_TRACK_LEAD_WARM_US,
  BRIDGE_LATE_SELFHEAL_TICKS,
  BRIDGE_REBASE_SHIFT_MAX_US,
  BRIDGE_SELFHEAL_RETIME_SHIFT_MAX_US,
  BRIDGE_RAOP_FRAME_US,
  BRIDGE_TRANSPORT_RECOVERY_GUARD_MS,
  LATE_FRAME_DROP_GRACE_US,
} from "./constants.js";
import { selfhealBus } from "./selfhealBus.js";
import { nowUs } from "./clock.js";
import { MessageRouter } from "./messages.js";
import "./roles/index.js";
import { negotiateRoles } from "./roles/registry.js";
import { CHANNELS, createChunkEncoder, flacCodecHeaderB64, FLAC_BIT_DEPTH, type ChunkEncoder, type EncodedChunk, OPUS_FRAME_MS, SAMPLE_RATE, type SendspinCodec, waitFlacEncoderReady } from "./encoding.js";
import { peekPump, stopGroupPump } from "./streamEngine.js";
import { recordSendspinDebug } from "./debugLog.js";
import { esphomeBridge } from "./esphomeBridge.js";
import { computeCommonSendAhead, type SendAheadInput } from "./group.js";
import { bridgeAnchorShiftUsOf, parseUserGroupId, sendspinDelayUsOfClient } from "../group/delayCalib.js";
import { recordProbedRate } from "../playerRate.js";
import { b64urlDecode, b64urlEncode } from "./util.js";
import type { PairingStore } from "./pairingStore.js";
import type { PairingCoordinator } from "./pairServer.js";
import type { BridgeBoundaryReason } from "../airplay/bridgeChannel.js";
import type { BridgeSocketSpec } from "./bridgeAttach.js";
import { BRIDGE_DEVICE_LEAD_CAP_US, BRIDGE_QUEUE_HARD_CAP_MS, bridgePcmFrameBytes, bridgeSyncGroupTimelineEnabled, type BridgePcmFormat } from "../airplay/rates.js";

/** 桥投递句柄(sendspin 侧对一座桥的最小接口)。
 *  BridgeMember 满足该接口;单测用桩实现(纯内存)。 */
export interface SendspinBridgeHandle {
  readonly deviceId: string;
  /** 待发队列深度(ms)。低缓冲自愈用:桥越追发该值越小(缺省 = 桩不提供)。 */
  readonly queuedMs?: number;
  /** 入队一帧 48k PCM(载体 s16le/s24le;桥内部自带有界队列,立即返回)。 */
  pushAudio(pcm: Uint8Array, tsUs: bigint): void;
  /** 流代次变更:清旧代次队列并发 BOUNDARY(§4.4)。 */
  notifyGeneration(generation: number, reason: BridgeBoundaryReason): void;
  /** 不换代只发 BOUNDARY(clearPlayback/finishPlayback)。 */
  sendBoundary(reason: BridgeBoundaryReason): void;
  /** [2026-12-01 MA join] 广播组时间线零点(桥只做映射,不自行定锚)。 */
  notifyGroupBase?(baseTsUs: bigint): void;
  /** 组泵暂停/恢复指示(Phase 5 §5.4,经 HEARTBEAT flags bit1 下发;缺省无 = 桩不感知)。 */
  setPaused?(paused: boolean): void;
  start?(): void;
  stop(): void;
  /** 诊断(bridgeStatus op;缺省无)。 */
  readonly generation?: number;
  stats?(): {
    state?: string;
    sentFrames?: number;
    /** 发送侧当前排队字节(= BridgeMember/BridgeSource 的 queuedBytes)。
     *  bulk 安全钳据此现读排队毫秒数;桩/旧实现缺省 ⇒ 按 0 处理。 */
    queuedBytes?: number;
    /** 发送侧排队峰值毫秒数(字节口径,MIN-05)。仅诊断。 */
    maxQueueMs?: number;
    droppedFrames?: number;
    /** [P1-05] 连续非 live 时长(ms;缺省 = 未知,不参与淘汰判定)。 */
    downMs?: number;
    /** [P1-05] socket 文件消失等永久丢链标记。 */
    permanentLoss?: boolean;
    /** [P1-05] 累计重连次数(诊断)。 */
    reconnects?: number;
  };
}

/** 曲末排空续静音的切片上限(µs)= 25ms,与泵帧长(pushLoop FRAME_MS)同量级。
 *  桥按 48k PCM 消费 MFAB AUDIO payload,故每片字节数 = 帧数 × 载体每帧字节(4/8)。 */
const BRIDGE_DRAIN_SILENCE_SLICE_US = 25_000;

/** 自动换歌空窗续静音的最长保持时间(ms)。超时即收工并留一行日志:正常情况下一首
 *  内容在数秒内到达;超过说明队列尾/成员异常,再写只会白涨 ring 与投递水位。
 *
 *  4.11.15:12s → 20s。240 实测「跳过无音源曲 + 离线成员阻塞 + 无预取」最坏空窗
 *  16.8s:12s 到点收工后设备 7s 缓冲播完即出现 5.8s 真静音(silenceChunks=4)。
 *  提到 20s 覆盖该最坏值;正常路径仍由 `[pump][play] 音源就绪` 触发的
 *  endBridgeAutoTrackGap("content") 提前收工,不额外写静音。
 *
 *  [4.11.19] 20s → 40s。240 实测 2026-11-05 14:06:26→14:06:59 一次自动换歌
 *  空窗 **33s**(下一首 `RESOLVE-AUDIO` 23.5s / `judgePlayable` 10s 超时 /
 *  两次 transient 负缓存)。20s 到点收工后剩 13s **完全无料** ⇒ queueMs=0 ⇒
 *  RAOP 落后墙钟 ~2s ⇒ 6 次 `pacing rebase(lag)` + `newgen-skip 13.48s`。
 *  上限必须覆盖音源解析预算,不能让"补静音比空窗先结束"。 */
const BRIDGE_GAP_FILL_MAX_MS = 40_000;
/** [治本 v3 2026-11-25] 填洞的「环头超视界量」上限(µs)。环头只比视界多出这一点点时,
 *  说明是切歌/取源真空;超过则说明内容整体在远处(如单测 ① 环头 15s),整体前移更高效。
 *  [2026-11-29 修可闻缺口] 2s → 8s:240 21:16 实证「环头超视界 5.1s」被这条门挡掉,
 *  填洞不触发 ⇒ cand=0 连续 5s ⇒ 游标 stale ⇒ 重锚清缓冲 + 设备负向 Lost sync(-5.69s),
 *  可闻 5s 空洞。填洞本身只覆盖 [cursor, horizon](≤5.5s),上限抬高不会灌几十秒静音。 */
const BRIDGE_HOLE_OVERSHOOT_MAX_US = 2_000_000;
/** [治本 v4 2026-11-25] `continuity=1` 允许「接续」的前提:时间线是干净的。
 *  `bridgeTimelineOffsetUs` 越过 ±1s 说明这条时间线已被死锁重基准打歪 —— 此时
 *  continuity 不 epoch++、不清 offset,会把坏偏移直接传给新曲打戳(真机 05:04:
 * offset=-6.7s ⇒ continuity=1 ⇒ 6 秒后开始 5 连死锁,offset 累到 -34M)。
 *  降级 REBUILD 可断开这个自我强化闭环; 代价是切歌处一个极短断点。 */
const BRIDGE_CONTINUITY_OFFSET_MAX_US = 1_000_000;

/** 控制端(WS)全部断开、但仍有桥成员在播时的最长保留时间(ms)。桥是真实听者,
 *  不随控制端掉线立即拆;超过该时长仍无任何 WS 连接才终态回收(防「无听众还继续
 *  解码整队歌」的内存/CPU 双泄漏)。 */
const BRIDGE_LONELY_KEEP_MS = 120_000;

/** [P0-C] 连续性接续状态的最长保鲜期(ms):桥投递游标超过该时长没有前进 ⇒
 *  视为真的断粮,`continuityHandoffLive()` 失效、组状态回到 BUFFERING。
 *  必须大于 `BRIDGE_PUSH_TICK_MS`(250ms)并留出解码启动空窗(实测 1~2s),
 *  但明显小于「旧曲尾巴播完」的 30s 前瞻 —— 那段期间游标一直在前进。 */
const CONTINUITY_HANDOFF_STALE_MS = 3_000;

/** 桥窗口诊断日志(bridge-window)节流间隔(µs)= 2s,与 bridgeSession 的 ev:"tick"
 *  同频,便于两侧对数。只影响日志行数,**不参与任何判据、不影响投递**。 */
const BRIDGE_WINDOW_DIAG_THROTTLE_US = 2_000_000n;

/** 开局 bulk 的安全钳余量(ms):bulk 上限 = min(BRIDGE_BACKFILL_MAX_US,
 *  BRIDGE_QUEUE_HARD_CAP_MS − 当前排队 − 本余量)。取 1s 的理由:硬上限超了是
 *  `socket.destroy()` 断连重连(bridgeSource.ts 的 hardCap 分支),比少投更糟;
 *  而 6s bulk + 0 排队时 16 − 0 − 1 = 15s > 6s ⇒ **健康路径行为零变化**,
 *  只在"已有存量排队"时才收紧。 */
const BRIDGE_BULK_QUEUE_MARGIN_MS = 1_000;
/** [2026-12-01 首波限流] 换代后第一波只投 4s（设备队列实测 4.16s、目标 3.5s），
 *  之后按 1.5x 爬升到常规 8.5s 视界。深水位(24s+)换曲时若一次灌满，桥接收队列会
 *  积压溢出（2026-11-30 实测 backlog=16025ms → 裁掉 11325ms ⇒ 三台同时无声）。 */
const BRIDGE_FIRST_WAVE_US = 4_000_000n;
const BRIDGE_FIRST_WAVE_RAMP_NUM = 3n;
const BRIDGE_FIRST_WAVE_RAMP_DEN = 2n;

/** [2026-12-02 直连首波限幅] 切歌后直连成员的实收前沿从 6s 起步、每秒放宽 2s，
 *  约 12s 爬回 30s 稳态。深水位一次性灌满会把只有几十 KB TCP 窗口的设备(ESP32)
 *  打到零窗口 —— 设备读线程停几十秒后只能自愈重连(240 实测 22.7s 长静音)。
 *  原值 4s + 1.5s/秒（17s 才爬满）水位涨得太慢：曲目前段设备实际只存 4~8s，
 *  一次网络抖动/GC 就抽干 ⇒ 可闻空洞（2026-12-02 用户现场：空洞在歌曲前段，
 *  不在曲末）。提速但保持平缓：斜率只取 2x/秒（水位净增 1x/秒，约 11s 到容量），
 *  起点 6s 仍低于设备容量/预填充档位；首波突发量由 sendPaused（WS 缓冲 1/8
 *  容量、上限 256KB）继续兜住，不会回到零窗口事故。 */
const DIRECT_FEED_CAP_BASE_US = 6_000_000;
const DIRECT_FEED_CAP_TARGET_US = 30_000_000;
const DIRECT_FEED_RAMP_US_PER_SEC = 2_000_000;

/** [2026-12-05 冷启动节流] 直连出口发送速率上限(倍实时)。
 *
 *  为什么需要:ESP32 冷启动/切歌时服务端把 30s 预投**瞬间**写进 WS;设备 httpd 的
 *  WS 读帧任务处理不过来,日志 `httpd_ws_recv_frame failed with -1` 后**主动关闭
 *  连接** 34s(240 实测,用户听感=出声几秒后长时间无声音)。期间服务端 ws 仍可写,
 *  完全不知情。
 *
 *  用令牌桶把突发摊平:额度按 1.5x 实时补充,单次 250ms tick 最多出 ~0.375s 音频。
 *  2026-12-05 压测(块 1024 + prefill 1s):设备已连接时稳态 wsBuffered=0;
 *  人为断网 15s 造成 264KB WS 积压,sendPaused 触发 1 次后自行排空,**未断连**。
 *  去掉限速会把积压一次性灌入(1536 块实测断连),故保留 1.5x。
 */
const EGRESS_RATE_MULTIPLIER = 1.5;
/** 令牌桶容量(µs):长期停发后最多允许一次 0.5s 的突发,不积攒额度猛灌。 */
const EGRESS_BURST_US = 500_000;

/** [2026-12-05 追赶倍速] 设备刚连上/缓冲被抽干时的出口倍速。
 *
 *  对齐 MA「重连后以线速重建 latency buffer」的做法:MA 没有出口限速,只受设备
 *  `buffer_capacity` 约束。我们保留稳态 1.5x(ESP httpd 对持续高速率敏感),但允许
 *  `issuedAhead` 明显低于目标水位时短时提到 3x,把设备缓冲尽快填回目标。
 *  追平后立刻回 1.5x,避免长时间高速率。 */
const EGRESS_CATCHUP_MULTIPLIER = 3;
/** 已发前沿落后目标水位超过该值 ⇒ 进入追赶(3x)。 */
const EGRESS_CATCHUP_ENTER_MS = 300;
/** 追上到距目标该值以内 ⇒ 退出追赶(回 1.5x),回差避免在阈值附近抖动。 */
const EGRESS_CATCHUP_EXIT_MS = 100;

/** [2026-12-05 P0] 出口拥塞多久后主动断开重连（对齐 MA
 *  `connection.py::_disconnect_due_to_queue_overflow`）。
 *
 *  为什么需要：设备 httpd 读线程卡死/零窗口时，服务端仍可写，队列会一直积压；
 *  旧行为是「无限丢最旧帧 + 连接照旧」，设备侧时间线出现无法自愈的空洞，而服务端
 *  一直认为连接 live。MA 的口径是「客户端太慢 ⇒ 断开重连，重走握手/stream-start」。
 *  这里用「队列非空但连续 N 秒一帧都没发出去」作为判据：正常 1s 预填充/稳态播放时
 *  每次腾出空间都会出队，不会误判；只有设备真正停读才持续无出队。
 *
 *  阈值取 30s：2026-12 现场验证过「断网 15s 自助愈、0 断连」，必须留足瞬时断网余量；
 *  只有设备读线程真卡死（服务端仍能写、`sendPaused` 长期不恢复）才值得断连重来。
 */
const QUEUE_OVERFLOW_RECONNECT_MS = 30_000;
/** [2026-12-05 分段水位] 深缓冲保护：设备仍有 ≥2s 可播音频时不因「无出队」断连。 */
const QUEUE_OVERFLOW_SAFE_RUNWAY_MS = 2_000;/** 主动断开后的重拨梯度（秒，对齐 MA AirPlay provider
 *  `AIRPLAY_REJOIN_ATTEMPT_DELAYS = (5, 15, 30, 60, 120)`）：
 *  设备从网络黑洞恢复通常要几十秒，首拨 5s 能尽快接回，后续逐级拉长，
 *  避免设备还没恢复时高频空拨。 */
const QUEUE_OVERFLOW_REDIAL_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000];
/** 同一设备两次「拥塞重连」的最小间隔，避免链路反复抖动时形成断连风暴。 */
const QUEUE_OVERFLOW_RECONNECT_COOLDOWN_MS = 60_000;
/** [2026-12-05 P0] 设备未上报 `max_duration_us` 时的缺省缓冲时长上限
 *  （对齐 MA `PlayerPersistentState.max_duration_us = 30s`）。 */
const DEFAULT_MAX_BUFFER_DURATION_US = 30_000_000;

/** 「拥塞重连」全局限流：key = clientId/host，value = 上次触发时刻。 */
const queueOverflowReconnectAt = new Map<string, number>();

/** 换代投递损失统计窗口（2026-11-20）。
 *
 *  为什么需要：换代时投递会停顿（新代次首帧被窗口上界挡一拍 + 结构性缺口），
 *  而投递速率恒 1x ⇒ **停顿是净损失、永不补回**，直接吃掉桥侧垫子（`inQueueMs`）。
 *  240 实测 16:06 那次：20 秒窗口少投 5.65 秒 ⇒ 垫子 7.0→2.7 秒 ⇒ delta 转负 ⇒
 *  听感秒级断续。
 *
 *  这条日志把"每次换代亏多少"变成可测量的量：攒几天拿到真实分布（P95），
 *  才谈得上给「换代补足阈值」定一个有依据的值 —— 现在 4s/6s 都是估的。 */
const BRIDGE_GEN_LOSS_WINDOW_US = 20_000_000;
/** 每帧时长(µs)，与 streamEngine.FRAME_MS 同源（不 import 以免循环依赖）。 */
const BRIDGE_GEN_LOSS_FRAME_US = 25_000;
/** 逐成员投递队列的重试节拍（ms）。与桥投递定时器同量级；只在队列非空时存在。 */
const AUDIO_QUEUE_TICK_MS = 250;

export interface SendspinServerOptions {
  pairkeys: Identity;
  identityDir?: string;
  pairingPskHex?: string;
  serverName?: string;
  log?: SendspinLog;
  /** 允许 legacy 明文客户端(无 Noise 加密,前加密时代协议,如 ESPHome/sendspin-cpp
   *  与 aiosendspin<7)。缺省 true(与 Music Assistant 的 allow_legacy_clients 一致)。
   *  关闭后明文 client/hello 直接 fail,仅合规加密客户端可连。 */
  allowLegacyClients?: boolean;
  /** 推流**默认编码偏好**(插件配置页 `preferred_codec`):`pcm` 或 `flac`。
   *  缺省 `pcm`(见 negotiateCodec 注释里 2026-09-17 ESP32 真机实测)。这只决定
   *  **优先顺序**,不是强制:设备不支持所选时仍自动退到另一种。 */
  preferredCodec?: SendspinCodecPreference;
  /** sink 自愈**自动远程重启**(L2)开关 —— 缺省 **false**。
   *
   *  为什么默认开:2026-10-05 起设备侧(`sendspin-cpp`)自带自愈 ——
   *  `sendspin.player: Failed to send audio chunk` 1 分钟内累计到阈值就本地
   *  `App.restart()`(esp32-player2 已实装并实测生效)。本地重启是**唯一能清
   *  `pending_start_` 锁**的手段,设备自己就会按 ⇒ 服务端再按一次就是叠加
   *  (刚起回来又被按死)。所以默认开的同时,escalateSinkRecovery 里必须挂两道
   *  前置闸(1 conn 已断 / 2 同 host 冷却窗内已下发),见下面 L2 分支。
   *
   *  想退回保守模式:把 `sendspin-renderer` 的 `sink_auto_restart` 设 false。
   *  阶梯节奏:3 窗 stalled → L0 告警 → 满 60s → L1 `stream/end` 探针
   *  → 再满 5min → L2 远程重启(下发后长冷却 10min)。 */
  sinkAutoRestart?: boolean;
  /** 连接完成 server/activate（播放器可用）后的回调——用于注册 QueueController 播放器。 */
  onActivated?: (conn: SendspinConnection) => void;
  /** 连接关闭（含握手失败/断流）后的清理回调。 */
  onClosed?: (conn: SendspinConnection) => void;
}

export type SendspinLog = (level: LogLevel, msg: string) => void;

// 复用统一 logger：等级前置、运行期 LOG_LEVEL 过滤、结构化字段口径与主进程一致。
const defaultLogger = createLogger("sendspin");
const defaultLog: SendspinLog = (level, msg) => defaultLogger[level](msg);

export const DEFAULT_SUITE: NoiseSuite = "25519_ChaChaPoly_SHA256";

/** 归一化 socket 对端地址:Node 在双栈监听下会把 IPv4 报成 IPv4-mapped IPv6
 *  (`::ffff:192.168.10.245`),直接拿去当 6053 目标会被当主机名解析。 */
export function normalizeRemoteHost(host?: string | null): string {
  if (!host) return "";
  const h = host.trim();
  // ::ffff:a.b.c.d → a.b.c.d
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(h);
  if (m) return m[1]!;
  if (h === "::1") return "127.0.0.1";
  return h;
}

export interface NoRedialEntry {
  reason: string;
  /** 抑制到期时刻(ms epoch)。`Infinity` = 不过期(仅测试用)。 */
  until: number;
}

/** goodbye 重拨抑制的存活时长。
 *  ⚠️ **必须有限**(2026-09-25 真机定位):设备**硬断电**不发 goodbye,那条 socket 会
 *  永久沉积在服务端(见 SendspinConnection 的心跳注释)。抑制若永久有效,设备重新上线
 *  后只要撞上一次 `another_server` 仲裁就被永久拉黑、再也连不回来 —— 与「自动重连」
 *  的目标正面冲突。5 分钟足够避开「设备切换 server」的瞬时抖动,又不会锁死。 */
const NO_REDIAL_TTL_MS = 5 * 60 * 1000;

export class SendspinServer {
  /** [S8 复核④]逐设备入向 ring 积压(ms)—— 主进程经 bridgeHealth rpc 转发的
   *  airplay bridgeStats 数据(backlogMs 口径,如实命名:这不是设备侧持有深度,
   *  是子进程入向未消费量;设备稳态健康值 ~1s、被追发抽干时 0~175)。广播 tick
   *  的逐设备投递窗口上沿用它;无数据 = 缺省 2s 窗口不变。放在 server 级(非组级):
   *  数据源是服务器全域的桥水位,childMain 的 "bridgeHealth" rpc 只拿得到
   *  server 引用,由 tick 经 this.server 读取。 */
  readonly bridgeBacklogMs = new Map<string, number>();

  /** 主进程(supervisor bridgeStats 转发链)写入逐设备积压。整体替换语义:
   *  上行是每 2s 的全量快照,陈旧设备(已摘桥)自然从新快照里消失。 */
  setBridgeBacklog(backlogMs: Record<string, number>): void {
    this.bridgeBacklogMs.clear();
    for (const [id, ms] of Object.entries(backlogMs)) {
      if (Number.isFinite(ms) && ms >= 0) this.bridgeBacklogMs.set(id, ms);
    }
  }

  /** [组A] 逐设备累计 late 帧(RAOP 352/44100≈7.98ms/帧)—— 自愈分级 retime 的
   *  shift 估计输入。与 bridgeBacklogMs 同链上行(bridgeStats → supervisor →
   *  bridgeHealth rpc → 本 map),整体替换语义同上。 */
  readonly bridgeLateTotal = new Map<string, number>();

  setBridgeLateTotal(lateTotal: Record<string, number>): void {
    this.bridgeLateTotal.clear();
    for (const [id, n] of Object.entries(lateTotal)) {
      if (Number.isFinite(n) && n >= 0) this.bridgeLateTotal.set(id, n);
    }
  }

  /** [方案A 2026-11-26]逐设备「已收未播」(ms,airplay bridgeSession tick 的 deltaUs)。
   *  与 `bridgeBacklogMs` 同链上行,合起来 = 「泵一停投桥还能撑多久」的完整口径。
   *  消费点 = 曲末排空的续静音量(见 streamEngine `bridgeHoldMs`)。整体替换语义同上。 */
  readonly bridgeDeviceLeadMs = new Map<string, number>();

  setBridgeDeviceLead(deviceLeadMs: Record<string, number>): void {
    this.bridgeDeviceLeadMs.clear();
    for (const [id, ms] of Object.entries(deviceLeadMs)) {
      if (Number.isFinite(ms) && ms >= 0) this.bridgeDeviceLeadMs.set(id, ms);
    }
  }

  /** 供 IPC 调用：单设备投递重置（水位/游标都在组对象里，转给它所属的组）。 */
  resetDeviceDelivery(deviceId: string): void {
    for (const g of this.groups.values()) {
      (g as unknown as { resetDeviceDelivery(d: string): void }).resetDeviceDelivery(deviceId);
    }
  }


  identity: Identity;
  log: SendspinLog;
  readonly clients = new Map<string, SendspinConnection>();

  /** 查某位成员的开环健康(ok / degraded / stalled)。
   *  ⚠️ 对外视图 `ConnView`(proxy.ts)不带 group,路由不能直接读 conn.group;
   *  这里统一从真实连接表里查,保证对外出口读到的就是服务端真值。 */
  sinkHealthOf(clientId: string): "ok" | "degraded" | "stalled" {
    const c = clientId ? this.clients.get(clientId) : undefined;
    if (!c) return "ok";
    return c.group?.health() ?? "ok";
  }
  readonly groups = new Map<string, SendspinGroup>();
  /** host → 最近一次远程重启下发的时间戳(见 escalateSinkRecovery 的 L2 闸2)。
   *  设备重连会换 **新 conn**,而新 conn 上的 sinkRecoveryLevel / sinkLastRecoveryAt
   *  全是初值 ⇒ 冷却若只记在 conn 上会丢,新 conn 会从头再爬一遍 7 分钟阶梯。
   *  所以按 host 落到 server 层,跨 conn 生效。 */
  readonly lastRestartSentAt = new Map<string, number>();
  /** 不再自动重拨的目标 host:port → 抑制原因 + 到期时刻(手动 dial 立即清除)。 */
  readonly noAutoRedial = new Map<string, NoRedialEntry>();
  /** 手动拨号清除指定目标的重拨抑制(运营商明确意图,供路由层调用)。 */
  clearNoRedial(host: string, port: number): void {
    this.noAutoRedial.delete(`${host}:${port}`);
  }
  /** 记入重拨抑制。`ttlMs <= 0` 表示不过期(仅测试/特殊场景用,生产一律给有限 TTL)。 */
  suppressRedial(host: string, port: number, reason: string, ttlMs = NO_REDIAL_TTL_MS): void {
    this.noAutoRedial.set(`${host}:${port}`, {
      reason,
      until: ttlMs > 0 ? Date.now() + ttlMs : Number.POSITIVE_INFINITY,
    });
  }
  /** 抑制原因;不在抑制期返回 null。过期条目**惰性**清掉(无需定时器)。 */
  noRedialReason(host: string, port: number): string | null {
    const key = `${host}:${port}`;
    const e = this.noAutoRedial.get(key);
    if (!e) return null;
    if (Date.now() >= e.until) { this.noAutoRedial.delete(key); return null; }
    return e.reason;
  }
  /** 该目标当前是否处于重拨抑制期。 */
  isRedialSuppressed(host: string, port: number): boolean {
    return this.noRedialReason(host, port) !== null;
  }
  /** 是否已有通往该目标(或该主机)的**在线**连接。
   *  - 服务端拨出的连接:按 `dialHost:dialPort` 精确匹配;
   *  - 客户端拨入的连接:只有 `remoteHost`(端口未知),按主机匹配。
   *  两路都算「在线」—— 设备已经拨进来时我们再拨出去,设备会按 spec 踢掉一个
   *  (`another_server`),白白抖一次连接。 */
  isConnectedTo(host: string, port: number): boolean {
    if (!host) return false;
    for (const c of this.clients.values()) {
      if (c.dialed) {
        if (c.dialHost === host && c.dialPort === port) return true;
      } else if (c.remoteHost === host) {
        return true;
      }
    }
    return false;
  }
  /** 进行中的拨号 url → 任务(同目标单飞,见 dialPlayer)。 */
  private readonly pendingDials = new Map<string, Promise<SendspinConnection>>();
  /** 该目标是否已有一发拨号在途(单飞闸;供 armDialTarget / mDNS 周期重查共用)。
   *  与 `pendingDials` 同源 —— 目标匹配按 host + port,不要求 URL 字符串完全一致。 */
  isDialing(host: string, port: number): boolean {
    if (!host) return false;
    for (const key of this.pendingDials.keys()) {
      const url = key.slice("dial:".length);
      try {
        const u = new URL(url);
        if (u.hostname === host && (u.port ? parseInt(u.port, 10) : 80) === port) return true;
      } catch { /* 非法 URL 不参与匹配 */ }
    }
    return false;
  }
  pairingPsk: Uint8Array;
  serverName: string;
  /** 运行时可热更新(插件配置页开关,见 PUT /v1/plugins/:id)。 */
  allowLegacyClients: boolean;
  /** 运行时可热更新(插件配置页切换,见 PUT /v1/plugins/:id)。
   *  只影响**之后**建立的新连接/新起播流的 codec 协商,不断当前流。 */
  preferredCodec: SendspinCodecPreference;
  /** 运行时可读(自愈阶梯 L2 分支用;插件配置页可翻,见 SendspinServerOptions)。 */
  sinkAutoRestart: boolean;
  /** 配对记录(长配对 PSK / 未配对批准)。无则握手恒走 sentinel(配对功能关闭)。 */
  pairingStore: PairingStore | null = null;
  /** 配对编排(由 index.ts 在 store 就绪后注入;无则 pair/* 直接忽略)。 */
  pairing: PairingCoordinator | null = null;
  router = new MessageRouter();
  port: number;
  wss: WebSocketServer | null = null;
  /** `listen()` 进行中/已完成的 Promise —— 用于并发互斥(见 listen 注释)。 */
  private listening: Promise<void> | null = null;
  private onActivated?: (conn: SendspinConnection) => void;
  private onClosed?: (conn: SendspinConnection) => void;

  constructor(opts: SendspinServerOptions, log?: SendspinLog) {
    this.identity = opts.pairkeys;
    // 埋点:所有 sendspin 日志(含 group/update、announceStream、client/state、
    // finishPlayback、clearPlayback、sink 自愈、late-join)在 debug 日志开启时
    // 一并落盘,排障时无需再改代码重编(见 debugLog.ts)。
    const baseLog = log ?? opts.log ?? defaultLog;
    this.log = (level, msg) => {
      baseLog(level, msg);
      recordSendspinDebug("log", msg, { level, src: "sendspin" });
    };
    this.pairingPsk = Buffer.from(
      opts.pairingPskHex && opts.pairingPskHex.length === 64 ? opts.pairingPskHex : "1b5e24dbc1aed95fc2a5a338a90c05df44bd10f5ec1f4cd66cbf86272767b9d3",
      "hex",
    );
    this.serverName = opts.serverName ?? "MusicFlow Sendspin";
    this.allowLegacyClients = opts.allowLegacyClients !== false;
    this.preferredCodec = normalizeCodecPreference(opts.preferredCodec);
    this.sinkAutoRestart = opts.sinkAutoRestart !== false; // 默认开,两道闸见 escalateSinkRecovery
    this.port = WS_PORT;
    this.onActivated = opts.onActivated;
    this.onClosed = opts.onClosed;
  }

  get serverId(): string {
    return this.identity.serverId;
  }

  static async create(opts: SendspinServerOptions, log?: SendspinLog): Promise<SendspinServer> {
    const srv = new SendspinServer(opts, log);
    if (srv.identity.privateKey.length === 0 && opts.identityDir) {
      srv.identity = await loadOrCreateIdentity(opts.identityDir);
    }
    return srv;
  }

  /** 绑定 WebSocketServer 于 `:port/sendspin`。幂等;监听失败 reject。 */
  async listen(port = this.port): Promise<void> {
    if (this.wss) return;
    // ⚠️ 并发幂等:`await waitFlacEncoderReady()` 之前就占位,否则两个并发 listen()
    //    都能通过上面的检查 → 双双 bind 同一端口 → 第二个 `EADDRINUSE`。
    //    (引入预热 await 之前不存在这个让路窗口,是 2026-09-17 的新坑。)
    if (this.listening) return this.listening;
    this.listening = this.doListen(port);
    try {
      await this.listening;
    } catch (e) {
      this.listening = null; // 失败后允许重试
      throw e;
    }
  }

  private async doListen(port: number): Promise<void> {
    // 预热进程内 FLAC 编码器(libFLAC 是异步初始化,asm.js 需过一轮 tick)。
    // ⚠️ 必须在收客户端之前完成:否则首个 `encoderFor()` 会抛「尚未就绪」并中断出流。
    const ready = await waitFlacEncoderReady();
    if (!ready) {
      this.log("warn", "libFLAC 预热超时 —— flac 编码将不可用(opus/pcm 不受影响)");
    }
    this.port = port;
    const wss = new WebSocketServer({ port, path: WS_PATH, maxPayload: MAX_REASSEMBLED_BYTES });
    // 第二个参数 req 是升级前的 HTTP 请求 —— 唯一能拿到**对端 IP** 的地方。
    // 服务端主动拨号(dialPlayer)有自己的 dialHost,这里只补「客户端拨入」这一侧。
    // IP 供 ESPHome 6053 只读桥接自动派生目标(无需用户手工填 host)。
    wss.on("connection", (ws, req) => this.onClientConnect(ws, req.socket?.remoteAddress));
    await new Promise<void>((resolve, reject) => {
      wss.once("listening", () => resolve());
      wss.once("error", (e) => reject(e));
    });
    this.wss = wss;
    // 记录真实绑定的端口(listen(0) 时为系统分配的临时端口),供拨号去重键与测试读取。
    const _addr = this.wss.address();
    if (_addr && typeof _addr === "object") this.port = _addr.port;
    this.log("info", `sendspin listening ws://0.0.0.0:${this.port}${WS_PATH} (server_id=${this.serverId})`);
  }

  private onClientConnect(ws: WebSocket, remoteHost?: string): void {
    const conn = new SendspinConnection(this, ws, normalizeRemoteHost(remoteHost));
    this.log("info", `new connection from ${conn.remoteHost || ws.url || "(client)"}`);
  }

  /** 引用计数(仅用于断言):当前已为其建立 6053 只读桥接的对端 host。
   *  由 services/sendspin/esphomeBridge.ts 维护,这里是反向查询入口。 */
  peersByHost(): Map<string, SendspinConnection[]> {
    const m = new Map<string, SendspinConnection[]>();
    for (const conn of this.clients.values()) {
      if (!conn.remoteHost) continue;
      const list = m.get(conn.remoteHost) ?? [];
      list.push(conn);
      m.set(conn.remoteHost, list);
    }
    return m;
  }

  /** 服务端主动拨号(见 spec server-initiated):拨玩家 :8928/sendspin。
   *  WS 方向反转而已,后续 client/init→Noise→hello/activate 与拨入完全一致
   *  (Noise initiator 恒为服务端)。成功返回激活后的连接(已注册 peer)。
   *  同一目标单飞:并发重拨会形成双连接,设备仲裁踢掉一个(2026-09-17 真机
   *  another_server 风暴)。进行中的同目标拨号直接复用,不另开 socket。 */
  async dialPlayer(url: string, timeoutMs = 15000): Promise<SendspinConnection> {
    const singleKey = `dial:${url}`;
    const pending = this.pendingDials.get(singleKey);
    if (pending) {
      this.log("debug", `dial ${url} 已在进行中，复用连接`);
      return pending;
    }
    const task = this.dialPlayerInner(url, timeoutMs).finally(() => {
      if (this.pendingDials.get(singleKey) === task) this.pendingDials.delete(singleKey);
    });
    this.pendingDials.set(singleKey, task);
    return task;
  }

  private async dialPlayerInner(url: string, timeoutMs = 15000): Promise<SendspinConnection> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        try { ws.terminate(); } catch { /* ignore */ }
        reject(new Error("dial timeout"));
      }, timeoutMs);
      ws.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once("error", (e) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error("dial failed"));
      });
    });
    const conn = new SendspinConnection(this, ws);
    // 记住拨号来源:掉线重拨与忘记目标时定位用。
    try {
      const u = new URL(url);
      conn.dialed = true;
      conn.dialHost = u.hostname;
      conn.dialPort = u.port ? parseInt(u.port, 10) : 80;
      // 主动拨出同样记录对端 IP,与「客户端拨入」路径保持一致。
      conn.remoteHost = normalizeRemoteHost(u.hostname);
    } catch { /* URL 非法已在上游校验 */ }
    this.log("info", `dialed ${url},等激活`);
    const t0 = Date.now();
    for (;;) {
      // ⚠️ 必须按 clientId 判「本 conn 已激活」,不能用「clients 出现了新 key」:
      // 旧连接尚未从 clients 摘除时,同 clientId 的新 conn 只是**替换**旧值,key 不是新的
      // ⇒ 旧写法会误判失败并触发下一拍重拨(240 真机 2.5s 连拨风暴的直接一环)。
      if (conn.clientId && this.clients.get(conn.clientId) === conn) return conn;
      // 连接已死直接报错,不傻等超时。
      if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        throw new Error("连接在激活前断开(对方可能拒绝了握手)");
      }
      if (Date.now() - t0 > timeoutMs) {
        try { ws.terminate(); } catch { /* ignore */ }
        throw new Error("activation timeout");
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  /** 连接完成 server/activate 后注册为可播播放器(由 index.ts 注入)。 */
  /** 配对中的连接只登记身份(不碰组音量、不注册 peer):REST 与 PairingCoordinator
   *  都要按 clientId 取到这条连接,而它还没资格播放。 */
  onConnectionPairing(conn: SendspinConnection): void {
    if (conn.clientId) this.clients.set(conn.clientId, conn);
  }

  onConnectionActivated(conn: SendspinConnection): void {
    this.clients.set(conn.clientId!, conn);
    // 上线即对齐:此刻 hello 已解析完(含 `supported_commands`),若这个 clientId 名下
    // 已有组(持久音量恢复 / 同名用户组 / 掉线重连),把权威音量立刻补发给设备。
    // 只 `get` 不 `group()` —— 不要为一个从没播过的设备凭空建空组(空组不会被回收)。
    // 没有持久行时下面的 onActivated → applyPersistedDeviceVolume 会补上;两条都空
    // 则设备保持自身默认(100 = unity),正是我们要的「没设过就不干预」。
    const g = this.groups.get(conn.clientId!);
    if (g) { try { this.syncVolume(g); } catch { /* best-effort */ } }
    this.onActivated?.(conn);
  }

  onConnectionClosed(conn: SendspinConnection): void {
    // [P0-A 代际] 只允许「当前在册的同 clientId 连接」被摘除。旧连接晚到的 close
    // 回调若无条件 delete,会把**刚激活的新 conn** 从 clients 里抹掉 ⇒ isConnectedTo
    // 变 false ⇒ 重拨状态机继续每 2s 拨一发,形成 240 真机上的 15 连拨风暴。
    if (conn.clientId && this.clients.get(conn.clientId) === conn) {
      this.clients.delete(conn.clientId);
    }
    if (conn.group) {
      const g = conn.group;
      conn.group = null;
      g.remove(conn);
      if (g.empty) {
        // 用户组 + 仍有桥在播:WS 断开只是「控制/直连端」掉了,桥(全屋音箱)才是
        // 真正的听者。旧行为直接按空组终态拆桥 ⇒ 全屋静音,得等 tracker 15s
        // stalled 才重投(240 实测 17s 空窗,2026-11-03)。有桥就继续推流,最多保留
        // BRIDGE_LONELY_KEEP_MS;期间重连(add/onActivated)即撤销;超时仍无连接
        // 再走终态回收(无听众的解码仍是内存/CPU 双泄漏)。
        if (g.name.startsWith("ug:") && (g.bridges?.size ?? 0) > 0 && g.current) {
          g.armBridgeLonelyCleanup(BRIDGE_LONELY_KEEP_MS, () => this.reclaimEmptyGroup(g));
          this.log("info",
            `group ${g.name} 控制端断开,仍有 ${g.bridges.size} 台桥在播 → 保持推流(≤${Math.round(BRIDGE_LONELY_KEEP_MS / 1000)}s)`);
        } else {
          this.reclaimEmptyGroup(g);
        }
      }
    }
    this.onClosed?.(conn);
  }

  /** 空组终态回收:停 pump(放掉整首 PCM)+ 清桥 + 关编码器(杀 ffmpeg)+ 出注册表。
   *  队列不动(重连可恢复)。组对象即将被丢弃,组上的活 BridgeMember(handle.stop 是
   *  唯一退出入口)必须清,否则退避重连循环不可触达(单侧孤儿,守卫 ⑩ 终态白名单)。
   *  与 BLK-02 不冲突:BLK-02 保护的是 playGroupCore 的 seek 重建热复用路径。 */
  private reclaimEmptyGroup(g: SendspinGroup): void {
    if (this.groups.get(g.name) !== g) return;   // 已被别的路径回收/同名重组
    if (!g.empty) return;                        // 控制端已重连,不回收
    stopGroupPump(g);
    clearGroupBridges(g);
    const n = g.close();
    this.groups.delete(g.name);
    if (n > 0) this.log("info", `group ${g.name} 空了,关 ${n} 个编码器`);
  }

  /** 用户组(`ug:<gid>`)的 Sendspin 延迟补偿(µs,**按成员**):**正数 = 该客户端更晚出声**。
   *  单测用桩 server 时该方法不存在,调用方一律 `typeof === "function"` 兜底 0。 */
  groupDelayUs(groupName: string, clientId: string): bigint {
    return sendspinDelayUsOfClient(groupName, clientId);
  }

  group(name: string): SendspinGroup {
    let g = this.groups.get(name);
    if (!g) {
      g = new SendspinGroup(name, this);
      this.groups.set(name, g);
    }
    return g;
  }

  /** 当前曲媒体信息(供 /status media 与 /queue currentMedia)。
   *  前端与 HA 靠 media.songId 变化触发歌词/封面刷新;缺了切歌后还挂着第一首。 */
  currentMedia(clientId: string): { songId: string; title?: string; artist?: string; album?: string; coverArt?: string } | undefined {
    const cur = this.groups.get(clientId)?.current;
    if (!cur) return undefined;
    return { songId: cur.songId, title: cur.title, artist: cur.artist, album: cur.album, coverArt: cur.coverArt };
  }

  broadcastGroupState(g: SendspinGroup): void {
    const sendAhead = computeCommonSendAhead([...g.members].map((c) => sendAheadInputOf(c)));
    const stamp = nowUs();
    for (const c of g.members) {
      c.sendJson("server/state", {
        group: { id: g.name, members: [...g.members].map((m) => ({ client_id: m.clientId })) },
        volume: c.appliedGain(),
        muted: c.muted || g.muted,
        position_ms: g.positionMs,
        send_ahead: sendAhead,
        timestamp: stamp,
      });
    }
  }

  /** 把「此刻生效的组音量/静音」下发给该组的**听众**(MA `group` 音量分配的下行等价物)。
   *
   *  听众 = 组内成员 **＋ 该组命名对应的裸设备连接**:
   *  设备**还没起播**时 `conn.group` 仍为空(入组发生在 playCore),但它的单设备组
   *  就是 `groups.get(它的 clientId)`(「组名 = 裸 clientId」的既有约定)——
   *  「上线即对齐」「恢复持久音量」两条路径全靠这一条把命令送到设备,否则要等到
   *  起播才生效(用户看到"改了音量没反应")。
   *
   *  返回真正下发了命令的听众数(0 = 全员不支持 ⇒ 走既有编码增益路径,调用方无需分支)。
   *  幂等、可重复调用;全体发送都是 best-effort(单台失败不连累其余)。 */
  syncVolume(g: SendspinGroup): number {
    let n = 0;
    const done = new Set<SendspinConnection>();
    for (const c of g.members) {
      done.add(c);
      try { if (g.syncVolumeTo(c)) n++; } catch { /* 单台失败不连累其余 */ }
    }
    const bare = g.name ? this.clients.get(g.name) : undefined;
    if (bare && !done.has(bare)) {
      try { if (g.syncVolumeTo(bare)) n++; } catch { /* ignore */ }
    }
    return n;
  }

  stop(): void {
    for (const c of this.clients.values()) c.close();
    this.clients.clear();
    for (const g of this.groups.values()) g.close();
    this.groups.clear();
    this.wss?.close();
    this.wss = null;
    this.listening = null; // 允许 stop → listen 重新绑定
  }
}

/** 从 `client/hello` payload 取设备宣告的缓冲容量(字节);取不到返回 0。
 *
 *  真机实发(ESPHome 2026.9.0 / esp32-player-meet):
 *    `"player@v1_support": { supported_formats: [...], buffer_capacity: 1600000,
 *                            supported_commands: ["volume","mute"] }`
 *  单位是 **byte** —— ESPHome 源码实锤:`components/sendspin/__init__.py`
 *  把 `CONF_BUFFER_SIZE`(media_source 里 `cv.int_range(min=25000)`,明显是字节)
 *  直接塞进 `audio_buffer_capacity`;aiosendspin 同名字段作
 *  `BufferTracker(capacity_bytes=...)` 消费。另兼容 `player_support`(非 v1
 *  键名)与顶层 `buffer_capacity`。 */

/**
 * 心跳状态机纯函数(回归守卫,便于单测;见 2026-09-29 修复)。
 *
 * 给定本论开始前的 alive(上一轮是否收到 PONG)/misses(连续未回计数),
 * 返回本轮后的状态与是否摘牌:
 *   - alive=true :本论发 PING,清零 misses,不摘牌(下一轮 alive 翻为 false)。
 *   - alive=false:本论计入一次未回,misses+1,达到 HEARTBEAT_MAX_MISSES 才摘牌。
 *
 * 语义要点:修复前为「1 次未回即 terminate」(MAX_MISSES=1),修复后容忍单次
 * 抖动(解码/I2S 抖动期漏回一帧 PONG)→ MAX_MISSES=3(≈30s 宽限),与文档 §2.9 一致。
 */
export function nextHeartbeatState(
  alive: boolean,
  misses: number,
): { alive: boolean; misses: number; terminate: boolean } {
  if (alive) {
    return { alive: false, misses: 0, terminate: false };
  }
  const next = misses + 1;
  return { alive: false, misses: next, terminate: next >= SendspinConnection.HEARTBEAT_MAX_MISSES };
}

export function parseHelloBufferCapacity(payload: any): number {
  const support = payload?.["player@v1_support"] ?? payload?.player_support ?? payload;
  const raw = support?.buffer_capacity ?? payload?.buffer_capacity;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

/** 从 `client/hello` payload 取设备宣告的 **player 命令能力**(`supported_commands`)。
 *
 *  真机实发(ESPHome 2026.9.0 / esp32-player-meet):
 *    `"player@v1_support": { supported_formats: [...], buffer_capacity: 1600000,
 *                            supported_commands: ["volume","mute"] }`
 *  键名兼容 `player_support`(非 v1 legacy 键名)与顶层 `supported_commands`。
 *  spec(aiosendspin `models/player.py::ClientHelloPlayerSupport`)只允许
 *  `volume` / `mute` 两个值,故这里只做「取出来 + 过滤成合法值 + 去重」,不猜语义。
 *  取不到 → `[]`(= 未宣告能力 ⇒ 任何设备命令都不发,音量回退编码增益路径)。
 *
 *  这是**发送侧的唯一门禁**:spec 要求 `server/command` 的 command 必须落在设备宣告的
 *  列表内(MA `player/v1.py:600-616` 就是先查 `supported_commands` 再发)。 */
export function parseHelloSupportedCommands(payload: any): string[] {
  const support = payload?.["player@v1_support"] ?? payload?.player_support ?? payload;
  const raw = support?.supported_commands ?? payload?.supported_commands;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== "string") continue;
    const s = v.trim().toLowerCase();
    if ((s === "volume" || s === "mute") && !out.includes(s)) out.push(s);
  }
  return out;
}

/** 从 `client/hello` payload 取设备宣告的**格式能力**(`player@v1_support.supported_formats`)。
 *
 *  真机实发(ESPHome 2026.9.1 / esp32-player2 C4:9E:7E:08:75:64,240 服务端日志实录):
 *    `"player@v1_support": { supported_formats: [
 *        {codec:"flac", channels:2, sample_rate:48000, bit_depth:16},
 *        {codec:"flac", channels:1, sample_rate:48000, bit_depth:16},
 *        {codec:"opus", channels:2, sample_rate:48000, bit_depth:16},
 *        {codec:"pcm",  channels:2, sample_rate:48000, bit_depth:16} ], ... }`
 *  即**按「编码 × 声道」逐条**上报采样率/位深 —— 取 `max(sample_rate)` 就是这台设备
 *  能吃的最高采样率(batch48 第一步「按设备能力的目标采样率」的自动探测源)。
 *  键名兼容 `player_support`(非 v1 legacy 键名)与顶层 `supported_formats`。
 *
 *  ESPHome 侧语义(components/sendspin 官方文档):`sample_rate` 取值 16000~96000、
 *  默认 48000,**会宣告给服务端**;配成 ≠48K 时 Opus 自动从 codecs 列表消失
 *  (Opus 格式恒 48K,硬天花板)。故这里把 codecs 一起回传,日志/面板可回显。
 *  取不到 → `{ maxSampleRate: 0, codecs: [] }`(旧固件不宣告 ⇒ 回落缺省 48000)。 */
export function parseHelloSupportedFormats(payload: any): { maxSampleRate: number; codecs: string[] } {
  const support = payload?.["player@v1_support"] ?? payload?.player_support ?? payload;
  const raw = support?.supported_formats ?? payload?.supported_formats;
  // 兼容「payload 本身就是格式数组」（legacy/裸报文本，与解析缓冲容量那套键名兼容同一思路）
  const list = Array.isArray(raw) ? raw : Array.isArray(payload) ? payload : null;
  if (!list) return { maxSampleRate: 0, codecs: [] };
  let maxSampleRate = 0;
  const codecs: string[] = [];
  for (const f of list) {
    if (!f || typeof f !== "object") continue;
    const r = Number((f as any).sample_rate);
    if (Number.isFinite(r) && r > 0 && r > maxSampleRate) maxSampleRate = Math.round(r);
    const c = typeof (f as any).codec === "string" ? (f as any).codec.trim().toLowerCase() : "";
    if (c && !codecs.includes(c)) codecs.push(c);
  }
  return { maxSampleRate, codecs };
}

/** 设备缓冲容量的**可用比例**——留安全余量,不把设备灌满。
 *
 *  2026-09-24 真机 A/B 实测(ESPHome 2026.9.0 / esp32-player-meet,
 *  `buffer_capacity=1600000B`,FLAC 实测 105052 B/s):
 *    - 档位 10s(= 1.05MB,**66%** 占用)→ 设备侧 `Failed to send audio chunk`
 *      = 0、`Lost sync` = 0,100s 全程干净;
 *    - 档位 30s(按 100% 容量钳到 15.23s)→ 设备在 **PLAYING 后 15.30s**
 *      开始连续 `Failed to send audio chunk`(设备拒收 = 缓冲满),并伴随
 *      `Lost sync (85352us off)` 风暴 —— 15.30s 与 1600000/105052=15.23s 吻合,
 *      即「灌满到 100% 后每一帧都被拒」。
 *
 *  为什么要余量(而不是像 aiosendspin 那样直接用 100%):
 *    aiosendspin 的 `BufferTracker` 累计的是**每个 chunk 的真实压缩字节数**
 *    (字段就叫 `capacity_bytes`),而本仓是**按时长**记账
 *    (`depth = cursor − now`,再乘平均码率换算),两者不等价:
 *    FLAC 瞬时码率随内容起伏,加上每 chunk 的协议头开销与最多一帧(25ms)
 *    的目标水位过冲,按 100% 算必然踩线。取 **0.6** 实测安全
 *    (10s 档那次实测占用 66% 已干净,0.6 再加一档余量)。
 *
 *  想用更深的档位 → 在 ESPHome 里调大 `buffer_size`(容量越大,
 *  同一比例对应的秒数越多),而不是把这个比例调高。 */
// [2026-11-30 水位到底] 0.6 → 0.95：字节闸是**真实压缩字节**口径（不是时长估算），
// 5% 余量足够吸收单帧长度与记账误差；设备 buffer_capacity 本身即硬上限
// （canAccept ① 仍按 100% 兜底）。用户口径：水位只做上限余量，设备能收多少收多少。
export const DEVICE_BUFFER_HEADROOM_RATIO = LEGACY_V41514 ? 0.6 : 0.95;

export class SendspinGroup {
  name: string;
  server: SendspinServer;
  members = new Set<SendspinConnection>();
  /** 组音量(0-100)。出厂 `DEFAULT_SENDSPIN_VOLUME`(=20,不取满 100)——
   *  设备重连上线时 `add()` 会把它当输出级音量刷给设备,默认值必须落在安全侧;
   *  用户真正设过的音量由 `sendspin_device_state` 播种(见 add() 内注释)。 */
  volume = DEFAULT_SENDSPIN_VOLUME;
  /** 组音量是否已被播种/显式设置过 —— 只播种**一次**,之后用户显式调的值不再被覆盖。 */
  volumeSeeded = false;
  muted = false;
  /** 暂停标记(对齐 MA `PlaybackStateType.PAUSED`):曲目仍在组上但推流挂起。
   *  仅用于 `group/update` 状态广播 —— 协议层没有 pause 命令,暂停不下发任何设备命令。 */
  paused = false;
  /** 静态输出延迟(ms)。对齐 MA `CONF_SENDSPIN_STATIC_DELAY`,range=(0,5000)。
   *  只写给宣告了 `set_static_delay` 的设备,未宣告一律不发。 */
  staticDelayMs = 0;
  positionMs = 0;
  /** 对外显示用位置(真实可听 + 桥 commandedLead)。唱完/切歌判定仍用 positionMs。 */
  displayPositionMs = 0;
  /** [显示] 粘住的「游标超前墙钟深度」(ms)。cursor 在换代/重锚时复位到 now,
   *  会让 `cursor - now` 从 ~5.5s 突变成 0 ⇒ 显示位置凭空 +5.5s ⇒ 被
   *  capDisplayByElapsed 钳住 ⇒ 进度条停顿数秒(用户 2026-11-25 报「视觉上快速
   *  停顿又继续」,音频正常)。这里**限速跟随**而非硬粘:每拍最多变 50ms,
   *  突变被抹平, 真实缓冲缓变仍能跟上(不会长期偏离)。换曲/seek 时随
   *  displayPositionMs 一并清 null。 */
  displayDepthMs: number | null = null;
  /** 显示位置已归属的 songId(按**组**记,不按泵实例记)。曲末泵换代(handover)时
   *  新泵实例的同名曲首帧不能清零显示,否则「曲末 pin 到时长 → 换代回真实值」= 回退 9s。 */
  displaySongId = "";
  /** 显示口径里已加回的桥 lead(ms)。按曲粘住:曲末桥会话收尾瞬间 hasBridges() 会翻 false,
   *  若跟着翻 0,显示位置当场掉 2.05s(实测 243→241)。 */
  displayLeadMs = 0;
  /** [D1 2026-11-26] 最近一次观测到桥句柄存在的时刻(ms)。
   *  曲末桥会话收尾的瞬间 `hasBridges()`(= bridges.size>0)会翻 false:
   *  **群组桥有多个句柄**(HiVi+iEAST)同时归零概率低,天然躲过;
   *  **单机桥只有 1 个** ⇒ 每首曲末 `continuityGates()` 与 `anchorLead` 双双
   *  掉到非桥分支:放弃接续锚点(⇒ 换代清队列,桥侧 stale reason=seek 作废
   *  ~3.5s 内容 = 可听静默缺口)+ lead 从 2.5s 掉回 2.05s 重新立锚。
   *  240 实测(2026-11-26 19:35~19:45 solo 段):每首曲末一次,群组段 0 次。
   *  粘住窗口内一律按「仍有桥」判定,与群组多句柄语义对齐。 */
  bridgeSeenAtMs: number | null = null;
  /** 可听进度是否已越过上报下界:未越过(静默预填充/seek 重建中)时 pollCore 报 buffering,
   *  客户端据 playbackState!=PLAYING 停止本地插值,修复「切歌进度前进~2s 又跳回 0」循环。 */
  audibleStarted = false;
  /** [P0-C 2026-11-29] 连续性接续中:自动换歌时新曲锚在旧曲环尾、旧曲仍在可听,
   *  但新曲自身尚未越过 `audibleStarted` 下界(泵侧按 30s 前瞻,`positionMs` 要等
   *  旧曲尾巴播完才 > 0)。此刻音频是连续的,不能按「可听前」报 BUFFERING ——
   *  否则 UI/HA 在换曲窗口里卡 ~35s(240 真机 08:04/08:15 两次实测)。
   *
   *  置位条件:接续成立 + 仍有桥在消费(bridges>0)。仅在 `noteBridgeDeliveryProgress`
   *  观测到投递游标前进时刷新时间戳;超过 `CONTINUITY_HANDOFF_STALE_MS` 未前进
   *  ⇒ 视为真的断粮,`continuityHandoffLive()` 返回 false,状态回到 BUFFERING。
   *  清除:audibleStarted 变 true / 非接续起播 / stop / seek。 */
  continuityHandoff = false;
  /** [P0-C] 接续期间最近一次观测到「桥投递游标前进」的墙钟毫秒。 */
  continuityProgressAtMs = 0;
  /** [P0-C] 接续状态是否仍然有效(投递真的在前进,不是只剩一个陈旧标记)。 */
  continuityHandoffLive(nowMs = Date.now()): boolean {
    return (
      this.continuityHandoff &&
      this.hasBridges() &&
      this.continuityProgressAtMs > 0 &&
      nowMs - this.continuityProgressAtMs <= CONTINUITY_HANDOFF_STALE_MS
    );
  }
  /** [P0-C] 桥投递游标前进时调用(见 bridgeBroadcastTick)。 */
  noteBridgeDeliveryProgress(nowMs = Date.now()): void {
    if (this.continuityHandoff) this.continuityProgressAtMs = nowMs;
  }
  timelineBaseUs = 0n;
  /** [R1 2026-11-29] 组级**持久**时间线尾(内容轴 µs)。跨泵代次保留:
   *  `timelineBaseUs` 是「本泵当前游标」,泵换代后归零;这里的值只增不减,
   *  用来给新泵锚点兜底 —— 新时间戳不得低于设备已经收过的帧,否则设备判
   *  「时间戳倒退」并报负向 Lost sync(240 20:06 实证)。
   *  清零点 = 已向设备发过边界的路径(`close()` 非接续 / `clearPlayback` /
   *  `finishPlayback`),那些路径的旧时间线已作废。 */
  timelineTailUs = 0n;
  /** 当前播曲(由 ProtocolPlayer.playMedia 写入,供 pollState/自动切歌判定)。 */
  current: { songId: string; title?: string; artist?: string; album?: string; coverArt?: string; mime?: string; durationMs: number } | null = null;
  /** 自然曲终「冻结时长」(对齐 MA `metadata_role.freeze_progress()` —— MA
   *  `providers/sendspin/playback.py::_stop_push_stream(snapshot_progress=True)`
   *  只在自然 EOF 前冻结进度/时长,此后组侧只重发最后一次锚点)。
   *  用途:pollCore 在 `current` 已清(playing=false,驱动 auto-advance 的唯一来源,
   *  不可破坏)时,`durationMs` 兜底读它 —— 让自然曲终的 UI 停在
   *  「当前时间 4:22 / 总时长 4:22」,而不是清 current 后总时长归 0:00。
   *  写入点:streamEngine 自然曲终 / linkDied / 异常终止(位置本就冻结,只补时长
   *  这一个维度);清零点:起播失败 / stop / stopGroup / 借流收尾(playerCore 各
   *  `current = null` 的复位站点)。 */
  frozenDurationMs = 0;
  /** 延迟的 stream/start 目标集(见 protocolPlayer.playMedia 注释:解码可达 10s,
   *  立即宣告会让设备在空等中丢弃该流)。由 pushFrame 在**首个音频帧之前**兑现。
   *  数组(多房间组每个成员各兑现一次);单设备组退化为单元素,与旧单字段语义一致。 */
  pendingAnnounces: SendspinConnection[] = [];
  /** 兑现某个成员的延迟 stream/start —— **只在该成员首块音频已产出时**调用。
   *
   *  ⚠️ 不能「先宣告、再等编码器吐货」(2026-09-24 真机:播放中把 Sendspin 播放器
   *  加入群组,走 FLAC 链路的新成员不出声,PCM 正常)。原因:
   *   FLAC 是块编码器(libFLAC 自选块大小,约 4096 样本 ≈ 85ms),新成员的编码器
   *   要攒满一块才吐首帧;而 PCM 每批即刻产出。于是只有 FLAC 会在
   *   `stream/start` 与首块音频之间留出 ~85ms 空窗 —— 这正是本文件已记录过的
   *   事故形态:「收到 Stream Started 却在等待中丢弃该流 → 不做 codec header
   *   处理、扬声器不启动 = 无声」。
   *   MA 的 `_pending_stream_start` 同样是**首块就绪才发**,故这里改为逐成员兑现。
   *
   *  附带收益:codec_header 此刻必定是该成员编码器的**真实 STREAMINFO**
   *  (`realFlacHeaderB64` 已有值),不再回落到合成头(合成头曾因 block size /
   *  位深与实流不符导致严格解码器逐帧校验失败 → 日志全绿但无声)。 */
  flushAnnounceFor(c: SendspinConnection): void {
    // spec:「server MUST NOT send stream/start unless the latest client/state
    // reports available:true」。设备**明确**报 available:false 时本轮不宣告,
    // 条目留在队列里,下一帧(pushFrame 每帧都会调本函数)自然重试;
    // 未上报过 available 的设备(真机固件即如此)不受影响(见 clientWantsStream)。
    if (!c.clientWantsStream()) return;
    // 去重:多首连续起播可能把同一 conn 压入多次(上一首没产帧就没兑现过),
    // 只删第一个会留下陈旧条目,后续被误兑现成第二份 stream/start。
    let i = this.pendingAnnounces.indexOf(c);
    if (i < 0) return;
    while (i >= 0) {
      this.pendingAnnounces.splice(i, 1);
      i = this.pendingAnnounces.indexOf(c);
    }
    // 注:v4.6.39 的「新流宣告前补发一条 stream/clear」兜底已在 MA 对齐改造中删除 ——
    // 过渡期不再发 stream/end + stopped,设备无需 clear 解 IDLE 闩锁(见 clearPlayback /
    // finishPlayback 注释);keep_stream 路径的 clear 由起播侧 clearPlayback 负责。
    try {
      c.announceStream();
    } catch {
      /* 单成员宣告失败不连累其余 */
    }
  }

  /** 兜底兑现所有仍未发出的延迟宣告:全程一帧都没产出的成员也要拿到 stream/start,
   *  否则客户端会空等一个永不开始的流(与旧行为一致)。 */
  announcePending(): void {
    const list = this.pendingAnnounces.splice(0);
    for (const c of list) {
      try { c.announceStream(); } catch { /* 单成员宣告失败不连累其余 */ }
    }
  }
  private encoders = new Map<string, ChunkEncoder>();

  // ---- 桥接集合(Phase 3,§2.1):与 members **并行**的 AirPlay 桥投递目标 ----
  //
  // 桥成员不是 WS 连接:不进 server/state、不参与 legacy 判定 / sink 自愈 /
  // 音量同步 / keepStream 门禁,故绝不加入 members(51+ 测试与既有语义零变化)。
  // 投递点在 pushFrame 的 pcm:100 编码组循环体里(BLK-01 虚拟组保证组存在)。
  /** deviceId → 桥投递句柄(BridgeMember 满足该接口;测试可注入桩)。 */
  readonly bridges = new Map<string, SendspinBridgeHandle>();
  private readonly bcCursor = new Map<string, bigint>();
  private readonly bcEpoch = new Map<string, number>();
  /** [P0-C] 上一拍的桥投递游标快照:用于判断「投递游标是否在前进」。
   *  只喂 continuityHandoff 保鲜,**不参与任何投递判据**。 */
  private readonly bcCursorPrev = new Map<string, bigint>();
  private isolationOn(): boolean {
    return playerIsolationEnabled();
  }
  /** 「控制端全断、仅剩桥在播」的终态回收定时器(见 armBridgeLonelyCleanup)。 */
  private bridgeLonelyTimer: ReturnType<typeof setTimeout> | null = null;
  /** 当前生效的桥规格(bridgeAttach 同步时记录;seekCore 重建路径据此透传)。 */
  bridgeSpecs: BridgeSocketSpec[] = [];
  /** 每桥投递水位(原 ts 域):≤ 水位的帧已投递/已丢弃;缺失或 0n = 当前代次尚未投递。 */
  readonly bridgeWatermarks = new Map<string, bigint>();
  /** 投递对位诊断节流（deviceId → 上次打点时刻 us）。 */
  readonly bridgePushDiagAt = new Map<string, bigint>();
  /** [Fix D.1 2026-10-31] 每桥「上一次投递给定时器所用的锚点位移」基准。
   *  与当前 shift 不一致 ⇒ 水位属于旧基准,follow 外扩必须失效一拍(见 deliverBridgeWindow)。 */
  readonly bridgeShiftAtDelivery = new Map<string, bigint>();
  /** 开局 bulk 待投桥集合(换代时登记;tick 发现本代新料 ≥6s 时一次性投递,见
   *  bulkBackfillBridge)。250ms tick 供=耗=1x,接收侧水位永远起不来 —— 曲中失声根因。 */
  private bridgeBulkPending = new Set<string>();
  /** 换代首波限流：每设备投递上沿的爬升值（µs，now 域）。达到常规视界后删除。 */
  private readonly bridgeRampCapUs = new Map<string, bigint>();
  private readonly bridgeRampAtUs = new Map<string, bigint>();
  /** 换代投递损失统计（见 BRIDGE_GEN_LOSS_WINDOW_US）：纯观测，不参与判据。 */
  private genLoss = new Map<string, { atUs: bigint; gen: number; frames: number }>();
  /** 桥侧报的缺口（ms）：下一次 bulk 的量上限，补到目标水位即止（见 PaceBumpSink）。 */
  private bridgeBulkDeficitMs = new Map<string, number>();
  /** bulk 投递进行中的桥(期间 tick 对该桥跳过窗口投递,防乱序双写)。 */
  private bridgeBulkInFlight = new Set<string>();
  /** bridge-window 诊断日志的最后输出时刻(µs)。**仅日志节流用,不参与任何判据**;
   *  缺失 = 还没打过。 */
  private bridgeDiagLogAt = new Map<string, bigint>();
  /** 泵侧 tick 观测(2026-11-28,阶段 5 观测补齐):逐设备累计
   *  「未投达设备的帧 / 重锚次数 / 填洞静音片数」。
   *  **纯观测**:不参与任何投递判据,也不改变投递行为;用于 240 真机矩阵 V07/V08
   *  给直连 sendspin 设备取证(此前只有 AirPlay 桥输出 ev:"tick")。 */
  private bridgeLostFrames = new Map<string, number>();
  private bridgeReanchors = new Map<string, number>();
  private bridgeSilenceChunks = new Map<string, number>();
  /** 桥内容代次:notifyBridgeGeneration 递增;ring 帧经 pushFrame 打上 ep 戳,
   *  投递时只投当前代次 —— 旧代次帧即使 ts 落在新窗口内也不可信(中途 seek/
   *  rehost 时旧 cursor 可达 now+10s,仅重置水位挡不住)。 */
  private bridgeContentEpoch = 0;
  /** 本组最近一次换代（切歌/起播）的墙钟毫秒。用于「补偿应用窗口」：
   *  起播瞬间设备缓冲刚建、渲染延迟远未到稳态值，此时应用 -500ms 补偿会表现为
   *  **超前**（真机 2026-11-25 10:35 用户实测：起播时 iEAST 反而领先，切歌/稳态后
   *  才对齐）。故换代后 SETTLE 窗口内不补偿，让设备先进入稳态。 */
  private bridgeGenEpochMs = 0;
  private bridgeStartSeekPending = new Map<string, number>();
  // [2026-11-25 12:18 回退] bridgeGenFirstFrameTs 已删除：它在每次换代时重置并
  // 强制游标回「本代首帧」，与泵侧 contigUs 的换歌接续（新曲首帧接在旧曲尾之后）
  // 直接冲突 ⇒ 新内容时间戳插进旧序列 ⇒ 设备判大批帧过期（真机切歌 droppedFrames
  // 4889 → 197692，+19.3 万帧 = 用户听到的切歌后秒级卡顿）。
  // 起播对齐由 cold 预热（bridgeSession coldPreheat 4.5s）+ 锚点补偿解决，不靠它。
  /** 会话级一次性标记：本次会话已补过 seek（避免每拍重复发 ⇒ 反复清缓冲）。 */
  /** [P0 2026-11-25 死锁修复] start-seek 记账**按代次**(值 = 上次补发时
   *  bridgeContentEpoch),不是会话级 Set 只发一次 —— 同一 session 内重播同一首
   *  (warm session 复用 / 新代次)必须重新对齐,而旧「只发一次」的语义叠加
   *  「补发时 delete 游标」会在重播路径上复发死锁。 */
  private bridgeStartSeekDone = new Map<string, number>();
  /** [P0]死锁兜底:连续「candCount===0 && tail>horizon」的拍数(逐设备)。
   *  连续 2 拍仍无从投递 ⇒ 环时间线整体前移回可投范围 + 全体 BOUNDARY{seek}
   *  重锚(bridge-start-seek-deadlock),禁止无限空转。 */
  private bridgeDeadTicks = new Map<string, number>();
  /** [P0-C 自愈守卫]「设备积压 0 而父侧仍在投」的连续 tick 数(逐设备)。
   *  达到 BRIDGE_LATE_SELFHEAL_TICKS ⇒ 设备在把到达帧全判 late 丢弃(splice 型固件
   *  忽略换锚/时戳域错位),做一次受限重锚;此后受 BRIDGE_TRANSPORT_RECOVERY_GUARD_MS
   *  冷却约束 —— 守卫本身不得变成 churn 源。 */
  private bridgeLateSelfhealTicks = new Map<string, number>();
  /** [P0-C 自愈守卫]上次自愈重锚时刻(逐设备,冷却基准)。 */
  private bridgeSelfhealAtMs = new Map<string, number>();
  /** [组A-分级]自愈档位(逐设备):0/缺=retime 未试 1=retime 已发 2=lightRestart 已发。
   *  升级判定见守卫块;设备恢复健康且距上次动作超冷却窗 ⇒ 复位。 */
  private bridgeSelfhealLevel = new Map<string, number>();
  /** [组A-分级]armed 时刻的设备 late 累计基线(逐设备):retime 的 shift 估计 =
   *  触发时刻 lateTotal − 此基线,只对新增 late 负责(防旧账重放)。 */
  private bridgeLateAtArmed = new Map<string, number>();
  /** [P0]环时间线重基准冷却(ms):一次死锁只前移一次 —— 两台设备共享同一条环,
   *  后判到的那台不能对已对齐的环再前移一次。 */
  private bridgeRebaseAtMs = 0;
  /** [P0-补]泵时间线**显式偏移**(µs,重基准后为负;新代次清零)。
   *  为什么必须动这里而不是 deliveredByGroup/deliveredPeak:打戳公式是
   *    `ts = 组累计交付 + (tsUs − 批前峰值) + pendingTrackLeadUs`
   *  两者**同减会互相抵消**(ts 不变)—— 只有独立偏移项才能让「泵后续新帧」
   *  与「平移后的环」连续。加在 pendingTrackLeadUs 同一处,对成员下发 / ring 入环 /
   *  桥投递的 ts 全链一致生效(整组时间线同源,组内同步不破)。
   *  风险边界:该偏移是**整组**平移;若组内还有直连成员,它们同样按新时间线排程
   *  (与桥一致,组内同步优先)。新内容代次(切歌/seek)清零 —— 泵会重新锚到 now+lead。 */
  private bridgeTimelineOffsetUs = 0n;
  /** [C 方案 2026-11-03] 自动换歌空窗续静音的当前静音尾(内容域 ts);null = 不在空窗期。
   *
   *  语义:自动换歌(`track && !manual`)不中断推流,但上游取下一首/解码期间不产帧 ⇒
   *  ring 尾跌到窗口下沿以下 ⇒ 投递侧断粮 ⇒ RAOP producer 只能按 `waitDataMs`(1s)
   *  吐一块 8ms 静音 ⇒ RTP 掉到 ~1pps、设备干涸(240 实测换歌处 maxGap 4008ms)。
   *  空窗期由桥侧按 25ms 片、每 tick 把静音尾追到「窗口下沿 + 一个补投周期」,
   *  维持 1x;下一首首帧由 streamEngine 锚在静音尾之后,两段不重叠。
   *  **只写 ring、绝不写成员**(与 pushBridgeOnlySilence 同一范式)。 */
  private bridgeGapFillTailUs: bigint | null = null;
  private bridgeGapFillStartTsUs = 0n;
  private bridgeGapFillSinceMs = 0;
  private bridgeGapFillMs = 0;
  private bridgeGapFillChunks = 0;
  /** 切歌垫片(µs):新代次时间线**前移 Δ**,并随内容推进**逐帧消耗归零**。
   *
   *  ⚠️ 「逐帧消耗」不是实现细节,它**就是还债机制**(2026-10-31 QA 复核口径):
   *  换代时接收端按 `forceNow` 把播放头钉在**墙钟**上(不读 firstFrameTsUs),而
   *  内容被垫片推后 Δ ⇒ **开局即欠 Δ**;偿还这笔债要求投递速率 **> 1x**。稳态通路
   *  (窗口 1s / tick 250ms / 产量 1x)速率恒 1x、还不了,唯一能 >1x 追债的就是
   *  垫片衰减期:这 Δ 内所有帧的 ring ts 相同(平台),等价于把 Δ 的内容压到一个
   *  时间点连发 ⇒ 债在代次开头被吃掉。
   *  ⇒ 所以**绝不能**把垫片改成「整代常数偏移」:那样债永远还不上,除 bulk 一次
   *  性注入的 6s 外无任何盈余,6s 吃完即永久欠 Δ(真机实测 deficit -2.60s ≡ pad
   *  2.50s、late ~125/s)。(动态 lead 见 notifyBridgeGeneration)
   *  **只加在打戳/ring/投递时间线上**,deliveredByGroup 计量(样本数口径)不受影响。
   *  与「时间线锚点 lead」(streamEngine 重锚分支)是**两道不同的防线,不可互相替代**:
   *  锚点 lead = 起播/手切/seek 的时间轴提前量;垫片 = 桥侧投递整形(治 0xE0 就绪窗口
   *  2~3s 内「收到了也接不住」)。v4.9.1 起组值手动口已删,只走冷/暖动态自动挡;
   *  P3(2026-11-02)起混合组也不再有独立锚点 lead(统一 P1 分档 + P2 接续),
   *  恢复任何手动口前必须真机回归(0xE0 雷区,捷径曾被真机否决)。 */
  private pendingTrackLeadUs = 0n;
  /* ⚠️ 否决记录(2026-10-31,真机两次证伪,勿再尝试):曾把垫片改成「每代次一次性
   *  常数偏移」(整代 ts 统一 +Δ、不衰减)去修「代次开头整段同 ts」。
   *  它确实让 ring 严格递增、bulk 也投满了 6s(durUs 1725000 -> 6000000),但把
   *  **还债机制**拿掉了:常数垫片 ⇒ 开局欠的 Δ 永远还不掉 ⇒ 稳态 deficit 恒 ≈ -Δ
   *  (真机 8 个 tick 实测 -2.593/-2.615/-2.604/-2.627/-2.616/-2.607/-2.532/-2.619s,
   *  pad = 2.50s,同量级同符号)⇒ 每包迟到(late ~125/s)、deltaUs 恒负、
   *  droppedFrames 累积;bulk 的 6s 吃完即断粮(pacing rebase idx=752 ×
   *  352/44100 = 6.0024s ≈ 投递量)。
   *  附带一条**排除结论**(免得后人在此绕圈):投递窗口宽 1s、tick 250ms、产量
   *  1x ⇒ **投递速率恒 1x**,垫片本身不会让流量变小;所以「内容被推出窗口 ⇒
   *  补投进不来」这个因果描述是**错的**,deficit 的真因是「播放头按墙钟走、
   *  内容被推后」。
   *  「每首开头丢 Δ」的正解(D1,单独立项):投递窗口 `lo/hi` 与锚点
   *  `anchorUs`(planBridgeAnchor)**两侧同时**认 pad —— 只改窗口只是把 Δ 挪个
   *  地方,会重演同类事故。 */
  /** 本次桥挂载是否全暖复用(B 方案,对齐 MA warm reuse):syncGroupBridges 无句柄
   *  重建时置 true;notifyBridgeGeneration 的 track 边界据此选暖/冷 lead。 */
  bridgeWarmAttach = false;
  /** 桥补投定时器(250ms;timer-only 单写者,unref 不阻进程退出)。 */
  private bridgePushTimer: NodeJS.Timeout | undefined;

  hasBridges(): boolean {
    return this.bridges.size > 0;
  }

  /** 组内是否存在直连 sendspin 成员(WS 连接;桥句柄在 bridges 并行集合,不计入)。
   *  锚点分支判据(2026-10-26 E3 真机判决):组时间线全员共享,混合组抬深锚点
   *  会在每次重锚时对直连设备造成秒级时间戳跳变(硬同步 5ms 阈值不可消化,
   *  可听卡顿);纯桥组无可听直连者,深锚无代价。见 streamEngine anchorLead。 */
  hasDirectMembers(): boolean {
    return this.members.size > 0;
  }

  /** 用户配置的设备侧期望水位（`prefill_buffer_ms` 档位原值，ms）。
   *  由 `streamEngine` 每帧 pacing 时**单向写入**（server 不能 import streamEngine，
   *  会形成循环依赖），仅供 `SendspinConnection.canAccept` 的第三道闸读取。
   *  0 = 尚未写过（此时不启用该闸，退回容量闸 + 桥游标闸）。 */
  prefillWantedMsCache = 0;

  /** [2026-12-05 分段水位] 连续播放的爬坡起点（ms）。跨曲保留：
   *  切歌不再从 1s 重新爬坡，否则 3–5 分钟的曲目永远到不了稳态上限。
   *  0 = 尚未起播；进程/组重建时自然归零。 */
  prefillRampAtMs = 0;
  /** 上次应用的爬坡目标（ms），仅用于日志去重。 */
  prefillRampTargetMs = 0;

  /** 直连成员的**最落后**实收前沿（内容轴 µs）；null = 无可用成员。
   *
   *  语义 = 「所有直连成员都已经收到过的内容末尾」的最小值。热换源裁环点取它可保证
   *  **没有任何成员需要重收**（ts 不重叠）。`issuedFrontUs === 0n` 的成员（刚连上、
   *  尚未出队任何帧）跳过 —— 否则会把裁环点拉到 0，等于放弃热切换。
   *
   *  与 `bridgeTrimCursorUs()` 的关系：投递闸（`canAccept` ②）保证 `D <= B`，
   *  故此处返回值天然不超过桥游标；两者取 min 只是防御性写法。 */
  slowestDirectMemberFrontUs(): bigint | null {
    let min: bigint | null = null;
    for (const c of this.members) {
      const f = c.issuedFrontUs;
      if (f === 0n) continue;
      if (min === null || f < min) min = f;
    }
    return min;
  }

  /** [R1] 直连成员**已收到**的最大内容前沿(µs)。0 = 无可用成员。
   *  新泵锚点的兜底上界之一:任何成员收过的帧都不能被新时间戳反超(倒退)。 */
  maxDirectMemberFrontUs(): bigint {
    let max = 0n;
    for (const c of this.members) if (c.issuedFrontUs > max) max = c.issuedFrontUs;
    return max;
  }


  /** 当前桥内容代次(只读)。S1 预取的消费方(streamEngine)在预取开始时记下
   *  `bridgeContentEpoch + 1`,采纳前校验它仍是当前值 —— 中途 seek/rehost/切歌
   *  都会 ++epoch,预取帧随即作废(不得跨代次复用)。 */
  bridgeEpochNow(): number {
    return this.bridgeContentEpoch;
  }

  /** 全组桥待发队列的**最小值**(ms)。低缓冲自愈用它判断「系统是不是真的没料」:
   *  桥在追发时队列会被迅速吃掉,最先空的那座就是瓶颈。
   */
  bridgeMinQueuedMs(): number {
    let min = Number.POSITIVE_INFINITY;
    for (const b of this.bridges.values()) {
      const q = b.queuedMs ?? Number.POSITIVE_INFINITY;
      if (Number.isFinite(q) && q < min) min = q;
    }
    return min;
  }


  /** streamEngine 重锚钩子(§4.3 唯一落点,Phase 3 由 GroupPump 重锚分支调用):
   *  把新流代次推给全部桥 —— 桥清旧代次队列并发 BOUNDARY。
   *  `continuity`(P2/P3 2026-11-02):本次边界是**自然换歌接续** —— 新曲首帧锚在
   *  上一曲的时间线尾上,时间轴连续。此时桥侧必须「什么都不发生」(见下方分支):
   *  不换代、不发 BOUNDARY、不清水位、不加垫片,旧曲尚未投递的尾巴由 250ms 补投
   *  定时器继续投完,新曲首帧紧接着追加 ⇒ 两端都不丢,也没有静默等待。
   *  (2026-11-26:下一首预解码整条删除 ⇒ 原第三参 `prefetched` 一并消失。)
   */
  notifyBridgeGeneration(
    generation: number,
    reason: BridgeBoundaryReason,
    continuity?: boolean,
  ): void {
    // 换代时刻（补偿应用窗口基准，见 bridgeGenEpochMs 注释）
    this.bridgeGenEpochMs = Date.now();
    if (this.bridges.size === 0) return;
    // ★ P2 接续:同一时间线上的纯内容替换。桥侧**一个字都不发** ——
    //   BOUNDARY{track} 会让 airplay 侧重锚(哪怕 S2 保留队列),旧曲尾与新曲首帧
    //   本来就能在环里连续接上,重锚只会把首帧推到「下沿」之外。
    if (continuity === true) {
      // [治本 v4 2026-11-25] 时间线已病态时**禁止接续**:continuity 的语义是「同一
      // 时间线纯内容替换」,前提是那条时间线干净。offset 越过 ±1s 说明它已被死锁
      // 重基准打歪 —— 真机实证(v4.15.3, 05:04):offset=-6.7s 时 continuity=1 既不
      // epoch++ 也不清 offset ⇒ 坏偏移直传新曲打戳 ⇒ cursor 与环头之间出真空 ⇒
      // cand=0 ⇒ 死锁 ⇒ offset 更负,5 连自我强化到 -34M(设备侧 inQ 掉 25/late 9148)。
      // 降级 REBUILD 断开闭环; 代价是切歌处一个极短断点,远小于 5 连死锁的可闻卡顿。
      const offsetBad =
        this.bridgeTimelineOffsetUs > BigInt(BRIDGE_CONTINUITY_OFFSET_MAX_US) ||
        this.bridgeTimelineOffsetUs < -BigInt(BRIDGE_CONTINUITY_OFFSET_MAX_US);
      if (!offsetBad) {
        this.server.log(
          "info",
          `bridge-generation group=${this.name} gen=${generation} reason=${reason} continuity=1 keep=queue,epoch,watermarks`,
        );
        this.pendingTrackLeadUs = 0n;
        this.ensureBridgePushTimer();
        return;
      }
      this.server.log(
        "warn",
        `bridge-continuity-degraded group=${this.name} gen=${generation} ` +
          `offsetUs=${this.bridgeTimelineOffsetUs} ⇒ 降级 REBUILD` +
          `(时间线已病态:接续会把坏偏移传给新曲)`,
      );
      // 不 return —— 落到下方完整换代路径(epoch++ / 环保留判定 / 下一拍 offset 清零)。
    }
    // S6（2026-11-23 真机实证）：**单台设备的会话重建（rehost）不是内容换代**。
    //   组时间线没变，若在这里 bridgeContentEpoch++ ⇒ 所有设备的水位被清、环里的帧被判旧代次，
    //   其他设备只能靠 skip 追平 —— 实测 kill 掉一台子进程后，另一台 skip+=625,117 帧
    //   （≈14.2s，「突然跳进度」）。
    //   多设备时直接跳过换代；单设备时仍按老流程（它自己就是全部，没有连累对象）。
    if (reason === "rehost" && this.bridges.size > 1) {
      this.server.log(
        "info",
        `bridge-generation group=${this.name} gen=${generation} reason=rehost 单设备重建 ⇒ 跳过换代（保组时间线与各设备水位）`,
      );
      // 跳过换代后，重建的那台没有「换代 bulk 回填」可依赖（它的会话是新的、设备缓冲是空的）
      // ⇒ 单独给它登记 bulk 预灌；其余设备的水位没被动过，走稳态续杯不受影响。
      for (const deviceId of this.bridges.keys()) this.bridgeBulkPending.add(deviceId);
      this.ensureBridgePushTimer();
      return;
    }
    this.server.log("info", `bridge-generation group=${this.name} gen=${generation} reason=${reason} bridges=${this.bridges.size}`);
    for (const b of this.bridges.values()) {
      try { b.notifyGeneration(generation, reason); } catch { /* 单桥失败不连累 */ }
    }
    // 桥投递状态随内容代次整体作废(§6.2 可听域窗口化):
    //  - epoch++:ring 里旧代次帧在投递时被过滤。仅重置水位不够 —— 中途
    //    seek/rehost 重锚时旧 cursor 可在 now+10s 量级(预填充中途重锚,
    //    streamEngine 重锚分支 reason="seek"/"rehost" 都会走到这里),高于
    //    任何新水位,单靠水位会把旧内容误投给桥 → 桥以旧时间线立锚。
    //  - 水位清零(缺失/0n 哨兵 = 本代次尚未投递):下一 tick 从当前窗口重算。
    this.bridgeContentEpoch++;
    this.bridgeWatermarks.clear();
    this.bridgeShiftAtDelivery.clear(); // [Fix D.1] 新代次 = 新基准
    // 开局 bulk 待投登记:换代瞬间 ring 里新代帧还是空的(首帧未产出),不能就地投;
    // 登记 pending,由 bridgePushTick 在「本代新料 ≥ BRIDGE_BACKFILL_MAX_US」时触发
    // 一次性批量投递(bulkBackfillBridge),把接收侧 inQueue 拉到 ~6s 后由 tick 1x 续杯。
    // (2026-11-26:删掉「保住上一代曲尾」的 keepTail 分支 —— 它只服务预取交接,
    //  预取已删;无预取时保队尾会让旧尾耗尽后直接断粮,故恒走 bulk 重建。)
    this.bridgeBulkPending.clear();
    for (const deviceId of this.bridges.keys()) this.bridgeBulkPending.add(deviceId);
    // 切歌垫片(A 方案,对齐 MA set_timing 动态 lead):内容代次切换时全组统一晚 Δ
    // 起播,给桥的重锚定留窗口。**2026-12-05 起 track 边界不再叠加**:
    //   锚点 lead(冷 4.5s/暖 2.75s)已把整组时间线后移并覆盖桥就绪窗口;垫片再叠加
    //   会让首 Δs 内容被打成同一 ts(垫片逐帧递减 ⇒ ts 恒定),投递侧 `ts<=cursor`
    //   去重后只留 1 帧 = **每首开头丢 Δs**;冷档 4.5s + 冷垫片 2.5s = 7s 更会越过
    //   首波投递上沿(4.5s)⇒ cand=0 ⇒ hole-fill 灌静音(240 实测 firstCand=6751ms
    //   vs horizon=4500ms,曲首 1.5s 无声)。seek/rehost 保留暖垫片(拖动语义不同),
    //   待 D1「窗口+锚点双认垫片」落地后再统一恢复。
    const rawPadUs = BigInt(
      reason === "track" && !this.bridgeWarmAttach
        ? BRIDGE_TRACK_LEAD_COLD_US
        : BRIDGE_TRACK_LEAD_WARM_US,
    );
    const padUs = reason === "track" ? 0n : rawPadUs;
    this.pendingTrackLeadUs = padUs;
    if (padUs !== rawPadUs) {
      this.server.log(
        "info",
        `bridge-track-pad-skip group=${this.name} gen=${generation} reason=${reason} ` +
          `rawPadMs=${Math.round(Number(rawPadUs) / 1000)} cold=${!this.bridgeWarmAttach} ` +
          `⇒ 锚点 lead 已覆盖就绪窗口,不叠垫片(防吞歌开头)`,
      );
    }
    // 换代投递损失统计起点（纯观测）。放在 keep/else 两分支之后统一记录，
    // 这样无论走保留旧尾还是 bulk 重建，都能量到"这一代开头亏了多少"。
    {
      const t0 = nowUs();
      for (const deviceId of this.bridges.keys()) {
        this.genLoss.set(deviceId, { atUs: t0, gen: this.bridgeContentEpoch, frames: 0 });
      }
    }
    this.ensureBridgePushTimer();
  }

  /** 组泵暂停/恢复指示(Phase 5 §5.4,pauseCore/resumePumpCore 调用):
   *  经 HEARTBEAT flags 下发到每座桥,airplay 侧冻结推流(不写静音/不计 late)。
   *  可 grep:`bridge-pause group=… paused=… n=…`。 */
  setBridgesPaused(paused: boolean): void {
    if (this.bridges.size === 0) return;
    let n = 0;
    for (const b of this.bridges.values()) {
      try {
        b.setPaused?.(paused);
        n++;
      } catch { /* 单桥失败不连累 */ }
    }
    if (n > 0) this.server.log("info", `bridge-pause group=${this.name} paused=${paused} n=${n}`);
  }

  /** 播中回填一座新桥(§5.2「加入 AirPlay:从当前/未来 ring 回填」):
   *  可听域窗口化版本 —— 只把 ring 中落在投递窗口
   *  `[now + BRIDGE_PUSH_FLOOR_US, now + BRIDGE_PUSH_HORIZON_US]`(换算后可听域,
   *  原始域边界 = 该窗口 +sendAhead)、且属于**当前内容代次**的帧推给该桥;
   *  **投递时按 ts' = ts − sendAhead 换算**(设备出音=ts−send_ahead,权威文档763);
   *  回填总量按
   *  BRIDGE_BACKFILL_MAX_US 封顶(防御,常态窗口宽 1s 远达不到)。回填后登记
   *  该桥水位,250ms 补投定时器(bridgePushTick)从水位处按窗口继续补投 ——
   *  不再把整个 ring(可达 10s+)一次性灌进桥队列(旧实现 8s 硬上限重连根因)。
   *  @returns 回填帧数(诊断)。 */
  backfillBridge(deviceId: string): number {
    const b = this.bridges.get(deviceId);
    if (!b) return 0;
    const ring = this.recentByGroup.get(this.bridgeRingKeyOf(deviceId));
    if (!ring || ring.length === 0) return 0;
    const now = nowUs();
    // ★ 窗口判定在**换算后**域(ts' = ts − sendAhead)：等价于原始域边界整体 +sendAhead。
    //   若窗口仍按原始 ts 判定、交付时再减 sendAhead，首帧 ts' 会落到 now+1.0s <
    //   RAOP 可达线 now+1.05s ⇒ 必然 self-anchor 2.5s(8cb4742 前的 45s 路径)。
    const ahead = BigInt(this.commonSendAheadUs());
    // 窗口与投递戳**全组成员同源**(D1):成员补偿只进桥会话锚点,不进投递节奏。
    // 旧行为(把 shift 同时塞进窗口与戳)会让同内容帧到不同成员的墙钟整体平移
    // ⇒ 同一时刻各设备包里的音频内容不同(抓包判据直接不成立)。
    const shift = this.bridgeDeliveryShiftUs(deviceId);
    const lo = now + BigInt(BRIDGE_PUSH_FLOOR_US) + ahead - shift;
    const hi = now + BigInt(BRIDGE_PUSH_HORIZON_US) + ahead - shift;
    const epoch = this.bridgeContentEpoch;
    const capUs = BigInt(BRIDGE_BACKFILL_MAX_US);
    let totalUs = 0n;
    let n = 0;
    let last = 0n;
    for (const e of ring) {
      if (e.ep !== epoch) continue; // S2(QA):严格相等当前代次才回填(ep 缺失=未打戳=不可信)
      if (!e.data || e.data.length === 0) continue; // 空包必跳过(2026-09-17 ESPHome:严格端收空包判 Invalid data)
      if (e.tsUs < lo) continue; // 已入可听域之下:桥来不及排程,不回填
      if (e.tsUs > hi) break; // 窗口外(未来):交给补投定时器
      if (totalUs + BigInt(e.durUs) > capUs) continue; // 回填总量上限(防御;跳过异常大帧继续扫)
      try {
        // 可听域换算:ts' = ts − send_ahead(+ 旧模式补偿)。新模型下 shift 恒 0n,
        // 各桥拿到的戳/字节完全一致 —— 出声时刻的差异全部由桥会话锚点承担。
        b.pushAudio(e.data, e.tsUs - ahead + shift);
      } catch { /* 单桥失败不连累 */ break; }
      n++;
      totalUs += BigInt(e.durUs);
      last = e.tsUs;
    }
    if (last !== 0n) this.bridgeWatermarks.set(deviceId, last);
    // [2026-11-28 播中回组·通用] 游标必须从**回填尾**续投,不能从 now 重新发现历史内容。
    // 回填已把 [now+FLOOR, now+HORIZON](可听域)推给该桥;若游标仍落在 now(或环里
    // 最早的当前代次帧),下一拍补投会把**更早、已在回填窗口之下**的一段再投一遍 ⇒
    // 设备侧时间戳回跳 ⇒ 整队被判 late / D5 裁头。真机 18:48 回组实证:
    // 回填 ts'[now+2.5s, now+4.0s] 之后又补投 ts'[now-0.5s, now+2.0s] ⇒
    // droppedFrames 198570(≈4.5s)、realigned drop=74970(-1.7s)、可闻 1.7s 空洞。
    // 无帧可回填(环空/断粮)时把游标放到同一窗口下沿 = 回填 0 帧、从下沿起投,
    // 仍保证「每条桥的 ts' 单调递增」且首次投递量受视界自然约束(≈1.5s)。
    // 与设备延迟补偿无关:这里只对齐内容位置,不引入任何设备相关常数。
    this.bcCursor.set(deviceId, last !== 0n ? last : lo);
    this.ensureBridgePushTimer();
    if (n > 0) {
      this.server.log("info", `bridge-backfill group=${this.name} device=${deviceId} frames=${n} durUs=${totalUs}`);
      // 回组者不走「新会话首投 seek」:那条是起播对齐用的,回组时会把游标回退到环头
      // 并让桥清缓冲(真机 stale 8 万帧 + 共享锚点负 lead),由 backfill + 常规伺服接管。
      this.bridgeStartSeekDone.set(deviceId, this.bridgeContentEpoch);
    }
    return n;
  }

  /** [2026-12-01 MA join] 把本组时间线零点交给每台桥 —— 组时间线归 sendspin,
   *  桥侧 A = base − 200ms 是纯映射,不含任何桥自己的选择。 */
  publishBridgeGroupBase(baseTsUs: bigint): void {
    if (baseTsUs <= 0n || this.bridges.size === 0) return;
    for (const h of this.bridges.values()) {
      try {
        h.notifyGroupBase?.(baseTsUs);
      } catch { /* 单桥失败不影响其他成员 */ }
    }
  }

  pushBridgeOnlySilence(startTsUs: bigint, durUs: number): number {
    if (this.bridges.size === 0) return 0; // 无桥:无人消费,不写 ring(纯直连组零影响)
    if (!Number.isFinite(durUs) || durUs <= 0) return 0;
    const ring = this.ringFor(this.encoderKey("pcm", 100));
    // [C04 后续] 有 24bit 桥时同拍写第二条 ring(s24le),两环时间线完全一致。
    const ring24 = this.bridgeNeedsPcm24() ? this.ringFor(this.encoderKey("pcm24", 100)) : null;
    let ts = startTsUs;
    let left = Math.round(durUs);
    let n = 0;
    while (left > 0) {
      const d = Math.min(BRIDGE_DRAIN_SILENCE_SLICE_US, left);
      const frames = Math.round((d * SAMPLE_RATE) / 1_000_000);
      if (frames > 0) {
        // 全零 PCM:每帧字节随桥载体(s16le=4B / s24le=8B)。
        const entry = {
          // 与 pushFrame 同域:cursor 域(**不含**垫片)。垫片是逐帧衰减的(见
          // pendingTrackLeadUs),正常曲长(> Δ)下曲末早已归零 ⇒ 这里再加 Δ 反而
          // 让续静音比末帧内容高出 Δ,被推到窗口上沿之外、排空期又掉回 ~1pps。
          // ⚠️ 已知边界(与 v4.10.6 同):曲长 < Δ 时曲末 pad 仍 >0,续静音会倒退 Δ;
          //    该缺陷与「每首开头丢 Δ」同源,一并归 D1(窗口感知垫片)修。
          tsUs: ts,
          durUs: d,
          data: Buffer.alloc(frames * bridgePcmFrameBytes("s16le")),
          ep: this.bridgeContentEpoch,
        };
        ring.push(entry);
        if (ring24) {
          ring24.push({ ...entry, data: Buffer.alloc(frames * bridgePcmFrameBytes("s24le")) });
        }
        n++;
      }
      ts += BigInt(d);
      left -= d;
    }
    if (n > 0) this.ensureBridgePushTimer();
    return n;
  }

  /** [C 方案 2026-11-03] 自动换歌开始等待下一首内容:从上一曲内容尾续静音。
   *
   *  为什么需要:自动换歌**不中断**推流(S2 纯内容替换),但上游取下一首/解码期间
   *  不产帧 ⇒ ring 尾跌到窗口下沿以下 ⇒ 投递侧断粮 ⇒ RAOP producer 只能按
   *  `waitDataMs`(1s)超时补一块 8ms 静音 ⇒ RTP 从 125pps 掉到 ~1pps,
   *  设备缓冲被抽干(240 实测换歌处 maxGap 4008ms / 单流完全静默 4s)。
   *  由桥侧每 tick 按 25ms 片把静音尾追到「窗口下沿 + 一个补投周期」:喂料速率仍是
   *  1x,RTP 保持 125pps,可听内容仍是静音;下一首首帧由 streamEngine 锚在静音尾
   *  之后(`currentBridgeGapFillTailUs`),两段不重叠、不会被水位跳过。
   *
   *  @param tailTsUs 上一曲内容尾(含曲末排空静音),内容域。
   */
  noteBridgeAutoTrackGap(tailTsUs: bigint): void {
    if (this.bridges.size === 0) return;
    if (this.bridgeGapFillTailUs === null) {
      this.bridgeGapFillTailUs = tailTsUs;
      this.bridgeGapFillStartTsUs = tailTsUs;
      this.bridgeGapFillSinceMs = Date.now();
      this.bridgeGapFillMs = 0;
      this.bridgeGapFillChunks = 0;
      this.server.log(
        "info",
        `bridge-gap-fill group=${this.name} start tailTsUs=${tailTsUs} bridges=${this.bridges.size}`,
      );
    }
    else if (tailTsUs > this.bridgeGapFillTailUs) {
      // 已在空窗期又收到更晚的内容尾(排空静音晚于首报):以后者为准,不重置计数。
      this.bridgeGapFillTailUs = tailTsUs;
    }
    this.ensureBridgePushTimer();
  }

  /** 结束空窗续静音。每次收工都留一行可 grep 的日志(与 drain-fill 的三选一同款纪律:
   *  绝不允许静默收工)。 */
  endBridgeAutoTrackGap(reason: string): void {
    if (this.bridgeGapFillTailUs === null) return;
    this.server.log(
      "info",
      `bridge-gap-fill-stop group=${this.name} reason=${reason} ` +
        `filledMs=${this.bridgeGapFillMs} chunks=${this.bridgeGapFillChunks} ` +
        `heldMs=${Date.now() - this.bridgeGapFillSinceMs} tailTsUs=${this.bridgeGapFillTailUs}`,
    );
    this.bridgeGapFillTailUs = null;
    this.bridgeGapFillSinceMs = 0;
    this.bridgeGapFillMs = 0;
    this.bridgeGapFillChunks = 0;
  }

  /** 空窗续静音的当前静音尾(内容域);0n = 不在空窗期。streamEngine 用它把下一首
   *  首帧锚在静音之后 —— 否则首帧 ts ≤ 已投水位,被 deliverBridgeWindow 跳过(吞头)。 */
  currentBridgeGapFillTailUs(): bigint {
    return this.bridgeGapFillTailUs ?? 0n;
  }

  /** 每个补投 tick 调一次:把静音尾追到「窗口下沿 + 一个 tick」。
   *  不追到 HORIZON(4s):那会把静音排到下一首可能落点(now+FLOOR+tick)之后,
   *  新曲首帧与已投静音重叠 ⇒ 水位判「已投过」⇒ 开头被吞。 */
  private fillBridgeAutoTrackGap(now: bigint): void {
    const tail = this.bridgeGapFillTailUs;
    if (tail === null) return;
    if (this.bridges.size === 0) {
      this.endBridgeAutoTrackGap("no-bridge");
      return;
    }
    if (Date.now() - this.bridgeGapFillSinceMs > BRIDGE_GAP_FILL_MAX_MS) {
      this.endBridgeAutoTrackGap("timeout");
      return;
    }
    const ahead = BigInt(this.commonSendAheadUs());
    const target = now + BigInt(BRIDGE_PUSH_FLOOR_US + BRIDGE_PUSH_TICK_MS * 1000) + ahead;
    if (target <= tail) return;
    const n = this.pushBridgeOnlySilence(tail, Number(target - tail));
    if (n === 0) return;
    this.bridgeGapFillTailUs = target;
    this.bridgeGapFillMs += Math.round(Number(target - tail) / 1000);
    this.bridgeGapFillChunks += n;
  }

  // ---- 桥投递可听域窗口化(§6.2):补投定时器是唯一投递写者(timer-only
  //      单写者);pushFrame 只写 ring 并保证定时器在跑。 ----

  /** 确保桥补投定时器在跑(250ms 周期,unref 不阻进程退出)。幂等。 */
  ensureBridgePushTimer(): void {
    if (this.bridgePushTimer || this.bridges.size === 0) return;
    const t: NodeJS.Timeout = setInterval(() => this.bridgePushTick(), BRIDGE_PUSH_TICK_MS);
    t.unref?.();
    this.bridgePushTimer = t;
  }

  /** 停止补投定时器(摘桥/清桥/组关闭时;下批音频进 pushFrame 会按需重启)。 */
  stopBridgePushTimer(): void {
    if (!this.bridgePushTimer) return;
    this.endBridgeAutoTrackGap("timer-stop");
    clearInterval(this.bridgePushTimer);
    this.bridgePushTimer = undefined;
  }

  /**
   * 新模型投递：组内容只解码一次 → 广播给每台设备的独立 sink。
   *
   * 替代旧路径里的 `bridgeWatermarks` / `bridgeBulkPending` / `deliverBridgeWindow`：
   *  · 游标**全组一个**（内容时间线只有一个），不再出现「两台设备游标各漂各的」；
   *  · 每台设备的积压、丢弃、背压各自独立（慢的设备只让自己丢帧）；
   *  · 设备侧缓冲过深返回背压，帧留在自己队列里，超上限才丢最旧。
   *
   * **闭环**（2026-11-24 起）：本拍的投递窗口与「泵要不要加速」都由
   * `contentDemand` 的纯函数算出，输入是**各设备已消费水位**（不是泵产了多少）：
   *  · 窗口上沿只前瞻 2s —— 写死 horizon（now + 4s + sendAhead）会把未来内容
   *    提前塞进设备队列，环里堆着永不被投递的内容，设备可听域永远落空；
   *  · 游标偏离 >500ms（对齐 MA `ANCHOR_REBASE_SIGNIFICANT_US`：锚点移动超 500ms
   *    才算显著偏移、才值得重锚）⇒ 落后跳/超前跳回 now，并打 warn；
   *  · 泵加速请求只在「内容不够 **且** 设备落后」时放行，否则挂着不动 ——
   *    避免越补越远（240 2026-11-19 18:42：前沿超前 34.96s、连补 287 次、queueMs=0）；
   *  · **闸门在环判空之外计算**：环空时 tailUs=0 ⇒ 按「内容不足」自然放行。
   *    旧版（5fdf0657）把需求计算包在 `if (ring && ring.length > 0)` 里，环空那拍
   *    永远不放行泵 —— 起播/换代瞬间请求挂着、泵不产出、环保持空 ⇒ 死锁形状。
   */
  /**
   * 唯一投递路径（2026-11-24 终版）：每设备**独立游标**扫共享内容环。
   *
   * 教训链（2026-11-23~24 真机逐个排掉）：
   *  · legacy：窗口投递 + bulk + 水位互踩 ⇒ 一台追前沿跳进度、另一台静音；
   *  · 全组单游标广播：一台背压 ⇒ 全局游标照样走 ⇒ 那台永久掉队（HiVi sil 365、
   *    delta −354s，而 iEAST skip 14.2s —— 正是原始 bug 换了个方向复现）；
   *  · 终版：共享环只读、每设备一个游标 + 双向跳转护栏（落后>500ms 跳 now、
   *    超前>2s 跳回 now），配子进程侧 late-drop ⇒ 落后只影响自己且能自愈。
   *
   * 对标 MA（每播放器独立 stdin ring + PushStream 按成员水位调度）：共享的只有
   * 内容字节，游标/背压/丢弃全部 per-device —— 与 MA 语义一致。
   */
  /** [P0-C] 记录桥投递游标是否在前进(供 continuityHandoff 保鲜)。
   *  只读取 bcCursor、只写诊断时间戳,不改变任何投递行为。 */
  private noteBridgeCursorProgress(): void {
    let advanced = false;
    for (const [id, c] of this.bcCursor) {
      const prev = this.bcCursorPrev.get(id);
      if (prev !== undefined && c > prev) advanced = true;
      this.bcCursorPrev.set(id, c);
    }
    if (advanced) this.noteBridgeDeliveryProgress();
  }

  private bridgeBroadcastTick(now: bigint): void {
    const key = this.encoderKey("pcm", 100);
    const ring = this.recentByGroup.get(key);
    const epoch = this.bridgeContentEpoch;
    if (this.bcEpoch.get(key) !== epoch) {
      this.bcEpoch.set(key, epoch);
      // 换代：内容时间线重锚 ⇒ 各设备游标复位到 now（重灌按新时间线走）。
      // [P0]原来是 delete ⇒ 下一拍 `?? 0n` 把游标当「内容绝对 0」，与 uptime 相减
      // 得 -296907s：**游标缺失绝不能等价于内容 0**。复位到 now 才是有效种子。
      for (const id of this.bridges.keys()) {
        this.bcCursor.set(id, now);
        // [2026-12-01 首波限流] 新代次首波只给 4s，之后每拍按 1.5x 爬升。
        // [v4.15.14 对齐] 旧版没有首波限幅：不登记 ramp，直接按 8s 视界投递。
        if (!LEGACY_V41514) {
          this.bridgeRampCapUs.set(id, now + BRIDGE_FIRST_WAVE_US);
          this.bridgeRampAtUs.set(id, now);
        }
      }
      // [P0-补]新代次:泵重新锚到 now+lead,重基准偏移必须清零(否则新时间线被叠加旧偏移)。
      this.bridgeTimelineOffsetUs = 0n;
    }
    // 内容尾（当前代次；环空 ⇒ 0，视为内容不足）
    let tailUs = 0n;
    if (ring) {
      for (let idx = ring.length - 1; idx >= 0; idx--) {
        if (ring[idx].ep === epoch) { tailUs = ring[idx].tsUs; break; }
      }
    }
    // 泵需求闸门 —— 必须在环判空**之前**：环空 = 内容不足，若此时不放行，
    // 起播/换代瞬间请求挂着、泵不产出、环保持空 ⇒ 死锁（2026-11-24 教训复刻）。
    // drift：最落后设备还没追到 now 的部分，计入需求（对齐 MA 按成员水位调度）。
    const minCursor = this.minCursorOf();
    const drift = minCursor > now ? minCursor - now : 0n;
    const shortOfContent = tailUs < now + BigInt(Math.round(PUMP_LOOKAHEAD_DEFAULT_US)) + drift;
    // 直连成员保护：组内有 sendspin 直连成员时，pace-bump 会把内容时间线锚点
    // 整体前移，设备 sync_task 随之 Lost sync（2026-11-30 17:51:52 一次 120s
    // 跳变后连续 Lost sync、停读 9.8s）。桥侧靠自身水位控制，不依赖整体加速。
    if (this.members.size > 0) {
      const dropped = paceBumpBus.reject();
      if (dropped > 0) this.server.log("warn", `sendspin pace-bump-rejected ms=${dropped} reason=direct-member`);
    } else {
      for (let i = 0; i < 8 && paceBumpBus.peek() > 0 && shortOfContent; i++) paceBumpBus.approve();
    }
    if (!ring || ring.length === 0) return;

    const ahead = BigInt(this.commonSendAheadUs());
    // 两个常量必须与「实测积压」完全解耦（2026-11-25 07:35/08:44 两次事故教训：
    // 用运行时实测值当设计阈值 ⇒ 要么自激，要么阈值回缩导致护栏对撞）：
    const Q_TARGET_MS = 2000;             // 水位目标（MA min_buffer 量级，设备缓冲目标）
    // [2026-11-25 13:02 修「设备溢出全丢」] 8s → 4s。
    // MA 的 MAX_DEVICE_BUFFER_SECONDS=8s 是**桥喂 CLI 的上限**，不是设备队列容量。
    // 我们这两台设备的实测队列容量 maxQueueMs=4163ms（4.16s）。视界取 8s 时游标
    // 贴到 8.5s ⇒ 推给设备的内容超出其容量 ⇒ 设备直接丢弃 ⇒ inQMs=0、late 暴涨
    // （真机 iEAST cursorVsNow=8494 / horizonMs=8500 / inQMs=0 / late 17006）。
    // [2026-11-25 13:06] 视界必须 > (设备目标缓冲 3.5s + ring 存货 1.5s)，否则游标
    // 一贴视界，投递速率就恒等于消费速率（1.0x），设备缓冲永远停在首灌水平涨不上去
    // （真机 13:03：inQMs 卡 1575 不涨、ring 空、budgetMs 想补但无货）。
    // [B19] 上沿收敛到 rates.ts 的 `BRIDGE_DEVICE_LEAD_CAP_US`（MA
    // MAX_DEVICE_BUFFER_SECONDS=8s，全仓唯一源）：投递戳 ts' = ts − ahead ⇒
    // `now + 8s + ahead` 换算到设备可听域恰好是「设备领先 8s」。
    for (const [deviceId, handle] of this.bridges) {
      // C04 后续:按本设备载体选 ring(pcm=s16le / pcm24=s24le);缺失回落默认环
      // (测试桩/未同步规格 ⇒ s16le,与旧行为一致)。
      const devRing = this.recentByGroup.get(this.bridgeRingKeyOf(deviceId)) ?? ring;
      const horizonInit = now + BigInt(BRIDGE_DEVICE_LEAD_CAP_US) + ahead;
      // [P0 2026-11-25 死锁根因] 游标缺失 ≠ 内容绝对 0。旧 `?? 0n` 在 start-seek
      // delete 游标后把游标当 0 与 uptime(≈296907s)相减 ⇒ 视界 now+5.5s 永远够不着
      // 环内 now+15s 的帧 ⇒ 每拍 cand=0、游标不推进 = 永久静音。缺失时给有效种子。
      let cursor = this.bcCursor.get(deviceId) ?? this.seedDeliveryCursor(devRing, epoch, now, horizonInit);
      // [2026-11-25 08:44 三阈值同源修复] v4.15.0 的 horizon/ceil 随 backlog 伸缩：
      // backlog 涨到 5s ⇒ 阈值涨到 7.5s ⇒ 投递把游标推到 7.5s；drain 消化后 backlog
      // 回落 ⇒ 阈值缩回 2.5s < 游标 ⇒ ahead 跳回 now ⇒ 相对 floor(now+2.3s) 又「落后」
      // 2.3s ⇒ behind 又推到 floor ⇒ **无限对撞**（真机 droppedFrames 1331 万、
      // silenceChunks 146、realigned 983 ⇒ 声音断续）。修法：阈值全部墙钟常量、互不回缩。
      const targetMs = Q_TARGET_MS;
      // 投递上沿：常量 8s，不随 backlog 伸缩（MA 桥喂 CLI 封顶）
      let horizonFinal = now + BigInt(BRIDGE_DEVICE_LEAD_CAP_US) + ahead;
      // [2026-12-01 首波限流] 换代后按墙钟 1.5x 爬升上沿：首波 4s（设备可吞），
      // 约 9s 后追平 8.5s 常规视界。稳态(无 ramp 记录)完全不受影响。
      const rampBase = LEGACY_V41514 ? undefined : this.bridgeRampCapUs.get(deviceId);
      if (rampBase !== undefined) {
        const lastAt = this.bridgeRampAtUs.get(deviceId) ?? now;
        const elapsed = now > lastAt ? now - lastAt : 0n;
        const grown = rampBase + (elapsed * BRIDGE_FIRST_WAVE_RAMP_NUM) / BRIDGE_FIRST_WAVE_RAMP_DEN;
        const capped = grown + ahead;
        if (capped < horizonFinal) {
          this.bridgeRampCapUs.set(deviceId, grown);
          this.bridgeRampAtUs.set(deviceId, now);
          horizonFinal = capped;
        } else {
          this.bridgeRampCapUs.delete(deviceId);
          this.bridgeRampAtUs.delete(deviceId);
        }
      }
      // 超前护栏与上沿同源（投递循环自身受 horizonFinal 约束，此值只作异常兜底）
      const ceil = horizonFinal + 1_000_000n;
      // 落后护栏：判据改为「游标真的落后墙钟」。旧判据 `cursor < floor`（floor =
      // now+lookahead+ahead−grace）把「投递提前量」混进了「消费位置」判断 ⇒ 常态误触发。
      // 游标落后墙钟 >1.3s（子进程 late-guard 1.5s 之外）⇒ 内容已过期 ⇒ 跳到 now + 重锚。
      const staleLagUs = cursor !== 0n && cursor + 1_300_000n < now ? now - cursor : 0n;
      // [2026-11-25 10:23 重锚判据加「源就绪」条件] 缺口大 ≠ 该重锚。切歌时解码/取源
      // 准备时间不定（实测 1~2s，冷源更久），若只看「游标落后 >3s」就 sendBoundary，
      // 清掉的是设备仅剩的缓冲，而新内容还没产出 ⇒ 3s 空档被放大成 5~6s 纯静音。
      // 正确判据：「缺口大」且「源已就绪」才重锚 —— 源就绪 = 本代内容尾已跑到墙钟之后
      // （泵在正常产出）；未就绪时只推进游标跳过过期位置（无料可投，不是游标落后）。
      const sourceReady = tailUs > now + 500_000n;
      if (staleLagUs > 0n) {
        // [2026-11-25 10:02 修「切歌断音」] 小缺口**不清缓冲**：切歌时泵重启解码会有
        // 1~2s 内容断供，此时设备手里往往还有 5s 缓冲。原实现无条件 sendBoundary("seek")
        // 把整个缓冲清掉 ⇒ 本可无感的空档变成 1.5s 可闻断音（真机 10:00:47 实测：
        // stale lag=1500ms 送 BOUNDARY 后 sil 6→9、realigned 暴涨）。
        // 对小缺口只推进游标（跳过已过期内容），后续内容自然接上；仅当缺口 >3s
        // （时间线已严重偏移，保实时优于保连续，真机 00:12 依据）才重锚。
        const bigGap = staleLagUs > 3_000_000n;
        const reanchor = bigGap && sourceReady;
        // 源未就绪 ⇒ dir=starved（无料可投，非游标落后）：只推进游标，不重锚、不记异常
        const dirTag = sourceReady ? "stale" : "starved";
        this.server.log("warn", `bridge-cursor-jump dev=${deviceId} dir=${dirTag} lagMs=${Math.round(Number(staleLagUs) / 1000)} fromMs=${Math.round(Number(cursor - now) / 1000)} toMs=0 reanchor=${reanchor} sourceReady=${sourceReady}`);
        cursor = now;
        // 观测(不改行为):跳过的时间线 = 本设备**未投达**的内容 ⇒ 折帧计入 droppedFrames。
        this.bridgeLostFrames.set(
          deviceId,
          (this.bridgeLostFrames.get(deviceId) ?? 0) + Math.round(Number(staleLagUs) / BRIDGE_GEN_LOSS_FRAME_US),
        );
        if (reanchor) {
          this.bridgeReanchors.set(deviceId, (this.bridgeReanchors.get(deviceId) ?? 0) + 1);
          // [2026-11-29 修可闻缺口] 这里**不再** sendBoundary("seek"):游标落后是
          // 「投递缺口」而不是「时间线换域」,清设备缓冲只会把同一个缺口放大成
          // 「静音 + 设备侧负向 Lost sync」(240 21:16 实证 -5.69s / 1.7s 静音)。
          // 只推进游标(跳过拿不到的内容),让桥 hole-fill / 自然排空承接;时间域
          // 真正变化(换代/seek/rehost)才由对应路径发 BOUNDARY。
          this.server.log(
            "warn",
            `bridge-cursor-skip dev=${deviceId} lagMs=${Math.round(Number(staleLagUs) / 1000)} ` +
              `⇒ 只推进游标,不清缓冲/不发 BOUNDARY(避免设备负向 Lost sync)`,
          );
        }
      } else if (cursor > ceil) {
        // 超前兜底：游标拉回 now（理论上投递循环受 horizonFinal 约束，不会触发）
        this.server.log("warn", `bridge-cursor-jump dev=${deviceId} dir=ahead deltaMs=${Math.round(Number(cursor - now) / 1000)} fromMs=${Math.round(Number(cursor - now) / 1000)} toMs=0`);
        cursor = now;
      }
      // [2026-11-25 08:44] 旧的 horizon/ceil/behind 三阈值块已删（见上方修复注释）：
      // 它们随 backlog 伸缩且互相打架（ahead↔behind 对撞），已由上面三个墙钟常量替代。
      // ===== 水位伺服（对齐 MA PushStream 按成员水位供给，push_stream.py:947-963）=====
      // 旧实现的缺陷：游标每拍推到窗口上沿（交付全部可投内容），下一拍新料只有
      // 一个 tick 的量 ⇒ 供给速率恒等于消费速率，零余量 ⇒ 设备必然饿死
      // （2026-11-25 02:13 真机：inQ 125/0、late 1.2 万）。
      // 正确形态：目标水位 Q_target = max(2s, backlog+500ms)；本拍补量 =
      // max(0, Q_target − backlogMs)。backlog 每 2s 由 airplay 子进程 tick 上报
      // （bridgeBacklogMs），低于目标多补、到目标即停 —— 经典水位伺服。
      const shift = this.bridgeDeliveryShiftUs(deviceId);
      const backlogMs = (this.server as { bridgeBacklogMs?: Map<string, number> }).bridgeBacklogMs?.get(deviceId) ?? 0;
      // [2026-11-25 09:22 两级伺服解耦，对齐 MA] 父侧**不做水位伺服**，只负责把 ring
      // 填到投递上沿（生产者跑满上限，MA playback.py:922 sleep_to_limit_buffer 语义）；
      // 水位由子进程按**设备侧 inQueue** 伺服（bridgeSession startRingDrain）。
      // 旧写法父侧也按 backlog 伺服 ⇒ 与子进程伺服打架：父侧灌 2s 到 ring ⇒ 子进程
      // 只喂 105ms(+ring 堆积) ⇒ 父侧 due=0 ⇒ 子进程排空 ⇒ 父侧又灌 2s —— 周期振荡，
      // 真机 inQueue 875↔5650 剧烈跳动 ⇒ 可闻卡顿。
      const dueUs = horizonFinal > cursor ? horizonFinal - cursor : 0n;
      let deliveredUs = 0n;
      let firstCand = 0n;
      let candCount = 0;
      let staleSkip = 0;
      for (const e of devRing) {
        if (e.ep !== epoch) { staleSkip += 1; continue; }
        if (e.tsUs <= cursor) continue;
        if (firstCand === 0n) firstCand = e.tsUs;
        if (e.tsUs > horizonFinal) break; // 视界：max(墙钟窗口, 游标+目标水位)
        if (deliveredUs >= dueUs) break; // 水位到目标：停（等设备消费）
        candCount += 1;
        try {
          handle.pushAudio(e.data, e.tsUs - ahead + shift);
        } catch (err) {
          this.server.log("warn", `bridge-servo-err dev=${deviceId} pushAudio 抛错: ${(err as Error).message}`);
          break;
        }
        cursor = e.tsUs;
        deliveredUs += BigInt(Math.round((e.durUs)));
      }
      // [治本 v3 2026-11-25] 投递洞填充(cursor 与环头之间的切歌真空):
      // 真机 v4.15.3 采样(05:04)实证——`cursorVsNow=-681ms`、`backlogMs=0`、
      // `deliveredMs=0` 连续三拍投不出,而 `tailVsNow=34524`(环里 34.5s 内容充足),
      // 即内容在、但 cursor 与环头之间有 ~6.5s 真空;cand=0 被判死锁后整环前移,
      // offset 每次 -5.5M、4 连累到 -34M。**加余量无效**(shiftMs 5549 vs
      // headVsNowMs 5799 差额恒 250 仍 4 连)。
      // 对齐 MA `_align_chunk`(按 ts 逐块定位、洞就填静音): 直接给桥推静音覆盖
      // [cursor, min(环头, horizon)], **不写 ring** —— 避免破坏「追加顺序 = ts 递增」
      // 不变量。分片 250ms 推, 单次最大 horizon 量(≈5.5s), 不会一次灌几十秒。
      // 洞本来就是切歌真空的真实听感; 而前移会把整组时间线记错账(offset 累加), 两害取其轻。
      const holeOvershootUs = firstCand > 0n ? firstCand - horizonFinal : 0n;
      if (
        candCount === 0 &&
        firstCand > 0n &&
        holeOvershootUs <= BigInt(BRIDGE_HOLE_OVERSHOOT_MAX_US)
      ) {
        const fillEnd = firstCand < horizonFinal ? firstCand : horizonFinal;
        const holeUs = fillEnd - cursor;
        // 只填「大于一个投递周期」的洞: 正常稳态 cursor 贴 horizon 时洞只有一帧(25ms),
        // 填它纯属噪声。真机真空是 6.2s(cursor -681ms / 视界 5.5s),远大于此门。
        if (holeUs > BigInt(BRIDGE_PUSH_TICK_MS) * 1000n) {
          let pushed = 0;
          let ts = cursor;
          let remain = holeUs;
          try {
            while (remain > 0n) {
              const d = remain > 250_000n ? 250_000n : remain;
              const frames = Math.round((Number(d) * SAMPLE_RATE) / 1_000_000);
              if (frames > 0) {
                handle.pushAudio(Buffer.alloc(frames * bridgePcmFrameBytes(this.bridgePcmFormatOf(deviceId))), ts - ahead + shift);
                pushed += 1;
              }
              ts += d;
              remain -= d;
            }
          } catch (err) {
            this.server.log("warn", `bridge-hole-fill-err dev=${deviceId}: ${(err as Error).message}`);
          }
          if (pushed > 0) {
            cursor = fillEnd;
            this.bcCursor.set(deviceId, cursor);
            this.bridgeSilenceChunks.set(deviceId, (this.bridgeSilenceChunks.get(deviceId) ?? 0) + pushed);
            this.bridgeDeadTicks.delete(deviceId);
            // [关键] 填洞 = 本拍确有内容推出, 必须置 candCount 让下面的死锁判据不再命中;
            // 否则 candCount 仍 0 ⇒ 填洞当拍就累 deadTicks, 下一拍(洞只剩一帧不满足填洞门)
            // 直接累到 2 触发整环前移 —— 填洞等于白做(单测 ⑬ 抓到的就是这个)。
            candCount = 1;
            this.server.log(
              "warn",
              `bridge-hole-fill dev=${deviceId} holeMs=${Math.round(Number(holeUs) / 1000)} ` +
                `cursorVsNowMs=${Math.round(Number(cursor - now) / 1000)} slices=${pushed} ` +
                `(MA _align_chunk 填洞语义; 不写 ring)`,
            );
          }
        }
      }
      // [P0]死锁兜底:连续 2 拍「本代内容整体越过视界」⇒ 显式把环时间线推回
      // 可投递范围并重锚(见 recoverStartSeekDeadlock),不再无限 content-beyond-horizon。
      if (candCount === 0 && tailUs > horizonFinal) {
        const deadN = (this.bridgeDeadTicks.get(deviceId) ?? 0) + 1;
        this.bridgeDeadTicks.set(deviceId, deadN);
        if (deadN >= 2) {
          // [组A-4/双桥扩例抓到的真 bug] 兜底重基准是**组级**动作(所有桥游标复位
          // 到 now),但本地 `cursor` 是本拍投递循环的旧值 —— 块尾
          // `bcCursor.set(deviceId, cursor)` 会用旧值把复位覆盖掉(与自愈守卫同类
          // 覆盖 bug,240 真机 14:45 两台 250ms 分裂的同族成因)。种子必须同步到本地。
          const rebaseSeed = this.recoverStartSeekDeadlock(deviceId, ring, epoch, now, horizonFinal, tailUs);
          if (rebaseSeed !== null) cursor = rebaseSeed;
        }
      } else {
        this.bridgeDeadTicks.delete(deviceId);
      }
      // [P0-C 自愈守卫] 设备判 late 全丢的形态 = 「设备积压 0 + 父侧仍在投 + 内容充足」。
      // MA 出处:无对应机制(MA 靠 splice 约束从源头预防,见 rates.ts
      // BRIDGE_SPLICE_LEAD_MARGIN_US 注释) —— 本守卫是本仓**补充层**;
      // 冷却常量对齐 MA BRIDGE_TRANSPORT_RECOVERY_GUARD_SECONDS=30
      // (sendspin_bridge.py:1481-1490 的防抖语义:一次事故只救一次,防 churn)。
      // 差异取舍:动作选 BOUNDARY{seek}+游标复位(轻),不走 reconnectRaop(重) ——
      // 真机 2026-11-24 17:31 手动 next 即 BOUNDARY 重锚拉回,证明轻动作足够。
      // 与上面 content-beyond-horizon 死锁互补:那条是「投不出去」,这条是「投得出去但
      // 设备全丢」。连续 BRIDGE_LATE_SELFHEAL_TICKS 拍(≈10s)⇒ 对该设备做一次受限重锚
      // (BOUNDARY{seek} + 游标复位到 now):不重建会话(防 churn),由接收端按新指令重排。
      // 冷却 BRIDGE_TRANSPORT_RECOVERY_GUARD_MS:一次事故只救一次,救不回交给上层摘桥。
      {
        // [P0-C/N2 判定纪律,MA _transport_lost :1448-1472 同源] 传输丢失判定必须排除
      // 「干净收尾」:自然曲末/手动停止时泵已停产,设备把残余播完 ⇒ 积压归 0 是**正常**
      // 形态,绝不能触发自愈重锚(否则守卫会误伤正常收尾,复刻 MA 特意排除的分支)。
      // 本仓对应判据 = 组当前有在播内容(this.current 非空);MA 对应 = ended_cleanly
      // 与 stream.running 组合判定。差异:MA 判「传输对象」,我们判「会话在播」。
      const starving = backlogMs <= 0 && deliveredUs > 0n && tailUs > now
        && (this.current !== null && this.current !== undefined);
        if (starving) {
          const n = (this.bridgeLateSelfhealTicks.get(deviceId) ?? 0) + 1;
          this.bridgeLateSelfhealTicks.set(deviceId, n);
          const cooled = Date.now() - (this.bridgeSelfhealAtMs.get(deviceId) ?? 0) >= BRIDGE_TRANSPORT_RECOVERY_GUARD_MS;
          if (n === BRIDGE_LATE_SELFHEAL_TICKS) {
            // [组A] armed 时刻记 late 基线:触发时的 retime shift 估计 = 触发时刻
            // lateTotal − armed 基线(只对**新增** late 负责,防旧账重放)。
            // 可选链:测试 stub 的 server 只有 log(无 bridgeLateTotal)。
            this.bridgeLateAtArmed.set(
              deviceId,
              (this.server as { bridgeLateTotal?: Map<string, number> }).bridgeLateTotal?.get(deviceId) ?? 0,
            );
            this.server.log(
              "warn",
              `bridge-late-selfheal-armed dev=${deviceId} ticks=${n} backlogMs=${backlogMs} deliveredMs=${Math.round(Number(deliveredUs) / 1000)} tailVsNowMs=${Math.round(Number(tailUs - now) / 1000)} (设备疑似全判 late,到达阈值将受限重锚)`,
            );
          }
          if (n >= BRIDGE_LATE_SELFHEAL_TICKS && cooled) {
            this.bridgeLateSelfhealTicks.delete(deviceId);
            this.bridgeSelfhealAtMs.set(deviceId, Date.now());
            // [组A-三级分级] 一级 retime(MA _absorb_playout_shift :1411-1446 同语义:
            // 折回可证实的 shift 增量)→ 无效 ⇒ 二级 lightRestart(MA _restart_transport
            // :640-693 形态,清管线重锚不拆 socket)⇒ 再失败 ⇒ 三级放弃留痕交上层。
            // MA 差异:MA 有 binary cumulative_shift_seconds 上报,本仓 RAOP 无上报源,
            // 用 late 帧增量估计(armed→now 的差 × 7980µs/帧);shift 超 10s 门 ⇒ retime
            // 救不动,直接跳二级(01:05 事故实证:29s 错位只能清管线)。
            // 二级动作含原受限重锚(BOUNDARY{seek}+游标复位)——真机 17:31 实证轻动作
            // 可拉回;一级 retime 单独尝试不加 BOUNDARY(纯映射平移,SYNC 一段即生效)。
            const level = (this.bridgeSelfhealLevel.get(deviceId) ?? 0) as 0 | 1 | 2;
            const lateNow = (this.server as { bridgeLateTotal?: Map<string, number> }).bridgeLateTotal?.get(deviceId) ?? 0;
            const lateDelta = Math.max(0, lateNow - (this.bridgeLateAtArmed.get(deviceId) ?? lateNow));
            const shiftUs = Math.round(lateDelta * BRIDGE_RAOP_FRAME_US);
            const lateMs = Math.round(shiftUs / 1000);
            if (level === 0 && shiftUs <= BRIDGE_SELFHEAL_RETIME_SHIFT_MAX_US) {
              // shiftUs=0(sendspin 侧无 late 数据)也走一级:桥侧自估裁决 —— 桥无新增
              // late 证据则 skip 并返回 true,守卫 armed 再到即升级二级。
              this.bridgeSelfhealLevel.set(deviceId, 1);
              selfhealBus.request({ deviceId, level: 1, shiftUs });
              this.server.log(
                "warn",
                `bridge-late-selfheal-retime dev=${deviceId} shiftUs=${shiftUs} lateDelta=${lateDelta} (一级:平移 RTP↔NTP 映射,桥自估核对;8s 内 late 不降升级 lightRestart)`,
              );
            } else if (level <= 1) {
              this.bridgeSelfhealLevel.set(deviceId, 2);
              selfhealBus.request({ deviceId, level: 2, shiftUs: 0 });
              this.server.log(
                "warn",
                `bridge-late-selfheal-light-restart dev=${deviceId} level=${level === 0 ? `shiftMs=${lateMs}>10s 门,跳过 retime` : "retime 未奏效"} (二级:桥清管线+flush 重锚,不拆 socket)`,
              );
              this.bridgeReanchors.set(deviceId, (this.bridgeReanchors.get(deviceId) ?? 0) + 1);
              try {
                handle.sendBoundary("seek");
              } catch { /* 单设备重锚失败不连累组 */ }
              // 游标复位必须同时写本地 cursor:块尾的 bcCursor.set(deviceId, cursor)
              // 会用本拍投递游标覆盖,不写它复位就是空操作(单测 ① 抓到的真 bug)。
              cursor = now;
              this.bcCursor.set(deviceId, now);
            } else {
              this.server.log(
                "error",
                `bridge-late-selfheal-exhausted dev=${deviceId} backlogMs=${backlogMs} (三级:retime 与 lightRestart 均未奏效,停止分级动作,交上层摘桥/重建;留痕供排障)`,
              );
            }
          }
        } else {
          this.bridgeLateSelfhealTicks.delete(deviceId);
          // [组A] 分级档位复位:设备恢复健康(非 starving)且距上次动作 > 冷却窗 ⇒
          // 档位清零(下次事故从头一级试起);冷却窗内复位会吞掉「恢复又复发」的
          // 连续事故分级(30s 冷却本身已防 churn,这里对齐同一节奏)。
          if (
            Date.now() - (this.bridgeSelfhealAtMs.get(deviceId) ?? 0) >= BRIDGE_TRANSPORT_RECOVERY_GUARD_MS
          ) {
            this.bridgeSelfhealLevel.delete(deviceId);
            this.bridgeLateAtArmed.delete(deviceId);
          }
        }
      }
      this.bcCursor.set(deviceId, cursor);
      // [2026-11-25 11:00] 新会话首投后补一次 seek 重锚（见 bridgeStartSeekPending 注释）
      if (deliveredUs > 0n && !this.bridgeStartSeekPending.has(deviceId) && this.bridgeStartSeekDone.get(deviceId) !== epoch) {
        this.bridgeStartSeekPending.set(deviceId, Date.now());
      }
      {
        const pend = this.bridgeStartSeekPending.get(deviceId);
        if (pend !== undefined && Date.now() - pend > 800) {
          this.bridgeStartSeekPending.delete(deviceId);
          // [P0]按**代次**记账(值=epoch):会话级只发一次的旧语义在「同一 session
          // 内重播同一首」时会让重播跳过对齐;按代次后每个新代次重新对齐一次。
          this.bridgeStartSeekDone.set(deviceId, epoch);
          this.bridgeReanchors.set(deviceId, (this.bridgeReanchors.get(deviceId) ?? 0) + 1);
          try {
            handle.sendBoundary("seek");
            // [2026-11-25 11:10 起播内容起点对齐] 只发 seek 不够：seek 重锚的是
            // **时间戳**，不改**内容位置**。起播时两台会话就绪有先后，后就绪者只能从
            // 环里剩余位置开投 ⇒ 内容层面领先几秒（听感"快"，且持续到下次换代）。
            // 故游标回退到「环内最早可投帧」⇒ 两台都从同一内容点重投。
            // [P0 2026-11-25] 但**绝不 delete**:缺失游标会被下一拍当成内容 0 ⇒
            // 死锁。种子 = 环内最早当前代次帧(过期则 now,越过视界则 now)。
            const seed = this.seedDeliveryCursor(devRing, epoch, now, horizonFinal);
            this.bcCursor.set(deviceId, seed);
            this.server.log("info", `bridge-start-seek dev=${deviceId} reason=new-session-first-delivery cursorSeedVsNowMs=${Math.round(Number(seed - now) / 1000)} epoch=${epoch}`);
          } catch { /* 单设备失败不影响其他成员 */ }
        }
      }
      // 伺服诊断（2s 节流，与逐设备诊断共用节流表）
      {
        const t0 = nowUs();
        const last = this.bridgeDiagLogAt.get(deviceId) ?? 0n;
        if (t0 - last > BRIDGE_WINDOW_DIAG_THROTTLE_US) {
          this.bridgeDiagLogAt.set(deviceId, t0);
          this.server.log(
            "info",
            `bridge-servo dev=${deviceId} cursorVsNow=${Math.round(Number(cursor - now) / 1000)}ms backlogMs=${backlogMs} shiftMs=${Math.round(Number(shift) / 1000)} targetMs=${targetMs} dueMs=${Math.round(Number(dueUs) / 1000)} deliveredMs=${Math.round(Number(deliveredUs) / 1000)} aheadMs=${Math.round(Number(ahead) / 1000)} horizonMs=${Math.round(Number(horizonFinal - now) / 1000)} firstCandVsNow=${firstCand === 0n ? "null" : String(Math.round(Number(firstCand - now) / 1000))} cand=${candCount} oldEp=${staleSkip}`,
          );
          // [P0 2026-11-24 断粮指纹] 环里有本代次内容、这一拍却**一帧都投不出去** ——
          // 这就是「桥断粮」在父侧的唯一直接证据,旧实现只把它混在 bridge-servo 的
          // cand=0 字段里(240 现场 2026-11-24 17:26 全靠人工对比才认出来)。
          // 两个成因必须能一眼分开:
          //   · content-beyond-horizon = 内容尾跑到投递上沿之外(时间线被锚到墙钟之后,
          //     典型 = 清 ring 后仍按 contig 锚点 ⇒ 现场 firstCandVsNow=33740ms vs
          //     horizonMs=8500,泵同时被 30s 背压钉死,只能等墙钟追上来);
          //   · no-frame-in-window     = 内容在窗口下沿之前(游标/水位推过了内容)。
          // 只读诊断,不改任何投递行为;节流与上面 bridge-servo 共用(≤1 行/2s/设备)。
          if (candCount === 0 && deliveredUs === 0n && tailUs > 0n) {
            this.server.log(
              "warn",
              `bridge-window-dead dev=${deviceId} reason=${tailUs > horizonFinal ? "content-beyond-horizon" : "no-frame-in-window"} ` +
                `cursorVsNowMs=${Math.round(Number(cursor - now) / 1000)} tailVsNowMs=${Math.round(Number(tailUs - now) / 1000)} ` +
                `horizonMs=${Math.round(Number(horizonFinal - now) / 1000)} firstCandVsNowMs=${firstCand === 0n ? "null" : String(Math.round(Number(firstCand - now) / 1000))} ` +
                `oldEp=${staleSkip} ringFrames=${ring.length} group=${this.name}`,
            );
          }
          // [阶段 5 观测补齐 2026-11-28] 泵侧 tick:与 AirPlay bridge 的 ev:"tick" 同构,
          // 让**直连 sendspin 设备**也能被真机矩阵(V07/V08)按同一套字段取证 ——
          // 此前这类设备完全没有 tick 域,只能判 INVALID。
          // 只读日志、不改投递;`inQueueKnown=false` 表示该设备不经 AirPlay 桥(无积压
          // 上报),用于把「无数据」与「积压 0」区分开,避免缺信号被误读成健康。
          const backlogMap = (this.server as { bridgeBacklogMs?: Map<string, number> }).bridgeBacklogMs;
          const inQueueKnown = backlogMap?.has(deviceId) ?? false;
          this.server.log(
            "info",
            `sendspin-pump ${JSON.stringify({
              ev: "tick",
              src: "sendspin-pump",
              dev: deviceId,
              gen: String(epoch),
              state: this.current ? "live" : "idle",
              inQueueMs: inQueueKnown ? Math.round(backlogMs) : null,
              inQueueKnown,
              feedAheadMs: Math.round(Number(cursor - now) / 1000),
              horizonMs: Math.round(Number(horizonFinal - now) / 1000),
              tailMs: Math.round(Number(tailUs - now) / 1000),
              late: (this.server as { bridgeLateTotal?: Map<string, number> }).bridgeLateTotal?.get(deviceId) ?? 0,
              deliveredMs: Math.round(Number(deliveredUs) / 1000),
              cand: candCount,
              staleSkip,
              droppedFrames: this.bridgeLostFrames.get(deviceId) ?? 0,
              realigned: this.bridgeReanchors.get(deviceId) ?? 0,
              silenceChunks: this.bridgeSilenceChunks.get(deviceId) ?? 0,
            })}`,
          );
        }
      }
    }

    // 逐设备诊断（2s 节流）：游标相对 now 的位置与内容尾
    const t = nowUs();
    for (const deviceId of this.bridges.keys()) {
      const last = this.bridgeDiagLogAt.get(deviceId) ?? 0n;
      if (t - last < BRIDGE_WINDOW_DIAG_THROTTLE_US) continue;
      this.bridgeDiagLogAt.set(deviceId, t);
      const c = this.bcCursor.get(deviceId) ?? 0n;
      this.server.log(
        "info",
        `bridge-broadcast group=${this.name} device=${deviceId} cursorVsNowUs=${c === 0n ? "null" : String(Number(c - now))} tailVsNowUs=${String(Number(tailUs - now))}`,
      );
    }
  }



  /** 各设备游标的最小值（全无/全 0 ⇒ 返回 now，即「无历史，需求按 0 计」）。
   *  [S7 复核加固] 按 `bridges.has(id)` 过滤：摘桥残留游标（若有）不计入 min，
   *  作为 onBridgeHandleRemoved 清理之外的第二道防御。 */
  private minCursorOf(): bigint {
    let min: bigint | null = null;
    for (const [id, c] of this.bcCursor.entries()) {
      if (c === 0n || !this.bridges.has(id)) continue;
      if (min === null || c < min) min = c;
    }
    return min ?? nowUs();
  }

  /** 当前代次内容环最后帧 ts（0 = 环空/无当前代次帧）。
   *  ring 不变量「追加顺序 = ts 递增」⇒ 从尾部回扫第一个当前代次帧即内容前沿。
   *  抽成方法供 minCursorOf 同族（广播 tick / 泵 headroom）共用同一口径。 */
  private contentTailUs(): bigint {
    const ring = this.recentByGroup.get(this.encoderKey("pcm", 100));
    if (!ring) return 0n;
    for (let idx = ring.length - 1; idx >= 0; idx--) {
      if (ring[idx].ep === this.bridgeContentEpoch) return ring[idx].tsUs;
    }
    return 0n;
  }

  /**
   * 泵的「前沿 − 最落后消费游标」headroom（µs，负值钳 0）；**null = 不设限**。
   *
   * 供 streamEngine 推流循环做消费驱动产出（S7）——对标 MA
   * `playback.py:922 await push_stream.sleep_to_limit_buffer(_PRODUCER_BUFFER_LIMIT_US)`
   * （值 30s，playback.py:82）：生产者提交后若缓冲超上限就睡眠等待，按**时间量**
   * 控制、与块数无关（今晚 23:17 真机：环容量按**条数** 1400 兜不住，前沿跑到
   * +178s、两台设备饿死 —— 缺的就是这个时间量反压）。
   *
   * 消费游标来源（两条路径各自同进程直查，零延迟单代码路径）：
   *   · 广播模式：`bcCursor`（每设备投递游标，S6 终版）；
   *   · legacy 模式：`bridgeWatermarks`（每设备已投水位）。
   * 边界（2026-11-25 任务书钉死）：
   *   · 无桥 ⇒ null（广播侧无消费者，直连成员组不受影响 —— 它们的消费不经本口径）；
   *   · 游标全 0 / 无任何投递历史 ⇒ null（起播/换代豁免，否则起播被卡死；
   *     换代清游标 = 新时间线无历史，豁免语义正确）；
   *   · 防御性边缘：map 有登记但游标全 0（正常不会发生 —— S6 换代是 delete 而非
   *     置 0，watermarks 只在 lastTsUs>0 时写）⇒ 取**最保守**：以 now 为消费点，
   *     限制生效（前沿 − now > 30s 即拦）。
   */
  pumpHeadroomUs(): number | null {
    if (this.bridges.size === 0) return null;
    let min: bigint | null = null;
    let anyEntry = false;
    // [S7 复核加固] 按 `bridges.has(id)` 过滤：摘桥残留游标/水位不计入 min
    // （第二道防御，根因清理在 onBridgeHandleRemoved）。
    for (const [id, c] of this.bcCursor.entries()) {
      anyEntry = true;
      if (c !== 0n && this.bridges.has(id) && (min === null || c < min)) min = c;
    }
    if (min === null) {
      // 有登记但游标全 0（防御性边缘）⇒ 最保守：视为消费点 = now（限制生效）。
      return anyEntry ? Math.max(0, Number(this.contentTailUs() - nowUs())) : null;
    }
    const tail = this.contentTailUs();
    if (tail === 0n) return null; // 环空：无前沿可言，不设限
    const headroom = Number(tail - min);
    return headroom > 0 ? headroom : 0;
  }

  /** 当前代次内容环的**最后帧 ts**（µs；0n = 环空）。
   *
   *  供倍速热切换换算「环 ts ↔ 输出轴毫秒」的**固定偏移**：
   *  `offsetUs = pumpTailUs() − playCursorMs × 1000`（写指针与环尾同拍推进，偏移恒定）。
   *  环时间线的裸 ts 是绝对 monotonic 量，进不了换算；必须借这条偏移折回输出轴。 */
  pumpTailUs(): bigint {
    return this.contentTailUs();
  }

  /** 最落后桥投递游标（µs）；**null = 无桥 / 游标全 0**（不可裁）。
   *
   *  语义：这是「已经变成 pushAudio、发往设备」的最远位置。它之后的内容只存在于共享环里，
   *  **没有任何设备收到过** ⇒ 可以整段丢弃（倍速热切换的裁上界）。
   *
   *  与 `pumpHeadroomUs()` 的 min 同源同口径，用途相反：那个算「前沿超前多少」（背压），
   *  这个取「能安全裁到哪」（热换源提交基准）。过滤条件一致（`bridges.has(id)` + 非 0n），
   *  摘桥残留的冻结游标不会污染结果。 */
  bridgeTrimCursorUs(): bigint | null {
    if (this.bridges.size === 0) return null;
    let min: bigint | null = null;
    for (const [id, c] of this.bcCursor.entries()) {
      if (c !== 0n && this.bridges.has(id) && (min === null || c < min)) min = c;
    }
    return min;
  }

  /** 倍速热切换专用：把环裁到 `cutUs`（删掉 tsUs > cutUs 的当前代次帧），并把各设备
   *  投递游标钳到 ≤ cutUs。返回删掉的帧数。
   *
   *  ## 为什么必须裁（240 真机 2026-11-25，用户实测「改倍速等 30 秒」）
   *
   *  泵稳态贴 30s 前瞻（`PUMP_LOOKAHEAD_DEFAULT_US`，对齐 MA `sleep_to_limit_buffer`）。
   *  热换源的提交点若取「写前沿」，新倍速内容只能追加在那 30s 旧帧之后 ⇒ 必须等
   *  `前沿 − 可听位置` 播完才听得到（实测 `tailVsNow=35.26s` / `cursorVsNow=5.49s`）。
   *  而 [投递游标, 前沿] 这段**桥还没取走**（没发过 pushAudio），丢弃不损失任何已发出的
   *  音频 ⇒ 延迟降到 `投递游标 − 可听位置` ≈ lead + RTP 队列（240 实测 5.5s）。
   *
   *  ## 不变量
   *  · 只裁 `ep === bridgeContentEpoch`；历史代次帧留着由 `pruneRecent` 清。
   *  · 「追加顺序 = ts 递增」⇒ 从尾部回扫，遇到 tsUs ≤ cutUs 即停。
   *  · 调用方必须**同一拍**把 pushLoop 的 `cursorUs` 回退到 cutUs（否则新帧 ts 从旧前沿
   *    续，与裁后的环尾形成几十秒断层 ⇒ 桥按 hole-fill 灌静音，比不换源更糟）。
   *  · 游标只钳不删：钳回 cutUs 后桥会从新内容重新取，不会重复（环里旧的已删）。
   */
  trimRingAfter(cutUs: bigint): number {
    // [C04 后续] pcm 与 pcm24 双环同源,必须同拍裁到同一 cutUs。
    let removed = 0;
    for (const codec of ["pcm", "pcm24"] as const) {
      const key = this.encoderKey(codec, 100);
      const ring = this.recentByGroup.get(key);
      if (!ring) continue;
      for (let i = ring.length - 1; i >= 0; i--) {
        if (ring[i].ep !== this.bridgeContentEpoch) continue;
        if (ring[i].tsUs <= cutUs) break;
        ring.splice(i, 1);
        removed += 1;
      }
      if (ring.length === 0) this.recentByGroup.delete(key);
    }
    for (const [id, c] of this.bcCursor.entries()) {
      if (c > cutUs) this.bcCursor.set(id, cutUs);
    }
    return removed;
  }

  /** [P0]投递游标的**有效种子**(游标缺失/回退时用;缺失绝不等价于内容 0)。
   *  取环内当前代次最早帧:
   *    · 已过期(≤ now) ⇒ now(过期内容投出去也来不及播);
   *    · 未来但在视界内 ⇒ 该帧(两台设备从同一内容点起投 = start-seek 原意);
   *    · 越过视界 ⇒ now(交给 bridge-start-seek-deadlock 兜底重基准,不在这里硬掰)。 */
  private seedDeliveryCursor(
    ring: Array<{ tsUs: bigint; ep?: number }>,
    epoch: number,
    now: bigint,
    horizon: bigint,
  ): bigint {
    for (const e of ring) {
      if (e.ep !== epoch) continue;
      if (e.tsUs <= now) return now;
      // 视界内的最早未来帧 ⇒ 从**该帧前一格**起投(游标语义 = 已投到哪;
      // 若直接取该帧自身,扫描的 `e.tsUs <= cursor` 会把它自己跳掉)。
      return e.tsUs <= horizon ? e.tsUs - 1n : now;
    }
    return now; // 环空/无当前代次帧:从 now 起投
  }

  /** [P0]start-seek 死锁兜底:本代内容整体越过视界(tail > now+5s+ahead)且连续
   *  2 拍无可投帧 ⇒ 显式把**环时间线整体前移**回可投范围(头帧落到 now),并对
   *  全体桥会话 BOUNDARY{seek} 重锚 + 游标复位 now。打独立日志
   *  `bridge-start-seek-deadlock`,禁止无限 content-beyond-horizon 空转。
   *  (本次事故:环内只剩 now+15s~now+50s 的帧,视界 5.5s 永远够不着。)
   *  冷却 1s:两台设备共享同一条环,后判到的那台不得对已对齐的环再前移一次。 */
  /** @returns 本次重基准应用的游标种子(now);未触发(冷却/无偏移)返回 null。
   *  [组A-4] 调用方必须把它同步进本地 cursor —— 否则会被块尾覆盖(见调用点注释)。 */
  private recoverStartSeekDeadlock(
    deviceId: string,
    ring: Array<{ tsUs: bigint; ep?: number }>,
    epoch: number,
    now: bigint,
    horizonFinal: bigint,
    tailUs: bigint,
  ): bigint | null {
    this.bridgeDeadTicks.delete(deviceId);
    if (Date.now() - this.bridgeRebaseAtMs < 1000) return null;
    let headUs = 0n;
    for (const e of ring) {
      if (e.ep !== epoch) continue;
      headUs = e.tsUs;
      break;
    }
    // [治本 v2 2026-11-25] 前移落点留一个投递周期余量:落点 = now + PUSH_TICK(250ms)
    // 而不是 now。真机实证(v4.15.2, shiftMs=6000 整帧对齐):cursor 复位到 now 后,
    // 环头精确落在 now ⇒ 投递循环 `e.tsUs <= cursor` 把整帧对齐的首帧跳过 ⇒ 本拍
    // 仍 cand=0 ⇒ 1.25s 后二次死锁 ⇒ offset 累到 -31M 的连环(5 次实测)。
    // 留 250ms 后环头落在视界内侧深处,首拍必有候选;设备侧只少收 250ms
    // (5.25s vs 5.5s,仍 < 容量 4.16s 且受子进程水位伺服保护,不溢出)。
    // ⚠️ 不能改成「投递不投满」:那会把投递速率压到 1.0x,设备缓冲卡在首灌水平
    // 涨不上去(2026-11-25 13:06 实测 inQMs 卡 1575)——余量只能加在落点侧。
    const rebaseLandingMarginUs = BigInt(BRIDGE_PUSH_TICK_MS) * 1000n;
    const shiftUs = headUs > now + rebaseLandingMarginUs
      ? headUs - now - rebaseLandingMarginUs
      : 0n;
    if (shiftUs <= 0n) return null;
    this.bridgeRebaseAtMs = Date.now();
    // [组A-分级/01:05 事故标定] shift 量级门:超大 shift 走**轻重启**,不整环前移
    // (240 真机 01:05 实证:shift=29s 整环前移 ⇒ 环空 + offset 累计 -31.8s +
    // 设备落后墙钟 57.5s,只能 restart 清状态兜底)。轻重启 = 旧代内容作废 + 泵
    // 打戳偏移直接把后续新帧接到投递下沿起 + BOUNDARY{seek} + 游标复位。
    if (shiftUs > BigInt(BRIDGE_REBASE_SHIFT_MAX_US)) {
      // ① 旧代内容整体作废(错位时间线的残骸,投出去也来不及播):全组环清当前代次。
      for (const r of this.recentByGroup.values()) {
        for (let i = r.length - 1; i >= 0; i--) if (r[i]!.ep === epoch) r.splice(i, 1);
      }
      // ② 泵打戳偏移:把「下一帧应有的 ts」从旧时间线尾接回到投递下沿。
      //    下一帧 ≈ 环尾 + 尾帧时长;目标 = now + 投递下沿(与换代重锚同一落点)。
      let lastDur = 25_000n;
      const key0 = this.encoderKey("pcm", 100);
      const ring0 = this.recentByGroup.get(key0);
      if (ring0 && ring0.length > 0) lastDur = BigInt(ring0[ring0.length - 1]!.durUs);
      const tailNext = tailUs + lastDur;
      const target = now + BigInt(BRIDGE_PUSH_FLOOR_US);
      const pullBack = tailNext > target ? tailNext - target : 0n;
      if (pullBack > 0n) this.bridgeTimelineOffsetUs -= pullBack;
      // ③ 直连成员:清缓冲 + 重宣告(与整环前移路径同语义,见下)。
      for (const c of this.members) {
        try { c.sendJson("stream/clear", {}); } catch { /* 单成员失败不连累其余 */ }
        if (!this.pendingAnnounces.includes(c)) this.pendingAnnounces.push(c);
      }
      this.server.log(
        "warn",
        `bridge-start-seek-deadlock dev=${deviceId} mode=light-restart shiftMs=${Math.round(Number(shiftUs) / 1000)} ` +
          `headVsNowMs=${Math.round(Number(headUs - now) / 1000)} tailVsNowMs=${Math.round(Number(tailUs - now) / 1000)} ` +
          `pullBackMs=${Math.round(Number(pullBack) / 1000)} timelineOffsetUs=${this.bridgeTimelineOffsetUs} ` +
          `⇒ 旧代内容作废 + 泵新帧接投递下沿 + 桥 BOUNDARY{seek}(01:05 事故分级:超大 shift 不整环前移)`,
      );
      for (const [id, h] of this.bridges) {
        try { h.sendBoundary("seek"); } catch { /* 单设备重锚失败不连累组 */ }
        this.bcCursor.set(id, now);
        this.bridgeDeadTicks.delete(id);
      }
      // [治本 v5 2026-11-25] 轻重启后**强制换代**。上面已 splice 作废旧代内容,
      // 但原地平移(巨额 offset + BOUNDARY seek)会让起播瞬间有一段内容既不在旧位置
      // 也不在新位置 —— 真机 06:01:01→07 实证: droppedFrames 一次性暴涨
      // **291,723 帧(≈6.6s 音频)**、late +110(≈0.88s), 用户听感是「跳了一段」
      // 而进度条照走(音频与进度脱节)。epoch++ 让环重建:
      //   · 旧帧全部被 ep 过滤 ⇒ 环空 ⇒ tail=0 ⇒ 死锁判据 `tail>horizon` 不成立,
      //     不会因此连环(泵下一帧带新 ep 立即成为可投内容);
      //   · offset 在下一拍 `bcEpoch !== epoch` 时清零, 不再残留巨额偏移。
      // 代价: 切歌处一个**明确**的短跳, 取代「丢 6.6s 且位置不确定」。
      this.bridgeContentEpoch++;
      // [治本 v7 2026-11-25] 泵累计重置到「now 的等价样本数」—— 不是清零。
      // 根因: LR 此前只清环和 offset, 不动 `deliveredByGroup`/`deliveredPeak`,
      // 于是 offset 清零后泵仍按旧累计(可达 35s)打戳 ⇒ 新帧 ts 落在未来 35s ⇒
      // 环头超前视界 ⇒ cand=0 ⇒ 再次死锁 ⇒ 06:04 实证连环(shift 33910→9623)。
      // 清零(`resetPushMeter`)会让 ts 从 0 起(1970)全过期, 故取 now 等价样本数:
      // 打戳公式 peakBase = deliveredPeak*1e6/SR = now ⇒ 新帧 ts ≈ tsUs,
      // 时间线基准回到墙钟, 与设备/播放器同域。
      const nowSamples = Math.round((Number(now) * SAMPLE_RATE) / 1_000_000);
      this.deliveredPeak = nowSamples;
      this.deliveredByGroup.clear();
      return now;
    }
    // [P0-补]**所有**组环的当前代次帧整体前移 —— 不能只移 pcm:100:泵时间线是
    // 全局记账(deliveredByGroup/deliveredPeak 跨 codec 组共享),flac 等组环与
    // pcm 环同源打戳,只移一条会让各环与泵记账错位。
    for (const r of this.recentByGroup.values()) {
      for (const e of r) {
        if (e.ep === epoch) e.tsUs -= shiftUs;
      }
    }
    // [P0-补]**泵时间线同步重基准**:偏移量与环平移同源,新产帧 ts 才会接在
    // 平移后的环尾之后(否则泵按旧累计 +50s 打戳 ⇒ 环尾出现 +35s→+50s 的 15s
    // 空洞 ⇒ 播到 35s 再次 dead 2 拍 ⇒ 周期性 0.5s 死窗 + BOUNDARY 重锚)。
    // 不动 deliveredByGroup/deliveredPeak:它们在打戳公式里同减会互相抵消(见字段注释)。
    this.bridgeTimelineOffsetUs -= shiftUs;
    // [补]混合组:直连成员的后续 ts 同样被偏移平移(见 bridgeTimelineOffsetUs),
    // 它们已排队的旧时间线音频必须作废 —— 复刻切歌清流语义(clearPlayback):
    // `stream/clear` 只清缓冲**不结束流**(spec 保留 stream/end 给队列空),随后
    // 把成员压入 pendingAnnounces,下一帧 pushFrame 的 flushAnnounceFor 会用**真实
    // codec header** 重新发 `stream/start`(与切歌/seek 同一路径,legacy 同源)。
    for (const c of this.members) {
      try {
        c.sendJson("stream/clear", {});
      } catch { /* 单成员失败不连累其余 */ }
      if (!this.pendingAnnounces.includes(c)) this.pendingAnnounces.push(c);
    }
    this.server.log(
      "warn",
      `bridge-start-seek-deadlock dev=${deviceId} shiftMs=${Math.round(Number(shiftUs) / 1000)} ` +
        `headVsNowMs=${Math.round(Number(headUs - now) / 1000)} tailVsNowMs=${Math.round(Number(tailUs - now) / 1000)} ` +
        `horizonMs=${Math.round(Number(horizonFinal - now) / 1000)} ringFrames=${ring.length} ` +
        `timelineOffsetUs=${this.bridgeTimelineOffsetUs} members=${this.members.size}` +
        ` ⇒ 环时间线前移 + 泵打戳偏移同步 + 桥 BOUNDARY{seek} + 直连成员 stream/clear→重宣告(cursor=now)`,
    );
    for (const [id, h] of this.bridges) {
      try {
        h.sendBoundary("seek");
      } catch { /* 单设备重锚失败不连累组 */ }
      this.bcCursor.set(id, now);
      this.bridgeDeadTicks.delete(id);
    }
    return now;
  }

  bridgePushTick(): void {
    if (this.bridges.size === 0) {
      this.endBridgeAutoTrackGap("no-bridge");
      this.stopBridgePushTimer();
      this.bcCursor.clear();
      this.bcEpoch.clear();
      this.bcCursorPrev.clear();
      this.continuityHandoff = false;
      return;
    }
    const now = nowUs();
    this.noteBridgeCursorProgress();
    // 控制段（两种模式共用，不能跳过）：
    //   [C 2026-11-03] 自动换歌空窗期先把静音尾追到「下沿 + 1 tick」再投递。
    //   放在 per-bridge 循环之前 —— ring 是组共享的,只需补一次。
    // ⚠️ 2026-11-23 教训：广播路径早期实现把这一句连同投递段一起 return 掉了，
    //    结果曲末没有静音尾补位 ⇒ 环耗尽 ⇒ 泵停 ⇒ 播放停在半途。
    // [治本 2026-11-25] 投递侧断粮**自动**补静音 —— 对齐 MA `_align_chunk` 的
    // 「按 ts 逐块定位、洞就填静音」语义(sendspin_bridge.py:1518-1560 用
    // `_queue_silence(drift_frames)` 填时间线空洞,不依赖上游「是否自然结束」)。
    // 本仓差异:上游 streamEngine 的 `noteBridgeAutoTrackGap` 只在 `endedNaturally`
    // (自然播完且无预取在飞)时触发(streamEngine.ts:2185-2206);真机 2026-11-25
    // 03:23(提前切)/03:27(continuity=1)两次都没走到 ⇒ `bridge-gap-fill` 全程 0 次
    // ⇒ 环内 ~6.5s 真空无人填 ⇒ 连环死锁 + offset 累到 -31s。
    // 这里改按「投递是否真的断粮」启动,与上游语义解耦;有料时 pushFrame 首行的
    // `endBridgeAutoTrackGap("content")` 每帧都会收工,不会持续灌静音。
    // 起播/换代后 1.5s 内不自动启动:泵还没产出首帧时内容尾天然偏小,那不是
    // 「断粮」而是「还没开始产」—— 立刻补静音会把起播 lead 推大
    // (真机回归:tests/sendspin/bridgePumpGeneration 暖复用 lead 断言被顶到 >3s)。
    if (
      this.bridgeGapFillTailUs === null &&
      !this.paused &&
      this.current !== null &&
      Date.now() - this.bridgeGenEpochMs > 1500
    ) {
      const starveTail = this.contentTailUs();
      // 断粮:当前代次内容尾跌到投递下沿(now+FLOOR)之下 ⇒ 下一拍必然投不出。
      // 起点取 max(tail, now):过期段补不回来(设备已经播过去),从 now 起补才不会
      // 把静音写进过去时间线。
      if (starveTail > 0n && starveTail < now + BigInt(BRIDGE_PUSH_FLOOR_US)) {
        const startTail = starveTail > now ? starveTail : now;
        this.noteBridgeAutoTrackGap(startTail);
        this.server.log(
          "info",
          `bridge-gap-fill-autostart group=${this.name} ` +
            `tailVsNowMs=${Math.round(Number(starveTail - now) / 1000)} reason=delivery-starved`,
        );
      }
    }
    this.fillBridgeAutoTrackGap(now);
    // [2026-11-25 legacy 清理] 广播投递是唯一路径（真机 11 分钟零异常验证通过）。
    this.bridgeBroadcastTick(now);
    return;
    // [2026-11-25 legacy 清理] 旧投递循环（窗口投递/bulk 回填/水位记账）整体移除。
    // 历史教训存档：共享环+单水位互相污染、泵开环 +178s、供给=消费零余量——
    // 由广播路径的「每设备游标+泵反压+水位伺服+分级恢复」替代。
  }

  /**
   * 单台设备重连后重置投递状态（子进程崩溃重启路径）。
   *
   * 为什么要单独清：它的新会话是全新的（gen 重新起算、设备缓冲空），但**组时间线没变** ——
   * 若沿用旧水位，窗口里没有它该投的帧 ⇒ inQueueMs 恒 0、late 一路涨（真机实测 4313）。
   * 清水位 + 登记 bulk 预灌，只影响这一台，其他设备的水位与游标一律不动。
   */
  resetDeviceDelivery(deviceId: string): void {
    this.bridgeWatermarks.delete(deviceId);
    this.bridgeShiftAtDelivery.delete(deviceId);
    this.bridgeBulkInFlight.delete(deviceId);
    this.bridgeBulkPending.add(deviceId);
    // [S7 复核修复] 原为 `delete(this.encoderKey("pcm", 100))` —— bcCursor 按
    // deviceId 键控,删组键是永久 no-op;重连重置语义本就要求清**该设备**游标
    // （冻结游标残留会污染 minCursorOf/pumpHeadroomUs 的 min）。
    this.bcCursor.delete(deviceId);
    this.bcCursorPrev.delete(deviceId);
    this.server.log("info", `bridge-reset-delivery device=${deviceId} ⇒ 清水位 + 登记 bulk 预灌`);
    this.ensureBridgePushTimer();
  }

  /** 单座桥从组里摘除后的投递状态清理(bridgeAttach 同步/摘除路径调用)。
   *
   *  ⚠️ 必须清 `bcCursor`（S7 复核 FAIL 修复,7ba87e0d 引入的回归）:bcCursor 按
   *  deviceId 键控,摘桥不删 ⇒ 冻结游标残留 ⇒ `pumpHeadroomUs()` 的 min 永远取到
   *  它 ⇒ headroom 随墙钟涨过 30s ⇒ 泵永久 await ⇒ 全组饿死。任何路径都清不掉:
   *  双向护栏只遍历在组设备、换代清理只遍历 `this.bridges.keys()`。
   *  （配套防御:pumpHeadroomUs/minCursorOf 迭代时按 `bridges.has(id)` 再滤一层。） */
  onBridgeHandleRemoved(deviceId: string): void {
    this.bridgeWatermarks.delete(deviceId);
    this.bridgeRampCapUs.delete(deviceId);
    this.bridgeRampAtUs.delete(deviceId);
    this.bridgeShiftAtDelivery.delete(deviceId); // [Fix D.1]
    this.bridgeBulkPending.delete(deviceId);
    this.bridgeBulkInFlight.delete(deviceId);
    this.bridgeDiagLogAt.delete(deviceId);
    this.bridgeLateSelfhealTicks.delete(deviceId);
    this.bridgeSelfhealAtMs.delete(deviceId);
    this.bridgePushDiagAt.delete(deviceId);
    this.bcCursor.delete(deviceId); // 摘桥必须同步摘游标（见上方注释,饿死链根因）
    this.bcCursorPrev.delete(deviceId);
    if (this.bridges.size === 0) this.stopBridgePushTimer();
  }

  /** 组内全部桥清空后的投递状态清理(bridgeAttach clearGroupBridges 调用)。 */
  onBridgesCleared(): void {
    this.bridgeWatermarks.clear();
    this.bridgeRampCapUs.clear();
    this.bridgeRampAtUs.clear();
    this.bridgeShiftAtDelivery.clear(); // [Fix D.1]
    this.bridgeBulkPending.clear();
    this.bridgeBulkInFlight.clear();
    this.bridgeDiagLogAt.clear();
    this.bridgePushDiagAt.clear();
    this.bcCursorPrev.clear();
    this.continuityHandoff = false;
    this.stopBridgePushTimer();
  }

  /** 本桥的锚点位移(µs,正 = 桥侧更晚出声):按**该桥设备**读它的成员格子
   *  (`airplay:<deviceId>`,v4.8.0 起按成员存,不再按协议分格)。**动态读**缓存
   *  (PUT /delays 写时更新缓存 ⇒ 下一补投 tick 即生效,无需任何重建/通知链);
   *  组名非 ug:(单测桩/设备组)或成员没设过 ⇒ 0n(历史行为)。 */
  private bridgeAnchorShiftUs(deviceId: string): bigint {
    return bridgeAnchorShiftUsOf(this.name, deviceId);
  }

  /** 桥**投递戳/窗口**的位移(µs)。2026-11-01 起恒 0n:成员补偿只进桥会话锚点
   *  (`bridgePrepare.anchorShiftUs`,control.ts),**绝不再进投递节奏** ——
   *  否则同内容帧到不同成员的墙钟被 shift 平移,同一时刻投出去的音频内容各不相同
   *  (240 实测 +2000ms 成员 skip 4.75s / 两次 pacing rebase、-650ms 成员
   *  droppedFrames 12s ⇒ 抓包「同刻不同内容」+ 丢音静音)。
   *  回退开关 `MF_BRIDGE_SYNC_GROUP_TIMELINE=0` ⇒ 恢复旧行为(补偿进投递戳)。 */
  private bridgeDeliveryShiftUs(deviceId: string): bigint {
    // [2026-11-25 12:02 恢复] sync 组时间线开启时投递戳全组一致（0n），成员补偿
    // 只在该设备的桥会话锚点上生效（control.ts bridgePrepare.anchorShiftUs）。
    return bridgeSyncGroupTimelineEnabled() ? 0n : this.bridgeAnchorShiftUs(deviceId);
  }

  constructor(name: string, server: SendspinServer) {
    this.name = name;
    this.server = server;
  }
  /** 把设备的**持久音量**播种进本组(只做一次)。
   *
   *  语义:组音量 = 用户最后一次在 UI 上设的值(slider 落 `sendspin_device_state`),
   *  而不是组内对象的出厂缺省。播种后就标记 `volumeSeeded`,重连不再覆盖 ——
   *  否则「用户把音量调到 38 → 设备重启 → 重连把 38 冲成出厂缺省」会变成常态。
   *  读不到(从未设过)则什么都不做,本组停在出厂缺省(安全侧的小音量)。 */
  private seedVolumeFromDevice(c: SendspinConnection): void {
    if (this.volumeSeeded) return;
    const st = getDeviceVolumeState(c.clientId ?? "");
    if (!st) return;
    const v = Math.min(100, Math.max(0, Math.round(st.volume)));
    if (v === this.volume) { this.volumeSeeded = true; return; }
    this.volume = v;
    this.volumeSeeded = true;
  }
  /**
   * 成员加入(MA 对齐,2026-11-25 审计采纳):**只动新成员** —— 音量播种/对齐、
   * 静态延迟都是 per-member 下发,绝不触碰存量成员的锚点/游标/会话。
   *
   * 对标 MA:providers/sendspin/playback.py:413-443 `add_member` —— 只加
   * pending channel + 启动 join-catchup(历史回放追上实时尾才晋升进实时管线),
   * **存量成员时间线一字不动**。
   *
   * 2026-11-25 复核事实纠正:00:52 的 HiVi skip 14.5s / delta −11.8s **不是
   * 入组造成的** —— 日志钉死 16:02:12(UTC)SENDSPIN 回组时存量桥设备什么都没收
   * 到(无 BOUNDARY/anchor 重发/generation bump);真根因是泵背压 30s 顶格 +
   * 慢设备积压的慢性失同步(16:00:55 起两台就在 13~28s 跳段,先于入组)。
   * 子进程内入组路径已逐一排除,与本结论一致(本函数只动新成员;playCore/
   * playGroupCore 仅由主进程 play 指令触发;rebuildBridgeRoutes 仅由 PUT /delays
   * 触发;setMemberDelay 无自动重算调用方)。
   * 本注释是**行为契约**:任何让「入组触碰存量成员时间线」的改动都违背 MA 语义,
   * 必须先在 commit message 论证。
   */
  add(c: SendspinConnection): void {
    // 控制端回来了(或成员重连入组):撤销「只剩桥在播」的终态回收。
    this.cancelBridgeLonelyCleanup();
    this.members.add(c);
    // 入组即对齐(MA `PlayerGroupRole` 的组音量分配语义):**组音量是权威标度**,成员
    // 一进组就得跟上,否则同一份 PCM 下「老成员停在旧值、新成员停在设备默认 100」——
    // 听感上表现为新加入的那台明显更响。设备宣告了 volume/mute ⇒ 立刻下发命令;
    // 未宣告 ⇒ `syncVolumeTo` 内部 no-op,音量仍走共享编码增益(全组天然一致)。
    // 放在 `add()` 而非各调用点:入组入口有 playCore/playGroupCore/announce/重绑四处,
    // 漏掉任何一处都会重现上面的不一致。
    //
    // ⚠️ 进来之后**先播种再对齐**,顺序不能反:
    //    sendspin 有两套组对象 —— `srv.group(<设备名>)`(用户 slider 写它的 volume 并
    //    落 `sendspin_device_state`)与 `srv.group('ug:<用户组>')`(设备上线自动回组的那
    //    个,出厂音量缺省)。重连走的是后者,若它停在缺省值就会把满音量刷给刚起回来的
    //    设备(= 2026-10-05「重启后突然非常大声」)。所以本组还没被播种过时,先把
    //    设备持久音量(`sendspin_device_state`,即用户上次真正设的值)灌进来再对齐;
    //    `volumeSeeded` 保证只播种一次,用户之后显式调的值不会被重连冲掉。
    this.seedVolumeFromDevice(c);
    try { this.syncVolumeTo(c); } catch { /* 下发失败不该让入组失败 */ }
    // 静态延迟同机对齐:设备宣告了才发,未宣告 no-op(见 syncStaticDelayTo)。
    try { this.syncStaticDelayTo(c); } catch { /* 下发失败不该让入组失败 */ }
  }
  remove(c: SendspinConnection): void {
    this.members.delete(c);
  }
  get empty(): boolean {
    return this.members.size === 0;
  }
  /** 该成员是否把音量/静音**交给设备输出级**(MA 语义,见 `SendspinConnection.sendPlayerCommand`)。
   *
   *  要求设备在 `client/hello` 里**同时**宣告 `volume` 与 `mute`:
   *  只宣告 volume 时静音无法可靠表达(要么恒发 `volume=0`、把设备自己的音量旋钮拧到 0,
   *  要么静音无效),而那正是我们要避开的一类"看起来生效、实际打架"的实现。
   *  不满足 ⇒ 回退**编码增益**路径(改动前行为,绝不回归)。
   *  `supportsCommand` 走可选调用:最小桩(单测)只有 `{clientId, codec}`。 */
  /** 音量/静音是否**直通设备输出级**(MA 语义,见 SendspinConnection.sendPlayerCommand)。
   *
   *  ⚠️ 4.0.87 起**恒 true**:不管什么设备(宣告不宣告 `volume`/`mute` 都一样),
   *  音量一律以 `server/command` 直接作用到设备输出级;服务端**不再自己持有一份
   *  音量** —— 既不烘进 PCM 的「编码增益」(那才是「服务端音量」),也不与设备自身
   *  硬件音量相乘(两边其实是同一个物理旋钮的两次表达,相乘只会互相打架)。
   *
   *  4.0.86 及以前按设备宣告判定,未宣告 volume/mute 的设备回退走编码增益;
   *  那条分支已删 ——「服务端音量」正是 2026-10-05「设备重启后突然非常大声」
   *  (重连把组音量刷成 100)同一家族的根子。接管成本:若某 sendspin 固件
   *  完全不吃 `server/command volume/mute`,该设备音量将失去作用面(原来靠烘 PCM 兜底)。 */
  offloadsVolume(_c: SendspinConnection): boolean {
    return true;
  }

  /** 该成员的**编码增益**(烘进 PCM 的那份,0-100)。
   *
   *  - 设备能收音量命令 → 恒 **100 = unity**:音量由设备输出级实时施加(MA 从不把
   *    音量写进采样)。这也是「改了音量要等 30s 缓冲播完才生效」的根治点;
   *  - (4.0.87 已无此分支:不再有「按设备能力回退烘 PCM」的老固件兜底)。
   *
   *  ⚠️ 与 `c.volume` 的关系:那是**每连接 trim**(恒 100,只有 TTS 播报临时改),
   *  4.0.87 起设备音量 `deviceVolume` 原样返回组音量(见下),与 `appliedGain`
   *  不再有「相乘」的两份增益 —— 两边都恒 unity,响度 100% 落在设备输出级。 */
  appliedGain(_c: SendspinConnection): number {
    // 恒 unity:采样永远是满幅,**响度 100% 由设备输出级负责**(见 offloadsVolume)。
    // 没有任何「按设备能力回退烘 PCM」的分支 —— 4.0.87 起**一律直控设备音量**,
    // 服务端不再持有独立音量,群组和独立播放器同口径。
    return 100;
  }

  /** 该成员的**设备音量**(0-100,**不含静音**):组音量**原样直通**(恒 unity),
   *  老实现 `conn.trim × 组音量 / 100` 的乘算已由 4.0.87 去掉。
   *  静音走独立的 `server/command` mute(设备静音不改音量值,取消后音量原样回来)。 */
  /** 该成员的**设备音量**(0-100):组音量**原样直通**,绝不乘算。
   *  与 `appliedGain` 同源(采样满幅)—— 响度全由这条命令作用到设备输出级。
   *  旧实现是 `conn.trim × 组音量 / 100`:`trim` 恒 100、只在 TTS 播报期间临时改,
   *  与组音量相乘正是「两个音量相乘」的来源,4.0.87 去掉;播报音量改走
   *  `setVolumeCore`(仍把组音量写回权威值)。 */
  deviceVolume(_c: SendspinConnection): number {
    return Math.min(100, Math.max(0, Math.round(this.volume)));
  }

  /** 把当前组音量/静音**下发给该成员**(幂等:可重复调用)。
   *
   *  返回是否真的发了命令(4.0.87 无兜底:恒走设备命令,不再回退编码增益)。
   *  调用时机见 `SendspinServer.syncVolume` —— 凡"设备需要知道当前音量"的时刻。
   *
   *  顺序:先 volume 再 mute。"静音期间改音量"两序皆安全;而"取消静音"这一拍,
   *  先给音量再解静音 ⇒ 设备解静音时音量已是新值,不会闪一下旧音量。 */
  syncVolumeTo(c: SendspinConnection): boolean {
    if (!this.offloadsVolume(c)) return false;
    const vol = this.deviceVolume(c);
    const muted = !!(this.muted || c.muted);
    // 顺序即语义:见上。两条命令都不带任何音频,和 30s 缓冲无关。
    const a = c.sendPlayerCommand({ command: "volume", volume: vol });
    const b = c.sendPlayerCommand({ command: "mute", mute: muted });
    return a && b;
  }

  /** 把当前静态输出延迟下发给该成员(幂等,可重复调用)。
   *  未宣告 `set_static_delay` 的设备在 `sendStaticDelay` 内 no-op,
   *  行为与引入该能力前完全一致 —— 不会凭空多出下行帧。 */
  syncStaticDelayTo(c: SendspinConnection): boolean {
    return c.sendStaticDelay(this.staticDelayMs);
  }
  /** 编码组键:同一份 PCM 经同一 codec、同一增益编出的字节**逐字节相同**,
   *  与是哪个客户端无关 —— 故同键成员共享一个编码器(见 pushFrame)。 */
  private encoderKey(codec: SendspinCodec, gain: number): string {
    return `${codec}:${gain}`;
  }
  /** [C04 后续] 该桥消费的 PCM 载体(规格缺省 = s16le)。 */
  private bridgePcmFormatOf(deviceId: string): BridgePcmFormat {
    const spec = (this.bridgeSpecs ?? []).find((s) => s.deviceId === deviceId);
    return spec?.pcmFormat === "s24le" ? "s24le" : "s16le";
  }
  /** 组内是否有任何桥需要 24bit ring。 */
  private bridgeNeedsPcm24(): boolean {
    return (this.bridgeSpecs ?? []).some((s) => s.pcmFormat === "s24le");
  }
  /** [C04 后续] 该桥对应的 PCM ring 键(pcm = s16le / pcm24 = s24le)。 */
  private bridgeRingKeyOf(deviceId: string): string {
    return this.encoderKey(this.bridgePcmFormatOf(deviceId) === "s24le" ? "pcm24" : "pcm", 100);
  }
  /** 桥消费的最大每帧字节(有 24bit 桥 ⇒ 8B,否则 4B);码率口径用。 */
  private bridgeMaxFrameBytes(): number {
    return bridgePcmFrameBytes(this.bridgeNeedsPcm24() ? "s24le" : "s16le");
  }
  /** 取(必要时创建)某个编码组的编码器。 */
  encoderForGroup(codec: SendspinCodec, gain: number): ChunkEncoder {
    const key = this.encoderKey(codec, gain);
    let e = this.encoders.get(key);
    if (e && e.isHealthy?.() === false) {
      // 自愈失败进退避的死实例(如 asm 堆楔死):换新,否则该组后续每首都被退避放空。
      try { e.close(); } catch { /* ignore */ }
      e = undefined;
    }
    if (!e) {
      e = createChunkEncoder(codec);
      this.encoders.set(key, e);
    }
    return e;
  }
  /** 该连接所属编码组的编码器(播报尾帧 flush 等旧调用点用)。
   *  ⚠️ `appliedGain` 走**可选调用**:单测里的最小桩只给 `{clientId, codec}`
   *  (见 reclaim.test.ts),直接调会抛 —— 与 streamEngine 对最小 stub group 的
   *  可选调用是同一约定。缺省增益 100 = 不改音量。 */
  encoderFor(c: SendspinConnection): ChunkEncoder {
    return this.encoderForGroup(c.codec, c.appliedGain?.() ?? 100);
  }
  /** 该连接所属编码组已产出的真实首段 STREAMINFO(未产出则 undefined)。
   *  供 stream/start 用真实值,避免手工合成 header 与实流漂移。
   *  ⚠️ 只读不建:此处若创建编码器会白白多起一个实例(且未喂料时 header 必为 undefined)。 */
  realFlacHeaderB64(c: SendspinConnection): string | undefined {
    return this.encoders.get(this.encoderKey(c.codec, c.appliedGain()))?.getCodecHeaderB64?.() ?? undefined;
  }
  /** 本组当前公共 send_ahead(微秒)。与帧头里填的值**同源** —— 时间线锚点
   *  必须用同一个量(MA `push_stream.py:1313`),否则 `delta=(ts-send_ahead)-now`
   *  不为 0,设备会立刻判「已过期」→ underrun。 */
  commonSendAheadUs(): number {
    if (this.frozenSendAheadUs > 0) return this.frozenSendAheadUs;
    const live = computeCommonSendAhead([...this.members].map((m) => sendAheadInputOf(m)));
    // 纯桥组起播(无直连成员)不冻结;首个成员出现即冻结,曲中增删不再改可听轴。
    if (this.members.size > 0 && live > 0) this.frozenSendAheadUs = live;
    return live;
  }

  // ---- 缓冲档位 × 设备容量匹配(见 PREFILL_BUFFER_MAX_MS 注释与
  //      SendspinConnection.bufferCapacityBytes) ----

  /** 本首歌累计已推送的**压缩字节数 / 样本数**(单成员口径,用于实测码率)。
   *  只在 pushFrame 里累加;起播时由 resetPushMeter 清零。 */
  private pushedBytes = 0;
  private pushedSamples = 0;

  /** 每个**编码组**(键 = `codec:gain`)累计已交付的样本数(单声道口径)。
   *  时间线推进取它的**上包络增量**,而不是「每批各成员产出取 max」——详见 pushFrame。 */
  private deliveredByGroup = new Map<string, number>();
  /** 上包络(单调不减):成员/编码组增删(含播中加入)时时间线永不倒退、不停滞。 */
  private deliveredPeak = 0;

  /** 曲目内**冻结的公共 send_ahead**(µs)。
   *
   *  投递戳按 `ts' = ts − commonSendAheadUs()` 映射到可听轴。若该值在曲中随成员
   *  增删实时重算:控制端被摘牌 ⇒ `members` 清空 ⇒ `computeCommonSendAhead([])` 回退
   *  `DEFAULT_MIN_BUFFER_MS`(800ms),而原成员报的是 500ms ⇒ 整条可听轴瞬间回溯
   *  300ms ⇒ 桥按对齐器裁掉等长内容(240 实测 13,230 帧 = 300.0ms,2026-11-03;
   *  因桥内还压着 7.5s 内容,7.7s 后才暴露)。
   *  故本曲内保持首锚值,仅 `resetPushMeter()`(换歌/重建流)重取。 */
  private frozenSendAheadUs = 0;

  /** 设备容量钳制的预填充时长(最近一次直连成员在场时的值)。
   *
   *  直连成员全部离线(纯桥窗口)时 `deviceCapacityBytes()` = 0,旧行为回退
   *  `PREFILL_BUFFER_MAX_MS`(30s)且字节闸失效 ⇒ `wantFill` 一次性突发把内容前沿
   *  顶前 4.4s(240 实测 10.57→14.94s,2026-11-03)。纯桥期沿用上次容量值即可。 */
  private lastCapacityPrefillMs = 0;

  /** **尚未播到**的音频缓存(late-join 回填用),键 = 编码组(`codec:gain`)。
   *
   *  为什么按编码组而不是按成员:同组字节**逐字节相同**(见 pushFrame ①),
   *  所以一份缓存就能给该组任意新成员复用 —— 与 aiosendspin 的
   *  `_role_chunk_cache`(按 TransformKey 缓存已编码 chunk)同构。
   *
   *  逐出规则对齐 aiosendspin `_prune_role_chunk_cache`:丢掉
   *  `ts + duration <= now - KEEP_PAST` 的条目,即只留「未来还没播的」加 1s 尾巴。 */
  private recentByGroup = new Map<
    string,
    Array<{ tsUs: bigint; durUs: number; data: Uint8Array; ep?: number }>
  >();

  /** P3(2026-11-02):下一次 pushLoop 起播**不得**清 ring 的一次性标志。
   *  自然换歌接续 / S1 预取交接时,ring 里旧曲尚未投出的尾帧与新曲预取帧属于
   *  **同一条跨曲投递时间线**。`close({ keepBridgeDelivery: true })` 置位,
   *  `resetPushMeter()` 消费一次(见两处注释);其余场景保持「起播即清」旧语义。 */
  private keepRingForNextPush = false;

  /** 起播/重建流时清零计量窗口(上一首的码率、上一段流的交付累积对新流都无参考价值)。 */
  resetPushMeter(): void {
    this.pushedBytes = 0;
    this.pushedSamples = 0;
    this.deliveredByGroup.clear();
    this.deliveredPeak = 0;
    // ★ 4.11.5:换歌/重建流时重取可听轴基准(曲中增删成员不再改,见 frozenSendAheadUs)。
    this.frozenSendAheadUs = computeCommonSendAhead([...this.members].map((m) => sendAheadInputOf(m)));
    // ★ P3(2026-11-02):接续/预取交接保留 ring —— 否则这里会把 close() 刚保留的
    //   旧曲尾(以及 S1 预取帧)清空,桥侧在边界后 3~10s 拿不到内容 ⇒ 补静音/跳段
    //   (真机实测 pad-insert 3235ms、skip 10607ms)。其余场景仍照旧清空:
    //   上一首的字节对新流毫无用处,留着只会让新成员被回填进**已经播完**的音频。
    if (this.keepRingForNextPush) this.keepRingForNextPush = false;
    else this.recentByGroup.clear();
  }

  /** 是否已有**实测**码率(否则 encodedBytesPerSec 走名义回落)。
   *  供日志判据用:首帧时必然还没样本,此时打出来的秒数偏保守,会误导排障。 */
  hasMeasuredRate(): boolean {
    return this.pushedSamples > 0 && this.pushedBytes > 0;
  }

  /** 实测「压缩字节/秒」。样本数 → 秒;无样本时按 codec 名义值回落。
   *  ⚠️ 桥接组(§6.2):桥恒按 PCM 口径消费 192000B/s(48k/s16le/2ch,重采样前),
   *  FLAC 实测/名义值会**低估**桥的吞吐 → 有桥时取 max(实测, PCM 名义值);
   *  无实测且桥在场时直接按 PCM 名义值。 */
  encodedBytesPerSec(): number {
    if (this.pushedSamples > 0 && this.pushedBytes > 0) {
      const secs = this.pushedSamples / SAMPLE_RATE;
      if (secs > 0) {
        const measured = this.pushedBytes / secs;
        if (this.bridges.size > 0) return Math.max(measured, SAMPLE_RATE * this.bridgeMaxFrameBytes());
        return measured;
      }
    }
    // 名义值(实测出来前只用一两帧,影响可忽略):
    //   PCM 48k/16/2 = 192000 B/s(hires 384000);FLAC 取 0.7 × PCM(偏保守 → 钳制更紧,更安全)。
    const codec = [...this.members][0]?.codec ?? "pcm";
    if (this.bridges.size > 0) return SAMPLE_RATE * this.bridgeMaxFrameBytes();
    return codec === "pcm" ? SAMPLE_RATE * 2 * 2 : SAMPLE_RATE * 2 * 2 * 0.7;
  }

  /** 容量钳制专用的码率：取**容量最小**那台设备（与 `deviceCapacityBytes` 同口径）
   *  实际编码码率，而不是「组里有桥就按 PCM」。
   *
   *  背景：组里混了 AirPlay 桥时 `encodedBytesPerSec()` 会强制返回 PCM
   *  192000B/s（桥按 s16le 消费），但 ESP32 直连成员收的是 FLAC，真实码率
   *  只有 ~106KB/s。用 PCM 口径算容量会把水位**低估近一倍**（1.73MB 算成
   *  5.4s，实际装得下 ~9.8s）。设备环形缓冲的**硬约束**仍是字节闸
   *  `prefillByteBudget` / `bufferedCompressedBytes`（真实压缩字节），
   *  所以这里按实际编码码率放宽时长口径不会把设备打爆。 */
  private capacityRateBytesPerSec(): number {
    let minCap = 0;
    let limitCodec: string | null = null;
    for (const m of this.members) {
      const b = m.bufferCapacityBytes;
      if (b > 0 && (minCap === 0 || b < minCap)) {
        minCap = b;
        limitCodec = m.codec ?? null;
      }
    }
    if (!limitCodec) return this.encodedBytesPerSec();
    if (limitCodec === "pcm") return SAMPLE_RATE * 2 * 2;
    // FLAC（或其它压缩编码）：用实测压缩码率；异常（≈PCM 量级）时回落名义 0.7×PCM。
    if (this.pushedSamples > 0 && this.pushedBytes > 0) {
      const secs = this.pushedSamples / SAMPLE_RATE;
      if (secs > 0) {
        const measured = this.pushedBytes / secs;
        if (measured < SAMPLE_RATE * 2 * 2 * 0.95) return measured;
      }
    }
    return SAMPLE_RATE * 2 * 2 * 0.7;
  }

  /** 组级开环健康聚合(供 /v1/sendspin/clients 与日志消费)。
   *  任一位成员 stalled ⇒ stalled;否则有成员堆积偏高 ⇒ degraded;其余 ok。 */
  health(): "ok" | "degraded" | "stalled" {
    let degraded = false;
    for (const m of this.members) {
      if (m.sinkHealth === "stalled") return "stalled";
      if (m.sinkHealth === "ok" && m.lastBufferedAmount > m.sendPauseExitBytes()) degraded = true;
    }
    return degraded ? "degraded" : "ok";
  }

  /** 对一位卡死的成员做**分级自愈** L0 → L1 → L2,全程**不改播放状态**
   *  (不 pause、不报 stopped、不踢出群组)。
   *
   *  设备侧根因见 SINK_* 常量注释:`pending_start_` 一旦锁死,重发 `stream/start`
   *  会被去重吞掉、`stream/clear` 又不触发 STREAM_END ⇒ 协议内软手段均无效,
   *  只剩 `stream/end`(唯一能让设备回 IDLE 的消息)与硬重启两条。 */
  escalateSinkRecovery(c: SendspinConnection): void {
    const now = Date.now();
    if (now - c.sinkLastRecoveryAt < SINK_RECOVERY_COOLDOWN_MS) return;
    // L0 的告警不受「组内是否只有一位卡住」约束;再往上必须过这道闸。
    if (c.sinkRecoveryLevel > 0 && !this.sinkEscalationAllowed()) return;
    c.sinkLastRecoveryAt = now;
    const level = c.sinkRecoveryLevel;
    c.sinkRecoveryLevel += 1;
    const who = c.clientId ?? "?";
    const g = this.name;

    if (level === 0) {
      // L0:只告警,不动流。
      this.server.log(
        "warn",
        `sendspin sink 疑似停摆(设备未取数): client=${who} group=${g} ` +
          `buffered=${c.lastBufferedAmount}B stalled=${c.sinkStalledSinceMs} ` +
          `ws=${this.wsStateOf(c)}(开环检测:3 窗 ${SINK_STALL_WINDOWS}×${HEARTBEAT_INTERVAL_MS}ms 峰值 > ${c.sendPauseEnterBytes()}B)`,
      );
      return;
    }
    if (level === 1) {
      // L1 探针:stream/end 是设备侧唯一能回 IDLE 的消息。
      // ⚠️ 只发流级收尾,**不发 group/update(stopped)** —— 真机会把 stopped 镜像成
      //    组播放器 IDLE,把「无声」伪装成「正常停止」,反而毁掉诊断窗口
      //    (见 finishPlayback / clearPlayback 注释)。
      c.sendJson("stream/end", {});
      this.server.log("warn", `sendspin sink 自愈 L1: 发 stream/end 探针 client=${who} group=${g}`);
      return;
    }
    // level >= 2 ⇒ 该动 L2(远程重启)了。
    // L2 默认开(sinkAutoRestart 缺省即 true),但下发**前**必须先过下面两道闸 ——
    // 设备侧已自带「Fail 计数 → 本地 App.restart()」自愈,且本地重启是唯一能清
    // `pending_start_` 的手段;设备自己按过之后服务端再按一次就是叠加(按死)。
    // 想退回保守模式:把 sendspin-renderer 的 sink_auto_restart 设 false。
    if (!this.server.sinkAutoRestart) {
      c.sinkRecoveryLevel = 3; // 钉在「已到顶」,别每 60s 刷同一条
      this.server.log(
        "warn",
        `sendspin sink 自愈停在 L1: 自动重启默认关闭(sinkAutoRestart=false) client=${who} ` +
          `group=${g} stalled=${c.sinkStalledSinceMs} — 设备侧可手动按重启按钮,或把 ` +
          `sendspin-renderer 的 sink_auto_restart 打开`,
      );
      return;
    }
    // ---- L2 闸1:本 conn 已断 = 设备多半已经自己重启过了 ----
    // WS close → 心跳约 20s 摘牌;对着旧对象再按一次重启就是**叠加重启**
    // (刚起回来又被按死)。用 `=== false` 而非真值判定:握手前 / 测试替身不定义
    // ready 时按「还活着」放行,不影响正常路径(真断链时 readyState 必为 CLOSED)。
    if (c.ready === false) {
      c.sinkRecoveryLevel = 3;
      this.server.log(
        "warn",
        `sendspin sink 自愈 L2 跳过: client=${who} 连接已断(设备多半已自重启), ` +
          `等重连后重新评估 group=${g}`,
      );
      return;
    }
    // ---- L2 闸2:同 host 在 SINK_RESUME_COOLDOWN_MS 冷却窗内已下发过重启 ----
    // 设备重连产生的是**新 conn**,新对象上的 sinkRecoveryLevel / sinkLastRecoveryAt
    // 全是初值 ⇒ 冷却记在 conn 上会丢。必须落在 server 层(按 host 记)才跨 conn 生效。
    const restartHost = c.remoteHost || "";
    const lastSent = this.server.lastRestartSentAt.get(restartHost);
    if (lastSent !== undefined && now - lastSent < SINK_RESUME_COOLDOWN_MS) {
      c.sinkRecoveryLevel = 3;
      const left = Math.ceil((SINK_RESUME_COOLDOWN_MS - (now - lastSent)) / 1000);
      this.server.log(
        "warn",
        `sendspin sink 自愈 L2 跳过: 同 host=${restartHost} 还有 ${left}s 冷却窗(已下发过重启) ` +
          `client=${who} group=${g}`,
      );
      return;
    }
    // 协议内手段在 latch 锁死下均无判别力 ⇒ 只剩远程重启这一条路。
    this.server.lastRestartSentAt.set(restartHost, now); // 供闸2 跨 conn 判定
    void this.restartStalledMember(c);
    // 重启命令已下发:阶梯归零,并把动作冷却**往前推** SINK_RESUME_COOLDOWN_MS ——
    // 设备起回来之前绝不再按第二遍(否则每 5s 一轮重启,等于把机器按死)。
    c.sinkRecoveryLevel = 0;
    c.sinkLastRecoveryAt = now + SINK_RESUME_COOLDOWN_MS;
  }

  /** 「组内仍在 playing、且只有这一位卡住」才允许升到 L1 以上。
   *  全组一起卡(可能是服务端整体问题)时只允许 L0 告警,不折腾设备。 */
  private sinkEscalationAllowed(): boolean {
    if (this.paused || this.current === null) return false;
    let stalled = 0;
    for (const m of this.members) if (m.sinkHealth === "stalled") stalled += 1;
    return stalled === 1;
  }

  /** 经 ESPHome 原生 API(6053)远程重启一台卡死的设备。
   *  拿不到 button 实体 / 桥连不上都只记日志,**不抛、不连累推流循环**。 */
  private async restartStalledMember(c: SendspinConnection): Promise<void> {
    const host = c.remoteHost || "";
    const who = c.clientId ?? "?";
    const g = this.name;
    if (!host) {
      this.server.log(
        "warn",
        `sendspin sink 自愈 L2 跳过: 取不到设备 6053 host(未配 esphome psk?),无法远程重启 client=${who} group=${g}`,
      );
      return;
    }
    try {
      const r = esphomeBridge.restartDevice(host);
      this.server.log(
        r.ok ? "warn" : "error",
        `sendspin sink 自愈 L2: ${r.ok
          ? "重启命令已下发,设备约 3~5s 后重启"
          : `重启失败(${r.code})`} ` +
          `client=${who} host=${host} group=${g}`,
      );
    } catch (e: any) {
      this.server.log("error", `sendspin sink 自愈 L2 异常: client=${who} group=${g}: ${e?.message || e}`);
    }
  }

  private wsStateOf(c: SendspinConnection): string {
    return String((c as any)?.ws?.readyState ?? "?");
  }

  /** 全员宣告的缓冲容量取**最小值**(0 视为未宣告,忽略);全都没宣告 → 0。 */
  deviceCapacityBytes(): number {
    let min = 0;
    for (const m of this.members) {
      const b = m.bufferCapacityBytes;
      if (b > 0 && (min === 0 || b < min)) min = b;
    }
    return min;
  }

  /** 预填充水位的**设备容量上界**(毫秒)。
   *
   *  两个独立约束取小(对照 aiosendspin `BufferTracker`:`capacity_bytes` +
   *  `max_duration_us`,二者是「独立的」两把尺):
   *    ① 时长:`PREFILL_BUFFER_MAX_MS`(30s,= aiosendspin
   *       `PlayerPersistentState.max_duration_us` 默认 30_000_000);
   *    ② 字节:`deviceCapacityBytes × DEVICE_BUFFER_HEADROOM_RATIO ÷ 实测码率`。
   *
   *  设备未宣告容量时返回 ①(行为与加入本逻辑前**完全一致**)。
   *  真机 1.6MB + FLAC 实测下 ② ≈ 9.1 秒 —— 选 15/20/25/30s 档会被钳到 ②,
   *  这不是「档位失效」:超过设备环形缓冲的部分根本放不下,推过去只会
   *  被设备逐帧拒收(`Failed to send audio chunk`)并抽干缓冲 → 插静音卡顿。
   *  要更深的水位请调大设备侧 `buffer_size`。 */
  capacityLimitedPrefillMs(): number {
    const cap = this.deviceCapacityBytes();
    if (cap <= 0) {
      // 纯桥期(直连成员全离线)沿用上次容量钳制,避免回退 30s 触发 4.4s 突发预填充。
      if (this.members.size === 0 && this.lastCapacityPrefillMs > 0) return this.lastCapacityPrefillMs;
      return PREFILL_BUFFER_MAX_MS;
    }
    const usable = cap * DEVICE_BUFFER_HEADROOM_RATIO;
    const byBytes = (usable / Math.max(1, this.capacityRateBytesPerSec())) * 1000;
    const ms = Math.max(PREFILL_BUFFER_MIN_MS, Math.min(PREFILL_BUFFER_MAX_MS, Math.floor(byBytes)));
    this.lastCapacityPrefillMs = ms;
    return ms;
  }

  /** 设备环形缓冲的**压缩字节预算**(扣除余量)。0 = 设备未宣告容量(不做字节闸)。
   *
   *  这是设备那条**硬上限**(spec:`buffer_capacity` is a hard per-player byte
   *  limit)的权威换算:`cap × DEVICE_BUFFER_HEADROOM_RATIO`。与
   *  `capacityLimitedPrefillMs`(时长口径)互补 —— 后者只能按「时长 × 平均码率」
   *  估算字节,遇到 FLAC 瞬时码率起伏(坑 B12)就会算歪;本函数给出**真实字节**
   *  口径的上限,由调用方与 `bufferedCompressedBytes()` 比较后闭环。 */
  prefillByteBudget(): number {
    const cap = this.deviceCapacityBytes();
    if (cap <= 0) return 0;
    return Math.floor(cap * DEVICE_BUFFER_HEADROOM_RATIO);
  }

  /** 设备环形缓冲里**真实占用的压缩字节数**(尚未播到的部分)。
   *
   *  ## 为什么不能用「时长 × 平均码率」估计
   *  `capacityLimitedPrefillMs` 走的正是那条估计式,而设备侧(aiosendspin
   *  `BufferTracker(capacity_bytes=...)` / ESPHome ring buffer)累计的是
   *  **每个 chunk 的真实压缩字节数**。二者只在「窗口瞬时码率 == 整首平均码率」
   *  时才相等;FLAC 瞬时码率随内容起伏(坑 B12),窗口越深越容易撞上比平均码率
   *  更密的段落 ⇒ 真实占用 > 估计值,深档位(30s)下把 0.6 余量吃穿 → 设备拒收
   *  (`Failed to send audio chunk`) + 失步(`SYNC LOST`)。协议头/一帧过冲是固定
   *  量,长窗口反而更安全 —— 真正的放大器就是这条**码率估计偏差**(见修复说明)。
   *
   *  ## 数据来源:late-join 缓存
   *  `recentByGroup` 逐帧记录了本组**真正发出去**的每个 chunk 的
   *  `tsUs / durUs / data`(见 pushFrame)。其中「尚未播完」(`ts + dur > now`)的
   *  条目字节数之和,就是设备此刻还排着的压缩音频字节数 —— 与设备 `BufferTracker`
   *  同口径,且**与码率估计无关**。取各编码组的**最大值**(同组字节逐字节相同,
   *  多组并存时以最满的一组为准,保守)。
   *
   *  转成 `bigint` 比较避免 ts 溢出;返回 number(字节量远小于 2^53)。 */
  /** 容量受限设备**实际接收的编码**（与 `deviceCapacityBytes` 同口径：取容量最小者）。
   *  混合组里直连成员收 FLAC、AirPlay 桥收 PCM，两套字节数差近 2 倍，字节闸与
   *  码率口径都必须按**这台设备**的编码走，不能拿另一套的字节数去比。 */
  private capacityLimitCodec(): string | null {
    let minCap = 0;
    let codec: string | null = null;
    for (const m of this.members) {
      const b = m.bufferCapacityBytes;
      if (b > 0 && (minCap === 0 || b < minCap)) {
        minCap = b;
        codec = m.codec ?? null;
      }
    }
    return codec;
  }

  bufferedCompressedBytes(): number {
    const now = nowUs();
    let max = 0;
    const limitCodec = this.capacityLimitCodec();
    for (const [key, ring] of this.recentByGroup) {
      // 混合组里 PCM 组字节约为 FLAC 的 2 倍；必须只比**容量受限设备**收到的那套编码，
      // 否则 3.4MB 档会被 PCM 字节提前封顶（实测只能到 8.3s 而非 15s）。
      if (limitCodec && key.split(":")[0] !== limitCodec) continue;
      let sum = 0;
      for (const e of ring) {
        // 尚未播完:起点 + 时长 > now。含「正在播的这一块」(略偏保守,安全)。
        if (e.tsUs + BigInt(e.durUs) > now) sum += e.data.length;
      }
      if (sum > max) max = sum;
    }
    return max;
  }
  private scalePcm(pcm: Float32Array, gain: number): Float32Array {
    const g = gain / 100;
    if (g >= 1) return pcm;
    const out = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] * g;
    return out;
  }
  /** 推一批 PCM 给全部成员,返回**本批时间线推进量**(样本,单声道口径)。
   *
   *  ## 返回值 = 真正上网的音频量(时间线推进依据)
   *
   *  调用方按 `samples / SAMPLE_RATE` 前进游标(见 streamEngine.pushLoop 与
   *  playerCore 播报循环),所以这里必须是实测值,不能是估算。
   *
   *  ## ① 按 (codec, gain) 分组编码:同组只编一次
   *
   *  同一份 PCM + 同一 codec + 同一增益 ⇒ 编出的字节**逐字节相同**,与是哪个客户端
   *  无关。旧实现给每个成员各建编码器、各编一遍,代价有三:
   *    1. CPU × 成员数 —— libFLAC 是进程内同步(asm.js)编码,直接占用事件循环;
   *    2. 各编码器的**块相位**由创建时刻决定 ⇒ 彼此错开;
   *    3. 「时间线推进」按每批各成员产出取 max ⇒ 相位错开时把**并集**当本批推进。
   *  第 3 条正是 2026-09-24 真机「播放中把 Sendspin 播放器加入群组后整组一卡一卡」
   *  的根因(见下)。按组编码后,同组设备拿到完全相同的字节与时间戳序列。
   *
   *  ## ② 时间线用 max-of-**累计** 的上包络增量,而不是「每批取 max」
   *
   *  块编码器(libFLAC)攒满一块才吐一帧(4096 样本 ≈ 85ms),**某批零产出是正常的**。
   *  旧口径每批取 `max(各成员本批产出)`,两组相位错开时:
   *      批 k  : A 吐一帧(4096) / B 吐 0     → 记 4096
   *      批 k+1: A 吐 0        / B 吐一帧(4096) → 又记 4096
   *  两批共记 8192,而真正上网的音频只有 4096 ⇒ 时间线按 ~2× 推进(真机实测净
   *  1.44×,因帧长可变)。时间戳跑到墙钟前面 → 设备排程跟不上 → 反复
   *  `Lost sync` / 插静音,听感一卡一卡;且**只有当前这首坏、切歌即恢复**
   *  (新曲全员同时创建编码器 ⇒ 相位重新对齐,这正是该 bug 的指纹)。
   *
   *  改为每编码组维护**累计交付样本**,推进量 = `max(累计)` 的增量:相位错开相互
   *  抵消,长期严格等于真实上网的音频量。`deliveredPeak` 单调不减、且新编码组以
   *  当前峰值为基线登记,所以成员增删(含播中加入)都不会让时间线倒退或停滞。
   */
  /** 单个 Sendspin 成员的延迟补偿(µs;正数 = 更晚出声,**按成员**)。单测桩 server 无该方法 → 0。 */
  private sendspinDelayUsOf(clientId: string): bigint {
    return typeof this.server.groupDelayUs === "function" ? this.server.groupDelayUs(this.name, clientId) : 0n;
  }

  async pushFrame(tsUs: bigint, pcm: Float32Array): Promise<number> {
    return this.deliverChunks(tsUs, pcm);
  }

  /** [2026-11-30 v3 · MA 口径] 收尾:把块编码器内部**尚未吐出的末块**取出并交付。
   *
   *  背景:FLAC 块编码器要攒满一块(4096 样本 ≈85.33ms)才吐帧,曲末最后一块
   *  (< 一块)一直留在编码器里 —— 旧实现换曲时直接丢掉,设备于是固定落后
   *  「残块样本数」的时长(240 实测 42~83ms,Lost sync 偏移与之逐一吻合)。
   *
   *  这里让每组编码器 `flush()`(libFLAC finish 会把不足一块的尾样本按**真实样本数**
   *  写成合法末帧,时间线以 `frameSamples` 为准 —— 不补零,避免在换曲点白插 ≤85ms
   *  静音),并走与 `pushFrame` **完全相同**的 per-group 基线 / `deliveredByGroup` /
   *  `deliveredPeak` / ring / 桥投递 / 成员下发路径。绝不能让调用方直接 `sendAudio`:
   *  绕过组内基线会把时间线顶前(上一版实测 199.9ms + 56ms 双跳)。
   *
   *  返回:本组末块实际交付样本数(上包络增量,通常 = 残块样本数)。
   *  调用方(pushLoop)据此推进 `cursorUs`,使下一曲锚点落在尾块**结束**处。
   *
   * ## 返回值是「上包络增量」,不是「本组尾样本数」
   * 有桥时 `pcm:100` 虚拟组每批 1:1 交付,`deliveredPeak` 已等于 fed,于是本函数返回 0
   * —— 这**不代表尾块没发**:FLAC 组的尾帧仍按自身累计(`deliveredByGroup`)打戳并经
   * `sendAudio` 下发。无桥时返回残块样本数,泵按它推进游标。两种形态都不得改写成
   * 「返回单组样本数、泵再加一次」,否则会重复推进,把下一曲锚点推后一个残块。 */
  async flushTail(tsUs: bigint): Promise<number> {
    return this.deliverChunks(tsUs, null);
  }

  /** pushFrame / flushTail 的共同实现:`pcm === null` 表示 flush 模式(编码器吐末块)。
   *
   * ## Lost sync 收尾链路(2026-11-30,三层缺一不可)
   * - 编码器端:`encoding.ts::LibFlacEncoder.flush` 把残块按真实样本数写成短块帧;
   * - 组记账(本函数):尾块与普通帧走**同一套** per-group 基线/累计/ring/桥投递/成员下发,
   *   时间戳由 `deliveredByGroup.get(key) + jumpUs` 推出,因此尾块正好落在上一帧之后;
   * - 泵端:`streamEngine.ts` 在 EOF 调 `flushTail(cursorUs)`,按返回值推进游标与接续锚点。
   * flush 模式仍按成员重建编码组(否则成员全离线时拿不到尾块),但不触发「新内容到达」语义。 */
  private async deliverChunks(tsUs: bigint, pcm: Float32Array | null): Promise<number> {
    // [C 2026-11-03] 真内容到达 = 空窗结束(下一首首帧已由 streamEngine 锚在静音尾之后)。
    // flush 模式不是「新内容到达」,不触发该语义(否则会在 EOF 时误关空窗跟踪)。
    if (pcm) this.endBridgeAutoTrackGap("content");
    // ---- 分组:同 (codec, gain) 的成员共享一次编码 ----
    const groups = new Map<
      string,
      { codec: SendspinCodec; gain: number; members: SendspinConnection[] }
    >();
    for (const c of this.members) {
      const gain = c.appliedGain();
      const key = this.encoderKey(c.codec, gain);
      let g = groups.get(key);
      if (!g) {
        g = { codec: c.codec, gain, members: [] };
        groups.set(key, g);
      }
      g.members.push(c);
    }
    // ★ BLK-01(桥接解耦,§2.1):桥成员不是 WS 成员,但 pcm:100 组的编码必须照常
    //   发生,否则「只有桥、没有真实 pcm 成员」时本函数返回 0 → 上游判零产出
    //   (STALL_GRACE → maxSilentDegrade 5s)→ 放弃本曲提前切歌。
    //   虚拟组 members=[] ⇒ 内层成员下发自然不执行,而编码/ring/sum 照常发生 ——
    //   「pcm:100 的编码与是否存在真实成员」完全解耦。
    if (this.bridges.size > 0) {
      const pcmKey = this.encoderKey("pcm", 100);
      if (!groups.has(pcmKey)) groups.set(pcmKey, { codec: "pcm", gain: 100, members: [] });
      // [C04 后续] 有 24bit 桥 ⇒ 同源再编一条 s24le ring(供桥按设备载体消费)。
      if (this.bridgeNeedsPcm24()) {
        const pcm24Key = this.encoderKey("pcm24", 100);
        if (!groups.has(pcm24Key)) groups.set(pcm24Key, { codec: "pcm24", gain: 100, members: [] });
      }
    }
    // 组键消失(成员离场/编解码切换)即清其累计交付 —— 键重现时按当前峰值重登记
    // (峰值基线语义),防止拿陈旧累计把时间戳打回过去。
    for (const k of this.deliveredByGroup.keys()) {
      if (!groups.has(k)) this.deliveredByGroup.delete(k);
    }

    // Sendspin 延迟补偿(v4.8.0 起**按成员**,µs,正数=更晚出声)。**只作用于「成员下发戳」**,
    // 绝不改 ring 里的 tsUs —— ring 是桥投递窗口/水位/late-join 回填的唯一时间基准,
    // 改它会把 AirPlay 侧与 late-join 一起带偏。逐成员在各自下发点取值(见下方 sendAudio),
    // 没设过的成员取 0(行为兼容)。

    const before = this.deliveredPeak;
    let peak = before;
    // 码率计量跟**本批推进最多**的组走(单成员口径,与旧实现同义):各组成交量本应
    // 相同,取 max 是为了避开「某组恰好缓冲未吐」时把样本数记小、码率算大。
    let meterSamples = 0;
    let meterBytes = 0;

    for (const [key, g] of groups) {
      const enc = this.encoderForGroup(g.codec, g.gain);
      let chunks: EncodedChunk[];
      try {
        // flush 模式:pcm === null ⇒ 取编码器内残留末块(libFLAC finish 写出真实尾帧;
        // opus flush 补零成整帧;pcm 无残留返回空)。正常喂料仍走 encode。
        chunks = pcm ? await enc.encode(this.scalePcm(pcm, g.gain)) : await enc.flush();
      } catch (e) {
        // 编码阶段异常带上下文再抛,便于上游区分「编码器坏了」与「连接断了」。
        throw new Error(
          `encode failed (codec=${g.codec} gain=${g.gain} members=${g.members.length}): ${(e as Error)?.message || e}`,
        );
      }
      // ★ 该组**首块音频已产出**时才给组内成员发 stream/start(见 flushAnnounceFor 注释):
      //   先宣告再等编码器吐货会在 FLAC 链路留出 ~85ms 空窗,设备据此刻丢弃该流
      //   → 播放中加入的新成员无声(2026-09-24 真机)。PCM 因首批即有产出不受影响。
      if (chunks.length > 0) {
        for (const c of g.members) this.flushAnnounceFor(c);
      }

      let sum = 0;
      let bytes = 0;
      // 组内时间戳基线 = 本组自身累计交付的内容位置 + 本批游标相对批前峰值的跳变
      // (常态 0;重锚批 = 锚点前跳量)。不能用共享游标 tsUs 直接打戳:游标 =
      // max(各组累计交付),桥在场时 BLK-01 的 pcm:100 虚拟组每 batch(25ms)交付、
      // flac 每 4096 样本(85.33ms)才交付,游标被 pcm 拉成连续步进 —— flac 帧若用
      // 它打戳,ts 间距在 75/100ms 间振荡(内容恒 85.33ms),设备每块跨 5ms 硬同步
      // 阈值,插静音/丢前缀 ≈7 次/秒(2026-10-26 真机:双机同步 Lost sync
      // 14.68/64.7/89.7ms 三元组风暴,桥在场即现、移出即愈)。各按自身交付位置
      // 打戳后 flac 间距恢复 == 内容时长(v4.6.76 语义),pcm 戳不变(本就等于
      // 自身累计 = 内容真实起点,桥投递窗/水位依据不受影响)。
      const peakBaseUs = BigInt(Math.round((before * 1_000_000) / SAMPLE_RATE));
      const jumpUs = tsUs - peakBaseUs;
      let ts =
        BigInt(Math.round(((this.deliveredByGroup.get(key) ?? before) * 1_000_000) / SAMPLE_RATE)) +
        jumpUs;
      // 切歌垫片(见 pendingTrackLeadUs):新代次开头的时间线前移,随内容推进逐帧消耗。
      // ⚠️ **已知既有行为(D2 保留,勿再"修")**:衰减量与游标推进等量相消 ⇒ 代次
      //    开头 0~Δ 这段内容的 ring ts **恒定**(= 内容起点 + Δ),Δ 之后才恢复 1:1
      //    递增。投递侧会把这段去重成 1 帧(= 每首开头丢 Δ)。真因与修法见上面
      //    「否决记录」——必须让窗口感知垫片(D1),不能靠常数垫片。
      if (this.pendingTrackLeadUs > 0n) ts += this.pendingTrackLeadUs;
      // [P0-补]泵时间线重基准偏移(见 bridgeTimelineOffsetUs 注释):重基准后为负,
      // 让后续新帧与平移后的环连续,消除「每约 15s 一次 0.5s 死窗」的周期性空洞。
      // 与 pendingTrackLeadUs 同点叠加 ⇒ 成员下发 / ring / 桥投递 ts 全链一致。
      if (this.bridgeTimelineOffsetUs !== 0n) ts += this.bridgeTimelineOffsetUs;
      // late-join 回填缓存:逐帧记下**本组真正发出去的 chunk** 及其真实起点时间戳。
      // 只有这里(唯一的下发点)能拿到「未来还没播的音频」,新成员加入时靠它补齐。
      const ring = this.ringFor(key);
      for (const ck of chunks) {
        const n = ck.frameSamples ?? 0;
        sum += n;
        const data = ck.data;
        // 空包必跳过:严格客户端收空包会判 Invalid data(2026-09-17 ESPHome 真机)。
        if (data && data.length > 0) {
          bytes += data.length;
          // 同一份字节分发给组内全部成员 —— 字节与时间戳序列完全一致。
          for (const c of g.members) {
            // 第三个参数是**内容轴** ts（未补偿）：投递闸要用它跟桥游标比较，
            // 用已补偿值会让 D 虚高 ⇒ 触发重发。
            c.sendAudio(ts + this.sendspinDelayUsOf(c.clientId ?? ""), data, ts);
          }
          if (n > 0) ring.push({ tsUs: ts, durUs: Math.round((n * 1_000_000) / SAMPLE_RATE), data, ep: this.bridgeContentEpoch });
          // 桥投递(§6.2):挂在 pcm:100 组的 chunk 循环体里 —— 桥按
          // s16le/48k/2ch 消费(与 PCM 编码器字面输出一致,即 MFAB AUDIO payload)。
          // 逐 chunk 用真实起点 ts(与成员下发同源),绝不复用组起始 ts。
          // 桥投递(§6.2,可听域窗口化):pushFrame **不再**逐 chunk 实时推桥。
          // 旧实现把 raw cursor 域 ts 直接推给桥 → commandedLead ≈ 预填充深度
          // (2026-10-23 实测恒 10.584s),桥队列被一次性灌到 8s 硬上限 → 重连风暴。
          // 现改为:帧已带内容代次戳入 ring(上一行),这里只保证每组 250ms 补投
          // 定时器在跑;真正投递由 bridgePushTick 按窗口 [now+FLOOR, now+HORIZON]
          // 统一完成,ts 转换 ts' = ts − commonSendAheadUs(桥 send_ahead=0 语义)。
          if (this.bridges.size > 0 && g.codec === "pcm" && g.gain === 100) this.ensureBridgePushTimer();
        }
        // 时间戳一律以**实测样本数**推进,见 EncodedChunk.frameSamples。
        //
        // ⚠️ 同一批里若有**多帧**(libFLAC 在某次喂料后恰好凑满 2 帧、或抖动后补吐),
        // 绝不能全用同一个 `tsUs` —— 第 2 帧的真实起点比第 1 帧晚
        // `frameSamples / SAMPLE_RATE` 秒。共用一个 ts 会让第 2 帧被判「已过期」
        // → 设备立即吐字节 → 缓冲空 → underrun。因此逐帧按 `ck.frameSamples` 推进。
        if (n > 0) {
          ts += BigInt(Math.round((n * 1_000_000) / SAMPLE_RATE));
          if (this.pendingTrackLeadUs > 0n) {
            const dur = BigInt(Math.round((n * 1_000_000) / SAMPLE_RATE));
            this.pendingTrackLeadUs = this.pendingTrackLeadUs > dur ? this.pendingTrackLeadUs - dur : 0n;
          }
        }
      }

      // 该组累计交付。新组以**当前峰值**为基线登记 —— 否则播中加入的新成员
      // (或新出现的 codec/gain 组合)会把 max 拉低,时间线倒着走。
      const cum = (this.deliveredByGroup.get(key) ?? before) + sum;
      this.deliveredByGroup.set(key, cum);
      if (cum > peak) peak = cum;

      if (sum > meterSamples) {
        meterSamples = sum;
        meterBytes = bytes;
      }
    }

    this.deliveredPeak = peak;
    if (meterSamples > 0) {
      this.pushedSamples += meterSamples;
      this.pushedBytes += meterBytes;
    }
    this.pruneRecent();
    return peak - before;
  }

  /** 取(必要时创建)某编码组的 late-join 缓存。 */
  private ringFor(key: string): Array<{ tsUs: bigint; durUs: number; data: Uint8Array; ep?: number }> {
    let r = this.recentByGroup.get(key);
    if (!r) {
      r = [];
      this.recentByGroup.set(key, r);
    }
    return r;
  }

  /** 逐出 late-join 缓存:① 已经播完(ts+dur ≤ now−KEEP_PAST)的;② 超出总时长上限的。
   *  对齐 aiosendspin `_prune_role_chunk_cache` —— 缓存只保留「尚未播到」的音频。 */
  private pruneRecent(): void {
    const cut = nowUs() - BigInt(LATE_JOIN_KEEP_PAST_US);
    for (const [key, ring] of this.recentByGroup) {
      while (ring.length > 0 && ring[0].tsUs + BigInt(ring[0].durUs) <= cut) ring.shift();
      let total = 0;
      for (let i = ring.length - 1; i >= 0; i--) {
        total += ring[i].durUs;
        if (total > LATE_JOIN_RING_MAX_US) {
          ring.splice(0, i + 1);
          break;
        }
      }
      if (ring.length === 0) this.recentByGroup.delete(key);
    }
  }

  /** late-join 回填:**播中加入**的成员立即补齐「它本该已经收到的音频」。
   *
   *  背景(2026-09-24 真机):组时间线游标领先墙钟一整个预填充水位(30s 档 ≈ 29s),
   *  新成员若只等未来帧,就要空等一个水位才出声 —— 这就是「加入新设备要很久才
   *  发出声音」。MA/aiosendspin 的解法是 `on_role_join` 回放缓存
   *  (`_send_cached_chunks_to_role` / `_start_catchup_encoding`):把**起点 ≥
   *  late-join 目标时刻**的缓存 chunk 立刻发给新角色,之后无缝接实时流。
   *
   *  这里做同一件事,只是字节已经在缓存里(同组字节逐字节相同,无需重新编码):
   *    ① 目标时刻 = `now + send_ahead + LATE_JOIN_MARGIN_US`
   *       —— 设备**按 `ts − send_ahead` 决定何时播**这一块,所以「不在过去」的
   *       充要条件是 `ts ≥ now + send_ahead`;加上余量后新成员约 0.1s 出声,且与
   *       老成员播的是**同一份时间戳**,天然对齐(不像起播锚点可以随便定提前量:
   *       起播时没有别人在对齐,late-join 必须贴住既有时间轴);
   *    ② 跳过起点早于目标时刻的 chunk(对齐 MA:「straddling 的整块跳过」);
   *    ③ 只回填设备装得下的量(容量钳制),避免一进来就把设备灌满被逐帧拒收;
   *    ④ 宣告必须在音频之前(`stream/start` 先到,否则设备在空等中丢弃该流)。
   *
   *  返回回填的 chunk 数(0 = 无可回填,调用方按原路径等未来帧即可)。 */
  seedLateJoin(c: SendspinConnection): number {
    // 设备明确报 available:false 时不回填 —— 音频要跟在 stream/start 之后。
    if (!c.clientWantsStream()) return 0;
    const ring = this.recentByGroup.get(this.encoderKey(c.codec, c.appliedGain()));
    if (!ring || ring.length === 0) return 0;

    // 帧头不带 send_ahead(见 sendAudio 注释),设备用的是它自己的(未协商时默认
    // 800ms)。组公共值就是我们对它的最佳估计,与锚点用的是同一个量。
    // [R5 2026-11-29] 目标 = now + max(send_ahead, LATE_JOINER_MIN_LEAD) + 一档传输余量:
    //   near-now(不跟随组预填充尾),回填量再按容量/字节双闸裁剪;余量只买首帧
    //   到达后不被设备判 late 的保险(≈0.1s,不影响与老成员的同步 —— 老成员在
    //   同一墙钟到达该 ts 时播的正是同一块)。
    const sendAheadUs = Math.max(this.commonSendAheadUs(), LATE_JOIN_MARGIN_US);
    const target = nowUs() + BigInt(sendAheadUs + LATE_JOIN_MARGIN_US);
    let startIdx = -1;
    for (let i = 0; i < ring.length; i++) {
      if (ring[i].tsUs >= target) { startIdx = i; break; }
    }
    // 缓存里全是「已经播到/播过」的音频(例如刚起播、水位还没立起来)→ 无可回填。
    if (startIdx < 0) return 0;

    const capUs = Math.max(0, this.capacityLimitedPrefillMs()) * 1000;
    // ★ 字节闸:回填同样按**真实压缩字节**封顶(与 pushLoop 的预填充闸同源)。
    //   只按 `capUs`(时长 × 平均码率估的秒数)封顶,遇到比平均码率更密的段落
    //   会把新成员一次性灌爆 → 逐帧拒收(与起播水位溢出同一根因,见
    //   `bufferedCompressedBytes` 注释)。0 = 设备未宣告容量 → 不做字节闸。
    const byteBudget = this.prefillByteBudget();
    const items: Array<{ tsUs: bigint; data: Uint8Array }> = [];
    let accUs = 0;
    let accBytes = 0;
    for (let i = startIdx; i < ring.length; i++) {
      if (accUs >= capUs) break;
      if (byteBudget > 0 && accBytes + ring[i].data.length > byteBudget) break;
      accUs += ring[i].durUs;
      accBytes += ring[i].data.length;
      items.push({ tsUs: ring[i].tsUs, data: ring[i].data });
    }
    if (items.length === 0) return 0;

    // ★ 先宣告、后音频(见 flushAnnounceFor:先给货后宣告会留空窗,设备丢弃该流)。
    if (!this.pendingAnnounces.includes(c)) this.pendingAnnounces.push(c);
    this.flushAnnounceFor(c);
    // 与 pushFrame 同一偏移(按成员):否则 late-join 的新成员会比老成员早/晚补偿量,
    // 进场瞬间听出一个跳变(ring 内仍是时间线域戳,故此处补)。
    const dspDelayUs = this.sendspinDelayUsOf(c.clientId ?? "");
    for (const it of items) c.sendAudio(it.tsUs + dspDelayUs, it.data, it.tsUs);
    this.server.log(
      "info",
      `sendspin late-join 回填: client=${c.clientId} codec=${c.codec} chunks=${items.length} ` +
        `span=${Math.round(accUs / 1000)}ms bytes=${accBytes}` +
        (byteBudget > 0 ? `/${byteBudget}(预算)` : "") +
        ` target=${target - nowUs()}us(ahead of now) group=${this.name}`,
    );
    return items.length;
  }
  /** 曲终/停止:对全员发 stream/end(结束全部角色流) + group/update(stopped)。
   *  缺了客户端永远卡 PLAYING(2026-09-17 ESPHome 真机:播完 30s 还 PLAYING)。
   *  调用前先把 current 置空,sendGroupUpdate 才能报出 stopped。 */
  /** 切歌/seek 能否走 keep_stream(**只清缓冲,不结束流**)。
   *
   *  ★ 严格对齐 MA(2026-10-19 用户拍板):MA `providers/sendspin/playback.py:422-423`
   *  在 legacy/非合规客户端在场时强制 `keep_stream=False`
   *  (`if provider.server_api.allow_noncompliant_clients: keep_stream = False`;
   *   `provider.py` 的 `allow_legacy_clients` 默认 True)。
   *  ⇒ 组内**任一 legacy 成员在场**,整组退回 `stream/end` 档(只发 end,不报 stopped),
   *    与 MA 对 legacy 客户端的实际行为一致;legacy 不在场才走 `stream/clear` gapless。
   *
   *  强制放开阀门:`MUSICFLOW_SENDSPIN_KEEP_STREAM_LEGACY=1` 时,即便有 legacy 成员
   *  也走 keep_stream(仅清缓冲)。默认**不设** = MA 严格档;该阀门只用于临时对照。 */
  canKeepStream(): boolean {
    if (this.members.size === 0) return false;
    // 严格对齐 MA:默认 legacy 在场即整组退回 stream/end 档;仅显式置 `=1` 才放开。
    if (process.env.MUSICFLOW_SENDSPIN_KEEP_STREAM_LEGACY !== "1") {
      for (const c of this.members) if (c.legacy) return false;
    }
    return true;
  }

  /** 切歌/seek:对全员发 `stream/clear`(**只清缓冲,流不结束**)—— 对齐 MA
   *  `PushStream.clear()`。
   *
   *  为什么切歌不能发 `stream/end`:spec 把它保留给「队列空/真正结束」
   *  (MA `providers/sendspin/player.py:1454` 注释原文:
   *   "The spec reserves stream/end for queue-empty, not track changes.")。
   *  切歌发 end 会让设备拆掉解码/扬声器上下文,并在 `group/update` 里看到
   *  stopped 一闪,下一首要**完整重建**流(非 gapless)。
   *  改用 clear:设备丢掉缓冲里旧曲的残余音频(不用等水位播完),流上下文保留,
   *  随后新 `stream/start` 只更新 codec header → 切歌即时 + gapless。
   *
   *  ⚠️ 调用前必须先过 `canKeepStream()` 门禁;组状态(playing)由起播侧的
   *  `sendGroupUpdate()` 负责,这里**不报 stopped**。 */
  clearPlayback(): void {
    for (const c of this.members) {
      const reg = c.clientId ? this.server.clients.get(c.clientId) : undefined;
      this.server.log(
        "info",
        `clearPlayback(track change) member=${c.clientId} legacy=${c.legacy} ws=${(c as any).ws?.readyState} registered=${reg === c}`,
      );
      try {
        c.sendJson("stream/clear", {});
      } catch { /* 单成员发送失败不连累其余 */ }
      // [R1] 设备已清缓冲 ⇒ 旧时间线的「已发未播」记账一并作废。
      c.resetIssuedTimeline?.();
    }
    // 桥:切歌/seek 清缓冲 → BOUNDARY{track}(不拆会话;§6.2「clearPlayback 发 boundary」)。
    for (const b of this.bridges.values()) {
      try { b.sendBoundary("track"); } catch { /* 单桥失败不连累 */ }
    }
    // [R1] 已向设备发边界 ⇒ 持久时间线尾作废,新泵从近端重锚。
    this.timelineTailUs = 0n;
  }

  /** [2026-12-02 确定性切点] 手动换曲/非接续 track change 的**延迟切点**。
   *
   *  问题:旧路径在 playGroupCore 里立刻 `clearPlayback()`(直连成员此刻清缓冲并静音)
   *  + 桥 BOUNDARY{track}(同代次重锚),约 40ms~数秒后泵首帧又发新代次 BOUNDARY
   *  ⇒ 同一次手动 next 出现「同代次重锚 → 新代次重锚」两次切割,且直连成员与 AirPlay
   *  桥的切割时刻不同 ⇒ 用户听感「airplay 之间、sendspin 之间都不对齐」。
   *
   *  解法:换曲时只登记意图,不切割;等泵产出新曲首帧、时间线零点确立即在
   *  streamEngine 首帧分支(notifyBridgeGeneration 之前)兑现 —— 直连成员的
   *  `stream/clear` 与桥的新代次 BOUNDARY 落在**同一拍**,全链路共用同一个内容切割点。
   */
  private pendingTrackCutover: "clear" | "end" | null = null;

  /** 登记延迟切点(手动换曲=clear;legacy 组=end)。幂等覆盖。 */
  deferTrackCutover(mode: "clear" | "end"): void {
    this.pendingTrackCutover = mode;
    // [v4.15.14 对齐] 旧版切歌即时 clearPlayback：登记即兑现，不等首帧锚点。
    if (LEGACY_V41514) this.applyDeferredTrackCutover();
  }

  /** 撤销未兑现的延迟切点(起播失败/真实停止/再次 close)。 */
  cancelDeferredTrackCutover(): void {
    this.pendingTrackCutover = null;
  }

  /** 兑现延迟切点(首帧锚点确立时由泵调用;无登记则空转)。返回是否真的切了。 */
  applyDeferredTrackCutover(): boolean {
    const mode = this.pendingTrackCutover;
    if (!mode) return false;
    this.pendingTrackCutover = null;
    let n = 0;
    for (const c of this.members) {
      const reg = c.clientId ? this.server.clients.get(c.clientId) : undefined;
      this.server.log(
        "info",
        `track-cutover member=${c.clientId} mode=${mode} legacy=${c.legacy} ws=${(c as any).ws?.readyState} registered=${reg === c}`,
      );
      try {
        c.sendJson(mode === "clear" ? "stream/clear" : "stream/end", {});
        n++;
      } catch { /* 单成员失败不连累其余 */ }
      c.resetIssuedTimeline?.();
    }
    // 桥不在这里发边界:紧随其后的 notifyBridgeGeneration(新代次) 会发唯一一次
    // BOUNDARY{track} —— 与上面的直连清缓冲同拍 ⇒ 单一确定性切点。
    this.timelineTailUs = 0n;
    this.server.log(
      "info",
      `track-cutover group=${this.name} mode=${mode} members=${n} ⇒ 单一切点(直连清缓冲 + 桥换代同拍)`,
    );
    return true;
  }

  /** [R2 2026-11-29] 时间线回退幅度过大时的**受控重置**(由泵按「每首最多一次」调用)。
   *
   *  场景:新泵锚点被旧时间线尾抬高超过 `ANCHOR_REBASE_CLEAR_US`。继续等 = 几十秒
   *  静默;直接回退 = 设备手里还有旧队列 ⇒ 时间戳倒退 ⇒ 负向 Lost sync。
   *  故先让设备真正丢掉旧缓冲(`stream/clear`),再作废旧时间线记账与桥水位,
   *  之后新泵从近端重锚就是干净的。重宣告放进 pendingAnnounces,首帧到达时兑现。
   *  @returns 实际清掉的直连成员数。 */
  resetTimelineForRebase(reason: string): number {
    let n = 0;
    for (const c of this.members) {
      try { c.sendJson("stream/clear", {}); n++; } catch { /* 单成员失败不连累其余 */ }
      if (!this.pendingAnnounces.includes(c)) this.pendingAnnounces.push(c);
      c.resetIssuedTimeline?.();
    }
    for (const b of this.bridges.values()) {
      try { b.sendBoundary("track"); } catch { /* 单桥失败不连累 */ }
    }
    this.bridgeWatermarks.clear();
    this.timelineTailUs = 0n;
    this.server.log(
      "warn",
      `sendspin boundary-shift-reset group=${this.name} reason=${reason} members=${n} ` +
        `⇒ stream/clear + 重宣告 + 旧时间线记账作废`,
    );
    return n;
  }

  /** `silentState=true`: 只发 `stream/end` 收尾流,**不发 `group/update(stopped)`**。
   *  用于「切歌/借流」这类**紧邻就会发 `playing`** 的过渡:此刻报 stopped 属空转,
   *  且真机固件会把 `group/update -> stopped` 镜像成组播放器 IDLE,随后 `playing`
   *  不足以把它拉回 → 卡成「实体 PLAYING + 流已 ended」= 无声(2026-10 真机)。
   *  终态停止(队列放完 / 用户 stop,经 stopCore)仍走默认(发 stopped)。 */
  finishPlayback(opts?: { silentState?: boolean }): void {
    for (const c of this.members) {
      const reg = c.clientId ? this.server.clients.get(c.clientId) : undefined;
      this.server.log("info", `finishPlayback member=${c.clientId} legacy=${c.legacy} ws=${(c as any).ws?.readyState} registered=${reg === c}`);
      c.sendJson("stream/end", {});
      if (!opts?.silentState) c.sendGroupUpdate();
      // [R1] 流已结束 ⇒ 旧时间线的已发记账作废(设备回 IDLE,不会再有旧队列)。
      c.resetIssuedTimeline?.();
    }
    // 桥:流收尾 → BOUNDARY{stop}(airplay 侧据此进入收尾;§6.2)。
    for (const b of this.bridges.values()) {
      try { b.sendBoundary("stop"); } catch { /* 单桥失败不连累 */ }
    }
    // [R1] 已向设备发边界 ⇒ 持久时间线尾作废。
    this.timelineTailUs = 0n;
  }
  /** 关闭全部编码器(含 flac 的 ffmpeg 持续进程),返回关掉的数量(供回收上报)。
   *  ⚠️ BLK-02:**不得**在这里清 bridges —— seek 走 playGroupCore 内的 g.close(),
   *  桥要热复用;桥生命周期由 syncGroupBridges / stopGroupCore 显式管理。
   *  `opts.keepBridgeDelivery`(P2/P3 2026-11-02):**自然换歌接续**时 ring / 水位 /
   *  补投定时器属于**同一条跨曲时间线**,不能随切歌一起清 —— 清了就等于把旧曲
   *  尚未投出的尾巴和新曲的接续点一起丢掉。其余场景(seek / 真实停止 / 换组)保持
   *  既有语义逐字节不变。 */
  /** 安排「控制端全断、仅剩桥在播」的空组回收;控制端重连(见 add)即撤销。 */
  armBridgeLonelyCleanup(ms: number, cb: () => void): void {
    this.cancelBridgeLonelyCleanup();
    const t = setTimeout(() => {
      this.bridgeLonelyTimer = null;
      try { cb(); } catch { /* 回收失败不抛到定时器 */ }
    }, ms);
    this.bridgeLonelyTimer = t;
    // 后台定时器不阻止进程退出(与其它心跳/巡检定时器同口径)。
    (t as unknown as { unref?: () => void }).unref?.();
  }

  cancelBridgeLonelyCleanup(): void {
    if (this.bridgeLonelyTimer) {
      clearTimeout(this.bridgeLonelyTimer);
      this.bridgeLonelyTimer = null;
    }
  }

  close(opts?: { keepBridgeDelivery?: boolean }): number {
    // 组关闭是终态/重建入口:先撤销「只剩桥在播」的回收,避免定时器打到已废弃的组。
    this.cancelBridgeLonelyCleanup();
    // [2026-12-02] 任何一次 close 都是新起播的起手:上一次未兑现的延迟切点必须作废,
    // 否则失败/中断的切歌会把旧意图泄漏到下一首(在错误的一拍清缓冲)。
    this.pendingTrackCutover = null;
    let n = 0;
    for (const e of this.encoders.values()) {
      try { e.close(); } catch { /* ignore */ }
      n++;
    }
    this.encoders.clear();
    if (opts?.keepBridgeDelivery === true) {
      // P3:新起播的 pushLoop 起手会调 resetPushMeter。只保留 ring 而不告诉它,
      // 等于白做(旧曲尾/预取帧会被那一拍清掉)—— 置一次性标志让它跳过清 ring。
      this.keepRingForNextPush = true;
      return n;
    }
    this.keepRingForNextPush = false;
    this.recentByGroup.clear();
    // [R1] ring 已清 + 调用方随后必发边界消息 ⇒ 持久时间线尾作废。
    // 接续路径走上面的 keepBridgeDelivery 分支提前 return,不会误清。
    this.timelineTailUs = 0n;
    // 桥投递定时器随 ring 清空失去数据源;桥句柄本身保留(BLK-02 热复用),
    // 下批音频进 pushFrame 或重锚 notifyBridgeGeneration 会按需重启定时器。
    // 水位一并作废(ring 已清,旧水位对应的帧不存在了)。
    this.stopBridgePushTimer();
    this.bridgeWatermarks.clear();
    return n;
  }
}

/** 推流编码偏好(可在 plugin 配置页切换的值域)。 */
export type SendspinCodecPreference = Extract<SendspinCodec, "pcm" | "flac">;

/** 把任意配置值收敛成合法偏好:非法/缺失一律回退 `pcm`。 */
export function normalizeCodecPreference(v: unknown): SendspinCodecPreference {
  const s = String(v ?? "").toLowerCase();
  return s === "flac" ? "flac" : "pcm";
}

/** 按客户端 player_support 协商编码(管线恒定 48kHz 立体声,见 encoding.ts)。
 *  只从 PCM / FLAC 里选(裸 opus 常被这类客户端拒收 —— 9.x:
 *  "only PCM and FLAC are supported",硬编码跳过 opus)。只声明其他 codec
 *  (仅 opus/mp3 等)的回落到 `preferred` 的兜底值。
 *  键名兼容:9.x 线上为 player@v1_support(别名),老版本为 player_support。
 *
 *  `preferred`(缺省 pcm)决定**探测顺序**,不是强制:首选不被支持就自动退到另一种,
 *  两者都不支持才落到 FLAC(带 codec_header,严格客户端唯一稳妥解)。
 *  两种链路的选择理由见下方注释。 */
export function negotiateCodec(payload: any, preferred: SendspinCodecPreference = "pcm"): SendspinCodec {
  const list = payload?.["player@v1_support"]?.supported_formats ?? payload?.player_support?.supported_formats;
  const have = new Set(
    Array.isArray(list) ? list.map((f: any) => String(f?.codec || "").toLowerCase()) : [],
  );
  //
  // ⚠️ **默认 PCM 优先,FLAC 兜底**(2026-09-17 真机实测:此配置下 `Lost sync` 归零、
  //   出声三件套齐全、零报错)。
  // 选 PCM 的理由(ESP32 端压倒性优势):
  //   - FLAC:设备每 85ms 要用 micro-flac 解一个 4096 样本帧,且服务端 libFLAC
  //     也要攒满 4096 才吐 ⇒ 25ms 喂料 / 85ms 吐块天然错位,时间线极易失步。
  //   - PCM:sendspin-cpp 走 `CHUNK_TYPE_PCM_DUMMY_HEADER` + `decode_dummy_header`,
  //     `decode_audio_chunk()` 里更只是一条 `std::memcpy` —— 零解码、零攒样。
  // 代价只有带宽(48k/2ch/16bit = 1.536 Mbps),局域网内完全可接受。
  //
  // 📌 FLAC 链路本身的三处修复(9B 帧头 / 时间线按实产推进 / 绝对时刻调度)均已落地,
  //   因此**切到 FLAC 也能出声**;个别设备/固件在 FLAC 上表现更好时可把它设为首选。
  const order: SendspinCodecPreference[] = preferred === "flac" ? ["flac", "pcm"] : ["pcm", "flac"];
  for (const c of order) if (have.has(c)) return c;
  return "flac"; // 两者都没报:退回 FLAC(带 codec_header,严格客户端唯一稳妥解)
}

/** 从连接取出 send_ahead 计算入参:仅当设备**已上报** client/state 时才带入
 *  其参数,否则留 undefined 让 `computeCommonSendAhead` 用缺省(向后兼容旧固件)。 */
function sendAheadInputOf(c: SendspinConnection): SendAheadInput {
  return {
    latencyFuncMs: c.latencyFuncMs,
    minBufferMs: c.stateReported ? c.minBufferMs : undefined,
    requiredLeadTimeMs: c.stateReported ? c.requiredLeadTimeMs : undefined,
    outputDelayMs: c.stateReported ? c.outputDelayMs : undefined,
  };
}

/** WS 心跳间隔(ms)。见 SendspinConnection 的心跳注释。 */
const HEARTBEAT_INTERVAL_MS = 10_000;

/** ----「设备已不再消费」开环检测(2026-10 生产实锤)----
 *  病灶:设备 **socket 活着、还在收包解码**(设备日志照打 `Stream Started`),
 *  但下游管线(speaker_mixer → i2s)根本没起来 ⇒ 设备不取数,而服务端照 1× 实时
 *  猛推 ⇒ `Failed to send audio chunk` 以 ≈11~12 条/秒刷屏且**永不恢复**。
 *  服务端此前完全**开环**:只查 `ws.readyState`(见 sendJson / sendBinary /
 *  sendAudio),对「设备到底有没有在消费」零记账 —— 表现为进度条照走、音量
 *  可调、界面一切正常,用户只会以为「在播但没声音」。
 *
 *  设备侧根因(240 定位):sendspin-cpp `pending_start_` 只在 play_uri 内清零,
 *  首轮被拒后**永久锁死**,之后每首 `stream/start` 都被 `if(!pending_start_)`
 *  吞掉 ⇒ 设备再也回不到 IDLE。软手段救不回来,只剩两条路:`stream/end`
 *  (协议里唯一能让设备回 IDLE 的消息)或硬重启。
 *
 *  唯一能观测「设备是否还在消费」的信号是 **ws 发送侧堆积** `ws.bufferedAmount`:
 *  健康态实测 0~13KB 突发,故障态稳定停在 58585B 平台。 */
/** 三档阈值(导出给回归守卫:阈值被人改坏时,对应用例必须红)。 */
export const SINK_STALL_THRESHOLD_BYTES = 32_000; // 健康峰值 13KB ×2.5,故障平台 58585 ×0.55
export const SINK_STALL_RECOVER_BYTES = 16_000;   // 回落到它以下 = 这一窗只是正常过冲后排空
export const SINK_STALL_WINDOWS = 3;              // 连续 3 窗(≈30s)峰值超阈值 ⇒ stalled
export const SINK_RECOVERY_COOLDOWN_MS = 5_000;   // 每级恢复动作之间的冷却
/** 判 stalled 之后,每再满这么久才把自愈阶梯往上推一格(L0 复述 → L1 探针 → L2 重启)。
 *  60s 的依据:故障态是**永久不恢复**,早 1s 晚 1s 用户感知不到;但一次网络抖动
 *  往往 10~20s 内就排空了,给足这段时间才动手,宁可晚一点也别误伤。 */
export const SINK_RECOVERY_STEP_MS = 60_000;
/** L1 探针之后还要再等这么久才允许 L2 远程重启(累计 ≈ 7min 仍无回落)。 */
export const SINK_RECOVERY_L2_MS = 300_000;
/** L2 下发重启后的长冷却:设备重连回来之前绝不重复按同一台机器。 */
export const SINK_RESUME_COOLDOWN_MS = 10 * 60_000;
export const SINK_WATCH_CONNECT_GRACE_MS = 10_000;// 建连后不判
export const SINK_WATCH_PREFILL_MAX_MS = 60_000;  // 预填充迟迟不 settle 的硬回退(见 sampleSinkHealth)

/** 直连成员投递窗口诊断状态(**仅日志**,不参与任何门控/投递判据)。 */
type DirectSendDiag = {
  windowStartMs: number;
  /** 上一次 `_sendAudioNow` 的墙钟(跨窗口保留,用于窗口首帧的间隔)。 */
  lastSendAt: number;
  wasPlaying: boolean;
  sentFrames: number;
  sentBytes: number;
  maxGapMs: number;
  maxGapAt: number;
  gapPlaying: boolean;
  blockedStartMs: number;
  blockedReason: "capacity" | "duration" | "bridge" | "prefill" | null;
  blockedMsCapacity: number;
  blockedMsDuration: number;
  blockedMsPrefill: number;
  blockedMsBridge: number;
  /** 本窗口内 `ws.bufferedAmount` 的峰值（字节；诊断"发送节拍是否被客户端背压卡住"）。 */
  maxBufferedBytes: number;
  /** 本窗口进入 send-pause（客户端背压暂停下发）的次数。 */
  sendPauseCount: number;
  /** 收到 `client/state` 的累计条数(诊断:设备是否上报)。 */
  clientStateCount: number;
};

export class SendspinConnection {
  id: string;
  clientId: string | null = null;
  name = "";
  server: SendspinServer;
  private ws: WebSocket;
  /** ---- WS 心跳(僵尸连接摘牌)----
   *  病灶(2026-09-25 真机):设备**硬断电**不发 FIN/RST/goodbye,那条 socket 会永久
   *  沉积在服务端 —— `clients` 仍认为它在线,于是新广播到达时「已在线」判据命中、
   *  直接跳过拨号,任何重试机制都不会被 arm,界面还假报在线(实测:空闲连接既无 WS
   *  心跳、也未启用 SO_KEEPALIVE、服务端也无周期性下发 ⇒ 永不摘牌)。
   *  修法:每 10s 发 PING;设备侧 ESP-IDF `httpd_ws` 在 `handle_ws_control_frames=false`
   *  时会自动回 PONG(已核 sendspin-cpp `src/esp/ws_server.cpp:103`)。上一轮 PING 未回
   *  即判死链,直接 terminate → 触发 close → onConnectionClosed 摘牌。
   *  实测口径:最迟约 20s 摘牌,短于 discover 的 60s 重查节拍。 */
  private heartbeatAlive = true;
  /** 连续未回 PONG 计数(见心跳逻辑)。容忍单次抖动。 */
  private heartbeatMisses = 0;
  public static readonly HEARTBEAT_MAX_MISSES = 3; // ~30s 宽限(原:1 次即杀)
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  noise: NoiseSession | null = null;
  handshakeDone = false;
  /** 本次握手混入的 PSK 类别(sn/lt/pr),决定会话权限与配对走向。 */
  handshakePskCategory: "sn" | "lt" | "pr" = "sn";
  /** legacy 明文客户端(无 Noise):client/hello 直连,全程 TEXT/RAW BINARY,无加密。
   *  配对不可用(与 MA 的 legacy transition-mode 一致),peer 标记 unencrypted。 */
  legacy = false;
  /** 本连接是否由服务端主动拨出;是则 dialHost/dialPort 记录目标(掉线重拨用)。 */
  dialed = false;
  dialHost = "";
  dialPort = 0;
  /** 对端 IP(已归一化,去 IPv4-mapped IPv6 前缀)。来源:
   *  - 客户端拨入:`WebSocketServer` 的 `connection` 回调第二个参数 req 的 socket 地址;
   *  - 服务端拨出(`dialPlayer`):拨号 URL 的 hostname。
   *  ESPHome 6053 只读桥接用它自动派生目标,用户无需手工填设备 host。 */
  remoteHost = "";
  group: SendspinGroup | null = null;
  codec: SendspinCodec = "pcm";
  volume = 100;
  muted = false;
  roles: string[] = [];
  latitude = 0;
  longitude = 0;
  latencyFuncMs = 30;
  clientHello: Record<string, any> | null = null;

  /** ---- 设备上报的延迟参数(来自 `client/state.payload.player`,P1 对齐 MA)----
   *  aiosendspin `PlayerStatePayload` 是 **client → server** 方向,设备用它告诉
   *  服务端「我需要多少提前量才能不断流」。此前我们硬编码 800ms 且**完全没有
   *  解析分支** —— 设备报什么都不看,等于闭眼猜。
   *
   *  - `required_lead_time_ms`:从服务端发出 stream/start(或 stream/clear)到
   *    **首个后续音频块**的时间戳之间的最小提前量(设备实测自己的启动开销);
   *  - `min_buffer_ms`:设备解码/播放缓冲最低水位,低于它即 underrun;
   *  - `output_delay_ms`:设备输出链路固有延迟(DAC / I2S / 扬声器).
   *
   *  MA 的合成公式:`send_ahead = max(min_buffer, required_lead) + output_delay`
   *  (见 `_role_send_ahead_us`;live 流不含 required_lead)。 */
  outputDelayMs = 0;
  requiredLeadTimeMs = 0;
  minBufferMs = 0;
  /** 是否已收到过 client/state(未见过的设备回落到保守缺省)。 */
  stateReported = false;
  /** 设备是否愿收流(spec `client/state.available`)。
   *  `null` = 从未上报 → 不做门控(向后兼容);`false` = 明确拒绝收流。 */
  clientAvailable: boolean | null = null;
  /** 设备播放状态(spec `state`):`synchronized` / `error` / …。 */
  clientSyncState: string | null = null;
  /** 收到 `available:false` / `state:error` 的时刻(用于门控超时兜底)。 */
  clientUnavailableSinceMs = 0;
  /** 上次已记录日志的同步状态,用于只记**变化**(见 noteSyncState)。 */
  private lastLoggedSyncState: string | null = null;
  /** ----「设备已不再消费」开环检测(见 SINK_* 常量注释)---- */
  sinkHealth: "ok" | "stalled" = "ok";
  /** 判定为 stalled 的时刻(0 = 未判定)。 */
  sinkStalledSinceMs = 0;
  /** 最近一次采样到的 ws 发送侧堆积字节数。 */
  lastBufferedAmount = 0;
  /** 最近一次采样时刻。 */
  lastSampleAt = 0;
  /** 连接建立时刻(建连宽限与预填充硬回退的基准)。 */
  connectedAt: number = 0;
  /** 激活(server/activate 发出)时刻。用于区分「刚连上」的连接:迁组时不要向它
   *  立刻发 stream/end + stopped(固件会把「刚连上就 stopped」当成被拒绝而自断 WS,
   *  240 真机 2.5s 连拨风暴的自我竞争来源)。0 = 尚未激活。 */
  activatedAt: number = 0;
  /** 已执行到的恢复等级(0 = 仅 WARN,1 = stream/end 探针,2 = 远程重启)。 */
  sinkRecoveryLevel = 0;
  /** 上次任何一级恢复动作的时刻(SINK_RECOVERY_COOLDOWN_MS 冷却)。 */
  sinkLastRecoveryAt = 0;
  /** 连续超阈值的窗数。 */
  private sinkStallWindows = 0;
  /** 是否已越过起播预填充窗口(由 pump 的 wantFill 退出 + 60s 硬回退决定)。 */
  private sinkWatchArmed = false;
  /** 设备在 `client/hello` 里宣告的**压缩字节**缓冲上限(`player@v1_support.
   *  buffer_capacity`,单位 = byte)。0 = 未宣告(旧固件)→ 不做容量钳制。
   *
   *  为什么必须用它:aiosendspin `BufferTracker` 明确把它当 `capacity_bytes`
   *  用 —— 「server sends audio chunks as far ahead as the client's buffer
   *  capacity allows」是 spec 硬约束。推送量超过设备环形缓冲后,设备读不动
   *  socket,TCP 背压把帧堆在**服务端内存**里,设备端缓冲被抽干 → 反复 hard
   *  sync(阈值仅 5ms)→ 往音乐里插静音 → 听感「一卡一卡」。
   *  真机(ESPHome 2026.9.0 esp32-player-meet)实报 `buffer_capacity: 1600000`
   *  = 1.6MB —— 按 FLAC 实测量换算仅十来秒,正是「缓冲档位必须匹配设备」
   *  的那个数。 */
  bufferCapacityBytes = 0;

  /** 直连成员「切歌首波限幅」的起点(ms)。构造/切歌/重连时重置，见 canAccept。 */
  private feedRampStartMs = Date.now();

  /** ---- 逐成员投递闸（P1，对齐 aiosendspin `BufferTracker`）----
   *  病灶：`pushFrame` 对全组 `for (const c of g.members) c.sendAudio(...)` **无条件下发**，
   *  而泵在有桥时会把环产到 30s 前瞻（`PUMP_LOOKAHEAD_DEFAULT_US`）。设备只装得下自己
   *  宣告的 `buffer_capacity`，超出的部分要么被设备拒收、要么堆在服务端内存里。
   *  MA 的做法（`aiosendspin/server/connection.py` 每帧发送前 + `server/audio.py:36`
   *  `BufferTracker`）：按 `capacity_bytes` 逐 role 背压，装不下就**这一帧不发**。
   *  本仓差异：只在**组内有桥**时启用（见 `audioGateOn`），纯 sendspin 组保持旧行为。 */
  private audioQueue: { tsUs: bigint; baseTsUs: bigint; durUs: number; data: Uint8Array }[] = [];
  private audioQueueBytes = 0;
  private audioQueueTimer: ReturnType<typeof setInterval> | null = null;
  /** 已发出、尚未到播放时刻的帧（口径 = 设备侧 bufferedBytes）。 */
  private issuedFrames: { endUs: bigint; bytes: number }[] = [];
  private issuedBytes = 0;
  /** 已发出内容的**内容轴**末尾（不含 sendspinDelayUs）—— P2 的「成员实收前沿 D」。 */
  issuedFrontUs = 0n;
  /** 出口发送令牌(µs)与上次补充时刻:见 EGRESS_RATE_MULTIPLIER(1.5x 实时节流)。 */
  private sendBudgetUs = EGRESS_BURST_US;
  private sendBudgetAtMs = Date.now();
  /** 队列超上限时丢弃的最旧帧数（对齐 MA late-drop，必须可观测）。 */
  droppedByQueueCap = 0;
  /** [2026-12-05 P0] 单帧超过设备 `buffer_capacity` 而丢弃的帧数。
   *  对齐 MA `connection.py::_send_role_entry`：编码帧不可拆分，超容帧永远装不下，
   *  直接丢弃并告警；旧行为会被容量闸永久挡住 ⇒ 整条流 stall。 */
  droppedOversize = 0;
  /** [2026-12-05 P0] 设备上报的缓冲**时长**上限(µs，`client/state.player.max_duration_us`；
   *  未上报时取 MA 缺省 30s）。字节闸之外再按「已发前沿 - now」限住时长，避免
   *  FLAC 瞬时码率偏低的段落把设备缓冲按字节算得过深。 */
  private maxBufferDurationUs = DEFAULT_MAX_BUFFER_DURATION_US;
  /** [2026-12-05 P0] 最近一次从投递队列成功出队的时刻(ms)。见 checkQueueOverflowReconnect。 */
  private lastQueueSendAtMs = 0;
  /** [2026-12-05 追赶倍速] 当前是否处于 3x 快补状态(带 300/100ms 回差)。 */
  private egressCatchUp = false;
  /** [2026-12-05 P0] 本轮连接是否已因拥塞主动断开(防重入)。 */
  private overflowReconnectArmed = false;
  /** [R4 2026-11-29] 入队前判定「可听时刻已过」而丢弃的帧数。对齐 MA
   *  `connection.py::_check_late_binary`：时间戳换算出的可听时刻已过去超过宽限
   *  (`LATE_FRAME_DROP_GRACE_US`)就丢，**不重传**（协议无序号/NACK）。 */
  lateDropped = 0;
  private lastLateDropLogAt = 0;
  private audioGateLogAt = 0;
  /** 直连成员 tick 节流时刻(ms)。**仅日志**,不参与任何判据(见 emitDirectTick)。 */
  private directTickAt = 0;
  /** 投递闸「首次启用」日志去重（每连接只打一条，确认闸真的开了）。 */
  private audioGateLogged = false;

  /** ---- 直连成员投递窗口统计(2026-11-29,**只读诊断**)----
   *  目的:长期区分「服务端没喂动」与「设备没消费」:
   *   - `sentFrames/sentBytes` 为 0 且 `blockedMsBridge` 高 ⇒ 服务端被门控挡住;
   *   - 实际发送持续但听感静音 + `clientStateSeen=false` ⇒ 设备无遥测/网络侧。
   *  **纯观测**:不参与任何门控/投递判据,不改变 `canAccept` 语义与发送顺序。
   *  用单一对象承载,避免给每条连接加十几个散字段;10s 窗口。 */
  private diag: DirectSendDiag | null = null;
  /** `canAccept` 最近一次失败的具体闸门(**只读诊断**,成功时为 null)。 */
  private lastGateBlockReason: "capacity" | "duration" | "bridge" | "prefill" | null = null;

  /** 设备在 `client/hello` 里宣告的**最高采样率**(Hz,见 `parseHelloSupportedFormats`)。
   *  0 = 未宣告(旧固件)→ 出流按缺省 48000。用于「设置面板回显」+「出流目标采样率
   *  裁决」,落 `player_output_configs.probed_rate`(见 services/playerRate.ts)。 */
  announcedSampleRate = 0;

  /** 设备在 `client/hello` 里宣告的 **player 命令能力**(`supported_commands`,
   *  见 `parseHelloSupportedCommands`)。决定音量/静音的**施加位置**:
   *    - 含 `volume`+`mute` → 下发 `server/command`,设备输出级**实时**生效(MA 语义);
   *    - 否则 → 回退编码增益(烘进 PCM,旧行为)。
   *  未宣告 = `[]`(旧固件/legacy 明文客户端)→ 一律走旧路径,绝不因新增能力判定砸掉老设备。 */
  supportedCommands: string[] = [];

  private phase: "init" | "handshake" | "ready" = "init";
  private clientInitText = "";
  private serverInitText = "";
  private hsRemotePub: Uint8Array | null = null;
  /** pairing server/activate 计数(上次 Noise 握手以来),进 PAKE sid。 */
  private pairingActivations = 0;
  private rehandshaking: {
    session: NoiseSession;
    category: "sn" | "lt" | "pr";
    resolve: () => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  private reasm: Buffer | null = null;
  private reasmType = 0;

  /** 短时停读埋点（见 sendStallMonitor.ts）：设备停读 >=400ms 记一条 send-stall 事件。 */
  private sendStall: SendStallMonitor | null = null;
  sendStallCount = 0;
  sendStallLastMs = 0;
  /** 发送侧背压：设备停读时暂停出队，避免窗口恢复瞬间把积压一次性倒给设备。 */
  private sendPaused = false;

  constructor(server: SendspinServer, ws: WebSocket, remoteHost = "") {
    this.server = server;
    this.connectedAt = Date.now();
    this.ws = ws;
    this.remoteHost = normalizeRemoteHost(remoteHost);
    this.sendStall = new SendStallMonitor(
      () => Number((this.ws as unknown as { bufferedAmount?: number })?.bufferedAmount ?? 0) || 0,
      ({ durMs, peakBytes }) => {
        this.sendStallCount += 1;
        this.sendStallLastMs = Math.round(durMs);
        // 停读恢复后按「被抽干的大致时长 ×2」申请追赶额度，由泵分拍加速补回。
        const catchupMs = Math.min(8_000, Math.round(durMs * 2));
        paceBumpBus.requestCatchup(catchupMs);
        this.server.log(
          "warn",
          `sendspin-send-stall ${JSON.stringify({
            ev: "send-stall",
            dev: this.clientId ?? this.id ?? this.remoteHost,
            durMs: Math.round(durMs),
            peakBytes,
            catchupMs: Math.min(8_000, Math.round(durMs * 2)),
          })}`,
        );
      },
      {
        // 与 sampleSinkHealth 同款豁免：建连 10s 内、起播预填充未 settle（60s 硬回退）。
        isArmed: () => {
          const now = Date.now();
          if (now - this.connectedAt < SINK_WATCH_CONNECT_GRACE_MS) return false;
          const grp = this.group;
          const settled = grp ? peekPump(grp)?.prefillSettled === true : false;
          return settled || now - this.connectedAt >= SINK_WATCH_PREFILL_MAX_MS;
        },
      },
    );
    // [v4.15.14 对齐] 旧版没有 sendStallMonitor。
    if (!LEGACY_V41514) this.sendStall.start();
    this.id = "";
    ws.on("message", (data, isBinary) => void this.onFrame(Buffer.from(data as Buffer), isBinary));
    ws.on("error", () => ws.terminate());
    // 心跳(见 heartbeatAlive 注释)。`readyState !== OPEN` 时(拨号握手中/已关闭)跳过,
    // 避免 ws.ping() 在 CONNECTING 上抛异常。
    ws.on("pong", () => { this.heartbeatAlive = true; this.heartbeatMisses = 0; });
    this.heartbeatTimer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const st = nextHeartbeatState(this.heartbeatAlive, this.heartbeatMisses);
      if (st.terminate) {
        // 连续 MAX_MISSES 次未回 PONG(≈30s):才摘牌。容忍单次抖动。与文档 §2.9 一致。
        this.server.log("warn", `heartbeat: 设备 ${this.id}/${this.remoteHost} 连续 ${st.misses} 次未回 PONG，终止连接`);
        try { ws.terminate(); } catch { /* 已死 */ }
        return;
      }
      this.heartbeatAlive = st.alive;
      this.heartbeatMisses = st.misses;
      if (this.heartbeatAlive === false && st.misses === 0) {
        // 本轮从 alive 翻 false:需发 PING(并等待下轮 PONG)。
        try { ws.ping(); } catch { /* 已死 */ }
      }
      // 顺带做一次「设备是否还在消费」采样 —— 复用本心跳轮,不新增定时器。
      this.sampleSinkHealth();
      // 顺带收口 10s 投递诊断窗口(只读):即使一帧都发不出去也按时落 gate-stat。
      this.diagFlush();
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref?.();
    ws.on("close", () => {
      if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
      this.sendStall?.stop();
      // 投递队列随连接一起清（定时器不清会泄漏，队列不清会让新连接误发旧内容）。
      this.stopAudioTimer();
      this.audioQueue.length = 0;
      this.audioQueueBytes = 0;
      this.issuedFrames.length = 0;
      this.issuedBytes = 0;
      this.server.onConnectionClosed(this);
    });
  }

  get ready(): boolean {
    return this.ws.readyState === WebSocket.OPEN && this.handshakeDone;
  }

  /** 协商套件名(当前恒定默认套件,供配对 wrapping 选 AEAD)。 */
  suiteName(): string {
    return DEFAULT_SUITE;
  }

  /** 取下一次 pairing activate 的 pairing_index(PAKE sid 用,每次自增)。 */
  nextPairingIndex(): number {
    this.pairingActivations += 1;
    return this.pairingActivations;
  }

  /** 带内 re-handshake(见 spec connection.md):不断 WS,直接换会话密钥。
   *  用途:配对后提到长配对 PSK / 切到配对 PSK / 长连接轮换。完成后重走
   *  hello/activate(对端按新会话重新激活)。 */
  rehandshakeTo(pskHex: string, category: "sn" | "lt" | "pr"): Promise<void> {
    if (this.legacy || !this.noise || !this.hsRemotePub) {
      return Promise.reject(new Error("re-handshake 仅加密连接可用"));
    }
    if (this.rehandshaking) return Promise.reject(new Error("re-handshake 已在进行"));
    const h = this.noise.handshakeHash;
    if (!h || h.length !== 32) return Promise.reject(new Error("no handshake hash"));
    const session = asInitiator({
      suite: DEFAULT_SUITE,
      localStaticPriv: this.server.identity.privateKey,
      remoteStaticPub: this.hsRemotePub,
      prologue: new Uint8Array(h),
      psk: Buffer.from(pskHex, "hex"),
    });
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.rehandshaking = null;
        reject(new Error("re-handshake timeout"));
      }, 30_000);
      this.rehandshaking = { session, category, resolve, reject, timer };
      // msg1 走旧密钥加密通道;之后禁应用消息,直到新 activate。
      const msg1 = session.writeMessage(handshakePayload1(pskHex, category));
      this.sendJson("noise/handshake", { data: b64urlEncode(msg1) });
    });
  }

  /** transport 期收到的 noise/handshake(= re-handshake 的 msg2)。 */
  private onRehandshakeMsg2(dataB64: string): void {
    const rh = this.rehandshaking;
    if (!rh) return;
    let msg2: Uint8Array;
    try {
      msg2 = typeof dataB64 === "string" ? b64urlDecode(dataB64) : new Uint8Array();
    } catch {
      this.failRehandshake(new Error("malformed re-handshake msg2"));
      return;
    }
    try {
      rh.session.readMessage(msg2);
    } catch {
      this.failRehandshake(new Error("re-handshake msg2 auth failed"));
      return;
    }
    clearTimeout(rh.timer);
    this.rehandshaking = null;
    this.noise = rh.session;
    this.handshakePskCategory = rh.category;
    this.pairingActivations = 0; // 新握手,配对计数清零
    if (rh.category === "lt" && this.clientId) void this.server.pairingStore?.touchRecord(this.clientId);
    rh.resolve();
    // 新密钥就位。re-handshake 的 responder 只等 server/activate,**不会**再发
    // client/hello:aiosendspin 收到 server/hello 直接
    // RuntimeError("Expected server/activate, got ServerHelloMessage") 断连
    // (2026-10-25 配对实测 —— 码已验过、记录已落盘,却卡死在这一步)。
    // lt(配对提升/长连接轮换)→ 直接恢复 playback 激活并重注册(幂等);
    // pr/sn → 不在这里抢发:调用方(配对编排)要带 pairing 载荷,缺 method 会被
    // 客户端 _pairing_acceptable 判 False ⇒ UNAUTHORIZED。
    if (rh.category === "lt") {
      // 配对期 hello 把 roles 清空了(见 onClientHello 的配对分支),新会话必须按
      // 原始 supported_roles 重新协商 —— 否则 activate 带 active_roles:[],
      // 设备配对成功却永远不能播(2026-10-25 e2e 实测:paired:true 但 roles 为空)。
      const supported = Array.isArray(this.clientHello?.supported_roles)
        ? (this.clientHello!.supported_roles as string[])
        : [];
      if (this.roles.length === 0 && supported.length > 0) this.roles = negotiateRoles(supported);
      this.sendJson("server/activate", { activities: ["playback"], active_roles: this.roles });
      this.sendGroupUpdate();
      this.activatedAt = Date.now();
      this.server.onConnectionActivated(this);
    }
  }

  private failRehandshake(e: Error): void {
    const rh = this.rehandshaking;
    this.rehandshaking = null;
    if (rh) {
      clearTimeout(rh.timer);
      rh.reject(e);
    }
  }

  /** 明文期(TEXT)与加密期(BINARY)的统一入口。 */
  async onFrame(data: Buffer, isBinary: boolean): Promise<void> {
    if (!this.handshakeDone) {
      this.handleCleartext(data, isBinary);
      return;
    }
    if (this.legacy) {
      this.handleLegacyFrame(data, isBinary);
      return;
    }
    let plain: Uint8Array;
    try {
      plain = this.noise!.decrypt(data);
    } catch {
      this.server.log("error", `transport auth failed: ${this.clientId}`);
      this.ws.terminate();
      return;
    }
    if (plain.length === 0) return;
    const t = plain[0];
    if (t === BIN_FRAGMENT_MORE) return this._onMore(plain);
    if (t === BIN_FRAGMENT_END) return this._onEnd(plain);
    if (this.reasm) return;
    this._dispatch(plain);
  }

  // ---- 明文期: client/init → server/init+msg1; noise msg2 → 加密期 ----
  // legacy 明文客户端(前加密时代,如 ESPHome/sendspin-cpp、aiosendspin<7):
  // 首帧直接发 client/hello → 若 allowLegacyClients 则走 legacy 直通(无 Noise)。

  private handleCleartext(data: Buffer, isBinary: boolean): void {
    if (isBinary) return this.fail("unexpected binary frame during cleartext handshake");
    let msg: any;
    try {
      msg = JSON.parse(data.toString("utf8"));
    } catch {
      return this.fail("malformed cleartext JSON");
    }
    const t = msg?.type;
    if (t === "client/init") {
      if (this.phase !== "init") return this.fail("duplicate client/init");
      this.beginHandshake(data.toString("utf8"), msg.payload);
    } else if (t === "noise/handshake") {
      if (this.phase !== "handshake") return this.fail("unexpected noise/handshake");
      this.completeHandshake(msg?.payload?.data);
    } else if (t === "client/hello" && this.phase === "init") {
      // 前加密时代客户端:无 client/init,直接明文 hello 等 server/hello。
      if (!this.server.allowLegacyClients) return this.fail("legacy clients disabled");
      this.beginLegacy(msg.payload);
    } else {
      this.fail(`unexpected cleartext frame: ${t}`);
    }
  }

  /** legacy 明文直通:无 Noise,会话全程明文。配对不可用;peer 标记 unencrypted。
   *  对照 MA 的 allow_legacy_clients transition-mode(默认开,纯过渡兼容)。 */
  private beginLegacy(payload: any): void {
    const rawId = typeof payload?.client_id === "string" ? payload.client_id.trim() : "";
    // sendspin-cpp 默认用网卡 MAC 作 client_id(重启稳定);无则合成一个。
    const clientId = rawId.length >= 4 ? rawId.slice(0, 128) : `legacy-${randomBytes(8).toString("hex")}`;
    const supported = Array.isArray(payload?.supported_roles) ? payload.supported_roles : [];
    this.clientId = clientId;
    this.id = clientId;
    this.name = typeof payload?.name === "string" && payload.name ? String(payload.name).slice(0, 128) : clientId;
    this.roles = negotiateRoles(supported);
    this.clientHello = payload ?? {};
    this.codec = negotiateCodec(payload, this.server.preferredCodec);
    // 协商结果必打:codec 选错(如回落到 opus)时设备会静默不出声或整条 stream/start 作废,
    // 这条日志是排查「连上了但没声音」的第一站(2026-09-17 真机)。
    this.server.log("info", `legacy client/hello: codec=${this.codec} roles=${JSON.stringify(this.roles)} formats=${JSON.stringify(payload?.["player@v1_support"]?.supported_formats ?? payload?.player_support?.supported_formats ?? null)}`);
    // 原始 hello(截断 1500B):`client_id`/`device_info`/`supported_roles` 之后
    // 还可能有 spec 字段(如 `buffer_capacity`、`static_delay_ms`),只打解析后
    // 字段会看不到「设备到底宣告了什么」。1500B 足以覆盖 ESP32 单行 hello。
    try {
      this.server.log("info", `legacy client/hello RAW from ${clientId}: ${JSON.stringify(payload).slice(0, 1500)}`);
    } catch {
      /* 循环引用等极端情况忽略 */
    }
    this.parseHelloCapacity(payload);
    // 设备是否宣告 `player` 的 volume/mute 命令 —— 决定音量/静音的**施加位置**
    // (设备输出级实时 vs 烘进 PCM 的编码增益)。必须在 onConnectionActivated 之前,
    // 否则「上线即对齐」那一拍会按「不支持」错误地退回编码路径。
    this.parseHelloCommands(payload);
    this.parseHelloFormats(payload);
    this.legacy = true;
    this.handshakeDone = true;
    this.phase = "ready";
    this.server.log("warn", `legacy unencrypted client: ${clientId} name=${this.name} (明文直通,配对不可用)`);
    // legacy 客户端只认 TEXT 帧:明文 server/hello。
    // ⚠️ 五字段必须齐全(server_id/name/version/active_roles/connection_reason):
    // sendspin-cpp 逐个严格校验,缺任一或枚举非法则整个 hello 作废 → 握手永不完成
    // → 30s nursery 超时被踢(2026-09-17 ESPHome 真机,见 protocol.cpp)。
    // connection_reason 决定多 server 仲裁优先级:discovery=礼貌探路(不抢占
    // 已有 playback 方,两边共存友好);playback=宣示播放权(会切换)。拨号用 discovery。
    this.sendCleartext("server/hello", {
      server_id: this.server.serverId,
      name: this.server.serverName,
      version: PROTOCOL_VERSION,
      active_roles: this.roles,
      connection_reason: "discovery",
    });
    // spec: provisional 连接 30s 内无 server/activate 即被 drop —— 真机(legacy)
    // 此前永远收不到 activate,每次 30.0s 准时 goodbye(another_server)离开。
    // Noise 路径在 onClientHello 发,这里补齐,同语义。
    this.sendJson("server/activate", { activities: ["playback"], active_roles: this.roles });
    this.sendGroupUpdate();
    this.activatedAt = Date.now();
    this.server.onConnectionActivated(this);
  }

  /** legacy 会话的明文 JSON 入站:与加密期 _dispatch 同语义(client/time 计时,
   *  其余走 MessageRouter;音频等上行二进制 legacy 客户端不发,直接忽略)。 */
  private handleLegacyFrame(data: Buffer, isBinary: boolean): void {
    if (isBinary) return; // legacy 客户端无上行二进制
    let msg: any;
    try {
      msg = JSON.parse(data.toString("utf8"));
    } catch {
      return;
    }
    const t = msg?.type;
    if (t === "client/hello") return; // 重复 hello 直接忽略(不断连)
    if (t === "client/state") {
      // 设备上报延迟参数(MA PlayerStatePayload,client→server)。此前完全没解析。
      this.applyClientState(msg?.payload ?? {});
      return;
    }
    if (t === "client/time") {
      this.respondServerTime(msg?.payload ?? {});
      return;
    }
    if (t === "client/goodbye") {
      // 真机(sendspin-cpp)会用 goodbye 踢掉第二个 server(reason=another_server):
      // 必须打日志,否则 reason 只能靠抓包才看得见(2026-09-17 ESPHome 真机联调教训)。
      const reason = String((msg?.payload as any)?.reason ?? "");
      this.server.log("warn", `client/goodbye from ${this.clientId ?? "?"}: ${JSON.stringify(msg?.payload ?? {})}`);
      // spec:another_server/shutdown/user_request/unpaired/unauthorized/
      // pairing_required → SHOULD NOT auto-reconnect(之前无脑 60s 重拨,
      // 与设备"切换 server"打架,形成 dial→踢→重拨死循环)。记入抑制表,
      // 手动 dial 清除(运营商明确意图)。restart/concurrent_attempt 不抑制。
      //
      // ⚠️ 抑制带 TTL(NO_REDIAL_TTL_MS):硬断电留下的僵尸连接让「重新上线即被
      //    another_server 踢」变得常见,永久拉黑等于设备再也回不来(2026-09-25)。
      if (this.dialed && this.dialHost && ["another_server", "shutdown", "user_request", "unpaired", "unauthorized", "pairing_required"].includes(reason)) {
        this.server.suppressRedial(this.dialHost, this.dialPort, reason);
        this.server.log("warn", `auto-redial suppressed ${Math.round(NO_REDIAL_TTL_MS / 60000)}min for ${this.dialHost}:${this.dialPort} (goodbye: ${reason});手动 dial 可立即恢复`);
      }
      try { this.ws.close(); } catch { /* ignore */ }
      return;
    }
    void this.server.router.handle(t, { ...(msg?.payload ?? {}), _conn: this });
  }

  /** 解析 `client/state` 的设备上报参数(P1 对齐 MA)。
   *
   *  payload 形状(MA `PlayerStatePayload`):
   *    { player: { output_delay_ms, required_lead_time_ms, min_buffer_ms,
   *                supported_commands, format } }
   *
   *  ⚠️ 这条消息此前**根本没有解析分支** —— 设备报什么都不看,send_ahead 硬编码
   *  800ms。设备(ESP32 sendspin-cpp)重启后 1-2s 内即上报,解析后 send_ahead
   *  才真正贴合本设备能力;未上报前保持缺省(向后兼容旧固件)。
   *
   *  2026-09-24 补齐 spec 三字段(`available` / `state` / `buffer_capacity`),
   *  并用真机 RAW 实测校正了**取值层级**:
   *
   *  真机(ESPHome 2026.9.0 / esp32-player-meet)实发 payload 为
   *    `{"state":"synchronized","player":{"volume":53,"muted":false,"static_delay_ms":0}}`
   *  —— `state` 在**根层**,而 `output_delay_ms` / `required_lead_time_ms` /
   *  `min_buffer_ms` / `available` / `buffer_capacity` **都不发**。
   *  也就是说:该固件下三个延迟量永远是缺省值(此前日志里的 `=0ms` 是缺省,
   *  不是设备真的上报了 0),`send_ahead` 一直走保守缺省。故 state/available
   *  一律**根层优先、player 层回落**,两个位置都读。
   *
   *  仍保持「未上报即不门控」的兼容语义,避免砸掉不发这些字段的旧固件。 */
  private applyClientState(payload: any): void {
    const root = payload && typeof payload === "object" ? payload : null;
    if (!root) return;
    const p = root.player && typeof root.player === "object" ? root.player : root;
    const num = (v: any): number | null => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? n : null;
    };
    const od = num(p.output_delay_ms);
    const rl = num(p.required_lead_time_ms);
    const mb = num(p.min_buffer_ms);
    if (od !== null) this.outputDelayMs = od;
    if (rl !== null) this.requiredLeadTimeMs = rl;
    if (mb !== null) this.minBufferMs = mb;
    // [2026-12-05 P0] 设备可选的缓冲时长上限（µs，对齐 MA `max_duration_us`）。
    // 多数 ESPHome 固件不发，保持缺省 30s；钳到 1s..60s，避免异常值把闸关死/放开。
    const md = num(root.max_duration_us ?? p.max_duration_us);
    if (md !== null && md > 0) {
      this.maxBufferDurationUs = Math.min(Math.max(Math.round(md), 1_000_000), 60_000_000);
    }
    // 设备输出链路固有延迟:真机报在 player 层 `static_delay_ms`(缺省 0)。
    const sd = num(p.static_delay_ms);
    if (sd !== null && od === null) this.outputDelayMs = sd;
    // 2026.10 固件(sendspin-cpp 0.9.3, spec 1.0):supported_commands 从 hello 的
    // player@v1_support 挪到 client/state 的 player 对象(hello 只剩
    // supported_formats/buffer_capacity)。不合并 ⇒ supportedCommands 恒空 ⇒
    // sendPlayerCommand 恒拒发,音量/静音永远下不去(API 仍成功,表象=前端拖了没反应)。
    if (Array.isArray(p.supported_commands)) {
      const before = this.supportedCommands.length;
      for (const c of p.supported_commands) {
        if (typeof c === "string" && c && !this.supportedCommands.includes(c))
          this.supportedCommands.push(c);
      }
      if (this.supportedCommands.length > before && this.supportedCommands.includes("volume")) {
        // 首次学到音量命令能力:立即补发权威音量(重连后恢复存档值,spec MUST NOT
        // assume 重连后音量不变)。
        try {
          if (typeof this.clientId === "string") {
            const g = this.server.group(this.clientId);
            if (g) this.server.syncVolume(g);
          }
        } catch {
          /* 组可能尚不存在,忽略 */
        }
      }
    }
    // ---- spec 三字段:根层优先,player 层回落(设备可能只发其中一部分) ----
    const availVal = root.available ?? p.available;
    if (typeof availVal === "boolean") {
      if (availVal) this.clientUnavailableSinceMs = 0;
      else if (this.clientAvailable !== false) this.clientUnavailableSinceMs = Date.now();
      this.clientAvailable = availVal;
    }
    const stateVal = root.state ?? p.state;
    if (typeof stateVal === "string" && stateVal) {
      this.clientSyncState = stateVal;
      this.noteSyncState(stateVal);
    }
    const first = !this.stateReported;
    this.stateReported = true;
    // 只读诊断计数:设备是否上报遥测(无需额外日志,现有下方日志已覆盖每条)。
    this.diagState().clientStateCount += 1;
    // 首次上报打**完整原始 payload**(截断 600B):排查「设备到底报了什么」
    // 时不必再改代码重编。设备只在状态变化时才发,量可控。
    if (first) {
      let raw = "";
      try {
        raw = JSON.stringify(payload).slice(0, 600);
      } catch {
        raw = "<unserializable>";
      }
      this.server.log("info", `client/state RAW (first) from ${this.clientId ?? "?"}: ${raw}`);
    }
    this.server.log(
      "info",
      `client/state from ${this.clientId ?? "?"}${first ? " (first)" : ""}: ` +
      `output_delay=${this.outputDelayMs}ms required_lead=${this.requiredLeadTimeMs}ms ` +
      `min_buffer=${this.minBufferMs}ms buffer_capacity=${this.bufferCapacityBytes}B ` +
      `max_duration=${this.maxBufferDurationUs}us ` +
      `available=${this.clientAvailable} state=${this.clientSyncState}`,
    );
    recordSendspinDebug("wire.client_state", "client/state 设备上报字段", {
      state: this.clientSyncState,
      available: this.clientAvailable,
      bufferCapacity: this.bufferCapacityBytes,
      outputDelayMs: this.outputDelayMs,
      requiredLeadMs: this.requiredLeadTimeMs,
      minBufferMs: this.minBufferMs,
      first,
    });
  }

  /** 解析 `client/hello` 里的设备缓冲容量(`player@v1_support.buffer_capacity`)。
   *
   *  真机实发(ESPHome 2026.9.0 / esp32-player-meet):
   *    `"player@v1_support": { supported_formats: [...], buffer_capacity: 1600000,
   *                            supported_commands: ["volume","mute"] }`
   *  另兼容 `player_support`(非 v1 legacy 键名)与顶层 `buffer_capacity`。
   *  单位是 **byte**(对照 aiosendspin `BufferTracker(capacity_bytes=...)`)。
   *  解析到就记一条日志 —— 档位是否需要被钳制,全看这个数。 */
  private parseHelloCapacity(payload: any): void {
    const n = parseHelloBufferCapacity(payload);
    if (n <= 0) return;
    this.bufferCapacityBytes = n;
    this.server.log(
      "info",
      `client/hello: device buffer_capacity=${n} bytes ${this.clientId ?? "?"}`,
    );
  }

  /** 解析 `client/hello` 里的设备**命令能力**(`player@v1_support.supported_commands`)。
   *
   *  与缓冲容量同一个 hello 段落、同一套键名兼容规则(见 `parseHelloBufferCapacity`)。
   *  解析到就记日志:它会决定这台设备的音量/静音走**设备命令**还是**编码增益**,
   *  「改了音量要等 30s 才生效」的现场排查第一眼就要看这行。 */
  private parseHelloCommands(payload: any): void {
    const cmds = parseHelloSupportedCommands(payload);
    this.supportedCommands = cmds;
    if (cmds.length > 0) {
      this.server.log(
        "info",
        `client/hello: device supported_commands=${JSON.stringify(cmds)} ${this.clientId ?? "?"}` +
          (this.supportsCommand("volume") && this.supportsCommand("mute")
            ? "(音量/静音走 server/command,设备输出级实时生效)"
            : "(缺少 volume/mute,音量回退编码增益)"),
      );
    }
  }

  /** 解析 `client/hello` 里的设备**格式能力**(`player@v1_support.supported_formats`)。
   *
   *  与缓冲容量/命令能力同一个 hello 段落、同一套键名兼容规则。取到的
   *  `max(sample_rate)` 落 `player_output_configs.probed_rate`(键 `sendspin:<clientId>`),
   *  供设置面板「设备自动上报」回显 + 出流侧目标采样率裁决(batch48 第一步)。
   *  记账失败**只记日志**:探测是增值功能,绝不能因为记不下来就把设备拒之门外。 */
  private parseHelloFormats(payload: any): void {
    const fmt = parseHelloSupportedFormats(payload);
    if (fmt.maxSampleRate <= 0) return;
    this.announcedSampleRate = fmt.maxSampleRate;
    const clientId = this.clientId;
    if (!clientId) {
      this.server.log(
        "info",
        `client/hello: device sample_rate=${fmt.maxSampleRate}Hz codecs=${JSON.stringify(fmt.codecs)}`,
      );
      return;
    }
    try {
      const changed = recordProbedRate(`sendspin:${clientId}`, fmt.maxSampleRate);
      this.server.log(
        "info",
        `client/hello: device sample_rate=${fmt.maxSampleRate}Hz codecs=${JSON.stringify(fmt.codecs)} ${clientId}` +
          (changed ? "(已记入播放器采样率配置)" : ""),
      );
    } catch (e: any) {
      this.server.log("warn", `client/hello: 采样率记账失败 ${clientId}: ${e?.message || e}`);
    }
  }

  /** 设备**同步状态变化**时的显式日志(spec `client/state.state`)。
   *
   *  真机只在状态**翻转**时才发 `client/state`,故这里的变化日志等价于一份
   *  「失步/恢复」时间线 —— 排查「播放中偶发卡顿」时,以往只能靠设备侧
   *  ESPHome 日志(WorkBuddy/opencode 侧拿不到),现在服务端即可自证。
   *  spec 语义:`error` = 失步(客户端应静音)、`synchronized` = 已恢复。 */
  private noteSyncState(next: string | null): void {
    if (next === this.lastLoggedSyncState) return;
    this.lastLoggedSyncState = next;
    if (next === "error") {
      this.server.log("warn", `client/state: device reported SYNC LOST (state=error) ${this.clientId ?? "?"}`);
    } else if (next === "synchronized") {
      this.server.log("info", `client/state: device reports synchronized ${this.clientId ?? "?"}`);
    }
  }

  /** 设备此刻是否愿收流(spec `available`)。
   *
   *  ⚠️ 只在设备**明确上报过** `available` 时才启用门控 —— `null`(从未上报,
   *  如 legacy 明文固件)一律返回 true,保持既有行为,绝不因新增门控砸掉旧设备。
   *  另设 3s 超时兜底:设备报 `available:false` 后若迟迟不转 true(固件卡死 /
   *  漏发状态翻转),超时后照常推流 —— 宁可冒设备丢帧的风险,也不要永久无声。 */
  clientWantsStream(): boolean {
    if (this.clientAvailable !== false) return true;
    if (this.clientUnavailableSinceMs > 0 && Date.now() - this.clientUnavailableSinceMs > 3000) {
      return true;
    }
    return false;
  }

  /** 采样 ws 发送侧堆积,判定「设备已不再消费」(开环检测)。
   *
   *  由 HEARTBEAT_INTERVAL_MS 心跳轮每 10s 调一次(见 constructor),**不新增定时器**。
   *  独立调用也安全(纯读取 + 计数,不做任何流操作)。 */
  sampleSinkHealth(): void {
    const now = Date.now();
    const wsAny = this.ws as any;
    this.lastBufferedAmount = typeof wsAny?.bufferedAmount === "number" ? Number(wsAny.bufferedAmount) : 0;
    this.lastSampleAt = now;
    recordSendspinDebug("sink.sample", "sink 采样(设备侧 socket 排队字节)", {
      buffered: this.lastBufferedAmount,
      health: this.sinkHealth,
      windows: this.sinkStallWindows,
      level: this.sinkRecoveryLevel,
    });
    // ① 建连宽限:握手 / 首帧期间本就不该判。
    if (now - this.connectedAt < SINK_WATCH_CONNECT_GRACE_MS) return;
    // ② 起播预填充窗口豁免:灌水位期间一律不判。注意设备不消费时 pump 会**一直**
    //    停在 fill 模式(`depthUs` 是服务端自己的游标,照实时推进),若不设硬回退
    //    就永远 arm 不上 —— 那恰恰就是本故障形态。故 60s 后无条件 arm。
    if (!this.sinkWatchArmed) {
      const grp = this.group;
      const settled = grp ? peekPump(grp)?.prefillSettled === true : false;
      if (!settled && now - this.connectedAt < SINK_WATCH_PREFILL_MAX_MS) return;
      this.sinkWatchArmed = true;
    }
    // ③ 排空过 ⇒ 设备还在消费,这一窗不能算数(清窗重计)。
    if (this.lastBufferedAmount < this.sendPauseExitBytes()) {
      this.sinkStallWindows = 0;
      if (this.sinkHealth !== "ok") {
        this.sinkHealth = "ok";
        this.sinkStalledSinceMs = 0;
        // 设备已经排空 ⇒ 这一场开环结束、阶梯归零(下次再卡从 L0 重新走)。
        // 不归零的话,下一场故障会带着上一次留下的 level 起跳,直接跳到 L2 重启。
        if (this.sinkRecoveryLevel !== 0) {
          this.sinkRecoveryLevel = 0;
          this.sinkLastRecoveryAt = 0;
        }
      }
      return;
    }
    // ④ 中间带(16KB~32KB)既不累加也不清窗,避免阈值附近反复横跳误报。
    if (this.lastBufferedAmount <= this.sendPauseEnterBytes()) return;
    this.sinkStallWindows += 1;
    if (this.sinkStallWindows < SINK_STALL_WINDOWS) return;
    // ④ 已经判过 stalled 之后,每窗都要走到这里 —— 故障态的队列**永不回落**,
    //    永远走不回 ③ 的清窗分支,所以不能「判过就 return」。自愈阶梯改由
    //    「已 stall 了多久」驱动:满 SINK_RECOVERY_STEP_MS 才把组再往上推一格。
    //    (旧实现在这里直接 return,导致 escalateSinkRecovery 全程只被调过一次,
    //     L1 探针与 L2 重启全是死代码 —— 4.0.86 修复。)
    if (this.sinkHealth === "stalled") {
      // 阶梯节奏(锚点是 sinkStalledSinceMs)—— 注意**按「当前处于哪一级」取等待量**,
      // 不是一律等满:判出来那次(L0)立刻走,之后每级各自等满自己的档期。
      //   当前 level 0 → L0 告警   : 判出来的那一窗就发
      //   当前 level 1 → L1 探针   : 再等满 STEP_MS
      //   当前 level ≥2 → L2 重启  : 再等满 STEP_MS + L2_MS(中间每窗都会走到这里,
      //                              到点才 escalate,所以「已到顶」那条告警不会每 5s 刷一遍)
      const lv = this.sinkRecoveryLevel;
      const need = lv === 0 ? 0 : lv === 1 ? SINK_RECOVERY_STEP_MS : SINK_RECOVERY_STEP_MS + SINK_RECOVERY_L2_MS;
      if (now - this.sinkStalledSinceMs < need) return;
      this.group?.escalateSinkRecovery(this);
      return;
    }
    this.sinkHealth = "stalled";
    this.sinkStalledSinceMs = now;
    recordSendspinDebug("sink.stalled", "开环判定设备停摆", { buffered: this.lastBufferedAmount });
    this.group?.escalateSinkRecovery(this);
  }

  private beginHandshake(clientInitText: string, payload: any): void {
    if (!payload || payload.version !== PROTOCOL_VERSION)
      return this.fail("unsupported protocol version");
    const suite = payload.suite;
    if (suite && suite !== DEFAULT_SUITE) return this.fail(`unsupported suite: ${suite}`);
    const clientId = payload.client_id;
    if (typeof clientId !== "string" || clientId.length === 0) return this.fail("missing client_id");
    let clientPub: Uint8Array;
    try {
      clientPub = b64urlDecode(clientId);
      if (clientPub.length !== 32) throw new Error("bad length");
    } catch {
      return this.fail("invalid client_id (must be 43-char base64url X25519 pubkey)");
    }

    this.clientId = clientId;
    this.id = clientId;
    const serverInitText = JSON.stringify({
      type: "server/init",
      payload: { server_id: this.server.serverId, version: PROTOCOL_VERSION },
    });
    this.clientInitText = clientInitText;
    this.serverInitText = serverInitText;
    this.hsRemotePub = new Uint8Array(clientPub);
    // 有配对记录 → 长配对 PSK(lt) 建会话;无 → pairing PSK(默认 sentinel,sn)。
    // 记录按 client/init 的 client_id 查找(客户端此时已自报身份)。
    const rec = this.server.pairingStore?.getRecord(clientId);
    const pskHex = rec?.pskHex ?? Buffer.from(this.server.pairingPsk).toString("hex");
    const category = rec ? "lt" : "sn";
    this.handshakePskCategory = category;
    const prologue = new Uint8Array(
      Buffer.concat([Buffer.from(clientInitText, "utf8"), Buffer.from(serverInitText, "utf8")]),
    );
    this.noise = asInitiator({
      suite: DEFAULT_SUITE,
      localStaticPriv: this.server.identity.privateKey,
      remoteStaticPub: clientPub,
      prologue,
      psk: Buffer.from(pskHex, "hex"),
    });
    this.phase = "handshake";

    // server/init 紧跟 msg1(中间不等客户端,见参考 run_handshake_server)。
    this.sendCleartext(serverInitText);
    const msg1Pt = handshakePayload1(pskHex, category);
    this.msg1Pt = msg1Pt;
    const msg1Ct = this.noise!.writeMessage(msg1Pt);
    this.sendCleartext("noise/handshake", { data: b64urlEncode(msg1Ct) });
  }

  /** Sentinel Fallback 后的凭证失配标记:有配对记录但客户端用 sentinel 进来。
   *  按 spec 保持空 activities(不注册 peer、不给播放),等重新配对。 */
  sentinelMismatch = false;

  /** beginHandshake 实际发出的 msg1 明文载荷(原文重放用,见 trySentinelFallback)。 */
  private msg1Pt?: Uint8Array;

  /** Sentinel Fallback 验证:成功返回 true(会话已切换为 sentinel,标记失配)。 */
  private trySentinelFallback(msg2Ct: Uint8Array): boolean {
    try {
      const eph = this.noise?.ephemeralPriv;
      if (!eph || !this.hsRemotePub || !this.clientInitText || !this.serverInitText || !this.msg1Pt)
        return false;
      const prologue = new Uint8Array(
        Buffer.concat([Buffer.from(this.clientInitText, "utf8"), Buffer.from(this.serverInitText, "utf8")]),
      );
      const fb = asInitiator({
        suite: DEFAULT_SUITE,
        localStaticPriv: this.server.identity.privateKey,
        remoteStaticPub: this.hsRemotePub,
        prologue,
        psk: Buffer.from(SENTINEL_PSK_HEX, "hex"),
        ephemeralPriv: eph,
      });
      // 关键:重放**原始 msg1 载荷字节**(beginHandshake 实际发出的那份,含 lt 的
      // psk_id/类别)。客户端 hash 进对称状态的就是这份字节;若换用 sentinel 派生
      // 载荷重算,hash 必分叉,msg2 永远验不过(实测 invalid tag)。载荷是明文吸收,
      // 密钥侧传 sentinel psk 即可与客户端 mix_psk(SENTINEL) 对齐。
      fb.writeMessage(this.msg1Pt);
      fb.readMessage(msg2Ct);
      this.noise = fb;
      this.handshakePskCategory = "sn";
      this.sentinelMismatch = true;
      this.handshakeDone = true;
      this.phase = "ready";
      this.server.log("warn", `sentinel fallback: ${this.clientId} 丢了配对记录,保持未配对(需重新配对才给播放)`);
      this.sendJson("server/hello", { name: this.server.serverName });
      return true;
    } catch {
      return false;
    }
  }

  private completeHandshake(dataB64: string): void {
    let msg2Ct: Uint8Array;
    try {
      msg2Ct = typeof dataB64 === "string" ? b64urlDecode(dataB64) : new Uint8Array();
    } catch {
      return this.fail("malformed noise message 2 payload encoding");
    }
    let payload: Uint8Array;
    try {
      payload = this.noise!.readMessage(msg2Ct);
    } catch {
      // Sentinel Fallback(见 spec connection.md):服务端引用了长配对 PSK,但
      // 客户端已丢失记录 → 它会用 sentinel 发 msg2。用 sentinel 把同一 msg2
      // 再验一次(复用原 ephemeral,EE 才能对上);成功即"凭证失配"信号成立。
      if (this.handshakePskCategory === "lt" && this.trySentinelFallback(msg2Ct)) return;
      return this.fail("noise message 2 failed authentication");
    }
    this.handshakeDone = true;
    this.phase = "ready";
    this.pairingActivations = 0; // 新握手,配对计数清零
    this.server.log("info", `handshake ok: ${this.clientId}`);
    // 长配对 PSK 会话:刷新记录活跃时间。
    if (this.handshakePskCategory === "lt" && this.clientId) {
      void this.server.pairingStore?.touchRecord(this.clientId);
    }
    // server/hello (加密)
    this.sendJson("server/hello", { name: this.server.serverName });
  }

  // ---- 加密期收发 ----

  private _onMore(plain: Uint8Array): void {
    if (this.reasm === null) {
      this.reasmType = plain[1] ?? 0;
      this.reasm = Buffer.from(plain.subarray(2));
    } else {
      this.reasm = Buffer.concat([this.reasm, plain.subarray(1)]);
    }
  }
  private _onEnd(plain: Uint8Array): void {
    if (this.reasm === null) return;
    this.reasm = Buffer.concat([this.reasm, plain.subarray(1)]);
    const body = new Uint8Array(Buffer.concat([Buffer.from([this.reasmType]), this.reasm]));
    this.reasm = null;
    this._dispatch(body);
  }
  private _dispatch(body: Uint8Array): void {
    if (body[0] === BIN_JSON) {
      const m = unpackJsonBody(body);
      // re-handshake 期间只收握手与 hello/activate(见 spec),应用消息暂禁。
      if (this.rehandshaking) {
        if (m.type === "noise/handshake") {
          this.onRehandshakeMsg2(m.payload?.data);
          return;
        }
        if (m.type === "client/hello") {
          this.onClientHello(m.payload);
          return;
        }
        return;
      }
      if (m.type === "noise/handshake") return; // 非 re-handshake 期忽略
      if (m.type === "client/hello") {
        this.onClientHello(m.payload);
        return;
      }
      if (m.type === "client/time") {
        this.respondServerTime(m.payload);
        return;
      }
      if (m.type === "client/state") {
        // 设备上报延迟参数(加密/Noise 路径,与 legacy 同语义)。
        this.applyClientState(m.payload ?? {});
        return;
      }
      if (m.type === "pair/abort" || m.type.startsWith("client/pair")) {
        void this.server.pairing?.onPairMessage(this, m.type, m.payload ?? {});
        return;
      }
      void this.server.router.handle(m.type, { ...m.payload, _conn: this });
    }
    // 其它二进制(音频/artwork 等)当前无上行。
  }

  private onClientHello(payload: any): void {
    this.clientHello = payload ?? {};
    const hello: Record<string, any> = this.clientHello ?? {};
    // 未配对会话(sn/pr)只能激活 pairing:给 playback 会被真客户端 _apply_activation
    // 判 pairing_required(未配对访问不可行)→ 立刻 client/goodbye 断开;而 REST
    // /pairing/start 又要求客户端在线 ⇒ 二者互锁,新设备首次配对永远走不通
    // (2026-10-25 用 aiosendspin 10.2.1 实测:server activation rejected(pairing_required))。
    if (this.needsPairingActivation()) {
      this.roles = [];
      this.name = typeof hello.name === "string" ? hello.name : (this.clientId ?? "");
      this.codec = negotiateCodec(payload, this.server.preferredCodec);
      this.parseHelloCapacity(hello);
      this.parseHelloCommands(hello);
      this.parseHelloFormats(hello);
      if (this.legacy) {
        // legacy 明文连接没有 Noise 会话,CPace 无从绑定 ⇒ 配对不可用。失配态只能空激活。
        this.server.log("warn", `credential mismatch held: ${this.clientId} (legacy 明文不支持配对,空激活)`);
        this.sendJson("server/activate", { activities: [], active_roles: [] });
        return;
      }
      const why = this.handshakePskCategory === "pr" ? "配对令牌会话" : "未配对";
      // 只登记身份:配对中不给 peer、不碰组音量,但 REST 与 PairingCoordinator 都要
      // 按 clientId 取到这条连接(runStaticRound 等内部流程走 server.clients)。
      this.server.onConnectionPairing(this);
      const opened = this.server.pairing?.openWindow(this) ?? false;
      const tail = opened ? "已激活 pairing,未配对不给播放" : "无可自动开的配对窗,空激活挂起";
      if (this.sentinelMismatch) {
        // 有配对记录却用 sentinel 进来:即便配对编排没挂上也必须空激活(旧口径),
        // 文案保留 credential mismatch held —— 运维按这句查「设备丢了记录」。
        this.server.log("warn", `credential mismatch held: ${this.clientId} (${tail})`);
      } else {
        this.server.log("warn", `pairing hold: ${this.clientId} ${why}(${tail})`);
      }
      if (!opened) {
        // 客户端没报可用的码配对方法(或编排未挂):按 spec 挂空激活(不注册 peer、
        // 不给播放),等运营商从 REST 显式选方法 start。
        this.sendJson("server/activate", { activities: [], active_roles: [] });
        return;
      }
      return;
    }
    const supported = Array.isArray(hello.supported_roles) ? hello.supported_roles : [];
    this.roles = negotiateRoles(supported);
    this.name = typeof hello.name === "string" ? hello.name : (this.clientId ?? "");
    this.codec = negotiateCodec(payload, this.server.preferredCodec);
    this.server.log("info", `activated ${this.clientId} name=${this.name} roles=${this.roles.join(",")} codec=${this.codec}`);
    this.parseHelloCapacity(hello);
    this.parseHelloCommands(hello);
    this.parseHelloFormats(hello);
    this.sendJson("server/activate", { activities: ["playback"], active_roles: this.roles });
    // spec MUST:首次 activate 后立即下发 group/update(真实客户端如 sendspin-cpp
    // 在收到它之前不认 server;此前从没发过,ESPHome 真机 ~30s 后 goodbye 离开)。
    this.sendGroupUpdate();
    this.activatedAt = Date.now();
    this.server.onConnectionActivated(this);
  }

  /** 本连接是否只能「配对、不播放」。
   *  没有配对记录库(pairingStore 为 null)时一律按旧行为放行:测试服与纯 legacy
   *  部署没有配对概念。lt 是唯一可直接播放的加密会话;pr(配对令牌会话)恒需配对;
   *  sn 需看运营商是否手工批准了未配对访问。
   *  **凭证失配优先**:有记录却用 sentinel 进来的设备一律不许播放,哪怕配对编排
   *  还没挂上(那时退化为空激活)——否则「删掉记录重连」就能绕过配对白拿播放权。 */
  private needsPairingActivation(): boolean {
    // 凭证失配最高优先:有记录却用 sentinel 进来 ⇒ 一律不许播放(否则删记录重连
    // 就能白拿播放权),与是否挂了配对编排、是否 legacy 无关。
    if (this.sentinelMismatch) return true;
    if (this.legacy) return false;
    const store = this.server.pairingStore;
    if (!store) return false;
    if (this.handshakePskCategory === "lt") return false;
    if (!this.server.pairing) return false; // 无配对编排:按旧行为放行
    if (this.handshakePskCategory === "pr") return true;
    return !this.clientId || !store.isApproved(this.clientId);
  }

  private respondServerTime(payload: any): void {
    // nowUs() 是 bigint(JSON 序列化直接炸,之前收到 client/time 必崩,见 pairE2E):
    // 线上改为 Number(微秒,53 位内安全约 285 年)。
    this.sendJson("server/time", {
      client_transmitted: payload?.client_transmitted ?? 0,
      server_received: Number(nowUs()),
      server_transmitted: Number(nowUs()),
    });
  }

  // ---- 出站 ----

  private sendCleartext(type: string, payload?: Record<string, any>): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    if (typeof type === "string" && type.includes("server/init")) {
      this.ws.send(type);
      return;
    }
    this.ws.send(JSON.stringify({ type, payload: payload ?? {} }));
  }

  sendJson(type: string, payload?: Record<string, any>): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    // legacy 客户端只认 TEXT 明文 JSON(无 Noise):加密帧它们解析不了。
    if (this.legacy) {
      this.ws.send(JSON.stringify({ type, payload: payload ?? {} }));
      return;
    }
    this._sendPlain(packJsonBody({ type, payload: payload ?? {} } as JsonMessage));
  }
  sendBinary(body: Uint8Array): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    // legacy:单帧 RAW BINARY 直发(不分片;opus 20ms 包本来就小)。
    if (this.legacy) {
      this.ws.send(Buffer.from(body), { binary: true });
      return;
    }
    this._sendPlain(body);
  }
  /** 下发一帧音频。
   *
   *  两种路径：
   *   - **未启用投递闸**（无桥 / 设备未宣告容量 / 纯 sendspin 组）⇒ 立即发送，与旧版逐字一致；
   *   - **启用** ⇒ 入队后立刻尝试出队（`pumpMemberQueue` 同步跑一轮，装得下就当场发出）。
   *
   *  `baseTsUs` 是**内容轴**时间戳（不含 `sendspinDelayUs` 补偿），只用于记账与
   *  「不超过桥游标」判定；实际下发的仍是 `tsUs`（已补偿），保证设备侧行为不变。
   *  不传时视为同一值（无补偿成员）。 */
  sendAudio(tsUs: bigint, codecData: Uint8Array, baseTsUs?: bigint, durUs = BRIDGE_GEN_LOSS_FRAME_US): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    // [R4] 可听时刻已过的帧在入队前就丢：设备收到也只会判 late(或立刻吐字节)，
    // 留着只会占容量/前沿记账，并把真正的迟到统计埋掉。不重传(协议无序号)。
    if (this.frameAlreadyLate(tsUs)) {
      this.lateDropped++;
      const now = Date.now();
      if (now - this.lastLateDropLogAt > 30_000) {
        this.lastLateDropLogAt = now;
        this.server.log(
          "warn",
          `sendspin 丢弃迟到帧 累计=${this.lateDropped} client=${this.clientId ?? ""} ` +
            `tsVsNowMs=${Math.round((Number(tsUs) - now * 1000) / 1000)}`,
        );
      }
      this.emitDirectTick();
      return;
    }
    // 10s 窗口统计(只读):即使被门控挡住、一帧都没发,也要周期性落 gate-stat。
    this.diagFlush();
    this.emitDirectTick();
    if (!this.audioGateOn()) {
      this._sendAudioNow(tsUs, codecData);
      return;
    }
    if (!this.audioGateLogged) {
      this.audioGateLogged = true;
      this.server.log(
        "info",
        `[pump][gate] 启用逐成员投递闸 cap=${this.bufferCapacityBytes}B ` +
          `prefill=${this.group?.prefillWantedMsCache ?? 0}ms B=${(this.group?.bridgeTrimCursorUs?.() ?? 0n).toString()} ` +
          `client=${this.clientId ?? ""}`,
      );
    }
    this.audioQueue.push({ tsUs, baseTsUs: baseTsUs ?? tsUs, durUs, data: codecData });
    this.audioQueueBytes += codecData.length;
    // 队列内存上限 = capacity×3（方案不变式 7）：逼近只丢最旧并计数，绝不无界增长。
    const capQ = this.bufferCapacityBytes * 3;
    while (this.audioQueueBytes > capQ && this.audioQueue.length > 1) {
      const drop = this.audioQueue.shift()!;
      this.audioQueueBytes -= drop.data.length;
      this.droppedByQueueCap++;
      const now = Date.now();
      if (now - this.audioGateLogAt > 30_000) {
        this.audioGateLogAt = now;
        this.server.log(
          "warn",
          `sendspin 投递队列超上限(>${capQ}B)丢弃最旧帧 累计=${this.droppedByQueueCap} ` +
            `client=${this.clientId ?? ""}（设备长期不消费或消费远慢于产出）`,
        );
      }
    }
    this.pumpMemberQueue();
    if (this.audioQueue.length > 0) this.ensureAudioTimer();
  }

  /** 直连成员 tick(2026-11-28,阶段 5 观测补齐;2s 节流,**只读日志**)。
   *
   *  为什么需要:混合组里 AirPlay 设备经桥投递、泵侧 tick 已覆盖;但**直连 sendspin
   *  成员不经 `this.bridges`**,此前完全没有 tick 域 ⇒ 真机矩阵对它只能判 INVALID。
   *  这里在唯一的下发点(`sendAudio`)按同一 `ev:"tick"` 形状补一行。
   *
   *  ⚠️ 字段语义与 AirPlay 桥 tick **不完全等价**,故用 `src` 区分:
   *   - `inQueueMs` 恒 null 且 `inQueueKnown=false`:设备侧 ACK 队列在泵侧不可见,
   *     不能拿"已发前沿"冒充积压(否则会把 ~5s 的喂料前瞻误读成设备缓冲);
   *   - `issuedAheadMs` = 已下发内容前沿相对墙钟的超前量(给料前瞻,真实可测);
   *   - `droppedFrames` = `droppedByQueueCap`(投递队列超上限 late-drop,真实丢帧);
   *   - `deviceState`/`available` = 设备在 `client/state` 里自报的状态。 */
  private emitDirectTick(): void {
    const now = Date.now();
    if (now - this.directTickAt < 2000) return;
    this.directTickAt = now;
    // issuedFrontUs 是 host monotonic µs，必须与 nowUs() 相减；
    // 用 Date.now()*1000（epoch µs）会恒为负 → 字段恒 0（2026-12-05 修正）。
    const issuedAheadMs = this.diagIssuedAheadMs();
    this.server.log(
      "info",
      `sendspin-direct ${JSON.stringify({
        ev: "tick",
        src: "sendspin-direct",
        dev: this.clientId ?? this.id,
        state: this.sinkHealth === "stalled" ? "stalled" : (this.clientSyncState ?? "live"),
        inQueueMs: null,
        inQueueKnown: false,
        issuedAheadMs,
        queueFrames: this.audioQueue.length,
        queueBytes: this.audioQueueBytes,
        droppedFrames: this.droppedByQueueCap,
        droppedOversize: this.droppedOversize,
        lateDropped: this.lateDropped,
        deviceState: this.clientSyncState,
        available: this.clientAvailable,
        capacityBytes: this.bufferCapacityBytes,
        sendStallCount: this.sendStallCount,
        sendStallLastMs: this.sendStallLastMs,
        sendPaused: this.sendPaused,
        egressCatchUp: this.egressCatchUp,
      })}`,
    );
  }

  /** 投递闸是否启用。**只在组内有桥时启用**：
   *  桥组里泵会产到 30s 前瞻，设备只装得下自己的容量 —— 不设闸就是「无条件下发 + 设备拒收」；
   *  纯 sendspin 组没有桥、没有 30s 背压（`pumpHeadroomUs` 返回 null），前沿由 pacing 决定，
   *  保持旧行为以缩小改动面。
   *  MA 对照：aiosendspin 对**所有** role 都按 BufferTracker 背压，本仓只对桥组成员启用。 */
  private audioGateOn(): boolean {
    return this.bufferCapacityBytes > 0 && !!this.group && this.group.bridges.size > 0;
  }

  /** 能否再收这一帧。两道闸：
   *   ① 设备容量：已发未播字节 + 本帧 ≤ `buffer_capacity`（MA `BufferTracker` 同款语义）；
   *   ② 桥投递游标：本帧末尾 ≤ 最落后桥游标。**本仓新增**，理由见
   *      `docs/按容量投递-设计方案-20261125.md` §5.2 A：
   *      组内一致要求直连成员实收前沿 D 恰好等于桥游标 B —— D > B 会把设备已收的
   *      (B, D] 重发一遍（ts 重叠 ⇒ 重复播放），D < B 会给设备留 `(D, B]` 空洞。 */
  /** socket 背压暂停的进入阈值:按设备宣告的 buffer_capacity 自适应。
   *  固定 32KB 对自报 3.4MB 的 ESP32 过于敏感 —— 现场正常 40KB 背压就暂停，
   *  连切后持续 22s 不发。取容量的 1/8，钳在 [32KB, 256KB]。 */
  sendPauseEnterBytes(): number {
    if (this.bufferCapacityBytes <= 0) return SEND_STALL_ENTER_BYTES;
    return Math.min(
      262_144,
      Math.max(SEND_STALL_ENTER_BYTES, Math.floor(this.bufferCapacityBytes / 8)),
    );
  }

  sendPauseExitBytes(): number {
    return Math.max(SEND_STALL_EXIT_BYTES, Math.floor(this.sendPauseEnterBytes() / 2));
  }

  /** 按实时补充出口发送令牌(上限 EGRESS_BURST_US,不积攒)。
   *
   *  稳态 1.5x;`issuedAhead` 落后目标水位(设备刚连上/刚被抽干)时短时 3x,
   *  追平后立即回 1.5x。目标水位取 `prefillWantedMsCache`(与泵的预填充同源)。 */
  private refillSendBudget(): void {
    const now = Date.now();
    // [v4.15.14 对齐] 旧版没有出口限速/追赶：额度视为无限，写了就发。
    if (LEGACY_V41514) {
      this.sendBudgetUs = Number.MAX_SAFE_INTEGER;
      this.sendBudgetAtMs = now;
      return;
    }
    const dtMs = now - this.sendBudgetAtMs;
    if (dtMs <= 0) return;
    this.sendBudgetAtMs = now;
    const targetMs = this.group?.prefillWantedMsCache ?? 0;
    if (targetMs > 0) {
      const aheadMs = this.diagIssuedAheadMs();
      if (!this.egressCatchUp && aheadMs + EGRESS_CATCHUP_ENTER_MS < targetMs) {
        this.egressCatchUp = true;
      } else if (this.egressCatchUp && aheadMs >= targetMs - EGRESS_CATCHUP_EXIT_MS) {
        this.egressCatchUp = false;
      }
    } else {
      this.egressCatchUp = false;
    }
    const mult = this.egressCatchUp ? EGRESS_CATCHUP_MULTIPLIER : EGRESS_RATE_MULTIPLIER;
    this.sendBudgetUs = Math.min(
      EGRESS_BURST_US,
      this.sendBudgetUs + dtMs * 1000 * mult,
    );
  }

  private canAccept(bytes: number, baseTsUs: bigint, durUs: number): boolean {
    const endUs = baseTsUs + BigInt(Math.round(durUs));
    // 每道闸命中时记下原因(只读诊断):优先级与下方 return 顺序完全一致。
    if (this.bufferCapacityBytes > 0 && this.issuedBytes + bytes > this.bufferCapacityBytes) {
      this.lastGateBlockReason = "capacity";
      return false;
    }
    // [2026-12-05 P0] 时长闸（对齐 MA `BufferTracker.time_until_end_time_capacity`）：
    // 字节闸挡不住「码率偏低但时间已经排得很深」的情况，这里再按实收前沿限 30s。
    // [v4.15.14 对齐] 旧版没有运行时时长闸（只有配置层 30s 上限）。
    if (!LEGACY_V41514 && this.maxBufferDurationUs > 0) {
      const horizonUs = endUs > this.issuedFrontUs ? endUs : this.issuedFrontUs;
      if (horizonUs - nowUs() > BigInt(this.maxBufferDurationUs)) {
        this.lastGateBlockReason = "duration";
        return false;
      }
    }
    // [2026-11-30 30s 档] 直连成员放宽到 now+30s，桥游标(视界 8s)不动。
    // 目的：ESP32 自报 buffer_capacity≈3.4MB，需覆盖 8~10s 停读。
    // 与 0d3c0828(15s) 的区别：这里**不改** `commonSendAheadUs()`（不改全组播放轴、
    // 不重蹈现场秒级卡顿），也**不改**桥 horizon（桥设备队列实测 ~4.2s，给深了会溢出全丢）。
    // 只把直连成员「实收前沿」加深；取 max 只放宽不收紧，桥游标更深时仍以桥为准。
    // 目标 30s；实际会被容量闸(①: buffer_capacity≈3.4MB / FLAC≈120KB/s ⇒ ~25-27s)
    // 与泵 30s 前瞻自然钳住，不会真的灌满 30s。
    const b = this.group?.bridgeTrimCursorUs?.() ?? null;
    if (b !== null && b !== 0n) {
      // 切歌/建连后从 6s 起步、2s/秒平缓爬升到 30s:只削掉切歌瞬间的突发，
      // 约 12s 回到 30s 档；仍比旧的 4s+1.5x 快一倍多，避免前段被一次抖动抽干。
      const startMs = this.feedRampStartMs;
      // [v4.15.14 对齐] 旧版没有「切歌首波限幅」：直连档位恒为稳态 30s。
      const rampUs = LEGACY_V41514
        ? DIRECT_FEED_CAP_TARGET_US
        : Number.isFinite(startMs) && startMs > 0
          ? Math.min(
              DIRECT_FEED_CAP_TARGET_US,
              DIRECT_FEED_CAP_BASE_US +
                Math.floor((Math.max(0, Date.now() - startMs) * DIRECT_FEED_RAMP_US_PER_SEC) / 1000),
            )
          : DIRECT_FEED_CAP_TARGET_US;
      const directCapUs = nowUs() + BigInt(rampUs);
      const limitUs = b > directCapUs ? b : directCapUs;
      if (endUs > limitUs) {
        this.lastGateBlockReason = "bridge";
        return false;
      }
    }
    // ③ 设备侧期望水位（`prefill_buffer_ms` 档位，用户可调）：组内**统一**上界，
    //    使各成员实收前沿都贴住同一个值（相互差 <= 数帧）⇒ 取 min 时重叠极小。
    //    ⇒ 该档位实际就是「混合组改速延迟」的旋钮：设 5 秒，混合组就约 5 秒生效。
    const pfMs = this.group?.prefillWantedMsCache ?? 0;
    if (pfMs > 0 && endUs > nowUs() + BigInt(Math.round(pfMs * 1000))) {
      this.lastGateBlockReason = "prefill";
      return false;
    }
    this.lastGateBlockReason = null;
    return true;
  }

  /** 出队发送，直到设备装不下。**绝不 await / 不阻塞**：
   *  `pushFrame` 是单循环同步 await 全体成员，这里阻塞会让泵 stall ⇒
   *  `starvationUs >= STALL_GRACE_US(500ms)` 告警、`>= maxSilentDegradeUs()`(5s)
   *  直接判「编码器零产出」放弃本曲提前切歌（streamEngine.ts:2046-2053 的红线）。 */
  pumpMemberQueue(): void {
    if (this.ws.readyState !== WebSocket.OPEN) {
      this.audioQueue.length = 0;
      this.audioQueueBytes = 0;
      this.stopAudioTimer();
      this.diagUnblock(Date.now());
      return;
    }
    // 心跳/发送都会调到这里:保证被门控长期挡住时窗口仍能按时收口。
    this.diagFlush();
    let guard = 0;
    while (this.audioQueue.length > 0 && guard++ < 4096) {
      // 设备停读（零窗口/背压）时不把更多帧灌进 socket：留队等窗口恢复，
      // 避免恢复瞬间把几十秒积压一次性倾倒（2026-11-30 14:47/14:49 现场）。
      const buffered = Number((this.ws as unknown as { bufferedAmount?: number })?.bufferedAmount ?? 0) || 0;
      const dg = this.diagState();
      if (buffered > dg.maxBufferedBytes) dg.maxBufferedBytes = buffered;
      if (this.sendPaused) {
        if (buffered <= this.sendPauseExitBytes()) this.sendPaused = false;
      } else if (buffered >= this.sendPauseEnterBytes()) {
        this.sendPaused = true;
        dg.sendPauseCount += 1;
        this.server.log(
          "warn",
          `sendspin-send-pause ${JSON.stringify({
            ev: "send-pause",
            dev: this.clientId ?? this.id,
            buffered,
          })}`,
        );
      }
      if (this.sendPaused) break;
      const head = this.audioQueue[0];
      // [2026-12-05 P0] 单帧超容：编码帧不可拆分，永远装不下 ⇒ 丢弃并告警，
      // 而不是被下方容量闸永久挡住（对齐 MA `connection.py::_send_role_entry`）。
      if (this.bufferCapacityBytes > 0 && head.data.length > this.bufferCapacityBytes) {
        this.audioQueue.shift();
        this.audioQueueBytes -= head.data.length;
        this.droppedOversize += 1;
        const now = Date.now();
        if (now - this.audioGateLogAt > 30_000) {
          this.audioGateLogAt = now;
          this.server.log(
            "warn",
            `sendspin 丢弃超容帧: 帧=${head.data.length}B > 设备容量=${this.bufferCapacityBytes}B ` +
              `累计=${this.droppedOversize} client=${this.clientId ?? ""}`,
          );
        }
        this.diagUnblock(now);
        continue;
      }
      if (!this.canAccept(head.data.length, head.baseTsUs, head.durUs)) {
        // 只读诊断:按 canAccept 本轮实际命中的那道闸累计「无法出队」时长。
        this.diagMarkBlocked(this.lastGateBlockReason);
        break;
      }
      // [2026-12-05] 1.5x 实时出口节流:令牌不足就停发,等下一个 tick(250ms)再补。
      // 只影响有队列的路径(audioGateOn=true,即混合组);纯直连组走直发,行为不变。
      this.refillSendBudget();
      if (this.sendBudgetUs < head.durUs) break;
      // 任一帧成功出队 ⇒ 阻断窗口到此结束(见 diagMarkBlocked/diagFlush)。
      this.diagUnblock(Date.now());
      this.audioQueue.shift();
      this.audioQueueBytes -= head.data.length;
      this.sendBudgetUs -= head.durUs;
      this._sendAudioNow(head.tsUs, head.data);
      this.lastQueueSendAtMs = Date.now();
      const endUs = head.baseTsUs + BigInt(Math.round(head.durUs));
      this.issuedFrames.push({ endUs, bytes: head.data.length });
      this.issuedBytes += head.data.length;
      if (endUs > this.issuedFrontUs) this.issuedFrontUs = endUs;
    }
    this.prunePlayed(nowUs());
    this.checkQueueOverflowReconnect(Date.now());
    if (this.audioQueue.length === 0) {
      this.diagUnblock(Date.now());
      this.stopAudioTimer();
    }
  }

  /** [2026-12-05 P0] 队列持续拥塞 ⇒ 主动断开并（拨号连接）立即重拨。
   *
   *  判据：队列非空、且从建连/上次成功出队起连续 {@link QUEUE_OVERFLOW_RECONNECT_MS}
   *  一帧都没发出去。正常播放/预填充时只要设备腾出空间就会出队，不会命中；只有设备
   *  httpd 读线程卡死、零窗口或已半死（服务端仍能写）才会持续无出队。
   *  对齐 MA：客户端太慢不无限兜底，断开重连让设备重新走 hello/stream-start，
   *  清掉设备侧残留状态。60s 冷却用于防止链路抖动时反复断连。
   */
  private checkQueueOverflowReconnect(now: number): void {
    // [v4.15.14 对齐] 旧版没有「无出队 ⇒ 主动断开重连」。
    if (LEGACY_V41514) return;
    if (this.overflowReconnectArmed) return;
    if (this.audioQueue.length === 0) return;
    // 建连/起播预填充宽限：此时设备可能在等第一波数据，不做断连判定。
    if (now - this.connectedAt < SINK_WATCH_CONNECT_GRACE_MS) return;
    // [2026-12-05 分段水位] 设备手里还有 ≥2s 可播内容时不强断：深水位下停读期间
    //   设备仍能继续出声，先让它把缓冲播完；余量见底后下面的 30s 判据才会生效。
    if (this.diagIssuedAheadMs() > QUEUE_OVERFLOW_SAFE_RUNWAY_MS) return;
    const lastProgressAt = Math.max(this.lastQueueSendAtMs, this.connectedAt);
    if (now - lastProgressAt < QUEUE_OVERFLOW_RECONNECT_MS) return;

    const key = this.clientId ?? this.id ?? this.remoteHost;
    const last = queueOverflowReconnectAt.get(key) ?? 0;
    if (now - last < QUEUE_OVERFLOW_RECONNECT_COOLDOWN_MS) return;
    queueOverflowReconnectAt.set(key, now);

    this.overflowReconnectArmed = true;
    const url =
      this.dialed && this.dialHost && this.dialPort > 0
        ? `ws://${this.dialHost}:${this.dialPort}/sendspin`
        : "";
    this.server.log(
      "warn",
      `sendspin 出口拥塞 ${Math.round(now - lastProgressAt)}ms 无帧出队 → 主动断开重连 ` +
        `(首拨 5s,之后 15/30/60/120s) ` +
        `client=${this.clientId ?? "?"} queue=${this.audioQueue.length}帧/${this.audioQueueBytes}B ` +
        `buffered=${this.lastBufferedAmount}B sendPaused=${this.sendPaused} gate=${this.lastGateBlockReason ?? "-"} ` +
        `dialed=${this.dialed}${url ? ` url=${url}` : " (客户端拨入,等设备自连)"}`,
    );
    try {
      this.stopAudioTimer();
    } catch {
      /* ignore */
    }
    try {
      this.ws.terminate();
    } catch {
      /* ignore */
    }
    if (url && typeof (this.server as any).dialPlayer === "function") {
      this.scheduleOverflowRedial(url);
    }
  }

  /** [2026-12-05 P0] 按 MA AirPlay 的 5/15/30/60/120s 梯度重拨。
   *
   *  - 每次尝试前先看同 clientId 是否已有**新**的活跃连接（设备可能已自行拨回），
   *    有则立即收手，避免双连接互相顶替；
   *  - `dialPlayer` 只有在握手+`client/state` 激活后才 resolve，失败/超时才进入下一级；
   *  - 梯度用尽后放弃（MA 在组内会继续等设备 mDNS 自行宣告，我们这里由设备固件负责）；
   *  - 定时器全部 unref，不阻止进程退出。
   */
  private scheduleOverflowRedial(url: string): void {
    const clientId = this.clientId;
    const tryAt = (index: number): void => {
      if (index >= QUEUE_OVERFLOW_REDIAL_DELAYS_MS.length) {
        this.server.log(
          "warn",
          `sendspin 拥塞重连放弃(${QUEUE_OVERFLOW_REDIAL_DELAYS_MS.length} 次): ${url}`,
        );
        return;
      }
      const delayMs = QUEUE_OVERFLOW_REDIAL_DELAYS_MS[index];
      const timer = setTimeout(() => {
        if (this.hasNewerActiveConnection(clientId)) {
          this.server.log(
            "info",
            `sendspin 拥塞重连取消: 设备已自行恢复连接 client=${clientId ?? "?"}`,
          );
          return;
        }
        this.server
          .dialPlayer(url, 15_000)
          .then(() => {
            this.server.log("info", `sendspin 拥塞重连成功(第 ${index + 1} 次): ${url}`);
          })
          .catch((e: any) => {
            this.server.log(
              "warn",
              `sendspin 拥塞重连失败(第 ${index + 1}/${QUEUE_OVERFLOW_REDIAL_DELAYS_MS.length} 次): ` +
                `${String(e?.message || e)}，下一级 ${QUEUE_OVERFLOW_REDIAL_DELAYS_MS[index + 1] ?? "放弃"}ms`,
            );
            tryAt(index + 1);
          });
      }, delayMs);
      (timer as any).unref?.();
    };
    tryAt(0);
  }

  /** 同 clientId 是否已有别的、已激活的连接（设备自行拨回的场景）。 */
  private hasNewerActiveConnection(clientId: string | null): boolean {
    if (!clientId) return false;
    const conn = (this.server as any).clients?.get?.(clientId);
    return !!conn && conn !== this && conn.ready === true;
  }

  /** 把「已播完」的记账移出（对齐 aiosendspin `BufferTracker.prune_consumed`）。
   *  `issuedFrames` 按 endUs 单调递增（ts 只增），故从头部扫。 */
  prunePlayed(now: bigint): void {
    let k = 0;
    while (k < this.issuedFrames.length && this.issuedFrames[k].endUs <= now) {
      this.issuedBytes -= this.issuedFrames[k].bytes;
      k++;
    }
    if (k > 0) this.issuedFrames.splice(0, k);
    if (this.issuedBytes < 0) this.issuedBytes = 0;
  }

  /** [R1] 作废旧时间线的「已发未播」记账(设备已收到 clear/end 边界时调用)。
   *  不清的话容量闸仍把旧帧算作占用 ⇒ 新时间线首帧被误判「装不下」而卡住。 */
  resetIssuedTimeline(): void {
    this.audioQueue.length = 0;
    this.audioQueueBytes = 0;
    this.stopAudioTimer();
    this.issuedFrames.length = 0;
    this.issuedBytes = 0;
    this.issuedFrontUs = 0n;
    this.lastGateBlockReason = null;
    // 缓冲被清空 = 一次新的起播/切歌:首波限幅从 6s 重新爬升(见 canAccept)。
    this.feedRampStartMs = Date.now();
    // 出口节流令牌一并复位:新时间线从 0.5s 突发额度起步。
    // [v4.15.14 对齐] 旧版无限速 → 直接给满额度,避免复位瞬间卡 0.5s。
    this.sendBudgetUs = LEGACY_V41514 ? Number.MAX_SAFE_INTEGER : EGRESS_BURST_US;
    this.sendBudgetAtMs = Date.now();
    this.egressCatchUp = false;
    // [2026-12-05 P0] 新时间线从「刚有进度」起算,避免把上一代的空档算进拥塞判定。
    this.lastQueueSendAtMs = Date.now();
    this.diagUnblock(Date.now());
  }

  /** [R4] 该帧的可听时刻是否已过去超过宽限。
   *  协议帧头不带 send_ahead(9B),设备按自己的 `ts - send_ahead` 出音;
   *  `send_ahead` 取组公共公式(已含 output_delay),与锚点同源。 */
  private frameAlreadyLate(tsUs: bigint): boolean {
    if (tsUs <= 0n) return false;
    const sendAheadUs = this.group?.commonSendAheadUs?.() ?? 0;
    const playUs = tsUs - BigInt(Math.max(0, Math.round(sendAheadUs)));
    return nowUs() - playUs > BigInt(LATE_FRAME_DROP_GRACE_US);
  }

  private ensureAudioTimer(): void {
    if (this.audioQueueTimer) return;
    this.audioQueueTimer = setInterval(() => this.pumpMemberQueue(), AUDIO_QUEUE_TICK_MS);
    this.audioQueueTimer.unref?.();
  }

  private stopAudioTimer(): void {
    if (this.audioQueueTimer) {
      clearInterval(this.audioQueueTimer);
      this.audioQueueTimer = null;
    }
  }

  /** 真正落 socket 的唯一出口。帧头 = 9B(1B type + 8B 微秒时间戳)，**不含 send_ahead**。
   *  ⚠️ 曾多塞 4B send_ahead(13B 头)，设备把其当成 FLAC 数据前 4 字节 → 首字节 0x00 ≠ 0xFF
   *     → 每包 `Serious error decoding FLAC file` → 完全无声。见 framing.ts packAudioChunk。 */
  private _sendAudioNow(tsUs: bigint, codecData: Uint8Array): void {
    // 只读窗口统计:发送次数/字节 + 相邻两次发送的最大间隔。`lastSendAt` 跨窗口保留,
    // 故窗口首帧的间隔由上一窗口的最后一次发送算出(需求口径)。
    const d = this.diagState();
    const now = Date.now();
    const playing = this.diagPlaying();
    if (playing) {
      if (!d.wasPlaying) {
        // 刚进入播放:不把暂停/空闲的空档算成发送间隔。
        d.wasPlaying = true;
        d.lastSendAt = 0;
      }
      if (d.lastSendAt > 0) {
        const gap = now - d.lastSendAt;
        if (gap > d.maxGapMs) {
          d.maxGapMs = gap;
          if (gap >= 400) {
            d.maxGapAt = now;
            d.gapPlaying = true;
          }
        }
      }
    } else {
      d.wasPlaying = false;
      d.lastSendAt = 0;
    }
    d.lastSendAt = now;
    d.sentFrames += 1;
    d.sentBytes += codecData.length;
    const pkt = packAudioChunk(tsUs, codecData);
    if (this.legacy) {
      this.ws.send(Buffer.from(pkt), { binary: true });
      return;
    }
    this._sendPlain(pkt);
  }

  /** 懒初始化诊断窗口状态(兼容测试里 `Object.create(prototype)` 的裸对象)。 */
  private diagState() {
    if (!this.diag) {
      this.diag = {
        windowStartMs: Date.now(),
        lastSendAt: 0,
        wasPlaying: false,
        sentFrames: 0,
        sentBytes: 0,
        maxGapMs: 0,
        maxGapAt: 0,
        gapPlaying: false,
        blockedStartMs: 0,
        blockedReason: null,
        blockedMsCapacity: 0,
        blockedMsDuration: 0,
        blockedMsPrefill: 0,
        blockedMsBridge: 0,
        maxBufferedBytes: 0,
        sendPauseCount: 0,
        clientStateCount: 0,
      };
    }
    return this.diag;
  }

  /** 「播放中」判据:组内有当前曲且未暂停。仅用于解释发送间隔,不参与门控。 */
  private diagPlaying(): boolean {
    const g = this.group;
    return !!g && !!g.current && !g.paused;
  }

  /** 开始/切换阻断计时。reason 变化时先把上一段时长记到旧原因,避免串账。 */
  private diagMarkBlocked(
    reason: "capacity" | "duration" | "bridge" | "prefill" | null,
    now = Date.now(),
  ): void {
    const d = this.diagState();
    if (!reason) return;
    if (d.blockedStartMs > 0 && d.blockedReason && d.blockedReason !== reason) {
      this.diagAccrueBlocked(d, now);
      d.blockedStartMs = now;
    } else if (d.blockedStartMs === 0) {
      d.blockedStartMs = now;
    }
    d.blockedReason = reason;
  }

  /** 成功出队 / 连接关闭:结束当前阻断段。 */
  private diagUnblock(now: number): void {
    const d = this.diagState();
    if (d.blockedStartMs > 0) this.diagAccrueBlocked(d, now);
    d.blockedStartMs = 0;
    d.blockedReason = null;
  }

  private diagAccrueBlocked(d: DirectSendDiag, now: number): void {
    if (d.blockedStartMs <= 0 || !d.blockedReason || now <= d.blockedStartMs) return;
    const ms = now - d.blockedStartMs;
    if (d.blockedReason === "capacity") d.blockedMsCapacity += ms;
    else if (d.blockedReason === "duration") d.blockedMsDuration += ms;
    else if (d.blockedReason === "bridge") d.blockedMsBridge += ms;
    else d.blockedMsPrefill += ms;
  }

  /** `bridgeTrimCursorUs() - nowUs()`,桥不存在则 null。负数 = 游标已落后墙钟。 */
  private diagBridgeCursorLeadMs(): number | null {
    const b = this.group?.bridgeTrimCursorUs?.() ?? null;
    if (b === null) return null;
    return Math.round(Number(b - nowUs()) / 1000);
  }

  private diagIssuedAheadMs(): number {
    // [2026-11-29 修指标] 必须与 issuedFrontUs 同源(host monotonic µs),
    // 旧实现拿 Date.now()*1000 相减 ⇒ 恒为 0,误判「设备缓冲永远空」。
    return Math.max(0, Math.round((Number(this.issuedFrontUs) - Number(nowUs())) / 1000));
  }

  /** 每 10s 收口一次窗口并输出 `sendspin-gate-stat`(仅在播放中/本窗口有发送时)。
   *  **只读**:不改变队列、门控或发送顺序;不 await、不阻塞。 */
  private diagFlush(): void {
    const d = this.diagState();
    const now = Date.now();
    if (now - d.windowStartMs < 10_000) return;
    // 窗口结束仍被阻断:先把 [blockStart, now] 记到当前原因,再从 now 续到下一窗口。
    if (d.blockedStartMs > 0) {
      this.diagAccrueBlocked(d, now);
      d.blockedStartMs = now;
    }
    const g = this.group;
    const playing = this.diagPlaying();
    // 只对直连 sendspin 成员输出:桥成员不是 WS 连接、不走本类;空闲时也不刷屏。
    if (playing || d.sentFrames > 0) {
      const state = this.sinkHealth === "stalled" ? "stalled" : (this.clientSyncState ?? "live");
      const stat = {
        client: this.clientId ?? this.id,
        state,
        sentFrames: d.sentFrames,
        sentBytes: d.sentBytes,
        maxSendGapMs: Math.round(d.maxGapMs),
        blockedMsCapacity: Math.round(d.blockedMsCapacity),
        blockedMsDuration: Math.round(d.blockedMsDuration),
        blockedMsPrefill: Math.round(d.blockedMsPrefill),
        blockedMsBridge: Math.round(d.blockedMsBridge),
        queueFrames: this.audioQueue?.length ?? 0,
        queueBytes: this.audioQueueBytes ?? 0,
        sendPaused: this.sendPaused,
        wsBufferedBytes: Math.round(Number((this.ws as unknown as { bufferedAmount?: number })?.bufferedAmount ?? 0) || 0),
        maxWsBufferedBytes: Math.round(d.maxBufferedBytes),
        sendPauseCount: d.sendPauseCount,
        issuedAheadMs: this.diagIssuedAheadMs(),
        bridgeCursorLeadMs: this.diagBridgeCursorLeadMs(),
        prefillMs: g?.prefillWantedMsCache ?? 0,
        clientStateSeen: this.stateReported === true,
        clientStateCount: d.clientStateCount,
        clientAvailable: this.clientAvailable,
        clientSyncState: this.clientSyncState,
      };
      this.server.log("info", `sendspin-gate-stat ${JSON.stringify(stat)}`);
      if (d.maxGapMs >= 400 && d.gapPlaying) {
        // 只保留一条 WARN/窗口(取窗口内最大间隔),避免刷屏。
        const gapEvt = {
          client: this.clientId ?? this.id,
          state,
          gapMs: Math.round(d.maxGapMs),
          at: new Date(d.maxGapAt || now).toISOString(),
          queueFrames: stat.queueFrames,
          queueBytes: stat.queueBytes,
          sendPaused: stat.sendPaused,
          wsBufferedBytes: stat.wsBufferedBytes,
          maxWsBufferedBytes: stat.maxWsBufferedBytes,
          sendPauseCount: stat.sendPauseCount,
          issuedAheadMs: stat.issuedAheadMs,
          bridgeCursorLeadMs: stat.bridgeCursorLeadMs,
          blockedMsCapacity: stat.blockedMsCapacity,
          blockedMsDuration: stat.blockedMsDuration,
          blockedMsPrefill: stat.blockedMsPrefill,
          blockedMsBridge: stat.blockedMsBridge,
          clientStateSeen: stat.clientStateSeen,
          available: this.clientAvailable,
        };
        this.server.log("warn", `sendspin-audio-gap ${JSON.stringify(gapEvt)}`);
      }
    }
    // 重置本窗口累计(阻断段已按上面结转;lastSendAt/wasPlaying 跨窗口保留)。
    d.windowStartMs = now;
    d.sentFrames = 0;
    d.sentBytes = 0;
    d.maxGapMs = 0;
    d.maxGapAt = 0;
    d.gapPlaying = false;
    d.blockedMsCapacity = 0;
    d.blockedMsDuration = 0;
    d.blockedMsPrefill = 0;
    d.blockedMsBridge = 0;
    d.maxBufferedBytes = 0;
    d.sendPauseCount = 0;
  }

  /** 新曲起播宣告流格式。真实播放器(9.x / sendspin-cpp / legacy)在收到
   *  stream/start 前会丢弃音频(无 format 不播)。codec 取连接协商结果,
   *  管线恒定 48kHz 立体声 16bit。
   *
   *  FLAC 的 codec_header 取**编码器首段的真实 STREAMINFO**
   *  (`enc.getCodecHeaderB64()`,对齐 aiosendspin 的 `transformer.get_header()`)。
   *  手工合成的 STREAMINFO 极易与 ffmpeg 实流产漂移 —— 曾把 block size 写 4096
   *  而实流是 4608、把位深写 16 而 ffmpeg 默认编 24bit,严格解码器逐帧校验失败
   *  导致「日志全绿但无声」(2026-09-17 真机两轮踩坑)。
   *  首段尚未产出时回落到合成值(值已按实测校正),首段产出后可选重发。
   *
   *  延迟调用:aiosendspin 把 stream/start **推迟到第一块音频到达时**才发
   *  (见 player/v1.py `_pending_stream_start`),正是为了拿到真实 header。
   *  `announceStream()` 保留即时发送(兼容既有流程),`announceStreamWithHeader()`
   *  供首段产出后补发。 */
  announceStream(): void {
    this.announceStreamWithHeader(this.codec === "flac" ? this.flacHeaderB64() : null);
  }

  /** 当前 FLAC codec_header:优先编码器真实首段头,回落合成值。 */
  private flacHeaderB64(): string {
    const g = this.group;
    if (g) {
      for (const m of g.members) {
        const h = g.realFlacHeaderB64(m);
        if (h) return h;
      }
    }
    return flacCodecHeaderB64();
  }

  announceStreamWithHeader(codecHeaderB64: string | null): void {
    const player: Record<string, unknown> = { codec: this.codec, sample_rate: 48000, channels: 2, bit_depth: FLAC_BIT_DEPTH };
    if (this.codec === "flac" && codecHeaderB64) player.codec_header = codecHeaderB64;
    const payload = { player };
    this.server.log("info", `announceStream -> ${JSON.stringify(payload).slice(0, 220)} legacy=${this.legacy} ws=${(this as any).ws?.readyState}`);
    this.sendJson("stream/start", payload);
  }
  /** spec MUST 的组状态:首次 activate 后立即发,字段变化时重发。
   *  未入组(idle)时按其默认组(clientId)报 stopped,给客户端稳定的组身份。 */
  sendGroupUpdate(): void {
    const g = this.group;
    // 三态对齐 MA `PlaybackStateType`:有曲目但推流挂起 = paused,
    // 让设备能区分「服务端暂停」与「断网/播完」(后两者此前都表现为 stopped)。
    const state = !g?.current ? "stopped" : g.paused ? "paused" : "playing";
    // 组状态是设备区分「暂停 / 断网 / 播完」的唯一依据,变化必须留痕(排障第一手证据)。
    this.server.log("info", `group/update -> ${state} group=${g?.name ?? this.clientId ?? ""} client=${this.clientId ?? ""}`);
    this.sendJson("group/update", {
      playback_state: state,
      group_id: g?.name ?? this.clientId ?? "",
      group_name: g?.name ?? this.name,
    });
  }

  /** 设备是否宣告支持某条 player 命令(`volume` / `mute`,见 `supportedCommands`)。 */
  supportsCommand(cmd: "volume" | "mute" | "set_static_delay"): boolean {
    return this.supportedCommands.includes(cmd);
  }

  /** 下发静态输出延迟(MA `CONF_SENDSPIN_STATIC_DELAY`,range 0-5000,immediate_apply)。
   *  与 volume/mute 同走 `server/command` 的 player 命令面,设备输出级实时生效。
   *  ⚠️ 同一道门禁:设备 `client/hello` 未宣告 `set_static_delay` 一律不发
   *  (MA `player.py:1707-1711` 门禁 + `_apply_static_delay` @1938)。
   *  返回是否真的发出(调用方据此决定是否降级)。 */
  sendStaticDelay(delayMs: number): boolean {
    if (!this.supportsCommand("set_static_delay")) return false;
    try {
      this.sendJson("server/command", {
        player: { command: "set_static_delay", delay: Math.round(delayMs) },
      });
      return true;
    } catch {
      return false;
    }
  }

  /** 下发一条 MA `server/command` 的 **player 命令**(与 `stream/start` 并列的下行控制面)。
   *
   *  协议帧(aiosendspin `models/core.py:599` `ServerCommandMessage` +
   *  `models/player.py:134` `PlayerCommandPayload`):
   *    `{ "type": "server/command",
   *       "payload": { "player": { "command": "volume", "volume": 50 } } }`
   *    `{ "type": "server/command",
   *       "payload": { "player": { "command": "mute", "mute": true } } }`
   *
   *  设备在**自己的输出级**实时应用 —— 与音频流无关,故与设备缓冲深度无关。
   *  这正是「改音量要等 30s 缓冲里那段旧增益的音频播完才生效」的根治点:
   *  MA **从不**把音量烘进 PCM(其 player 的 audio transformer 只再导出编码器)。
   *
   *  ⚠️ 门禁:spec 要求命令必须落在设备 `client/hello` 宣告的 `supported_commands`
   *  内(MA `player/v1.py:600-616` 就是 `if PlayerCommand.VOLUME not in
   *  support.supported_commands: return`)。未宣告一律不发。
   *  返回是否真的发出(调用方据此决定要不要回退编码增益)。 */
  sendPlayerCommand(
    cmd: { command: "volume"; volume: number } | { command: "mute"; mute: boolean },
  ): boolean {
    if (!this.supportsCommand(cmd.command)) return false;
    try {
      this.sendJson("server/command", { player: cmd });
      return true;
    } catch {
      return false;
    }
  }
  private _sendPlain(body: Uint8Array): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    if (body.length <= MAX_TRANSPORT_PLAINTEXT) {
      this._enc(body);
      return;
    }
    const firstCap = MAX_TRANSPORT_PLAINTEXT - 2;
    this._enc(cat([BIN_FRAGMENT_MORE, body[0]], body.subarray(1, 1 + firstCap)));
    let off = firstCap;
    while (off < body.length - 1) {
      const n = Math.min(MAX_TRANSPORT_PLAINTEXT - 1, body.length - 1 - off);
      const end = off + n >= body.length - 1;
      this._enc(cat([end ? BIN_FRAGMENT_END : BIN_FRAGMENT_MORE], body.subarray(1 + off, 1 + off + n)));
      off += n;
    }
  }
  private _enc(body: Uint8Array): void {
    let ct: Uint8Array;
    try {
      ct = this.noise!.encrypt(body);
    } catch {
      return;
    }
    this.ws.send(Buffer.from(ct));
  }

  appliedGain(): number {
    if (!this.group) return this.muted ? 0 : this.volume;
    return this.group.appliedGain(this);
  }

  private fail(reason: string): void {
    this.server.log("error", `${this.clientId ?? "(anon)"} ${reason}`);
    try {
      this.ws.terminate();
    } catch {
      /* ignore */
    }
  }

  close(): void {
    try {
      this.ws.terminate();
    } catch {
      /* ignore */
    }
  }
}

function cat(a: number[], data: Uint8Array): Uint8Array {
  return new Uint8Array(Buffer.concat([Buffer.from(a), Buffer.from(data)]));
}
