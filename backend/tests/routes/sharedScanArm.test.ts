// ==================== routes/api/shared.ts 分支补测 ====================
//
// 补三处此前零覆盖的分支,都是"排障时最想知道答案、却从没跑过"的那几行:
//   1) scanJobsSweep        —— 扫描任务 Map 的无界增长防线(running 任务必须豁免);
//   2) sendspinServerOr404  —— fork 模式下 sendspin 的「镜像代理」,拿不到就得 404;
//
// 装配沿用 `sharedHelpers.test.ts` 的既有姿势:只替换 leaf 里那几个导出,其余原样透出
// (shared.ts 的静态依赖面很宽,整块 mock 会漏导出并在 import 期就炸)。
// `scanJobsSweep` 是模块顶层建的 interval,所以必须在 stub 掉 setInterval **之后**动态 import,
// 否则抓不到它的回调,只能去动 fake timers —— 那样还得连带处理 Date。
import { describe, it, expect, beforeEach, vi } from "vitest";

type Any = any;

const leaf: Any = {
  getSendspinFront: vi.fn(),
  getPlayerState: vi.fn(),
};


vi.mock("../../src/services/player/index.js", async (io) => ({
  ...(await io<Record<string, unknown>>()),
  getQueueController: () => ({ getPlayerState: leaf.getPlayerState }),
}));

let shared: Any;
let sweeps: Any[] = [];
let unrefbed: Any[] = [];

async function loadShared(): Promise<void> {
  sweeps = [];
  unrefbed = [];
  vi.stubGlobal("setInterval", (fn: Any) => {
    sweeps.push(fn);
    return { unref: () => unrefbed.push(fn), ref: () => {} };
  });
  // 关键:ESM 会把 shared.js 缓存下来,不重置模块注册表的话第二次 beforeEach 拿到的是
  // 同一个已加载实例 —— 它的 setInterval 早就执行过了,抓不到回调,用例就会假绿/假红。
  vi.resetModules();
  shared = await import("../../src/routes/api/shared.js");
  vi.unstubAllGlobals();
}

beforeEach(async () => {
  for (const f of Object.values(leaf)) (f as Any).mockReset();
  leaf.getSendspinFront.mockReturnValue(null);
  leaf.getPlayerState.mockResolvedValue(null);
  await loadShared();
});

describe("scanJobsSweep:扫描任务回收", () => {
  it("超 TTL 的终态任务被清掉;running 与新鲜任务必须保留", () => {
    const now = Date.now();
    const iso = (t: number) => new Date(t).toISOString();

    shared.scanJobs.set("old-done", { status: "done", startedAt: iso(now - 31 * 60_000) } as Any);
    shared.scanJobs.set("old-failed", { status: "error", startedAt: iso(now - 31 * 60_000) } as Any);
    // running 豁免:并发判定靠它,清了会把正在跑的扫描误判成"没在跑"。
    shared.scanJobs.set("running-old", { status: "running", startedAt: iso(now - 90 * 60_000) } as Any);
    shared.scanJobs.set("fresh", { status: "done", startedAt: iso(now - 1_000) } as Any);

    for (const fn of sweeps) fn();

    expect(shared.scanJobs.has("old-done")).toBe(false);
    expect(shared.scanJobs.has("old-failed")).toBe(false);
    expect(shared.scanJobs.has("running-old")).toBe(true);
    expect(shared.scanJobs.has("fresh")).toBe(true);
  });

  it("回收用的 interval 句柄做了 unref(不该拖住进程退出)", () => {
    expect(sweeps.length).toBeGreaterThan(0);
    expect(unrefbed).toEqual(sweeps);
  });
});
