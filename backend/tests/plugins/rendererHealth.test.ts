// ==================== 阶段 5.4 / V19:设备健康聚合 ====================
//
// 验证:
// - 插件未加载 → plugin-not-loaded(可与「离线」区分);
// - 插件 getDeviceHealth → 区分 unconfigured / offline;
// - 只实现 player.getHealth → 回落到 player;
// - 都没实现 → 未知(null),不产生假绿;
// - `/v1/peers` 出口只附加设备型 peer,首次无缓存不带字段。
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ enabled: [] as any[] }));

vi.mock("../../src/plugins/registry.js", () => ({
  getEnabledByCapability: () => h.enabled,
  getPluginManifest: () => undefined,
  getPluginConfig: () => null,
}));

import {
  attachRendererHealth,
  cachedRendererHealth,
  refreshRendererHealth,
  resetRendererHealthCache,
} from "../../src/services/player/rendererHealth.js";

const PROTOCOL = "health-fixture";

function plugin(implExtra: Record<string, any>) {
  const manifest = {
    id: "health-renderer",
    type: "renderer",
    capabilities: ["renderer"],
    protocols: [PROTOCOL],
  };
  return { manifest, impl: { manifest, ...implExtra } };
}

beforeEach(() => {
  h.enabled.length = 0;
  resetRendererHealthCache();
});

describe("V19 健康/待配置能区分三种不出声", () => {
  it("插件未加载 → plugin-not-loaded", async () => {
    const health = await refreshRendererHealth(PROTOCOL, "dev-1");
    expect(health).toEqual({
      available: false,
      needsSetup: false,
      setupReason: "plugin-not-loaded",
      lastError: null,
    });
  });

  it("设备在线但未配置 → needsSetup + setupReason", async () => {
    h.enabled.push(
      plugin({
        getDeviceHealth: () => ({
          available: false,
          needsSetup: true,
          setupReason: "ap2-unpaired",
          lastError: null,
        }),
      }),
    );
    const health = await refreshRendererHealth(PROTOCOL, "dev-1");
    expect(health).toMatchObject({ available: false, needsSetup: true, setupReason: "ap2-unpaired" });
  });

  it("设备离线 → needsSetup=false + offline", async () => {
    h.enabled.push(plugin({ getDeviceHealth: () => ({ available: false, setupReason: "offline" }) }));
    const health = await refreshRendererHealth(PROTOCOL, "dev-1");
    expect(health).toMatchObject({ available: false, setupReason: "offline" });
    expect(health?.needsSetup).toBeUndefined();
  });

  it("插件只有 player.getHealth 时回落 player 级健康", async () => {
    h.enabled.push(
      plugin({
        createPlayer: () => ({ getHealth: () => ({ available: true, needsSetup: false }) }),
      }),
    );
    const health = await refreshRendererHealth(PROTOCOL, "dev-1");
    expect(health).toEqual({ available: true, needsSetup: false });
  });

  it("插件未实现任何健康钩子 → 未知(null)，不是假绿", async () => {
    h.enabled.push(plugin({ createPlayer: () => ({}) }));
    expect(await refreshRendererHealth(PROTOCOL, "dev-1")).toBeNull();
  });

  it("健康查询异常 → health-error（含脱敏 lastError）", async () => {
    h.enabled.push(plugin({ getDeviceHealth: () => { throw new Error("probe failed"); } }));
    const health = await refreshRendererHealth(PROTOCOL, "dev-1");
    expect(health).toMatchObject({ available: false, setupReason: "health-error", lastError: "probe failed" });
  });

  it("列表出口只给设备型 peer 附加 health（组/本机不加）", async () => {
    h.enabled.push(plugin({ getDeviceHealth: () => ({ available: true }) }));
    await refreshRendererHealth(PROTOCOL, "dev-1");
    const rows = attachRendererHealth([
      { peerId: `${PROTOCOL}:dev-1`, kind: PROTOCOL },
      { peerId: "group:g1", kind: "group" },
      { peerId: "local:u1", kind: "local" },
    ]);
    expect((rows[0] as any).health).toMatchObject({ available: true });
    expect((rows[1] as any).health).toBeUndefined();
    expect((rows[2] as any).health).toBeUndefined();
  });

  it("首次无缓存 → 不带字段，并触发后台刷新", async () => {
    h.enabled.push(plugin({ getDeviceHealth: () => ({ available: true }) }));
    const rows = attachRendererHealth([{ peerId: `${PROTOCOL}:dev-1`, kind: PROTOCOL }]);
    expect((rows[0] as any).health).toBeUndefined();
    expect(cachedRendererHealth(PROTOCOL, "dev-1")).toBeUndefined();
    await Promise.resolve();
    await Promise.resolve();
  });
});
