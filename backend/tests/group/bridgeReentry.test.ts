// ==================== P1-08 link-loss 后本曲重入 ====================
//
// 钉死:
//   ① 重入节奏固定为 5s / 30s 两拍,越界即放弃(下曲 prepare 恢复);
//   ② 被接管(receiver-taken-over:*)绝不重入(让位,不抢回);
//   ③ 取消操作幂等(离线/停止/新曲共用)。
import "../plugins/_env.js";

import { describe, expect, it } from "vitest";

import {
  BRIDGE_REENTRY_DELAYS_MS,
  cancelBridgeReentry,
  isSecondaryFailureAfterRejoin,
  nextBridgeReentryDelayMs,
  shouldScheduleBridgeReentry,
} from "../../src/services/group/protocolPlayer.js";

describe("nextBridgeReentryDelayMs:5s / 30s 两拍", () => {
  it("★ 第 1 拍 5s、第 2 拍 30s、之后放弃", () => {
    expect(nextBridgeReentryDelayMs(0)).toBe(5_000);
    expect(nextBridgeReentryDelayMs(1)).toBe(30_000);
    expect(nextBridgeReentryDelayMs(2)).toBeNull();
    expect(nextBridgeReentryDelayMs(-1)).toBeNull();
    expect(nextBridgeReentryDelayMs(99)).toBeNull();
  });

  it("常量固化:改节奏必须同步改用例(防口径漂移)", () => {
    expect([...BRIDGE_REENTRY_DELAYS_MS]).toEqual([5_000, 30_000]);
  });
});

describe("shouldScheduleBridgeReentry:让位不重入", () => {
  it("★ link-loss / 普通链路原因 ⇒ 允许重入", () => {
    expect(shouldScheduleBridgeReentry("ap2-link-loss")).toBe(true);
    expect(shouldScheduleBridgeReentry("udp-unreachable")).toBe(true);
    expect(shouldScheduleBridgeReentry("rtsp 403 Forbidden")).toBe(true); // 裸文本不是让位语义
  });

  it("★ 被接管(receiver-taken-over:*) ⇒ 不重入(绝不抢回)", () => {
    expect(shouldScheduleBridgeReentry("receiver-taken-over: rtsp-403: SETUP")).toBe(false);
    expect(shouldScheduleBridgeReentry("receiver-taken-over:")).toBe(false);
  });

  it("★ 恢复后 30s 内二次故障(bridge-gave-up:*) ⇒ 不重入,下曲重建", () => {
    expect(shouldScheduleBridgeReentry("bridge-gave-up: stream error")).toBe(false);
    expect(shouldScheduleBridgeReentry("bridge-gave-up:")).toBe(false);
  });
});

describe("isSecondaryFailureAfterRejoin:重入后 30s 二次故障守卫", () => {
  it("★ 30s 内再次降级 ⇒ 抑制重入", () => {
    const now = 1_000_000;
    expect(isSecondaryFailureAfterRejoin(now - 5_000, now)).toBe(true);
    expect(isSecondaryFailureAfterRejoin(now - 29_999, now)).toBe(true);
  });

  it("★ 从未重入过 / 超过 30s ⇒ 不抑制", () => {
    const now = 1_000_000;
    expect(isSecondaryFailureAfterRejoin(undefined, now)).toBe(false);
    expect(isSecondaryFailureAfterRejoin(0, now)).toBe(false);
    expect(isSecondaryFailureAfterRejoin(now - 30_000, now)).toBe(false);
    expect(isSecondaryFailureAfterRejoin(now - 120_000, now)).toBe(false);
  });
});

describe("cancelBridgeReentry:幂等", () => {
  it("未知设备 / 重复取消不抛错", () => {
    expect(() => {
      cancelBridgeReentry("never-scheduled");
      cancelBridgeReentry("never-scheduled");
    }).not.toThrow();
  });
});
