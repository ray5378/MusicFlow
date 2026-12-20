// ==================== 换源兜底「内容身份闸门」回归守卫 ====================
// 2026-12-20 用户拍板:换源候选 probe 通过后抓整曲字节跑统一音频身份校验
// (标题+歌手标签强校验、时长绝对差 ≤ 容差,双向;标签缺失/解析失败放行),
// 有明确矛盾证据才拒绝并继续试下一个候选 —— 防止把「换了个错的平台文件」当成功。
import "../../plugins/_env.js";

import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { initDatabase, db, sqlite } from "../../../src/db/index.js";
import { songs } from "../../../src/db/schema.js";
import { registerPlugin, unregisterPlugin } from "../../../src/plugins/registry.js";
import {
  findFallbackStream,
  getCachedPlayability,
  clearStreamFallbackCache,
} from "../../../src/services/source/online/streamFallback.js";

const PROVIDER = "cg-test-provider";

// parseBuffer 按抓到的完整字节里的标记返回「错文件/对文件」。
vi.mock("music-metadata", () => ({
  parseBuffer: async (buf: Buffer) => {
    if (buf.includes("WRONGAUDIO")) {
      return { format: { duration: 30, bitrate: 128000, container: "flac" }, common: { title: "未知", artist: "容祖儿", album: "Joey" } };
    }
    if (buf.includes("WRONGTAG")) {
      return { format: { duration: 275, bitrate: 128000, container: "flac" }, common: { title: "未知", artist: "容祖儿", album: "Joey" } };
    }
    if (buf.includes("GOODAUDIO")) {
      return { format: { duration: 275, bitrate: 128000, container: "flac" }, common: { title: "恋人", artist: "李荣浩", album: "黑马" } };
    }
    throw new Error("not audio");
  },
}));

const manifestOf = {
  id: PROVIDER,
  name: PROVIDER,
  version: "1.0.0",
  type: "source",
  capabilities: ["search", "stream"],
  platforms: ["netease", "kugou"],
  configSchema: [],
  permissions: ["net"],
  sourcePreference: ["kugou", "netease"],
} as const;

const audioBuf = (marker: string) =>
  Buffer.concat([Buffer.from("fLaC " + marker, "latin1"), Buffer.alloc(64 * 1024, 0)]);

let candidates: any[] = [];
const fetchCalls: string[] = [];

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
    pluginEntry: PROVIDER,
    sourceData: JSON.stringify({ source: "qq" }),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }).run();
}

beforeAll(() => {
  initDatabase();
  const provider = {
    id: PROVIDER,
    manifest: manifestOf,
    search: async () => ({ songs: candidates }),
    streamUrl: (_config: any, cand: any) => {
      const path = cand.marker || (cand.source === "kugou" ? "WRONGAUDIO" : "GOODAUDIO");
      return `http://gm/${path}?id=${cand.id}`;
    },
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
  fetchCalls.length = 0;
  sqlite.exec("DELETE FROM songs;");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetchByMarker(): void {
  vi.stubGlobal("fetch", async (input: any) => {
    const url = String(typeof input === "string" ? input : input?.url);
    fetchCalls.push(url);
    const m = /\/gm\/([A-Z]+)\?/.exec(url);
    const marker = m ? m[1] : "GOODAUDIO";
    const buf = audioBuf(marker);
    return new Response(new Uint8Array(buf), {
      status: 206,
      headers: { "content-type": "audio/mpeg", "content-length": String(buf.length) },
    });
  });
}

const CAND_WRONG = { id: "c-wrong", name: "恋人", artist: "李荣浩", album: "黑马", duration: 275, source: "kugou", marker: "WRONGAUDIO" };
const CAND_WRONG_TAG = { id: "c-wrongtag", name: "恋人", artist: "李荣浩", album: "黑马", duration: 275, source: "kugou", marker: "WRONGTAG" };
const CAND_GOOD = { id: "c-good", name: "恋人", artist: "李荣浩", album: "黑马", duration: 275, source: "netease", marker: "GOODAUDIO" };

describe("换源内容身份闸门", () => {
  it("首个候选内容不符(时长/标签矛盾) ⇒ 拒绝并继续,命中下一个合格候选", async () => {
    seedSong("cg-1");
    candidates = [CAND_WRONG, CAND_GOOD];
    stubFetchByMarker();
    const hit = await findFallbackStream("cg-1", "恋人", "李荣浩", "黑马", 275, PROVIDER, "qq");
    expect(hit).toEqual({ url: "http://gm/GOODAUDIO?id=c-good", source: "netease" });
    // 两个候选都被实际 probe/抓过(首个走内容闸门被拒,才轮到第二个)
    expect(fetchCalls.some((u) => u.includes("WRONGAUDIO"))).toBe(true);
    expect(fetchCalls.some((u) => u.includes("GOODAUDIO"))).toBe(true);
  });

  it("候选时长一致但内嵌标签矛盾(标题/歌手) ⇒ 同样拒绝", async () => {
    seedSong("cg-2");
    candidates = [CAND_WRONG_TAG, CAND_GOOD];
    stubFetchByMarker();
    const hit = await findFallbackStream("cg-2", "恋人", "李荣浩", "黑马", 275, PROVIDER, "qq");
    expect(hit).toEqual({ url: "http://gm/GOODAUDIO?id=c-good", source: "netease" });
    expect(fetchCalls.some((u) => u.includes("WRONGTAG"))).toBe(true);
  });

  it("全部候选内容不符 ⇒ null(不误判成可播)", async () => {
    seedSong("cg-3");
    candidates = [
      CAND_WRONG,
      { ...CAND_WRONG, id: "c-wrong2", source: "netease" },
    ];
    stubFetchByMarker();
    const hit = await findFallbackStream("cg-3", "恋人", "李荣浩", "黑马", 275, PROVIDER, "qq");
    expect(hit).toBeNull();
    expect(getCachedPlayability("cg-3")).toBe("unplayable");
  });

  it("内容无法解析(缺标签/解析失败) ⇒ 保守放行,仍按 probe 结论接受", async () => {
    seedSong("cg-4");
    candidates = [{ ...CAND_GOOD, id: "c-unknown", marker: "UNKNOWN" }];
    vi.stubGlobal("fetch", async (input: any) => {
      const url = String(typeof input === "string" ? input : input?.url);
      fetchCalls.push(url);
      const buf = audioBuf("UNKNOWN");
      return new Response(new Uint8Array(buf), {
        status: 206,
        headers: { "content-type": "audio/mpeg", "content-length": String(buf.length) },
      });
    });
    const hit = await findFallbackStream("cg-4", "恋人", "李荣浩", "黑马", 275, PROVIDER, "qq");
    expect(hit).toEqual({ url: "http://gm/UNKNOWN?id=c-unknown", source: "netease" });
  });
});
