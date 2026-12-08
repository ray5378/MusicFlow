// 先加载 access(它会拉起 online → builtins 注册链),避免 builtins 在本测试
// 直接 import 插件实现时因循环初始化读到未完成的 manifest。
import "../../src/services/access.js";
import { describe, it, expect, vi } from "vitest";
import type { PlayerPageContext, PlayerPageModuleSchema } from "../../src/plugins/types.js";
import { clientPageManifest, clientPagePlugin } from "../../src/services/plugin/playerPage/client.js";
import { groupPageManifest, groupPagePlugin } from "../../src/services/plugin/playerPage/group.js";
import { sendspinRendererPlugin } from "../../src/services/plugin/renderers/sendspin.js";
import { airplayRendererPlugin } from "../../src/services/plugin/renderers/airplay.js";
import { validatePlayerPageModules, validatePlayerPageRows } from "../../src/services/playerPage/schema.js";

const { groupMock, delayMock, delayTestMock, airplayMock } = vi.hoisted(() => ({
  groupMock: {
    listWithMembers: vi.fn((): any[] => []),
    listWithMembersForOwner: vi.fn((): any[] => []),
  },
  delayMock: {
    getMemberDelays: vi.fn(() => ({})),
    GROUP_DELAY_MAX_MS: 500,
    GROUP_DELAY_MIN_MS: -500,
    GROUP_DELAY_STEP_MS: 10,
  },
  delayTestMock: { isGroupDelayTestActive: vi.fn(() => false) },
  airplayMock: { listAirPlayDevices: vi.fn((): any[] => []) },
}));
// [MA 迁移适配] 这些用例测的是 MA 模式下的渲染器行为;生产 240 已配置 MA,
// 未 mock 时 isMaBackend()=false 会让 discover/createPlayer/playerPageRows 全部
// 提前返回空,测试用例失去意义。显式声明 MA 已配置。
vi.mock("../../src/services/ma/config.js", () => ({
  isMaBackend: () => true,
}));

vi.mock("../../src/services/group/index.js", async (io) => ({
  ...(await io<any>()), getGroupManager: () => groupMock,
}));
vi.mock("../../src/services/group/delayCalib.js", async (io) => ({ ...(await io<any>()), ...delayMock }));
vi.mock("../../src/services/group/delayTest.js", async (io) => ({ ...(await io<any>()), ...delayTestMock }));
vi.mock("../../src/services/airplay/control.js", async (io) => ({ ...(await io<any>()), ...airplayMock }));

const ctx: PlayerPageContext = {
  userId: "u1",
  isAdmin: true,
  clientId: null,
  perms: { use: true, manage: true },
};

describe("内置 playerPage 插件(客户端 / 群组)", () => {
  it("只声明 playerPage 能力,不参与播放解析", () => {
    for (const m of [clientPageManifest, groupPageManifest]) {
      expect(m.type).toBe("playerPage");
      expect(m.playerPageOnly).toBe(true);
      expect(m.capabilities).toEqual(["playerPage"]);
      expect(m.capabilities).not.toContain("renderer");
    }
  });

  it("模块 id / order 稳定且 schema 合法", () => {
    const mods = validatePlayerPageModules([
      ...clientPagePlugin.modules(ctx),
      ...groupPagePlugin.modules(ctx),
    ]);
    expect(mods.map((m) => m.id)).toEqual(["local", "group"]);
    expect(mods.find((m) => m.id === "local")!.order).toBe(10);
    expect(mods.find((m) => m.id === "group")).toMatchObject({ layout: "card", supportsScan: false });
  });

  it("群组模块动作在无 use 权限时不下发", () => {
    const [group] = groupPagePlugin.modules({ ...ctx, perms: { use: false, manage: false } });
    expect(group.moduleActions).toEqual([]);
  });

  it("群组成员候选 key 认领 group-members 前缀", async () => {
    expect(Array.isArray(await groupPagePlugin.options!("group-members", ctx))).toBe(true);
    expect(await groupPagePlugin.options!("unknown-key", ctx)).toBeUndefined();
  });
});

describe("群组页:AP2 缓冲批量动作（C-14/O-03）", () => {
  it("只下发组内 AP2 capable 成员;值一致回显,混合显示自动", async () => {
    groupMock.listWithMembers.mockReturnValue([
      { id: "g1", name: "客厅", memberIds: ["airplay:a1", "airplay:a2", "airplay:b1", "sendspin:c1"], members: [] },
    ]);
    airplayMock.listAirPlayDevices.mockReturnValue([
      { id: "a1", ap2Capable: true, ap2LatencyMs: 600 },
      { id: "a2", ap2Capable: true, ap2LatencyMs: 600 },
      { id: "b1", ap2Capable: false, ap2LatencyMs: 0 },
    ]);
    const [row] = await groupPagePlugin.rows!("group", ctx);
    const act = row.actions.find((a) => a.component === "airplay-latency")!;
    expect(act.componentProps).toMatchObject({ deviceIds: ["a1", "a2"], latencyMs: 600, name: "客厅" });

    airplayMock.listAirPlayDevices.mockReturnValue([
      { id: "a1", ap2Capable: true, ap2LatencyMs: 600 },
      { id: "a2", ap2Capable: true, ap2LatencyMs: 0 },
    ]);
    const [row2] = await groupPagePlugin.rows!("group", ctx);
    const act2 = row2.actions.find((a) => a.component === "airplay-latency")!;
    expect(act2.componentProps).toMatchObject({ deviceIds: ["a1", "a2"], latencyMs: 0 });
  });

  it("组内没有 AP2 成员时不下发该动作", async () => {
    groupMock.listWithMembers.mockReturnValue([
      { id: "g2", name: "书房", memberIds: ["sendspin:c1"], members: [] },
    ]);
    airplayMock.listAirPlayDevices.mockReturnValue([]);
    const [row] = await groupPagePlugin.rows!("group", ctx);
    expect(row.actions.some((a) => a.component === "airplay-latency")).toBe(false);
  });
});

describe("AirPlay 播放器页:MA 对齐配置回显（C03/C04）", () => {
  it("路由 / 加密 / 24bit 标签与 hires 开关按设备能力下发", () => {
    airplayMock.listAirPlayDevices.mockReturnValue([
      {
        id: "ap2h", displayName: "书房", host: "10.0.0.8", port: 7000,
        ap2Capable: true, ap2Paired: true, supportsRsa: true,
        streamingMode: "auto", encryption: "auto", hires: true, hiresSupported: true,
      },
      {
        id: "ap1", displayName: "客厅", host: "10.0.0.9", port: 5000,
        ap2Capable: false, ap2Paired: false, supportsRsa: false,
        streamingMode: "auto", encryption: "off", hires: false, hiresSupported: false,
      },
      {
        id: "compat", displayName: "Sonos", host: "10.0.0.10", port: 5000,
        ap2Capable: true, ap2Paired: true, supportsRsa: true,
        streamingMode: "ap2-compat", encryption: "on", hires: false, hiresSupported: false,
      },
      {
        id: "locked", displayName: "书房 AirPlay", host: "10.0.0.12", port: 5000,
        ap2Capable: false, ap2Paired: false, supportsRsa: false,
        streamingMode: "auto", encryption: "auto", hires: false, hiresSupported: false,
        passwordRequired: true, passwordConfigured: false,
      },
    ]);
    const rows = validatePlayerPageRows("airplay", airplayRendererPlugin.playerPageRows!("airplay", ctx));
    const byId = (id: string) => rows.find((r) => r.key === `airplay:${id}`)!;

    const ap2h = byId("ap2h");
    expect(ap2h.tags.some((t) => t.textKey === "groups.airplayRouteAp2")).toBe(true);
    expect(ap2h.tags.some((t) => t.textKey === "groups.airplayEncAuto")).toBe(true);
    expect(ap2h.tags.find((t) => t.textKey === "groups.airplayHiresOn")?.type).toBe("success");
    const hiresAct = ap2h.actions.find((a) => a.key === "hires")!;
    expect(hiresAct.request).toMatchObject({
      method: "PUT",
      url: "/v1/airplay/devices/ap2h/hires",
      body: { enabled: false },
    });
    expect(hiresAct.successKey).toBe("groups.airplayHiresDisabled");

    // [C02/C03/D03 前端] 桥协议与加密的编辑入口:带 select 弹窗,PUT 两个既有端点。
    const modeAct = ap2h.actions.find((a) => a.key === "streaming-mode")!;
    expect(modeAct.dialog?.fields[0]).toMatchObject({ key: "mode", type: "select", defaultValue: "auto" });
    expect(modeAct.dialog?.fields[0].options?.map((o) => o.value)).toEqual(
      ["auto", "raop", "ap2-realtime", "ap2-compat"],
    );
    expect(modeAct.request).toMatchObject({
      method: "PUT",
      url: "/v1/airplay/devices/ap2h/streaming-mode",
      body: { mode: "{{mode}}" },
    });
    const encAct = ap2h.actions.find((a) => a.key === "encryption")!;
    expect(encAct.dialog?.fields[0]).toMatchObject({ key: "mode", type: "select", defaultValue: "auto" });
    expect(encAct.dialog?.fields[0].options?.map((o) => o.value)).toEqual(["auto", "on", "off"]);
    expect(encAct.request).toMatchObject({
      method: "PUT",
      url: "/v1/airplay/devices/ap2h/encryption",
      body: { mode: "{{mode}}" },
    });

    const ap1 = byId("ap1");
    expect(ap1.tags.some((t) => t.textKey === "groups.airplayRouteRaop")).toBe(true);
    expect(ap1.tags.some((t) => t.textKey === "groups.airplayEncOff")).toBe(true);
    expect(ap1.actions.some((a) => a.key === "hires")).toBe(false);
    // 纯 AP1 设备:桥协议只有 auto/raop,不出现 AP2 选项;加密入口仍可用。
    const ap1Mode = ap1.actions.find((a) => a.key === "streaming-mode")!;
    expect(ap1Mode.dialog?.fields[0].options?.map((o) => o.value)).toEqual(["auto", "raop"]);
    expect(ap1.actions.some((a) => a.key === "encryption")).toBe(true);

    const compat = byId("compat");
    expect(compat.tags.some((t) => t.textKey === "groups.airplayRouteCompat")).toBe(true);
    expect(compat.tags.some((t) => t.textKey === "groups.airplayEncOn")).toBe(true);

    // [B08] 密码保护设备:下发「设置访问密码」动作(password 字段,PUT 专用端点)。
    const locked = byId("locked");
    const pwAct = locked.actions.find((a) => a.key === "raop-password")!;
    expect(pwAct.labelKey).toBe("groups.airplayPasswordSet");
    expect(pwAct.dialog?.fields[0]).toMatchObject({ key: "password", type: "password", required: true });
    expect(pwAct.request).toMatchObject({
      method: "PUT",
      url: "/v1/airplay/devices/locked/raop-password",
      body: { password: "{{password}}" },
    });
    // 非密码设备不下发该动作。
    expect(ap1.actions.some((a) => a.key === "raop-password")).toBe(false);
  });

  it("强制 AP2 但未配对 ⇒ 回显回落 RAOP", () => {
    airplayMock.listAirPlayDevices.mockReturnValue([
      {
        id: "unpaired", displayName: "卧室", host: "10.0.0.11", port: 7000,
        ap2Capable: true, ap2Paired: false, supportsRsa: true,
        streamingMode: "ap2-realtime", encryption: "auto", hires: false, hiresSupported: false,
      },
    ]);
    const [row] = airplayRendererPlugin.playerPageRows!("airplay", ctx);
    expect(row.tags.some((t) => t.textKey === "groups.airplayRouteRaop")).toBe(true);
  });
});

describe("Sendspin 播放器页模块(旧页管理入口对齐)", () => {
  const modulesOf = (c: PlayerPageContext) => {
    expect(sendspinRendererPlugin.playerPageModules).toBeTypeOf("function");
    return validatePlayerPageModules(sendspinRendererPlugin.playerPageModules!(c));
  };

  it("管理员可见「添加播放器」,且字段 schema 合法", () => {
    const [mod] = modulesOf(ctx);
    expect(mod.id).toBe("sendspin");
    const add = mod.moduleActions.find((a) => a.key === "add-dial-target");
    expect(add).toMatchObject({
      labelKey: "groups.sendspinAdd",
      request: { method: "POST", url: "/v1/sendspin/dial" },
    });
    expect(add?.dialog?.fields.map((f) => f.key)).toEqual(["host", "port"]);
    // host/port 经 {{key}} 填进请求体,而不是拼进 URL。
    expect(add?.request?.body).toEqual({ host: "{{host}}", port: "{{port}}" });
  });

  it("普通账号不下发管理动作", () => {
    const [mod] = modulesOf({ ...ctx, isAdmin: false, perms: { use: true, manage: false } });
    expect(mod.moduleActions).toEqual([]);
  });
});

describe("playerPage schema 校验", () => {
  const ok = (patch: Partial<PlayerPageModuleSchema> = {}): PlayerPageModuleSchema => ({
    id: "x", titleKey: "a", emptyKey: "b", icon: "Box", order: 1,
    supportsScan: false, layout: "list", moduleActions: [], ...patch,
  });

  it("模块 id 重复直接抛错", () => {
    expect(() => validatePlayerPageModules([ok({ id: "same" }), ok({ id: "same" })])).toThrow(/duplicate module id/);
  });

  it("动作 key 重复直接抛错", () => {
    const action = { key: "k", labelKey: "l", icon: "Box", request: { method: "POST" as const, url: "/v1/x" } };
    expect(() => validatePlayerPageModules([ok({ moduleActions: [action, action] })])).toThrow(/duplicate action key/);
  });

  it("拒绝协议相对与绝对 url", () => {
    for (const url of ["//evil.example/x", "https://evil.example/x", "v1/x"]) {
      expect(() => validatePlayerPageModules([ok({
        moduleActions: [{ key: "k", labelKey: "l", icon: "Box", request: { method: "POST", url } }],
      })])).toThrow();
    }
  });

  it("未知字段类型与未知组件直接抛错", () => {
    expect(() => validatePlayerPageModules([ok({
      moduleActions: [{
        key: "k", labelKey: "l", icon: "Box",
        dialog: { titleKey: "t", fields: [{ key: "f", labelKey: "fl", type: "rich" as any }] },
        request: { method: "POST", url: "/v1/x" },
      }],
    })])).toThrow(/unknown field type/);

    expect(() => validatePlayerPageModules([ok({
      moduleActions: [{ key: "k", labelKey: "l", icon: "Box", component: "iframe" as any }],
    })])).toThrow(/unknown component/);
  });

  it("行校验:键重复 / 缺 available 抛错", () => {
    const row = {
      key: "r1", title: "t", icon: "Speaker", available: true, tags: [], actions: [],
    };
    expect(validatePlayerPageRows("m", [row])).toHaveLength(1);
    expect(() => validatePlayerPageRows("m", [row, { ...row }])).toThrow(/duplicate row key/);
    expect(() => validatePlayerPageRows("m", [{ ...row, available: undefined as any }])).toThrow(/available/);
  });
});
