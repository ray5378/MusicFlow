// ==================== 失败归因口径（failureAttribution.ts）单测 ====================
//
// 产品口径（C1）：下载失败区分 上游源失效 / 无达标资源 / 我方本机故障；
// 本文件锁死三分类查表、边界空值与展示文案，防止错误码增删时漏归类。
import { describe, expect, it } from "vitest";
import {
  classifyFailureParty,
  failurePartyLabel,
  isNoEligibleCode,
  isUpstreamFailureCode,
} from "../../src/services/fetch/failureAttribution.js";

describe("failureAttribution — 失败责任方三分类", () => {
  it("上游源失效码全部归 upstream", () => {
    for (const code of [
      "NO_CANDIDATE",
      "HTTP_403",
      "HTTP_404",
      "HTTP_410",
      "HTTP_451",
      "HTTP_4XX",
      "HTTP_5XX",
      "FETCH_FAILED",
      "UPSTREAM_UNREACHABLE",
      "SSRF_BLOCKED",
      "SOURCE_INVALID",
      "DURATION_UNKNOWN",
      "TIMEOUT",
      "STALL",
    ]) {
      expect(classifyFailureParty(code)).toBe("upstream");
    }
  });

  it("无达标资源码全部归 noEligible", () => {
    for (const code of ["BELOW_BAR", "FAKE_LOSSLESS", "DURATION_MISMATCH", "TOO_LARGE"]) {
      expect(classifyFailureParty(code)).toBe("noEligible");
    }
  });

  it("本机故障 / 未知码 / 空值保守归 local", () => {
    expect(classifyFailureParty("INTEGRITY_FAILED")).toBe("local");
    expect(classifyFailureParty("DISK_FULL")).toBe("local");
    expect(classifyFailureParty("")).toBe("local");
    expect(classifyFailureParty(null)).toBe("local");
    expect(classifyFailureParty(undefined)).toBe("local");
  });

  it("isUpstreamFailureCode / isNoEligibleCode：命中与空值边界", () => {
    expect(isUpstreamFailureCode("HTTP_404")).toBe(true);
    expect(isUpstreamFailureCode("BELOW_BAR")).toBe(false);
    expect(isUpstreamFailureCode("")).toBe(false);
    expect(isUpstreamFailureCode(null)).toBe(false);
    expect(isUpstreamFailureCode(undefined)).toBe(false);

    expect(isNoEligibleCode("BELOW_BAR")).toBe(true);
    expect(isNoEligibleCode("HTTP_404")).toBe(false);
    expect(isNoEligibleCode("")).toBe(false);
    expect(isNoEligibleCode(null)).toBe(false);
    expect(isNoEligibleCode(undefined)).toBe(false);
  });

  it("failurePartyLabel：三类展示文案稳定", () => {
    expect(failurePartyLabel("upstream")).toContain("源站失效");
    expect(failurePartyLabel("noEligible")).toContain("无满足门槛资源");
    expect(failurePartyLabel("local")).toContain("本机故障");
  });
});
