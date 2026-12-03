// [B08] 按设备 AirPlay 访问密码的读写:trim / 空串清除 / 按设备隔离。
import { describe, it, expect, beforeEach, vi } from "vitest";

const H = vi.hoisted(() => ({ store: new Map<string, string>() }));

vi.mock("../../src/services/settings.js", () => ({
  getSetting: (key: string) => H.store.get(key) ?? "",
  setSetting: (key: string, value: string) => { H.store.set(key, value); },
}));

import {
  RAOP_PASSWORD_SETTING_PREFIX,
  getAirPlayRaopPassword,
  setAirPlayRaopPassword,
} from "../../src/services/airplay/raopPasswordPref.js";

beforeEach(() => H.store.clear());

describe("AirPlay 访问密码偏好(B08)", () => {
  it("缺省空串(未配置)", () => {
    expect(getAirPlayRaopPassword("dev1")).toBe("");
  });

  it("写入后按设备读回,并 trim", () => {
    setAirPlayRaopPassword("dev1", "  s3cret  ");
    expect(H.store.get(RAOP_PASSWORD_SETTING_PREFIX + "dev1")).toBe("s3cret");
    expect(getAirPlayRaopPassword("dev1")).toBe("s3cret");
    expect(getAirPlayRaopPassword("dev2")).toBe("");
  });

  it("空串 / 纯空白 = 清除", () => {
    setAirPlayRaopPassword("dev1", "pw");
    setAirPlayRaopPassword("dev1", "   ");
    expect(H.store.get(RAOP_PASSWORD_SETTING_PREFIX + "dev1")).toBe("");
    expect(getAirPlayRaopPassword("dev1")).toBe("");
  });
});
