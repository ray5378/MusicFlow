// ==================== C04 后续:按设备 hires 偏好 ====================
//
// 覆盖:缺省关闭、env 旧默认兼容、显式值优先、按设备隔离。
import "../plugins/_env.js";

import { beforeEach, describe, expect, it } from "vitest";
import { sqlite } from "../../src/db/index.js";
import { _resetSettingsCacheForTest } from "../../src/services/settings.js";
import {
  HIRES_SETTING_PREFIX,
  getAirPlayHires,
  setAirPlayHires,
} from "../../src/services/airplay/hiresPref.js";

beforeEach(() => {
  sqlite.prepare("DELETE FROM settings WHERE key LIKE ?").run(`${HIRES_SETTING_PREFIX}%`);
  _resetSettingsCacheForTest();
  delete process.env.MUSICFLOW_AP2_HIRES;
});

describe("按设备 24bit hires 偏好(C04 后续)", () => {
  it("缺省 = 关闭", () => {
    expect(getAirPlayHires("dev-1")).toBe(false);
  });

  it("未显式配置时沿用旧 env 缺省 MUSICFLOW_AP2_HIRES", () => {
    process.env.MUSICFLOW_AP2_HIRES = "1";
    expect(getAirPlayHires("dev-1")).toBe(true);
    process.env.MUSICFLOW_AP2_HIRES = "0";
    expect(getAirPlayHires("dev-1")).toBe(false);
  });

  it("set/get:按设备隔离,且显式值优先于 env", () => {
    process.env.MUSICFLOW_AP2_HIRES = "1";
    setAirPlayHires("dev-1", false);
    setAirPlayHires("dev-2", true);
    expect(getAirPlayHires("dev-1")).toBe(false);
    expect(getAirPlayHires("dev-2")).toBe(true);
    expect(getAirPlayHires("dev-3")).toBe(true); // 未显式配置 ⇒ env 缺省
  });
});
