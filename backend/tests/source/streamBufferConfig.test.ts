// ==================== 整曲缓冲 / 预取候选超时设置(2026-12-23)回归守卫 ====================
// 用户拍板:默认 播放 15s/25s、预取 10s/25s;Web 前端「媒体获取」页设置项为真源,
// **不做 env 覆盖优先** —— 设置保存后 env 不得覆盖;仅从未保存过时旧 env 兜底。
// MUST be the first import: redirects DATA_DIR to an isolated temp dir.
import "../plugins/_env.js";

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { initDatabase } from "../../src/db/index.js";
import {
  getPlaybackBufferTimeoutsMs,
  getPrefetchCandidateTimeoutsMs,
  getPrefetchGraceMs,
  getStreamBufferSettings,
  resetStreamBufferSettings,
  setStreamBufferSettings,
} from "../../src/services/source/streamBufferConfig.js";

initDatabase();

const ENV_KEYS = ["STREAM_BUFFER_STALL_MS", "STREAM_BUFFER_TIMEOUT_MS"];
beforeEach(() => {
  resetStreamBufferSettings();
  for (const k of ENV_KEYS) delete process.env[k];
});
afterEach(() => {
  resetStreamBufferSettings();
  for (const k of ENV_KEYS) delete process.env[k];
});

describe("streamBufferConfig", () => {
  it("默认值:播放停摆 15s / 总时长 25s;预取停摆 10s / 总时长 25s;预取宽限 120s", () => {
    expect(getStreamBufferSettings()).toEqual({
      playbackStallSec: 15,
      playbackDeadlineSec: 25,
      prefetchStallSec: 10,
      prefetchDeadlineSec: 25,
      prefetchGraceSec: 120,
    });
    expect(getPlaybackBufferTimeoutsMs()).toEqual({ stallMs: 15_000, deadlineMs: 25_000 });
    expect(getPrefetchCandidateTimeoutsMs()).toEqual({ stallMs: 10_000, deadlineMs: 25_000 });
    expect(getPrefetchGraceMs()).toBe(120_000);
  });

  it("合并保存 + clamp:只改带上来的字段,越界值钳到范围", () => {
    const r = setStreamBufferSettings({ playbackStallSec: 20, prefetchDeadlineSec: 9999, prefetchGraceSec: 5 });
    expect(r.playbackStallSec).toBe(20);
    expect(r.playbackDeadlineSec).toBe(25);
    expect(r.prefetchStallSec).toBe(10);
    expect(r.prefetchDeadlineSec).toBe(600); // max
    expect(r.prefetchGraceSec).toBe(10); // min
    expect(getPlaybackBufferTimeoutsMs()).toEqual({ stallMs: 20_000, deadlineMs: 25_000 });
    expect(getPrefetchCandidateTimeoutsMs()).toEqual({ stallMs: 10_000, deadlineMs: 600_000 });
    expect(getPrefetchGraceMs()).toBe(10_000);
    setStreamBufferSettings({ prefetchGraceSec: 9999 });
    expect(getPrefetchGraceMs()).toBe(600_000); // max
  });

  it("设置优先:保存后旧 env 不得覆盖(不做 env 覆盖优先)", () => {
    process.env.STREAM_BUFFER_STALL_MS = "500";
    process.env.STREAM_BUFFER_TIMEOUT_MS = "2000";
    // 从未保存过 ⇒ 旧 env 兜底(兼容旧部署/既有测试)
    expect(getPlaybackBufferTimeoutsMs()).toEqual({ stallMs: 500, deadlineMs: 2000 });
    // UI 保存后 ⇒ 设置值生效,env 被忽略
    setStreamBufferSettings({ playbackStallSec: 18, playbackDeadlineSec: 30 });
    expect(getPlaybackBufferTimeoutsMs()).toEqual({ stallMs: 18_000, deadlineMs: 30_000 });
    // 恢复默认后回到 env 兜底
    resetStreamBufferSettings();
    expect(getPlaybackBufferTimeoutsMs()).toEqual({ stallMs: 500, deadlineMs: 2000 });
  });

  it("预取候选/宽限设置独立于播放设置,且不受旧 env 影响", () => {
    process.env.STREAM_BUFFER_STALL_MS = "500";
    process.env.STREAM_BUFFER_TIMEOUT_MS = "2000";
    expect(getPrefetchCandidateTimeoutsMs()).toEqual({ stallMs: 10_000, deadlineMs: 25_000 });
    expect(getPrefetchGraceMs()).toBe(120_000);
    setStreamBufferSettings({ prefetchStallSec: 12, prefetchDeadlineSec: 28, prefetchGraceSec: 30 });
    expect(getPrefetchCandidateTimeoutsMs()).toEqual({ stallMs: 12_000, deadlineMs: 28_000 });
    expect(getPrefetchGraceMs()).toBe(30_000);
  });

  it("旧 core-prefetch.deadlineSec 不再作为预取宽限口径,新设置即时生效", async () => {
    const { setPrefetchSettings } = await import("../../src/services/source/prefetchConfig.js");
    setPrefetchSettings({ deadlineSec: 30 });
    expect(getPrefetchGraceMs()).toBe(120_000); // 旧字段不影响新宽限
    setStreamBufferSettings({ prefetchGraceSec: 45 });
    expect(getPrefetchGraceMs()).toBe(45_000); // 新设置即时生效
    setStreamBufferSettings({ prefetchGraceSec: 600 });
    expect(getPrefetchGraceMs()).toBe(600_000);
  });
});
