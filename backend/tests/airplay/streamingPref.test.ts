import "../plugins/_env.js";

import { beforeEach, describe, expect, it } from "vitest";
import { sqlite } from "../../src/db/index.js";
import { _resetSettingsCacheForTest } from "../../src/services/settings.js";
import { parseStreamingMode } from "../../src/services/airplay/streamingMode.js";
import {
  STREAMING_MODE_SETTING_PREFIX,
  getAirPlayStreamingMode,
  setAirPlayStreamingMode,
} from "../../src/services/airplay/streamingPref.js";

beforeEach(() => {
  sqlite.prepare("DELETE FROM settings WHERE key LIKE ?").run(`${STREAMING_MODE_SETTING_PREFIX}%`);
  _resetSettingsCacheForTest();
});

describe("桥协议偏好(P2 C02)", () => {
  it("parseStreamingMode:接受 raop/ap2-realtime/ap2-compat,其余 auto", () => {
    expect(parseStreamingMode("raop")).toBe("raop");
    expect(parseStreamingMode("ap2-realtime")).toBe("ap2-realtime");
    expect(parseStreamingMode("ap2-compat")).toBe("ap2-compat");
    expect(parseStreamingMode("auto")).toBe("auto");
    expect(parseStreamingMode("ap2-buffered")).toBe("auto");
    expect(parseStreamingMode(undefined)).toBe("auto");
  });

  it("缺省 = auto;按设备隔离", () => {
    expect(getAirPlayStreamingMode("dev-1")).toBe("auto");
    setAirPlayStreamingMode("dev-1", "raop");
    setAirPlayStreamingMode("dev-2", "ap2-realtime");
    setAirPlayStreamingMode("dev-3", "ap2-compat");
    expect(getAirPlayStreamingMode("dev-1")).toBe("raop");
    expect(getAirPlayStreamingMode("dev-2")).toBe("ap2-realtime");
    expect(getAirPlayStreamingMode("dev-3")).toBe("ap2-compat");
    expect(getAirPlayStreamingMode("dev-4")).toBe("auto");
  });

  it("写回非法值收敛为 auto", () => {
    setAirPlayStreamingMode("dev-1", "ap2-buffered" as any);
    expect(getAirPlayStreamingMode("dev-1")).toBe("auto");
  });
});
