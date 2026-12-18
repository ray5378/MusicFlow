// MA 未消费投放清理定时器接线:startMaRuntime 起 60s 周期对账,stopMaRuntime 停掉;
// control!=on 时不删队列(只读/关闭模式不碰队列)。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({
  control: "on",
  sweepCalls: 0,
  client: { command: vi.fn(async () => undefined), onConnect: vi.fn() } | null,
}));

vi.mock("../../src/services/ma/runtime.js", () => ({
  startMaDeviceSync: vi.fn(async () => true),
  stopMaDeviceSync: vi.fn(async () => {}),
  getMaClient: () => env.client,
  getMaDeviceSync: () => null,
}));
vi.mock("../../src/services/ma/config.js", () => ({
  isMaBackend: () => true,
  loadMaConfig: () => ({ url: "ws://127.0.0.1:8095/ws", control: env.control }),
}));
vi.mock("../../src/services/ma/configStore.js", () => ({
  refreshMaConfig: () => {},
}));
vi.mock("../../src/services/ma/groups.js", () => ({
  startMaGroupSync: () => {},
  stopMaGroupSync: () => {},
  resyncMaGroups: async () => {},
}));
vi.mock("../../src/services/ma/ensureProvider.js", () => ({
  ensureMaProvider: async () => {},
}));
vi.mock("../../src/services/ma/dsp.js", () => ({
  syncAllDspToMa: async () => {},
}));
vi.mock("../../src/services/ma/deliveryTracker.js", () => ({
  sweepMaUnconsumedDeliveries: vi.fn(async () => {
    env.sweepCalls += 1;
    return { queues: 0, deleted: 0, consumed: 0, stale: 0, errors: 0 };
  }),
}));

async function loadLifecycle() {
  vi.resetModules();
  return import("../../src/services/ma/lifecycle.js");
}

beforeEach(() => {
  env.control = "on";
  env.sweepCalls = 0;
  env.client = { command: vi.fn(async () => undefined), onConnect: vi.fn() };
  delete process.env.MF_MA_DELIVERY_JANITOR;
  vi.useFakeTimers();
});

afterEach(async () => {
  const { stopMaRuntime } = await loadLifecycle();
  await stopMaRuntime();
  delete process.env.MF_MA_DELIVERY_JANITOR;
  vi.useRealTimers();
});

describe("MA 投放清理定时器", () => {
  it("启动后每 60s 对账一次;stopMaRuntime 后停止", async () => {
    const { setMaDeviceSinks, startMaRuntimeWithRetry, stopMaRuntime } = await loadLifecycle();
    setMaDeviceSinks({} as never);
    await expect(startMaRuntimeWithRetry()).resolves.toBe(true);

    await vi.advanceTimersByTimeAsync(59_000);
    expect(env.sweepCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(env.sweepCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(env.sweepCalls).toBe(2);

    await stopMaRuntime();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(env.sweepCalls).toBe(2);
  });

  it("control=observe(非 on) ⇒ 周期到点也不删队列", async () => {
    env.control = "observe";
    const { setMaDeviceSinks, startMaRuntimeWithRetry } = await loadLifecycle();
    setMaDeviceSinks({} as never);
    await startMaRuntimeWithRetry();

    await vi.advanceTimersByTimeAsync(120_000);
    expect(env.sweepCalls).toBe(0);
  });

  it("MF_MA_DELIVERY_JANITOR=0 ⇒ 完全不启动定时器", async () => {
    process.env.MF_MA_DELIVERY_JANITOR = "0";
    const { setMaDeviceSinks, startMaRuntimeWithRetry } = await loadLifecycle();
    setMaDeviceSinks({} as never);
    await startMaRuntimeWithRetry();

    await vi.advanceTimersByTimeAsync(180_000);
    expect(env.sweepCalls).toBe(0);
  });
});
