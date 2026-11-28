// ==================== 阶段 5.4 / V18:渲染器生命周期钩子 ====================
//
// 验证:
// - 未实现钩子的插件调用次数 = 0(不是空转);
// - 实现钩子的插件:启用 / 停用 / 删除三条设备路径各恰好触发 1 次;
// - init/unload 仅对实现了钩子的插件返回 true。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ enabled: [] as any[] }));

vi.mock("../../src/plugins/registry.js", () => ({
  getEnabledByCapability: () => h.enabled,
  getPluginManifest: () => undefined,
  getPluginConfig: () => null,
}));

import {
  dispatchDeviceLifecycle,
  dispatchPluginLifecycle,
} from "../../src/services/player/rendererLifecycle.js";

const PROTOCOL = "lifecycle-fixture";

function plugin(implExtra: Record<string, any>) {
  const manifest = {
    id: "lifecycle-renderer",
    type: "renderer",
    capabilities: ["renderer"],
    protocols: [PROTOCOL],
  };
  return { manifest, impl: { manifest, createPlayer: () => null, ...implExtra } };
}

beforeEach(() => {
  h.enabled.length = 0;
});

afterEach(() => {
  h.enabled.length = 0;
});

describe("V18 生命周期钩子计数", () => {
  it("未实现钩子：三条设备路径调用次数均为 0", async () => {
    h.enabled.push(plugin({}));
    expect(await dispatchDeviceLifecycle("onDeviceEnabled", PROTOCOL, "dev-1")).toBe(0);
    expect(await dispatchDeviceLifecycle("onDeviceDisabled", PROTOCOL, "dev-1")).toBe(0);
    expect(await dispatchDeviceLifecycle("removePlayer", PROTOCOL, "dev-1")).toBe(0);
  });

  it("实现钩子：启用 / 停用 / 删除各触发一次，且只传给所属协议插件", async () => {
    const calls: string[] = [];
    h.enabled.push(
      plugin({
        onDeviceEnabled: (id: string) => calls.push(`enabled:${id}`),
        onDeviceDisabled: (id: string) => calls.push(`disabled:${id}`),
        removePlayer: (id: string) => calls.push(`removed:${id}`),
      }),
      {
        manifest: { id: "other", type: "renderer", capabilities: ["renderer"], protocols: ["other"] },
        impl: { createPlayer: () => null, onDeviceEnabled: () => calls.push("wrong-plugin") },
      },
    );
    expect(await dispatchDeviceLifecycle("onDeviceEnabled", PROTOCOL, "dev-1")).toBe(1);
    expect(await dispatchDeviceLifecycle("onDeviceDisabled", PROTOCOL, "dev-1")).toBe(1);
    expect(await dispatchDeviceLifecycle("removePlayer", PROTOCOL, "dev-1")).toBe(1);
    expect(calls).toEqual(["enabled:dev-1", "disabled:dev-1", "removed:dev-1"]);
  });

  it("钩子抛错不阻断其它插件（错误被收编）", async () => {
    const calls: string[] = [];
    h.enabled.push(
      plugin({ onDeviceEnabled: () => { throw new Error("boom"); } }),
      plugin({ onDeviceEnabled: () => calls.push("second") }),
    );
    expect(await dispatchDeviceLifecycle("onDeviceEnabled", PROTOCOL, "dev-1")).toBe(2);
    expect(calls).toEqual(["second"]);
  });

  it("init/unload 只对实现者返回 true", async () => {
    expect(await dispatchPluginLifecycle("init", {})).toBe(false);
    const withHooks = { init: vi.fn(), unload: vi.fn() };
    expect(await dispatchPluginLifecycle("init", withHooks)).toBe(true);
    expect(await dispatchPluginLifecycle("unload", withHooks)).toBe(true);
    expect(withHooks.init).toHaveBeenCalledTimes(1);
    expect(withHooks.unload).toHaveBeenCalledTimes(1);
  });
});
