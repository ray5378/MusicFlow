// 零窗口短事件埋点回归守卫（见 sendStallMonitor.ts 文件头）。
import { describe, it, expect } from "vitest";
import {
  SendStallMonitor,
  SEND_STALL_ENTER_BYTES as ENTER,
  SEND_STALL_EXIT_BYTES as EXIT,
  SEND_STALL_MIN_MS as MIN_MS,
} from "./sendStallMonitor.js";

function mk(armed = true) {
  let t = 0;
  let buffered = 0;
  const events: Array<{ durMs: number; peakBytes: number }> = [];
  const m = new SendStallMonitor(
    () => buffered,
    (e) => events.push(e),
    { now: () => t, isArmed: () => armed },
  );
  return {
    m, events,
    at(ms: number, bytes: number) { t = ms; buffered = bytes; m.sample(); },
    setArmed(v: boolean) { armed = v; },
  };
}

describe("SendStallMonitor", () => {
  it("正常小堆积不报事件", () => {
    const s = mk();
    s.at(0, 0); s.at(200, 5_000); s.at(400, 12_000); s.at(600, 3_000);
    expect(s.events).toHaveLength(0);
  });

  it("持续 >=400ms 的停读记一条事件（时长/峰值）", () => {
    const s = mk();
    s.at(0, 0);
    s.at(200, ENTER + 1_000);   // 开始
    s.at(400, 60_000);          // 峰值
    s.at(600, EXIT + 2_000);    // 仍高于退出线
    s.at(800, EXIT - 1);        // 结束：dur=600ms
    expect(s.events).toEqual([{ durMs: 600, peakBytes: 60_000 }]);
  });

  it("短过冲（<400ms）不报", () => {
    const s = mk();
    s.at(0, ENTER + 1);
    s.at(200, EXIT - 1);        // dur=200ms
    expect(s.events).toHaveLength(0);
  });

  it("未越过退出线不结束（滞回）", () => {
    const s = mk();
    s.at(0, ENTER + 1);
    s.at(400, EXIT + 1);
    s.at(800, EXIT + 1);
    expect(s.events).toHaveLength(0);
    s.at(1000, EXIT - 1);
    expect(s.events).toHaveLength(1);
  });

  it("isArmed=false 时丢弃未收口事件（预填充/建连宽限）", () => {
    const s = mk();
    s.at(0, ENTER + 1);
    s.setArmed(false);
    s.at(200, 0);               // 复位
    s.setArmed(true);
    s.at(400, EXIT - 1);        // 不在事件中
    expect(s.events).toHaveLength(0);
  });

  it("stop() 丢弃未收口事件", () => {
    const s = mk();
    s.at(0, ENTER + 1);
    s.at(600, EXIT + 1);
    s.m.stop();
    s.at(800, EXIT - 1);
    expect(s.events).toHaveLength(0);
  });
});
