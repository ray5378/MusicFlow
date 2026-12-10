// 预灌前预热：MA 对裸 URI 自己做元数据探测，探测那一刻 memBuf 有没有整曲
// 决定它记下的 name/duration 对不对。
//
// 240 实测（2026-12-10）：命中 `prefetchHit` 的队列项名字/时长全对；未命中的
// 名字全是 `[unknown] - eyJrIjoi…`，其中 c88c58b2 的时长被记成 30s（真值 194s），
// 那首**只播了 30 秒**就被 MA 切走。本组用例钉住三件事：
//   ① 未命中 → 先调 prefetchSong，并等到 `prefetchHit` 落地才发 REPLACE_NEXT
//   ② 永远落不了地 → 到点放行（退回改前行为），绝不阻塞预灌
//   ③ `MF_MA_PRELOAD_WARM_MS=0` → 完全不碰预取
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pf = vi.hoisted(() => ({
  hit: new Set<string>(),
  asked: [] as string[],
  inflight: new Map<string, Promise<void>>(),
  autoLand: true,
}));

// 负缓存判据替身：默认 unknown（既有用例不受影响），新用例切到 unplayable。
const sf = vi.hoisted(() => ({ playability: "unknown" as string }));

const maState = vi.hoisted(() => ({
  cmds: [] as Array<{ name: string; args: Record<string, unknown>; hitAt: string[] }>,
}));

vi.mock("../../src/services/ma/config.js", () => ({
  loadMaConfig: () => ({ backend: "ma", control: "on", allowlist: [] }),
  isMaBackend: () => true,
}));
vi.mock("../../src/services/ma/runtime.js", () => ({
  getMaClient: () => ({
    command: async (name: string, args: Record<string, unknown>) => {
      maState.cmds.push({ name, args, hitAt: [...pf.hit] });
      if (name === "player_queues/get") return { items: 0 };
      return {};
    },
  }),
  getMaDeviceSync: () => null,
}));
vi.mock("../../src/services/ma/devices.js", () => ({ listDiscoveredDevices: () => [] }));
vi.mock("../../src/services/ma/wake.js", () => ({ wakeOnStreamStart: async () => {} }));
vi.mock("../../src/services/ma/playerStatus.js", () => ({ readMaPlayerStatus: async () => ({}) }));
vi.mock("../../src/services/source/online/streamFallback.js", () => ({
  getCachedPlayability: () => sf.playability,
}));
vi.mock("../../src/services/ma/client.js", () => ({
  MaApiError: class MaApiError extends Error {},
}));

// 替身必须还原真实实现的一个关键细节：`prefetchSong` 是**同步登记在途**的
// （requestPrefetch 同步写 inflight），所以调用后立刻 `prefetchInFlight` 就有值。
// 若这里写成「异步才登记」，ensurePrefetchedForMa 会误判「既没落地也没在途」而提前放行。
vi.mock("../../src/services/source/prefetchCache.js", () => ({
  prefetchHit: (id: string) => (pf.hit.has(id) ? `http://127.0.0.1:46400/rest/membuf/${id}` : null),
  prefetchInFlight: (id: string) => pf.inflight.get(id) ?? null,
  prefetchSong: (id: string) => {
    pf.asked.push(id);
    if (pf.hit.has(id) || !pf.autoLand) {
      // 未 autoLand：模拟「排不上/闸门拦下」——只登记一个永不 resolve 的在途
      const never = pf.autoLand ? Promise.resolve() : new Promise<void>(() => {});
      if (!pf.autoLand) pf.inflight.set(id, never);
      return never;
    }
    const p = new Promise<void>((resolve) => {
      setTimeout(() => {
        pf.hit.add(id);
        pf.inflight.delete(id);
        resolve();
      }, 10);
    });
    pf.inflight.set(id, p);
    return p;
  },
}));

import { createMaProtocolPlayer } from "../../src/services/ma/player.js";
import type { QueueItem } from "../../src/services/player/types.js";

const source = {
  mint: (it: QueueItem) => `http://mf.local:46400/rest/membuf/tok-${it.songId}`,
};

function item(songId: string): QueueItem {
  return { songId, title: `t-${songId}`, mime: "audio/flac" };
}

function makePlayer() {
  return createMaProtocolPlayer("airplay", "dev1", source as never, {
    playerId: "up-dev1",
    resolveTarget: async () => "syncgroup_test",
  });
}

function preloadCmds() {
  return maState.cmds.filter(
    (c) => c.name === "player_queues/play_media" && c.args.option === "replace_next",
  );
}

describe("MA 预灌前预热（ensurePrefetchedForMa）", () => {
  beforeEach(() => {
    maState.cmds.length = 0;
    pf.hit.clear();
    pf.asked.length = 0;
    pf.inflight.clear();
    pf.autoLand = true;
    sf.playability = "unknown";
    process.env.MF_MA_PRELOAD_WARM_MS = "3000";
  });
  afterEach(() => {
    delete process.env.MF_MA_PRELOAD_WARM_MS;
  });

  it("未命中 → 先预热，落地后才发 REPLACE_NEXT", async () => {
    const p = makePlayer();
    await p.playMedia(item("cur"), "http://base", 0, undefined, {
      preloadItems: [item("a"), item("b")],
    });
    const cmds = preloadCmds();
    expect(cmds).toHaveLength(1);
    // 发命令那一刻，两首都已落地
    expect(cmds[0]!.hitAt.sort()).toEqual(["a", "b"]);
    expect(pf.asked.sort()).toEqual(["a", "b"]);
    // 预灌的 URL 顺序没变（预热不参与序列）
    expect(cmds[0]!.args.media).toEqual([
      "builtin://track/http://mf.local:46400/rest/membuf/tok-a",
      "builtin://track/http://mf.local:46400/rest/membuf/tok-b",
    ]);
  });

  it("已命中 → 不再重复预取", async () => {
    pf.hit.add("a");
    const p = makePlayer();
    await p.playMedia(item("cur"), "http://base", 0, undefined, {
      preloadItems: [item("a")],
    });
    expect(pf.asked).toEqual([]);
    expect(preloadCmds()).toHaveLength(1);
  });

  it("永远落不了地 → 到点放行，仍然投递预灌", async () => {
    pf.autoLand = false;
    process.env.MF_MA_PRELOAD_WARM_MS = "150";
    const p = makePlayer();
    const t0 = Date.now();
    await p.playMedia(item("cur"), "http://base", 0, undefined, {
      preloadItems: [item("a"), item("b")],
    });
    const elapsed = Date.now() - t0;
    expect(preloadCmds()).toHaveLength(1);
    // 每首最多等到 deadline（150ms），两首合计不该超过 soft 上限
    expect(elapsed).toBeLessThan(2000);
    // 一条都没落地，但预灌照发 —— 退回「MA 自己探测」的旧行为
    expect(pf.hit.size).toBe(0);
  });

  // 240 实测（2026-12-10）：已判死的歌 prefetch 会被闸门直接 skip，prefetchHit 永远
  // 不落地 —— 若仍把它留在 pending 里，while 会空转到 deadline（15s），把 play/next
  // 的 HTTP 响应拖到 20s。契约：判死的歌不进等待队列，连 prefetchSong 都不调。
  it("已判死(unplayable) → 不进等待队列，不吃预算", async () => {
    sf.playability = "unplayable";
    const p = makePlayer();
    const t0 = Date.now();
    await p.playMedia(item("cur"), "http://base", 0, undefined, {
      preloadItems: [item("dead")],
    });
    expect(Date.now() - t0).toBeLessThan(300);
    expect(pf.asked).toEqual([]);
    // 预灌照发 —— 退回「MA 自己探测」的旧行为，只是不再干等
    expect(preloadCmds()).toHaveLength(1);
  });

  it("MF_MA_PRELOAD_WARM_MS=0 → 完全不碰预取（回滚开关）", async () => {
    process.env.MF_MA_PRELOAD_WARM_MS = "0";
    const p = makePlayer();
    await p.playMedia(item("cur"), "http://base", 0, undefined, {
      preloadItems: [item("a")],
    });
    expect(pf.asked).toEqual([]);
    expect(preloadCmds()).toHaveLength(1);
  });

  it("滚动补灌（preload()）同样在投递前预热", async () => {
    const p = makePlayer();
    await p.preload([item("c"), item("d")], "http://base");
    const cmds = preloadCmds();
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.hitAt.sort()).toEqual(["c", "d"]);
  });
});
