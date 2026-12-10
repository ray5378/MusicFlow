// ==================== MA 组静音 provider ====================
//
// 覆盖 2026-12-10 用户反馈的两点：
//   ① 组静音要对**每个在线成员**独立生效（接 MA `players/cmd/group_volume_mute`
//      → MA 内部 `_mute_group_members` 逐成员 mute + MUTE_LOCK）；
//   ② 组静音状态要能**回显**（MA 的 syncgroup 自身 volume_muted 恒 null，必须由
//      在线成员派生 —— 旧 getGroupStatus 恒回 false 就是不回显的根因）。
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  client: null as any,
  members: [] as Array<{ memberId: string; kind: "airplay" | "sendspin"; deviceId: string; maPlayerId: string; available: boolean }>,
  groupPlayerId: null as string | null,
}));

vi.mock("../../src/services/ma/runtime.js", () => ({
  getMaClient: () => state.client,
}));

vi.mock("../../src/services/ma/groups.js", () => ({
  resolveMaGroupMembers: () => state.members,
  getMaGroupPlayerId: () => state.groupPlayerId,
}));

import { readMaGroupMuted, setMaGroupMuted } from "../../src/services/ma/groupMute.js";

function makeClient(players: Record<string, any>) {
  const calls: Array<{ cmd: string; args: any }> = [];
  const client = {
    calls,
    players,
    async command(cmd: string, args: any = {}) {
      calls.push({ cmd, args });
      if (cmd === "players/get") {
        const p = players[args.player_id];
        return p ?? { player_id: args.player_id, available: true, volume_muted: false };
      }
      if (cmd === "players/cmd/group_volume_mute") {
        const g = players[args.player_id];
        for (const k of g?.group_members ?? []) {
          if (players[k]) players[k].volume_muted = args.muted;
        }
        return null;
      }
      if (cmd === "players/cmd/volume_mute") {
        const p = players[args.player_id];
        if (p && p.muteCapable === false) return null; // 模拟 MA 静默跳过不支持 mute 的成员
        if (p) p.volume_muted = args.muted;
        return null;
      }
      return null;
    },
  };
  return client;
}

function member(kind: "airplay" | "sendspin", id: string, maPlayerId: string, available = true) {
  return { memberId: `${kind}:${id}`, kind, deviceId: id, maPlayerId, available };
}

describe("setMaGroupMuted", () => {
  beforeEach(() => {
    state.client = null;
    state.members = [];
    state.groupPlayerId = null;
  });

  it("有 MA 组映射:只发一次 group_volume_mute(覆盖组内全部在线成员)", async () => {
    const players: Record<string, any> = {
      syncgroup_x: { player_id: "syncgroup_x", available: true, volume_muted: null, group_members: ["up1", "up2"] },
      up1: { player_id: "up1", available: true, volume_muted: false },
      up2: { player_id: "up2", available: true, volume_muted: false },
    };
    state.client = makeClient(players);
    state.groupPlayerId = "syncgroup_x";
    state.members = [member("airplay", "a", "up1"), member("sendspin", "b", "up2")];

    const res = await setMaGroupMuted("g1", true);
    expect(res).toEqual({ ok: 2, total: 2 });
    const groupCalls = state.client.calls.filter((c: any) => c.cmd === "players/cmd/group_volume_mute");
    const singleCalls = state.client.calls.filter((c: any) => c.cmd === "players/cmd/volume_mute");
    expect(groupCalls, "组命令必须发给 MA 组 id").toHaveLength(1);
    expect(groupCalls[0].args).toEqual({ player_id: "syncgroup_x", muted: true });
    expect(singleCalls, "组已覆盖的成员不得再逐台重发").toHaveLength(0);
  });

  it("成员不在 MA 组里(MF 刚加人/MA 未重建):补单机 volume_mute", async () => {
    const players: Record<string, any> = {
      syncgroup_x: { player_id: "syncgroup_x", available: true, volume_muted: null, group_members: ["up1"] },
      up1: { player_id: "up1", available: true, volume_muted: false },
      up3: { player_id: "up3", available: true, volume_muted: false },
    };
    state.client = makeClient(players);
    state.groupPlayerId = "syncgroup_x";
    state.members = [member("airplay", "a", "up1"), member("airplay", "c", "up3")];

    const res = await setMaGroupMuted("g1", true);
    expect(res).toEqual({ ok: 2, total: 2 });
    const single = state.client.calls.filter((c: any) => c.cmd === "players/cmd/volume_mute");
    expect(single.map((c: any) => c.args.player_id)).toEqual(["up3"]);
  });

  it("无 MA 组映射:全员单机下发", async () => {
    const players: Record<string, any> = {
      up1: { player_id: "up1", available: true, volume_muted: false },
      up2: { player_id: "up2", available: true, volume_muted: false },
    };
    state.client = makeClient(players);
    state.members = [member("airplay", "a", "up1"), member("airplay", "b", "up2")];

    const res = await setMaGroupMuted("g1", true);
    expect(res).toEqual({ ok: 2, total: 2 });
    expect(state.client.calls.filter((c: any) => c.cmd === "players/cmd/group_volume_mute")).toHaveLength(0);
  });

  it("回读确认:不支持 mute 的成员不计入 ok(命令 200 不等于已静音)", async () => {
    const players: Record<string, any> = {
      up1: { player_id: "up1", available: true, volume_muted: false },
      up2: { player_id: "up2", available: true, volume_muted: false, muteCapable: false },
    };
    state.client = makeClient(players);
    state.members = [member("airplay", "a", "up1"), member("airplay", "b", "up2")];

    const res = await setMaGroupMuted("g1", true);
    expect(res).toEqual({ ok: 1, total: 2 });
  });

  it("离线成员不参与下发与统计", async () => {
    const players: Record<string, any> = {
      up1: { player_id: "up1", available: true, volume_muted: false },
      up2: { player_id: "up2", available: false, volume_muted: false },
    };
    state.client = makeClient(players);
    state.members = [member("airplay", "a", "up1"), member("airplay", "b", "up2", false)];

    const res = await setMaGroupMuted("g1", true);
    expect(res).toEqual({ ok: 1, total: 1 });
    expect(players.up2.volume_muted, "离线成员不得被下发").toBe(false);
  });

  it("MA 未连接 → null(调用方按失败处理,不冒充成功)", async () => {
    state.client = null;
    state.members = [member("airplay", "a", "up1")];
    expect(await setMaGroupMuted("g1", true)).toBeNull();
  });

  it("组命令失败 → 回落全员单机(不整体报错)", async () => {
    const players: Record<string, any> = {
      syncgroup_x: { player_id: "syncgroup_x", available: true, volume_muted: null, group_members: ["up1", "up2"] },
      up1: { player_id: "up1", available: true, volume_muted: false },
      up2: { player_id: "up2", available: true, volume_muted: false },
    };
    const client = makeClient(players);
    const orig = client.command.bind(client);
    client.command = async (cmd: string, args: any = {}) => {
      if (cmd === "players/cmd/group_volume_mute") throw new Error("group gone");
      return orig(cmd, args);
    };
    state.client = client;
    state.groupPlayerId = "syncgroup_x";
    state.members = [member("airplay", "a", "up1"), member("airplay", "b", "up2")];

    const res = await setMaGroupMuted("g1", true);
    expect(res).toEqual({ ok: 2, total: 2 });
    expect(client.calls.filter((c: any) => c.cmd === "players/cmd/volume_mute")).toHaveLength(2);
  });
});

describe("readMaGroupMuted", () => {
  beforeEach(() => {
    state.client = null;
    state.members = [];
  });

  it("所有在线成员都静音才算组静音", async () => {
    const players: Record<string, any> = {
      up1: { player_id: "up1", available: true, volume_muted: true },
      up2: { player_id: "up2", available: true, volume_muted: true },
    };
    state.client = makeClient(players);
    state.members = [member("airplay", "a", "up1"), member("airplay", "b", "up2")];
    expect(await readMaGroupMuted("g1")).toBe(true);

    players.up2.volume_muted = false;
    expect(await readMaGroupMuted("g1"), "只有部分成员静音 → 不算整组静音").toBe(false);
  });

  it("无在线成员 → null(调用方回 false,不冒充)", async () => {
    state.client = makeClient({});
    state.members = [member("airplay", "a", "up1", false)];
    expect(await readMaGroupMuted("g1")).toBeNull();
  });

  it("全部读不到 → null", async () => {
    state.client = makeClient({ up1: { available: false } });
    state.members = [member("airplay", "a", "up1")];
    expect(await readMaGroupMuted("g1")).toBeNull();
  });
});
