// ==================== 桥协议选择唯一落点(Phase 6b · T01)====================
//
// 钉死 selectAirPlayBridgeProtocol 的四条判据与三条契约:
//   ① 旗标 MUSICFLOW_AIRPLAY_AP2=0 ⇒ raop(只有显式 "0" 才关);
//   ② 设备不存在 / supportsAp2 !== true ⇒ raop(protovers ≥ 1.1 是唯一有实测支撑的判据);
//   ③ 未配对(无 hap_credentials)⇒ raop;
//   ④ 否则 ⇒ ap2-realtime;
//   A. 绝不返回 ap2-compat / ap2-buffered 作为**传输协议**(compat 是偏好,映射到 raop;
//      后者仓内无实现 ⇒ 选中即无声);
//   B. 纯查表、无副作用、**绝不抛异常**(DB/发现层任何异常一律回落 raop);
//   C. disabled 不参与选择(准入由 isAirPlayMemberSelectable 负责,协议选择只管「怎么出声」)。
//
// MUST be the first import: control.ts 链路会碰 DB(DATA_DIR 必须指到隔离目录)。
import "../plugins/_env.js";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 设备表 / 凭据表替身:选择器只读这两样,替身让矩阵可以逐条摆布(含抛错注入)。
const H = vi.hoisted(() => {
  const devices: Record<string, { id: string; supportsAp2: boolean; disabled?: boolean }> = {};
  const creds = new Set<string>();
  const state = { deviceThrows: false, credsThrows: false };
  return { devices, creds, state };
});

vi.mock("../../src/services/airplay/discovery.js", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    getAirPlayDevice: (id: string) => {
      if (H.state.deviceThrows) throw new Error("discovery 炸了(注入)");
      return H.devices[id];
    },
    getAirPlayDevices: () => Object.values(H.devices),
  };
});

vi.mock("../../src/services/airplay/ap2/hapCredentials.js", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    getHapCredentials: (id: string) => {
      if (H.state.credsThrows) throw new Error("凭据列读失败(注入)");
      return H.creds.has(id)
        ? { accessoryLTPK: "a".repeat(64), controllerLTSK: "b".repeat(128) }
        : null;
    },
  };
});

// P2 C02:按设备协议偏好。替身让矩阵直接摆布模式(真实读 settings 会碰 DB)。
const S = vi.hoisted(() => ({ modes: {} as Record<string, string> }));
vi.mock("../../src/services/airplay/streamingPref.js", () => ({
  STREAMING_MODE_SETTING_PREFIX: "airplay.streaming_mode.",
  getAirPlayStreamingMode: (id: string) => S.modes[id] ?? "auto",
  setAirPlayStreamingMode: () => {},
}));

import { raopEtForDevice, selectAirPlayBridgeProtocol } from "../../src/services/airplay/control.js";
import { PROTOCOL_CAPS, type BridgeProtocol } from "../../src/services/airplay/rates.js";

const FLAG = "MUSICFLOW_AIRPLAY_AP2";

beforeEach(() => {
  for (const k of Object.keys(H.devices)) delete H.devices[k];
  H.creds.clear();
  H.state.deviceThrows = false;
  H.state.credsThrows = false;
  for (const k of Object.keys(S.modes)) delete S.modes[k];
  delete process.env[FLAG];
});

afterEach(() => {
  delete process.env[FLAG];
});

describe("selectAirPlayBridgeProtocol · 四条判据矩阵", () => {
  it("① 旗标 MUSICFLOW_AIRPLAY_AP2=0 ⇒ raop(即便设备已配对也不走 AP2)", () => {
    H.devices["ap2-paired"] = { id: "ap2-paired", supportsAp2: true };
    H.creds.add("ap2-paired");
    expect(selectAirPlayBridgeProtocol("ap2-paired")).toBe("ap2-realtime");
    process.env[FLAG] = "0";
    expect(selectAirPlayBridgeProtocol("ap2-paired")).toBe("raop");
  });

  it("① 旗标非 \"0\"(缺省 / \"1\" / 任意值)⇒ 保持 AP2 选择(默认开)", () => {
    H.devices["ap2-paired"] = { id: "ap2-paired", supportsAp2: true };
    H.creds.add("ap2-paired");
    for (const v of [undefined, "1", "true", "", "0 "]) {
      if (v === undefined) delete process.env[FLAG];
      else process.env[FLAG] = v;
      expect(selectAirPlayBridgeProtocol("ap2-paired")).toBe("ap2-realtime");
    }
  });

  it("② 设备不存在 ⇒ raop", () => {
    expect(selectAirPlayBridgeProtocol("no-such-device")).toBe("raop");
  });

  it("② AP1-only 设备(supportsAp2=false)⇒ raop(AP1 行为完全不变)", () => {
    H.devices.hivi = { id: "hivi", supportsAp2: false };
    H.creds.add("hivi"); // 即便库里意外有凭据,AP1 设备也不走 AP2
    expect(selectAirPlayBridgeProtocol("hivi")).toBe("raop");
  });

  it("② supportsAp2 非严格 true(undefined)⇒ raop(不做真值宽松判定)", () => {
    H.devices.weird = { id: "weird", supportsAp2: undefined as unknown as boolean };
    H.creds.add("weird");
    expect(selectAirPlayBridgeProtocol("weird")).toBe("raop");
  });

  it("③ AP2 能力但未配对(无凭据)⇒ raop", () => {
    H.devices["ap2-unpaired"] = { id: "ap2-unpaired", supportsAp2: true };
    expect(selectAirPlayBridgeProtocol("ap2-unpaired")).toBe("raop");
  });

  it("④ AP2 能力 + 已配对 ⇒ ap2-realtime", () => {
    H.devices["ap2-paired"] = { id: "ap2-paired", supportsAp2: true };
    H.creds.add("ap2-paired");
    expect(selectAirPlayBridgeProtocol("ap2-paired")).toBe("ap2-realtime");
  });

  it("C. disabled 不参与协议选择(准入由 isAirPlayMemberSelectable 负责)", () => {
    H.devices["ap2-paired"] = { id: "ap2-paired", supportsAp2: true, disabled: true };
    H.creds.add("ap2-paired");
    expect(selectAirPlayBridgeProtocol("ap2-paired")).toBe("ap2-realtime");
  });
});

describe("selectAirPlayBridgeProtocol · P2 C02 per-device streaming_mode", () => {
  it("强制 raop:AP2 已配对也走 AP1", () => {
    H.devices["ap2-paired"] = { id: "ap2-paired", supportsAp2: true };
    H.creds.add("ap2-paired");
    S.modes["ap2-paired"] = "raop";
    expect(selectAirPlayBridgeProtocol("ap2-paired")).toBe("raop");
  });

  it("强制 ap2-realtime:已配对设备生效", () => {
    H.devices["ap2-paired"] = { id: "ap2-paired", supportsAp2: true };
    H.creds.add("ap2-paired");
    S.modes["ap2-paired"] = "ap2-realtime";
    expect(selectAirPlayBridgeProtocol("ap2-paired")).toBe("ap2-realtime");
  });

  it("强制 ap2-realtime 但前提不满足(无能力/未配对/AP2-only)⇒ 回落 raop", () => {
    H.devices.plain = { id: "plain", supportsAp2: false };
    H.devices.unpaired = { id: "unpaired", supportsAp2: true };
    H.devices.only = { id: "only", supportsAp2: true, ap2Only: true } as any;
    H.creds.add("only");
    for (const id of ["plain", "unpaired", "only"]) {
      S.modes[id] = "ap2-realtime";
      expect(selectAirPlayBridgeProtocol(id), id).toBe("raop");
    }
  });

  it("[C03] 强制 ap2-compat:无论能力/配对,都映射为 raop(RAOP 传输)", () => {
    H.devices["ap2-paired"] = { id: "ap2-paired", supportsAp2: true };
    H.creds.add("ap2-paired");
    S.modes["ap2-paired"] = "ap2-compat";
    expect(selectAirPlayBridgeProtocol("ap2-paired")).toBe("raop");
    // 无 AP2 能力 / 设备不存在同样落到 raop(compat 不需要 native AP2 前提)。
    H.devices.plain = { id: "plain", supportsAp2: false };
    S.modes.plain = "ap2-compat";
    expect(selectAirPlayBridgeProtocol("plain")).toBe("raop");
    S.modes.ghost = "ap2-compat";
    expect(selectAirPlayBridgeProtocol("ghost")).toBe("raop");
  });

  it("env 总闸优先于 per-device 强制", () => {
    H.devices["ap2-paired"] = { id: "ap2-paired", supportsAp2: true };
    H.creds.add("ap2-paired");
    S.modes["ap2-paired"] = "ap2-realtime";
    process.env[FLAG] = "0";
    expect(selectAirPlayBridgeProtocol("ap2-paired")).toBe("raop");
  });
});

describe("selectAirPlayBridgeProtocol · 契约(不抛 / 不选禁用协议)", () => {
  it("B. 发现层抛异常 ⇒ raop(选择器绝不成为新的故障面)", () => {
    H.state.deviceThrows = true;
    expect(() => selectAirPlayBridgeProtocol("x")).not.toThrow();
    expect(selectAirPlayBridgeProtocol("x")).toBe("raop");
  });

  it("B. 凭据列抛异常 ⇒ raop(不向上抛)", () => {
    H.devices["ap2-paired"] = { id: "ap2-paired", supportsAp2: true };
    H.state.credsThrows = true;
    expect(() => selectAirPlayBridgeProtocol("ap2-paired")).not.toThrow();
    expect(selectAirPlayBridgeProtocol("ap2-paired")).toBe("raop");
  });

  it("A. 全设备矩阵下只可能返回 raop / ap2-realtime(绝不 ap2-compat / ap2-buffered)", () => {
    H.devices.a = { id: "a", supportsAp2: false };
    H.devices.b = { id: "b", supportsAp2: true };
    H.devices.c = { id: "c", supportsAp2: true, disabled: true };
    H.creds.add("b");
    H.creds.add("c");
    const ids = ["a", "b", "c", "ghost", ""];
    const seen = new Set<BridgeProtocol>();
    for (const flag of [undefined, "0", "1"]) {
      if (flag === undefined) delete process.env[FLAG];
      else process.env[FLAG] = flag;
      for (const id of ids) seen.add(selectAirPlayBridgeProtocol(id));
    }
    expect([...seen].sort()).toEqual(["ap2-realtime", "raop"]);
    for (const p of seen) {
      expect(p).not.toBe("ap2-compat");
      expect(p).not.toBe("ap2-buffered");
    }
  });

  it("A. ap2-compat 能力与 raop 逐字段相同(C03:故 compat 映射为 raop,无独立传输)", () => {
    // cliairplay compat = libraop RAOP + et∋4 的 auth-setup(raop.ts 已按 et 自动执行),
    // 能力表与 raop 完全一致 ⇒ 选择器只把它当偏好并返回 raop。
    expect(PROTOCOL_CAPS["ap2-compat"]).toEqual(PROTOCOL_CAPS["raop"]);
  });

  it("A. 选中的协议在 PROTOCOL_CAPS 里有确定能力(48k / alac-chacha / streamType 96)", () => {
    const caps = PROTOCOL_CAPS["ap2-realtime"];
    expect(caps.rate).toBe(48000);
    expect(caps.clock).toBe("ntp");
    expect(caps.encryption).toBe("alac-chacha");
    expect(caps.streamType).toBe(96);
  });

  it("幂等:同一设备连续调用结果恒定(纯查表,无副作用)", () => {
    H.devices["ap2-paired"] = { id: "ap2-paired", supportsAp2: true };
    H.creds.add("ap2-paired");
    const first = selectAirPlayBridgeProtocol("ap2-paired");
    for (let i = 0; i < 5; i++) expect(selectAirPlayBridgeProtocol("ap2-paired")).toBe(first);
  });
});

// [C03] airplay-cli compat 分支:raopcl_create 的 et 实参是 `p->et ? p->et : "0,4"`
// (ap2_client.c::ap2_raop_compat_connect) —— 设备 TXT 缺 et 时 compat 仍要做 auth-setup。
describe("raopEtForDevice · compat 的 et 缺省(C03)", () => {
  it("显式 ap2-compat 且 TXT 无 et ⇒ 默认 0,4(raop.ts 据此触发 auth-setup)", () => {
    S.modes.c = "ap2-compat";
    expect(raopEtForDevice("c", undefined)).toBe("0,4");
    expect(raopEtForDevice("c", "")).toBe("0,4");
  });

  it("已有 et / 非 compat 模式 ⇒ 原样返回(RAOP/AP2 旧行为零变化)", () => {
    S.modes.c = "ap2-compat";
    expect(raopEtForDevice("c", "0,1")).toBe("0,1");
    S.modes.d = "auto";
    expect(raopEtForDevice("d", undefined)).toBeUndefined();
    S.modes.e = "raop";
    expect(raopEtForDevice("e", undefined)).toBeUndefined();
    S.modes.f = "ap2-realtime";
    expect(raopEtForDevice("f", undefined)).toBeUndefined();
  });
});
