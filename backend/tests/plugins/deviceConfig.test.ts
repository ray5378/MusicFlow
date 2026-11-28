// ==================== 阶段 5.7 / V21:设备级配置 ====================
//
// 验证:
// - 未实现 getDeviceConfigSchema → unsupported（UI 零新增字段）;
// - 合法配置 → 落库 + onConfigChanged 恰好一次;
// - 校验失败 → 结构化错误、不写库、不调用插件;
// - 插件应用失败 → 不写库（避免 UI 显示已保存但设备没生效）。
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  enabled: [] as any[],
  settings: new Map<string, string>(),
}));

vi.mock("../../src/plugins/registry.js", () => ({
  getEnabledByCapability: () => h.enabled,
  getPluginManifest: () => undefined,
  getPluginConfig: () => null,
}));

vi.mock("../../src/services/settings.js", () => ({
  getSetting: (key: string, def = "") => (h.settings.has(key) ? h.settings.get(key)! : def),
  setSetting: (key: string, value: string) => void h.settings.set(key, value),
}));

import {
  DEVICE_CONFIG_SETTING_PREFIX,
  readDeviceConfig,
  saveDeviceConfig,
  validateDeviceConfig,
} from "../../src/services/player/deviceConfig.js";
import type { ConfigField } from "../../src/plugins/types.js";

const PROTOCOL = "config-fixture";
const SCHEMA: ConfigField[] = [
  { key: "gain", label: "Gain", type: "number", required: true },
  { key: "mode", label: "Mode", type: "select", options: [{ label: "A", value: "a" }, { label: "B", value: "b" }] },
  { key: "enabled", label: "Enabled", type: "switch" },
];

function plugin(implExtra: Record<string, any>) {
  const manifest = {
    id: "config-renderer",
    type: "renderer",
    capabilities: ["renderer"],
    protocols: [PROTOCOL],
  };
  return { manifest, impl: { manifest, createPlayer: () => null, ...implExtra } };
}

beforeEach(() => {
  h.enabled.length = 0;
  h.settings.clear();
});

describe("V21 设备级配置", () => {
  it("未实现 schema → unsupported，且不写库", async () => {
    h.enabled.push(plugin({}));
    const r = await saveDeviceConfig(PROTOCOL, "dev-1", { gain: 3 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("UNSUPPORTED_DEVICE_CONFIG");
    expect(h.settings.size).toBe(0);
  });

  it("合法配置 → 落库 + onConfigChanged 恰好一次", async () => {
    const onConfigChanged = vi.fn();
    h.enabled.push(plugin({ getDeviceConfigSchema: () => SCHEMA, onConfigChanged }));
    const r = await saveDeviceConfig(PROTOCOL, "dev-1", { gain: 3, mode: "a", enabled: true });
    expect(r.ok).toBe(true);
    expect(onConfigChanged).toHaveBeenCalledTimes(1);
    expect(onConfigChanged).toHaveBeenCalledWith("dev-1", { gain: 3, mode: "a", enabled: true });
    expect(JSON.parse(h.settings.get(DEVICE_CONFIG_SETTING_PREFIX + "dev-1")!)).toEqual({
      gain: 3,
      mode: "a",
      enabled: true,
    });
    expect(readDeviceConfig("dev-1")).toEqual({ gain: 3, mode: "a", enabled: true });
  });

  it("类型错误 → 结构化错误、不写库、不调用插件", async () => {
    const onConfigChanged = vi.fn();
    h.enabled.push(plugin({ getDeviceConfigSchema: () => SCHEMA, onConfigChanged }));
    const r = await saveDeviceConfig(PROTOCOL, "dev-1", { gain: "3" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("INVALID_DEVICE_CONFIG");
      expect(r.error.field).toBe("gain");
    }
    expect(onConfigChanged).not.toHaveBeenCalled();
    expect(h.settings.size).toBe(0);
  });

  it("必填缺失 / 选项越界 → 拒绝", async () => {
    h.enabled.push(plugin({ getDeviceConfigSchema: () => SCHEMA }));
    const missing = await saveDeviceConfig(PROTOCOL, "dev-1", {});
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.field).toBe("gain");
    const bad = await saveDeviceConfig(PROTOCOL, "dev-1", { gain: 1, mode: "z" });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.field).toBe("mode");
  });

  it("插件应用失败 → 不写库", async () => {
    h.enabled.push(
      plugin({
        getDeviceConfigSchema: () => SCHEMA,
        onConfigChanged: () => { throw new Error("device rejected"); },
      }),
    );
    const r = await saveDeviceConfig(PROTOCOL, "dev-1", { gain: 2 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain("device rejected");
    expect(h.settings.size).toBe(0);
  });

  it("再次保存按 schema 合并旧值，未知键被忽略", async () => {
    h.enabled.push(plugin({ getDeviceConfigSchema: () => SCHEMA }));
    await saveDeviceConfig(PROTOCOL, "dev-1", { gain: 1, mode: "a" });
    const r = await saveDeviceConfig(PROTOCOL, "dev-1", { gain: 2, unknownKey: "x" });
    expect(r.ok).toBe(true);
    expect(readDeviceConfig("dev-1")).toEqual({ gain: 2, mode: "a" });
  });

  it("validateDeviceConfig 不做静默强转", () => {
    expect(validateDeviceConfig(SCHEMA, { gain: "1" }).ok).toBe(false);
    expect(validateDeviceConfig(SCHEMA, { gain: 1, enabled: "true" }).ok).toBe(false);
  });
});
