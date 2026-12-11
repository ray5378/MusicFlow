// ==================== v5.1.6 音量回显：MA 外部变更回灌（②） ====================
//
// 设备旋钮 / MA UI / 别的客户端改音量时，MA 发 player_updated。这里断言：
//   - 按 MF peerId 反查并广播（一个 universal player 可映射多协议，全部回灌）；
//   - 连转合并成一次，避免刷爆 WS / HA 事件通道；
//   - 同值去重（写后广播 + 事件回灌天然各来一次）；
//   - 事件缺 volume/muted 字段时走统一读入口 readPeerVolume 补齐（③）。
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MaApiClient, MaEvent } from "../../src/services/ma/client.js";
import { normalizeMaConfig } from "../../src/services/ma/config.js";
import { MaDeviceSync, type MaDiscoveredDevice } from "../../src/services/ma/devices.js";

const mocks = vi.hoisted(() => ({ broadcast: vi.fn(), read: vi.fn() }));
vi.mock("../../src/services/ma/peerVolumeView.js", () => ({
  broadcastPeerVolume: mocks.broadcast,
  readPeerVolume: mocks.read,
}));

function fakeClient(players: () => unknown) {
  let handler: ((event: MaEvent) => void | Promise<void>) | null = null;
  const client = {
    connect: async () => {},
    command: async (name: string) => {
      expect(name).toBe("players/all");
      return players();
    },
    onEvent: (h: ((event: MaEvent) => void | Promise<void>) | null) => { handler = h; },
  } as unknown as MaApiClient;
  return { client, emit: (event: MaEvent) => handler?.(event) };
}

function sinks() {
  const calls = {
    airplay: [] as MaDiscoveredDevice[][],
    dlna: [] as MaDiscoveredDevice[][],
    sendspin: [] as MaDiscoveredDevice[][],
  };
  return {
    sinks: {
      airplay: (list: MaDiscoveredDevice[]) => calls.airplay.push(list),
      dlna: (list: MaDiscoveredDevice[]) => calls.dlna.push(list),
      sendspin: (list: MaDiscoveredDevice[]) => calls.sendspin.push(list),
    },
  };
}

const players = [
  {
    player_id: "up1",
    display_name: "客厅",
    available: true,
    output_protocols: [
      { output_protocol_id: "apAABBCCDDEEFF", protocol_domain: "airplay", available: true },
      { output_protocol_id: "uuid:study", protocol_domain: "dlna", available: true },
    ],
  },
];

const active: MaDeviceSync[] = [];
afterEach(() => {
  for (const sync of active.splice(0)) sync.stop();
  mocks.broadcast.mockReset();
  mocks.read.mockReset();
});

async function startSync(): Promise<(event: MaEvent) => void> {
  const fake = fakeClient(() => ({ players }));
  const sync = new MaDeviceSync(
    fake.client,
    normalizeMaConfig({ baseUrl: "http://127.0.0.1:8095", token: "t" }),
    sinks().sinks,
  );
  active.push(sync);
  await sync.start();
  mocks.broadcast.mockClear();
  return fake.emit;
}

describe("player_updated → 音量回灌", () => {
  it("一个 universal player 映射多协议 → 全部广播；连转合并只发最后一次", async () => {
    const emit = await startSync();
    emit({ event: "player_updated", data: { player_id: "up1", volume_level: 55, volume_muted: false } });
    emit({ event: "player_updated", data: { player_id: "up1", volume_level: 56, volume_muted: true } });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(mocks.broadcast).toHaveBeenCalledTimes(2);
    expect(mocks.broadcast).toHaveBeenCalledWith("airplay:AABBCCDDEEFF", { volume: 56, muted: true });
    expect(mocks.broadcast).toHaveBeenCalledWith("dlna:study", { volume: 56, muted: true });
  });

  it("同值事件去重（写后广播与事件回灌双路径不重复推）", async () => {
    const emit = await startSync();
    const event: MaEvent = {
      event: "player_updated",
      data: { player_id: "up1", volume_level: 56, volume_muted: true },
    };
    emit(event);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(mocks.broadcast).toHaveBeenCalledTimes(2);
    emit(event);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(mocks.broadcast).toHaveBeenCalledTimes(2);
  });

  it("事件缺字段时走 readPeerVolume 补齐（MA live → 本地兜底）", async () => {
    const emit = await startSync();
    mocks.read.mockResolvedValue({ volume: 71, muted: false, online: true });
    emit({ event: "player_updated", data: { player_id: "up1" } });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(mocks.read).toHaveBeenCalledWith("airplay:AABBCCDDEEFF");
    expect(mocks.read).toHaveBeenCalledWith("dlna:study");
    expect(mocks.broadcast).toHaveBeenCalledWith("airplay:AABBCCDDEEFF", { volume: 71, muted: false });
  });

  it("未知 player 静默跳过，不广播", async () => {
    const emit = await startSync();
    emit({ event: "player_updated", data: { player_id: "unknown", volume_level: 10 } });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });
});
