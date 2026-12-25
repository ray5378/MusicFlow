// ==================== D 分支日志回归守卫（真机取证判据） ====================
// D = 换源闸门 verified ⇒ 整曲字节登记 membuf ⇒ 出流 prefetchHit 复用(零二次下载)。
// 该路径**默认不打日志**（rejected/unverified 才打），生产日志里 grep 不到成功痕迹
// 曾被误判为「D 没生效」——2026-12-21 补三段日志并用本文件钉死，防止再次退化成静默。
// 本文件 mock logger 走真实 findFallbackStream verified 路径，断言日志确实按序打出。
import "../../plugins/_env.js";

import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { initDatabase, db, sqlite } from "../../../src/db/index.js";
import { songs } from "../../../src/db/schema.js";
import { registerPlugin } from "../../../src/plugins/registry.js";

const h = vi.hoisted(() => ({
  logs: { info: [] as string[], warn: [] as string[], error: [] as string[] },
}));

vi.mock("../../../src/utils/logger.js", () => ({
  createLogger: () => ({
    info: (msg: string) => h.logs.info.push(msg),
    warn: (msg: string) => h.logs.warn.push(msg),
    error: (msg: string) => h.logs.error.push(msg),
  }),
}));

// parseBuffer：GOODAUDIO → 身份/时长一致；其余抛错（fail-closed 下会判 unverifiable）。
vi.mock("music-metadata", () => ({
  parseBuffer: async (buf: Buffer) => {
    if (buf.includes("GOODAUDIO")) {
      return { format: { duration: 275, bitrate: 128000, container: "flac" }, common: { title: "恋人", artist: "李荣浩", album: "黑马" } };
    }
    throw new Error("not audio");
  },
}));

import {
  findFallbackStream,
  clearStreamFallbackCache,
  clearFallbackCache,
} from "../../../src/services/source/online/streamFallback.js";
import { prefetchHit, resetPrefetchForTest } from "../../../src/services/source/prefetchCache.js";
import { resetMemStreamsForTest } from "../../../src/services/source/bufferedFetch.js";

const PROVIDER = "dlog-test-provider";
const manifestOf = {
  id: PROVIDER,
  name: PROVIDER,
  version: "1.0.0",
  type: "source",
  capabilities: ["search", "stream"],
  platforms: ["netease"],
  configSchema: [],
  permissions: ["net"],
  sourcePreference: ["netease"],
} as const;

const audioBuf = (marker: string) =>
  Buffer.concat([Buffer.from("fLaC " + marker, "latin1"), Buffer.alloc(64 * 1024, 0)]);

const CAND_GOOD = { id: "c-good", name: "恋人", artist: "李荣浩", album: "黑马", duration: 275, source: "netease", marker: "GOODAUDIO" };
let candidates: any[] = [CAND_GOOD];

beforeAll(() => {
  initDatabase();
  const provider = {
    id: PROVIDER,
    manifest: manifestOf,
    search: async () => ({ songs: candidates }),
    streamUrl: (_config: any, cand: any) => `http://gm/${cand.marker || "GOODAUDIO"}?id=${cand.id}`,
  };
  registerPlugin(manifestOf as any, provider);
  const now = new Date().toISOString();
  sqlite
    .prepare(
      `INSERT INTO plugins (id, name, version, description, manifest, enabled, config, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET enabled = 1, manifest = excluded.manifest, config = '{}'`,
    )
    .run(PROVIDER, PROVIDER, "1.0.0", "", JSON.stringify(manifestOf), 1, "{}", now, now);
});

afterEach(() => {
  clearStreamFallbackCache();
  clearFallbackCache("dlog-1");
  resetPrefetchForTest();
  resetMemStreamsForTest();
  vi.unstubAllGlobals();
  h.logs.info.length = 0;
  h.logs.warn.length = 0;
  h.logs.error.length = 0;
  sqlite.exec("DELETE FROM songs;");
});

function seedSong(id: string): void {
  db.insert(songs).values({
    id,
    title: "恋人",
    artist: "李荣浩",
    album: "黑马",
    duration: 275,
    contentType: "audio/mpeg",
    suffix: "mp3",
    type: "web",
    path: `web:${PROVIDER}:qq`,
    url: "",
    pluginEntry: PROVIDER,
    sourceData: JSON.stringify({ source: "qq" }),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }).run();
}

describe("D 分支日志守卫", () => {
  it("verified 候选打出三段日志：验证决策 → 字节登记 → 出流复用命中", async () => {
    seedSong("dlog-1");
    const buf = audioBuf("GOODAUDIO");
    // probe 与整曲下载都用同一段合法音频：[probe 1 次][整曲 1 次]
    vi.stubGlobal("fetch", async (input: any) => {
      const url = String(typeof input === "string" ? input : input?.url);
      // 只对候选 URL 返回音频；memstream 回环 URL（/rest/membuf/）不应在本次 findFallbackStream 里被打到
      if (url.includes("/rest/membuf/")) throw new Error("membuf 不应在换源阶段被 fetch");
      return new Response(new Uint8Array(buf), {
        status: 206,
        headers: { "content-type": "audio/mpeg", "content-length": String(buf.length) },
      });
    });

    const hit = await findFallbackStream("dlog-1", "恋人", "李荣浩", "黑马", 275, PROVIDER, "qq");
    expect(hit).toEqual({ url: "http://gm/GOODAUDIO?id=c-good", source: "netease" });

    // ① 闸门验证决策 + 登记成功
    expect(h.logs.info.some((m) => m.includes("换源候选内容已验证 ⇒ 登记整曲字节供复用") && m.includes("song=dlog-1"))).toBe(true);
    // ② 字节落地登记（含 token 取证）
    const regLog = h.logs.info.find((m) => m.includes("验证字节已登记 membuf song=dlog-1"));
    expect(regLog).toBeTruthy();
    expect(regLog).toContain("bytes=");
    expect(regLog).toContain("token=");
    // 不应出现登记失败/异常告警
    expect(h.logs.warn.some((m) => m.includes("字节登记失败") || m.includes("字节登记异常"))).toBe(false);

    // ③ 出流侧 prefetchHit 命中（复用分支日志由 prefetchCache.attempt 在真实预取时打，
    //    这里直接验证命中入口可用，证明登记字节确实可供出流复用）
    const loopUrl = prefetchHit("dlog-1");
    expect(loopUrl).toBeTruthy();
    expect(loopUrl).toContain("/rest/membuf/");
  });
});
