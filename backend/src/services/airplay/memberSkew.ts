// ==================== P1-04 跨成员失步检测(主进程)====================
//
// 对标 MA:providers/airplay/stream_session.py 6.9 失步恢复 —— 成员 REANCHOR 后
// 4s 比较各成员 shift,极差 >30ms 判失步(AIRPLAY_STALL_SHIFT_TOLERANCE_MS=30、
// AIRPLAY_STALL_SETTLE_SECONDS=4),处理退避 60s→900s(逐次翻倍)。
//
// MusicFlow 没有 cliairplay 的 binary shift 上报,但有**设备时钟偏移**:
//   - AP2:timing 通道 NTP offset(设备领先为正);
//   - RAOP:设备 timing 请求 ref 时间 − 本机单调时钟(设备领先为正)。
// 桥会话把「相对本流起播基线的偏移变化」折成 memberSkewUs 随 bridgeStats 每 2s
// 上报(child → supervisor → 本模块);本模块按组成员聚合比较:极差 >30ms 持续 4s
// ⇒ 打结构化告警 ev:"member-skew"。
//
// 本阶段只做检测 + 告警,**不动音频**。自动重锚(MA 是整组重锚)需要真机验证后
// 再接入 —— 静默改音频比漏报更糟。
//
// 口径诚实标注:偏移变化测的是**设备时钟跳变/重新同步**引起的出声平移;频率性慢漂
// (ppm 级,单曲内 <30ms)与「起播时就已经存在的常量偏移」不触发 —— 后者已由用户
// 延迟补偿(delayCalib)覆盖。
import { createLogger } from "../../utils/logger.js";

const log = createLogger("airplay-member-skew");

/** 失步判定阈值(µs):与 MA AIRPLAY_STALL_SHIFT_TOLERANCE_MS=30 同值。 */
export const MEMBER_SKEW_TOLERANCE_US = 30_000;
/** 样本保鲜期(ms):RAOP timing 约 3s 一次、AP2 1s 一次;10s 容忍偶发丢包。 */
export const MEMBER_SKEW_SAMPLE_FRESH_MS = 10_000;
/** 超阈值持续多久才判定(ms):对齐 MA 的 4s settle。 */
export const MEMBER_SKEW_SETTLE_MS = 4_000;
/** 告警冷却:首轮 60s,之后逐次翻倍到 900s(MA 同档退避);恢复同步即复位。 */
export const MEMBER_SKEW_HOLDOFF_MIN_MS = 60_000;
export const MEMBER_SKEW_HOLDOFF_MAX_MS = 900_000;

export interface MemberSkewSample {
  /** 相对本流起播基线的出声平移(µs,正 = 更晚出声)。 */
  skewUs: number;
  /** 采样时刻(ms)。 */
  atMs: number;
}

export interface MemberSkewReport {
  members: Array<{ deviceId: string; skewUs: number }>;
  /** 组内极差(µs)= max − min。 */
  rangeUs: number;
  minDeviceId: string;
  maxDeviceId: string;
}

/** 纯函数:按组内成员比较 skew 样本,返回失步报告(null = 样本不足/未超阈)。
 *  只统计保鲜期内(且不是未来时间)的样本;跨成员比较不看绝对值,只看极差。 */
export function evaluateMemberSkew(
  samples: Record<string, MemberSkewSample | undefined>,
  deviceIds: string[],
  nowMs: number,
): MemberSkewReport | null {
  const fresh: Array<{ deviceId: string; skewUs: number }> = [];
  for (const deviceId of deviceIds) {
    const s = samples[deviceId];
    if (!s || !Number.isFinite(s.skewUs) || !Number.isFinite(s.atMs)) continue;
    if (s.atMs > nowMs + 1_000) continue;
    if (nowMs - s.atMs > MEMBER_SKEW_SAMPLE_FRESH_MS) continue;
    fresh.push({ deviceId, skewUs: s.skewUs });
  }
  if (fresh.length < 2) return null;
  let min = fresh[0]!;
  let max = fresh[0]!;
  for (const m of fresh) {
    if (m.skewUs < min.skewUs) min = m;
    if (m.skewUs > max.skewUs) max = m;
  }
  const rangeUs = max.skewUs - min.skewUs;
  if (rangeUs <= MEMBER_SKEW_TOLERANCE_US) return null;
  return { members: fresh, rangeUs, minDeviceId: min.deviceId, maxDeviceId: max.deviceId };
}

interface GroupSkewState {
  /** 本轮「持续超阈」的起始时刻(0 = 当前未超阈)。 */
  overSinceMs: number;
  /** 上次告警时刻(0 = 从未)。 */
  lastWarnAtMs: number;
  /** 当前告警冷却(ms),逐次翻倍封顶。 */
  holdoffMs: number;
}

interface SkewState {
  samples: Record<string, MemberSkewSample>;
  groups: Record<string, GroupSkewState>;
}

const GKEY = "__mf_memberSkew_v1";

function skewState(): SkewState {
  const g = globalThis as unknown as Record<string, SkewState | undefined>;
  let s = g[GKEY];
  if (!s) {
    s = { samples: {}, groups: {} };
    g[GKEY] = s;
  }
  return s;
}

/** 测试注入:清空样本与组状态(生产永不调)。 */
export function resetMemberSkewForTest(): void {
  const st = skewState();
  st.samples = {};
  st.groups = {};
}

/** 推进某组的失步状态机;返回 true = 本次应告警。
 *  - 未超阈:清持续窗并复位退避(已恢复同步)。
 *  - 超阈:从首次超阈起计时,满 settle 且过冷却 ⇒ 告警,冷却翻倍。 */
export function advanceMemberSkewState(
  groupId: string,
  report: MemberSkewReport | null,
  nowMs: number,
): boolean {
  const st = skewState();
  const g = st.groups[groupId] ?? {
    overSinceMs: 0,
    lastWarnAtMs: 0,
    holdoffMs: MEMBER_SKEW_HOLDOFF_MIN_MS,
  };
  if (!report) {
    g.overSinceMs = 0;
    g.holdoffMs = MEMBER_SKEW_HOLDOFF_MIN_MS;
    st.groups[groupId] = g;
    return false;
  }
  if (g.overSinceMs === 0) g.overSinceMs = nowMs;
  const sustained = nowMs - g.overSinceMs >= MEMBER_SKEW_SETTLE_MS;
  const cooled = g.lastWarnAtMs === 0 || nowMs - g.lastWarnAtMs >= g.holdoffMs;
  st.groups[groupId] = g;
  if (!sustained || !cooled) return false;
  g.lastWarnAtMs = nowMs;
  g.overSinceMs = nowMs; // 告警后重新累积持续窗
  g.holdoffMs = Math.min(MEMBER_SKEW_HOLDOFF_MAX_MS, g.holdoffMs * 2);
  return true;
}

/** 组模块(动态 import 打破 airplay↔group 的静态依赖;只缓存模块本身,
 *  **不缓存组清单** —— 组可运行期增删,清单必须每次现取)。 */
type GroupModule = {
  getGroupManager(): { list(): Array<{ id: string; memberIds: string[] }> };
};
let groupModulePromise: Promise<GroupModule> | null = null;
function loadGroupModule(): Promise<GroupModule> {
  if (!groupModulePromise) {
    groupModulePromise = import("../group/index.js").catch((e) => {
      groupModulePromise = null; // 失败允许下次重试
      throw e;
    });
  }
  return groupModulePromise;
}

async function evaluateAllGroups(nowMs: number): Promise<void> {
  let groups: Array<{ id: string; memberIds: string[] }>;
  try {
    const m = await loadGroupModule();
    groups = m.getGroupManager().list().map((g) => ({ id: g.id, memberIds: g.memberIds }));
  } catch {
    return;
  }
  const st = skewState();
  for (const g of groups) {
    const deviceIds = g.memberIds
      .filter((m) => m.startsWith("airplay:"))
      .map((m) => m.slice("airplay:".length))
      .filter(Boolean);
    if (deviceIds.length < 2) {
      advanceMemberSkewState(g.id, null, nowMs);
      continue;
    }
    const report = evaluateMemberSkew(st.samples, deviceIds, nowMs);
    if (advanceMemberSkewState(g.id, report, nowMs) && report) {
      log.warn(`[airplay-bridge] ${JSON.stringify({
        ev: "member-skew",
        group: g.id,
        members: report.members.map((m) => ({ dev: m.deviceId, skewMs: Math.round(m.skewUs / 1000) })),
        rangeMs: Math.round(report.rangeUs / 1000),
        toleranceMs: MEMBER_SKEW_TOLERANCE_US / 1000,
        minDev: report.minDeviceId,
        maxDev: report.maxDeviceId,
        action: "warn(detect-only,不改音频)",
      })}`);
    }
  }
}

/** 记录某台桥成员的 skew 样本并触发跨成员评估(supervisor 每个 bridgeStats 调一次)。 */
export function noteMemberSkew(deviceId: string, skewUs: number | null, nowMs = Date.now()): void {
  const st = skewState();
  if (skewUs === null || !Number.isFinite(skewUs)) delete st.samples[deviceId];
  else st.samples[deviceId] = { skewUs, atMs: nowMs };
  void evaluateAllGroups(nowMs).catch(() => { /* 评估失败不影响水位链路 */ });
}
