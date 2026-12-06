/** AirPlay 桥接 · 速率与常量唯一源(守卫 ③:各常量全仓只出现一次,禁止散落)。
 *
 *  换算(时间↔样本)只在 bridgeMath.ts;重采样只在 resampler.ts。 */

import { LEGACY_V41514 } from "../sendspin/legacyMode.js";

/** Sendspin 组泵侧采样率(帧头 tsUs 域)。 */
export const SENDSPIN_RATE = 48000;

/** AirPlay 1 / ap2-compat 强制采样率(AP1 设备不接受 48k,见落地方案 D1a)。 */
export const AIRPLAY1_RATE = 44100;

/** AP2 SETUP 协商允许的速率(以实际协商为准,不假定 48k)。 */
export const AP2_RATES: readonly number[] = [48000, 44100];

/** AP2 PIN 配对(播放器页「配对」按钮)单次 RTSP 请求超时上限:设备在配对态下
 *  的 pair-setup/SRP 计算实测 < 2s,10s 足够覆盖慢设备;超过即判「设备没进配对态」。
 *  消费点:control.ts::pairAirPlayDevice 传给 ap2Session.pairNewDevice 的 timeoutMs。 */
export const AP2_PAIR_TIMEOUT_MS = 10_000;

/** AP2 起播等首个 NTP 应答的上限:热启 1.5s、冷启 3s。
 *  NTP 请求周期 1s;超时仍锚定并告警(对齐 MA ClockReadiness.STALLED 姿态:
 *  时钟未就绪时流可能静音,但不能因此掐死设备)。 */
export const AP2_CLOCK_READY_TIMEOUT_MS = 1_500;
export const AP2_COLD_CLOCK_READY_TIMEOUT_MS = 3_000;

// ---------------------------------------------------------------------------
// 147/160 多相 FIR 重采样(48k → 44.1k)
// ---------------------------------------------------------------------------

/** 上采样因子(= AIRPLAY1_RATE / gcd(48000,44100))。 */
export const RESAMPLE_L = 147;
/** 下采样因子(= SENDSPIN_RATE / gcd)。 */
export const RESAMPLE_M = 160;

/** 重采样群延迟(输出样本数)= (33−1)/2。内容经重采样后比内容时间晚
 *  16/44100 s ≈ 0.3627ms 出声;锚点补偿方向见 bridgeMath.computeBridgeAnchors。 */
export const RESAMPLE_GROUP_DELAY_OUT_SAMPLES = 16;

/** 群延迟的毫秒口径(文档值 = 17.41 输入样本 @48k;与上一条恒等,测试钉住 ±1µs)。 */
export const RESAMPLE_GROUP_DELAY_MS = 0.3627;

// ---------------------------------------------------------------------------
// 启动 lead / 缓冲(µs;只进 streamEngine 的 anchorLead,不进 commonSendAheadUs —— MAJ-01)
// ---------------------------------------------------------------------------

/** 冷启动 lead:覆盖 RAOP 连接 + RECORD + 首包映射(任一桥 cold ⇒ 整组取此值)。 */
export const BRIDGE_COLD_START_LEAD_US = 4_500_000;
/** 热启动 lead:已连接会话 flush-refill。 */
export const BRIDGE_WARM_START_LEAD_US = 2_500_000;

/** [2026-12-04 对齐 MA] 传输二次故障守卫窗(ms):成员在**恢复成功后**该窗内再次断流,
 *  视为「不是自己会回来的故障」(设备重启 / 接收端反复断开),不再重建 ——
 *  停喂、停重连并上报主进程摘桥,本曲不再重入;下曲 prepare 重新建桥再试。
 *
 *  对齐 MA `sendspin_bridge.py::BRIDGE_TRANSPORT_RECOVERY_GUARD_SECONDS = 30.0`
 *  (同一窗口也守 re-join:`_last_rejoin` 30s 内二次放弃 ⇒ leave out)。
 *  消费点:
 *   ① `bridgeSession.scheduleRaopReconnect`(子进程内部重连);
 *   ② `group/protocolPlayer.degradeBridgeMember`(主进程本曲重入)。
 *
 *  ⚠️ 与 2026-12-02「慢速无限重试」的关系:从未成功恢复过的连续失败仍按
 *  30s→60s 无限重试;只有「刚恢复成功就又断」才放弃,避免同一故障反复重建空转。 */
export const BRIDGE_SECONDARY_FAILURE_GUARD_MS = 30_000;

/** [B19] 设备领先上限(µs)= 8s,**对齐 MA `MAX_DEVICE_BUFFER_SECONDS = 8.0`**。
 *
 *  MA 的语义是「写入限速」而非断连红线:设备已收未播(可听域领先)超过该值就 sleep,
 *  绝不把内容一次性倾倒进接收端。本仓对应 `sendspin/server.ts::bridgeBroadcastTick`
 *  的投递上沿 `horizon = now + 本值 + sendAhead`(投递戳 ts' = ts − sendAhead ⇒
 *  设备侧可听领先恰为 8s);超过即不再推进游标,等设备消化。
 *
 *  🔴 与 `BRIDGE_QUEUE_HARD_CAP_MS` 语义不同:那里是「桥侧真卡死」的安全断连阈值,
 *  这里是「正常供给」的水位上限。不要把两者合并成一个值。
 *
 *  D15:MA 另有一条 `min_buffer = 1000ms` 的**持续供给下限**(仅首块由 required_lead
 *  另算)。本仓不单独消费该下限 —— 投递下沿 `BRIDGE_PUSH_FLOOR_US(2.5s)` + 桥侧
 *  `inQueueTargetUs(3s)` 水位伺服结构性保证「设备手里始终 ≥1s」,故旧的
 *  `BRIDGE_MIN_BUFFER_US` 死常量已删除。 */
export const BRIDGE_DEVICE_LEAD_CAP_US = 8_000_000;

/** 既有锚点安全提前量(纯 sendspin 组的钳制值;bridge 存在时必须绕过该截断 ——
 *  桥成员 lead 只走 bridgeStartLeadUs 进 anchorLead,绝不并入 commonSendAheadUs,
 *  MAJ-01/§3.4)。
 *
 *  ⚠️ 不能高于它:锚点 = 起播静默时长,抬到 10s 就要静默 10s。
 *  ⚠️ 也不能低于它:2026-09-17 真机事故 —— 锚点只提前 250ms,而设备按 800ms
 *  的余量判据调度 → delta = 250 − 800 = −550ms 恒为负 → 收首块即判「目标时刻
 *  已过」→ 立即吐字节 → underrun 无声。800ms 是实测可用的最低水位。
 *
 *  消费点(sendspin/streamEngine.ts,一律 import 本值,禁止重复声明/内联):
 *  ① 预填充锚点截断 min(aheadUs, ANCHOR_SAFE_LEAD_US);
 *  ② 预填充 wantFill 门控 targetUs > ANCHOR_SAFE_LEAD_US;
 *  ③ 曲末排空量 (cursorUs − nowUs() − ANCHOR_SAFE_LEAD_US)/1000。 */
export const ANCHOR_SAFE_LEAD_US = 800_000;

// ---------------------------------------------------------------------------
// 桥成员队列水位(字节,按 48k/16bit/2ch 口径 ≈ 192000 B/s)
// ---------------------------------------------------------------------------

/** 高水位:告警线。 */
export const BRIDGE_QUEUE_HIGH_WATER_BYTES = 384 * 1024;
/** 硬上限:断连线(禁止丢最旧帧,直接断连重退避)。 */
export const BRIDGE_QUEUE_HARD_CAP_BYTES = 1536 * 1024;
/** 断连重连退避:基数(带 ±20% 抖动)。 */
export const BRIDGE_BACKOFF_BASE_MS = 5_000;
/** 断连重连退避:上限(对齐 MA `RECONNECT_DELAYS` 的 5/15/30/60/120s)。 */
export const BRIDGE_BACKOFF_MAX_MS = 120_000;

// ---------------------------------------------------------------------------
// 桥队列水位与心跳(Phase 2;MIN-05:阈值按"秒"计量、按输入速率 48k 折算,
// 字节数只进日志 —— 上面两个 *_BYTES 常量仅供日志换算对照,判定一律走 *_MS)
// ---------------------------------------------------------------------------

/** 桥 PCM 载体:默认 s16le;`MUSICFLOW_AP2_HIRES=1` 时升级为 s24le(48k/24bit/2ch)。
 *  24bit ALAC 单包 2120B > 1500 MTU 会分片,故按 MA 惯例默认关闭,需显式开启。 */
export type BridgePcmFormat = "s16le" | "s24le";

export function ap2HiResBridgeEnabled(): boolean {
  const v = (process.env.MUSICFLOW_AP2_HIRES ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "on";
}

export function bridgePcmFormat(): BridgePcmFormat {
  return ap2HiResBridgeEnabled() ? "s24le" : "s16le";
}

export function bridgePcmBytesPerSample(format: BridgePcmFormat = bridgePcmFormat()): number {
  return format === "s24le" ? 4 : 2;
}

/** 桥 PCM 每帧字节(2ch)。 */
export function bridgePcmFrameBytes(format: BridgePcmFormat = bridgePcmFormat()): number {
  return bridgePcmBytesPerSample(format) * 2;
}

/** 桥输入 PCM 码率(48k × N B × 2ch)。 */
export function bridgePcmBytesPerSec(format: BridgePcmFormat = bridgePcmFormat()): number {
  return bridgePcmBytesPerSample(format) * 2 * 48_000;
}

/** 输入 PCM 码率:48k × s16le(2B) × 2ch = 192000 B/s(重采样**前**口径;hires 下 384000)。 */
export const BRIDGE_PCM_BYTES_PER_SEC = bridgePcmBytesPerSec();

/** 发送端高水位:告警线(2s × 192000B/s ≈ 384KB)。 */
export const BRIDGE_QUEUE_HIGH_WATER_MS = 2_000;
/** 发送端硬上限:桥侧真卡死时断连线(8s × 192000B/s ≈ 1.5MB;禁止丢最旧帧,
 *  直接断连重退避)。**B19:16s → 8s,对齐 MA 的设备领先上限量级。**
 *
 *  为什么现在可以取 8s(2026-11-02 取 16s 的旧理由已失效):
 *   - 旧 16s 是为了盖住旧「拉模式」的稳态积压(p99 11.96s);2026-11-25 起投递改为
 *     广播路径(逐设备游标 + 泵反压 + 水位伺服),设备领先已由
 *     `BRIDGE_DEVICE_LEAD_CAP_US(8s)` 显式钳住,稳态 inQueue 目标只有 3s;
 *   - 本常量统计的是**桥侧 unix socket 发送队列**(子进程不读才涨),不是设备缓冲;
 *     正常供给下恒接近 0,涨到 8s 就是真卡死 —— 越早断连越早换一代重锚;
 *   - 字节口径常量 `BRIDGE_QUEUE_HARD_CAP_BYTES(1536KB)` 本来就是 8s,旧 MS 值
 *     16s 与它不一致,本次恢复同源。 */
export const BRIDGE_QUEUE_HARD_CAP_MS = LEGACY_V41514 ? 16_000 : 8_000;
/** airplay 接收侧 PCM 积压上限(§4.4:同 48k 口径)。**B19:16s → 8s。**
 *
 *  与设备领先上限(8s)同值:接收端缓冲不该长期超过 MA 的 MAX_DEVICE_BUFFER_SECONDS,
 *  否则「设备已收未播」越过 8s 后继续堆积只会放大后续裁旧的可闻缺口。
 *
 *  ⚠️ 超限动作已不是断连:bridgeServer 只 `onOverflow`(bridgeSession 裁旧保新到
 *  `BRIDGE_OVERFLOW_KEEP_MS=2s`,会话保留)。故旧注释「两侧必须同值否则单侧先断」
 *  不再成立 —— 这里只是把「最多允许设备持有 8s」这条 MA 契约落成最后一道兜底。 */
export const BRIDGE_RECEIVE_OVERFLOW_MS = LEGACY_V41514 ? 16_000 : 8_000;
/** 心跳间隔(发送端;接收端 2s 无帧判 stalled,间隔须显著小于该值)。 */
export const BRIDGE_HEARTBEAT_INTERVAL_MS = 1_000;
/** 接收端「疑似断帧」判定:2s 未收到任何帧(§4.2)。
 *
 *  2026-11-26 起**降级为告警**:命中只记 warn + 通知上层「暂停观察」,不再断流。
 *  真机取证:泵进程做曲末预取时被跨挂载点同步 stat 硬阻塞(实测 0.6~3.5s),
 *  bridge-servo 的 tick 一起被饿死 ⇒ 本阈值命中 ⇒ 上层 flush + 重连 ⇒ 每首歌
 *  一次 2~5s 真静音。短暂断帧时设备仍在播自己缓冲的内容,**不该重建传输**。
 *  判死改用下面的 `BRIDGE_STALL_FATAL_MS`(对齐 MA sendspin_bridge:只有 CLI
 *  进程真的不在了才判 transport_lost,而不是「几秒没数据」)。 */
export const BRIDGE_STALL_NO_FRAME_MS = 2_000;

/** 接收端「链路死亡」判定:超过此值仍无任何帧才断流重连(2026-11-26)。
 *
 *  取值依据:已观测最长泵内空档 5.3s(同步 stat 冻结 + servo 追赶),留 3 倍余量
 *  取 15s。超过 15s 无帧说明泵进程真卡死或组已被销毁 —— 此时保持链路只会让设备
 *  一直播静音,必须重连让新的泵实例重新锚定。
 *  对照 MA:其 `MAX_DEVICE_BUFFER_SECONDS = 8.0`,缓冲抽干后也不主动断传输,等
 *  asyncio 侧 CLI 进程退出事件;我们借同一语义,只把「进程退出」换成「长时间
 *  无帧」这一可观测代理。 */
export const BRIDGE_STALL_FATAL_MS = 15_000;

// ---------------------------------------------------------------------------
// 曲末排空:纯桥组的投递上界(2026-11 真机:换歌 RTP 断流 3~7s)
// ---------------------------------------------------------------------------

/** 纯桥组「结构性拿不到」的尾段(ms):这段内容的排空承诺是**白等**,要从排空需求里**减掉**。
 *
 *  🔴 注意方向:**它是从「排空需求」里减,不是从「上限 8000」里扣**(见下一条注释)。
 *
 *  **推导**(三个既有常量,任一变动都要重推本值):
 *   - 桥的投递窗口下沿 = `BRIDGE_PUSH_FLOOR_US`(2500ms,见 sendspin/constants.ts;
 *     2026-11-02 全局上调前是 1500ms)+ `ahead`(800ms)⇒ 桥**结构上永远拿不到
 *     「距此刻 3300ms 以内」的内容**(比下沿更早的可听位置桥直接水位推过,不投);
 *   - 而排空公式 `rawDrainMs = (cursorUs − nowUs() − ANCHOR_SAFE_LEAD_US)/1000` **已经**
 *     先扣掉了 `ANCHOR_SAFE_LEAD_US`(800ms)。
 *   ⇒ 还需再减掉的那一段 = 3300 − 800 = **2500ms**。
 *
 *  **真机判据(不要凭直觉改数值)**:曲末 pushLoop 退出瞬间,内容累计还剩
 *  `extraDrain(9784) + ANCHOR_SAFE_LEAD(800) = 10584ms`;其中**真能投出去**的只有
 *  `10584 − 3300 = 7284ms`(旧下沿 1500ms 时为 `10584 − 2300 = 8284ms`,抓包实测
 *  pushLoop 退出后 8.06 秒断料);⇒ 设备侧真实可播音频 ≈ 排空需求 − 结构性不可达段,
 *  既不是队列上限,也不是排空需求本身。
 *  ⚠️ 因此排空量只能由 `min(raw − 2500, 8000)` 决定:**若写成「8000 − 2500 = 5500」
 *  当作固定上限,排到 5500ms 就 advance,设备侧还剩约 2.5 秒真实音频没播**,随后的
 *  `BOUNDARY{track}` 会 `streamAborted + player.flush()` 把它直接砍掉 ⇒ 每首歌结尾
 *  少 2.5 秒(比边界静默严重得多)。勿把「需求 − 余量」和「上限 − 余量」混为一谈。
 *
 *  消费点:`bridgeMath.capEndDrainMs`(只对**纯桥组**生效;混合组/纯直连组一律原值)。 */
export const BRIDGE_END_DRAIN_MARGIN_MS = 2_500;

/** 纯桥组排空量的**硬上限**(ms)= 8s,**不再跟随** `BRIDGE_QUEUE_HARD_CAP_MS`。
 *
 *  2026-11-02:队列硬上限为消灭「稳态 8s 积压 ⇒ recv-overflow」升到 16s(见上一条),
 *  但**排空上限必须留在 8s**,否则换歌等待会被无谓拉长一倍:
 *   - 真机判据:曲末 pushLoop 退出瞬间,设备侧真实可播音频 ≈ 8s 量级(旧下沿下实测
 *     **8.06s**,见上一条推导),排空超过 8s 只是对着空队列白等;
 *   - 抬到 16s ⇒ 每首歌结尾多等 ≈8s 才 advance,体验直接回退。
 *  ⇒ 两个「上限」语义不同:队列上限 = 允许积压多久(容忍度),排空上限 = 值得等多久(体验)。
 *
 *  🔴 **不要写成 `BRIDGE_QUEUE_HARD_CAP_MS − BRIDGE_END_DRAIN_MARGIN_MS`**:2500 的余量
 *  已经在上一条里从「排空需求」中减掉了,这里再扣一次就是双重扣减 ⇒ 每首歌结尾被
 *  `player.flush()` 砍掉约 2.5 秒真实音频(推导与真机判据见 BRIDGE_END_DRAIN_MARGIN_MS)。 */
export const BRIDGE_END_DRAIN_SAFE_MAX_MS = 8_000;

/** RAOP 发送节拍安全余量(吸收 25ms 泵抖动与 socket 调度)。
 *
 *  ⚠️ **只用于锚点可达性判据**(planBridgeAnchor)与 RAOP 的 sendAt 节拍。
 *  AP2 realtime 的 sendAt **不得**再加它:AP2 的提前量已经由 latencyMin 声明给接收端,
 *  再叠 50ms 会让 AP2 恒早 50ms 出声(与同组 RAOP 成员直接错位)。 */
export const RAOP_SAFETY_MS = 50;

// ---------------------------------------------------------------------------
// AP2 realtime 播放链(Phase 6b · T03 双出口)
// ---------------------------------------------------------------------------

/** [C-14/O-03] AP2 声明给接收端的 latencyMin(样本数 @48k)。
 *
 *  缺省保持现网 **11025 ≈ 229.7ms**(真机未标定前不改缺省,避免设备不认声明时
 *  AP2 相对同组 RAOP 提前出声)。可用 `MF_AIRPLAY_AP2_LATENCY_MS` 按部署抬高:
 *  MA `buffer_depth` 可选 500–3000ms、Automatic ≈ 600ms;本函数把显式值钳在
 *  [250, 3000]ms(250 是现网缺省量级,不允许更小)。
 *
 *  按设备的覆盖值见 `airplay_device_state.ap2_latency_ms`(DB/API 已接;
 *  `clampAp2LatencyMs` 是唯一合法化口径)。 */
export function ap2LatencyMinFrames(): number {
  const raw = Number(process.env.MF_AIRPLAY_AP2_LATENCY_MS);
  // 未配置/非法 ⇒ 现网缺省(逐字节保持 11025,不写成 250ms 换算的 12000)。
  if (!Number.isFinite(raw) || raw <= 0) return 11_025;
  const ms = Math.min(3000, Math.max(250, Math.round(raw)));
  return Math.round((ms / 1000) * 48_000);
}

/** AP2 realtime SETUP 里声明给接收端的 latencyMin(见 `ap2LatencyMinFrames`)。
 *  接收端据此定抖动缓冲深度(bed: buffer = latencyMin·7/spf + 1)。 */
export const AP2_DEFAULT_LATENCY_FRAMES = ap2LatencyMinFrames();

/** [C-14/O-03] 按设备 `ap2_latency_ms` 的合法化:**0 = 自动**(回落 env/缺省),
 *  显式值钳在 [250, 3000]ms(与 MA `buffer_depth` 同量级)。 */
export function clampAp2LatencyMs(v: unknown): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : 0;
  if (n <= 0) return 0;
  return Math.min(3000, Math.max(250, n));
}

/** [C-14/O-03] ms → 样本数(@48k;SETUP latencyMin 与锚点 L 同口径)。 */
export function ap2LatencyMsToFrames(ms: number): number {
  return Math.round((ms / 1000) * 48_000);
}

/** AP2 迟到丢弃阈值(µs):sendAt 已过这么久的内容再发也会被接收端丢掉/挤坏
 *  抖动缓冲 ⇒ 按 RAOP 的 skip 语义**丢该块并计数**(`ev=ap2-late-skip`),
 *  不补静音、不前移时间线(内容位置照常推进,时间线仍只有那一条)。
 *  ≈4 个 spf 包(352 帧 @48k = 7.33ms)⇒ 30ms。 */
export const AP2_LATE_SKIP_US = 30_000;

/** AP2 输出循环的等待切片(ms):暂停/中止判定的最大响应延迟(不泄漏定时器)。 */
export const AP2_WAIT_SLICE_MS = 10;

// ---------------------------------------------------------------------------
// 暂停/恢复与 pacing 重锚(Phase 5,§5.4)
// ---------------------------------------------------------------------------

/** 暂停保持上限(§5.4):暂停 ≤45s ⇒ 恢复按「继续」(原 A/B 不动,pacing 对齐);
 *  >45s ⇒ 恢复按「锚点不可达」重新锚定(A = now + warmLead,跳到该时刻内容)。 */
/** [裁决2/MA BRIDGE_WARM_GRACE_SECONDS=4s, sendspin_bridge.py:81-85] 流结束后保活
 *  等待下一次复用的宽限窗。本仓**生命周期已严格更长**:桥会话/RAOP socket 在 track
 *  边界与 stop 边界都不拆(onBoundary stop 仅停推流,拆会话只在显式路径:
 *  bridgeStopDevice ← 组停/成员摘除/孤儿回收),即「保活直到显式停止」≥ MA 的 4s。
 *  故本常量只作**语义锚点**记录对齐关系与 F7 复采口径(3s 内再播=warm 复用无冷连;
 *  真停后冷连走 cold lead 含连接预算),不引入 4s 后拆除的定时器 —— 那反而比现状差
 *  (会把本来能复用的会话拆掉)。
 */
export const BRIDGE_WARM_GRACE_SECONDS = 4;

export const BRIDGE_MAX_HELD_AUDIO_US = 45_000_000;
/** [P0-C 2026-11-25 对齐 MA AIRPLAY_SPLICE_LEAD_MARGIN_MS] splice 型接收端(MUZO 2017
 *  固件一族)只在「重排指令时刻落在残留排队音频之后」才执行换锚;落在之前 ⇒ 指令被
 *  忽略,旧队列继续、新时戳域整体错位(240 真机 14:45:33 iEAST:首拍 delta 偏 +264ms、
 *  随后 delta 4126~4268 / late +120/s 不收敛;HiVi 同走 warm 却没事 = 残留队列深度不同)。
 *  修复 = 重锚/种子的指令时刻必须 ≥ 设备残留(发送队列 + 待发 outBuf)+ 本余量。
 *  MA 原文:sendspin_bridge.py ~934-963 `+ AIRPLAY_SPLICE_LEAD_MARGIN_MS`。 */
export const BRIDGE_SPLICE_LEAD_MARGIN_US = 400_000;
/** 发送节拍 rebase 阈值:sendAt 落后墙钟超过该值(暂停恢复/长饥饿)⇒ 对齐 pacing
 *  参考而不计 latePackets(§5.4「暂停期不计 latePackets」;RTP 映射不动)。 */
export const BRIDGE_RESUME_REBASE_US = 2_000_000;

/** 发送节拍的**小滞后**判据(µs):sendAt 已过去这么久仍连续 ≥
 *  `BRIDGE_REBASE_PERSIST_MS` ⇒ 同样向前重锚 pacing。
 *
 *  2026-11-02 HiVi 真机根因:锚点/节拍长期落后 **0.52s**,够不着 2s 的
 *  `BRIDGE_RESUME_REBASE_US` ⇒ rebase 永不触发,整首歌带着固定欠账跑 ⇒ 每秒欠一块
 *  (「一卡一卡」循环)。150ms ≈ 19 个 8ms chunk,正常 socket/泵抖动摸不到。 */
export const BRIDGE_REBASE_LAG_US = 150_000;
/** 上述判据的**持续时间**(ms):滞后再短也要连续这么久才前移。
 *  前移 = 主动停喂一段时间让设备缓冲排空,单拍抖动绝不能触发(会把正常节拍
 *  切成「停喂-追发」振荡)。 */
export const BRIDGE_REBASE_PERSIST_MS = 1_000;
/** 内容前沿距墙钟的**最小可听余量**(µs):桥 stats tick 的 `deltaUs`
 *  (= 已写入 RAOP 的最后一帧的可听时刻 − now)低于它 ⇒ 设备缓冲已被打穿
 *  (老 LinkPlay 无重缓冲能力,必然卡顿)⇒ 该 tick 把 pacing 参考前移
 *  `该值 − deltaUs`,把余量垫回。
 *
 *  与上面两条是**同一语义的两个观测点**:前者在发送循环里看「节拍滞后」,
 *  后者在 2s 统计 tick 里看「内容前沿」;两者都不改 RTP 映射/内容轴。 */
export const BRIDGE_REBASE_MIN_AHEAD_US = 1_500_000;

// ---------------------------------------------------------------------------
// 群组「同内容同步」(2026-11-01,MA `_anchor_stream` 模型)
// ---------------------------------------------------------------------------

/** 群组同内容同步开关(**缺省 ON**;`0`/`false`/`off` = 逐字节退回改造前行为)。
 *
 *  模型(对照 MA `music_assistant/providers/airplay/sendspin_bridge.py::_anchor_stream`):
 *   1. **组时间线唯一**:桥投递戳/窗口不含成员补偿 ⇒ 同一时刻投给各成员的内容相同;
 *   2. 成员补偿只进**桥会话锚点**(`bridgePrepare.anchorShiftUs`)⇒ 只改该设备的出声时刻;
 *   3. 对齐零点 = 组时间线锚点(不取「本会话首帧」),早于锚点的内容整块丢弃、不补静音。
 *
 *  为什么要能回退:改造同时动「投递戳」「锚点」「对齐零点」三处,现场若出现新问题
 *  需要能一条 env 精确二分,而不是回滚代码。 */
export function bridgeSyncGroupTimelineEnabled(): boolean {
  const v = process.env.MF_BRIDGE_SYNC_GROUP_TIMELINE;
  return !(v === "0" || v === "false" || v === "off");
}

// ---------------------------------------------------------------------------
// 协议能力映射
// ---------------------------------------------------------------------------

export type BridgeProtocol = "raop" | "ap2-compat" | "ap2-realtime" | "ap2-buffered";

export interface ProtocolCaps {
  /** AP1/compat 恒 44100;ap2-realtime 以 SETUP 协商为准。 */
  rate: number;
  clock: "ntp" | "ptp";
  encryption: "none" | "alac-chacha";
  /** 96 = RAOP(AP1) 与 AP2 realtime **共用**；103 = AP2 buffered。
   *  🔴 原写的 102 无任何接收端源码支撑，已更正为 96：权威依据
   *  `/tmp/ap2recv/ap2/connections/stream.py:12`（`REALTIME = 96` / `BUFFERED = 103`），
   *  非 96 床侧 `Stream.__init__` 会走 buffered 分支；发送侧权威常量见
   *  `ap2/ap2Stream.ts` 的 `AP2_REALTIME_STREAM_TYPE`（同为此值）。
   *  ⚠️ 96 同时代表两种协议 ⇒ `streamType` **不能单独区分协议**，必须连带看
   *  `encryption`（RAOP = `none`，AP2 realtime = `alac-chacha`）。 */
  streamType: 96 | 103;
}

export const PROTOCOL_CAPS: Record<BridgeProtocol, ProtocolCaps> = {
  "raop":         { rate: AIRPLAY1_RATE, clock: "ntp", encryption: "none",        streamType: 96  },
  "ap2-compat":   { rate: AIRPLAY1_RATE, clock: "ntp", encryption: "none",        streamType: 96  },
  "ap2-realtime": { rate: 48000,         clock: "ntp", encryption: "alac-chacha", streamType: 96  },
  "ap2-buffered": { rate: 48000,         clock: "ptp", encryption: "alac-chacha", streamType: 103 },
};
