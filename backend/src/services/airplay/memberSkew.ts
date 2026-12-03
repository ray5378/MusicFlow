// ==================== C-13/S-09/G-08 跨成员失步检测与自动重锚(主进程)====================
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
// [C-13] 自动重锚:告警同一拍按**有效出声偏移**(skewUs + 已施加校准量)求组内中位数,
// 把偏离中位数超过半个容差(15ms)的 RAOP 成员原地 retime 拉回中位数
// (control.bridgeSetMemberSkewCorrection → bridgeSetDelayDevice → retimeByUs)。
//   - 目标取中位数而非 0:基线是每个成员各自的起播采样,绝对值不可跨设备比较,
//     只保证「相对齐」;公共偏移交给用户延迟补偿。
//   - 单次/累计位移上限 2s;超出只告警(requires-rebuild),交给会话看门狗重建,
//     避免一次巨幅 retime 把设备侧队列打空。
//   - AP2 出口 applyAnchorShift 是 no-op ⇒ 只告警不重锚。
//   - 环境变量 MF_AIRPLAY_SKEW_REANCHOR=0 可整体关闭自动动作(只保留告警)。
//   - 冷却沿用告警状态机(60s→900s 指数退避),避免测量噪声导致来回平移。
//
// 口径诚实标注:偏移变化测的是**设备时钟跳变/重新同步**引起的出声平移;频率性慢漂
// (ppm 级,单曲内 <30ms)与「起播时就已经存在的常量偏移」不触发 —— 后者已由用户
// 延迟补偿(delayCalib)覆盖。自动重锚是否被设备采纳(SYNC 无回执)需真机听感复核。
import { createLogger } from "../../utils/logger.js";

const log = createLogger("airplay-member-skew");

/** 失步判定阈值(µs):与 MA AIRPLAY_STALL_SHIFT_TOLERANCE_MS=30 同值。 */
export const MEMBER_SKEW_TOLERANCE_US = 30_000;
/** 自动重锚的单成员触发阈值(µs):半个容差 —— 把所有人拉进 ±15ms 即满足极差 ≤30ms。 */
export const MEMBER_SKEW_CORRECT_TOLERANCE_US = MEMBER_SKEW_TOLERANCE_US / 2;
/** 单次自动重锚上限(µs):超过视为设备级时钟跳变,交给会话看门狗重建而不是硬 retime。 */
export const MEMBER_SKEW_MAX_STEP_US = 2_000_000;
/** 自动重锚累计上限(µs):系统校准量不得无限叠加。 */
export const MEMBER_SKEW_MAX_CUMULATIVE_US = 2_000_000;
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
  /** [C-13] 本会话当前已施加的系统校准位移(µs,正 = 更晚出声);
   *  有效出声偏移 = skewUs + appliedUs。缺省 0 = 兼容旧调用/旧测试。 */
  appliedUs?: number;
  /** AP2 出口无法原地 retime(applyAnchorShift no-op)⇒ 只告警不自动重锚。 */
  isAp2?: boolean;
}

export interface MemberSkewReport {
  /** 各组员的有效出声偏移(µs,已含系统校准量)。 */
  members: Array<{ deviceId: string; skewUs: number }>;
  /** 组内极差(µs)= max − min(基于有效出声偏移)。 */
  rangeUs: number;
  minDeviceId: string;
  maxDeviceId: string;
}

/** 自动重锚计划(skip 非空 = 本次不动作,只留痕)。 */
export interface MemberSkewCorrection {
  deviceId: string;
  /** 本次应叠加的位移(µs,正 = 更晚出声);skip 非空时为 0。 */
  deltaUs: number;
  /** 叠加后的系统校准累计量(µs);执行端按「用户补偿 + 本值」绝对下发。 */
  nextCorrectionUs: number;
  /** 相对组内中位数的残差(µs)。 */
  residualUs: number;
  skip?: "ap2" | "aligned" | "too-large";
}

interface FreshMember {
  deviceId: string;
  skewUs: number;
  appliedUs: number;
  isAp2: boolean;
}

/** 取保鲜期内、有效出声偏移可算的成员(与告警/重锚共用同一口径)。 */
function freshMembers(
  samples: Record<string, MemberSkewSample | undefined>,
  deviceIds: string[],
  nowMs: number,
): FreshMember[] {
  const fresh: FreshMember[] = [];
  for (const deviceId of deviceIds) {
    const s = samples[deviceId];
    if (!s || !Number.isFinite(s.skewUs) || !Number.isFinite(s.atMs)) continue;
    if (s.atMs > nowMs + 1_000) continue;
    if (nowMs - s.atMs > MEMBER_SKEW_SAMPLE_FRESH_MS) continue;
    const applied = Number.isFinite(s.appliedUs) ? (s.appliedUs as number) : 0;
    fresh.push({ deviceId, skewUs: s.skewUs + applied, appliedUs: applied, isAp2: s.isAp2 === true });
  }
  return fresh;
}

/** 纯函数:按组内成员比较有效出声偏移,返回失步报告(null = 样本不足/未超阈)。
 *  只统计保鲜期内(且不是未来时间)的样本;跨成员比较只看极差,不看绝对值
 *  (各成员基线/时钟域不同,绝对值不可比)。 */
export function evaluateMemberSkew(
  samples: Record<string, MemberSkewSample | undefined>,
  deviceIds: string[],
  nowMs: number,
): MemberSkewReport | null {
  const fresh = freshMembers(samples, deviceIds, nowMs);
  if (fresh.length < 2) return null;
  let min = fresh[0]!;
  let max = fresh[0]!;
  for (const m of fresh) {
    if (m.skewUs < min.skewUs) min = m;
    if (m.skewUs > max.skewUs) max = m;
  }
  const rangeUs = max.skewUs - min.skewUs;
  if (rangeUs <= MEMBER_SKEW_TOLERANCE_US) return null;
  return {
    members: fresh.map((m) => ({ deviceId: m.deviceId, skewUs: m.skewUs })),
    rangeUs,
    minDeviceId: min.deviceId,
    maxDeviceId: max.deviceId,
  };
}

/** 纯函数:生成自动重锚计划 —— 以组内有效出声偏移的中位数为目标,
 *  |残差| > 半个容差且为 RAOP 成员的才动作;AP2/超上限只带 skip 留痕。 */
export function planMemberSkewCorrections(
  samples: Record<string, MemberSkewSample | undefined>,
  deviceIds: string[],
  nowMs: number,
): MemberSkewCorrection[] {
  const fresh = freshMembers(samples, deviceIds, nowMs);
  if (fresh.length < 2) return [];
  const sorted = fresh.map((m) => m.skewUs).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
  const plan: MemberSkewCorrection[] = [];
  for (const m of fresh) {
    const residualUs = m.skewUs - median;
    if (m.isAp2) {
      if (Math.abs(residualUs) > MEMBER_SKEW_CORRECT_TOLERANCE_US) {
        plan.push({ deviceId: m.deviceId, deltaUs: 0, nextCorrectionUs: m.appliedUs, residualUs, skip: "ap2" });
      }
      continue;
    }
    if (Math.abs(residualUs) <= MEMBER_SKEW_CORRECT_TOLERANCE_US) continue;
    const deltaUs = -residualUs;
    const nextCorrectionUs = m.appliedUs + deltaUs;
    if (Math.abs(deltaUs) > MEMBER_SKEW_MAX_STEP_US || Math.abs(nextCorrectionUs) > MEMBER_SKEW_MAX_CUMULATIVE_US) {
      plan.push({ deviceId: m.deviceId, deltaUs: 0, nextCorrectionUs: m.appliedUs, residualUs, skip: "too-large" });
      continue;
    }
    plan.push({ deviceId: m.deviceId, deltaUs, nextCorrectionUs, residualUs });
  }
  return plan;
}

/** 自动重锚总开关(缺省开;MF_AIRPLAY_SKEW_REANCHOR=0 只保留告警)。 */
export function memberSkewAutoReanchorEnabled(): boolean {
  return process.env.MF_AIRPLAY_SKEW_REANCHOR !== "0";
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

/** 推进某组的失步状态机;返回 true = 本次应告警/重锚。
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

/** 执行一条自动重锚(control 动态 import,避免 airplay 内部环)。成功后把校准量写回样本,
 *  让下一次评估立即用新值(子进程下一次 bridgeStats 会带回权威值)。 */
async function applyCorrection(groupId: string, c: MemberSkewCorrection): Promise<void> {
  try {
    const m = await import("./control.js");
    const ok = await m.bridgeSetMemberSkewCorrection(c.deviceId, c.nextCorrectionUs);
    if (!ok) {
      log.warn(`[airplay-bridge] ${JSON.stringify({
        ev: "member-reanchor-failed", group: groupId, dev: c.deviceId,
        deltaMs: Math.round(c.deltaUs / 1000), correctionMs: Math.round(c.nextCorrectionUs / 1000),
        note: "无桥会话/子进程未运行;本拍不动作",
      })}`);
      return;
    }
    const s = skewState().samples[c.deviceId];
    if (s) s.appliedUs = c.nextCorrectionUs;
    log.warn(`[airplay-bridge] ${JSON.stringify({
      ev: "member-reanchor", group: groupId, dev: c.deviceId,
      deltaMs: Math.round(c.deltaUs / 1000),
      residualMs: Math.round(c.residualUs / 1000),
      correctionMs: Math.round(c.nextCorrectionUs / 1000),
      note: "RAOP 原地 retime 拉回组中位数(不重建会话)",
    })}`);
  } catch (e) {
    log.warn(`[airplay-bridge] 自动重锚下发异常 dev=${c.deviceId}: ${(e as Error)?.message ?? String(e)}`);
  }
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
    const fire = advanceMemberSkewState(g.id, report, nowMs);
    if (!fire || !report) continue;
    const plan = memberSkewAutoReanchorEnabled()
      ? planMemberSkewCorrections(st.samples, deviceIds, nowMs)
      : [];
    const actionable = plan.filter((c) => !c.skip);
    log.warn(`[airplay-bridge] ${JSON.stringify({
      ev: "member-skew",
      group: g.id,
      members: report.members.map((m) => ({ dev: m.deviceId, skewMs: Math.round(m.skewUs / 1000) })),
      rangeMs: Math.round(report.rangeUs / 1000),
      toleranceMs: MEMBER_SKEW_TOLERANCE_US / 1000,
      minDev: report.minDeviceId,
      maxDev: report.maxDeviceId,
      action: actionable.length > 0 ? "reanchor" : "warn",
      planned: plan.map((c) => ({
        dev: c.deviceId,
        deltaMs: Math.round(c.deltaUs / 1000),
        correctionMs: Math.round(c.nextCorrectionUs / 1000),
        ...(c.skip ? { skip: c.skip } : {}),
      })),
    })}`);
    for (const c of plan) {
      if (c.skip === "too-large") {
        log.warn(`[airplay-bridge] ${JSON.stringify({
          ev: "member-skew-too-large", group: g.id, dev: c.deviceId,
          residualMs: Math.round(c.residualUs / 1000),
          limitMs: MEMBER_SKEW_MAX_CUMULATIVE_US / 1000,
          note: "超出自动 retime 上限 ⇒ 交给会话看门狗重建",
        })}`);
      }
    }
    for (const c of actionable) void applyCorrection(g.id, c);
  }
}

/** 记录某台桥成员的 skew 样本并触发跨成员评估(supervisor 每个 bridgeStats 调一次)。 */
export function noteMemberSkew(
  deviceId: string,
  skewUs: number | null,
  opts?: { isAp2?: boolean; appliedUs?: number },
  nowMs = Date.now(),
): void {
  const st = skewState();
  if (skewUs === null || !Number.isFinite(skewUs)) {
    delete st.samples[deviceId];
  } else {
    const applied = opts?.appliedUs;
    st.samples[deviceId] = {
      skewUs,
      atMs: nowMs,
      appliedUs: typeof applied === "number" && Number.isFinite(applied) ? applied : 0,
      isAp2: opts?.isAp2 === true,
    };
  }
  void evaluateAllGroups(nowMs).catch(() => { /* 评估失败不影响水位链路 */ });
}
