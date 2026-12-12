// P0-b: MA 曲末 elapsed_time 归零识别（readMaPlayerStatus）
//
// 现场（2026-12-10 240 实测 15:22:26）：MA 播完一首、准备下一首时把
// queue.elapsed_time 归零，state 仍报 playing。这个 0 会打穿 MF 三条判据
// （lastPlaying 污染 → idle_early 慢路径、pollNearEnd 失效 → 5s 轮询、
// tick 外推从 0 起算），最终多等 5 秒才切歌、落在 MA End of queue 之后
// ⇒ 桥重建 ⇒ RTP 静默 11.8s。
import { beforeEach, describe, expect, it, vi } from "vitest";

const maState = vi.hoisted(() => ({
  player: {} as Record<string, unknown>,
  queue: {} as Record<string, unknown>,
}));

vi.mock("../../src/services/ma/runtime.js", () => ({
  getMaClient: () => ({
    command: async (name: string) => {
      if (name === "players/get") return maState.player;
      if (name === "player_queues/get") return maState.queue;
      return {};
    },
  }),
}));

import { readMaPlayerStatus } from "../../src/services/ma/playerStatus.js";
import { clearSeekSettle, markSeekIssued } from "../../src/services/player/seekSettle.js";
import { PlaybackState } from "../../src/services/player/types.js";

/** 造一拍 MA 读数。duration 走 current_item.duration（>0 才不会触发 MF 队列兜底）。 */
function setRead(pos: number, dur = 265, itemId = "http://mf/rest/membuf/AAA") {
  maState.player = { state: "playing", elapsed_time: pos, available: true };
  maState.queue = {
    state: "playing",
    elapsed_time: pos,
    current_item: { item_id: itemId, duration: dur },
  };
}

async function read(playerId: string) {
  return readMaPlayerStatus({ playerId, resolveTarget: () => "syncgroup_x", isGroupPlayer: true });
}

beforeEach(() => {
  for (const p of ["group:g1", "group:g2", "group:g3", "group:g4", "group:g5", "group:g6", "group:g7", "group:g8"]) {
    clearSeekSettle(p);
  }
});

describe("MA 曲末归零识别", () => {
  it("上一拍在曲末 + 本拍归零 ⇒ 报 IDLE + position=duration", async () => {
    setRead(264.4);
    const first = await read("group:g1");
    expect(first.playbackState).toBe(PlaybackState.PLAYING);
    expect(first.position).toBe(264.4);

    setRead(0);
    const second = await read("group:g1");
    expect(second.playbackState).toBe(PlaybackState.IDLE);
    expect(second.position).toBe(265); // 不把 0 漏给下游
    expect(second.duration).toBe(265);
  });

  it("上一拍在曲中 + 归零（seek 到开头）⇒ 不判归零，仍 PLAYING pos=0", async () => {
    setRead(100);
    await read("group:g2");
    setRead(0);
    const st = await read("group:g2");
    expect(st.playbackState).toBe(PlaybackState.PLAYING);
    expect(st.position).toBe(0);
  });

  it("item 变了（MA 自己切歌）⇒ 不判归零", async () => {
    setRead(264, 265, "http://mf/rest/membuf/AAA");
    await read("group:g3");
    setRead(0, 265, "http://mf/rest/membuf/BBB");
    const st = await read("group:g3");
    expect(st.playbackState).toBe(PlaybackState.PLAYING);
    expect(st.position).toBe(0);
  });

  it("seek 冷静期内 ⇒ 不判归零（唯一防线，防拖到 0 被误切下一首）", async () => {
    setRead(264);
    await read("group:g4");
    markSeekIssued("group:g4");
    setRead(0);
    const st = await read("group:g4");
    expect(st.playbackState).toBe(PlaybackState.PLAYING);
    expect(st.position).toBe(0);
  });

  it("时长变了（换曲/兜底跳变）⇒ 不判归零", async () => {
    setRead(264, 265);
    await read("group:g5");
    setRead(0, 300);
    const st = await read("group:g5");
    expect(st.playbackState).toBe(PlaybackState.PLAYING);
    expect(st.position).toBe(0);
  });

  it("没有上一拍读数（首拍）⇒ 不判归零", async () => {
    setRead(0);
    const st = await read("group:g6");
    expect(st.playbackState).toBe(PlaybackState.PLAYING);
    expect(st.position).toBe(0);
  });
  // 2026-12-12 240 实测（全屋组《高帅富》237s，15:17:55）：
  //   pos=237 dur=237 -> 下一拍 pos=1 dur=237（时长没变、还是同一首）。
  //   MA 的 elapsed 是整秒，归零那一拍读成 1 而不是 0；旧判据 position < 1
  //   漏判 => tracker 判 track_changed => MF 重投下一首 => 听感「曲末回到开头播一下」。
  it("上一拍在曲末 + 本拍读成 1（整秒截断）=> 仍判归零", async () => {
    setRead(237, 237, "http://mf/rest/membuf/CCC");
    const first = await read("group:g7");
    expect(first.playbackState).toBe(PlaybackState.PLAYING);

    setRead(1, 237, "http://mf/rest/membuf/CCC");
    const second = await read("group:g7");
    expect(second.playbackState).toBe(PlaybackState.IDLE);
    expect(second.position).toBe(237);
    expect(second.duration).toBe(237);
  });

  it("同曲但上一拍在曲中（如拖到 5s）=> 本拍 1s 不算归零", async () => {
    setRead(5, 237, "http://mf/rest/membuf/DDD");
    await read("group:g8");
    setRead(1, 237, "http://mf/rest/membuf/DDD");
    const st = await read("group:g8");
    expect(st.playbackState).toBe(PlaybackState.PLAYING);
    expect(st.position).toBe(1);
  });

});
