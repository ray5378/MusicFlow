import { describe, expect, it } from "vitest";

import {
  DEVICE_VOLUME_ECHO_MS,
  parseDacpVolumeReport,
  planDeviceVolumeReport,
} from "../../src/services/airplay/deviceVolumeReport.js";

describe("parseDacpVolumeReport(P2 D09)", () => {
  it("识别 device-volume / volume 两种回报", () => {
    expect(parseDacpVolumeReport("dmcp.device-volume=-15.0")).toBe(-15);
    expect(parseDacpVolumeReport("dmcp.volume=-144")).toBe(-144);
  });

  it("普通命令 ⇒ null(继续走遥控路由)", () => {
    expect(parseDacpVolumeReport("playpause")).toBeNull();
    expect(parseDacpVolumeReport("dmcp.device-prevent-playback=1")).toBeNull();
    expect(parseDacpVolumeReport("")).toBeNull();
  });

  it("缺值/非法 ⇒ NaN(路由回 400)", () => {
    expect(Number.isNaN(parseDacpVolumeReport("dmcp.device-volume") as number)).toBe(true);
    expect(Number.isNaN(parseDacpVolumeReport("dmcp.device-volume=") as number)).toBe(true);
    expect(Number.isNaN(parseDacpVolumeReport("dmcp.volume=abc") as number)).toBe(true);
  });
});

describe("planDeviceVolumeReport(P2 D09)", () => {
  it("2s echo 窗口内忽略", () => {
    expect(planDeviceVolumeReport(-15, { now: 1_000, lastLocalCommandAt: 0, isApple: false }))
      .toEqual({ apply: false, reason: "echo" });
    expect(planDeviceVolumeReport(-15, { now: DEVICE_VOLUME_ECHO_MS, lastLocalCommandAt: 0, isApple: false }).apply)
      .toBe(true);
  });

  it("Apple 设备忽略(回报延迟 ~5s,旧值会回灌)", () => {
    expect(planDeviceVolumeReport(-15, { now: 99_999, isApple: true }))
      .toEqual({ apply: false, reason: "apple" });
  });

  it("dB → 0..100 标度;≤-144 视为静音", () => {
    expect(planDeviceVolumeReport(-30, { now: 0, isApple: false })).toEqual({ apply: true, volume: 0, muted: false });
    expect(planDeviceVolumeReport(-24, { now: 0, isApple: false })).toEqual({ apply: true, volume: 20, muted: false });
    expect(planDeviceVolumeReport(-15, { now: 0, isApple: false })).toEqual({ apply: true, volume: 50, muted: false });
    expect(planDeviceVolumeReport(0, { now: 0, isApple: false })).toEqual({ apply: true, volume: 100, muted: false });
    expect(planDeviceVolumeReport(-144, { now: 0, isApple: false })).toEqual({ apply: true, volume: 0, muted: true });
  });
});
