// ==================== BridgeSession 管理面 / 生命周期小方法 ====================
//
// bridgeSession.ts 里这些方法之前完全没有直测入口(基线缺口 2453-3250 段):
//   BridgeSessionManager 的按 deviceId 操作(setVolumeDb / markManual /
//   setAnchorShift / rebuildForShift / lightRestart / reanchorUnanchored /
//   debugReconnect / debugMarkRecovery)与 BridgeSession 的
//   resetTimeline / snapshot / warmReusable / content-axis 判据。
// 全部用 dry 会话(只起本地 listener,不连设备)。
import { afterEach, describe, expect, it } from "vitest";
import { bridgeSocketPath } from "../../src/services/airplay/bridgeChannel.js";
import { BridgeSession, BridgeSessionManager } from "../../src/services/airplay/bridgeSession.js";

const created: BridgeSession[] = [];
const managers: BridgeSessionManager[] = [];

function mk(opts: Partial<ConstructorParameters<typeof BridgeSession>[0]> = {}): BridgeSession {
  const n = Math.floor(Math.random() * 1e9);
  const s = new BridgeSession({
    deviceId: `ops-${n}`,
    token: `ops-${n}`,
    protocol: "raop",
    socketPath: bridgeSocketPath(`ops-${n}`, `ops-${n}`),
    dry: true,
    waitDataMs: 30,
    ...opts,
  });
  created.push(s);
  return s;
}

function mkManager(): BridgeSessionManager {
  const m = new BridgeSessionManager();
  managers.push(m);
  return m;
}

afterEach(async () => {
  while (managers.length) await managers.pop()!.stopAll().catch(() => {});
  while (created.length) await created.pop()!.stop().catch(() => {});
});

describe("BridgeSession:生命周期小方法", () => {
  it("snapshot 反映 device/token/生成代次与水位字段", async () => {
    const s = mk();
    await s.start();
    const snap = s.snapshot();
    expect(snap.deviceId).toBe(s.deviceId);
    expect(snap.token).toBe(s.opts.token);
    expect(typeof snap.generation).toBe("number");
    expect(snap.degraded).toBe(false);
    expect(snap.linkLoss).toBeNull();
    expect(snap.ap2LateSkips).toBe(0);
    expect(s.isClosedSession()).toBe(false);
    expect(s.createdAtMsForLog()).toBeLessThanOrEqual(Date.now());
    expect(s.warmReusable).toBe(true);
  });

  it("resetTimeline:清锚点/对齐器并中止旧流(已关闭则 no-op)", async () => {
    const s = mk();
    await s.start();
    s.resetTimeline("test-reset");
    const snap = s.snapshot();
    expect(snap.anchorUs).toBeNull();
    expect(snap.commandedLeadUs).toBeNull();
    expect(s.isContentAxisPoisoned()).toBe(false);

    await s.stop();
    expect(s.isClosedSession()).toBe(true);
    expect(() => s.resetTimeline("after-close")).not.toThrow();
  });

  it("applyAnchorShift:未起流只更新 opts;AP2 出口返回 false(无 RTP 时间线)", async () => {
    const s = mk();
    await s.start();
    expect(s.applyAnchorShift(5_000)).toBe(true);
    expect(s.applyAnchorShift(Number.NaN)).toBe(true); // 非法值归 0,不抛

    const ap2 = mk({ protocol: "ap2-realtime" });
    await ap2.start();
    (ap2 as any).ap2Session = {};
    expect(ap2.applyAnchorShift(1_234)).toBe(false);
  });

  it("rebuildForShift:普通补偿原地接受;late-selfheal 无新增 late → 跳过并让位二级", async () => {
    const s = mk();
    await s.start();
    expect(await s.rebuildForShift(2_000, "delay-change")).toBe(true);
    expect(await s.rebuildForShift(0, "late-selfheal-retime")).toBe(true); // 无证据 → skip
    await s.stop();
    expect(await s.rebuildForShift(1, "after-close")).toBe(false);
  });

  it("lightRestart:清管线返回 true;关闭后 false", async () => {
    const s = mk();
    await s.start();
    expect(s.lightRestart("selftest")).toBe(true);
    await s.stop();
    expect(s.lightRestart("after-close")).toBe(false);
  });

  it("reanchorIfUnanchored:dry 未连接不算空壳 → false", async () => {
    const s = mk();
    await s.start();
    expect(s.reanchorIfUnanchored(0, "boot")).toBe(false);
  });
});

describe("BridgeSessionManager:按 deviceId 的操作面", () => {
  async function prepareManager(deviceId: string, token: string): Promise<BridgeSessionManager> {
    const m = mkManager();
    await m.prepare({ deviceId, token, protocol: "raop", socketPath: bridgeSocketPath(deviceId, token), dry: true });
    return m;
  }

  it("setVolumeDb / setAnchorShift:命中会话返回 true,未知设备 false", async () => {
    const m = await prepareManager("ops-v", "ops-v-t");
    expect(m.setVolumeDb("ops-v", -20)).toBe(true);
    expect(m.setVolumeDb("ops-nope", -20)).toBe(false);
    expect(m.setAnchorShift("ops-v", 3_000)).toBe(true);
    expect(m.setAnchorShift("ops-nope", 3_000)).toBe(false);
  });

  it("markManual / debugReconnect / debugMarkRecovery / lightRestart:命中 true,未知 false", async () => {
    const m = await prepareManager("ops-d", "ops-d-t");
    expect(() => m.markManual("ops-d-t")).not.toThrow();
    m.markManual("unknown-token"); // 幂等忽略

    expect(m.debugReconnect("ops-d", "selftest")).toBe(true);
    expect(m.debugReconnect("ops-nope", "selftest")).toBe(false);
    expect(m.debugMarkRecovery("ops-d")).toBe(true);
    expect(m.debugMarkRecovery("ops-nope")).toBe(false);
    expect(m.lightRestart("ops-d", "selftest")).toBe(true);
    expect(m.lightRestart("ops-nope", "selftest")).toBe(false);
  });

  it("rebuildForShift / reanchorUnanchored:命中路径与未命中路径", async () => {
    const m = await prepareManager("ops-r", "ops-r-t");
    expect(await m.rebuildForShift("ops-r", 1_000)).toBe(true);
    expect(await m.rebuildForShift("ops-nope", 1_000)).toBe(false);
    expect(m.reanchorUnanchored("ops-r", 0, "boot")).toBe(false); // dry 未连接 → 非空壳
    expect(m.reanchorUnanchored("ops-nope", 0, "boot")).toBe(false);
  });

  it("stopAll 后会话表清空(pruneClosed 口径)", async () => {
    const m = await prepareManager("ops-s", "ops-s-t");
    expect(m.has("ops-s")).toBe(true);
    await m.stopAll();
    expect(m.has("ops-s")).toBe(false);
    expect(m.list()).toHaveLength(0);
  });
});
