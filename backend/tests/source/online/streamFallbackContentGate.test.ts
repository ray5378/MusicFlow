// ==================== 换源兜底「内容身份闸门」回归守卫 ====================
// 2026-12-20 用户拍板:换源候选 probe 通过后抓整曲字节跑统一音频身份校验
// (标题+歌手标签强校验、时长绝对差 ≤ 容差,双向;标签缺失放行),
// 有明确矛盾证据才拒绝并继续试下一个候选 —— 防止把「换了个错的平台文件」当成功。
// 2026-12-25 起按「宁愿拿不到,不允许错误通过」收紧:解析失败(unverifiable)与 too-small
// 同样拒绝并记 URL 冷却,不再弱放行。
import "../../plugins/_env.js";

import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import { initDatabase, db, sqlite } from "../../../src/db/index.js";
import { songs } from "../../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { registerPlugin, unregisterPlugin } from "../../../src/plugins/registry.js";
import {
  findFallbackStream,
  getCachedPlayability,
  clearStreamFallbackCache,
  clearFallbackCache,
  isFallbackProvisional,
  isUrlInCooldown,
  markUrlDead,
  updateSongUrl,
  ensurePlayableStream,
  resolveEmptyUrlStream,
  priorityPluginWindow,
  URL_DEAD_COOLDOWN_MS,
  CANDIDATE_PROVISIONAL_TTL_MS,
  PRIORITY_MIN_PLUGIN_MS,
  PRIORITY_PROBE_RESERVE_MS,
} from "../../../src/services/source/online/streamFallback.js";
import { prefetchHit, resetPrefetchForTest } from "../../../src/services/source/prefetchCache.js";
import { resetMemStreamsForTest } from "../../../src/services/source/bufferedFetch.js";
import {
  resetContentJudgeSettings,
  setContentJudgeSettings,
} from "../../../src/services/contentJudge/config.js";
import { getRealTagsAnchor } from "../../../src/services/contentJudge/anchor.js";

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
    if (buf.includes("TINYAUDIO")) {
      return { format: { duration: 275, bitrate: 128000, container: "flac" }, common: { title: "恋人", artist: "李荣浩", album: "黑马" } };
    }
    if (buf.includes("TAGLESSAUDIO")) {
      return { format: { duration: 275, bitrate: 128000, container: "flac" }, common: {} };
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

function seedSong(id: string, over: { url?: string } = {}): void {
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
    url: over.url ?? "",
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
  resetPrefetchForTest();
  resetMemStreamsForTest();
  resetContentJudgeSettings();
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
const CAND_TAGLESS = { id: "c-tagless", name: "恋人", artist: "李荣浩", album: "黑马", duration: 275, source: "netease", marker: "TAGLESSAUDIO" };

describe("换源内容身份闸门", () => {
  it("无标签候选默认允许播放(仅临时内存放行、不落库/不写锚点)；关闭开关后恢复硬拒绝", async () => {
    const u = "http://gm/TAGLESSAUDIO?id=c-tagless";
    seedSong("cg-tagless", { url: u });
    candidates = [CAND_TAGLESS];
    stubFetchByMarker();
    resetContentJudgeSettings();
    const hit = await findFallbackStream("cg-tagless", "恋人", "李荣浩", "黑马", 275, PROVIDER, "qq");
    expect(hit).toEqual({ url: u, source: "netease" });
    expect(isFallbackProvisional("cg-tagless")).toBe(true); // 仅临时放行，不写 1h 正缓存/不落库
    expect(isUrlInCooldown(u)).toBe(false); // 不登记 URL 冷却
    // 仅 60s provisional 临时记录（非 1h 正缓存/非落库）；不写不可播负缓存
    expect(getCachedPlayability("cg-tagless")).toBe("playable");
    expect(getRealTagsAnchor("cg-tagless")).toBeNull(); // 不写真实标签锚点
    const row = db.select().from(songs).where(eq(songs.id, "cg-tagless")).get() as any;
    expect(row?.url).toBe(u); // 不清库内直链（不落库改动）

    // 关闭「无标签允许播放」⇒ 恢复硬拒绝：记 URL 冷却/清直链/写不可播负缓存
    setContentJudgeSettings({ allowTaglessPlayback: false });
    clearStreamFallbackCache();
    const hit2 = await findFallbackStream("cg-tagless", "恋人", "李荣浩", "黑马", 275, PROVIDER, "qq");
    expect(hit2).toBeNull();
    expect(isUrlInCooldown(u)).toBe(true);
    expect(getCachedPlayability("cg-tagless")).toBe("unplayable");
    const row2 = db.select().from(songs).where(eq(songs.id, "cg-tagless")).get() as any;
    expect(row2?.url).not.toBe(u);
  });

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

  it("内容无法解析(metadata 解析失败) ⇒ fail-closed 拒绝(unverifiable)+ URL 冷却(2026-12-25)", async () => {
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
    expect(hit).toBeNull();
    expect(getCachedPlayability("cg-4")).toBe("unplayable");
    expect(isUrlInCooldown("http://gm/UNKNOWN?id=c-unknown")).toBe(true);
  });

  it("too-small(标签/时长都匹配但体积过小) ⇒ 同样拒绝 + URL 冷却(不再弱放行)", async () => {
    seedSong("cg-tiny");
    candidates = [{ ...CAND_GOOD, id: "c-tiny", marker: "TINYAUDIO" }];
    vi.stubGlobal("fetch", async (input: any) => {
      const url = String(typeof input === "string" ? input : input?.url);
      fetchCalls.push(url);
      const buf = Buffer.concat([Buffer.from("fLaC TINYAUDIO", "latin1"), Buffer.alloc(8 * 1024, 0)]);
      return new Response(new Uint8Array(buf), {
        status: 206,
        headers: { "content-type": "audio/mpeg", "content-length": String(buf.length) },
      });
    });
    const hit = await findFallbackStream("cg-tiny", "恋人", "李荣浩", "黑马", 275, PROVIDER, "qq");
    expect(hit).toBeNull();
    expect(getCachedPlayability("cg-tiny")).toBe("unplayable");
    expect(isUrlInCooldown("http://gm/TINYAUDIO?id=c-tiny")).toBe(true);
  });
});

/** 候选 probe 成功（首次 fetch），但整曲下载阶段失败（第二次 fetch 抛错）⇒ unverified。 */
function stubProbeOkFullFail(marker: string): void {
  const seen = new Map<string, number>();
  vi.stubGlobal("fetch", async (input: any) => {
    const url = String(typeof input === "string" ? input : input?.url);
    fetchCalls.push(url);
    if (!url.includes(marker)) return new Response(new ArrayBuffer(4), { status: 404 });
    const n = (seen.get(url) || 0) + 1;
    seen.set(url, n);
    if (n === 1) {
      const buf = audioBuf(marker);
      return new Response(new Uint8Array(buf), {
        status: 206,
        headers: { "content-type": "audio/mpeg", "content-length": String(buf.length) },
      });
    }
    throw new TypeError("full fetch boom");
  });
}

describe("A 只放行不落库 / D 一次下载字节复用 / E URL 冷却 / B 分项预算", () => {
  it("D verified：整曲字节直接登记 membuf，prefetchHit 命中内存回环(出流不二次下载)", async () => {
    seedSong("cg-d1");
    candidates = [CAND_GOOD];
    stubFetchByMarker();
    const hit = await findFallbackStream("cg-d1", "恋人", "李荣浩", "黑马", 275, PROVIDER, "qq");
    expect(hit).toEqual({ url: "http://gm/GOODAUDIO?id=c-good", source: "netease" });
    expect(isFallbackProvisional("cg-d1")).toBe(false);
    const loopUrl = prefetchHit("cg-d1");
    expect(loopUrl).toBeTruthy();
    expect(loopUrl).toContain("/rest/membuf/");
  });

  it("A unverified：整曲校验取流失败 ⇒ 本次放行出流，但不落库、不写正缓存，仅 60s 临时记录", async () => {
    seedSong("cg-a1", { url: "http://orig/broken.mp3" });
    candidates = [CAND_GOOD];
    stubProbeOkFullFail("GOODAUDIO");
    const row = db.select().from(songs).where(eq(songs.id, "cg-a1")).get() as any;
    const out = await ensurePlayableStream(row);
    expect(out).toBe("http://gm/GOODAUDIO?id=c-good");
    expect(isFallbackProvisional("cg-a1")).toBe(true);
    expect(CANDIDATE_PROVISIONAL_TTL_MS).toBe(60 * 1000);
    // 不写回 songs.url
    const after = db.select().from(songs).where(eq(songs.id, "cg-a1")).get() as any;
    expect(after.url).toBe("http://orig/broken.mp3");
    // 60s 后临时记录过期 ⇒ 下次请求重新验证
    const realNow = Date.now;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + CANDIDATE_PROVISIONAL_TTL_MS + 1);
    try {
      expect(isFallbackProvisional("cg-a1")).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("A unverified 空直链兜底：返回可播 URL 但本次不写回 songs.url", async () => {
    seedSong("cg-a2", { url: "" });
    candidates = [CAND_GOOD];
    stubProbeOkFullFail("GOODAUDIO");
    const row = db.select().from(songs).where(eq(songs.id, "cg-a2")).get() as any;
    const url = await resolveEmptyUrlStream(row);
    expect(url).toBe("http://gm/GOODAUDIO?id=c-good");
    expect(isFallbackProvisional("cg-a2")).toBe(true);
    const after = db.select().from(songs).where(eq(songs.id, "cg-a2")).get() as any;
    expect(after.url).toBe("");
  });

  it("E rejected 统一登记 URL 冷却(10min)：冷却期内候选跳过、updateSongUrl 拒绝写回、清缓存同步清冷却", async () => {
    seedSong("cg-e1", { url: "" });
    candidates = [CAND_WRONG];
    stubFetchByMarker();
    const wrongUrl = "http://gm/WRONGAUDIO?id=c-wrong";

    expect(await findFallbackStream("cg-e1", "恋人", "李荣浩", "黑马", 275, PROVIDER, "qq")).toBeNull();
    expect(isUrlInCooldown(wrongUrl)).toBe(true);
    expect(getCachedPlayability("cg-e1")).toBe("unplayable");

    // 清掉内存负缓存后重试：冷却期内候选直接跳过（不 probe、不整曲下载）
    clearFallbackCache("cg-e1");
    fetchCalls.length = 0;
    expect(await findFallbackStream("cg-e1", "恋人", "李荣浩", "黑马", 275, PROVIDER, "qq")).toBeNull();
    expect(fetchCalls.some((u) => u.includes("WRONGAUDIO"))).toBe(false);

    // updateSongUrl 拒绝写回冷却期内 URL；非冷却 URL 正常写回
    expect(updateSongUrl("cg-e1", wrongUrl)).toBe(false);
    expect((db.select().from(songs).where(eq(songs.id, "cg-e1")).get() as any).url).toBe("");
    expect(updateSongUrl("cg-e1", "http://gm/GOODAUDIO?id=c-good")).toBe(true);
    expect((db.select().from(songs).where(eq(songs.id, "cg-e1")).get() as any).url).toBe("http://gm/GOODAUDIO?id=c-good");

    // clearStreamFallbackCache 一并清空冷却
    clearStreamFallbackCache();
    expect(isUrlInCooldown(wrongUrl)).toBe(false);
  });

  it("E 探针明确 gone(404)：同样登记 URL 冷却，后续候选直接跳过", async () => {
    seedSong("cg-e2", { url: "" });
    candidates = [{ ...CAND_GOOD, id: "c-gone", marker: "DEAD404" }];
    vi.stubGlobal("fetch", async (input: any) => {
      const url = String(typeof input === "string" ? input : input?.url);
      fetchCalls.push(url);
      return new Response("not found", { status: 404, headers: { "content-type": "text/html" } });
    });
    expect(await findFallbackStream("cg-e2", "恋人", "李荣浩", "黑马", 275, PROVIDER, "qq")).toBeNull();
    const deadUrl = "http://gm/DEAD404?id=c-gone";
    expect(isUrlInCooldown(deadUrl)).toBe(true);
    clearFallbackCache("cg-e2");
    fetchCalls.length = 0;
    expect(await findFallbackStream("cg-e2", "恋人", "李荣浩", "黑马", 275, PROVIDER, "qq")).toBeNull();
    expect(fetchCalls.some((u) => u.includes("DEAD404"))).toBe(false);
  });

  it("E URL 冷却 TTL：默认 10 分钟，到期自动过期", () => {
    const url = "http://gm/cooldown-ttl.mp3";
    markUrlDead(url);
    expect(URL_DEAD_COOLDOWN_MS).toBe(10 * 60 * 1000);
    expect(isUrlInCooldown(url)).toBe(true);
    const realNow = Date.now;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + URL_DEAD_COOLDOWN_MS + 1);
    try {
      expect(isUrlInCooldown(url)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("B priorityPluginWindow：每项保底 5s prep + 2s probe/闸门预留，最后一项拿走 2s 预留，剩余≤2s 不启动", () => {
    expect(PRIORITY_MIN_PLUGIN_MS).toBe(5000);
    expect(PRIORITY_PROBE_RESERVE_MS).toBe(2000);
    // 两项:第一项最多 15 - 5(后续保底) - 2(预留) = 8s(prep 6s)，剩余 7s 给最后一项
    expect(priorityPluginWindow(15000, 1)).toEqual({ pluginMs: 8000, prepMs: 6000 });
    // 最后一项把 2s 预留也划给自己
    expect(priorityPluginWindow(7000, 0)).toEqual({ pluginMs: 7000, prepMs: 5000 });
    // 剩余不足 2s(含等于)不再启动新插件
    expect(priorityPluginWindow(2000, 0)).toBeNull();
    expect(priorityPluginWindow(2001, 0)).toEqual({ pluginMs: 2001, prepMs: 1 });
    // 预算不足以让所有后续都保底 5s 时，当前项仍至少拿到保底窗口，避免被无效条目饿死
    expect(priorityPluginWindow(15000, 2)).toEqual({ pluginMs: 7000, prepMs: 5000 });
  });
});
