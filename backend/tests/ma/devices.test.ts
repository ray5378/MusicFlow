// ==================== MA 设备发现:映射 + 同步触发 ====================
//
// 纯内存:用假客户端返回 players/all，断言旧栈 id 归一、专用组过滤、allowlist、
// 事件去抖与「结果不变不重复下发」。
import { afterEach, describe, expect, it } from "vitest";
import type { MaApiClient, MaEvent } from "../../src/services/ma/client.js";
import { normalizeMaConfig } from "../../src/services/ma/config.js";
import {
  canonicalDeviceId,
  listDiscoveredDevices,
  MaDeviceSync,
  protocolKindOf,
  type MaDiscoveredDevice,
} from "../../src/services/ma/devices.js";

function fakeClient(players: () => unknown) {
  let handler: ((event: MaEvent) => void | Promise<void>) | null = null;
  const client = {
    connect: async () => {},
    command: async (name: string) => {
      expect(name).toBe("players/all");
      return players();
    },
    onEvent: (h: ((event: MaEvent) => void | Promise<void>) | null) => {
      handler = h;
    },
  } as unknown as MaApiClient;
  return {
    client,
    emit: (event: MaEvent) => handler?.(event),
  };
}

function sinks() {
  const calls = { airplay: [] as MaDiscoveredDevice[][], dlna: [] as MaDiscoveredDevice[][], sendspin: [] as MaDiscoveredDevice[][] };
  return {
    calls,
    sinks: {
      airplay: (list: MaDiscoveredDevice[]) => calls.airplay.push(list),
      dlna: (list: MaDiscoveredDevice[]) => calls.dlna.push(list),
      sendspin: (list: MaDiscoveredDevice[]) => calls.sendspin.push(list),
    },
  };
}

const active: MaDeviceSync[] = [];
afterEach(() => {
  for (const sync of active.splice(0)) sync.stop();
});

describe("设备 id 归一（与旧栈设备表主键对齐）", () => {
  it("AirPlay `ap<MAC>` → 大写 MAC", () => {
    expect(canonicalDeviceId("ap00226cffa0c0", "airplay")).toBe("00226CFFA0C0");
    expect(canonicalDeviceId("00226cffa0c0", "airplay")).toBe("00226CFFA0C0");
  });

  it("DLNA 去掉 `uuid:`；Sendspin 保持原样", () => {
    expect(canonicalDeviceId("uuid:abc-123", "dlna")).toBe("abc-123");
    expect(canonicalDeviceId("abc-123", "dlna")).toBe("abc-123");
    expect(canonicalDeviceId("spb_xyz", "sendspin")).toBe("spb_xyz");
  });

  it("协议域名识别", () => {
    expect(protocolKindOf("airplay")).toBe("airplay");
    expect(protocolKindOf("dlna")).toBe("dlna");
    expect(protocolKindOf("sendspin")).toBe("sendspin");
    expect(protocolKindOf("universal_group")).toBe("group");
    expect(protocolKindOf("something")).toBe("unknown");
  });
});

describe("players/all 映射", () => {
  const players = [
    {
      player_id: "up-airplay",
      display_name: "客厅",
      available: true,
      output_protocols: [
        { output_protocol_id: "ap00226cffa0c0", protocol_domain: "airplay", available: true },
      ],
    },
    {
      player_id: "up-dlna",
      display_name: "书房",
      available: true,
      output_protocols: [
        { output_protocol_id: "uuid:hivi-1", protocol_domain: "dlna", available: false },
      ],
    },
    {
      player_id: "up-sendspin",
      display_name: "厨房",
      output_protocols: [
        { output_protocol_id: "spb_kitchen", protocol_domain: "sendspin" },
      ],
    },
    {
      player_id: "group-1",
      type: "group",
      display_name: "全屋",
      output_protocols: [],
    },
  ];

  it("按 output_protocols 拆设备、跳过组、可用性取交集", () => {
    const devices = listDiscoveredDevices(players);
    expect(devices.map((d) => `${d.kind}:${d.deviceId}`)).toEqual([
      "airplay:00226CFFA0C0",
      "dlna:hivi-1",
      "sendspin:spb_kitchen",
    ]);
    expect(devices.find((d) => d.kind === "airplay")?.maPlayerId).toBe("up-airplay");
    expect(devices.find((d) => d.kind === "dlna")?.available).toBe(false);
    expect(devices.find((d) => d.kind === "sendspin")?.available).toBe(true);
  });

  it("allowlist 匹配 MA player / 协议 id / 归一 id（大小写宽容）", () => {
    expect(listDiscoveredDevices(players, ["up-airplay"]).map((d) => d.kind)).toEqual(["airplay"]);
    expect(listDiscoveredDevices(players, ["00226cffa0c0"]).map((d) => d.kind)).toEqual(["airplay"]);
    expect(listDiscoveredDevices(players, ["uuid:hivi-1"]).map((d) => d.kind)).toEqual(["dlna"]);
  });

  it("无 output_protocols 的旧版 MA 按 provider 兜底", () => {
    const devices = listDiscoveredDevices([
      { player_id: "legacy-dlna", display_name: "旧设备", provider: "dlna" },
    ]);
    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({ kind: "dlna", deviceId: "legacy-dlna", protocolId: "" });
  });
});

describe("MaDeviceSync", () => {
  it("全量同步：结果不变不重复下发；事件触发重新对账", async () => {
    let players: unknown[] = [
      {
        player_id: "up1",
        display_name: "客厅",
        output_protocols: [
          { output_protocol_id: "apAABBCCDDEEFF", protocol_domain: "airplay" },
        ],
      },
    ];
    const fake = fakeClient(() => ({ players }));
    const { calls, sinks: sink } = sinks();
    const cfg = normalizeMaConfig({ baseUrl: "http://127.0.0.1:8095", token: "t" });
    const sync = new MaDeviceSync(fake.client, cfg, sink);
    active.push(sync);

    await sync.start();
    expect(calls.airplay).toHaveLength(1);
    expect(calls.airplay[0]![0]).toMatchObject({ deviceId: "AABBCCDDEEFF", maPlayerId: "up1" });
    // 全量对账：首轮没有 DLNA/Sendspin 也会下发空列表（设备表据此清理残留）。
    expect(calls.dlna).toEqual([[]]);
    expect(calls.sendspin).toEqual([[]]);

    // 同样的 players/all 结果 → 不重复下发（player_updated 很频繁）。
    await sync.syncNow();
    expect(calls.airplay).toHaveLength(1);

    // 新增一台 DLNA → player_added 事件去抖后重新拉全量。
    players = [
      ...players,
      {
        player_id: "up2",
        display_name: "书房",
        output_protocols: [
          { output_protocol_id: "uuid:study", protocol_domain: "dlna" },
        ],
      },
    ];
    fake.emit({ event: "player_added", object_id: "up2" });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(calls.dlna).toHaveLength(2);
    expect(calls.dlna.at(-1)![0]).toMatchObject({ deviceId: "study", maPlayerId: "up2" });

    // 设备全部消失 → sink 收到空列表（由各设备表负责置离线）。
    players = [];
    await sync.syncNow();
    expect(calls.airplay.at(-1)).toEqual([]);
    expect(calls.dlna.at(-1)).toEqual([]);
  });

  it("observe 模式连接失败不抛出，交给重连/周期同步兜底", async () => {
    const fake = fakeClient(() => ({ players: [] }));
    const client = fake.client as unknown as { connect: () => Promise<void> };
    client.connect = async () => {
      throw new Error("MA down");
    };
    const { sinks: sink } = sinks();
    const cfg = normalizeMaConfig({
      baseUrl: "http://127.0.0.1:8095",
      token: "t",
      control: "observe",
    });
    const sync = new MaDeviceSync(fake.client, cfg, sink);
    active.push(sync);
    await expect(sync.start()).resolves.toBeUndefined();
  });
});
