import { describe, it, expect } from "vitest";
import { aggregatePhysicalDevices } from "../../src/services/monitor/deviceAggregation.js";
import type { MaDiscoveredDevice } from "../../src/services/ma/devices.js";

const dev = (kind: any, deviceId: string, name: string, available: boolean, maPlayerId: string): MaDiscoveredDevice =>
  ({ kind, deviceId, name, available, maPlayerId, protocolId: "" });

describe("物理设备聚合", () => {
  it("GGMM 的 AirPlay + DLNA 合并为一台且任一在线即在线", () => {
    const list = [
      dev("airplay", "240A64FED051", "GGMM MUSIC", false, "up-a"),
      dev("dlna", "WIFIMusic-1_0", "GGMM MUSIC", true, "up-a"),
    ];
    const out = aggregatePhysicalDevices(list);
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe("up-a");
    expect(out[0].name).toBe("GGMM MUSIC");
    expect(out[0].available).toBe(true);
    expect(out[0].kinds).toEqual(["airplay", "dlna"]);
  });

  it("maPlayerId 缺失时按规范化名称合并", () => {
    const list = [
      dev("airplay", "AP1", "Living Room", false, ""),
      dev("dlna", "DL1", "living-room", true, ""),
    ];
    const out = aggregatePhysicalDevices(list);
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe("airplay:AP1");
    expect(out[0].available).toBe(true);
  });

  it("禁用设备被排除标记但保留在数据层", () => {
    const list = [dev("airplay", "AP1", "GGMM", true, "up-a")];
    expect(aggregatePhysicalDevices(list, { isDisabled: () => true })[0].disabled).toBe(true);
    expect(aggregatePhysicalDevices(list)).toHaveLength(1);
  });

  it("别名优先于 MA 名称", () => {
    const list = [dev("airplay", "AP1", "GGMM MUSIC", true, "up-a")];
    expect(aggregatePhysicalDevices(list, { aliasOf: () => "客厅音箱" })[0].name).toBe("客厅音箱");
  });
});
