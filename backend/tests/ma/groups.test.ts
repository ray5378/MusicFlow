// ==================== MA 群组同步:leader 选择 / 建组 / 成员差量 / 删组 ====================
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({
  client: null as unknown as { command: ReturnType<typeof vi.fn> } | null,
  sync: null as unknown as { currentDevices: unknown[] } | null,
}));

const store = vi.hoisted(() => new Map<string, string>());
const writes = vi.hoisted(() => ({ count: 0 }));

const groups = vi.hoisted(() => {
  const map = new Map<string, unknown>();
  const manager = {
    get: (id: string) => map.get(id),
    list: () => Array.from(map.values()),
    on: () => manager,
    off: () => manager,
  };
  return { map, manager };
});
const manager = groups.manager;

vi.mock("../../src/services/ma/runtime.js", () => ({
  getMaClient: () => runtime.client,
  getMaDeviceSync: () => runtime.sync,
}));

vi.mock("../../src/services/settings.js", () => ({
  getSetting: (key: string, def = "") => store.get(key) ?? def,
  setSetting: (key: string, value: string) => {
    writes.count += 1;
    store.set(key, value);
  },
}));

vi.mock("../../src/services/group/index.js", () => ({
  getGroupManager: () => manager,
  splitMemberId: (member: string) => {
    const idx = member.indexOf(":");
    if (idx <= 0) return { kind: "dlna", id: member };
    return { kind: member.slice(0, idx), id: member.slice(idx + 1) };
  },
}));

import {
  ensureMaGroupPlayer,
  removeMaGroupPlayer,
  resolveMaGroupMembers,
  selectMaGroupLeader,
} from "../../src/services/ma/groups.js";
import { MaApiError } from "../../src/services/ma/client.js";

const devices = [
  { kind: "sendspin", deviceId: "s1", name: "厨房", available: true, maPlayerId: "up-s", protocolId: "spb_s1" },
  { kind: "airplay", deviceId: "AA", name: "客厅", available: true, maPlayerId: "up-a", protocolId: "apaa" },
];

function fakeClient(handler: (name: string, args: Record<string, unknown>) => unknown) {
  return { command: vi.fn(async (name: string, args: Record<string, unknown>) => handler(name, args)) };
}

beforeEach(() => {
  store.clear();
  writes.count = 0;
  groups.map.clear();
  groups.map.set("g1", {
    id: "g1",
    name: "全屋",
    memberIds: ["sendspin:s1", "airplay:AA", "dlna:d1"],
    volume: 20,
  });
  runtime.sync = { currentDevices: devices };
});

afterEach(() => {
  runtime.client = null;
  runtime.sync = null;
});

describe("组 leader / 成员映射", () => {
  it("混合组按 Sendspin → AirPlay 选在线 leader，DLNA 成员被忽略", () => {
    const members = resolveMaGroupMembers("g1", devices as never);
    expect(members.map((m) => `${m.kind}:${m.deviceId}`)).toEqual(["sendspin:s1", "airplay:AA"]);
    expect(selectMaGroupLeader("g1", devices as never)).toMatchObject({
      kind: "sendspin",
      maPlayerId: "up-s",
    });
  });

  it("Sendspin 离线时回落到 AirPlay", () => {
    const offline = devices.map((d) => (d.kind === "sendspin" ? { ...d, available: false } : d));
    expect(selectMaGroupLeader("g1", offline as never)).toMatchObject({
      kind: "airplay",
      maPlayerId: "up-a",
    });
  });
});

describe("ensureMaGroupPlayer", () => {
  it("首次：create_group_player + 组音量，并持久映射", async () => {
    runtime.client = fakeClient((name) => {
      if (name === "players/create_group_player") return { player_id: "sync_9" };
      return undefined;
    });

    const id = await ensureMaGroupPlayer("g1");
    expect(id).toBe("sync_9");

    const create = runtime.client!.command.mock.calls.find(([n]) => n === "players/create_group_player");
    expect(create?.[1]).toMatchObject({
      provider: "sync_group",
      name: "全屋",
      members: ["up-s", "up-a"],
    });
    const volume = runtime.client!.command.mock.calls.find(([n]) => n === "players/cmd/group_volume");
    expect(volume?.[1]).toMatchObject({ player_id: "sync_9", volume_level: 20 });
    expect(JSON.parse(store.get("ma.group.g1")!)).toMatchObject({
      playerId: "sync_9",
      members: ["up-s", "up-a"],
      volume: 20,
    });
  });

  it("已存在：只发差异命令（新增成员 + 改名 + 组音量）", async () => {
    store.set(
      "ma.group.g1",
      JSON.stringify({ playerId: "sync_9", name: "旧名", members: ["up-s"], volume: 10 }),
    );
    // 映射里的组必须在 MA 里真实存在（players/get 能取到），才会走「差异对账」分支。
    runtime.client = fakeClient((name) =>
      name === "players/get" ? { player_id: "sync_9" } : undefined,
    );

    await ensureMaGroupPlayer("g1");

    const names = runtime.client!.command.mock.calls.map(([n]) => n);
    expect(names).toContain("config/players/save");
    expect(names).not.toContain("players/create_group_player");
    const setMembers = runtime.client!.command.mock.calls.find(([n]) => n === "players/cmd/set_members");
    expect(setMembers?.[1]).toMatchObject({
      target_player: "sync_9",
      player_ids_to_add: ["up-a"],
      player_ids_to_remove: [],
    });
    const volume = runtime.client!.command.mock.calls.find(([n]) => n === "players/cmd/group_volume");
    expect(volume?.[1]).toMatchObject({ player_id: "sync_9", volume_level: 20 });
  });

  it("映射指向的 MA 组已不存在（MA 重建/配置丢失）：丢弃旧映射并重建", async () => {
    // 240 真机事故：MA 容器重建后 sync_group 消失、universal id 全部重生成，
    // 但 settings 里仍留着旧 playerId（syncgroup_kxcv4pbp）与旧成员 id。
    store.set(
      "ma.group.g1",
      JSON.stringify({
        playerId: "syncgroup_kxcv4pbp",
        name: "全屋",
        members: ["up-old1", "up-old2"],
        volume: 20,
      }),
    );
    runtime.client = fakeClient((name) => {
      if (name === "players/get") throw new MaApiError(1, "Player syncgroup_kxcv4pbp is not available");
      if (name === "players/create_group_player") return { player_id: "sync_new" };
      return undefined;
    });

    const id = await ensureMaGroupPlayer("g1");
    expect(id).toBe("sync_new");

    const names = runtime.client!.command.mock.calls.map(([n]) => n);
    // 关键：绝不拿失效的旧 id 发 set_members（否则 MA 会永久拒绝、组播起不来）。
    expect(names).not.toContain("players/cmd/set_members");
    const create = runtime.client!.command.mock.calls.find(([n]) => n === "players/create_group_player");
    expect(create?.[1]).toMatchObject({ members: ["up-s", "up-a"] });
    // 旧失效映射被覆盖成新组。
    expect(JSON.parse(store.get("ma.group.g1")!).playerId).toBe("sync_new");
  });

  it("无 MA 可识别成员时抛错，不发建组命令", async () => {
    groups.map.set("g2", { id: "g2", name: "DLNA 组", memberIds: ["dlna:d1"], volume: 20 });
    runtime.client = fakeClient(() => undefined);
    await expect(ensureMaGroupPlayer("g2")).rejects.toThrow(/没有 MA 可识别/);
    expect(runtime.client!.command).not.toHaveBeenCalled();
  });

  it("并发调用同一组 ⇒ 单飞合并(建组命令只发一次)", async () => {
    runtime.client = fakeClient((name) =>
      name === "players/create_group_player"
        ? new Promise((resolve) => setTimeout(() => resolve({ player_id: "sync_1" }), 30))
        : undefined,
    );
    const [a, b] = await Promise.all([ensureMaGroupPlayer("g1"), ensureMaGroupPlayer("g1")]);
    expect(a).toBe("sync_1");
    expect(b).toBe("sync_1");
    expect(
      runtime.client!.command.mock.calls.filter(([n]) => n === "players/create_group_player"),
    ).toHaveLength(1);
  });

  it("成员/名称/音量/映射都没变 ⇒ 不再重复写 settings", async () => {
    store.set(
      "ma.group.g1",
      JSON.stringify({
        playerId: "sync_9",
        name: "全屋",
        members: ["up-s", "up-a"],
        pairs: [
          { memberId: "sendspin:s1", maPlayerId: "up-s" },
          { memberId: "airplay:AA", maPlayerId: "up-a" },
        ],
        volume: 20,
      }),
    );
    runtime.client = fakeClient((name) => {
      if (name === "players/get") return { player_id: "sync_9", group_members: ["up-s", "up-a"] };
      return undefined;
    });

    await ensureMaGroupPlayer("g1");
    expect(writes.count).toBe(0);

    await ensureMaGroupPlayer("g1");
    expect(writes.count).toBe(0);
  });
});

describe("removeMaGroupPlayer", () => {
  it("删除 MA 组并清理映射", async () => {
    store.set("ma.group.g1", JSON.stringify({ playerId: "sync_9", name: "全屋", members: [], volume: 20 }));
    runtime.client = fakeClient(() => undefined);

    await removeMaGroupPlayer("g1");

    expect(runtime.client!.command).toHaveBeenCalledWith("players/remove_group_player", {
      player_id: "sync_9",
    });
    expect(store.get("ma.group.g1")).toBe("");
  });
});
