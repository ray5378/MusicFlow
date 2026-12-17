import { describe, it, expect } from "vitest";
import {
  newStallState,
  tickStallWatchdog,
  WEB_STALL_IDLE_CEILING_MS,
  WEB_STALL_LOADING_CEILING_MS,
} from "./stallWatchdog";

describe("Web 播放无进展看门狗", () => {
  it("初始帧：position=0 只记录起点，不判死", () => {
    const st = newStallState();
    expect(tickStallWatchdog(st, 0, false, 1_000)).toBe(false);
    expect(st.lastPos).toBe(0);
  });

  it("position 正常前进：持续复位，永不判死", () => {
    const st = newStallState();
    let t = 0;
    for (let pos = 0; pos < 200; pos += 1) {
      t += 250;
      expect(tickStallWatchdog(st, pos, true, t)).toBe(false);
    }
    expect(st.level).toBe("none");
  });

  it("idle 档：首字节/换源卡住未达 45s 不判死，达到即判死", () => {
    const st = newStallState();
    const t0 = 1_000;
    tickStallWatchdog(st, 0, false, t0);          // 记录起点
    t0;
    let t = t0;
    t += 250;
    expect(tickStallWatchdog(st, 0, false, t)).toBe(false); // idle 开始计时
    expect(st.level).toBe("idle");
    // 距 idle 起算点 44.9s
    expect(tickStallWatchdog(st, 0, false, t0 + 250 + WEB_STALL_IDLE_CEILING_MS - 1)).toBe(false);
    // 达到 45s
    expect(tickStallWatchdog(st, 0, false, t0 + 250 + WEB_STALL_IDLE_CEILING_MS)).toBe(true);
  });

  it("loading 档：已有音源但位置零前进 30s 才判死，29s 不判死（不被 idle 阈值误杀）", () => {
    const st = newStallState();
    const t0 = 5_000;
    tickStallWatchdog(st, 10, true, t0);          // 播到 10s，有音源
    let t = t0 + 250;
    expect(tickStallWatchdog(st, 10, true, t)).toBe(false); // 卡住，loading 开始计时
    expect(st.level).toBe("loading");
    expect(tickStallWatchdog(st, 10, true, t0 + 250 + 29_000)).toBe(false);
    expect(tickStallWatchdog(st, 10, true, t0 + 250 + WEB_STALL_LOADING_CEILING_MS - 1)).toBe(false);
    expect(tickStallWatchdog(st, 10, true, t0 + 250 + WEB_STALL_LOADING_CEILING_MS)).toBe(true);
  });

  it("档位切换（idle→loading）重新计时，不继承上一档的累计", () => {
    const st = newStallState();
    const t0 = 0;
    tickStallWatchdog(st, 0, false, t0);          // 起点
    tickStallWatchdog(st, 0, false, t0 + 1_000);  // idle 计时 1s
    expect(st.level).toBe("idle");
    // 切到 loading（首字节到达但位置仍 0）
    expect(tickStallWatchdog(st, 0, true, t0 + 2_000)).toBe(false);
    expect(st.level).toBe("loading");
    expect(st.since).toBe(t0 + 2_000);
  });

  it("播放中途 stall：位置停在 1:23，loading 档 30s 后判死", () => {
    const st = newStallState();
    tickStallWatchdog(st, 83, true, 0);           // 播到 83s
    expect(st.lastPos).toBe(83);
    let t = 250;
    expect(tickStallWatchdog(st, 83, true, t)).toBe(false); // loading 计时开始
    expect(tickStallWatchdog(st, 83, true, t + WEB_STALL_LOADING_CEILING_MS - 1)).toBe(false);
    expect(tickStallWatchdog(st, 0, true, t + WEB_STALL_LOADING_CEILING_MS)).toBe(true);
  });

  it("换歌复位：新 state 不继承旧停滞计时", () => {
    const old = newStallState();
    tickStallWatchdog(old, 0, false, 0);
    tickStallWatchdog(old, 0, false, 30_000); // 旧曲 idle 已判死
    expect(old.level).toBe("idle");
    const fresh = newStallState();               // 换歌复位
    expect(fresh.level).toBe("none");
    expect(tickStallWatchdog(fresh, 0, false, 31_000)).toBe(false);
  });
});
