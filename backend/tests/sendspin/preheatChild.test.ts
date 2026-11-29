// ==================== 子进程预热:数据面隔离(2026-11-29) ====================
//
// 240 实证:曲末预热 resolve 在泵/出流同一子进程里跑了 10.5s,
// bridge-servo 250ms 定时器同步缺失 10.58s ⇒ 设备侧缓冲抽干 ⇒ 可闻静音。
// 因此锁死新契约:**音频子进程内永不执行预热 resolve**;
// 预热失败/跳过只等于回到「起播时再解析」的旧行为,绝不许影响播放主链路。
import { describe, it, expect, beforeEach, vi } from "vitest";

const H = vi.hoisted(() => ({
  hasPump: true,
  calls: [] as string[],
}));

vi.mock("../../src/services/sendspin/streamEngine.js", () => ({
  hasActivePump: () => H.hasPump,
}));
vi.mock("../../src/services/source/resolveAudio.js", () => ({
  resolvePlayableRow: async (songId: string) => {
    H.calls.push(songId);
    return { row: { id: "row-1" }, reason: "ensure-ok" };
  },
}));

import {
  warmSongInChild,
  resetPreheatChildStateForTest,
} from "../../src/services/sendspin/preheatChild.js";

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

beforeEach(() => {
  resetPreheatChildStateForTest();
  H.hasPump = true;
  H.calls.length = 0;
});

describe("warmSongInChild(数据面隔离)", () => {
  it("有活跃泵 → 不解析(避免冻结 250ms 出流定时器)", async () => {
    warmSongInChild("song-a");
    await flush();
    expect(H.calls).toHaveLength(0);
  });

  it("本进程没有在用 sendspin 的组 → 同样静默不解析", async () => {
    H.hasPump = false;
    warmSongInChild("song-a");
    await flush();
    expect(H.calls).toHaveLength(0);
  });

  it("空 id / 非字符串 → 静默返回", async () => {
    warmSongInChild("");
    warmSongInChild("   ");
    warmSongInChild(undefined as unknown as string);
    await flush();
    expect(H.calls).toHaveLength(0);
  });

  it("永不抛(预热跳过不得冒到调用方)", () => {
    expect(() => warmSongInChild("song-a")).not.toThrow();
  });

  it("重复触发 / reset 后重触发都无副作用", async () => {
    warmSongInChild("song-a");
    warmSongInChild("song-a");
    resetPreheatChildStateForTest();
    warmSongInChild("song-a");
    await flush();
    expect(H.calls).toHaveLength(0);
  });
});
