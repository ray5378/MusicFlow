// ==================== 设备 timing 能力被动判定 + DB 持久化(2026-12-01) ====================
//
// 背景(GGMM 240A64FED051 实证):设备固件结构上从不发 RAOP timing 请求,旧的「零心跳
// 重建」每 45s 把它误判成接收端未接管 ⇒ TEARDOWN + 重握手,每次数据面断 5.4~5.5s。
// 要求:服务端自行判定设备会不会发 timing、固化到 DB、首次连接自动判定,且一次空洞都不留。
//
// 钉死:
//   ① 从未判定过(unknown)的设备满窗口零 timing ⇒ 直接 mark-absent(落 none),**不重建**;
//   ② 已证 capable 的设备零 timing 会话仍 rebuild(保留 MUZO 僵尸救援);
//   ③ 判定变化标 dirty,经 bridgeStats 回传主进程写 settings;主进程下发值初始化时不回写;
//   ④ resetLivenessBreaker 不得清掉能力判定(能力与熔断分离)。
import "../plugins/_env.js";

import { beforeEach, describe, expect, it } from "vitest";

import {
  clearTimingCapabilityDirty,
  notePersistedTimingCapability,
  noteTimingHeartbeatSeen,
  noteZeroHeartbeatProvenAbsent,
  noneCapabilityProbeDue,
  noneCapabilityUnreachable,
  resetLivenessBreaker,
  resetTimingCapability,
  timingCapabilityReport,
  timingHeartbeatCapability,
  zeroHeartbeatRebuildAction,
} from "../../src/services/airplay/bridgeSession.js";

const DEV = "240A64FED051";

function action(over: Partial<Parameters<typeof zeroHeartbeatRebuildAction>[0]> = {}) {
  return zeroHeartbeatRebuildAction({
    capability: "unknown",
    hasTimingHeartbeat: false,
    eligible: true,
    streamAgeMs: 45_000,
    thresholdMs: 45_000,
    nowMs: 1_000_000,
    cooldownUntil: 0,
    ...over,
  });
}

beforeEach(() => {
  resetTimingCapability();
  resetLivenessBreaker();
});

describe("zeroHeartbeatRebuildAction:判定边界", () => {
  it("起流未满判定窗 ⇒ 不动作", () => {
    expect(action({ streamAgeMs: 44_999 })).toBe("none");
    expect(action({ streamAgeMs: 0 })).toBe("none");
  });

  it("★ unknown + 满窗零 timing ⇒ 落 none(mark-absent),不重建", () => {
    expect(action({ streamAgeMs: 45_000 })).toBe("mark-absent");
    // 首次判定与 cooldown 无关(本来就不重建)
    expect(action({ streamAgeMs: 45_000, cooldownUntil: 2_000_000 })).toBe("mark-absent");
  });

  it("★ none(已固化不发 timing)⇒ 静默再久也不重建", () => {
    expect(action({ capability: "none", streamAgeMs: 86_400_000 })).toBe("none");
  });

  it("capable 设备本会话零 timing ⇒ 仍按原逻辑重建(接管失败/MUZO 僵尸)", () => {
    expect(action({ capability: "capable" })).toBe("rebuild");
  });

  it("已有 timing 心跳 ⇒ 零心跳路径不动作", () => {
    expect(action({ hasTimingHeartbeat: true })).toBe("none");
  });

  it("不满足起流条件(AP2/未连/暂停/重连中)⇒ 不动作", () => {
    expect(action({ eligible: false })).toBe("none");
  });

  it("capable 受 cooldown 约束 ⇒ 不动作", () => {
    expect(action({ capability: "capable", nowMs: 1_000_000, cooldownUntil: 1_000_001 })).toBe("none");
  });
});

describe("timing capability 状态机与持久化", () => {
  it("unknown → 零 timing 满窗 ⇒ none 且 dirty(待主进程落库)", () => {
    expect(timingHeartbeatCapability(DEV)).toBe("unknown");
    noteZeroHeartbeatProvenAbsent(DEV);
    expect(timingHeartbeatCapability(DEV)).toBe("none");
    expect(timingCapabilityReport(DEV).dirty).toBe(true);
    clearTimingCapabilityDirty(DEV);
    expect(timingCapabilityReport(DEV).dirty).toBe(false);
  });

  it("★ none → 收到 timing ⇒ capable 且 dirty(可撤销误判/换固件)", () => {
    noteZeroHeartbeatProvenAbsent(DEV);
    clearTimingCapabilityDirty(DEV);
    noteTimingHeartbeatSeen(DEV);
    expect(timingHeartbeatCapability(DEV)).toBe("capable");
    expect(timingCapabilityReport(DEV).dirty).toBe(true);
  });

  it("重复收到 timing / 重复落 none 不再标 dirty(避免每 tick 写库)", () => {
    noteTimingHeartbeatSeen(DEV);
    clearTimingCapabilityDirty(DEV);
    noteTimingHeartbeatSeen(DEV);
    expect(timingCapabilityReport(DEV).dirty).toBe(false);
    noteZeroHeartbeatProvenAbsent(DEV);
    clearTimingCapabilityDirty(DEV);
    noteZeroHeartbeatProvenAbsent(DEV);
    expect(timingCapabilityReport(DEV).dirty).toBe(false);
  });

  it("主进程下发持久化值:仅 unknown 时采用,且不标 dirty(不回写)", () => {
    notePersistedTimingCapability(DEV, "none");
    expect(timingHeartbeatCapability(DEV)).toBe("none");
    expect(timingCapabilityReport(DEV).dirty).toBe(false);
    // 已有判定不被下发值覆盖
    noteTimingHeartbeatSeen(DEV);
    clearTimingCapabilityDirty(DEV);
    notePersistedTimingCapability(DEV, "none");
    expect(timingHeartbeatCapability(DEV)).toBe("capable");
  });

  it("★ resetLivenessBreaker 不清能力判定(能力与熔断分离)", () => {
    noteZeroHeartbeatProvenAbsent(DEV);
    resetLivenessBreaker(DEV);
    expect(timingHeartbeatCapability(DEV)).toBe("none");
  });

  it("resetTimingCapability 支持单设备/全清", () => {
    noteZeroHeartbeatProvenAbsent("a");
    noteZeroHeartbeatProvenAbsent("b");
    resetTimingCapability("a");
    expect(timingHeartbeatCapability("a")).toBe("unknown");
    expect(timingHeartbeatCapability("b")).toBe("none");
    resetTimingCapability();
    expect(timingHeartbeatCapability("b")).toBe("unknown");
  });

  it("完整序列:首次被动落 none → 后续不重建;直到设备发 timing 升级 capable 才允许救援", () => {
    expect(action()).toBe("mark-absent");
    noteZeroHeartbeatProvenAbsent(DEV);
    clearTimingCapabilityDirty(DEV);
    // 后续任意窗口都不重建(即使静默很久)
    expect(
      action({ capability: timingHeartbeatCapability(DEV), streamAgeMs: 10_000_000 }),
    ).toBe("none");
    // 设备开始发 timing ⇒ capable;将来零 timing 会话才允许重建
    noteTimingHeartbeatSeen(DEV);
    expect(action({ capability: timingHeartbeatCapability(DEV) })).toBe("rebuild");
  });
});

describe("capability=none 的离线探活（2026-12-02）", () => {
  const due = (over: Partial<Parameters<typeof noneCapabilityProbeDue>[0]> = {}) =>
    noneCapabilityProbeDue({
      capability: "none",
      eligible: true,
      lastProbeAtMs: 0,
      nowMs: 60_000,
      ...over,
    });

  it("仅 capability=none 且满足周期才探活", () => {
    expect(due()).toBe(true);
    expect(due({ nowMs: 59_999 })).toBe(false);
    expect(due({ capability: "capable" })).toBe(false);
    expect(due({ capability: "unknown" })).toBe(false);
    expect(due({ eligible: false })).toBe(false);
    expect(due({ intervalMs: 10_000, nowMs: 10_000 })).toBe(true);
  });

  it("连续不可达 ≥5 轮才判死（容忍 Wi-Fi 抖动/AP 重启）", () => {
    expect(noneCapabilityUnreachable(4)).toBe(false);
    expect(noneCapabilityUnreachable(5)).toBe(true);
    expect(noneCapabilityUnreachable(3, 3)).toBe(true);
  });
});
