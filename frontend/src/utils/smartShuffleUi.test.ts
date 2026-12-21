import { describe, it, expect } from "vitest";
import { isRetentionDecreaseConfirmError, isPluginCopyPlaylist, queueEntryKeys, serverShuffleStart } from "./smartShuffleUi";

describe("智能随机前端纯逻辑", () => {
  it("保留期调小 409 才触发二次确认", () => {
    expect(isRetentionDecreaseConfirmError({ response: { status: 409, data: { code: "RETENTION_DECREASE_CONFIRM_REQUIRED" } } })).toBe(true);
    expect(isRetentionDecreaseConfirmError({ response: { status: 409, data: { code: "OTHER" } } })).toBe(false);
    expect(isRetentionDecreaseConfirmError({ response: { status: 400 } })).toBe(false);
    expect(isRetentionDecreaseConfirmError(null)).toBe(false);
  });

  it("插件副本识别:显式标记优先,旧服务端按逻辑 id 兜底;普通歌单不算", () => {
    expect(isPluginCopyPlaylist({ id: "abc", isPluginCopy: true })).toBe(true);
    expect(isPluginCopyPlaylist({ id: "pl-kw-123" })).toBe(true);
    expect(isPluginCopyPlaylist({ id: ["pl", "daily", "roam"].join("-") })).toBe(true);
    expect(isPluginCopyPlaylist({ id: "pl-random-songs" })).toBe(true);
    expect(isPluginCopyPlaylist({ id: "pl-ordinary", pluginLogicalId: "pl-kw-1" })).toBe(true);
    expect(isPluginCopyPlaylist({ id: "pl-ordinary" })).toBe(false);
    expect(isPluginCopyPlaylist(null)).toBe(false);
  });

  it("条目 entryKey 稳定且重复曲目按条目区分", () => {
    expect(queueEntryKeys([{ songId: "s1" }, { songId: "s1" }, { songId: "s2" }])).toEqual(["q:s1#0", "q:s1#1", "q:s2#0"]);
    expect(queueEntryKeys([{ songId: "s1", entryKey: "k1" }, { songId: "s1" }])).toEqual(["k1", "q:s1#0"]);
  });

  it("服务端随机序列起播位置:整列序列头/校验非法回退 null", () => {
    expect(serverShuffleStart({ shuffleOrder: [2, 0, 1], shufflePos: 0, currentIndex: 2 }, 3)).toEqual({ order: [2, 0, 1], pos: 0, currentIndex: 2 });
    expect(serverShuffleStart({ shuffleOrder: [1, 0], shufflePos: 0 }, 2)).toEqual({ order: [1, 0], pos: 0, currentIndex: 1 });
    expect(serverShuffleStart({}, 3)).toBeNull();
    expect(serverShuffleStart({ shuffleOrder: [0, 0, 1] }, 3)).toBeNull();
    expect(serverShuffleStart({ shuffleOrder: [0, 1] }, 3)).toBeNull();
  });
});
