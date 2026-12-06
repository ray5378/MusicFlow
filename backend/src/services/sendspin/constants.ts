import { LEGACY_V41514 } from "./legacyMode.js";

export const PROTOCOL_VERSION = 1;
export const WS_PATH = "/sendspin";
export const WS_PORT = 38927;
export const LEGACY_WS_PORT = 8928;
export const MDNS_TYPE_SERVER = "sendspin-server"; // _sendspin-server._tcp.local.
export const MDNS_TYPE_CLIENT = "sendspin"; // _sendspin._tcp.local.

export type NoiseSuite = "25519_ChaChaPoly_SHA256" | "25519_AESGCM_SHA256";
export const NOISE_SUITES: NoiseSuite[] = ["25519_ChaChaPoly_SHA256", "25519_AESGCM_SHA256"];

export const SENTINEL_PSK_HEX = "1b5e24dbc1aed95fc2a5a338a90c05df44bd10f5ec1f4cd66cbf86272767b9d3";
export const SENTINEL_PSK_ID_HEX = "185b15f6d2da4909bd1dc156a4ab206103abef0153bcd52d926170b95cf7ce8a";

export const MAX_TRANSPORT_PLAINTEXT = 65519; // 65535 - 16 (AEAD tag)
export const MAX_FRAGMENT_FIRST = MAX_TRANSPORT_PLAINTEXT - 2;
export const MAX_FRAGMENT_NEXT = MAX_TRANSPORT_PLAINTEXT - 1;
export const MAX_REASSEMBLED_BYTES = 64 * 1024 * 1024;

/** 解密后 plaintext[0] 类型字节 */
export const BIN_JSON = 0;
export const BIN_FRAGMENT_MORE = 2;
export const BIN_FRAGMENT_END = 3;
export const BIN_PLAYER_AUDIO = 4; // 0x04
export const BIN_ARTWORK_BASE = 8; // 8..11
export const BIN_SOURCE_AUDIO = 12;
export const BIN_VISUALIZER_BASE = 16; // 16..21

// ---- 预填充缓冲水位的合法区间(毫秒)。放在 constants 里而不是 streamEngine:
//      server.ts(SendspinGroup.capacityLimitedPrefillMs)也要用,而 streamEngine
//      是 import server.js 的下游 —— 常量放那边会形成循环 import。
//      streamEngine 仍 re-export 这三个,维持既有引用路径与测试不变。

/** 下限 100ms:再低就没有抗抖动意义。 */
export const PREFILL_BUFFER_MIN_MS = 100;
/** 上限 30000ms —— **两道独立的尺**同时生效(对照 aiosendspin `BufferTracker`):
 *   ① 时长:等于 aiosendspin `PlayerPersistentState.max_duration_us` 默认
 *      30_000_000,协议侧的时长天花板;
 *   ② 字节:设备 `client/hello` 宣告的 `buffer_capacity`(byte,= ESPHome 的
 *      `buffer_size`)÷ 实测压缩码率(见 SendspinGroup.capacityLimitedPrefillMs)。
 *  设备未宣告容量时只有 ① 生效,行为与引入容量匹配前完全一致。 */
export const PREFILL_BUFFER_MAX_MS = 30_000;

// ---- late-join 回填(对齐 aiosendspin `PushStream.on_role_join` 的缓存回放)----
//
// 2026-09-24 真机:播放中把 Sendspin 播放器加入群组,新成员要等**一个完整预填充
// 水位**(30s 档 ≈ 29s)才出声。原因不是代码写错,而是**只给新成员发未来帧**:
// 组时间线游标领先墙钟一个水位深度,新成员收到的首帧时间戳在 30s 之后,只能干等。
//
// MA / aiosendspin 的做法(`push_stream.py`):组内保留**尚未播到**的音频缓存
// (`_pcm_chunk_cache` / `_role_chunk_cache`,按 `ts + duration <= now` 逐出),
// 新角色 `on_role_join` 时把缓存里起点 ≥「late-join 目标时刻」的 chunk **立即回放**
// 给它,之后无缝接上实时流。于是新成员与老成员**同一时刻出声**。
//
// 目标时刻 = `now + send_ahead + LATE_JOIN_MARGIN_US`(见 SendspinGroup.seedLateJoin):
//   late-join **不能自选提前量**——起播时无人在对齐,锚点可以随便提前;但回填必须
//   **贴住既有时间轴**,否则新成员与老成员的 `ts` 就会错开一个提前量。
//   设备侧判据 `delta = (ts - send_ahead) - now`,所以取「设备协商的 send_ahead」
//   再加一点传输余量,首帧 delta ≈ +100ms:既不在过去被丢,也不至于等太久。
//   (早期版本误用起播锚点的 lead 作提前量,已删;真机实测 target=882706us
//    = send_ahead 800000 + margin 100000, 新成员约 0.1s 出声。)

/** 回填首帧的额外余量(µs)。对齐 aiosendspin `LATE_JOINER_MIN_LEAD_US = 100_000`。 */
export const LATE_JOIN_MARGIN_US = 100_000;
/** 缓存保留的「已播过」尾巴(µs)。对齐 aiosendspin `_HISTORY_KEEP_PAST_US = 1_000_000`。 */
export const LATE_JOIN_KEEP_PAST_US = 1_000_000;
/** 缓存总时长上限(µs):= 预填充上限 30s + 余量,足够覆盖任何档位。 */
export const LATE_JOIN_RING_MAX_US = 35_000_000;

// ---- 桥投递可听域窗口化(§6.2,2026-10-25)----
// 桥不再实时消费 raw cursor 域 ts(旧实现 commandedLead ≈ 预填充深度,实测恒
// 10.584s,而桥队列硬上限 8s < 一次全量回填 11.6s → 必然重连风暴)。pushFrame
// 只写 ring(带内容代次戳),由每组 250ms 补投定时器按时间窗统一推桥:窗口以
// **原 ts 域**表述,**投递时原 ts 原样投递**(2026-10-26 起,贴组时间线):
// 设备的帧 ts T 在墙钟 T 出声(esp32 按时间戳排程),桥侧可听时刻 = 收到的时间戳,
// ⇒ 同一帧两边同一墙钟出声。旧实现做 `ts' = ts − commonSendAheadUs` 会让桥整体
// 早 sendAhead(实测 500ms),并把首个交付帧压到 `now+1.0s` —— 低于 RAOP 可达线
// `L(1s)+SAFETY(50ms)`,导致每次切歌都自锚到 `now+2.5s`(1.5s 静默 + 1.48s 内容被裁)。
/** 桥补投定时器周期(ms)。1.5s 宽的投递窗口下,250ms 一投余量充足且字节平滑。 */
export const BRIDGE_PUSH_TICK_MS = 250;
/** 投递窗口上沿(µs,原 ts 域):只投 ts ≤ now+4.0s 的帧,桥队列水位有界。
 *
 *  2026-11-02 全局上调(1.5s/2.5s ⇒ 2.5s/4.0s,窗口宽 1.5s 不变):老 LinkPlay
 *  (HiVi H5MKII)实测有效设备缓冲只剩 ~200ms,2.5s 上沿下桥侧可听余量不足以吸收
 *  投递抖动 ⇒ 每秒欠一块(一卡一卡)。窗口整体后移 1s,桥队列深度与队列硬上限无关。
 *  ⚠️ 窗口宽度(horizon − floor)必须保持 ≈1.5s:拉宽会同步拉高桥队列水位。 */
export const BRIDGE_PUSH_HORIZON_US = 4_000_000;
/** 投递窗口下沿(µs,原 ts 域):ts < now+2.5s 的帧不再投递 —— 桥(AirPlay
 *  发送侧)来不及为其建立稳定排程,宁可由可达性重锚接手也不喂「马上要响」的帧。
 *
 *  2026-11-02 全局上调 1.5s ⇒ 2.5s(同上一条):把「桥结构上永远拿不到」的近端
 *  从 2.3s 推到 3.3s(floor + ahead 800ms),老设备才有足够排程余量。
 *  ⚠️ 与下沿强耦合的两个落点必须同步(改值后重推):
 *   ① rates.ts 的 `BRIDGE_END_DRAIN_MARGIN_MS`(= floor + ahead − ANCHOR_SAFE_LEAD);
 *   ② streamEngine 的锚点 lead 必须 ≥ `floor + BRIDGE_PUSH_TICK_MS`(否则新曲首帧
 *      直接落在下沿以下被跳过 = 吞歌开头);
 *   ③ 自然接续锚点 `contigUs` 已按下沿 + 一个补投周期抬升(见 streamEngine)。
 *  拼写说明:字面量 "2_500_000" 被守卫 uniq 钉唯一,唯一出现点 = rates.ts 的
 *  BRIDGE_WARM_START_LEAD_US(语义无关:那边是暖启动提前量)。故此处用
 *  `2_500 * 1000` 规避重复字面量;改值只改本行。 */
export const BRIDGE_PUSH_FLOOR_US = 2_500 * 1000;

/** 切歌垫片·冷(µs):「track」代次边界且桥路由冷启(句柄重建,RAOP 握手+设备缓冲,
 *  见 protocolPlayer.prepareBridgeRoute)时组时间线整体前移量,随内容推进消耗归零。
 *  必须盖过冷重锚定耗时 —— 固定 1s 贴下限真机不稳定(2026-10-27 实测);量级对齐 MA
 *  cold lead(BRIDGE_COLD_START_LEAD_MS=4500 的下位近似,HiVi 实测重锚 1~2s)。
 *  env `BRIDGE_TRACK_LEAD_COLD_MS` 可调(0=关)。 */
export const BRIDGE_TRACK_LEAD_COLD_US = Number(process.env.BRIDGE_TRACK_LEAD_COLD_MS ?? 2500) * 1000;
/** 切歌垫片·暖(µs):「track」边界但路由暖复用(B 方案)/「seek/rehost」边界 —— 桥
 *  会话原地续用,仅需 BOUNDARY 重锚(清队列+新锚),量级小。env `BRIDGE_TRACK_LEAD_WARM_MS` 可调(0=关)。 */
export const BRIDGE_TRACK_LEAD_WARM_US = Number(process.env.BRIDGE_TRACK_LEAD_WARM_MS ?? 800) * 1000;
// ⚠️ 2026-11-02(P3):混合组**不再**有独立的锚点 lead 常量/组值。旧实现用
//   `BRIDGE_MIXED_GROUP_ANCHOR_LEAD_US`(默认 5s,前端弹窗可逐组覆盖)换「切歌后
//   全组静默 5s」来避开接收端就绪窗口。现在纯桥/混合组统一走 P1 分档 lead
//   (track 暖 2.5s / seek-rehost 冷 4.5s),自然换歌再由 P2 接续锚点接到上一曲
//   时间线尾上 —— 既不等 5s 也不吞开头。前端手动「切歌延迟」入口随之移除。

// ---- P1(2026-11-02)切歌 lead 分档 ----
//
// 旧行为:纯桥组**任何**重锚(track / seek / rehost)一律吃冷启动 4.5s。但 track 边界
// (含自然换歌与手动 next)桥会话通常是原地续用的(0xE0 不重发),冷 4.5s 里绝大部分
// 是纯静默等待。分档后:track → 暖 2.5s,seek/rehost 仍吃冷 4.5s。
// 回退:`MF_BRIDGE_LEAD_MODE=fixed` ⇒ 与引入本改造前逐字节一致(恒冷)。
export const BRIDGE_LEAD_TIERED =
  (process.env.MF_BRIDGE_LEAD_MODE ?? "tiered").toLowerCase() !== "fixed";

// ---- P2(2026-11-02)接续锚点(自然换歌不再「墙钟 + lead」重立,接上一曲时间线尾)----
//
// 判据(见 streamEngine 重锚分支):桥组 + 上一轮**自然播完** + 未 seek/rehost +
// 未走预取交接 + S2 保留队列。手动切歌由 stop() 打断、不会写 lastContentEndUs ⇒
// 天然不接续(与 D6 的 manual 语义一致,无需把 manual 透传到泵)。
/** 纯桥组缺省 ON:`MF_BRIDGE_CONTINUITY_ANCHOR=0` 关闭。 */
export const BRIDGE_CONTINUITY_ANCHOR_ENABLED =
  (process.env.MF_BRIDGE_CONTINUITY_ANCHOR ?? "1") !== "0";
/** 混合组缺省 ON(`MF_BRIDGE_CONTINUITY_MIXED=0` 单独回退)。
 *  2026-11-02 起与纯桥组同口径:混合组不再靠手动 5s 静默等接收端,而由接续锚点
 *  接上一曲时间线尾(直连成员的时间轴也是共享的,连续即无跳变)。 */
export const BRIDGE_CONTINUITY_MIXED_ENABLED =
  (process.env.MF_BRIDGE_CONTINUITY_MIXED ?? "1") !== "0";
/** 接续上限(µs):上一曲尾距现在超过它 ⇒ 放弃接续。
 *  ⚠️ 这个值要覆盖**预填充深度**(纯桥组实测曲末游标领先墙钟 ~15s):
 *  接续点本身就落在未来,而未来那段正是上一曲尚未播完的尾巴 —— 等待不是静默,
 *  是「旧曲继续播」。旧默认 3s 正是 P2 首轮灰度不触发的直接原因(实测 6.14s 被拒)。 */
/** ⚠️ 必须 **大于**「泵背压上限 + 投递视界」的结构深度，否则曲末游标天然领先墙钟
 *  那么多、接续永远卡在边界被否：`PUMP_LOOKAHEAD_DEFAULT_US`=30s + 视界 5.5s ≈ 35.5s。
 *  240 实测 2026-11-24：曲末 `差=35317ms` vs 旧值 35000ms ⇒ 每次换歌都被否决 ⇒
 *  每首重建时间线、水位做薄到 1.1s（接续正常时段实测 2.6s）。取 45s 留 10s 余量；
 *  改 `PUMP_LOOKAHEAD_DEFAULT_US` 时必须同步复核此值。 */
export const BRIDGE_CONTINUITY_MAX_WAIT_US =
  Number(process.env.MF_BRIDGE_CONTINUITY_MAX_WAIT_MS ?? 45000) * 1000;
/** 接续陈旧阈值(µs):结束距现在超过它(含自动切歌的 poll 5s + 解码)⇒ 视作中断。 */
export const BRIDGE_CONTINUITY_STALE_US =
  Number(process.env.MF_BRIDGE_CONTINUITY_STALE_MS ?? 15000) * 1000;
/** S2 自然换歌保留桥队列(与 airplay/bridgeSession.ts 同一 env、**同一缺省 OFF**)。
 *  2026-12-02 起缺省恒清:接续路径不发 BOUNDARY,收到的 track 边界必是真实切割,
 *  保留发送侧队列只会把旧代次帧继续送往已重锚的桥。显式 =1/true/on 才保留(回退口)。 */
export const BRIDGE_TRACK_KEEP_QUEUE_ENABLED = LEGACY_V41514
  ? true
  : process.env.MF_BRIDGE_TRACK_KEEP_QUEUE === "1" ||
    process.env.MF_BRIDGE_TRACK_KEEP_QUEUE === "true" ||
    process.env.MF_BRIDGE_TRACK_KEEP_QUEUE === "on";

/** 播中回填单桥总量上限(µs)。常态窗口宽仅 1s,远达不到;纯防御异常大帧。 */
export const BRIDGE_BACKFILL_MAX_US = 6_000_000;

// ---- P0-C(2026-11-25)设备判 late 全丢的自愈守卫 ----
// 形态(240 真机 14:45:33 iEAST 实证):warm 会话重锚时指令落点没越过设备残留队列
// ⇒ splice 型固件忽略换锚 ⇒ 时戳域整体错位 ⇒ 设备把到达帧全判 late 丢弃 ⇒ inQueueMs
// 恒 0、父侧照常投 ⇒ late 线性无限涨(3 分钟 +31348)且**无任何机制收敛**(对齐器
// 只吃真实帧,inQueue 空 ⇒ resampleIn 走 padded() 不产生 realign)。
// 守卫:父侧每拍看「该设备积压 0 而自己仍在投」的连续 tick 数,达到阈值做**一次**
// 受限重锚(sendBoundary("seek")+游标复位);此后受恢复守卫冷却约束,防止守卫本身
// 变成 churn 源(对齐 MA BRIDGE_TRANSPORT_RECOVERY_GUARD_SECONDS=30)。
/** [组A-分级/01:05 事故标定] 死锁兜底 shift 量级门(µs)。
 *  shift ≤ 此值 ⇒ 整环前移(原方案:《燃》15s 场景真机+测试已验证有效,6e47da5c/
 *  2124a743 时代多次实证;14:45 shift=6.5s 同路径成功);
 *  shift > 此值 ⇒ 轻重启(recoverStartSeekDeadlock mode=light-restart):
 *  240 真机 01:05 实证 shift=29s 时整环前移把 30s+ 的环压进窗口 ⇒ 环空
 *  (no-frame-in-window)+ timelineOffsetUs 累计 -31.8s ⇒ 设备落后墙钟 57.5s,
 *  最终只能 restart 清状态。
 *  门取 16s:下界覆盖已验证有效的 15s 事故场景(不得挡掉);上界低于 29s 崩坏
 *  场景。**注意**:01:05 的崩坏另有游标覆盖 bug(2624cc30 已修)叠加,门值真机
 *  复采时需再校准 —— 若修复后 29s 场景整环前移不再环空,门可放宽。 */
export const BRIDGE_REBASE_SHIFT_MAX_US = 16_000_000;
/** [组A-分级] late-selfheal retime 的 shift 量级门(µs)。
 *  一级动作(retime,平移 RTP↔NTP 映射)只对「轻错位」有效:shift ≤ 10s 才试,
 *  超过 ⇒ 直接跳二级 lightRestart(清管线重锚)。真机标定(2026-11-25 F4/F7b):
 *  设备全判 late 时 late ≈ +123 帧/s,RAOP 帧 352/44100 ≈ 7.98ms ⇒ ≈0.98s/s
 *  (即 1x 实时落后);10s armed 窗口内 late 增量 ≈ 9.8s shift —— 门设在 10s 恰好
 *  覆盖正常窗口,超出即判定「错位深于 retime 能救的范围」(对齐 MA
 *  _absorb_playout_shift 只折回可证实增量的克制语义,sendspin_bridge.py:1411-1446)。 */
export const BRIDGE_SELFHEAL_RETIME_SHIFT_MAX_US = 10_000_000;
/** [组A-分级] RAOP 帧时长(µs):352 采样 / 44100Hz ≈ 7.98ms —— late 帧增量 × 此值
 *  = 设备内容时间线的估计滞后量(与 raop.ts 发送节拍注释同口径)。 */
export const BRIDGE_RAOP_FRAME_US = 7980;
/** 触发阈值(连续 tick 数)。tick = BRIDGE_PUSH_TICK_MS ⇒ 40 tick ≈ 10s。 */
export const BRIDGE_LATE_SELFHEAL_TICKS = 40;
/** 一次自愈重锚后的冷却(ms)。 */
export const BRIDGE_TRANSPORT_RECOVERY_GUARD_MS = 30_000;

// ---- R(2026-11-29) 组级时间线：只向前重基准 / send_ahead 下限 / 迟到帧丢弃 ----

/** 时间线「只向前重基准」的显著量级(µs)。对齐 MA `playback.py::ANCHOR_REBASE_SIGNIFICANT_US`。
 *  新泵锚点被旧时间线尾抬到这个量级 ⇒ 打 `boundary-shift`,便于真机取证。 */
export const ANCHOR_REBASE_SIGNIFICANT_US = 500_000;

/** 时间线「只向前重基准」的静默容忍上限(µs)。旧时间线尾比新锚点超前超过它,
 *  说明设备/组里还压着一个深预填充;继续等会把换曲变成几十秒静默 ⇒ 改走
 *  `stream/clear` + 重宣告 + 作废旧时间线记账,把时间线**显式**拉回近端。 */
export const ANCHOR_REBASE_CLEAR_US = 1_500_000;

/** send_ahead 的 lead 下限(µs)。对齐 MA `push_stream.py::MIN_LEAD_FLOOR_US = 50_000`:
 *  设备即使上报更小的 min_buffer,也必须留出这一截,否则绑定实时线程的抖动
 *  会直接吃掉整块。 */
export const MIN_LEAD_FLOOR_US = 50_000;

/** 发送前迟到判定的宽限(µs)。对齐 MA `connection.py::_check_late_binary`
 *  (按 role 的 output_delay 折算出可听时刻,已过才丢;player role 宽限 0 ——
 *  本仓额外留一个补投周期,吸收调度抖动,避免把「刚好压线」的帧丢掉造成小洞)。 */
export const LATE_FRAME_DROP_GRACE_US = 250_000;

export type PskCategory = "lt" | "pr" | "sn";