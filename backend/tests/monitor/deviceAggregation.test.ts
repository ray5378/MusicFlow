import { describe, it, expect } from "vitest";
import { aggregateMonitorDevices, aggregatePhysicalDevices } from "../../src/services/monitor/deviceAggregation.js";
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

  it("全部协议均被禁用才整台排除,并进入 disabledIds", () => {
    const list = [dev("dlna", "DL1", "小电视", false, "up-tv")];
    const view = aggregateMonitorDevices(list, { isDisabled: () => true });
    expect(view.all).toHaveLength(1);
    expect(view.all[0].disabled).toBe(true);
    expect(view.active).toHaveLength(0);
    expect([...view.disabledIds]).toEqual(["up-tv"]);
    expect(aggregatePhysicalDevices(list)).toHaveLength(1);
  });

  it("单条协议禁用时仍保留其余未禁用协议(HiVi 的 DLNA 禁用但 AirPlay/Sendspin 在线)", () => {
    const list = [
      dev("airplay", "AP1", "HiVi H5MKII", true, "up-hivi"),
      dev("sendspin", "SS1", "HiVi H5MKII", true, "up-hivi"),
      dev("dlna", "DL1", "主卧", true, "up-hivi"),
    ];
    const view = aggregateMonitorDevices(list, { isDisabled: (d) => d.kind === "dlna" });
    expect(view.active).toHaveLength(1);
    expect(view.active[0].id).toBe("up-hivi");
    expect(view.active[0].disabled).toBe(false);
    expect(view.active[0].available).toBe(true);
    expect(view.active[0].kinds).toEqual(["airplay", "sendspin"]);
    expect(view.active[0].records).toHaveLength(2);
    expect(view.disabledIds.size).toBe(0);
  });

  it("别名优先于 MA 名称", () => {
    const list = [dev("airplay", "AP1", "GGMM MUSIC", true, "up-a")];
    expect(aggregatePhysicalDevices(list, { aliasOf: () => "客厅音箱" })[0].name).toBe("客厅音箱");
  });
});
