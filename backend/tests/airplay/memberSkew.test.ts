// ==================== P1-04 跨成员失步检测 ====================
//
// 钉死:
//   ① 跨成员比较只看极差,>30ms(严格大于)才算失步;单个成员无从比较;
//   ② 样本过期(RAOP timing 约 3s 一拍)不得参与比较,避免用旧偏移误报;
//   ③ 持续超阈 4s 才告警(MA settle),告警后 60s→900s 指数退避;
//   ④ 恢复同步即清持续窗并复位退避;
//   ⑤ RAOP timing ref → 时钟偏移(µs)的换算与非法报文防护。
import { beforeEach, describe, expect, it } from "vitest";

import {
  MEMBER_SKEW_HOLDOFF_MAX_MS,
  MEMBER_SKEW_SAMPLE_FRESH_MS,
  MEMBER_SKEW_SETTLE_MS,
  MEMBER_SKEW_TOLERANCE_US,
  advanceMemberSkewState,
  evaluateMemberSkew,
  resetMemberSkewForTest,
  type MemberSkewSample,
} from "../../src/services/airplay/memberSkew.js";
import { ntpFromHostUs } from "../../src/utils/hostClock.js";
import { raopDeviceClockOffsetUs } from "../../src/services/airplay/raop.js";

const NOW = 1_000_000;

function sample(skewUs: number, atMs = NOW): MemberSkewSample {
  return { skewUs, atMs };
}

beforeEach(() => {
  resetMemberSkewForTest();
});

describe("evaluateMemberSkew:阈值与样本口径", () => {
  it("两成员差 <30ms ⇒ 不失步", () => {
    const r = evaluateMemberSkew({ a: sample(0), b: sample(29_999) }, ["a", "b"], NOW);
    expect(r).toBeNull();
  });

  it("恰好 30ms(不严格大于)⇒ 不失步(与 MA >30ms 同口径)", () => {
    const r = evaluateMemberSkew({ a: sample(0), b: sample(MEMBER_SKEW_TOLERANCE_US) }, ["a", "b"], NOW);
    expect(r).toBeNull();
  });

  it("★ 差 30ms+1µs ⇒ 判失步,报极差与两端成员", () => {
    const r = evaluateMemberSkew(
      { a: sample(0), b: sample(MEMBER_SKEW_TOLERANCE_US + 1) },
      ["a", "b"],
      NOW,
    );
    expect(r).not.toBeNull();
    expect(r!.rangeUs).toBe(MEMBER_SKEW_TOLERANCE_US + 1);
    expect(r!.minDeviceId).toBe("a");
    expect(r!.maxDeviceId).toBe("b");
    expect(r!.members).toHaveLength(2);
  });

  it("符号无关:一台提前、一台延后,极差照算", () => {
    const r = evaluateMemberSkew({ a: sample(-20_000), b: sample(20_000) }, ["a", "b"], NOW);
    expect(r!.rangeUs).toBe(40_000);
    expect(r!.minDeviceId).toBe("a");
    expect(r!.maxDeviceId).toBe("b");
  });

  it("★ 过期样本不参与比较(只剩 1 个新鲜样本 ⇒ 无从判定)", () => {
    const r = evaluateMemberSkew(
      { a: sample(0, NOW - MEMBER_SKEW_SAMPLE_FRESH_MS - 1), b: sample(100_000) },
      ["a", "b"],
      NOW,
    );
    expect(r).toBeNull();
  });

  it("未来时间戳 / 非法值样本被丢弃", () => {
    const r = evaluateMemberSkew(
      { a: sample(0, NOW + 2_000), b: { skewUs: Number.NaN, atMs: NOW }, c: sample(90_000) },
      ["a", "b", "c"],
      NOW,
    );
    expect(r).toBeNull(); // 只剩一个有效样本
  });

  it("组成员不足 2 个 ⇒ 不判", () => {
    expect(evaluateMemberSkew({ a: sample(0) }, ["a"], NOW)).toBeNull();
    expect(evaluateMemberSkew({ a: sample(0) }, ["a", "b"], NOW)).toBeNull();
  });
});

describe("advanceMemberSkewState:4s settle + 60s→900s 退避", () => {
  const over = { members: [], rangeUs: 50_000, minDeviceId: "a", maxDeviceId: "b" };

  it("★ 超阈需持续 4s 才告警", () => {
    expect(advanceMemberSkewState("g", over, NOW)).toBe(false);
    expect(advanceMemberSkewState("g", over, NOW + MEMBER_SKEW_SETTLE_MS - 1)).toBe(false);
    expect(advanceMemberSkewState("g", over, NOW + MEMBER_SKEW_SETTLE_MS)).toBe(true);
  });

  it("告警后冷却逐次翻倍:首轮后要等 120s(60s 起步翻倍),之后 240s", () => {
    advanceMemberSkewState("g", over, NOW);
    expect(advanceMemberSkewState("g", over, NOW + MEMBER_SKEW_SETTLE_MS)).toBe(true);
    const warnAt = NOW + MEMBER_SKEW_SETTLE_MS;
    // 持续超阈,但冷却未到(告警后 holdoff 已翻倍到 120s)
    expect(advanceMemberSkewState("g", over, warnAt + MEMBER_SKEW_SETTLE_MS)).toBe(false);
    expect(advanceMemberSkewState("g", over, warnAt + 120_000 - 1)).toBe(false);
    expect(advanceMemberSkewState("g", over, warnAt + 120_000)).toBe(true);
    const warn2 = warnAt + 120_000; // 此后 holdoff = 240s
    expect(advanceMemberSkewState("g", over, warn2 + 240_000 - 1)).toBe(false);
    expect(advanceMemberSkewState("g", over, warn2 + 240_000)).toBe(true);
  });

  it("★ 恢复同步 ⇒ 清持续窗并复位退避(保留上次告警时刻防抖)", () => {
    advanceMemberSkewState("g", over, NOW);
    expect(advanceMemberSkewState("g", over, NOW + MEMBER_SKEW_SETTLE_MS)).toBe(true);
    expect(advanceMemberSkewState("g", null, NOW + 10_000)).toBe(false); // 恢复:holdoff 复位
    // 重新超阈:需重新累积 4s;且距上次告警不足 60s(复位后的冷却)⇒ 不告警
    expect(advanceMemberSkewState("g", over, NOW + 10_001)).toBe(false);
    expect(advanceMemberSkewState("g", over, NOW + 14_001)).toBe(false);
    // 距上次告警满 60s(告警在 NOW+4000)⇒ 恢复后的新一轮按 60s 冷却告警
    expect(advanceMemberSkewState("g", over, NOW + 64_000)).toBe(true);
  });

  it("冷却封顶 900s", () => {
    // 连续 5 轮告警把退避推过上限,下一轮仍按 900s 冷却
    let t = NOW;
    advanceMemberSkewState("g", over, t);
    for (let i = 0; i < 6; i++) {
      t += MEMBER_SKEW_SETTLE_MS; // 满足持续窗
      expect(advanceMemberSkewState("g", over, t)).toBe(true);
      t += MEMBER_SKEW_HOLDOFF_MAX_MS;
    }
    expect(MEMBER_SKEW_HOLDOFF_MAX_MS).toBe(900_000);
  });
});

describe("raopDeviceClockOffsetUs:NTP ref → 偏移", () => {
  it("设备时钟领先 123.456ms ⇒ 偏移 +123456µs(±2µs 取整)", () => {
    const hostUs = 987_654_321n;
    const deltaUs = 123_456n;
    const dev = ntpFromHostUs(hostUs + deltaUs);
    const off = raopDeviceClockOffsetUs(dev, hostUs);
    expect(off).not.toBeNull();
    expect(Math.abs(off! - 123_456)).toBeLessThanOrEqual(2);
  });

  it("设备落后 ⇒ 负偏移", () => {
    const hostUs = 5_000_000n;
    const dev = ntpFromHostUs(hostUs - 45_000n);
    const off = raopDeviceClockOffsetUs(dev, hostUs);
    expect(off).not.toBeNull();
    expect(Math.abs(off! + 45_000)).toBeLessThanOrEqual(2);
  });

  it("★ 非法报文:0 / 不同时钟域(差值超 24h)⇒ null,不参与跨成员比较", () => {
    expect(raopDeviceClockOffsetUs(0n, 1_000_000n)).toBeNull();
    const hostUs = 1_000_000n;
    // 墙钟纪元(约 2026 年,seconds≈3.97e9)直接当 host µs 换算 ⇒ 数十年差值
    const wallClockNtp = (3_970_000_000n << 32n) | 0n;
    expect(raopDeviceClockOffsetUs(wallClockNtp, hostUs)).toBeNull();
  });
});
