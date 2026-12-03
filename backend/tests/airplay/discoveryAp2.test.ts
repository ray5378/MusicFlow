// ==================== E2:AirPlay 2 能力分级发现 ====================
// 契约(见 discovery.ts 文件头):
//   1. 设备表以 `_raop._tcp` 为主；`_airplay._tcp` 在满足 AP2 条件
//      (deviceid + protovers ≥1.1 + 可路由地址)时可**单独建行**(纯 AP2 设备);
//   2. `_airplay._tcp` 同时给已存在的 raop 设备打能力标记 `supportsAp2`;
//   3. 判据 = 同时有 `_airplay` 记录 **且** `protovers ≥ 1.1`(不是某个靠猜的 features 位);
//   4. deviceid 归一后对齐(`86:bc:3f:fb:a3:08` ≡ `86BC3FFBA308`);
//   5. 合并设备(`_raop` 仍在)`_airplay` down ⇒ 能力翻回 false,可用性由 `_raop` 决定;
//      纯 AP2 设备 `_airplay` down ⇒ 标记离线,重新出现时恢复。
// MUST be the first import: redirects DATA_DIR to an isolated temp dir.
import "../plugins/_env.js";

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const M = vi.hoisted(() => ({ browsers: [] as any[] }));

vi.mock("bonjour-service", () => ({
  Bonjour: class {
    find(opts: any, onHit: (svc: any) => void) {
      const handlers: Record<string, Function[]> = {};
      const b = {
        type: opts?.type,
        on: (ev: string, cb: Function) => { (handlers[ev] ||= []).push(cb); },
        stop: () => {},
        emit: (ev: string, svc: any) => { for (const cb of handlers[ev] || []) cb(svc); },
        handlers,
        onHit,
      };
      M.browsers.push(b);
      return b;
    }
    destroy() {}
  },
}));

import {
  startAirPlayDiscovery,
  stopAirPlayDiscovery,
  getAirPlayDevices,
  getAirPlayDevice,
  removeAirPlayDevice,
  normalizeAp2DeviceId,
  protoversAtLeast,
  ap2FeatureBit,
} from "../../src/services/airplay/discovery.js";

function raopSvc(over: Partial<any> = {}): any {
  return {
    name: "86BC3FFBA308@Living Room",
    fqdn: "86BC3FFBA308@Living Room._raop._tcp.local",
    host: "ap2.local",
    port: 7000,
    addresses: ["192.168.10.230"],
    txt: { et: "0,1", am: "Airplay2-Receiver", pk: "PK" },
    ...over,
  };
}

function airplaySvc(over: Partial<any> = {}): any {
  return {
    name: "Living Room",
    fqdn: "86BC3FFBA308@Living Room._airplay._tcp.local",
    host: "ap2.local",
    port: 7000,
    addresses: ["192.168.10.230"],
    txt: {
      deviceid: "86:bc:3f:fb:a3:08",
      features: "0x405f4200,0x1c300",
      srcvers: "366.0",
      protovers: "1.1",
      flags: "0x20004",
      gid: "5dccfd20-b166-49cc-a593-6abd5f724ddb",
      model: "Airplay2-Receiver",
    },
    ...over,
  };
}

/** 取指定类型的句柄:`_raop` 是第 0 条,`_airplay` 是第 1 条。 */
const raopBrowser = () => M.browsers.find((b) => b.type === "raop");
const ap2Browser = () => M.browsers.find((b) => b.type === "airplay");

beforeEach(() => {
  M.browsers = [];
  for (const d of getAirPlayDevices()) removeAirPlayDevice(d.id);
});

afterEach(() => stopAirPlayDiscovery());

describe("纯函数:deviceid 归一与 protovers 判据", () => {
  it("12 位十六进制(可带 : / - / 空格)→ 大写无分隔;其它 id 原样保留", () => {
    expect(normalizeAp2DeviceId("86:bc:3f:fb:a3:08")).toBe("86BC3FFBA308");
    expect(normalizeAp2DeviceId("86-BC-3F-FB-A3-08")).toBe("86BC3FFBA308");
    expect(normalizeAp2DeviceId("86bc3ffba308")).toBe("86BC3FFBA308");
    expect(normalizeAp2DeviceId("Speaker._airplay._tcp.local")).toBe("Speaker._airplay._tcp.local");
    expect(normalizeAp2DeviceId("")).toBe("");
  });

  it("protovers ≥ 1.1 才算 AP2;缺省 / 非法 / 1.0 一律 false", () => {
    expect(protoversAtLeast("1.1", [1, 1])).toBe(true);
    expect(protoversAtLeast("2.0", [1, 1])).toBe(true);
    expect(protoversAtLeast("1.0", [1, 1])).toBe(false);
    expect(protoversAtLeast(undefined, [1, 1])).toBe(false);
    expect(protoversAtLeast("beta", [1, 1])).toBe(false);
  });

  it("features 位解析:bit40=buffered / bit41=PTP(高 32 位)", () => {
    expect(ap2FeatureBit("0x405f4200,0x1c300", 40)).toBe(true);
    expect(ap2FeatureBit("0x405f4200,0x1c300", 41)).toBe(true);
    expect(ap2FeatureBit("0x405f4200,0x1c000", 40)).toBe(false);
    expect(ap2FeatureBit(undefined, 40)).toBe(false);
  });
});

describe("E2 分级发现", () => {
  it("B08: TXT pw=true/1 ⇒ passwordRequired(建桥/选择前置判据)", () => {
    startAirPlayDiscovery();
    raopBrowser().emit("up", raopSvc({
      name: "AABBCCDDEE01@Locked",
      fqdn: "AABBCCDDEE01@Locked._raop._tcp.local",
      txt: { et: "0,1", pw: "true" },
    }));
    expect(getAirPlayDevice("AABBCCDDEE01")!.passwordRequired).toBe(true);

    raopBrowser().emit("up", raopSvc({
      name: "AABBCCDDEE02@Open",
      fqdn: "AABBCCDDEE02@Open._raop._tcp.local",
      txt: { et: "0,1" },
    }));
    expect(getAirPlayDevice("AABBCCDDEE02")!.passwordRequired).toBeUndefined();
  });

  it("_raop 先到、_airplay 后到 → 补上 supportsAp2 并保留原始能力", () => {
    startAirPlayDiscovery();
    raopBrowser().emit("up", raopSvc());
    expect(getAirPlayDevice("86BC3FFBA308")!.supportsAp2).toBe(false);

    ap2Browser().emit("up", airplaySvc());
    const d = getAirPlayDevice("86BC3FFBA308")!;
    expect(d.supportsAp2).toBe(true);
    expect(d.ap2?.features).toBe("0x405f4200,0x1c300");
    expect(d.ap2?.srcvers).toBe("366.0");
    expect(d.ap2?.protovers).toBe("1.1");
    // AP1 侧字段不受影响
    expect(d.supportsRsa).toBe(true);
    expect(d.port).toBe(7000);
  });

  it("_airplay 先到、_raop 后到 → 先建纯 AP2 行，raop 到达后合并", () => {
    startAirPlayDiscovery();
    ap2Browser().emit("up", airplaySvc());
    expect(getAirPlayDevices()).toHaveLength(1); // 纯 AP2 现在允许单独建行
    expect(getAirPlayDevice("86BC3FFBA308")!.supportsAp2).toBe(true);
    // [P1-02] 无 RAOP 兜底 + features bit40/41 ⇒ 标记纯 AP2/不可选
    expect(getAirPlayDevice("86BC3FFBA308")!.ap2Only).toBe(true);
    expect(getAirPlayDevice("86BC3FFBA308")!.supportsBuffered).toBe(true);
    expect(getAirPlayDevice("86BC3FFBA308")!.supportsPtp).toBe(true);

    raopBrowser().emit("up", raopSvc());
    const d = getAirPlayDevice("86BC3FFBA308")!;
    expect(d.supportsAp2).toBe(true);
    expect(d.supportsRsa).toBe(true); // RAOP 字段已合并
    expect(d.ap2Only).toBe(false); // RAOP 到达 ⇒ 不再是纯 AP2
    expect(getAirPlayDevices()).toHaveLength(1); // 不产生重复行
  });

  it("**只有 `_airplay` 广播(纯 AP2-only)→ 建行且 supportsAp2=true**", () => {
    startAirPlayDiscovery();
    ap2Browser().emit("up", airplaySvc({ txt: { deviceid: "AA:BB:CC:DD:EE:FF", protovers: "1.1" } }));
    const d = getAirPlayDevice("AABBCCDDEEFF")!;
    expect(d).toBeTruthy();
    expect(d.supportsAp2).toBe(true);
    expect(d.supportsRsa).toBe(false);
    expect(d.ap2Only).toBe(true);
    expect(d.port).toBe(7000);
    expect(d.name).toBe("Living Room");
  });

  it("纯 AP2:protovers=1.0 / 缺 deviceid / 无可路由地址 → 不建行", () => {
    startAirPlayDiscovery();
    ap2Browser().emit("up", airplaySvc({ txt: { ...airplaySvc().txt, protovers: "1.0" } }));
    ap2Browser().emit("up", airplaySvc({ txt: { features: "0x1", protovers: "1.1" } }));
    ap2Browser().emit("up", airplaySvc({ host: "no-addr.local", addresses: [] }));
    expect(getAirPlayDevices()).toHaveLength(0);
  });

  it("纯 AP2:_airplay down 标离线,重新出现恢复在线", () => {
    const s = airplaySvc({ txt: { deviceid: "AA:BB:CC:DD:EE:FF", protovers: "1.1" } });
    startAirPlayDiscovery();
    ap2Browser().emit("up", s);
    expect(getAirPlayDevice("AABBCCDDEEFF")!.available).toBe(true);

    ap2Browser().emit("down", s);
    expect(getAirPlayDevice("AABBCCDDEEFF")!.available).toBe(false);

    ap2Browser().emit("up", s);
    expect(getAirPlayDevice("AABBCCDDEEFF")!.available).toBe(true);
  });

  it("有 `_airplay` 但 protovers=1.0 → supportsAp2=false", () => {
    startAirPlayDiscovery();
    raopBrowser().emit("up", raopSvc());
    ap2Browser().emit("up", airplaySvc({ txt: { ...airplaySvc().txt, protovers: "1.0" } }));
    expect(getAirPlayDevice("86BC3FFBA308")!.supportsAp2).toBe(false);
  });

  it("`_airplay` 缺 deviceid → 忽略(不猜、不影响既有设备)", () => {
    startAirPlayDiscovery();
    raopBrowser().emit("up", raopSvc());
    ap2Browser().emit("up", airplaySvc({ txt: { features: "0x1", protovers: "1.1" } }));
    expect(getAirPlayDevice("86BC3FFBA308")!.supportsAp2).toBe(false);
  });

  it("`_airplay` down → 能力翻回 false,但设备仍在线(可用性由 `_raop` 决定)", () => {
    startAirPlayDiscovery();
    raopBrowser().emit("up", raopSvc());
    ap2Browser().emit("up", airplaySvc());
    expect(getAirPlayDevice("86BC3FFBA308")!.supportsAp2).toBe(true);

    ap2Browser().emit("down", airplaySvc());
    const d = getAirPlayDevice("86BC3FFBA308")!;
    expect(d.supportsAp2).toBe(false);
    expect(d.available).toBe(true);
  });

  it("stop 后再 start:能力表被清空,不会被上一轮残留污染", () => {
    startAirPlayDiscovery();
    raopBrowser().emit("up", raopSvc());
    ap2Browser().emit("up", airplaySvc());
    expect(getAirPlayDevice("86BC3FFBA308")!.supportsAp2).toBe(true);

    stopAirPlayDiscovery();
    // 设备表由调用方负责清空(插件关闭时 dst 保留持久化行);这里手动清掉后重新发现。
    for (const d of getAirPlayDevices()) removeAirPlayDevice(d.id);
    startAirPlayDiscovery();
    raopBrowser().emit("up", raopSvc());
    expect(getAirPlayDevice("86BC3FFBA308")!.supportsAp2).toBe(false);
  });
});
