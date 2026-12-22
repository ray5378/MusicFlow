// 预灌前预热（`ensurePrefetchedForMa`）的契约。
//
// 历史（240 实测 2026-12-10，方案②之前）：MF 投给 MA 的是裸 URI，MA 入队时自己
// ffprobe 探测 name/duration；探测那一刻 memBuf 有没有整曲决定它记下的值对不对
// （未命中的名字全是 `[unknown] - eyJrIjoi…`，c88c58b2 被记成 30s / 真值 194s ⇒
// 那首只播 30 秒就被切走）。为了「让探测命中整曲」，投预灌前必须**同步等**落地，
// 代价是 play/next 的 HTTP 响应被拖到 16~20s（8h 内 50% 调用吃满 15s 预算）。
//
// [方案② 2026-12-10] 元数据已随完整 MediaItem 直传 MA（`maTrackPayload`），入队
// 阶段不再探测 ⇒「等落地」不再是正确性前提。本组用例钉住四件事：
//   ① **默认（env 未设）→ 只登记 prefetchSong，不等待**，REPLACE_NEXT 立即发出
//   ② 已命中 → 不重复预取
//   ③ `MF_MA_PRELOAD_WARM_MS>0` → 回到旧行为（等落地 / 到点放行），供 A/B 与回滚
//   ④ `MF_MA_PRELOAD_WARM_MS=-1` → kill switch，完全不碰预取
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
  // A 方案（provider URI）用例开关：默认关 ⇒ 既有用例全部仍走 builtin 直发。
  provider: false,
}));

vi.mock("../../src/services/ma/config.js", () => ({
  loadMaConfig: () => ({
    backend: "ma",
    control: "on",
    allowlist: [],
    opensubsonicProvider: "",
  }),
  isMaBackend: () => true,
}));
vi.mock("../../src/services/ma/runtime.js", () => ({
  getMaClient: () => ({
    command: async (name: string, args: Record<string, unknown>) => {
      maState.cmds.push({ name, args, hitAt: [...pf.hit] });
      if (name === "player_queues/get") return { items: 0 };
      // player.ts 起播前会问一次 `providers`（见 subsonicProvider.ts）。
      // 默认回空数组 = MA 里没有指向 MF 的 opensubsonic 实例 ⇒ 旧路径。
      if (name === "providers") {
        return maState.provider
          ? [
              {
                domain: "opensubsonic",
                instance_id: "opensubsonic--musicflow",
                name: "MusicFlow",
                available: true,
              },
            ]
          : [];
      }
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
import { resetMaProviderCacheForTest } from "../../src/services/ma/subsonicProvider.js";
import type { QueueItem } from "../../src/services/player/types.js";

const source = {
  mint: vi.fn((it: QueueItem) => `http://mf.local:46400/rest/membuf/tok-${it.songId}`),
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
    // provider 列表在 player.ts 里带 60s 缓存 ⇒ 每条用例前清掉，否则开关不生效。
    maState.provider = false;
    resetMaProviderCacheForTest();
    source.mint.mockClear();
    // 用例默认走新契约：env 未设 = 只登记、不等待
    delete process.env.MF_MA_PRELOAD_WARM_MS;
  });
  afterEach(() => {
    delete process.env.MF_MA_PRELOAD_WARM_MS;
  });

  // 新契约的核心：等待整曲落地不再参与「元数据正确性」，所以它的预算必须从
  // cast 的 HTTP 路径上彻底拿掉。用 autoLand=false（预取永不落地，模拟预取失败/
  // 排不上）压测：playMedia 仍必须秒回，且预灌照发。
  it("默认 → 只登记预取、不等待，REPLACE_NEXT 立即发出", async () => {
    pf.autoLand = false;
    const p = makePlayer();
    const t0 = Date.now();
    await p.playMedia(item("cur"), "http://base", 0, {
      preloadItems: [item("a"), item("b")],
    });
    const elapsed = Date.now() - t0;
    // 预算已从关键路径摘掉：不再有 15s（甚至 3s）的空转
    expect(elapsed).toBeLessThan(500);
    expect(pf.asked.sort()).toEqual(["a", "b"]);
    const cmds = preloadCmds();
    expect(cmds).toHaveLength(1);
    // 发命令那一刻还没落地 —— 没关系，元数据已直传
    expect(cmds[0]!.hitAt).toEqual([]);
    // 载荷顺序仍按队列顺序（登记预热不参与序列）
    expect((cmds[0]!.args.media as unknown[]).map((x) => String((x as Record<string, unknown>).item_id))).toEqual([
      "http://mf.local:46400/rest/membuf/tok-a",
      "http://mf.local:46400/rest/membuf/tok-b",
    ]);
  });

  it("已命中 → 不再重复预取", async () => {
    pf.hit.add("a");
    const p = makePlayer();
    await p.playMedia(item("cur"), "http://base", 0, {
      preloadItems: [item("a")],
    });
    expect(pf.asked).toEqual([]);
    expect(preloadCmds()).toHaveLength(1);
  });

  // 旧行为留作 A/B 与回滚：显式给预算时才等落地。
  it("MF_MA_PRELOAD_WARM_MS=3000（旧行为）→ 落地后才发 REPLACE_NEXT", async () => {
    process.env.MF_MA_PRELOAD_WARM_MS = "3000";
    const p = makePlayer();
    await p.playMedia(item("cur"), "http://base", 0, {
      preloadItems: [item("a"), item("b")],
    });
    const cmds = preloadCmds();
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.hitAt.sort()).toEqual(["a", "b"]);
    expect(pf.asked.sort()).toEqual(["a", "b"]);
  });

  it("旧行为下永远落不了地 → 到点放行，仍然投递预灌", async () => {
    pf.autoLand = false;
    process.env.MF_MA_PRELOAD_WARM_MS = "150";
    const p = makePlayer();
    const t0 = Date.now();
    await p.playMedia(item("cur"), "http://base", 0, {
      preloadItems: [item("a"), item("b")],
    });
    const elapsed = Date.now() - t0;
    expect(preloadCmds()).toHaveLength(1);
    expect(elapsed).toBeLessThan(2000);
    expect(pf.hit.size).toBe(0);
  });

  // 240 实测（2026-12-10）：已判死的歌 prefetch 会被闸门直接 skip，prefetchHit 永远
  // 不落地。即使预算为 0，也不该把它登记进桶（白占桶位）；预算 > 0 时更不能让它空转。
  it("已判死(unplayable) → 不登记、不等待", async () => {
    sf.playability = "unplayable";
    const p = makePlayer();
    const t0 = Date.now();
    await p.playMedia(item("cur"), "http://base", 0, {
      preloadItems: [item("dead")],
    });
    expect(Date.now() - t0).toBeLessThan(300);
    expect(pf.asked).toEqual([]);
    // 预灌照发（MA 只在出流时多探一次），只是不预热
    expect(preloadCmds()).toHaveLength(1);
  });

  it("MF_MA_PRELOAD_WARM_MS=-1 → kill switch，完全不碰预取", async () => {
    process.env.MF_MA_PRELOAD_WARM_MS = "-1";
    const p = makePlayer();
    await p.playMedia(item("cur"), "http://base", 0, {
      preloadItems: [item("a")],
    });
    expect(pf.asked).toEqual([]);
    expect(preloadCmds()).toHaveLength(1);
  });

  it("滚动补灌（preload()）同样只登记不等待", async () => {
    pf.autoLand = false;
    const p = makePlayer();
    const t0 = Date.now();
    await p.preload([item("c"), item("d")], "http://base");
    expect(Date.now() - t0).toBeLessThan(500);
    expect(pf.asked.sort()).toEqual(["c", "d"]);
    const cmds = preloadCmds();
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.hitAt).toEqual([]);
  });

  // ── A 方案（provider URI）下的预取契约 ────────────────────────────────
  // 用户 2026-12-12 定的必须项：条目改走 `opensubsonic--musicflow://track/<id>`
  // 之后，字节仍由 MA 回来找 MF 要（`GET /rest/stream?...&format=raw`），而
  // raw 直出的第一步就是 `resolveTranscodeInput` 里的 `prefetchHit(songId)`
  // ⇒ 预取内存是 A 路径的首选数据源。丢掉登记就等于这条路径全程冷读盘。
  it("A 方案起播 → 仍登记「当前曲 + 预灌曲」，且合成一条 play_media(play)", async () => {
    maState.provider = true;
    pf.autoLand = false;
    const p = makePlayer();
    const t0 = Date.now();
    await p.playMedia(item("cur"), "http://base", 0, { preloadItems: [item("a")] });
    // 预算仍为 0：不等落地，起播不被拖慢
    expect(Date.now() - t0).toBeLessThan(500);
    expect(pf.asked.sort()).toEqual(["a", "cur"]);

    // 起播 + 预灌是**同一条** play_media：数组形态、全部 provider URI，
    // 不再补一条 REPLACE_NEXT（那条会打断刚建立的流 ⇒ 开头静音几秒）。
    const play = maState.cmds.filter(
      (c) => c.name === "player_queues/play_media" && c.args.option === "play",
    );
    expect(play).toHaveLength(1);
    expect(play[0]!.args.media).toEqual([
      "opensubsonic--musicflow://track/cur",
      "opensubsonic--musicflow://track/a",
    ]);
    expect(preloadCmds()).toHaveLength(0);
    // 全程没走 mint（不走 membuf）
    expect(source.mint).not.toHaveBeenCalled();
  });

  it("A 方案滚动补灌 → 新一批曲目也先进内存预取再推 URI", async () => {
    maState.provider = true;
    // 与上一条同口径：autoLand=false = 「预取排不上/慢」，证明预灌不等落地。
    // 若这里放任替身 10ms 后落地，后面的用例会读到跨用例泄漏的 hit（曾把
    // 「永远落不了地」用例顶成 hits=2）。
    pf.autoLand = false;
    const p = makePlayer();
    await p.preload([item("x"), item("y")], "http://base");
    expect(pf.asked.sort()).toEqual(["x", "y"]);
    const cmds = preloadCmds();
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.args.media).toEqual([
      "opensubsonic--musicflow://track/x",
      "opensubsonic--musicflow://track/y",
    ]);
  });

  it("A 方案 kill switch（-1）→ 连 provider 路径也不碰预取", async () => {
    maState.provider = true;
    process.env.MF_MA_PRELOAD_WARM_MS = "-1";
    const p = makePlayer();
    await p.playMedia(item("cur"), "http://base", 0, { preloadItems: [item("a")] });
    expect(pf.asked).toEqual([]);
    const play = maState.cmds.filter(
      (c) => c.name === "player_queues/play_media" && c.args.option === "play",
    );
    expect(play[0]!.args.media).toEqual([
      "opensubsonic--musicflow://track/cur",
      "opensubsonic--musicflow://track/a",
    ]);
  });

  it("A 方案 isolateCurrent ⇒ REPLACE 只投当前曲，不合并预灌、不发 REPLACE_NEXT", async () => {
    maState.provider = true;
    pf.autoLand = false;
    const p = makePlayer();
    await p.playMedia(item("cur"), "http://base", 0, {
      preloadItems: [item("a"), item("b")],
      isolateCurrent: true,
    });
    const cmds = maState.cmds.filter((c) => c.name === "player_queues/play_media");
    expect(cmds).toHaveLength(1);
    expect(cmds[0]!.args.option).toBe("replace");
    expect(cmds[0]!.args.media).toBe("opensubsonic--musicflow://track/cur");
    expect(preloadCmds()).toHaveLength(0);
    // 只登记当前曲预取，不再登记预灌曲
    expect(pf.asked).toEqual(["cur"]);
  });
});
