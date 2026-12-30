// plugin manifest: navEntry 仅内置插件可声明;HAOS 插件声明了导航条目与开关字段。
import { describe, it, expect } from "vitest";
import { validateManifest } from "../../src/plugins/discovery.js";
import { haosManifest, HAOS_ENABLED_CONFIG_KEY, HAOS_PLUGIN_ID } from "../../src/services/plugin/core/haos.js";

const EXT_BASE = {
  id: "ext-demo",
  name: "Ext Demo",
  version: "1.0.0",
  type: "source",
  capabilities: ["search"],
  configSchema: [],
};

describe("manifest.navEntry 仅内置插件可声明", () => {
  it("合法外置 manifest 通过校验", () => {
    expect(validateManifest(EXT_BASE)).toBeNull();
  });

  it("外置 manifest 声明 navEntry 被拒绝(无前端页面能力)", () => {
    const err = validateManifest({
      ...EXT_BASE,
      navEntry: { id: "ext-demo", path: "/ext-demo", icon: "Home", title: "Demo" },
    });
    expect(err).toBeTruthy();
    expect(String(err)).toContain("navEntry");
  });
});

describe("HAOS manifest 声明导航条目 + 全局开关", () => {
  it("navEntry 指向 /haos,标题/图标由插件提供,configSwitch 关联 haosEnabled", () => {
    const nav = haosManifest.navEntry!;
    expect(nav.id).toBe(HAOS_PLUGIN_ID);
    expect(nav.path).toBe("/haos");
    expect(nav.icon).toBe("HomeAssistant");
    expect(nav.title).toBe("HAOS");
    expect(nav.configSwitch).toBe(HAOS_ENABLED_CONFIG_KEY);
    expect(typeof nav.order).toBe("number");
  });

  it("configSchema 含开关字段 haosEnabled,默认关闭,英文文案齐备", () => {
    const field = haosManifest.configSchema.find((f) => f.key === HAOS_ENABLED_CONFIG_KEY);
    expect(field).toBeTruthy();
    expect(field!.type).toBe("switch");
    expect(field!.default).toBe(false);
    const enField = haosManifest.i18n?.en?.fields?.[HAOS_ENABLED_CONFIG_KEY];
    expect(enField?.label).toBeTruthy();
    expect(enField?.help).toBeTruthy();
  });
});
