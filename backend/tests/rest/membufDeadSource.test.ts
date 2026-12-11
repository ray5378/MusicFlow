// membuf miss 分支的「源已判死」短路回归守卫(B1 2026-12-11)。
// 契约:
//   1. 歌曲已判终态不可得(`getCachedPlayability === "unplayable"`)⇒ membuf 请求**立即**
//      502，不再走「800ms 有界等待 → 源侧直出 → resolve all-failed」这条空转链;
//   2. 日志必须区分「源已判死」与「有源但慢 ⇒ 直出」—— 后者是 WARN,前者不是同一个信号;
//   3. 结构锁:membuf 路由里判死检查必须**排在** `ensureSongMemStream` 之前。
// 背景(240 一小时实测)：`e49095b2`(Never say) 已判死,但 membuf miss 分支拿不到这个
// 负缓存状态,4 次请求各跑一遍 resolve,共空转 5.8s;且每次都打
// 「稳定地址 miss 未在 800ms 内落地 ⇒ 源侧流式直出」—— 排障时会误判成「源慢」。
import "../plugins/_env.js";

import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

vi.mock("../../src/services/source/online/streamFallback.js", async (importOriginal) => {
  const m = (await importOriginal()) as Record<string, unknown>;
  return {
    ...m,
    // 只替身判死口径:dead1 终态不可得,其余一律可播。
    getCachedPlayability: (songId: string) => (songId === "dead1" ? "unplayable" : "playable"),
  };
});

// 静态 import：vi.mock 被 vitest 提升到文件顶部，此处的 import 会拿到替身模块。
import { memStreamSourceDead } from "../../src/routes/rest/index.js";

describe("membuf miss 前置判死(B1)", () => {
  it("已判死(unplayable)的歌 ⇒ 判死为真(路由据此直接 502)", () => {
    expect(memStreamSourceDead("dead1")).toBe(true);
  });

  it("可播/未探过的歌 ⇒ 判死为假(照常走有界等待)", () => {
    expect(memStreamSourceDead("alive1")).toBe(false);
  });

  it("结构锁:membuf 路由的判死检查在等首字节之前，且日志不与「直出」混淆", () => {
    const src = fs.readFileSync(
      fileURLToPath(new URL("../../src/routes/rest/index.ts", import.meta.url)),
      "utf8",
    );
    const start = src.indexOf('restRoutes.get("/membuf/:token"');
    expect(start).toBeGreaterThan(-1);
    const next = src.indexOf("restRoutes.", start + 10);
    const seg = src.slice(start, next > start ? next : start + 5000);
    const iDead = seg.indexOf("memStreamSourceDead(");
    const iWait = seg.indexOf("ensureSongMemStream(");
    expect(iDead).toBeGreaterThan(-1);
    expect(iWait).toBeGreaterThan(-1);
    // 判死必须在等待之前（否则先挂 800ms 才发现在死源，B1 就白改了）
    expect(iDead).toBeLessThan(iWait);
    // 日志分叉：死源不能共用「源侧流式直出」这条 WARN
    expect(seg).toContain("源已判死");
  });
});
