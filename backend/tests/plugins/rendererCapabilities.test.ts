// ==================== 阶段 5.2 / V14:能力位暴露 ====================
//
// 验证:
// - manifest.playerCapabilities 原样暴露;
// - 插件 getCapabilities(deviceId) 覆盖优先;
// - 未声明 = 全支持（与改动前行为等价）;
// - 未找到插件 → null（响应不带字段）。
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ enabled: [] as any[] }));

vi.mock("../../src/plugins/registry.js", () => ({
  getEnabledByCapability: () => h.enabled,
  getPluginManifest: () => undefined,
  getPluginConfig: () => null,
}));

import { getRendererCapabilities } from "../../src/services/pluginAccess.js";
import { DEFAULT_RENDERER_CAPABILITIES } from "../../src/services/player/protocols.js";

function plugin(protocol: string, extraManifest: Record<string, any> = {}, extraImpl: Record<string, any> = {}) {
  const manifest = {
    id: `${protocol}-renderer`,
    type: "renderer",
    capabilities: ["renderer"],
    protocols: [protocol],
    ...extraManifest,
  };
  return { manifest, impl: { manifest, createPlayer: () => null, ...extraImpl } };
}

beforeEach(() => {
  h.enabled.length = 0;
});

describe("V14 能力位矩阵（声明 vs 核心输出）", () => {
  it("manifest 声明原样暴露", () => {
    h.enabled.push(plugin("airplay", { playerCapabilities: ["play", "pause", "seek", "volume"] }));
    expect(getRendererCapabilities("airplay", "dev-1")).toEqual(["play", "pause", "seek", "volume"]);
  });

  it("getCapabilities(deviceId) 覆盖优先（按设备差异）", () => {
    h.enabled.push(
      plugin(
        "dlna",
        { playerCapabilities: ["play"] },
        { getCapabilities: (id: string) => (id === "no-seek" ? ["play", "pause"] : null) },
      ),
    );
    expect(getRendererCapabilities("dlna", "no-seek")).toEqual(["play", "pause"]);
    // 返回 null = 回落到 manifest 声明
    expect(getRendererCapabilities("dlna", "other")).toEqual(["play"]);
  });

  it("未声明 playerCapabilities = 全支持（与今天等价）", () => {
    h.enabled.push(plugin("sendspin"));
    expect(getRendererCapabilities("sendspin", "c-1")).toEqual([...DEFAULT_RENDERER_CAPABILITIES]);
  });

  it("未找到声明该协议的插件 → null（不输出 capabilities 字段）", () => {
    h.enabled.push(plugin("airplay"));
    expect(getRendererCapabilities("dlna", "dev-1")).toBeNull();
  });

  it("getCapabilities 抛错 → 回落 manifest 声明，不阻断状态接口", () => {
    h.enabled.push(
      plugin(
        "dlna",
        { playerCapabilities: ["play", "seek"] },
        { getCapabilities: () => { throw new Error("bad"); } },
      ),
    );
    expect(getRendererCapabilities("dlna", "dev-1")).toEqual(["play", "seek"]);
  });
});
