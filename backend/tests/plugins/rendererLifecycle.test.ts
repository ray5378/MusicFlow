// ==================== 阶段 5.4:渲染器生命周期钩子 ====================
//
// 验证:
// - 未实现钩子的插件调用次数 = 0(不是空转);
// - 实现钩子的插件:启用 / 停用 / 删除三条设备路径各恰好触发 1 次,
//   且只发给声明该协议的插件(别的协议插件零调用);
// - 钩子抛错不影响主流程,也不阻断后续插件。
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
  notifyDeviceDisabled,
  notifyDeviceEnabled,
  notifyPlayerRemoved,
} from "../../src/services/player/rendererLifecycle.js";

const PROTOCOL = "lifecycle-fixture";

function plugin(protocol: string, implExtra: Record<string, any>) {
  const manifest = {
    id: `${protocol}-renderer`,
    type: "renderer",
    capabilities: ["renderer"],
    protocols: [protocol],
  };
  return { manifest, impl: { manifest, createPlayer: () => null, ...implExtra } };
}

beforeEach(() => {
  h.enabled.length = 0;
});

afterEach(() => {
  h.enabled.length = 0;
});

describe("阶段 5.4 生命周期钩子", () => {
  it("未实现钩子：三条设备路径调用次数均为 0，init/unload 也未实现", async () => {
    h.enabled.push(plugin(PROTOCOL, {}));
    expect(await dispatchDeviceLifecycle("onDeviceEnabled", PROTOCOL, "dev-1")).toBe(0);
    expect(await dispatchDeviceLifecycle("onDeviceDisabled", PROTOCOL, "dev-1")).toBe(0);
    expect(await dispatchDeviceLifecycle("removePlayer", PROTOCOL, "dev-1")).toBe(0);
    expect(await dispatchPluginLifecycle("init", h.enabled[0].impl)).toBe(false);
    expect(await dispatchPluginLifecycle("unload", h.enabled[0].impl)).toBe(false);
  });

  it("实现钩子：启用 / 停用 / 删除各触发一次，且只发给声明该协议的插件", async () => {
    const calls: string[] = [];
    const otherEnabled = vi.fn();
    const otherDisabled = vi.fn();
    const otherRemoved = vi.fn();
    h.enabled.push(
      plugin(PROTOCOL, {
        onDeviceEnabled: (id: string) => calls.push(`enabled:${id}`),
        onDeviceDisabled: (id: string) => calls.push(`disabled:${id}`),
        removePlayer: (id: string) => calls.push(`removed:${id}`),
      }),
      plugin("other", {
        onDeviceEnabled: otherEnabled,
        onDeviceDisabled: otherDisabled,
        removePlayer: otherRemoved,
      }),
    );

    expect(await dispatchDeviceLifecycle("onDeviceEnabled", PROTOCOL, "dev-1")).toBe(1);
    expect(await dispatchDeviceLifecycle("onDeviceDisabled", PROTOCOL, "dev-1")).toBe(1);
    expect(await dispatchDeviceLifecycle("removePlayer", PROTOCOL, "dev-1")).toBe(1);
    expect(calls).toEqual(["enabled:dev-1", "disabled:dev-1", "removed:dev-1"]);
    expect(otherEnabled).not.toHaveBeenCalled();
    expect(otherDisabled).not.toHaveBeenCalled();
    expect(otherRemoved).not.toHaveBeenCalled();
  });

  it("钩子抛错不阻断后续插件（异步/同步异常都被收编）", async () => {
    const calls: string[] = [];
    h.enabled.push(
      plugin(PROTOCOL, { onDeviceEnabled: () => { throw new Error("sync-boom"); } }),
      plugin(PROTOCOL, { onDeviceEnabled: async () => { throw new Error("async-boom"); } }),
      plugin(PROTOCOL, { onDeviceEnabled: (id: string) => calls.push(id) }),
    );
    expect(await dispatchDeviceLifecycle("onDeviceEnabled", PROTOCOL, "dev-1")).toBe(3);
    expect(calls).toEqual(["dev-1"]);
  });

  it("notify* 是 fire-and-forget：钩子抛错不会从调用点冒泡", async () => {
    h.enabled.push(plugin(PROTOCOL, {
      onDeviceEnabled: () => { throw new Error("boom"); },
      onDeviceDisabled: async () => { throw new Error("boom"); },
      removePlayer: () => { throw new Error("boom"); },
    }));
    expect(() => notifyDeviceEnabled(PROTOCOL, "dev-1")).not.toThrow();
    expect(() => notifyDeviceDisabled(PROTOCOL, "dev-1")).not.toThrow();
    expect(() => notifyPlayerRemoved(PROTOCOL, "dev-1")).not.toThrow();
    // 让派发任务跑完，确认没有未处理的 rejection 逃逸。
    await Promise.resolve();
    await Promise.resolve();
  });

  it("init/unload 只对实现者调用且恰好一次，异常不向外抛", async () => {
    const hooks = { init: vi.fn(), unload: vi.fn() };
    expect(await dispatchPluginLifecycle("init", hooks)).toBe(true);
    expect(await dispatchPluginLifecycle("unload", hooks)).toBe(true);
    expect(hooks.init).toHaveBeenCalledTimes(1);
    expect(hooks.unload).toHaveBeenCalledTimes(1);

    const throwing = {
      init: () => { throw new Error("init-boom"); },
      unload: async () => { throw new Error("unload-boom"); },
    };
    expect(await dispatchPluginLifecycle("init", throwing)).toBe(true);
    expect(await dispatchPluginLifecycle("unload", throwing)).toBe(true);
  });
});
