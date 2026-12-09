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

describe("AirPlay 播放器页：native 偏好退役后的收窄动作（A4）", () => {
  it("只留输出配置 / 改名 / 禁用 / 删除，台账动作走统一端点", () => {
    airplayMock.listAirPlayDevices.mockReturnValue([
      { id: "on", displayName: "书房", host: "10.0.0.8", port: 7000, available: true, alias: "主卧" },
      { id: "off", displayName: "客厅", host: "10.0.0.9", port: 5000, available: false },
      {
        id: "unpaired", displayName: "卧室", host: "10.0.0.11", port: 7000, available: true,
        ap2Capable: true, ap2Paired: false, supportsRsa: true,
        streamingMode: "ap2-realtime", encryption: "auto", hires: false, hiresSupported: false,
      },
    ]);
    const rows = validatePlayerPageRows("airplay", airplayRendererPlugin.playerPageRows!("airplay", ctx));
    const byId = (id: string) => rows.find((r) => r.key === `airplay:${id}`)!;
    const on = byId("on");
    const off = byId("off");

    // 随 native 传输退役的旋钮/入口一律不再下发
    for (const gone of ["pair", "latency", "hires", "streaming-mode", "encryption", "raop-password"]) {
      expect(on.actions.some((a) => a.key === gone)).toBe(false);
    }
    // 保留项
    expect(on.actions.find((a) => a.key === "output")?.component).toBe("audio-output");
    expect(on.actions.find((a) => a.key === "rename")?.clientAction).toBe("rename-peer");
    // 禁用：统一台账端点（原 /v1/airplay/devices/:id/disabled 已删）
    expect(on.actions.find((a) => a.key === "disabled")?.request).toMatchObject({
      method: "PUT",
      url: "/v1/peers/airplay:on/disabled",
      body: { disabled: true },
    });
    // 在线设备不出现删除；离线设备出现，且 DELETE 统一台账端点
    expect(on.actions.some((a) => a.key === "delete")).toBe(false);
    expect(off.actions.find((a) => a.key === "delete")?.request).toMatchObject({
      method: "DELETE",
      url: "/v1/peers/airplay:off",
    });

    // AP2 未配对不再是「需要准备」：配对归 MA，MF 只镜像台账
    const unpaired = byId("unpaired");
    expect(unpaired.available).toBe(true);
    // 旧的能力/路由标签全部退场
    for (const tag of ["groups.airplayRouteAp2", "groups.airplayRouteRaop", "groups.airplayRouteCompat",
                       "groups.airplayEncAuto", "groups.airplayEncOn", "groups.airplayEncOff",
                       "groups.airplayHiresOn", "groups.airplayHiresOff"]) {
      expect(unpaired.tags.some((t) => t.textKey === tag)).toBe(false);
    }
    expect(unpaired.tags.some((t) => t.textKey === "groups.airplayLinkOn")).toBe(true);
  });
});

describe("Sendspin 播放器页模块(旧页管理入口对齐)", () => {
  const modulesOf = (c: PlayerPageContext) => {
    expect(sendspinRendererPlugin.playerPageModules).toBeTypeOf("function");
    return validatePlayerPageModules(sendspinRendererPlugin.playerPageModules!(c));
  };

  it("native sendspin server 退役后不再下发「添加播放器」入口（A4）", () => {
    const [mod] = modulesOf(ctx);
    expect(mod.id).toBe("sendspin");
    expect(mod.moduleActions).toEqual([]);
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
