// ==================== MA 组静音 provider ====================
//
// 覆盖 2026-12-10 用户反馈的两点：
//   ① 组静音要对**每个在线成员**独立生效（逐成员 `players/cmd/volume_mute`；
//      240 实测 `players/cmd/group_volume_mute` 对 MF 注册的 sync group 是空操作 ——
//      成员 `mute_control=NONE` 被跳过，命令 OK 但设备不静音）；
//   ② 组静音状态要能**回显**（MA 的 syncgroup 自身 volume_muted 恒 null，必须由
//      在线成员派生 —— 旧 getGroupStatus 恒回 false 就是不回显的根因）。
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  client: null as any,
  members: [] as Array<{ memberId: string; kind: "airplay" | "sendspin"; deviceId: string; maPlayerId: string; available: boolean }>,
}));

vi.mock("../../src/services/ma/runtime.js", () => ({
  getMaClient: () => state.client,
}));

vi.mock("../../src/services/ma/groups.js", () => ({
  resolveMaGroupMembers: () => state.members,
  getMaGroupPlayerId: () => "syncgroup_x",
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
  });

  it("逐在线成员单发 volume_mute(不依赖 MA 组命令)", async () => {
    const players: Record<string, any> = {
      up1: { player_id: "up1", available: true, volume_muted: false },
      up2: { player_id: "up2", available: true, volume_muted: false },
    };
    state.client = makeClient(players);
    state.members = [member("airplay", "a", "up1"), member("sendspin", "b", "up2")];

    const res = await setMaGroupMuted("g1", true);
    expect(res).toEqual({ ok: 2, total: 2 });
    const cmds = state.client.calls.filter((c: any) => c.cmd === "players/cmd/volume_mute");
    expect(cmds.map((c: any) => c.args.player_id).sort()).toEqual(["up1", "up2"]);
    // 240 实测：组命令对 MF 注册的 sync group 是空操作，必须不再使用。
    expect(state.client.calls.filter((c: any) => c.cmd === "players/cmd/group_volume_mute")).toHaveLength(0);
  });

  it("取消静音同样逐成员下发", async () => {
    const players: Record<string, any> = {
      up1: { player_id: "up1", available: true, volume_muted: true },
      up2: { player_id: "up2", available: true, volume_muted: true },
    };
    state.client = makeClient(players);
    state.members = [member("airplay", "a", "up1"), member("airplay", "b", "up2")];

    expect(await setMaGroupMuted("g1", false)).toEqual({ ok: 2, total: 2 });
    expect(players.up1.volume_muted).toBe(false);
    expect(players.up2.volume_muted).toBe(false);
  });

  it("离线成员不参与下发与统计", async () => {
    const players: Record<string, any> = {
      up1: { player_id: "up1", available: true, volume_muted: false },
      up2: { player_id: "up2", available: false, volume_muted: false },
    };
    state.client = makeClient(players);
    state.members = [member("airplay", "a", "up1"), member("airplay", "b", "up2", false)];

    expect(await setMaGroupMuted("g1", true)).toEqual({ ok: 1, total: 1 });
    expect(players.up2.volume_muted, "离线成员不得被下发").toBe(false);
  });

  it("回读确认:不支持 mute 的成员不计入 ok(命令 200 不等于已静音)", async () => {
    const players: Record<string, any> = {
      up1: { player_id: "up1", available: true, volume_muted: false },
      up2: { player_id: "up2", available: true, volume_muted: false, muteCapable: false },
    };
    state.client = makeClient(players);
    state.members = [member("airplay", "a", "up1"), member("airplay", "b", "up2")];

    expect(await setMaGroupMuted("g1", true)).toEqual({ ok: 1, total: 2 });
  });

  it("状态传播有延迟时重试确认(命令 OK 后首次读仍是旧值)", async () => {
    const players: Record<string, any> = {
      up1: { player_id: "up1", available: true, volume_muted: false },
    };
    const client = makeClient(players);
    let reads = 0;
    const orig = client.command.bind(client);
    client.command = async (cmd: string, args: any = {}) => {
      if (cmd === "players/get") {
        reads += 1;
        // 前两次回读仍报旧值（MA provider→controller 传播延迟），第三次才翻转。
        if (reads <= 2) return { player_id: "up1", available: true, volume_muted: false };
      }
      return orig(cmd, args);
    };
    state.client = client;
    state.members = [member("airplay", "a", "up1")];

    expect(await setMaGroupMuted("g1", true)).toEqual({ ok: 1, total: 1 });
  });

  it("全员命令抛错 → ok 0(路由按 502),不冒充成功", async () => {
    const client = makeClient({});
    client.command = async () => { throw new Error("ma down"); };
    state.client = client;
    state.members = [member("airplay", "a", "up1"), member("airplay", "b", "up2")];
    expect(await setMaGroupMuted("g1", true)).toEqual({ ok: 0, total: 2 });
  });

  it("MA 未连接 → null(调用方按失败处理,不冒充成功)", async () => {
    state.client = null;
    state.members = [member("airplay", "a", "up1")];
    expect(await setMaGroupMuted("g1", true)).toBeNull();
  });

  it("无在线成员 → {ok:0,total:0}(路由按 400 处理)", async () => {
    state.client = makeClient({});
    state.members = [member("airplay", "a", "up1", false)];
    expect(await setMaGroupMuted("g1", true)).toEqual({ ok: 0, total: 0 });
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
