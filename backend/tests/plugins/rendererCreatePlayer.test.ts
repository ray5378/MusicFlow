// ==================== 渲染器插件 createPlayer 归属闸门 ====================
//
// 阶段 2/3 给 airplay / sendspin 补上 createPlayer(阶段 1 已有 dlna)。三者契约一致:
//   - 协议不匹配 → null(不串协议)
//   - 设备不在**本插件自己的**设备表/名单 → null(禁止盲透传)
//   - 命中 → 交给对应协议工厂(每次新建,不缓存)
// 工厂与设备表全部 mock,只验证闸门与转发,不触网、不建会话。
import { describe, it, expect, vi } from "vitest";

const H = vi.hoisted(() => ({
  dlna: [] as any[],
  ap: [] as any[],
  spin: new Set<string>(),
  made: [] as string[],
}));

// [MA 迁移适配] 这些用例测的是 MA 模式下的渲染器行为;生产 240 已配置 MA,
// 未 mock 时 isMaBackend()=false 会让 discover/createPlayer/playerPageRows 全部
// 提前返回空,测试用例失去意义。显式声明 MA 已配置。
vi.mock("../../src/services/ma/config.js", () => ({
  isMaBackend: () => true,
}));

// [MA 迁移适配] MA 模式下三个 createPlayer 都改走 createMaProtocolPlayer:
// dlna 用 getCachedDevices 归属校验, sendspin 用 isMaDeviceKnown;fake 记录 H.made
// 让「命中 → 工厂」的断言仍然成立(playerId 形状与旧工厂一致)。
vi.mock("../../src/services/ma/player.js", () => ({
  createMaProtocolPlayer: (kind: string, deviceId: string) => {
    H.made.push(`${kind}:${deviceId}`);
    return { playerId: `${kind}:${deviceId}` };
  },
  isMaDeviceKnown: (_kind: string, id: string) => H.spin.has(id),
  listMaDevices: () => [],
}));

vi.mock("../../src/services/dlna/control.js", () => ({
  getCachedDevices: () => H.dlna,
  createDlnaProtocolPlayer: (id: string) => {
    H.made.push(`dlna:${id}`);
    return { playerId: `dlna:${id}` };
  },
}));

vi.mock("../../src/services/dlna/discovery.js", () => ({
  markStaleDevices: (x: any) => x,
}));

vi.mock("../../src/services/airplay/control.js", () => ({
  listAirPlayDevices: () => H.ap,
  hasAirPlayDevice: (id: string) => H.ap.some((d) => d.id === id),
}));

vi.mock("../../src/services/airplay/protocolPlayer.js", () => ({
  createAirPlayPlayerForDevice: (id: string) => {
    H.made.push(`airplay:${id}`);
    return { playerId: `airplay:${id}` };
  },
}));

vi.mock("../../src/services/sendspin/control.js", () => ({
  listSendspinPlayers: async () => [],
  castSendspin: async () => ({ mediaUri: "" }),
  controlSendspin: async () => undefined,
}));

vi.mock("../../src/services/sendspin/index.js", () => ({
  isSendspinClientKnown: (id: string) => H.spin.has(id),
}));

vi.mock("../../src/services/sendspin/protocolPlayer.js", () => ({
  createSendspinProtocolPlayer: (id: string) => {
    H.made.push(`sendspin:${id}`);
    return { playerId: `sendspin:${id}` };
  },
}));

import { dlnaRendererPlugin } from "../../src/services/plugin/renderers/dlna.js";
import { airplayRendererPlugin } from "../../src/services/plugin/renderers/airplay.js";
import { sendspinRendererPlugin } from "../../src/services/plugin/renderers/sendspin.js";
import {
  DEFAULT_RENDERER_CAPABILITIES,
  playerCapabilitiesOf,
} from "../../src/services/player/protocols.js";

describe("renderer createPlayer 归属闸门", () => {
  it("协议不匹配一律 null(不串协议)", () => {
    H.dlna = [{ id: "d1" }];
    H.ap = [{ id: "a1" }];
    H.spin = new Set(["s1"]);
    expect(dlnaRendererPlugin.createPlayer!("airplay", "d1")).toBeNull();
    expect(dlnaRendererPlugin.createPlayer!("sendspin", "d1")).toBeNull();
    expect(airplayRendererPlugin.createPlayer!("dlna", "a1")).toBeNull();
    expect(airplayRendererPlugin.createPlayer!("sendspin", "a1")).toBeNull();
    expect(sendspinRendererPlugin.createPlayer!("airplay", "s1")).toBeNull();
    expect(sendspinRendererPlugin.createPlayer!("dlna", "s1")).toBeNull();
  });

  it("设备不在本插件设备表/名单 → null(禁止盲透传)", () => {
    H.dlna = [];
    H.ap = [];
    H.spin = new Set();
    expect(dlnaRendererPlugin.createPlayer!("dlna", "x")).toBeNull();
    expect(airplayRendererPlugin.createPlayer!("airplay", "x")).toBeNull();
    expect(sendspinRendererPlugin.createPlayer!("sendspin", "x")).toBeNull();
  });

  it("命中 → 交给对应协议工厂", () => {
    H.dlna = [{ id: "d1" }];
    H.ap = [{ id: "a1" }];
    H.spin = new Set(["s1"]);
    H.made = [];
    expect((dlnaRendererPlugin.createPlayer!("dlna", "d1") as any).playerId).toBe("dlna:d1");
    expect((airplayRendererPlugin.createPlayer!("airplay", "a1") as any).playerId).toBe("airplay:a1");
    expect((sendspinRendererPlugin.createPlayer!("sendspin", "s1") as any).playerId).toBe("sendspin:s1");
    expect(H.made).toEqual(["dlna:d1", "airplay:a1", "sendspin:s1"]);
  });
});

// 阶段 5.1 / 5.2:协议归属与能力位是**插件自述**,核心只读声明,不认插件名。
describe("manifest 归属声明(阶段 5.1/5.2)", () => {
  it("三内置渲染器各自只声明自己那一种协议", () => {
    expect(dlnaRendererPlugin.manifest.protocols).toEqual(["dlna"]);
    expect(airplayRendererPlugin.manifest.protocols).toEqual(["airplay"]);
    expect(sendspinRendererPlugin.manifest.protocols).toEqual(["sendspin"]);
  });

  it("声明的播放器能力位落在开放集合内且非空", () => {
    for (const p of [dlnaRendererPlugin, airplayRendererPlugin, sendspinRendererPlugin]) {
      const caps = p.manifest.playerCapabilities ?? [];
      expect(caps.length).toBeGreaterThan(0);
      for (const c of caps) expect(typeof c).toBe("string");
    }
  });

  it("未声明 playerCapabilities → 缺省按现状全支持(不得收窄)", () => {
    expect(playerCapabilitiesOf({})).toEqual([...DEFAULT_RENDERER_CAPABILITIES]);
    expect(playerCapabilitiesOf(undefined)).toEqual([...DEFAULT_RENDERER_CAPABILITIES]);
  });

  it("声明了 playerCapabilities → 原样返回(不补默认)", () => {
    expect(playerCapabilitiesOf({ playerCapabilities: ["play"] })).toEqual(["play"]);
  });
});
