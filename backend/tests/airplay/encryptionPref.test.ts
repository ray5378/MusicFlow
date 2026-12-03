import "../plugins/_env.js";

import { beforeEach, describe, expect, it } from "vitest";
import { sqlite } from "../../src/db/index.js";
import { _resetSettingsCacheForTest } from "../../src/services/settings.js";
import { parseEncryptionMode } from "../../src/services/airplay/encryptionMode.js";
import {
  ENCRYPTION_SETTING_PREFIX,
  getAirPlayEncryptionMode,
  setAirPlayEncryptionMode,
} from "../../src/services/airplay/encryptionPref.js";

beforeEach(() => {
  sqlite.prepare("DELETE FROM settings WHERE key LIKE ?").run(`${ENCRYPTION_SETTING_PREFIX}%`);
  _resetSettingsCacheForTest();
});

describe("RAOP 加密偏好(P2 D03)", () => {
  it("parseEncryptionMode:非法/缺省一律 auto", () => {
    expect(parseEncryptionMode("on")).toBe("on");
    expect(parseEncryptionMode("off")).toBe("off");
    expect(parseEncryptionMode("auto")).toBe("auto");
    expect(parseEncryptionMode(undefined)).toBe("auto");
    expect(parseEncryptionMode("nope")).toBe("auto");
  });

  it("缺省 = auto(沿旧行为)", () => {
    expect(getAirPlayEncryptionMode("dev-1")).toBe("auto");
  });

  it("set/get:按设备隔离", () => {
    setAirPlayEncryptionMode("dev-1", "on");
    setAirPlayEncryptionMode("dev-2", "off");
    expect(getAirPlayEncryptionMode("dev-1")).toBe("on");
    expect(getAirPlayEncryptionMode("dev-2")).toBe("off");
    expect(getAirPlayEncryptionMode("dev-3")).toBe("auto");
  });

  it("写回非法值被收敛为 auto", () => {
    setAirPlayEncryptionMode("dev-1", "bogus" as any);
    expect(getAirPlayEncryptionMode("dev-1")).toBe("auto");
  });
});
