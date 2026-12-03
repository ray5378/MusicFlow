import { describe, expect, it } from "vitest";

import {
  isIpLiteral,
  rtspUrlHost,
  selectRoutableAddress,
  usableIpv6,
} from "../../src/services/airplay/hostAddr.js";

describe("hostAddr(IPv4/IPv6 地址契约)", () => {
  it("rtspUrlHost:IPv6 加方括号,IPv4/主机名原样", () => {
    expect(rtspUrlHost("192.168.10.30")).toBe("192.168.10.30");
    expect(rtspUrlHost("hivi.local")).toBe("hivi.local");
    expect(rtspUrlHost("fe80::1")).toBe("[fe80::1]");
    expect(rtspUrlHost("fd00::12")).toBe("[fd00::12]");
  });

  it("selectRoutableAddress:IPv4 优先(混合记录零变化)", () => {
    expect(selectRoutableAddress(["fd00::12", "192.168.10.30"])).toBe("192.168.10.30");
  });

  it("selectRoutableAddress:纯 IPv6 取全局/ULA", () => {
    expect(selectRoutableAddress(["fe80::1", "fd00::12"])).toBe("fd00::12");
  });

  it("selectRoutableAddress:loopback/link-local/空 ⇒ 空串", () => {
    expect(selectRoutableAddress(["::1", "fe80::1"])).toBe("");
    expect(selectRoutableAddress([])).toBe("");
    expect(selectRoutableAddress(undefined)).toBe("");
  });

  it("usableIpv6 / isIpLiteral", () => {
    expect(usableIpv6("fd00::12")).toBe(true);
    expect(usableIpv6("::1")).toBe(false);
    expect(usableIpv6("fe80::1")).toBe(false);
    expect(isIpLiteral("fd00::12")).toBe(true);
    expect(isIpLiteral("nowhere.local")).toBe(false);
  });
});
