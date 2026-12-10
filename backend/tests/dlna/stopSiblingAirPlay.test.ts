// ==================== DLNA Stop 的同设备 AirPlay 互斥保护（L3-b-2 补漏）====================
//
// 背景：Linkplay/HiVi 类设备的 DLNA Stop 会**连带停掉同一台设备正在输出的 AirPlay**
// （2026-10-22 真机：流转到 HiVi 后源端 reset → DLNA Stop ⇒ AirPlay 刚出声就静音，
// 服务端进度继续走，用户观感「有进度无声」）。
//
// native 会话表随 L3-b-2 删除后，判据换成 MA 的 player 归属
// （ma/airplayPeerStatus.ts::hasActiveMaAirPlayOnSameDevice）。本文件钉住三条契约：
//   1) 判定命中 ⇒ **绝不下发设备 Stop**，只做本地收尾（写 STOPPED）；
//   2) 判定未命中 ⇒ 照常下发 SOAP Stop；
//   3) 判定自身抛错 ⇒ 按旧口径照常停设备（不能因探测坏了就停不下来）。
//
// MUST be the first import: DATA_DIR 必须在后端打开 SQLite 之前重定向。
import "../plugins/_env.js";

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initDatabase } from "../../src/db/index.js";

const H = vi.hoisted(() => ({
  sibling: vi.fn(),
  transport: [] as Array<{ id: string; state: string }>,
}));

const FETCH = vi.hoisted(() => ({ calls: [] as Array<{ url: string; action: string }> }));

vi.mock("../../src/services/ma/config.js", async (orig) => ({
  ...(await orig<typeof import("../../src/services/ma/config.js")>()),
  isMaBackend: () => true,
}));

// control.ts 只从这里取 hasActiveMaAirPlayOnSameDevice —— 桩掉即可，
// 该函数的判定逻辑由 tests/ma/airplayPeerStatus.test.ts 单独钉死。
vi.mock("../../src/services/ma/airplayPeerStatus.js", () => ({
  hasActiveMaAirPlayOnSameDevice: (...a: any[]) => H.sibling(...a),
  readMaAirPlayPeerStatus: async () => {
    throw new Error("not used in this file");
  },
}));

// MA 语义 provider：stopDevice 路径不经过它们，但模块加载要求可解析。
vi.mock("../../src/services/ma/player.js", async (orig) => ({
  ...(await orig<typeof import("../../src/services/ma/player.js")>()),
  resolvePlayerId: async (kind: string, id: string) => `${kind}:${id}`,
}));
vi.mock("../../src/services/ma/playerStatus.js", async (orig) => ({
  ...(await orig<typeof import("../../src/services/ma/playerStatus.js")>()),
  readMaPlayerStatus: async () => {
    throw new Error("not used in this file");
  },
}));
vi.mock("../../src/services/ma/playerVolume.js", async (orig) => ({
  ...(await orig<typeof import("../../src/services/ma/playerVolume.js")>()),
  readMaPlayerVolume: async () => null,
  setMaPlayerMute: async () => true,
  setMaPlayerVolume: async () => true,
  peekMaPlayerVolume: () => null,
}));

vi.mock("../../src/services/dlnaEventing.js", () => ({
  setTrackChangedHandler: () => {},
  getEventManager: () => ({
    setVolume: () => {},
    setMuted: () => {},
    setTransportState: (id: string, state: string) => H.transport.push({ id, state }),
    setPosition: () => {},
    emit: () => {},
    emitDeviceListChanged: () => {},
    isSubscribed: () => false,
    subscribe: async () => {},
    getEventState: () => undefined,
  }),
}));

// 探测路径在本文件里必须闭嘴：设备缓存由测试直接构造，SSDP 一律空。
vi.mock("../../src/services/dlna/discovery.js", () => ({
  discoverDlnaDevices: async () => [],
  fetchDeviceAtLocation: async () => null,
  lastScanWasErrored: () => false,
  onSsdpEvent: () => () => {},
  clearAliveEmit: () => {},
}));

import { cachedDevices } from "../../src/services/deviceRegistry/index.js";
import { stopDevice } from "../../src/services/dlna/control.js";

const DEV = "FF310013-FE1E-8BA1-7B61-561AFF310013";
const AV_URL = "http://192.168.10.30:49152/AVTransport/ctrl";

beforeAll(() => {
  initDatabase();
});

beforeEach(() => {
  H.sibling.mockReset().mockResolvedValue(false);
  H.transport = [];
  FETCH.calls = [];
  vi.stubGlobal("fetch", async (url: any, init: any) => {
    const action = String(init?.headers?.SOAPAction ?? "");
    FETCH.calls.push({ url: String(url), action });
    return new Response('<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body/></s:Envelope>', {
      status: 200,
      headers: { "Content-Type": "text/xml" },
    });
  });
  // 设备缓存里放一台「有 SOAP 控制地址」的 DLNA 设备（= 真能下发 Stop 的场景）
  const idx = cachedDevices.findIndex((d) => d.id === DEV);
  const dev = {
    id: DEV,
    name: "HiVi H5MKII",
    location: "",
    avTransportUrl: AV_URL,
    lastSeen: Date.now(),
    available: true,
  };
  if (idx >= 0) cachedDevices[idx] = dev;
  else cachedDevices.push(dev);
});

describe("stopDevice:同设备 AirPlay 互斥保护", () => {
  it("★ 判定命中（同设备 AirPlay 在播）→ 不下发 SOAP Stop，只写本地 STOPPED", async () => {
    H.sibling.mockResolvedValue(true);
    await stopDevice(DEV);
    expect(H.sibling).toHaveBeenCalledWith(DEV);
    expect(FETCH.calls).toEqual([]);
    expect(H.transport).toEqual([{ id: DEV, state: "STOPPED" }]);
  });

  it("判定未命中 → 照常下发 SOAP Stop（SOAPAction 含 #Stop）", async () => {
    H.sibling.mockResolvedValue(false);
    await stopDevice(DEV);
    expect(FETCH.calls).toHaveLength(1);
    expect(FETCH.calls[0].url).toBe(AV_URL);
    expect(FETCH.calls[0].action).toContain("#Stop");
    expect(H.transport).toEqual([{ id: DEV, state: "STOPPED" }]);
  });

  it("★ 判定自身抛错 → 按旧口径照常停设备（绝不因探测失败而停不下来）", async () => {
    H.sibling.mockRejectedValue(new Error("MA 探测炸了"));
    await stopDevice(DEV);
    expect(FETCH.calls).toHaveLength(1);
    expect(FETCH.calls[0].action).toContain("#Stop");
  });
});
