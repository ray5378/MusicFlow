// ==================== 桥恢复期判定单测(2026-12-04) ====================
//
// 背景(GGMM 240A64FED051 服务端重启→恢复):设备上线补桥先完成 RECORD(200)并重推
// 初始音量,但音频泵 12.2s 后才接上;设备约 10s 收不到音频就关音频口,首包起全是
// ECONNREFUSED,旧策略「保持会话延续」永不自愈。这里钉死 4 处修复的纯判据:
//   ① RECORD→首包空窗超阈 ⇒ 起流前先干净重握手;
//   ② 首包/起流初期 ECONNREFUSED ⇒ 限次 TEARDOWN+重握手;
//   ③ 握手前 TCP 5000 + RTSP OPTIONS 就绪判定(通/等/放弃);
//   ④ 恢复期抑制初始音量重推。
import { describe, expect, it } from "vitest";

import {
  bridgeRecoveryConfigFromEnv,
  readinessVerdict,
  shouldEarlyRehandshakeOnSendErrors,
  shouldDeferHandshakeUntilFirstAudio,
  shouldRehandshakeBeforeFirstPacket,
  shouldSuppressInitialVolumeOnRecovery,
  type BridgeRecoveryConfig,
} from "../../src/services/airplay/bridgeRecovery.js";

const CFG: BridgeRecoveryConfig = {
  firstPacketGapMs: 6_000,
  firstPacketMaxAttempts: 1,
  earlySendErrWindowMs: 8_000,
  earlySendErrThreshold: 3,
  earlySendErrMaxAttempts: 1,
  readinessGate: true,
  readinessWaitMs: 3_000,
  readinessRetryMs: 400,
};

describe("shouldRehandshakeBeforeFirstPacket(① RECORD→首包空窗)", () => {
  const base = {
    recordAgeMs: 6_000,
    thresholdMs: CFG.firstPacketGapMs,
    firstPacketSent: false,
    paused: false,
    reconnecting: false,
    closed: false,
    attempts: 0,
    maxAttempts: CFG.firstPacketMaxAttempts,
  };

  it("空窗未达阈值(5.9s)⇒ 正常起流,不重握手", () => {
    expect(shouldRehandshakeBeforeFirstPacket({ ...base, recordAgeMs: 5_900 })).toBe(false);
  });

  it("空窗达到/超过阈值(6s/12.2s)⇒ 先干净重握手", () => {
    expect(shouldRehandshakeBeforeFirstPacket(base)).toBe(true);
    expect(shouldRehandshakeBeforeFirstPacket({ ...base, recordAgeMs: 12_200 })).toBe(true);
  });

  it("首包已发出 ⇒ 不再为空窗重握手", () => {
    expect(shouldRehandshakeBeforeFirstPacket({ ...base, firstPacketSent: true })).toBe(false);
  });

  it("暂停/重连中/已关闭 ⇒ 不动作", () => {
    expect(shouldRehandshakeBeforeFirstPacket({ ...base, paused: true })).toBe(false);
    expect(shouldRehandshakeBeforeFirstPacket({ ...base, reconnecting: true })).toBe(false);
    expect(shouldRehandshakeBeforeFirstPacket({ ...base, closed: true })).toBe(false);
  });

  it("额度用尽(maxAttempts=1)⇒ 不再重握手", () => {
    expect(shouldRehandshakeBeforeFirstPacket({ ...base, attempts: 1 })).toBe(false);
  });

  it("recordAge 负数(未知)按 0 ⇒ 不动作", () => {
    expect(shouldRehandshakeBeforeFirstPacket({ ...base, recordAgeMs: -1 })).toBe(false);
  });
});

describe("shouldEarlyRehandshakeOnSendErrors(② 早期 ECONNREFUSED)", () => {
  const base = {
    streamAgeMs: 2_000,
    windowMs: CFG.earlySendErrWindowMs,
    firstPacketSent: true,
    sendErrors30s: CFG.earlySendErrThreshold,
    threshold: CFG.earlySendErrThreshold,
    attempts: 0,
    maxAttempts: CFG.earlySendErrMaxAttempts,
    paused: false,
    reconnecting: false,
    closed: false,
  };

  it("首包还没发出且已 ECONNREFUSED ≥3 次 ⇒ 立即限次重握手", () => {
    expect(shouldEarlyRehandshakeOnSendErrors({ ...base, firstPacketSent: false })).toBe(true);
  });

  it("起流 2s 内(早期窗口)ECONNREFUSED ≥3 次 ⇒ 重握手", () => {
    expect(shouldEarlyRehandshakeOnSendErrors(base)).toBe(true);
    expect(shouldEarlyRehandshakeOnSendErrors({ ...base, streamAgeMs: 8_000 })).toBe(true);
  });

  it("已过早期窗口(>8s)⇒ 回到「保持会话延续」,不重握手", () => {
    expect(shouldEarlyRehandshakeOnSendErrors({ ...base, streamAgeMs: 8_001 })).toBe(false);
  });

  it("不可达次数未达阈值(2 次)⇒ 不动作", () => {
    expect(shouldEarlyRehandshakeOnSendErrors({ ...base, sendErrors30s: 2 })).toBe(false);
  });

  it("额度用尽 ⇒ 不再重握手(防自持循环)", () => {
    expect(shouldEarlyRehandshakeOnSendErrors({ ...base, attempts: 1 })).toBe(false);
  });

  it("暂停/重连中/已关闭 ⇒ 不动作", () => {
    expect(shouldEarlyRehandshakeOnSendErrors({ ...base, paused: true })).toBe(false);
    expect(shouldEarlyRehandshakeOnSendErrors({ ...base, reconnecting: true })).toBe(false);
    expect(shouldEarlyRehandshakeOnSendErrors({ ...base, closed: true })).toBe(false);
  });

  it("sendErrors30s 非法(NaN)⇒ 不动作", () => {
    expect(shouldEarlyRehandshakeOnSendErrors({ ...base, sendErrors30s: Number.NaN })).toBe(false);
  });
});

describe("readinessVerdict(③ TCP5000 + RTSP OPTIONS 就绪)", () => {
  it("TCP 与 OPTIONS 都通 ⇒ ready", () => {
    expect(readinessVerdict({ tcp: "open", optionsReachable: true, waitedMs: 0, waitMs: 3_000 })).toBe("ready");
  });

  it("TCP 通但 OPTIONS 无应答 ⇒ 仍就绪(OPTIONS 由 RAOP 握手自身判定)", () => {
    expect(readinessVerdict({ tcp: "open", optionsReachable: false, waitedMs: 0, waitMs: 3_000 })).toBe("ready");
  });

  it("端口明确拒连(设备音频口关闭)⇒ 未到上限继续等,到上限放弃", () => {
    expect(readinessVerdict({ tcp: "refused", optionsReachable: false, waitedMs: 0, waitMs: 3_000 })).toBe("wait");
    expect(readinessVerdict({ tcp: "refused", optionsReachable: false, waitedMs: 3_000, waitMs: 3_000 })).toBe("give-up");
  });

  it("waitMs=0 ⇒ 拒连立即放弃(只探一次)", () => {
    expect(readinessVerdict({ tcp: "refused", optionsReachable: false, waitedMs: 0, waitMs: 0 })).toBe("give-up");
  });

  it("TCP 不可达/超时 ⇒ 不能证明设备栈已死,放行交完整握手判定", () => {
    expect(readinessVerdict({ tcp: "unreachable", optionsReachable: false, waitedMs: 0, waitMs: 3_000 })).toBe("ready");
  });
});

describe("shouldDeferHandshakeUntilFirstAudio(① 推迟变体)", () => {
  it("恢复期请求且 RAOP ⇒ 等首帧再握手", () => {
    expect(shouldDeferHandshakeUntilFirstAudio(true, "raop")).toBe(true);
  });

  it("正常起播(未请求)⇒ 照旧先握手", () => {
    expect(shouldDeferHandshakeUntilFirstAudio(undefined, "raop")).toBe(false);
    expect(shouldDeferHandshakeUntilFirstAudio(false, "raop")).toBe(false);
  });

  it("AP2 会话 ⇒ 不推迟(AP2 建链必须在出流前完成)", () => {
    expect(shouldDeferHandshakeUntilFirstAudio(true, "ap2-realtime")).toBe(false);
  });
});

describe("shouldSuppressInitialVolumeOnRecovery(④ 恢复期不重推音量)", () => {
  it("恢复期(设备上线补桥/数据面重建/resume 补建)⇒ 抑制", () => {
    expect(shouldSuppressInitialVolumeOnRecovery(true)).toBe(true);
  });

  it("正常起播/用户播中加入(undefined/false)⇒ 照旧推组音量", () => {
    expect(shouldSuppressInitialVolumeOnRecovery(undefined)).toBe(false);
    expect(shouldSuppressInitialVolumeOnRecovery(false)).toBe(false);
  });
});

describe("bridgeRecoveryConfigFromEnv", () => {
  it("缺省值", () => {
    expect(bridgeRecoveryConfigFromEnv({})).toEqual(CFG);
  });

  it("合法覆盖", () => {
    const c = bridgeRecoveryConfigFromEnv({
      MF_BRIDGE_RAOP_FIRSTPACKET_GAP_MS: "8000",
      MF_BRIDGE_RAOP_FIRSTPACKET_MAX: "2",
      MF_BRIDGE_RAOP_EARLY_SENDERR_WINDOW_MS: "10000",
      MF_BRIDGE_RAOP_EARLY_SENDERR_THRESHOLD: "5",
      MF_BRIDGE_RAOP_EARLY_SENDERR_MAX: "3",
      MF_BRIDGE_READINESS_WAIT_MS: "5000",
      MF_BRIDGE_READINESS_RETRY_MS: "500",
    });
    expect(c.firstPacketGapMs).toBe(8_000);
    expect(c.firstPacketMaxAttempts).toBe(2);
    expect(c.earlySendErrWindowMs).toBe(10_000);
    expect(c.earlySendErrThreshold).toBe(5);
    expect(c.earlySendErrMaxAttempts).toBe(3);
    expect(c.readinessWaitMs).toBe(5_000);
    expect(c.readinessRetryMs).toBe(500);
  });

  it("非法值回落缺省、越界收敛", () => {
    const c = bridgeRecoveryConfigFromEnv({
      MF_BRIDGE_RAOP_FIRSTPACKET_GAP_MS: "abc",
      MF_BRIDGE_RAOP_FIRSTPACKET_MAX: "99",
      MF_BRIDGE_RAOP_EARLY_SENDERR_WINDOW_MS: "1",
      MF_BRIDGE_RAOP_EARLY_SENDERR_THRESHOLD: "0",
      MF_BRIDGE_RAOP_EARLY_SENDERR_MAX: "0",
      MF_BRIDGE_READINESS_WAIT_MS: "-1",
      MF_BRIDGE_READINESS_RETRY_MS: "1",
    });
    expect(c.firstPacketGapMs).toBe(6_000);
    expect(c.firstPacketMaxAttempts).toBe(3);
    expect(c.earlySendErrWindowMs).toBe(1_000);
    expect(c.earlySendErrThreshold).toBe(1);
    expect(c.earlySendErrMaxAttempts).toBe(1);
    expect(c.readinessWaitMs).toBe(0);
    expect(c.readinessRetryMs).toBe(100);
  });

  it("就绪探测开关:缺省开,=0 关", () => {
    expect(bridgeRecoveryConfigFromEnv({}).readinessGate).toBe(true);
    expect(bridgeRecoveryConfigFromEnv({ MF_BRIDGE_READINESS_GATE: "0" }).readinessGate).toBe(false);
    expect(bridgeRecoveryConfigFromEnv({ MF_BRIDGE_READINESS_GATE: "1" }).readinessGate).toBe(true);
  });
});
