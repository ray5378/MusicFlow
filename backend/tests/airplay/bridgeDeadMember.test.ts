// ==================== P1-05 死成员淘汰 ====================
//
// 钉死:
//   ① live / idle 永不淘汰(idle 的句柄清理归 60s 路由对账);
//   ② permanent-loss(socket 文件消失)立即淘汰,不等 30s;
//   ③ 其余非 live 连续 ≥30s 才淘汰(覆盖 airplay 子进程重启的重连窗口);
//   ④ BridgeMember 真的会累积 downMs,并在 ENOENT 连败后置 permanentLoss。
import { afterEach, describe, expect, it } from "vitest";

import {
  BRIDGE_MEMBER_DOWN_EVICT_MS,
  shouldEvictDeadBridgeMember,
} from "../../src/services/airplay/bridgeSource.js";
import { BridgeMember } from "../../src/services/sendspin/bridgeMember.js";

describe("shouldEvictDeadBridgeMember:判据边界", () => {
  it("★ live / idle 永不淘汰(即使有历史 downMs / permanentLoss 标记)", () => {
    expect(shouldEvictDeadBridgeMember({ state: "live", downMs: 999_999 })).toBe(false);
    expect(shouldEvictDeadBridgeMember({ state: "live", permanentLoss: true })).toBe(false);
    expect(shouldEvictDeadBridgeMember({ state: "idle", downMs: 999_999, permanentLoss: true })).toBe(false);
  });

  it("★ permanent-loss ⇒ 立即淘汰(不等 30s)", () => {
    expect(shouldEvictDeadBridgeMember({ state: "stalled", downMs: 0, permanentLoss: true })).toBe(true);
    expect(shouldEvictDeadBridgeMember({ state: "connecting", permanentLoss: true })).toBe(true);
  });

  it("非 live 连续不足 30s ⇒ 不淘汰;达到/超过 ⇒ 淘汰", () => {
    expect(shouldEvictDeadBridgeMember({ state: "stalled", downMs: BRIDGE_MEMBER_DOWN_EVICT_MS - 1 })).toBe(false);
    expect(shouldEvictDeadBridgeMember({ state: "stalled", downMs: BRIDGE_MEMBER_DOWN_EVICT_MS })).toBe(true);
    expect(shouldEvictDeadBridgeMember({ state: "connecting", downMs: 60_000 })).toBe(true);
    expect(shouldEvictDeadBridgeMember({ state: "stalled", downMs: 60_000, permanentLoss: false })).toBe(true);
  });

  it("缺统计(downMs 缺失/非法)⇒ 不判死(交给数据补齐)", () => {
    expect(shouldEvictDeadBridgeMember({ state: "stalled" })).toBe(false);
    expect(shouldEvictDeadBridgeMember({ state: "stalled", downMs: Number.NaN })).toBe(false);
    expect(shouldEvictDeadBridgeMember({})).toBe(false);
  });

  it("阈值可注入(测试/运维调参)", () => {
    expect(shouldEvictDeadBridgeMember({ state: "stalled", downMs: 5_000 }, 5_000)).toBe(true);
    expect(shouldEvictDeadBridgeMember({ state: "stalled", downMs: 4_999 }, 5_000)).toBe(false);
  });
});

describe("BridgeMember:downMs / permanentLoss 真实累积", () => {
  const members: BridgeMember[] = [];
  afterEach(() => {
    while (members.length > 0) members.pop()!.stop();
  });

  async function waitFor(fn: () => boolean, timeoutMs = 3_000): Promise<boolean> {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (fn()) return true;
      await new Promise((r) => setTimeout(r, 10));
    }
    return false;
  }

  it("★ 连不上 socket ⇒ stalled 且 downMs 增长;持续 ENOENT ⇒ permanentLoss", async () => {
    const m = new BridgeMember({
      deviceId: "dead-device",
      socketPath: `/tmp/mf-dead-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.sock`,
      token: "t",
      protocol: "raop",
      heartbeatMs: 0,
      // 20ms 有界退避:仍远快于生产(5s→30s),12 次约 240ms;不能写 0ms——
      // 0ms 下 12 次 ENOENT 十几毫秒就跑完,会与上面 waitFor 轮询赛跑,CI 满载时必翻。
      backoffDelayMs: () => 20,
    });
    members.push(m);
    m.start();

    expect(await waitFor(() => m.stats().state === "stalled")).toBe(true);
    expect(await waitFor(() => m.stats().downMs > 0)).toBe(true);
    expect(m.stats().permanentLoss).toBe(false);

    // ENOENT 连续 12 次后置 permanent-loss(20ms 退避下约 240ms,远在 5s 窗口内)。
    expect(await waitFor(() => m.stats().permanentLoss, 5_000)).toBe(true);
    expect(m.stats().state).not.toBe("live");
  });
});
