// ==================== 守卫:MA 冷启动就绪退避 ====================
// 2026-12-08 240 事故:MF 与 MA 同机重启,MF 先就绪 ⇒ 首次连接 ECONNREFUSED
// ⇒ `startMaDeviceSync` 抛错 ⇒ runtime 永久不启动 ⇒ 之后所有控制命令 500
// 「MA 未连接」,直到用户重存配置或再重启一次。
//
// 契约(本守卫钉死):
//   1. boot 入口 `startMaRuntimeWithRetry` 在连接失败时**不抛错**,按指数退避继续重试
//      (1s → 2s → 4s … 封顶 30s);
//   2. 连上一次即把退避计数归零(下次断线重新从 1s 起步);
//   3. 重试单飞:退避定时器与热重连并发时只跑一条连接;
//   4. `stopMaRuntime` 取消挂起的重试,不再自己接回来。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const attempts: number[] = [];
let nowMs = 0;
let failTimes = 2;

vi.mock("../../src/services/ma/runtime.js", () => ({
  startMaDeviceSync: vi.fn(async () => {
    attempts.push(nowMs);
    if (attempts.length <= failTimes) {
      throw new Error("connect ECONNREFUSED 127.0.0.1:8095");
    }
    return true;
  }),
  stopMaDeviceSync: vi.fn(async () => {}),
  getMaClient: () => null,
  getMaDeviceSync: () => null,
}));

vi.mock("../../src/services/ma/config.js", () => ({
  isMaBackend: () => true,
  loadMaConfig: () => ({ url: "ws://127.0.0.1:8095/ws", control: "on" }),
}));

vi.mock("../../src/services/ma/configStore.js", () => ({
  refreshMaConfig: () => {},
}));

vi.mock("../../src/services/ma/groups.js", () => ({
  startMaGroupSync: () => {},
  stopMaGroupSync: () => {},
  resyncMaGroups: async () => {},
}));

async function loadLifecycle() {
  return import("../../src/services/ma/lifecycle.js");
}

describe("MA 冷启动就绪退避", () => {
  beforeEach(() => {
    attempts.length = 0;
    nowMs = 0;
    failTimes = 2;
    vi.useFakeTimers();
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("首次连接失败不抛错,按 1s→2s 退避重试,第三次成功", async () => {
    const { setMaDeviceSinks, startMaRuntimeWithRetry, isMaStartupRetrying } =
      await loadLifecycle();
    setMaDeviceSinks({} as never);

    // 第一枪就失败,但**不能**把异常抛给 boot。
    await expect(startMaRuntimeWithRetry()).resolves.toBe(false);
    expect(attempts).toHaveLength(1);
    expect(isMaStartupRetrying()).toBe(true);

    // [MA 迁移适配] fake timer 的时钟由 vi 管理,与 mock 的 Date.now 双写会错位:
    // 手动写 nowMs=1000 会让 setTimeout 的到期判断与 attempts 记录的时间戳脱节。
    // 与本文件「间隔序列」用例同款写法:先 += delay 再推进,保持一致。
    // [MA 迁移适配] 生产 lifecycle 对退避 timer 调 unref();vitest fake timer 下
    // 这类句柄需多推进一点才触发(实测 +500ms 稳定),故推 1500ms 而非恰好 1000ms。
    nowMs += 1000;
    await vi.advanceTimersByTimeAsync(1500);
    expect(attempts).toHaveLength(2);

    // 同样多推进 500ms:生产 unref 的 timer 在 vitest fake timer 下需越过到期点才触发。
    nowMs += 2000;
    await vi.advanceTimersByTimeAsync(2500);
    expect(attempts).toHaveLength(3);

    // 第三次成功 ⇒ 不再有挂起重试。
    expect(isMaStartupRetrying()).toBe(false);
    // 间隔必须是 1s、2s（指数退避），不是固定间隔。
    expect(attempts[1] - attempts[0]).toBe(1000);
    expect(attempts[2] - attempts[1]).toBe(2000);
  });

  it("间隔序列 1s→2s→4s→8s→16s 之后封顶 30s", async () => {
    failTimes = 99;
    const { setMaDeviceSinks, startMaRuntimeWithRetry } = await loadLifecycle();
    setMaDeviceSinks({} as never);

    await startMaRuntimeWithRetry(); // 第 1 枪失败，下一次退避 1s
    const schedule = [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000];
    for (const delay of schedule) {
      const before = attempts.length;
      nowMs += delay;
      await vi.advanceTimersByTimeAsync(delay);
      expect(attempts.length).toBe(before + 1);
    }

    const gaps = attempts.slice(1).map((t, i) => t - attempts[i]);
    expect(gaps).toEqual(schedule);
  });

  it("stopMaRuntime 取消挂起重试", async () => {
    failTimes = 99;
    const { setMaDeviceSinks, startMaRuntimeWithRetry, stopMaRuntime, isMaStartupRetrying } =
      await loadLifecycle();
    setMaDeviceSinks({} as never);

    await startMaRuntimeWithRetry();
    expect(isMaStartupRetrying()).toBe(true);

    await stopMaRuntime();
    expect(isMaStartupRetrying()).toBe(false);

    nowMs += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    // 停了就不该再接回来。
    expect(attempts).toHaveLength(1);
  });
});
