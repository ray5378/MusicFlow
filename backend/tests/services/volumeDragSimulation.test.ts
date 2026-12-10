// 音量「只发送、不对账」下的高频调用模拟：
// 前端拖拽(2s 内 30 个并发请求)时，后端每个请求只发一次音量写指令即返回，
// 不做确认窗口、不做延迟对账、不重发 —— 下发到设备侧的指令数 = 请求数，不再被放大轰炸。
// 对比 v1.13.7/11 的确认窗口/延迟对账逻辑(30 并发 → 数百次 SOAP)。
//
// [A3 2026-12-10] native DLNA 子树删除后，音量写的落点变成 MA
// (`players/cmd/volume_set`)：计数口径从 SOAP 换成 MA 指令次数。
// 「一请求一写、不放大、末值必生效」这条不变式与后端实现无关，仍然锁死。
// MUST be the first import: redirects DATA_DIR to an isolated temp dir.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { initDatabase } from "../../src/db/index.js";

const h = vi.hoisted(() => ({
  setMaPlayerVolume: vi.fn(async () => true),
}));

// ma/playerVolume 整体换成桩：真正的 SetVolume 指令由它发往 MA，
// 这里只数调用次数与参数，不触网。
vi.mock("../../src/services/ma/playerVolume.js", () => ({
  setMaPlayerVolume: h.setMaPlayerVolume,
  setMaPlayerMute: async () => true,
  peekMaPlayerVolume: () => undefined,
  readMaPlayerVolume: async () => undefined,
}));

import { setDlnaVolume as setDeviceVolume } from "../../src/services/ma/dlnaDeviceView.js";

const DEV = "vol-drag-sim-dev";

beforeAll(() => { initDatabase(); });
beforeEach(() => { vi.clearAllMocks(); });

describe("音量拖拽高频调用(只发送)", () => {
  it("30 个并发请求 → 每个只发 1 次音量写,无放大", async () => {
    const promises: Promise<void>[] = [];
    for (let v = 50; v >= 21; v--) {
      promises.push(setDeviceVolume(DEV, v));
    }
    await Promise.all(promises);

    // 一请求一发送：不合并、不补发、不对账轮询
    expect(h.setMaPlayerVolume).toHaveBeenCalledTimes(30);
    // 每一帧各自下发(拖拽末值必须最终生效,不能被中间帧吞掉)
    const sent = h.setMaPlayerVolume.mock.calls
      .map((c: any[]) => c[2])
      .sort((a: number, b: number) => b - a);
    expect(sent).toEqual(Array.from({ length: 30 }, (_, i) => 50 - i));
    // 全部指向同一设备、kind 固定 dlna
    expect(h.setMaPlayerVolume.mock.calls.every(
      (c: any[]) => c[0] === "dlna" && c[1] === DEV,
    )).toBe(true);
  });

  it("越界/小数先规整到 0..100 整数再下发", async () => {
    await setDeviceVolume(DEV, -5);
    await setDeviceVolume(DEV, 130);
    await setDeviceVolume(DEV, 42.6);
    expect(h.setMaPlayerVolume.mock.calls.map((c: any[]) => c[2])).toEqual([0, 100, 43]);
  });

  it("MA 未连接(写失败) → 抛错,绝不返回假成功", async () => {
    h.setMaPlayerVolume.mockResolvedValueOnce(false);
    await expect(setDeviceVolume(DEV, 30)).rejects.toThrow();
  });
});
