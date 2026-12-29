import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SaveQueue, type SaveOutcome, type SaveState } from "./saveQueue";
import type { HaosDashboard } from "./types";

function emptyDashboard(): HaosDashboard {
  return { views: [] };
}

describe("haos SaveQueue", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("schedule 300ms 防抖合并多次改动并串行保存", async () => {
    let version = 0;
    const save = vi.fn(async (payload: { version: number; dashboard: HaosDashboard }): Promise<SaveOutcome> => {
      version = payload.version + 1;
      return { ok: true, version };
    });
    const states: SaveState[] = [];
    const versions: number[] = [];
    const q = new SaveQueue({
      getVersion: () => version,
      getDashboard: emptyDashboard,
      save,
      onState: (s) => states.push(s),
      onVersion: (v) => versions.push(v),
    });
    q.schedule();
    vi.advanceTimersByTime(100);
    q.schedule();
    vi.advanceTimersByTime(100);
    q.schedule();
    expect(save).not.toHaveBeenCalled();
    expect(q.hasPending()).toBe(true);
    vi.advanceTimersByTime(300);
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(states).toEqual(["saving", "saved"]);
    expect(versions).toEqual([1]);
    await vi.waitFor(() => expect(q.hasPending()).toBe(false));
    q.dispose();
  });

  it("保存进行中再次变更会在当次完成后补发", async () => {
    let version = 0;
    let release: (() => void) | null = null;
    const save = vi.fn(async (payload: { version: number }): Promise<SaveOutcome> => {
      if (version === 0) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      version = payload.version + 1;
      return { ok: true, version };
    });
    const q = new SaveQueue({ getVersion: () => version, getDashboard: emptyDashboard, save });
    q.schedule();
    vi.advanceTimersByTime(300);
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    q.schedule();
    release!();
    vi.advanceTimersByTime(300);
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(version).toBe(2);
    q.dispose();
  });

  it("冲突(409)后阻塞自动保存,reset 后恢复", async () => {
    const save = vi.fn(async (): Promise<SaveOutcome> => ({ ok: false, conflict: true, currentVersion: 5 }));
    const events: Array<{ state: SaveState; info?: any }> = [];
    const q = new SaveQueue({
      getVersion: () => 1,
      getDashboard: emptyDashboard,
      save,
      onState: (state, info) => events.push({ state, info }),
    });
    q.schedule();
    vi.advanceTimersByTime(300);
    await vi.waitFor(() => expect(q.isBlocked()).toBe(true));
    expect(events).toEqual([{ state: "saving", info: undefined }, { state: "error", info: { conflict: true, currentVersion: 5 } }]);
    q.schedule();
    vi.advanceTimersByTime(1000);
    expect(save).toHaveBeenCalledTimes(1);
    await q.retry();
    expect(save).toHaveBeenCalledTimes(1);
    q.reset();
    expect(q.isBlocked()).toBe(false);
    q.schedule();
    vi.advanceTimersByTime(300);
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    q.dispose();
  });

  it("保存失败保留错误状态,retry 可手动重试成功", async () => {
    let fail = true;
    const save = vi.fn(async (): Promise<SaveOutcome> => {
      if (fail) return { ok: false, error: "network" };
      return { ok: true, version: 2 };
    });
    const states: Array<{ state: SaveState; info?: any }> = [];
    const q = new SaveQueue({
      getVersion: () => 1,
      getDashboard: emptyDashboard,
      save,
      onState: (state, info) => states.push({ state, info }),
    });
    q.schedule();
    vi.advanceTimersByTime(300);
    await vi.waitFor(() => expect(q.hasPending()).toBe(false));
    expect(states[1]).toEqual({ state: "error", info: { error: "network" } });
    fail = false;
    await q.retry();
    expect(save).toHaveBeenCalledTimes(2);
    expect(states[states.length - 1]).toEqual({ state: "saved", info: undefined });
    q.dispose();
  });

  it("flush 立即落盘并丢弃待触发定时器", async () => {
    const save = vi.fn(async (): Promise<SaveOutcome> => ({ ok: true, version: 1 }));
    const q = new SaveQueue({ getVersion: () => 0, getDashboard: emptyDashboard, save });
    q.schedule();
    await q.flush();
    expect(save).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(save).toHaveBeenCalledTimes(1);
    await q.flush();
    expect(save).toHaveBeenCalledTimes(1);
    q.dispose();
  });

  it("save 抛异常按错误处理", async () => {
    const save = vi.fn(async (): Promise<SaveOutcome> => {
      throw new Error("boom");
    });
    const events: Array<{ state: SaveState; info?: any }> = [];
    const q = new SaveQueue({
      getVersion: () => 0,
      getDashboard: emptyDashboard,
      save,
      onState: (state, info) => events.push({ state, info }),
    });
    await q.retry();
    expect(events).toEqual([
      { state: "saving", info: undefined },
      { state: "error", info: { error: "boom" } },
    ]);
    q.dispose();
  });
});
