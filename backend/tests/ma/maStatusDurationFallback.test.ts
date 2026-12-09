// P4-c 回归修复（2026-12-09）：MF→MA 裸 URL 直发，MA 把流当 radio（streamdetails.duration=null、
// current_media.duration=0）→ readMaPlayerStatus duration 恒 0 → 前端进度条无总时长。
// 契约：MA duration 缺失时用 MF 权威队列当前曲目时长兜底（单位秒）；读失败保持 0 不冒充。
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  client: null as null | { command: (name: string, args: unknown) => Promise<unknown> },
  snapshot: null as null | (() => unknown),
}));

vi.mock("../../src/services/ma/runtime.js", () => ({
  getMaClient: () => state.client,
}));
vi.mock("../../src/services/player/index.js", () => ({
  getQueueController: () => ({ snapshot: (peerId: string) => state.snapshot!(peerId) }),
}));

import { readMaPlayerStatus } from "../../src/services/ma/playerStatus.js";

beforeEach(() => {
  state.client = {
    command: async (name: string) => {
      if (name === "players/get") {
        return { state: "playing", elapsed_time: 42.5, available: true, current_media: { duration: 0, uri: "builtin://track/http://mf/rest/airplay/stream/x" } };
      }
      if (name === "player_queues/get") {
        return {
          state: "playing",
          elapsed_time: 42.5,
          current_item: { duration: 0, streamdetails: { duration: null, item_id: "http://mf/rest/airplay/stream/x" } },
        };
      }
      throw new Error("unexpected command " + name);
    },
  };
  state.snapshot = (peerId: string) => ({
    currentIndex: 0,
    items: [{ songId: "s1", title: "t", duration: 243 }],
  });
});

describe("readMaPlayerStatus MA duration=0 时用 MF 队列兜底", () => {
  it("MA 裸流 duration=0 → 回退队列当前曲目时长（秒）", async () => {
    const st = await readMaPlayerStatus({ playerId: "group:g1", resolveTarget: () => "syncgroup_x" });
    expect(st.duration).toBe(243);
    expect(st.position).toBeCloseTo(42.5, 5);
    expect(st.playbackState).toBe("PLAYING");
  });

  it("MA queue current_item.duration 有值 → 直接采用，不查 MF 队列", async () => {
    let snapshotCalls = 0;
    state.client = {
      command: async (name: string) => {
        if (name === "players/get") return { state: "playing", elapsed_time: 1, current_media: { duration: 0 } };
        if (name === "player_queues/get") {
          return { state: "playing", elapsed_time: 1, current_item: { duration: 200, streamdetails: {} } };
        }
        throw new Error("unexpected command " + name);
      },
    };
    state.snapshot = () => { snapshotCalls++; return { currentIndex: 0, items: [{ duration: 999 }] }; };
    const st = await readMaPlayerStatus({ playerId: "group:g1", resolveTarget: () => "syncgroup_x" });
    expect(st.duration).toBe(200);
    expect(snapshotCalls).toBe(0);
  });

  it("MF 队列读失败/缺时长 → 保持 0 不冒充", async () => {
    state.snapshot = () => { throw new Error("boom"); };
    const st = await readMaPlayerStatus({ playerId: "group:g1", resolveTarget: () => "syncgroup_x" });
    expect(st.duration).toBe(0);
  });

  it("队列当前项无 duration 或 ≤0 → 保持 0", async () => {
    state.snapshot = () => ({ currentIndex: 0, items: [{ songId: "s1", duration: 0 }] });
    const st = await readMaPlayerStatus({ playerId: "group:g1", resolveTarget: () => "syncgroup_x" });
    expect(st.duration).toBe(0);
  });
});
