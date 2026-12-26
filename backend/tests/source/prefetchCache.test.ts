// ==================== 下一首预缓冲(prefetchCache)回归守卫 ====================
//
// 第一优先级是「绝不能影响正在播放的流」。本文件按这条主线组织:
//   ① 命中后不再触发上游取流(预取真的被用上了,且播放路径更短);
//   ② 正在播的 membuf 条目不会被预取顶掉(驱逐策略双向变异);
//   ③ 预取与播放不共用 single-flight(红线:播放请求不得继承预取的 cfg);
//   ④ 五道闸门各自生效(不做无意义的预取);
//   ⑤ 取流失败全静默(不抛、不写 streamFallback 可播性缓存);
//   ⑥ 出流与预取对同一首歌推导出完全相同的 url + headers;
//   ⑦ 完整性判官:试听片段/假成功(HTML 错误页)/过小文件/标签身份矛盾
//      ⇒ 不登记预取 + 记无源负缓存(命中持久化坏链时清 songs.url);
//      无基准/标签缺失/差值未超判死线/开关关闭 ⇒ 一律放过。
//      2026-12-25 起双向绝对差:metadata 默认 2s、码率推算默认 10s(可配)。
//   ⑧ 判官组内换源:首选行判死 ⇒ 试同组其他网络源(双写索引),全部判死才把队列行
//      也标负缓存(judgePlayable 按队列行 id 判跳);有候选没评估 ⇒ 不标队列行。
//   ⑨ 配置走 settings(UI「媒体获取」页保存即生效):enabled/lookahead/maxAltSources/delta。
//   ⑩ 适应度函数:预取/播放路径边界——红线 2「绝不动播放路径的超时」的源码/常量/方向锁
//      + 单次覆写行为锁(③ 是红线 1 的行为锁,本组补红线 2;报告 §7「路径隔离」行)。
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { sqlite } from "../../src/db/index.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PREFETCH_CANDIDATE_DEADLINE_MS,
  PREFETCH_CANDIDATE_STALL_MS,
  PREFETCH_DEADLINE_MS,
  PREFETCH_LOOKAHEAD,
  PREFETCH_STALL_MS,
  bindLoopbackBase,
  prefetchAliasesForTest,
  prefetchBucketsForTest,
  prefetchHit,
  prefetchSong,
  prefetchStats,
  prefetchToken,
  prefetchUpcoming,
  registerVerifiedMemBuffer,
  releasePrefetchBucket,
  resetPrefetchForTest,
} from "../../src/services/source/prefetchCache.js";
import { judgeBuffer } from "../../src/services/contentJudge/judge.js";
import { getRealTagsAnchor } from "../../src/services/contentJudge/anchor.js";
import {
  bufferedInFlightBytes,
  fetchSongWithRetryWindow,
  MEM_STREAM_TTL_MS,
  registerMemStream,
  resetMemStreamsForTest,
  resetRetryLoopsForTest,
  resolveMemStream,
  retryLoopKeysForTest,
  STREAM_BUFFER_STALL_MS,
  STREAM_BUFFER_TOTAL_TIMEOUT_MS,
  sweepMemStreams,
} from "../../src/services/source/bufferedFetch.js";
import { resolveNetworkInput } from "../../src/services/source/networkInput.js";
import { clearPreferredWebProbeCache } from "../../src/services/source/preferredSource.js";
import { getCachedPlayability, markUnplayable, clearStreamFallbackCache, isUrlInCooldown } from "../../src/services/source/online/streamFallback.js";
import { getPrefetchSettings, resetPrefetchSettings, setPrefetchSettings } from "../../src/services/source/prefetchConfig.js";
import { resetContentJudgeSettings, setContentJudgeSettings } from "../../src/services/contentJudge/config.js";
// 出流侧的解析函数(已 export 供本文件做一致性断言):它内部走的就是与预取同一份
// networkInput 推导,这里用「真实调用 + 抓 fetch 入参」证明两边没有漂移。
import { resolveTranscodeInput } from "../../src/routes/rest/index.js";

// 播放优选 + 探活用 hoisted mock:让「组内 web→local 优选」可确定性触发(真实探活要摸
// 文件系统 / 发 HEAD)。⚠ localSourceProbe 只**部分** mock —— 保留真实的 parseSongPath,
// 否则 networkInput 的路径解析会被打断。
const ph = vi.hoisted(() => ({
  probeOk: vi.fn(async (_song: any) => true),
  active: true,
  preferLocal: true,
  fallbackToWeb: true,
}));

vi.mock("../../src/utils/localSourceProbe.js", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, probeLocalSourceOk: (song: any) => ph.probeOk(song) };
});

vi.mock("../../src/services/plugin/core/playPreference.js", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    playPreferenceActive: () => ph.active,
    preferLocalEnabled: () => ph.preferLocal,
    fallbackToWebEnabled: () => ph.fallbackToWeb,
  };
});

// music-metadata 的 parseBuffer 由本文件控制返回时长/码率（判官档 3/4 的输入）。
// fail=true 模拟「magic 认音频但 metadata 解析失败」——判官 fail-closed 判 unverifiable。
// duration=0 且 bitrate>0 ⇒ 模拟 ogg 等「duration 缺失、只有码率」的容器（规则 6 兜底路径）。
// queue 非空 ⇒ 按调用序逐次返回（换源测试用：第一个候选判死、第二个放过）。
const mm = vi.hoisted(() => ({
  duration: 200, fail: false, bitrate: 0, queue: [] as number[],
  title: "", artist: "", album: "",
}));
vi.mock("music-metadata", () => ({
  parseBuffer: async () => {
    if (mm.fail) throw new Error("mock parse failure");
    const d = mm.queue.length > 0 ? (mm.queue.shift() as number) : mm.duration;
    const common: Record<string, string> = {};
    if (mm.title) common.title = mm.title;
    if (mm.artist) common.artist = mm.artist;
    if (mm.album) common.album = mm.album;
    return { format: { duration: d, bitrate: mm.bitrate, container: "flac" }, common };
  },
}));

const MB = 1024 * 1024;
const DAV_ORIGIN = "http://127.0.0.1:18777";

// ---------------- 库内行 ----------------
const ROW_W = { id: "pf-w", type: "local", path: "w:davsrc:/dav/a.flac", size: 5 * MB, url: null, streamHeaders: null, cachePath: null };
const ROW_L = { id: "pf-l", type: "local", path: "l:localdisk:/MUSIC/a.flac", size: 5 * MB, url: null, streamHeaders: null, cachePath: null };
// 2026-12-23:单文件上限由 100MB 放宽到 1GB(无损大文件),用 >1GB 的行验证 too-big 闸门。
const ROW_BIG = { id: "pf-big", type: "local", path: "w:davsrc:/dav/big.flac", size: 1100 * MB, url: null, streamHeaders: null, cachePath: null };
const ROW_WEB = { id: "pf-web", type: "web", path: "web:plugin:x", url: "http://up.example/1.mp3", streamHeaders: null, cachePath: null, size: 0 };
/** 判官端到端专用在线行（web）：判官只对在线平台生效。 */
const ROW_JUDGE_WEB = { id: "pf-jweb", type: "web", path: "web:plugin:j", url: "http://up.example/j.mp3", streamHeaders: null, cachePath: null, size: 0 };
/** 无时长基准的在线行（duration=0）—— 判官应保守放过。 */
const ROW_JUDGE_WEB_NODUR = { id: "pf-jweb-nodur", type: "web", path: "web:plugin:jn", url: "http://up.example/jn.mp3", streamHeaders: null, cachePath: null, size: 0 };
/** 无时长基准行（曲库 duration=0，WebDAV）—— 自有音源不判官。 */
const ROW_NODUR = { id: "pf-nodur", type: "local", path: "w:davsrc:/dav/nodur.flac", size: 5 * MB };

// ---- 同曲多源组(队列 web 行 + 组内 WebDAV 兄弟行) ----
// 复刻 240 实测:队列里是 web 行(type=web),组内兄弟是「核心曲库源」行 —— 这里用
// type=local + path `w:`(WebDAV) 复刻(resolvePreferredSong 的 alt 查询取 type∈{local,webdav},
// 而 networkInput 靠 path 前缀 `w:` 判定它是网络源)。
const GRP = "pf-grp";
const ROW_G_WEB = { id: "pf-gweb", type: "web", path: "web:plugin:x", url: "http://up.example/g.mp3", streamHeaders: null, cachePath: null, size: 0 };
const ROW_G_DAV = { id: "pf-gdav", type: "local", path: "w:davsrc:/dav/g.flac", size: 5 * MB };
/** 组内本地磁盘行(l:)—— 换源测试复刻「队列行是本地行、出流回退组内 web」的形态。 */
const ROW_G_LOCAL = { id: "pf-gloc", type: "local", path: "l:localdisk:/MUSIC/g.flac", size: 5 * MB };

// ---- 判官组内换源专用组（只含在线 web 候选，避免自有音源不判官后直接放行）----
const GRP_W = "pf-grp-web";
const ROW_GW_A = { id: "pf-gwa", type: "web", path: "web:plugin:gwa", url: "http://up.example/gwa.mp3", streamHeaders: null, cachePath: null, size: 0 };
const ROW_GW_B = { id: "pf-gwb", type: "web", path: "web:plugin:gwb", url: "http://up.example/gwb.mp3", streamHeaders: null, cachePath: null, size: 0 };
// 本地队列行 + 两条在线 web 候选（验证本地行不可用时回退在线判官）。
const GRP_WL = "pf-grp-weblocal";
const ROW_GWL_LOCAL = { id: "pf-gwloc", type: "local", path: "l:localdisk:/MUSIC/gwl.flac", size: 5 * MB };
const ROW_GWL_A = { id: "pf-gwla", type: "web", path: "web:plugin:gwla", url: "http://up.example/gwla.mp3", streamHeaders: null, cachePath: null, size: 0 };
const ROW_GWL_B = { id: "pf-gwlb", type: "web", path: "web:plugin:gwlb", url: "http://up.example/gwlb.mp3", streamHeaders: null, cachePath: null, size: 0 };
// 本地队列行 + 单条在线 web 候选（回退时无探测开销）。
const GRP_WL1 = "pf-grp-weblocal1";
const ROW_GWL1_LOCAL = { id: "pf-gwloc1", type: "local", path: "l:localdisk:/MUSIC/gwl1.flac", size: 5 * MB };
const ROW_GWL1_A = { id: "pf-gwla1", type: "web", path: "web:plugin:gwla1", url: "http://up.example/gwla1.mp3", streamHeaders: null, cachePath: null, size: 0 };

// ---------------- 假上游 ----------------
type Mode = "ok" | "500" | "html" | "tiny";
let mode: Mode = "ok";
let calls: Array<{ url: string; headers: any }> = [];
/** 第 N 次调用(1-based)返回 500;0=不启用(换源测试:制造「首个候选判死、次候选取流失败」)。 */
let failCall = 0;
/** 预取并发闸门用:为真时**所有**取流都卡住,直到 releaseFirst() 放行。 */
let blockFirst = false;
let blockers: Array<() => void> = [];
let releaseFirst: () => void = () => {};

function installFetchStub(): void {
  vi.stubGlobal("fetch", vi.fn(async (url: any, init: any) => {
    calls.push({ url: String(url), headers: init?.headers });
    if (blockFirst) {
      await new Promise<void>((r) => { blockers.push(r); });
    }
    if (mode === "500" || (failCall > 0 && calls.length === failCall)) {
      return { status: 500, headers: { get: () => null }, body: { cancel: async () => {} } };
    }
    let i = 0;
    // 判官专用假数据：html = 上游把错误页当 200 返回；tiny = 合法音频头但小得可怜。
    const chunks: Buffer[] =
      mode === "html"
        ? [Buffer.concat([Buffer.from('<html><body>403 Forbidden</body></html>', "utf8"), Buffer.alloc(80 * 1024, 0x20)])]
        : mode === "tiny"
          ? [Buffer.concat([Buffer.from("fLaC", "latin1"), Buffer.alloc(1024, 0)])]
          : [Buffer.concat([Buffer.from("fLaC", "latin1"), Buffer.alloc(128 * 1024, 0)])];
    return {
      status: 200,
      headers: { get: (_: string) => null },
      body: {
        getReader: () => ({
          read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true, value: undefined }),
          cancel: async () => {},
        }),
        cancel: async () => {},
      },
    };
  }));
}

beforeAll(() => {
  bindLoopbackBase(() => "http://127.0.0.1:1");
  sqlite
    .prepare("INSERT INTO media_sources (id, name, type, config) VALUES (?,?,?,?) ON CONFLICT(id) DO NOTHING")
    .run("davsrc", "dav", "webdav", JSON.stringify({ url: DAV_ORIGIN + "/dav", username: "u", password: "p" }));
  sqlite
    .prepare("INSERT INTO media_sources (id, name, type, config) VALUES (?,?,?,?) ON CONFLICT(id) DO NOTHING")
    .run("smbsrc", "smb", "smb", JSON.stringify({ host: "127.0.0.1", share: "music", username: "u", password: "p" }));
  for (const r of [ROW_W, ROW_L, ROW_BIG, ROW_WEB, ROW_JUDGE_WEB, ROW_JUDGE_WEB_NODUR]) {
    sqlite
      .prepare("INSERT INTO songs (id, title, path, type, size, duration, suffix, url) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING")
      .run(r.id, "t", r.path, r.type, r.size, 200, "flac", (r as any).url ?? null);
  }
  sqlite.prepare("UPDATE songs SET duration = 0 WHERE id = ?").run(ROW_JUDGE_WEB_NODUR.id);
  // 无基准行：duration=0（其余同 ROW_W，WebDAV 自有音源不判官）。
  sqlite
    .prepare("INSERT INTO songs (id, title, path, type, size, duration, suffix) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING")
    .run(ROW_NODUR.id, "t", ROW_NODUR.path, ROW_NODUR.type, ROW_NODUR.size, 0, "flac");
  // 同曲多源组两行(带 group_id;web 行带 url)。
  const seedGrouped = sqlite.prepare(
    "INSERT INTO songs (id, title, path, type, size, duration, suffix, group_id, url) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
  );
  seedGrouped.run(ROW_G_WEB.id, "t", ROW_G_WEB.path, ROW_G_WEB.type, 0, 200, "flac", GRP, ROW_G_WEB.url);
  seedGrouped.run(ROW_G_DAV.id, "t", ROW_G_DAV.path, ROW_G_DAV.type, ROW_G_DAV.size, 200, "flac", GRP, null);
  seedGrouped.run(ROW_G_LOCAL.id, "t", ROW_G_LOCAL.path, ROW_G_LOCAL.type, ROW_G_LOCAL.size, 200, "flac", GRP, null);
  // 判官组内换源专用组：只含两条在线 web 候选；另一组额外带本地队列行验证回退。
  seedGrouped.run(ROW_GW_A.id, "t", ROW_GW_A.path, ROW_GW_A.type, 0, 200, "flac", GRP_W, ROW_GW_A.url);
  seedGrouped.run(ROW_GW_B.id, "t", ROW_GW_B.path, ROW_GW_B.type, 0, 200, "flac", GRP_W, ROW_GW_B.url);
  seedGrouped.run(ROW_GWL_LOCAL.id, "t", ROW_GWL_LOCAL.path, ROW_GWL_LOCAL.type, ROW_GWL_LOCAL.size, 200, "flac", GRP_WL, null);
  seedGrouped.run(ROW_GWL_A.id, "t", ROW_GWL_A.path, ROW_GWL_A.type, 0, 200, "flac", GRP_WL, ROW_GWL_A.url);
  seedGrouped.run(ROW_GWL_B.id, "t", ROW_GWL_B.path, ROW_GWL_B.type, 0, 200, "flac", GRP_WL, ROW_GWL_B.url);
  seedGrouped.run(ROW_GWL1_LOCAL.id, "t", ROW_GWL1_LOCAL.path, ROW_GWL1_LOCAL.type, ROW_GWL1_LOCAL.size, 200, "flac", GRP_WL1, null);
  seedGrouped.run(ROW_GWL1_A.id, "t", ROW_GWL1_A.path, ROW_GWL1_A.type, 0, 200, "flac", GRP_WL1, ROW_GWL1_A.url);
});

beforeEach(() => {
  resetPrefetchForTest();
  resetMemStreamsForTest();
  resetRetryLoopsForTest();
  clearStreamFallbackCache(); // 判官写的负缓存跨用例会污染
  clearPreferredWebProbeCache(); // 组内 web 探测短记忆跨用例会污染
  // 判官永久开启：机制用例默认假音频带真实标签（title/artist = t/a，与种子行一致）；
  // 无标签永久拒绝在 ⑦-I (c)(h) 单独覆盖。
  resetContentJudgeSettings();
  installFetchStub();
  calls = [];
  mode = "ok";
  failCall = 0;
  blockFirst = false;
  blockers = [];
  releaseFirst = () => {
    const bs = blockers.splice(0);
    for (const fn of bs) fn();
  };
  ph.probeOk.mockReset();
  ph.probeOk.mockImplementation(async () => true);
  ph.active = true;
  ph.preferLocal = true;
  ph.fallbackToWeb = true;
  mm.duration = 200;
  mm.fail = false;
  mm.bitrate = 0;
  mm.queue = [];
  mm.title = "t";
  mm.artist = "a";
  mm.album = "";
  // 判死清坏链会改写 songs.url/source_data:每用例回到初始种子状态,避免跨用例污染。
  sqlite.prepare("UPDATE songs SET url = ?, source_data = NULL WHERE id = ?").run(ROW_G_WEB.url, ROW_G_WEB.id);
  sqlite.prepare("UPDATE songs SET url = ?, source_data = NULL WHERE id = ?").run(null, ROW_WEB.id);
  sqlite.prepare("UPDATE songs SET url = ?, source_data = NULL WHERE id = ?").run(ROW_JUDGE_WEB.url, ROW_JUDGE_WEB.id);
  sqlite.prepare("UPDATE songs SET url = ?, source_data = NULL WHERE id = ?").run(ROW_JUDGE_WEB_NODUR.url, ROW_JUDGE_WEB_NODUR.id);
  sqlite.prepare("UPDATE songs SET url = ?, source_data = NULL WHERE id = ?").run(ROW_GW_A.url, ROW_GW_A.id);
  sqlite.prepare("UPDATE songs SET url = ?, source_data = NULL WHERE id = ?").run(ROW_GW_B.url, ROW_GW_B.id);
  sqlite.prepare("UPDATE songs SET url = ?, source_data = NULL WHERE id = ?").run(ROW_GWL_A.url, ROW_GWL_A.id);
  sqlite.prepare("UPDATE songs SET url = ?, source_data = NULL WHERE id = ?").run(ROW_GWL_B.url, ROW_GWL_B.id);
  sqlite.prepare("UPDATE songs SET url = ?, source_data = NULL WHERE id = ?").run(ROW_GWL1_A.url, ROW_GWL1_A.id);
  sqlite.prepare("DELETE FROM songs WHERE id IN ('pf-dead-url','pf-keep-url','pf-tagless')").run();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.MEMBUF_MAX_ENTRIES;
  delete process.env.STREAM_BUFFER_BUDGET_MB;
  delete process.env.PREFETCH_INTEGRITY_DELTA_SEC;
  delete process.env.PREFETCH_INTEGRITY_DELTA_SEC_BITRATE;
  delete process.env.PREFETCH_INTEGRITY_OFF;
  resetContentJudgeSettings();
});

/** 轮询等待条件成立(不用 vi.waitUntil,避免版本差异;超时即失败)。 */
async function waitFor(cond: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("waitFor 超时");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** 等预取器彻底静默(无在途/无排队)后再断言「没有取流」。 */
async function quiesce(): Promise<void> {
  await waitFor(() => {
    const s = prefetchStats();
    return s.running === 0 && s.inflight === 0 && s.queued === 0;
  });
  await new Promise((r) => setTimeout(r, 30)); // 给「本就不该发生」的取流留出反悔窗口
}

describe("① 预取命中 ⇒ /rest/stream 不再触发上游取流", () => {
  it("命中后 resolveTranscodeInput 直接回 membuf 回环 URL,上游 fetch 次数不再增加", async () => {
    await prefetchSong(ROW_W.id);
    expect(calls.length).toBe(1); // 预取取了一次
    expect(calls[0].url).toBe(DAV_ORIGIN + "/dav/a.flac");

    const hit = prefetchHit(ROW_W.id);
    expect(hit).toBeTruthy();
    expect(hit!.startsWith("http://127.0.0.1:1/rest/membuf/")).toBe(true);

    const src = await resolveTranscodeInput({}, ROW_W, { buffering: true });
    expect(src?.source).toBe(hit);
    // 关键断言:播放路径没有再打上游(没有「整曲缓冲」那一步)。
    expect(calls.length).toBe(1);
  });

  it("预取条目被清扫回收后,索引同步失效(不会返回一个 403 的死 token)", async () => {
    await prefetchSong(ROW_W.id);
    const token = prefetchToken(ROW_W.id)!;
    expect(token).toBeTruthy();
    const stale = prefetchHit(ROW_W.id)!;
    // 模拟 sweepMemStreams 把条目清掉(TTL / 总字节上限都可能触发)。
    resetMemStreamsForTest();
    expect(prefetchToken(ROW_W.id)).toBeNull();
    expect(prefetchHit(ROW_W.id)).toBeNull();

    // 未命中 ⇒ 回落到既有行为:播放路径**照常自己取流**(而不是返回那个已经失效的回环 URL)。
    const src = await resolveTranscodeInput({}, ROW_W, { buffering: true });
    expect(calls.length).toBe(2);
    expect(src?.source).toContain("/rest/membuf/"); // 这次是播放路径自己缓冲出来的新 token
    expect(src?.source).not.toBe(stale);
  });
});

describe("② 正在播的 membuf 条目不会被驱逐(双向变异)", () => {
  it("注册表满且全部条目都在被消费 ⇒ 放弃登记,不踢任何在用条目", () => {
    // 双向变异:把驱逐改回「按插入序删最旧」后,下面第一个断言(live1 仍在)必然变红。
    process.env.MEMBUF_MAX_ENTRIES = "3";
    const live1 = registerMemStream(Buffer.alloc(1 * MB));
    resolveMemStream(live1); // 正在被 ffmpeg 读 ⇒ pinned
    const live2 = registerMemStream(Buffer.alloc(1 * MB));
    resolveMemStream(live2);
    const live3 = registerMemStream(Buffer.alloc(1 * MB));
    resolveMemStream(live3);

    const overflow = registerMemStream(Buffer.alloc(1 * MB));
    expect(overflow).toBe(""); // 放弃登记(返回空串)
    expect(resolveMemStream(live1)).not.toBeNull(); // 最旧的那条仍在 —— 旧策略会把它踢掉
    expect(resolveMemStream(live2)).not.toBeNull();
    expect(resolveMemStream(live3)).not.toBeNull();
  });

  it("有预取条目可腾位 ⇒ 优先驱逐预取条目,正在播的那条不动", () => {
    process.env.MEMBUF_MAX_ENTRIES = "2";
    const live = registerMemStream(Buffer.alloc(1 * MB));
    resolveMemStream(live); // 正在播
    const prefetched = registerMemStream(Buffer.alloc(1 * MB), undefined, { songId: "x", prefetched: true });

    const fresh = registerMemStream(Buffer.alloc(1 * MB));
    expect(fresh).not.toBe("");
    expect(resolveMemStream(live)).not.toBeNull(); // 正在播的保住了
    expect(resolveMemStream(prefetched)).toBeNull(); // 被踢的是预取那条
  });
});

describe("③ 预取与播放不共用 single-flight", () => {
  it("预取不进 fetchSongWithRetryWindow 的共享循环表,且只尝试一次(retries:0)", async () => {
    mode = "500";
    await prefetchSong(ROW_W.id);
    // 红线:预取绝不能占用播放路径的 single-flight key(`song:${songId}`)。
    expect(retryLoopKeysForTest()).toEqual([]);
    // 后台预取不走「瞬时错误重试」(retries:0)—— 失败一次即放弃,绝不长时间占着上游。
    expect(calls.length).toBe(1);

    // 播放路径自己的 single-flight 仍然照常工作(没被预取污染)。
    mode = "ok";
    const r = await fetchSongWithRetryWindow(`song:${ROW_W.id}`, DAV_ORIGIN + "/dav/a.flac", {}, { retries: 0, deadlineMs: 2000 });
    expect(r.ok).toBe(true);
    expect(calls.length).toBe(2);
  });
});

describe("④ 五道闸门", () => {
  it("l: 本地磁盘行不预取(它根本不走 membuf)", async () => {
    await prefetchSong(ROW_L.id);
    await quiesce();
    expect(calls.length).toBe(0);
    expect(prefetchHit(ROW_L.id)).toBeNull();
  });

  it("单曲超过 STREAM_BUFFER_MAX_MB(1GB)不预取(必然 too-big)", async () => {
    await prefetchSong(ROW_BIG.id);
    await quiesce();
    expect(calls.length).toBe(0);
    expect(prefetchHit(ROW_BIG.id)).toBeNull();
  });

  it("预算闸门:在途+预估 > 全局预算 × 0.5 ⇒ 放弃(给正在播的留一半)", async () => {
    process.env.STREAM_BUFFER_BUDGET_MB = "1"; // 1MB ⇒ 闸门阈值 0.5MB;本曲 5MB
    await prefetchSong(ROW_W.id);
    await quiesce();
    expect(calls.length).toBe(0);
    expect(prefetchHit(ROW_W.id)).toBeNull();
    expect(bufferedInFlightBytes()).toBe(0);
  });

  it("同曲去重:已在索引里 / 已在途 ⇒ 不重复取", async () => {
    await prefetchSong(ROW_W.id);
    expect(calls.length).toBe(1);
    await prefetchSong(ROW_W.id); // 已缓存
    expect(calls.length).toBe(1);
  });

  it("并发闸门:并发上限=2,第三路排队(前两路并行取流)", async () => {
    // 2026-12-01:并发 1→2(用户拍板,下一首 + 再下一首并行);
    // 2026-12-16:默认并发改回 1,本用例要测并发 2 的闸门 ⇒ 显式设置。
    setPrefetchSettings({ concurrency: 2 });
    // 两路都卡住上游时,第三路必须**还在排队**、没有发起取流。
    const second = { id: "pf-w2", type: "local", path: "w:davsrc:/dav/b.flac", size: 5 * MB };
    const third = { id: "pf-w3", type: "local", path: "w:davsrc:/dav/c.flac", size: 5 * MB };
    const ins = sqlite.prepare(
      "INSERT INTO songs (id, title, path, type, size, duration, suffix) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
    );
    ins.run(second.id, "t", second.path, second.type, second.size, 200, "flac");
    ins.run(third.id, "t", third.path, third.type, third.size, 200, "flac");

    blockFirst = true;
    const p1 = prefetchSong(ROW_W.id);
    await waitFor(() => calls.length === 1); // 第一路已打到上游(此刻被闸门卡住)
    const p2 = prefetchSong(second.id);
    await waitFor(() => calls.length === 2); // 第二路也起飞 —— 并发 2,不是串行
    const p3 = prefetchSong(third.id);
    await new Promise((r) => setTimeout(r, 80));
    expect(calls.length).toBe(2); // 第三路没起飞 —— 超出并发上限
    expect(prefetchStats().queued).toBe(1);

    blockFirst = false; // 后续(第三路)不再卡住
    releaseFirst();
    await Promise.all([p1, p2, p3]); // p3 排队时立即 resolve,这里主要等前两路
    await waitFor(() => calls.length === 3); // 第三路在空出槽位后才跟上
    await quiesce();
    expect(calls.length).toBe(3);
    expect(prefetchStats()).toEqual({ cached: 3, inflight: 0, queued: 0, running: 0 });
    resetPrefetchSettings();
  });
});

describe("⑤ 预取失败全静默", () => {
  it("上游 500:不抛错、不写可播性缓存、调用方行为不变", async () => {
    mode = "500";
    await expect(prefetchSong(ROW_W.id)).resolves.toBeUndefined();
    expect(prefetchHit(ROW_W.id)).toBeNull();
    // 「慢 / 取不到」绝不能被写成「无源」—— 那是 PreProbe 的地盘,混进去客户端会白跳歌。
    expect(getCachedPlayability(ROW_W.id)).toBe("unknown");
    expect(prefetchStats().running).toBe(0);
  });

  it("prefetchUpcoming 内部异常不外溢(队列写入路径不得被预取污染)", () => {
    expect(() => prefetchUpcoming(undefined, PREFETCH_LOOKAHEAD)).not.toThrow();
    expect(() => prefetchUpcoming({ items: [], currentIndex: -1, playMode: "order" }, PREFETCH_LOOKAHEAD)).not.toThrow();
  });
});

describe("⑥ 出流与预取的 URL 推导完全一致 + 尊重洗牌顺序", () => {
  it("resolveTranscodeInput 交给取流层的 url+headers = resolveNetworkInput 的结果", async () => {
    const expected = await resolveNetworkInput(ROW_W);
    expect(expected).not.toBeNull();

    await resolveTranscodeInput({}, ROW_W, { buffering: true });

    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe(expected!.url);
    expect(calls[0].headers).toEqual(expected!.headers);
  });

  it("web 行同样一致(带 streamHeaders 时)", async () => {
    sqlite
      .prepare("UPDATE songs SET url = ?, stream_headers = ? WHERE id = ?")
      .run("http://up.example/1.mp3", '{"Referer":"http://ref.example/"}', ROW_WEB.id);
    const expected = await resolveNetworkInput({ ...ROW_WEB, streamHeaders: '{"Referer":"http://ref.example/"}' });
    await resolveTranscodeInput({}, { ...ROW_WEB, streamHeaders: '{"Referer":"http://ref.example/"}' }, { buffering: true });
    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe(expected!.url);
    expect(calls[0].headers).toEqual(expected!.headers);
  });

  it("order 模式:预取的是 currentIndex+1 那一首(shuffle 序列为空时按序)", async () => {
    prefetchUpcoming(
      { items: [{ songId: ROW_L.id }, { songId: ROW_W.id }], currentIndex: 0, playMode: "order" },
      PREFETCH_LOOKAHEAD,
    );
    await waitFor(() => calls.length > 0);
    await quiesce();
    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe(DAV_ORIGIN + "/dav/a.flac"); // ROW_W(下标 1),不是 ROW_L
  });

  it("shuffle 模式:按服务端洗牌序列预取,而不是 currentIndex+1", async () => {
    // shuffleOrder=[1,0]、shufflePos=0 ⇒ 序列里的下一个位置是 order[1]=0 ⇒ ROW_L(本地行)。
    // 若实现错用 currentIndex+1,会去取 ROW_W(天翼行)⇒ 下面 calls 断言必然变红。
    prefetchUpcoming(
      {
        items: [{ songId: ROW_L.id }, { songId: ROW_W.id }],
        currentIndex: 0,
        playMode: "shuffle",
        shuffleOrder: [1, 0],
        shufflePos: 0,
      },
      PREFETCH_LOOKAHEAD,
    );
    await quiesce();
    expect(calls.length).toBe(0); // 预取的是 ROW_L(本地行)⇒ 被源类型闸门拦下,零取流
  });
});

describe("⑦ 预取按解析后的优选源 id 登记(同曲多源组 id 错位修复)", () => {
  it("(a) 队列 web 行 + 组内 WebDAV 兄弟行 ⇒ 条目登记在解析后 id 上", async () => {
    await prefetchSong(ROW_G_WEB.id);
    // 预取打的是**兄弟行**的上游(不是队列 web 行的 url)。
    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe(DAV_ORIGIN + "/dav/g.flac");

    // 索引登记在解析后的兄弟 id 上 —— 出流侧 prefetchHit(resolvedId) 必须命中。
    expect(prefetchToken(ROW_G_DAV.id)).toBeTruthy();
    expect(prefetchHit(ROW_G_DAV.id)).toContain("/rest/membuf/");
    // 2026-12-01:队列 webId 经**别名**命中也成立 —— 泵拿到的 sid 常是队列行 id
    // (索引仍登记在解析后 id 上,只是查询会顺着 alias 找过去)。
    expect(prefetchHit(ROW_G_WEB.id)).toContain("/rest/membuf/");

    // 出流真实入口(拿的是解析后的行)命中 ⇒ 零上游。
    const src = await resolveTranscodeInput({}, { ...ROW_G_DAV }, { buffering: true });
    expect(src?.source).toBe(prefetchHit(ROW_G_DAV.id));
    expect(calls.length).toBe(1);
  });

  it("(b) 无 groupId ⇒ 走原路径,key 与行为逐字不变(解析 id == 队列 id)", async () => {
    await prefetchSong(ROW_W.id);
    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe(DAV_ORIGIN + "/dav/a.flac");
    expect(prefetchToken(ROW_W.id)).toBeTruthy();
    expect(prefetchHit(ROW_W.id)).toContain("/rest/membuf/");
    expect(prefetchAliasesForTest()).toEqual([[ROW_W.id, ROW_W.id]]); // 别名自指 = 原行为
  });

  it("(c) 同一队列 id 触发两次 ⇒ 只抓一次(别名去重)", async () => {
    await prefetchSong(ROW_G_WEB.id);
    expect(calls.length).toBe(1);
    await prefetchSong(ROW_G_WEB.id); // 经别名命中已缓存
    expect(calls.length).toBe(1);
  });

  it("(d) 解析后条目被回收 ⇒ 别名同步清理(不悬空),且可重新预取", async () => {
    await prefetchSong(ROW_G_WEB.id);
    expect(prefetchAliasesForTest()).toEqual([[ROW_G_WEB.id, ROW_G_DAV.id]]);

    resetMemStreamsForTest(); // 模拟 sweepMemStreams 回收条目
    expect(prefetchToken(ROW_G_DAV.id)).toBeNull();
    expect(prefetchAliasesForTest()).toEqual([]); // 别名随之清掉,不留悬空条目

    await prefetchSong(ROW_G_WEB.id); // 无悬空别名 ⇒ 正确重新预取
    expect(calls.length).toBe(2);
    expect(prefetchAliasesForTest()).toEqual([[ROW_G_WEB.id, ROW_G_DAV.id]]);
  });
});

// ==================== ⑦ 完整性判官（试听片段 / 假成功 / 过小文件） ====================
describe("⑦ 完整性判官", () => {
  it("(a) 试听片段:实际 30s vs 曲库 200s ⇒ 判死:不登记预取 + 记无源负缓存", async () => {
    mm.duration = 30; // 平台只给 30 秒
    await prefetchSong(ROW_JUDGE_WEB.id);
    await quiesce();
    expect(calls.length).toBe(1); // 取流照常发生(判官在取流之后)
    expect(prefetchHit(ROW_JUDGE_WEB.id)).toBeNull(); // 不登记
    expect(getCachedPlayability(ROW_JUDGE_WEB.id)).toBe("unplayable"); // 负缓存已写
  });

  it("(b) 差值 ≤2s 放过(198 vs 200):正常登记", async () => {
    mm.duration = 198;
    await prefetchSong(ROW_JUDGE_WEB.id);
    await quiesce();
    expect(prefetchHit(ROW_JUDGE_WEB.id)).not.toBeNull();
    expect(getCachedPlayability(ROW_JUDGE_WEB.id)).toBe("unknown");
  });

  it("(c) 无基准(曲库 duration=0):再短也不杀", async () => {
    mm.duration = 30;
    await prefetchSong(ROW_JUDGE_WEB_NODUR.id);
    await quiesce();
    expect(prefetchHit(ROW_JUDGE_WEB_NODUR.id)).not.toBeNull();
    expect(getCachedPlayability(ROW_JUDGE_WEB_NODUR.id)).toBe("unknown");
  });

  it("(d) 假成功:上游把 HTML 错误页当 200 ⇒ magic 档判死", async () => {
    mode = "html";
    await prefetchSong(ROW_JUDGE_WEB.id);
    await quiesce();
    expect(prefetchHit(ROW_JUDGE_WEB.id)).toBeNull();
    expect(getCachedPlayability(ROW_JUDGE_WEB.id)).toBe("unplayable");
  });

  it("(e) 过小文件(1KB,期望 200s):硬算术下界判死 too-small-hard ⇒ 记负缓存、不重试(2026-10-27)", async () => {
    // 1KB 连 32kbps 地板都装不下 200s(需 800KB)⇒「残缺」是硬结论,不再走
    // 「重试一次、不记负缓存」的宽待 —— 那套宽待只配给「装得下、只是这次拿少了」。
    mode = "tiny";
    await prefetchSong(ROW_JUDGE_WEB.id);
    await quiesce();
    expect(calls.length).toBe(1); // 硬判死,不再有第二轮重试
    expect(prefetchHit(ROW_JUDGE_WEB.id)).toBeNull();
    expect(getCachedPlayability(ROW_JUDGE_WEB.id)).toBe("unplayable");
  });

  it("(e2) 过小文件但装得下期望时长(无基准行):重试一次后仍 too-small ⇒ 按判死记负缓存(2026-12-25 fail-closed)", async () => {
    mode = "tiny";
    await prefetchSong(ROW_JUDGE_WEB_NODUR.id);
    await quiesce();
    expect(calls.length).toBe(2); // 首抓 + 重试一次
    expect(prefetchHit(ROW_JUDGE_WEB_NODUR.id)).toBeNull();
    expect(getCachedPlayability(ROW_JUDGE_WEB_NODUR.id)).toBe("unplayable");
  });

  it("(f) env PREFETCH_INTEGRITY_OFF=1 已失效:判官永久开启,试听片段仍判死并记不可播负缓存", async () => {
    process.env.PREFETCH_INTEGRITY_OFF = "1";
    mm.duration = 30;
    await prefetchSong(ROW_JUDGE_WEB.id);
    await quiesce();
    expect(prefetchHit(ROW_JUDGE_WEB.id)).toBeNull();
    expect(getCachedPlayability(ROW_JUDGE_WEB.id)).toBe("unplayable");
  });

  it("(g) 判死线可调:delta=300 时 30s 片段不再判死", async () => {
    process.env.PREFETCH_INTEGRITY_DELTA_SEC = "300";
    mm.duration = 30;
    await prefetchSong(ROW_JUDGE_WEB.id);
    await quiesce();
    expect(prefetchHit(ROW_JUDGE_WEB.id)).not.toBeNull();
  });

  it("(h) markUnplayable 负缓存带 TTL(统一 2h,2026-10-27):5min 后仍 unplayable,越过 2h 自动复活", async () => {
    vi.useFakeTimers();
    try {
      markUnplayable("pf-w");
      expect(getCachedPlayability("pf-w")).toBe("unplayable");
      vi.advanceTimersByTime(5 * 60 * 1000 + 1000); // 旧固定 5min 已过 ⇒ 仍 unplayable(防回退钉子)
      expect(getCachedPlayability("pf-w")).toBe("unplayable");
      vi.advanceTimersByTime(2 * 60 * 60 * 1000); // 越过统一 TTL
      expect(getCachedPlayability("pf-w")).toBe("unknown");
    } finally {
      vi.useRealTimers();
    }
  });

  it("(i) parseBuffer 解析失败(magic 是音频但 metadata 认不出):fail-closed 判死(unverifiable)", async () => {
    mm.fail = true;
    await prefetchSong(ROW_JUDGE_WEB.id);
    await quiesce();
    expect(prefetchHit(ROW_JUDGE_WEB.id)).toBeNull();
    expect(getCachedPlayability(ROW_JUDGE_WEB.id)).toBe("unplayable");
  });

  it("(j) WebDAV 自有音源不走判官：无标签/试听片段/HTML 都直接登记预取，不写负缓存", async () => {
    mm.duration = 30;
    mm.title = "";
    mm.artist = "";
    await prefetchSong(ROW_W.id);
    await quiesce();
    expect(prefetchHit(ROW_W.id)).not.toBeNull();
    expect(getCachedPlayability(ROW_W.id)).toBe("unknown");
  });

  it("(k) SMB 自有音源不走判官：无标签/试听片段直接登记预取", async () => {
    const smbId = "pf-smb-judge-free";
    sqlite.prepare("DELETE FROM songs WHERE id = ?").run(smbId);
    sqlite.prepare(
      "INSERT INTO songs (id, title, path, type, size, duration, suffix) VALUES (?,?,?,?,?,?,?)",
    ).run(smbId, "t", "s:smbsrc:/dav/smb.flac", "smb", 5 * MB, 200, "flac");
    mm.duration = 30;
    mm.title = "";
    mm.artist = "";
    await prefetchSong(smbId);
    await quiesce();
    expect(prefetchHit(smbId)).not.toBeNull();
    expect(getCachedPlayability(smbId)).toBe("unknown");
  });
});

// ==================== ⑦-K 判官单元:两条判死线(metadata 3s / 码率推算 10s) ====================
describe("⑦-K 判官单元:两条判死线", () => {
  // 与 fetch stub 的 ok 模式同款假数据(合法 flac 头 + 128KB);parseBuffer 被 mock,内容不参与判定。
  const buf = Buffer.concat([Buffer.from("fLaC", "latin1"), Buffer.alloc(128 * 1024, 0)]);
  const BYTES = buf.length; // 131076

  it("metadata 真值路径:差 4s 判死 / 差 1s 放过(线=3s,双向)", async () => {
    mm.duration = 196; mm.bitrate = 0; // |196-200|=4 > 3
    const dead = await judgeBuffer(buf, 200);
    expect(dead.dead).toBe(true);
    expect(dead.reason).toBe("preview");
    expect(dead.via).toBe("metadata");
    mm.duration = 197; // 差 3 = 线 ⇒ 放过
    expect((await judgeBuffer(buf, 200)).dead).toBe(false);
    mm.duration = 199; // 差 1 ≤ 3 ⇒ 放过
    const ok = await judgeBuffer(buf, 200);
    expect(ok.dead).toBe(false);
  });

  it("metadata 真值路径双向:偏长差 4s 同样判死(差 3s 放过)", async () => {
    mm.duration = 204; mm.bitrate = 0;
    const v = await judgeBuffer(buf, 200);
    expect(v.dead).toBe(true);
    expect(v.reason).toBe("preview");
    expect(v.via).toBe("metadata");
    mm.duration = 203; // 偏长差 3 = 线 ⇒ 放过
    expect((await judgeBuffer(buf, 200)).dead).toBe(false);
  });

  it("码率推算路径:差 9s 放过 / 差 11s 判死(线=10s,比 metadata 宽一档)", async () => {
    mm.duration = 0; mm.bitrate = Math.round((BYTES * 8) / 191); // actual≈191s,差9 ≤10
    const ok = await judgeBuffer(buf, 200);
    expect(ok.dead).toBe(false);
    expect(ok.via).toBe("bitrate");
    mm.bitrate = Math.round((BYTES * 8) / 189); // actual≈189s,差11 >10
    const dead = await judgeBuffer(buf, 200);
    expect(dead.dead).toBe(true);
    expect(dead.reason).toBe("preview");
    expect(dead.via).toBe("bitrate");
    expect(dead.actualSec).toBeGreaterThan(100);
  });

  it("码率线 env 可调:PREFETCH_INTEGRITY_DELTA_SEC_BITRATE=10 ⇒ 差 30s 也判死", async () => {
    process.env.PREFETCH_INTEGRITY_DELTA_SEC_BITRATE = "10";
    mm.duration = 0; mm.bitrate = Math.round((BYTES * 8) / 170); // actual≈170s,差 30s
    const v = await judgeBuffer(buf, 200);
    expect(v.dead).toBe(true);
    expect(v.via).toBe("bitrate");
  });

  it("同一条数据两条线互不干扰:差 5s 时 metadata 判死、码率推算放过", async () => {
    mm.duration = 195; mm.bitrate = 0; // metadata:差 5s > 3s ⇒ 判死
    expect((await judgeBuffer(buf, 200)).dead).toBe(true);
    mm.duration = 0; mm.bitrate = Math.round((BYTES * 8) / 195); // 码率:actual≈195s,差 5s ≤ 10s ⇒ 放过
    expect((await judgeBuffer(buf, 200)).dead).toBe(false);
  });
});

// ==================== ⑦-L 码率推算路径的端到端(预取入口) ====================
describe("⑦-L 码率推算路径端到端", () => {
  it("(j) duration 缺失 + 码率推算出 30s(差 170s > 10s):判死 + 负缓存", async () => {
    mm.duration = 0;
    mm.bitrate = Math.round((131076 * 8) / 30); // actual≈30s
    await prefetchSong(ROW_JUDGE_WEB.id);
    await quiesce();
    expect(calls.length).toBe(1);
    expect(prefetchHit(ROW_JUDGE_WEB.id)).toBeNull();
    expect(getCachedPlayability(ROW_JUDGE_WEB.id)).toBe("unplayable");
  });

  it("(k) 码率推算差 8s(>2s 的 metadata 线但 ≤10s 码率线):不判死,正常登记(放宽档的核心回归)", async () => {
    mm.duration = 0;
    mm.bitrate = Math.round((131076 * 8) / 192); // actual≈192s,差 8s
    await prefetchSong(ROW_JUDGE_WEB.id);
    await quiesce();
    expect(prefetchHit(ROW_JUDGE_WEB.id)).not.toBeNull();
    expect(getCachedPlayability(ROW_JUDGE_WEB.id)).toBe("unknown");
  });
});

// ==================== ⑦-I 标签身份判定 + 判死清坏链 ====================
describe("⑦-I 标签身份判定 + 判死清坏链", () => {
  const BUF = Buffer.concat([Buffer.from("fLaC", "latin1"), Buffer.alloc(128 * 1024, 0)]);
  it("(a) 标题标签矛盾 ⇒ identity 判死(field=title)", async () => {
    mm.duration = 233; mm.bitrate = 0;
    mm.title = "未知"; mm.artist = "容祖儿";
    const v = await judgeBuffer(BUF, 233, { title: "不潮不用花钱", artist: "林俊杰" });
    expect(v.dead).toBe(true);
    expect(v.reason).toBe("identity");
    expect(v.identity).toEqual({ field: "title", expected: "不潮不用花钱", actual: "未知" });
  });
  it("(b) 标题一致、歌手矛盾 ⇒ identity 判死(field=artist)", async () => {
    mm.duration = 233; mm.bitrate = 0;
    mm.title = "未知"; mm.artist = "容祖儿";
    const v = await judgeBuffer(BUF, 233, { title: "未知", artist: "林俊杰" });
    expect(v.dead).toBe(true);
    expect(v.reason).toBe("identity");
    expect(v.identity?.field).toBe("artist");
  });
  it("(c) 无标签默认允许播放(唯一例外，仅 play)；下载仍判 tagless；其余限制仍生效", async () => {
    resetContentJudgeSettings();
    mm.duration = 233; mm.bitrate = 0;
    mm.title = ""; mm.artist = "";
    const v = await judgeBuffer(BUF, 233, { title: "不潮不用花钱", artist: "林俊杰" });
    expect(v.dead).toBe(false);
    expect(v.taglessPlayback).toBe(true);
    // 只有标题标签、缺歌手标签同样算无标签（口径 B）
    mm.title = "不潮不用花钱"; mm.artist = "";
    const vPartial = await judgeBuffer(BUF, 233, { title: "不潮不用花钱", artist: "林俊杰" });
    expect(vPartial.dead).toBe(false);
    expect(vPartial.taglessPlayback).toBe(true);
    // 其余限制仍生效：试听片段(30s vs 233s)即使无标签也判死 preview
    mm.duration = 30; mm.title = ""; mm.artist = "";
    const vPreview = await judgeBuffer(BUF, 233, { title: "不潮不用花钱", artist: "林俊杰" });
    expect(vPreview.dead).toBe(true);
    expect(vPreview.reason).toBe("preview");
    // 下载/洗版永远不认无标签播放例外
    mm.duration = 233;
    const vDl = await judgeBuffer(BUF, 233, { title: "不潮不用花钱", artist: "林俊杰" }, undefined, "download");
    expect(vDl.dead).toBe(true);
    expect(vDl.reason).toBe("tagless");
    // 关闭「无标签允许播放」后播放恢复 dead:tagless
    setContentJudgeSettings({ allowTaglessPlayback: false });
    const vStrict = await judgeBuffer(BUF, 233, { title: "不潮不用花钱", artist: "林俊杰" });
    expect(vStrict.dead).toBe(true);
    expect(vStrict.reason).toBe("tagless");
  });
  it("(d) 标题说明性括号放宽:库标题带电视剧插曲后缀,标签主标题 ⇒ 通过", async () => {
    mm.duration = 233; mm.bitrate = 0;
    mm.title = "不潮不用花钱"; mm.artist = "林俊杰";
    const v = await judgeBuffer(BUF, 233, {
      title: "不潮不用花钱（电视剧《乌鸦嘴妙女郎》插曲）", artist: "林俊杰",
    });
    expect(v.dead).toBe(false);
  });
  it("(e) 版本括号保留:库标题 Live 版,标签录音室版 ⇒ identity 判死", async () => {
    mm.duration = 233; mm.bitrate = 0;
    mm.title = "夜曲"; mm.artist = "周杰伦";
    const v = await judgeBuffer(BUF, 233, { title: "夜曲 (Live)", artist: "周杰伦" });
    expect(v.dead).toBe(true);
    expect(v.reason).toBe("identity");
    expect(v.identity?.field).toBe("title");
  });
  it("(f) 判死清坏链:命中的候选 URL == 持久化 songs.url 时清 url + 删 extra.streamSource", async () => {
    const id = "pf-dead-url";
    sqlite.prepare("DELETE FROM songs WHERE id = ?").run(id);
    sqlite.prepare(
      "INSERT INTO songs (id, title, artist, path, type, size, duration, suffix, url, source_data) VALUES (?,?,?,?,?,?,?,?,?,?)",
    ).run(id, "t", "a", "web:plugin:dead", "web", 0, 200, "mp3", "http://up.example/dead.mp3",
      JSON.stringify({ extra: { streamSource: "lx-source", content_id: "x" } }));
    mm.duration = 30; mm.bitrate = 0; mm.title = ""; mm.artist = "";
    await prefetchSong(id);
    await quiesce();
    expect(prefetchHit(id)).toBeNull();
    expect(getCachedPlayability(id)).toBe("unplayable");
    // E：预取判官所有死因统一登记 URL 级冷却(10min)
    expect(isUrlInCooldown("http://up.example/dead.mp3")).toBe(true);
    const row = sqlite.prepare("SELECT url, source_data FROM songs WHERE id = ?").get(id) as any;
    expect(row.url).toBe("");
    const sd = JSON.parse(row.source_data);
    expect(sd.extra.streamSource).toBeUndefined();
    expect(sd.extra.content_id).toBe("x"); // 其它字段不动
  });
  it("(h) 无标签允许播放默认开：登记内存预取、不写负缓存/锚点/不清直链；关闭后恢复硬拒绝", async () => {
    const id = "pf-tagless";
    sqlite.prepare("DELETE FROM songs WHERE id = ?").run(id);
    sqlite.prepare(
      "INSERT INTO songs (id, title, artist, path, type, size, duration, suffix, url) VALUES (?,?,?,?,?,?,?,?,?)",
    ).run(id, "t", "a", "web:plugin:tagless", "web", 0, 200, "mp3", "http://up.example/tagless.mp3");
    resetPrefetchForTest();
    resetContentJudgeSettings();
    mm.duration = 200; mm.bitrate = 0; mm.title = ""; mm.artist = "";
    await prefetchSong(id);
    await quiesce();
    // 默认打开：无标签允许本次内存预取播放，不写负缓存、不清直链、不登记 URL 冷却、不写锚点
    expect(prefetchHit(id)).not.toBeNull();
    expect(getCachedPlayability(id)).toBe("unknown");
    expect(isUrlInCooldown("http://up.example/tagless.mp3")).toBe(false);
    expect((sqlite.prepare("SELECT url FROM songs WHERE id = ?").get(id) as any).url).toBe("http://up.example/tagless.mp3");
    expect(getRealTagsAnchor(id)).toBeNull();

    // 关闭「无标签允许播放」后恢复硬拒绝：不登记 + 负缓存 + 清直链 + URL 冷却
    // 用新 id 隔离第一轮已完成的 memfill（同一首已完成内存字节会被预取直接复用）
    const id2 = "pf-tagless-off";
    sqlite.prepare("DELETE FROM songs WHERE id = ?").run(id2);
    sqlite.prepare(
      "INSERT INTO songs (id, title, artist, path, type, size, duration, suffix, url) VALUES (?,?,?,?,?,?,?,?,?)",
    ).run(id2, "t", "a", "web:plugin:tagless-off", "web", 0, 200, "mp3", "http://up.example/tagless-off.mp3");
    resetPrefetchForTest();
    clearStreamFallbackCache();
    setContentJudgeSettings({ allowTaglessPlayback: false });
    await prefetchSong(id2);
    await quiesce();
    expect(prefetchHit(id2)).toBeNull();
    expect(getCachedPlayability(id2)).toBe("unplayable");
    expect(isUrlInCooldown("http://up.example/tagless-off.mp3")).toBe(true);
    expect((sqlite.prepare("SELECT url FROM songs WHERE id = ?").get(id2) as any).url).toBe("");
    expect(getRealTagsAnchor(id2)).toBeNull();
    resetContentJudgeSettings();
  });

  it("(g) 判死但候选 URL 与持久化 songs.url 不同 ⇒ 不清库;相同才清", async () => {
    const id = "pf-keep-url";
    sqlite.prepare("DELETE FROM songs WHERE id = ?").run(id);
    sqlite.prepare(
      "INSERT INTO songs (id, title, artist, path, type, size, duration, suffix, url, source_data) VALUES (?,?,?,?,?,?,?,?,?,?)",
    ).run(id, "t", "a", "web:plugin:keep", "web", 0, 200, "mp3", "http://up.example/keep.mp3",
      JSON.stringify({ extra: { streamSource: "lx-source" } }));
    const sf = await import("../../src/services/source/online/streamFallback.js");
    expect(sf.clearDeadPersistedUrl(id, "http://up.example/other.mp3")).toBe(false);
    const row = sqlite.prepare("SELECT url, source_data FROM songs WHERE id = ?").get(id) as any;
    expect(row.url).toBe("http://up.example/keep.mp3");
    expect(JSON.parse(row.source_data).extra.streamSource).toBe("lx-source");
    expect(sf.clearDeadPersistedUrl(id, "http://up.example/keep.mp3")).toBe(true);
    const row2 = sqlite.prepare("SELECT url, source_data FROM songs WHERE id = ?").get(id) as any;
    expect(row2.url).toBe("");
    expect(JSON.parse(row2.source_data).extra.streamSource).toBeUndefined();
  });
});

// ==================== ⑧ 判官组内换源(先换源、全死才跳) ====================
describe("⑧ 判官组内换源", () => {
  it("(a) 首选行判死 ⇒ 换组内候选源:第二个候选抓取+登记,双写索引", async () => {
    // 本地队列行 probe 失败 ⇒ 回退组内在线候选；首候选判死、次候选放过。
    ph.probeOk.mockImplementation(async (s: any) => s?.id !== ROW_GWL_LOCAL.id);
    mm.queue = [30, 200];
    await prefetchSong(ROW_GWL_LOCAL.id);
    await quiesce();
    expect(calls.length).toBe(3); // 1 次 web 候选探测 + 2 次候选取流
    expect(new Set(calls.map((c) => c.url))).toEqual(new Set([ROW_GWL_A.url, ROW_GWL_B.url]));

    // 双写:候选 id 与解析后 id 都能命中。
    expect(prefetchHit(ROW_GWL_A.id)).toContain("/rest/membuf/");
    expect(prefetchHit(ROW_GWL_B.id)).toContain("/rest/membuf/");
    // 判死的候选记负缓存;存活候选/队列行不标。
    expect(getCachedPlayability(ROW_GWL_A.id)).toBe("unplayable");
    expect(getCachedPlayability(ROW_GWL_B.id)).toBe("unknown");
    expect(getCachedPlayability(ROW_GWL_LOCAL.id)).toBe("unknown");

    // 出流真实入口(拿的是解析后的行)命中 ⇒ 零上游。
    const src = await resolveTranscodeInput({}, { ...ROW_GWL_A }, { buffering: true });
    expect(src?.source).toBe(prefetchHit(ROW_GWL_A.id));
    expect(calls.length).toBe(3);
  });

  it("(b) 全部候选判死 ⇒ 逐个标负缓存,队列行也标(judgePlayable 才能跳)", async () => {
    ph.active = false;
    mm.queue = [30, 30]; // 两个在线候选都判死
    await prefetchSong(ROW_GW_A.id);
    await quiesce();
    expect(calls.length).toBe(2);
    expect(prefetchHit(ROW_GW_A.id)).toBeNull();
    expect(getCachedPlayability(ROW_GW_A.id)).toBe("unplayable");
    expect(getCachedPlayability(ROW_GW_B.id)).toBe("unplayable");
  });

  it("(c) 队列行是本地行(非候选)时,全判死也要标队列行 —— 否则播 30s 试听而不是跳歌", async () => {
    // 本地行 probe 失败 ⇒ resolvePreferredSong 方向 2 回退组内单条 web 行。
    ph.probeOk.mockImplementation(async (s: any) => s?.id !== ROW_GWL1_LOCAL.id);
    mm.queue = [30, 30];
    await prefetchSong(ROW_GWL1_LOCAL.id);
    await quiesce();
    expect(calls.length).toBe(1); // 本地行不抓,只抓唯一在线候选
    expect(getCachedPlayability(ROW_GWL1_A.id)).toBe("unplayable");
    // 关键:队列行(本地行,不在候选链里)也必须标 —— judgePlayable 按队列行 id 判跳。
    expect(getCachedPlayability(ROW_GWL1_LOCAL.id)).toBe("unplayable");
    expect(prefetchHit(ROW_GWL1_A.id)).toBeNull();
  });

  it("(d) 有候选没被评估(次候选取流失败)⇒ 只标判死的候选,不标队列行(未知不当死)", async () => {
    ph.probeOk.mockImplementation(async (s: any) => s?.id !== ROW_GWL_LOCAL.id);
    mm.queue = [30]; // 只有第一个候选走得到判官
    failCall = 3; // 调用1=web候选探测, 调用2=首候选判死, 调用3=次候选取流 500
    await prefetchSong(ROW_GWL_LOCAL.id);
    await quiesce();
    expect(calls.length).toBe(3);
    const deadId = calls[1].url === ROW_GWL_A.url ? ROW_GWL_A.id : ROW_GWL_B.id;
    const otherId = deadId === ROW_GWL_A.id ? ROW_GWL_B.id : ROW_GWL_A.id;
    expect(getCachedPlayability(deadId)).toBe("unplayable"); // 判死的候选照标
    expect(getCachedPlayability(otherId)).toBe("unknown");
    expect(getCachedPlayability(ROW_GWL_LOCAL.id)).toBe("unknown"); // 队列行不标:第二候选还没评估
  });

  it("(f) 组内 WebDAV 自有音源不判官：首选 WebDAV 直接放行，不因时长/无标签判死", async () => {
    mm.queue = [30, 30];
    mm.title = "";
    mm.artist = "";
    await prefetchSong(ROW_G_WEB.id);
    await quiesce();
    expect(calls.length).toBe(1);
    expect(calls[0].url).toBe(DAV_ORIGIN + "/dav/g.flac");
    expect(prefetchHit(ROW_G_DAV.id)).toContain("/rest/membuf/");
    expect(getCachedPlayability(ROW_G_DAV.id)).toBe("unknown");
  });

  it("(e) 无组单行:判死后直接负缓存,无换源行为(与旧版一致)", async () => {
    mm.duration = 30;
    await prefetchSong(ROW_JUDGE_WEB.id);
    await quiesce();
    expect(calls.length).toBe(1);
    expect(prefetchHit(ROW_JUDGE_WEB.id)).toBeNull();
    expect(getCachedPlayability(ROW_JUDGE_WEB.id)).toBe("unplayable");
  });
});

// ==================== ⑨ 配置走 settings(UI 保存即生效,不靠 env) ====================
describe("⑨ 配置走 settings", () => {
  it("(a) 旧配置 enabled=false 无法关闭判官：试听片段仍判死", async () => {
    setContentJudgeSettings({ enabled: false } as any);
    mm.duration = 30;
    await prefetchSong(ROW_JUDGE_WEB.id);
    await quiesce();
    expect(prefetchHit(ROW_JUDGE_WEB.id)).toBeNull();
    expect(getCachedPlayability(ROW_JUDGE_WEB.id)).toBe("unplayable");
    resetContentJudgeSettings();
  });

  it("(b) settings lookahead=2 ⇒ prefetchUpcoming(不传 n)预取前两首", async () => {
    const second = { id: "pf-w2", type: "local", path: "w:davsrc:/dav/b.flac", size: 5 * MB };
    sqlite
      .prepare("INSERT INTO songs (id, title, path, type, size, duration, suffix) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING")
      .run(second.id, "t", second.path, second.type, second.size, 200, "flac");
    setPrefetchSettings({ lookahead: 2 });
    // currentIndex=0 ⇒ order 模式窗口 = 下标 1、2(ROW_W + second);ROW_L(本地行)不取。
    prefetchUpcoming({
      items: [{ songId: ROW_L.id }, { songId: ROW_W.id }, { songId: second.id }],
      currentIndex: 0,
      playMode: "order",
    });
    await quiesce();
    expect(calls.length).toBe(2); // 前两首各取一次(本地行被源类型闸门拦下)
    expect(calls[0].url).toBe(DAV_ORIGIN + "/dav/a.flac");
    expect(calls[1].url).toBe(DAV_ORIGIN + "/dav/b.flac");
    resetPrefetchSettings();
  });

  it("(c) settings maxAltSources=0 ⇒ 关闭换源:组内首个判死即停", async () => {
    setPrefetchSettings({ maxAltSources: 0 });
    ph.active = false;
    mm.queue = [30, 200]; // 即使第二个候选能过,也不该去抓
    await prefetchSong(ROW_GW_A.id);
    await quiesce();
    expect(calls.length).toBe(1); // 不换源
    expect(getCachedPlayability(ROW_GW_A.id)).toBe("unplayable");
    expect(prefetchHit(ROW_GW_A.id)).toBeNull();
    expect(prefetchHit(ROW_GW_B.id)).toBeNull();
    resetPrefetchSettings();
  });

  it("(d) 判官配置即时生效:durationDeltaSec=300 ⇒ 30s 片段不判死", async () => {
    setContentJudgeSettings({ durationDeltaSec: 300 });
    mm.duration = 30;
    await prefetchSong(ROW_JUDGE_WEB.id);
    await quiesce();
    expect(prefetchHit(ROW_JUDGE_WEB.id)).not.toBeNull();
    resetContentJudgeSettings();
  });
});

// ==================== ⑦-M 判官真机场景固化(240 实测样例 + 精确边界) ====================
// 判官档 3/4 的输入是「parseBuffer 的 format」+「sniffMagic 的结论」。既有用例全用
// fLaC 假数据,漏掉两件真机上的事:
//   · 平台试听片段真实容器是 **mp4/M4A**(汽水音乐 240 实测:泪海-许茹芸 0.89MB /
//     duration=29.0017s / 256kbps,基准 298s)。sniffMagic 必须认 `ftyp` 盒才是音频,
//     否则整档 3 永远走不到(且正常 mp4/m4a 全曲会被误判 not-audio —— 比原 bug 更糟)。
//   · 两条判死线都是 `> 严格大于`,边界值(15s / 80s 恰好等于)必须放过,否则会把
//     「只短一点点」的正常歌判死。既有用例只夹了 14/16 与 79/81,这里钉精确边界。
describe("⑦-M 判官真机场景固化(240 实测样例 + 精确边界)", () => {
  // 合法 flac 假数据(与 fetch stub 的 ok 模式同款:合法 flac 头 + 128KB,内容不参与判定)。
  const FLAC_BUF = Buffer.concat([Buffer.from("fLaC", "latin1"), Buffer.alloc(128 * 1024, 0)]);

  // 真实 M4A/mp4 容器头:size(4B BE) + "ftyp" + brand。sniffMagic 靠
  // `buf.subarray(4,8) === "ftyp"` 判音频(L82),与 flac/ogg/mp3 是**并列**的一条。
  const m4aHead = Buffer.alloc(16, 0);
  m4aHead.writeUInt32BE(24, 0);
  m4aHead.write("ftyp", 4, "latin1");
  m4aHead.write("M4A ", 8, "latin1");
  const M4A_BUF = Buffer.concat([m4aHead, Buffer.alloc(200 * 1024, 0)]);

  it("(l) 汽水试听样例:mp4/M4A 容器 + duration≈29s vs 基准 298s ⇒ 走时长档判死(不是 not-audio)", async () => {
    mm.duration = 29.0017; // 240 实测原值
    mm.bitrate = 0;
    const v = await judgeBuffer(M4A_BUF, 298);
    expect(v.dead).toBe(true);
    // 关键:若 sniffMagic 收窄到只认 flac/ogg/mp3,这里会变成 "not-audio" —— 档 3 被旁路,
    // 且正常 mp4/m4a 全曲会被同一逻辑误杀。reason 必须是 preview。
    expect(v.reason).toBe("preview");
    expect(v.via).toBe("metadata");
    expect(v.actualSec).toBeCloseTo(29.0017, 3);
    expect(v.expectedSec).toBe(298);
  });

  it("(m) 同一 mp4/M4A 容器的正常全曲(296s vs 298s)不判死 —— 防 magic 收窄误杀正常 m4a", async () => {
    mm.duration = 296;
    mm.bitrate = 0;
    const v = await judgeBuffer(M4A_BUF, 298);
    expect(v.dead).toBe(false);
    expect(v.via).toBe("metadata"); // 走过了时长档,只是差值不够
  });

  it("(n) metadata 判死线精确边界:差恰 3s 放过、差 3.1s 判死(> 是严格大于)", async () => {
    mm.duration = 197; mm.bitrate = 0; // 200 - 197 = 3 ⇒ 不大于 3
    expect((await judgeBuffer(FLAC_BUF, 200)).dead).toBe(false);
    mm.duration = 196.9;               // 200 - 196.9 = 3.1 ⇒ 判死
    const dead = await judgeBuffer(FLAC_BUF, 200);
    expect(dead.dead).toBe(true);
    expect(dead.reason).toBe("preview");
    expect(dead.via).toBe("metadata");
  });

  it("(o) 码率推算判死线精确边界:差恰 10s 放过、差 10.1s 判死(放宽档只到 10)", async () => {
    const bytes = FLAC_BUF.length;
    mm.duration = 0;
    mm.bitrate = (bytes * 8) / 190;   // actual=190s,差 10 ⇒ 不大于 10 ⇒ 放过
    const ok = await judgeBuffer(FLAC_BUF, 200);
    expect(ok.dead).toBe(false);
    expect(ok.via).toBe("bitrate");
    mm.bitrate = (bytes * 8) / 189.9; // actual=189.9s,差 10.1 ⇒ 判死
    const dead = await judgeBuffer(FLAC_BUF, 200);
    expect(dead.dead).toBe(true);
    expect(dead.reason).toBe("preview");
    expect(dead.via).toBe("bitrate");
  });

  it("(p) 无基准(expectedSec≤0):直接放过,且不回带 expectedSec(dead0 的两个分支)", async () => {
    mm.duration = 1; mm.bitrate = 0; // 再短也不杀
    for (const base of [0, -1]) {
      const v = await judgeBuffer(FLAC_BUF, base);
      expect(v.dead).toBe(false);
      expect(v.expectedSec).toBeUndefined();
      expect(v.reason).toBeUndefined();
    }
    // 对照:有基准时回带 expectedSec(同一个 dead0 的另一个分支)。
    expect((await judgeBuffer(FLAC_BUF, 200)).expectedSec).toBe(200);
  });

  it("(q) parseBuffer 解析失败:fail-closed 判死 unverifiable(不带 via)", async () => {
    mm.fail = true;
    const v = await judgeBuffer(FLAC_BUF, 200);
    expect(v.dead).toBe(true);
    expect(v.reason).toBe("unverifiable");
    expect(v.via).toBeUndefined();
  });

  it("(r) 能解析出 metadata 但既无时长也无码率:信息不足 ⇒ fail-closed 判死 unverifiable", async () => {
    mm.duration = 0; mm.bitrate = 0;
    const v = await judgeBuffer(FLAC_BUF, 200);
    expect(v.dead).toBe(true);
    expect(v.reason).toBe("unverifiable");
    expect(v.via).toBeUndefined();
  });
});

// ==================== ⑧-F 换源链路边界(候选上限截断 / 双写同一 token) ====================
describe("⑧-F 换源链路边界", () => {
  it("(f) 候选上限 3:组内 5 个在线兄弟只评估 4 个(首选+3),超限的从未评估也不标负缓存", async () => {
    ph.active = false;
    const gid = "pf-grp3";
    const rows = [
      { id: "pf-g3-q", path: "web:plugin:q3", url: "http://up.example/q3.mp3" },
      { id: "pf-g3-a", path: "web:plugin:a3", url: "http://up.example/a3.mp3" },
      { id: "pf-g3-b", path: "web:plugin:b3", url: "http://up.example/b3.mp3" },
      { id: "pf-g3-c", path: "web:plugin:c3", url: "http://up.example/c3.mp3" },
      { id: "pf-g3-d", path: "web:plugin:d3", url: "http://up.example/d3.mp3" },
      { id: "pf-g3-e", path: "web:plugin:e3", url: "http://up.example/e3.mp3" },
    ];
    const ins = sqlite.prepare(
      "INSERT OR REPLACE INTO songs (id, title, path, type, size, duration, suffix, group_id, url) VALUES (?,?,?,?,?,?,?,?,?)",
    );
    for (const r of rows) ins.run(r.id, "t", r.path, "web", 0, 200, "mp3", gid, r.url);

    // 每个被评估的候选都判死 ⇒ 只应有 1(首选) + 3(换源上限) = 4 次取流。
    mm.queue = [30, 30, 30, 30, 30, 30];
    await prefetchSong("pf-g3-q");
    await quiesce();

    expect(calls.length).toBe(4); // 截断生效:不是 6
    expect(new Set(calls.map((c) => c.url)).size).toBe(4); // 4 个不同候选,没有重复抓
    expect(prefetchHit("pf-g3-q")).toBeNull(); // 全判死 ⇒ 不登记

    // 顺序无关地数:4 个被评估(全判死⇒负缓存),2 个超限从未评估(unknown)。
    const ids = rows.map((r) => r.id);
    const marked = ids.filter((id) => getCachedPlayability(id) === "unplayable");
    const untouched = ids.filter((id) => getCachedPlayability(id) === "unknown");
    expect(marked.length).toBe(4);
    expect(untouched.length).toBe(2); // 超上限的两个:知识不完整,不能把未知当死
  });

  it("(g) 换源成功时双写索引:cand.id 与 resolvedId 是同一条 token(内容只有一份)", async () => {
    ph.active = false;
    mm.queue = [30, 200]; // 首选在线候选判死,次候选放过
    await prefetchSong(ROW_GW_A.id);
    await quiesce();
    const tokA = prefetchToken(ROW_GW_A.id);
    const tokB = prefetchToken(ROW_GW_B.id);
    expect(tokA).toBeTruthy();
    expect(tokB).toBe(tokA); // 同一个 token,不是两份拷贝
    expect(prefetchHit(ROW_GW_A.id)).toBe(prefetchHit(ROW_GW_B.id));
  });
});

// ==================== ⑩ 适应度函数:预取/播放路径边界(报告 §7「路径隔离」行) ====================
//
// ③ 已用行为锁钉死红线 1「绝不共用播放路径的 single-flight」(预取后 retryLoops 为空)。
// 本组补红线 2「绝不动播放路径的超时」的可执行面——四把静态/常量锁 + 一把行为锁:
//   (a) 源码锁:预取模块非注释代码不出现播放路径 single-flight 入口(③ 的双保险);
//   (b) 源码锁:预取模块非注释代码不写播放路径超时的 env/常量——写
//       STREAM_BUFFER_STALL_MS / STREAM_BUFFER_TIMEOUT_MS env = 全局放宽播放路径,
//       是红线 2 唯一真实的违背姿势;预取要更耐心只能传单次覆写(见 (e));
//   (c) 常量锁:播放路径默认 stall/deadline 保持 10s/18s(改常量即红);
//   (d) 方向锁:预取默认(120s/30s)严格宽于播放路径——后台可以更耐心,播放保持紧;
//   (e) 行为锁:spyOn fetchWholeSongBuffered,断言预取以单次覆写传自己的
//       deadline/stall(而非播放默认),且共享循环表保持为空。
const SRC_DIR = fileURLToPath(new URL("../../src", import.meta.url));

describe("⑩ 适应度函数:预取/播放路径边界", () => {
  /** 去掉整行注释后的代码行(文件头红线注释大量提到被禁符号,不能算代码)。 */
  function codeLines(src: string): string[] {
    return src.split("\n").filter((l) => !l.trimStart().startsWith("//"));
  }

  it("(a) 源码锁:预取不引用播放路径 single-flight 入口 fetchSongWithRetryWindow", () => {
    const code = codeLines(fs.readFileSync(path.join(SRC_DIR, "services/source/prefetchCache.ts"), "utf8")).join("\n");
    expect(code).not.toContain("fetchSongWithRetryWindow");
    // 正向:预取确实只走 fetchWholeSongBuffered(去重自己维护,见 prefetchCache 文件头红线 1)。
    expect(code).toContain("fetchWholeSongBuffered");
  });

  it("(b) 源码锁:预取不写播放路径超时的 env/常量", () => {
    const code = codeLines(fs.readFileSync(path.join(SRC_DIR, "services/source/prefetchCache.ts"), "utf8")).join("\n");
    expect(code).not.toMatch(/process\.env\.STREAM_BUFFER_[A-Z_]+\s*=/);
    expect(code).not.toMatch(/STREAM_BUFFER_(STALL_MS|TIMEOUT_MS|TOTAL_TIMEOUT_MS)\s*=[^=]/);
  });

  it("(c) 常量锁:播放路径默认 stall/deadline 为 15s/25s(2026-12-23 用户拍板)", () => {
    expect(STREAM_BUFFER_STALL_MS).toBe(15_000);
    expect(STREAM_BUFFER_TOTAL_TIMEOUT_MS).toBe(25_000);
  });

  it("(d) 方向锁:预取默认超时严格宽于播放路径", () => {
    expect(PREFETCH_DEADLINE_MS).toBeGreaterThan(STREAM_BUFFER_TOTAL_TIMEOUT_MS);
    expect(PREFETCH_STALL_MS).toBeGreaterThan(STREAM_BUFFER_STALL_MS);
  });

  it("(e) 行为锁:WebDAV 候选走 webdav 放宽档(停摆 30s/总时长 120s),共享循环表保持为空", async () => {
    const bf = await import("../../src/services/source/bufferedFetch.js");
    const spy = vi.spyOn(bf, "fetchWholeSongBuffered").mockResolvedValue({
      ok: false, kind: "error", attempts: 0, ms: 0, err: "fitness-stub",
    });
    try {
      resetPrefetchSettings(); // 按默认 120s/30s,不吃 UI 存过的值
      await prefetchSong(ROW_W.id);
      await quiesce();
      expect(spy).toHaveBeenCalledTimes(1);
      const opts = spy.mock.calls[0]?.[2] as { webdav?: boolean; deadlineMs?: number; stallMs?: number; retries?: number } | undefined;
      // WebDAV 慢但可播:交给 bufferedFetch 的 webdav 缺省档(停摆 30s / 总时长 120s),
      // 不显式覆写单候选 15s/2.5s 快速失败档。
      expect(opts?.webdav).toBe(true);
      expect(opts?.deadlineMs).toBeUndefined();
      expect(opts?.stallMs).toBeUndefined();
      expect(opts?.retries).toBe(0); // 后台预取不走瞬时重试(同 ③)
      expect(retryLoopKeysForTest()).toEqual([]); // 红线 1 复验:共享表仍空
    } finally {
      spy.mockRestore();
    }
  });

  it("(f) 行为锁:非 WebDAV 在线源仍用单候选 15s/2.5s 快速失败档", async () => {
    const freshId = "pf-web-fresh-f";
    sqlite
      .prepare("INSERT OR REPLACE INTO songs (id, title, path, type, size, duration, suffix, url) VALUES (?,?,?,?,?,?,?,?)")
      .run(freshId, "t", "web:plugin:x", "web", 0, 200, "flac", "http://fresh.example/f.mp3");
    const bf = await import("../../src/services/source/bufferedFetch.js");
    const spy = vi.spyOn(bf, "fetchWholeSongBuffered").mockResolvedValue({
      ok: false, kind: "error", attempts: 0, ms: 0, err: "fitness-stub",
    });
    try {
      resetPrefetchSettings();
      await prefetchSong(freshId);
      await quiesce();
      expect(spy).toHaveBeenCalledTimes(1);
      const opts = spy.mock.calls[0]?.[2] as { deadlineMs?: number; stallMs?: number; retries?: number } | undefined;
      expect(opts?.deadlineMs).toBe(PREFETCH_CANDIDATE_DEADLINE_MS);
      expect(opts?.stallMs).toBe(PREFETCH_CANDIDATE_STALL_MS);
      expect(opts?.retries).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });
});

// ==================== ⑪ 按播放器分桶（2026-12-01 用户拍板） ====================
// 事故背景：全屋组（投屏泵）、Web 客户端、独立播放器同时在播时，预取只有一条全局
// FIFO —— 后到者的「下一首」被先进者的「再下一首」挤到后面，落点歌切过去仍要现取。
// 现在每个在播播放器各有一个预取桶，drain 在桶之间轮转（每轮每桶只取一首），
// 全局并发/预算闸门与同曲 inflight 去重保持不变。
describe("⑪ 按播放器分桶的预取调度", () => {
  // 2026-12-16 默认并发改回 1；分桶调度用例按「并发=2」语义测,显式钉住。
  beforeEach(() => setPrefetchSettings({ concurrency: 2 }));
  afterEach(() => resetPrefetchSettings());
  /** 往曲库插一行 WebDAV 网络源（走真实取流桩）。 */
  function seedDav(id: string): void {
    sqlite
      .prepare("INSERT INTO songs (id, title, path, type, size, duration, suffix) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING")
      .run(id, "t", `w:davsrc:/dav/${id}.flac`, "local", 5 * MB, 200, "flac");
  }
  /** 队列只读视图：items[0] 是当前曲，后面是前方 N 首。 */
  function peekOf(ids: string[]): any {
    return { items: ids.map((songId) => ({ songId })), currentIndex: 0, playMode: "order" };
  }

  it("并发=2：A 桶与 B 桶的 depth0 都排在 A 桶 depth1 之前（轮转公平）", async () => {
    for (const id of ["bk-cur", "bk-a1", "bk-a2", "bk-b1", "bk-b2"]) seedDav(id);

    blockFirst = true;
    // 先占一个槽（它一直卡着），让后续排程都落在「等待队列」里。
    const warm = prefetchSong("bk-cur", "bk-warm");
    await waitFor(() => calls.length === 1);

    // A 播放器：下一首 a1（抢到第二个槽，卡住）+ 再下一首 a2（排队）。
    prefetchUpcoming(peekOf(["bk-cur", "bk-a1", "bk-a2"]), 2, "playerA");
    await waitFor(() => calls.length === 2);
    // B 播放器：下一首 b1、再下一首 b2（两个槽都被占，均排队）。
    prefetchUpcoming(peekOf(["bk-cur", "bk-b1", "bk-b2"]), 2, "playerB");
    await new Promise((r) => setTimeout(r, 30));

    const buckets = prefetchBucketsForTest();
    const a = buckets.find((b) => b.id === "playerA")!;
    const b = buckets.find((b) => b.id === "playerB")!;
    expect(a.want).toEqual(["bk-a1", "bk-a2"]);
    expect(a.queued).toEqual(["bk-a2"]); // a1 已在途
    expect(b.want).toEqual(["bk-b1", "bk-b2"]);
    expect(b.queued).toEqual(["bk-b1", "bk-b2"]); // 两首都还没轮到

    blockFirst = false;
    releaseFirst();
    await waitFor(() => calls.length === 5);
    await quiesce();

    const idxOf = (id: string) => calls.findIndex((c) => c.url.endsWith(`/${id}.flac`));
    // 轮转：a1 落地后先服务 B 桶的 depth0（b1），再回头拿 A 桶的 depth1（a2）。
    expect(idxOf("bk-b1")).toBeGreaterThanOrEqual(0);
    expect(idxOf("bk-b1")).toBeLessThan(idxOf("bk-a2"));
    expect(idxOf("bk-b1")).toBeLessThan(idxOf("bk-b2"));
    await warm;
  });

  it("同一播放器换窗口：不在新 want 里的排队项被清掉，绝不跨窗口乱灌", async () => {
    for (const id of ["bk-cur2", "bk-a1", "bk-a2", "bk-b1"]) seedDav(id);

    blockFirst = true;
    const warm = prefetchSong("bk-cur2", "bk-warm");
    await waitFor(() => calls.length === 1);

    prefetchUpcoming(peekOf(["bk-cur2", "bk-a1", "bk-a2"]), 2, "playerA");
    await waitFor(() => calls.length === 2); // a1 在途
    let bucket = prefetchBucketsForTest().find((x) => x.id === "playerA")!;
    expect(bucket.queued).toEqual(["bk-a2"]);

    // 用户改进度：前方变成 b1 ⇒ a2 作废（旧窗口的「再下一首」不许继续灌）。
    prefetchUpcoming(peekOf(["bk-cur2", "bk-b1"]), 2, "playerA");
    bucket = prefetchBucketsForTest().find((x) => x.id === "playerA")!;
    expect(bucket.want).toEqual(["bk-b1"]);
    expect(bucket.queued).toEqual(["bk-b1"]);

    blockFirst = false;
    releaseFirst();
    await quiesce();
    expect(calls.some((c) => c.url.endsWith("/bk-a2.flac"))).toBe(false);
    await warm;
  });

  it("桶空闲回收：30 分钟没有活动的桶整桶丢掉（含排队项）", () => {
    // 两个桶：stale 建完后不再活动；fresh 在「30 分钟后」触发一次，drain 顺带清扫。
    prefetchUpcoming(peekOf(["ttl-cur", "ttl-a"]), 1, "stale");
    expect(prefetchBucketsForTest().some((b) => b.id === "stale")).toBe(true);

    const realNow = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(realNow + 31 * 60_000);
    try {
      prefetchUpcoming(peekOf(["ttl-cur", "ttl-b"]), 1, "fresh");
    } finally {
      spy.mockRestore();
    }
    const ids = prefetchBucketsForTest().map((b) => b.id);
    expect(ids).toContain("fresh");
    expect(ids).not.toContain("stale");
  });

  // ---- 完整性判官必须覆盖**每一个桶**的预取（2026-12-01 用户补要求）----
  // 分桶只改调度层：字节落地前的完整性判官在 doPrefetch 内，与桶无关 ——
  // 两个播放器同时预取时，每一路都必须过判官，不能有任何一路绕过它直接进 membuf。
  it("两个桶同时预取：在线 web 每一路都过完整性判官（HTML 假成功全被判死、不登记）", async () => {
    function seedWeb(id: string): void {
      sqlite
        .prepare("INSERT OR REPLACE INTO songs (id, title, path, type, size, duration, suffix, url) VALUES (?,?,?,?,?,?,?,?)")
        .run(id, "t", `web:plugin:${id}`, "web", 0, 200, "mp3", `http://up.example/${id}.mp3`);
    }
    seedWeb("bk-j1");
    seedWeb("bk-j2");
    mode = "html"; // 上游把错误页当 200 返回：判官判 not-audio
    await Promise.all([
      prefetchSong("bk-j1", "judge-A"),
      prefetchSong("bk-j2", "judge-B"),
    ]);
    await quiesce();
    // 两路都真取到了字节（不是被闸门拦下），但都没有登记成可播预取。
    expect(calls.length).toBe(2);
    expect(prefetchHit("bk-j1")).toBeNull();
    expect(prefetchHit("bk-j2")).toBeNull();
    expect(getCachedPlayability("bk-j1")).toBe("unplayable");
    expect(getCachedPlayability("bk-j2")).toBe("unplayable");
  });

  it("多桶命中同一首歌：共享的是**已过判官**的那份内容，不会重复下载", async () => {
    await prefetchSong(ROW_W.id, "share-A");
    expect(calls.length).toBe(1);
    expect(prefetchHit(ROW_W.id)).toBeTruthy();
    // B 播放器也要这首 ⇒ 命中同一份索引，不再下第二份（内容已在 A 桶落地时判过）。
    await prefetchSong(ROW_W.id, "share-B");
    expect(calls.length).toBe(1);
    expect(prefetchHit(ROW_W.id)).toBeTruthy();
  });

  // ---- 2026-12-23：TTL 默认 30 分钟 + 直接登记条目续期/过期重取（240 线上归因修复）----
  it("(ttl-0) 默认 TTL 常量对齐 30 分钟", () => {
    expect(MEM_STREAM_TTL_MS).toBe(30 * 60 * 1000);
    expect(getPrefetchSettings().entryTtlSec).toBe(1800);
  });

  it("(ttl-a) 换源闸门直接登记条目：cached 命中续期 TTL，不二次下载", async () => {
    const buf = Buffer.concat([Buffer.from("fLaC", "latin1"), Buffer.alloc(128 * 1024, 0)]);
    expect(await registerVerifiedMemBuffer(buf, buf.length, { songId: ROW_W.id })).toBe(true);
    expect(prefetchHit(ROW_W.id)).toBeTruthy();
    const before = calls.length;

    const t0 = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(t0 + 20 * 60_000);
    try {
      await prefetchSong(ROW_W.id, "ttl-direct");
    } finally {
      spy.mockRestore();
    }
    await quiesce();
    expect(calls.length).toBe(before);

    // 40 分钟：若 20 分钟那次 cached 没续期，原 30 分钟 TTL 已过期；续期后仅过 20 分钟仍存活。
    const spy2 = vi.spyOn(Date, "now").mockReturnValue(t0 + 40 * 60_000);
    try {
      expect(prefetchHit(ROW_W.id)).toBeTruthy();
    } finally {
      spy2.mockRestore();
    }
  });

  it("(ttl-b) 预取条目过期后重新预取会真正取流，不被 bySong.has 静默吞掉", async () => {
    const buf = Buffer.concat([Buffer.from("fLaC", "latin1"), Buffer.alloc(128 * 1024, 0)]);
    expect(await registerVerifiedMemBuffer(buf, buf.length, { songId: ROW_W.id })).toBe(true);
    const before = calls.length;
    const t0 = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(t0 + 31 * 60_000);
    try {
      await prefetchSong(ROW_W.id, "ttl-expired");
    } finally {
      spy.mockRestore();
    }
    await quiesce();
    expect(calls.length).toBe(before + 1);
    expect(prefetchHit(ROW_W.id)).toBeTruthy();
  });
});

// ==================== ⑫ 播放结束的预取内存回收（2026-12-01 用户要求） ====================
// 分桶后每个播放器各自预取；播放一结束（停止/清空/下线/换队）必须立刻把它名下的
// 预取内存与索引用掉，不能等 30 分钟桶 TTL / membuf TTL 才慢慢回收。
describe("⑫ 播放结束的预取内存回收", () => {
  function seedDav(id: string): void {
    sqlite
      .prepare("INSERT INTO songs (id, title, path, type, size, duration, suffix) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING")
      .run(id, "t", `w:davsrc:/dav/${id}.flac`, "local", 5 * MB, 200, "flac");
  }
  function peekOf(ids: string[]): any {
    return { items: ids.map((songId) => ({ songId })), currentIndex: 0, playMode: "order" };
  }

  it("释放桶：桶删除 + 未消费的预取内存与索引立即全部回收", async () => {
    seedDav("rm-a");
    seedDav("rm-b");
    prefetchUpcoming(peekOf(["rm-cur", "rm-a", "rm-b"]), 2, "player-r");
    await quiesce();
    expect(prefetchHit("rm-a")).toBeTruthy();
    expect(prefetchHit("rm-b")).toBeTruthy();
    const beforeBytes = sweepMemStreams().totalBytes;
    expect(beforeBytes).toBeGreaterThan(0);

    const r = releasePrefetchBucket("player-r");
    expect(r.songs).toBe(2);
    expect(r.bytes).toBe(beforeBytes);

    expect(prefetchHit("rm-a")).toBeNull();
    expect(prefetchHit("rm-b")).toBeNull();
    expect(prefetchStats().cached).toBe(0);
    expect(prefetchBucketsForTest().some((b) => b.id === "player-r")).toBe(false);
    expect(sweepMemStreams().totalBytes).toBe(0); // 内存真的还给了注册表
  });

  it("共享内容不误删：A 结束只回收自己独占的，B 仍需要的保留", async () => {
    seedDav("sh-a");
    prefetchUpcoming(peekOf(["sh-cur", "sh-a"]), 1, "share-player-A");
    await quiesce();
    await prefetchSong("sh-a", "share-player-B"); // 命中同一份，但归属登记到 B

    const r1 = releasePrefetchBucket("share-player-A");
    expect(r1.songs).toBe(0); // 还有 B 需要它
    expect(prefetchHit("sh-a")).toBeTruthy();

    const r2 = releasePrefetchBucket("share-player-B");
    expect(r2.songs).toBe(1);
    expect(prefetchHit("sh-a")).toBeNull();
    expect(sweepMemStreams().totalBytes).toBe(0);
  });

  it("下载途中播放结束：落地即回收，不遗留索引与内存", async () => {
    seedDav("race-a");
    blockFirst = true;
    const p = prefetchSong("race-a", "race-player");
    await waitFor(() => calls.length === 1);

    const r = releasePrefetchBucket("race-player");
    expect(r.songs).toBe(0); // 在途 → 先挂起，不计入即时回收

    blockFirst = false;
    releaseFirst();
    await p;
    await quiesce();

    expect(prefetchHit("race-a")).toBeNull();
    expect(prefetchStats().cached).toBe(0);
    expect(sweepMemStreams().totalBytes).toBe(0);
  });

  it("桶空闲 TTL 回收时同步释放名下预取内存", async () => {
    seedDav("ttl2-a");
    prefetchUpcoming(peekOf(["ttl2-cur", "ttl2-a"]), 1, "idle-player");
    await quiesce();
    expect(prefetchHit("ttl2-a")).toBeTruthy();

    const realNow = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(realNow + 31 * 60_000);
    try {
      prefetchUpcoming(peekOf(["ttl2-cur", "ttl2-b"]), 1, "fresh-player");
    } finally {
      spy.mockRestore();
    }
    expect(prefetchHit("ttl2-a")).toBeNull();
    expect(sweepMemStreams().totalBytes).toBe(0);
  });
});
