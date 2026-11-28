// ==================== 阶段 5.5d/5.5e:结构化解析错误码 ====================
//
// 覆盖五类 code 与 retryable 语义，并确认成功路径仍返回同一 ResolvedRenderer。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  BINDING_SETTING_PREFIX,
  rendererResolveThrow,
  resolveRendererDetailed,
} from "../../src/services/player/bindings.js";

function plugin(protocol: string, createPlayer: (p: string, id: string) => any, extra: Record<string, any> = {}) {
  const manifest = { id: `${protocol}-renderer`, type: "renderer", capabilities: ["renderer"], protocols: [protocol] };
  return { manifest, impl: { manifest, createPlayer, ...extra } };
}

let prevFlag: string | undefined;

beforeEach(() => {
  prevFlag = process.env.MF_RENDERER_MULTI_BINDING;
  delete process.env.MF_RENDERER_MULTI_BINDING;
  h.enabled.length = 0;
  h.settings.clear();
});

afterEach(() => {
  h.enabled.length = 0;
  h.settings.clear();
  if (prevFlag === undefined) delete process.env.MF_RENDERER_MULTI_BINDING;
  else process.env.MF_RENDERER_MULTI_BINDING = prevFlag;
});

describe("5.5d 结构化解析错误", () => {
  it("没有启用的 renderer 插件 → PLUGIN_NOT_LOADED（不可重试）", () => {
    const r = resolveRendererDetailed("dev-1", "dlna");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("PLUGIN_NOT_LOADED");
      expect(r.error.retryable).toBe(false);
    }
  });

  it("插件不声明该协议 → UNSUPPORTED_PROTOCOL（不可重试）", () => {
    h.enabled.push(plugin("airplay", () => null));
    const r = resolveRendererDetailed("dev-1", "dlna");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("UNSUPPORTED_PROTOCOL");
      expect(r.error.retryable).toBe(false);
    }
  });

  it("插件声明协议但设备不在其设备表 → OFFLINE（可重试，带 pluginId）", () => {
    h.enabled.push(plugin("dlna", () => null));
    const r = resolveRendererDetailed("dev-1", "dlna");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("OFFLINE");
      expect(r.error.retryable).toBe(true);
      expect(r.error.pluginId).toBe("dlna-renderer");
      expect(r.error.message).toContain("returned null");
    }
  });

  it("插件抛错 → PLUGIN_ERROR（不吞异常：原文保留在 message）", () => {
    h.enabled.push(plugin("dlna", () => { throw new Error("socket exploded"); }));
    const r = resolveRendererDetailed("dev-1", "dlna");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe("PLUGIN_ERROR");
      expect(r.error.retryable).toBe(true);
      expect(r.error.message).toBe("socket exploded");
    }
  });

  it("成功 → 返回 resolved（protocol/binding/player）", () => {
    h.enabled.push(plugin("dlna", (p, id) => ({ protocol: p, deviceId: id })));
    const r = resolveRendererDetailed("dev-1", "dlna");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.resolved.protocol).toBe("dlna");
      expect((r.resolved.player as any).deviceId).toBe("dev-1");
    }
  });

  it("多绑定回退成功时 protocol 是实际命中协议", () => {
    process.env.MF_RENDERER_MULTI_BINDING = "1";
    h.enabled.push(plugin("airplay", () => null), plugin("dlna", (p, id) => ({ protocol: p, deviceId: id })));
    h.settings.set(
      BINDING_SETTING_PREFIX + "box-1",
      JSON.stringify([{ protocol: "airplay", priority: 10 }, { protocol: "dlna", priority: 20 }]),
    );
    const r = resolveRendererDetailed("box-1", "airplay");
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.resolved.protocol).toBe("dlna");
  });

  it("rendererResolveThrow 把 code/retryable 挂到异常上（message 不丢）", () => {
    const err = rendererResolveThrow({
      code: "OFFLINE",
      retryable: true,
      deviceId: "dev-1",
      protocol: "dlna",
      pluginId: "dlna-renderer",
      message: "plugin dlna-renderer returned null",
    });
    expect(err.message).toContain("code=OFFLINE");
    expect(err.message).toContain("plugin dlna-renderer returned null");
    expect((err as any).code).toBe("OFFLINE");
    expect((err as any).retryable).toBe(true);
  });
});
