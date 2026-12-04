// ==================== 数据面持续不可达 ⇒ 自动重握手(2026-12-04) ====================
//
// 背景(GGMM 240A64FED051 实证):容器/设备重启后桥复用旧 RAOP 会话,设备音频口关闭,
// RTSP 仍 200 但所有 RTP 包 ECONNREFUSED;旧策略「保持会话延续」永不自愈,人工把设备
// 移出/加回组(整路由重建)立刻恢复。这里钉死自动重握手的判据与退避:
//   ① 近 30s 不可达 <3 次(或开关关闭)⇒ 永不动手;
//   ② 首次不可达只 arm,持续未满 sustainMs 不动手;
//   ③ 满 sustainMs 且冷却结束 ⇒ rebuild,attempts+1;
//   ④ 冷却内不重复;达到 maxAttempts ⇒ giveup 仅一次,之后保持 none;
//   ⑤ 恢复(不可达归零)⇒ 状态全复位(下一段故障重新计次数);
//   ⑥ env 解析:缺省 3/12000/120000/2,非法值回落、上下限收敛、=0 关闭。
import { describe, expect, it } from "vitest";

import {
  dataPlaneRehandshakeConfigFromEnv,
  nextDataPlaneRehandshake,
  type DataPlaneRehandshakeConfig,
  type DataPlaneRehandshakeState,
} from "../../src/services/airplay/dataPlaneLiveness.js";

const CFG: DataPlaneRehandshakeConfig = {
  enabled: true,
  threshold: 3,
  sustainMs: 12_000,
  cooldownMs: 120_000,
  maxAttempts: 2,
};

const FRESH: DataPlaneRehandshakeState = { downSinceMs: 0, attempts: 0, lastAtMs: 0, gaveUp: false };

function step(
  state: DataPlaneRehandshakeState,
  sendErrors30s: number,
  nowMs: number,
  over: Partial<DataPlaneRehandshakeConfig> = {},
) {
  return nextDataPlaneRehandshake({ ...CFG, ...over, ...state, sendErrors30s, nowMs });
}

describe("nextDataPlaneRehandshake", () => {
  it("近 30s 不可达未达阈值(2 次)⇒ 不动手", () => {
    const r = step(FRESH, 2, 1_000);
    expect(r.action).toBe("none");
    expect(r.state).toEqual(FRESH);
  });

  it("首次不可达 ⇒ 只 arm 并记起点", () => {
    const r = step(FRESH, 3, 1_000);
    expect(r.action).toBe("arm");
    expect(r.state.downSinceMs).toBe(1_000);
    expect(r.state.attempts).toBe(0);
  });

  it("持续未满 sustainMs ⇒ 不动手", () => {
    const r = step({ ...FRESH, downSinceMs: 1_000 }, 3, 1_000 + 11_000);
    expect(r.action).toBe("none");
    expect(r.state.attempts).toBe(0);
  });

  it("满 sustainMs ⇒ rebuild,attempts+1 并记 lastAt", () => {
    const r = step({ ...FRESH, downSinceMs: 1_000 }, 3, 1_000 + 12_000);
    expect(r.action).toBe("rebuild");
    expect(r.state.attempts).toBe(1);
    expect(r.state.lastAtMs).toBe(13_000);
    expect(r.state.downSinceMs).toBe(1_000);
  });

  it("冷却期内不重复重建", () => {
    const r = step({ downSinceMs: 1_000, attempts: 1, lastAtMs: 13_000, gaveUp: false }, 3, 13_000 + 60_000);
    expect(r.action).toBe("none");
    expect(r.state.attempts).toBe(1);
  });

  it("冷却结束 ⇒ 第二次重建", () => {
    const r = step({ downSinceMs: 1_000, attempts: 1, lastAtMs: 13_000, gaveUp: false }, 3, 13_000 + 120_000);
    expect(r.action).toBe("rebuild");
    expect(r.state.attempts).toBe(2);
  });

  it("达到 maxAttempts ⇒ giveup 仅一次,之后保持 none", () => {
    const st: DataPlaneRehandshakeState = { downSinceMs: 1_000, attempts: 2, lastAtMs: 13_000, gaveUp: false };
    const first = step(st, 3, 500_000);
    expect(first.action).toBe("giveup");
    expect(first.state.gaveUp).toBe(true);
    const second = step(first.state, 3, 500_001);
    expect(second.action).toBe("none");
    expect(second.state.gaveUp).toBe(true);
  });

  it("恢复(不可达归零)⇒ 状态全复位,下一段故障重新计数", () => {
    const r = step({ downSinceMs: 1_000, attempts: 2, lastAtMs: 13_000, gaveUp: true }, 0, 600_000);
    expect(r.action).toBe("none");
    expect(r.state).toEqual(FRESH);
    const again = step(r.state, 3, 600_001);
    expect(again.action).toBe("arm");
  });

  it("开关关闭 ⇒ 永不动手且复位", () => {
    const r = step({ ...FRESH, downSinceMs: 1_000 }, 99, 600_000, { enabled: false });
    expect(r.action).toBe("none");
    expect(r.state).toEqual(FRESH);
  });
});

describe("dataPlaneRehandshakeConfigFromEnv", () => {
  it("缺省值", () => {
    // [2026-12-04] 默认关闭(其余字段沿用缺省)
    expect(dataPlaneRehandshakeConfigFromEnv({})).toEqual({ ...CFG, enabled: false });
  });

  it("=0 关闭", () => {
    // [2026-12-04] 默认关闭:老设备音频口稳定拒连但仍出声,不能触发重建。
    expect(dataPlaneRehandshakeConfigFromEnv({}).enabled).toBe(false);
    expect(dataPlaneRehandshakeConfigFromEnv({ MF_AIRPLAY_DATAPLANE_REHANDSHAKE: "0" }).enabled).toBe(false);
    expect(dataPlaneRehandshakeConfigFromEnv({ MF_AIRPLAY_DATAPLANE_REHANDSHAKE: "1" }).enabled).toBe(true);
  });

  it("合法覆盖", () => {
    const c = dataPlaneRehandshakeConfigFromEnv({
      MF_AIRPLAY_DATAPLANE_REHANDSHAKE_MS: "20000",
      MF_AIRPLAY_DATAPLANE_REHANDSHAKE_COOLDOWN_MS: "60000",
      MF_AIRPLAY_DATAPLANE_REHANDSHAKE_MAX: "3",
    });
    expect(c.sustainMs).toBe(20_000);
    expect(c.cooldownMs).toBe(60_000);
    expect(c.maxAttempts).toBe(3);
  });

  it("非法值回落缺省、越界收敛", () => {
    const c = dataPlaneRehandshakeConfigFromEnv({
      MF_AIRPLAY_DATAPLANE_REHANDSHAKE_MS: "abc",
      MF_AIRPLAY_DATAPLANE_REHANDSHAKE_COOLDOWN_MS: "1",
      MF_AIRPLAY_DATAPLANE_REHANDSHAKE_MAX: "99",
    });
    expect(c.sustainMs).toBe(12_000);
    expect(c.cooldownMs).toBe(30_000);
    expect(c.maxAttempts).toBe(10);
    const low = dataPlaneRehandshakeConfigFromEnv({
      MF_AIRPLAY_DATAPLANE_REHANDSHAKE_MS: "1",
      MF_AIRPLAY_DATAPLANE_REHANDSHAKE_MAX: "0",
    });
    expect(low.sustainMs).toBe(5_000);
    expect(low.maxAttempts).toBe(1);
  });
});
