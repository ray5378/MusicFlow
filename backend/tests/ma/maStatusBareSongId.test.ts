// [2026-12-12 根因] MA 把 MF 的 provider URI 落成 builtin stream 后，
// `queue.current_item.streamdetails.item_id` 是**裸 songId**（无协议前缀）。
// 旧的 mediaSongId 解算只认 provider URI / 签名 token ⇒ 恒空 ⇒ QueueController
// 的「MA 已自切」对齐判据全部失效（`[align] 无实时 songId → 不对齐`）⇒
// 每次自动切歌都重投一次，MA 刚起的流被重启（用户听到的「自动切下一首时重投」）。
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  client: null as null | { command: (name: string, args: unknown) => Promise<unknown> },
  snapshot: null as null | ((peerId: string) => unknown),
  snapCalls: 0,
}));

vi.mock("../../src/services/ma/runtime.js", () => ({
  getMaClient: () => state.client,
}));
vi.mock("../../src/services/player/index.js", () => ({
  getQueueController: () => ({
    snapshot: (peerId: string) => {
      state.snapCalls++;
      return state.snapshot!(peerId);
    },
  }),
}));

import { readMaPlayerStatus } from "../../src/services/ma/playerStatus.js";

/** players/get 返回：universal player 的 elapsed_time 不推进，组靠队列读。 */
function mkClient(queueItem: Record<string, unknown>) {
  return {
    command: async (name: string) => {
      if (name === "players/get") {
        return { state: "playing", elapsed_time: 42.5, available: true, current_media: {} };
      }
      if (name === "player_queues/get") {
        return { state: "playing", elapsed_time: 42.5, current_item: queueItem };
      }
      throw new Error("unexpected command " + name);
    },
  };
}

beforeEach(() => {
  state.snapCalls = 0;
  state.snapshot = () => ({
    currentIndex: 0,
    items: [
      { songId: "8a92bc34-3652-4fbc-932c-38837935060c", title: "当前", duration: 276 },
      { songId: "2460f6bf-c395-4408-a2c7-86b517b78ce9", title: "下一首", duration: 289 },
    ],
  });
});

describe("readMaPlayerStatus 裸 songId 解算（MA 自切对齐的前提）", () => {
  it("streamdetails.item_id 是裸 songId 且在本机队列 → mediaSongId 取它", async () => {
    state.client = mkClient({
      duration: 276,
      streamdetails: { item_id: "8a92bc34-3652-4fbc-932c-38837935060c" },
    });
    const st = await readMaPlayerStatus({ playerId: "group:bare1", resolveTarget: () => "syncgroup_x" });
    expect(st.mediaSongId).toBe("8a92bc34-3652-4fbc-932c-38837935060c");
    expect(st.duration).toBe(276);
  });

  it("裸 id 不在本机队列 → 不冒充 songId（保持空）", async () => {
    state.client = mkClient({
      duration: 276,
      streamdetails: { item_id: "not-in-mf-queue" },
    });
    const st = await readMaPlayerStatus({ playerId: "group:bare2", resolveTarget: () => "syncgroup_x" });
    expect(st.mediaSongId).toBe("");
  });

  it("provider URI 仍走原解算（不吃兜底路径）", async () => {
    state.client = mkClient({
      duration: 276,
      streamdetails: { item_id: "opensubsonic--musicflow://track/8a92bc34-3652-4fbc-932c-38837935060c" },
    });
    const st = await readMaPlayerStatus({ playerId: "group:bare3", resolveTarget: () => "syncgroup_x" });
    expect(st.mediaSongId).toBe("8a92bc34-3652-4fbc-932c-38837935060c");
  });

  it("时长兜底与 songId 对账共用一次队列快照（不多读）", async () => {
    // duration=0 触发时长兜底；item_id 是裸 songId 触发对账 ⇒ 两次需求、一次读。
    state.client = mkClient({
      duration: 0,
      streamdetails: { item_id: "8a92bc34-3652-4fbc-932c-38837935060c" },
    });
    const st = await readMaPlayerStatus({ playerId: "group:bare4", resolveTarget: () => "syncgroup_x" });
    expect(st.duration).toBe(276);
    expect(st.mediaSongId).toBe("8a92bc34-3652-4fbc-932c-38837935060c");
    expect(state.snapCalls).toBe(1);
  });
});
