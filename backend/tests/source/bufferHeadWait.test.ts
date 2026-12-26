// ==================== batch44-R:整曲缓冲有界等待(首字节优先)回归守卫 ====================
//
// 主线:首字节优先 —— bufferNetworkSource 对 single-flight 共享循环只做**有界等待**
// (STREAM_BUFFER_HEAD_WAIT_MS,默认 6s),超时回退既有直通路径,且**不取消**后台
// 循环(缓冲落地后下一个请求 join 在途循环即可命中)。本文件三条用例:
//   (a) 缓冲在 head-wait 内完成 ⇒ 行为与改造前完全一致(membuf 回环供流);
//   (b) 缓冲超 head-wait ⇒ ~N ms 返回直通 URL,后台循环仍在跑且可被 join 命中;
//   (c) prefetchHit 命中路径零等待,不受 head-wait 影响;
//   (d) 大文件直通已移除:所有链路(含 DLNA)统一内存先缓存,旧 env/旧参数不生效;
//   (f)(g)(h)(i) 播放路径完整性判官:preview/not-audio/too-small-hard/too-small 一律判死并跳(2026-12-25 fail-closed)。
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { sqlite } from "../../src/db/index.js";
import {
  bindLoopbackBase,
  prefetchHit,
  prefetchSong,
  resetPrefetchForTest,
} from "../../src/services/source/prefetchCache.js";
import {
  fetchSongWithRetryWindow,
  getMemFill,
  startMemFill,
  PROJECTION_MIN_OBSERVE_MS,
  PROJECTION_MIN_SAMPLE_BYTES,
  PROJECTION_TICK_MS,
  resetMemStreamsForTest,
  resetRetryLoopsForTest,
  retryLoopKeysForTest,
} from "../../src/services/source/bufferedFetch.js";
import {
  clearStreamFallbackCache,
  getCachedPlayability,
} from "../../src/services/source/online/streamFallback.js";
import {
  resetContentJudgeSettings,
  setContentJudgeSettings,
} from "../../src/services/contentJudge/config.js";
import { getRealTagsAnchor } from "../../src/services/contentJudge/anchor.js";
import {
  resolveTranscodeInput,
  STREAM_BUFFER_HEAD_WAIT_MS,
  STREAM_BUFFER_HEAD_WAIT_UNKNOWN_MS,
  headWaitCeilingMs,
} from "../../src/routes/rest/index.js";

// 判官用的 metadata:默认 200s(与库内基准一致 ⇒ 不判死);各用例单独覆写。
const mm = vi.hoisted(() => ({ duration: 200, tags: { title: "t", artist: "a" } as Record<string, string> }));
vi.mock("music-metadata", () => ({
  parseBuffer: async () => ({ format: { duration: mm.duration, bitrate: 0, container: "flac" }, common: mm.tags }),
}));

// 与 prefetchCache.test.ts 同款 hoisted mock:探活/播放优选可确定性触发,不摸真实
// 文件系统 / 不发 HEAD。⚠ localSourceProbe 只**部分** mock —— 保留真实的 parseSongPath,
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

const MB = 1024 * 1024;
const DAV_ORIGIN = "http://127.0.0.1:18778";

const ROW_W = { id: "hw-w", type: "local", path: "w:hwsrc:/dav/a.flac", size: 5 * MB, duration: 200, url: null, streamHeaders: null, cachePath: null };
/** 在线平台行：判官只对在线 web 音源生效。 */
const ROW_WEB = { id: "hw-web", type: "web", path: "web:plugin:hw", size: 0, duration: 200, url: "http://up.example/hw.mp3", streamHeaders: null, cachePath: null };

function seedWebRow(id: string, duration = 200): any {
  sqlite
    .prepare("INSERT INTO songs (id, title, artist, path, type, size, duration, suffix, url) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING")
    .run(id, `t-${id}`, "a", `web:plugin:${id}`, "web", 0, duration, "mp3", `http://up.example/${id}.mp3`);
  return {
    id,
    title: `t-${id}`,
    artist: "a",
    album: "",
    type: "web",
    path: `web:plugin:${id}`,
    size: 0,
    duration,
    url: `http://up.example/${id}.mp3`,
    streamHeaders: null,
    cachePath: null,
  };
}

// ---------------- 假上游 ----------------
type Mode = "ok" | "500";
let mode: Mode = "ok";
let calls: Array<{ url: string }> = [];
/** 第一路取流是否卡住(证明 head-wait 超时后共享循环没有被取消)。 */
let blockFirst = false;
let releaseFirst: () => void = () => {};
/** 假上游返回的字节数(>64KB 才过 too-small 档;判官用例会单独改小/改 HTML)。 */
let payloadBytes = 128 * 1024;
/** true = 返回「HTML 错误页当 200」(判官 magic 档)。 */
let htmlPayload = false;

function installFetchStub(): void {
  vi.stubGlobal("fetch", vi.fn(async (url: any, _init: any) => {
    calls.push({ url: String(url) });
    if (blockFirst && calls.length === 1) {
      await new Promise<void>((r) => { releaseFirst = r; });
    }
    if (mode === "500") {
      return { status: 500, headers: { get: () => null }, body: { cancel: async () => {} } };
    }
    let i = 0;
    // 合法 FLAC 头 + 填充(或 HTML 错误页)。metadata 由 music-metadata mock 控制。
    const head = htmlPayload ? Buffer.from("<html><body>403 Forbidden</body></html>", "utf8") : Buffer.from("fLaC", "latin1");
    const body = Buffer.concat([head, Buffer.alloc(Math.max(1, payloadBytes - head.length), 0x20)]);
    const chunks = [body];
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
    .run("hwsrc", "hw", "webdav", JSON.stringify({ url: DAV_ORIGIN + "/dav", username: "u", password: "p" }));
  sqlite
    .prepare("INSERT INTO songs (id, title, path, type, size, duration, suffix) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING")
    .run(ROW_W.id, "t-" + ROW_W.id, ROW_W.path, ROW_W.type, ROW_W.size, 200, "flac");
  sqlite
    .prepare("INSERT INTO songs (id, title, artist, path, type, size, duration, suffix, url) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING")
    .run(ROW_WEB.id, "t-" + ROW_WEB.id, "a", ROW_WEB.path, ROW_WEB.type, ROW_WEB.size, 200, "mp3", ROW_WEB.url);
  sqlite
    .prepare("INSERT INTO media_sources (id, name, type, config) VALUES (?,?,?,?) ON CONFLICT(id) DO NOTHING")
    .run("smbsrc", "smb", "smb", JSON.stringify({ host: "127.0.0.1", share: "music", username: "u", password: "p" }));
});

function seedSmbRow(id: string, duration = 200): any {
  const p = `s:smbsrc:/smb/${id}.flac`;
  sqlite
    .prepare("INSERT INTO songs (id, title, artist, path, type, size, duration, suffix) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING")
    .run(id, `t-${id}`, "a", p, "smb", 5 * MB, duration, "flac");
  return { id, title: `t-${id}`, artist: "a", album: "", type: "smb", path: p, size: 5 * MB, duration, url: null, streamHeaders: null, cachePath: null };
}

beforeEach(() => {
  resetPrefetchForTest();
  resetMemStreamsForTest();
  resetRetryLoopsForTest();
  installFetchStub();
  calls = [];
  mode = "ok";
  blockFirst = false;
  releaseFirst = () => {};
  payloadBytes = 128 * 1024;
  htmlPayload = false;
  mm.duration = 200;
  mm.tags = { title: "t-" + ROW_WEB.id, artist: "a" };
  clearStreamFallbackCache();
  // 判官永久开启：机制用例默认假音频带真实标签；无标签播放例外/关闭后拒绝在 (f2)/(j) 单独覆盖。
  resetContentJudgeSettings();
  ph.probeOk.mockReset();
  ph.probeOk.mockImplementation(async () => true);
  ph.active = true;
  ph.preferLocal = true;
  ph.fallbackToWeb = true;
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.STREAM_BUFFER_HEAD_WAIT_MS;
  delete process.env.STREAM_BUFFER_BUDGET_MB;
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

describe("batch44-R:整曲缓冲有界等待(首字节优先)", () => {
  it("(a) 缓冲在 head-wait 内完成 ⇒ 与现在一致(membuf 回环供流)", async () => {
    process.env.STREAM_BUFFER_HEAD_WAIT_MS = "2000";
    const src = await resolveTranscodeInput({}, ROW_W, { buffering: true });
    expect(calls.length).toBe(1); // 正常整曲缓冲打了一路上游
    expect(src?.source).toContain("/rest/membuf/");
  });

  it("(i) 预算满 ⇒ 拒绝新填充(显式失败),不驱逐在用条目、不直通、不打上游", async () => {
    // envInt 要求正数再向下取整:0.5MB → 0 字节预算。
    process.env.STREAM_BUFFER_BUDGET_MB = "0.5";
    // 已有一条在用填充(模拟正在播的大文件):预算满时绝不能被驱逐。
    const inUse = startMemFill("in-use-song");
    expect(inUse).toBeTruthy();
    const src = await resolveTranscodeInput({}, ROW_W, { buffering: true });
    expect(src).toBeNull(); // 显式失败,不走直通
    expect(calls.length).toBe(0); // 拒绝新填充,没有发起新上游读取
    expect(getMemFill("in-use-song")).toBe(inUse); // 在用条目仍在,未被驱逐
  });

  it("(b) 缓冲超 head-wait ⇒ 立即切渐进内存流(不直通),填充继续且完成后可复用", async () => {
    process.env.STREAM_BUFFER_HEAD_WAIT_MS = "60";
    blockFirst = true;
    const p = resolveTranscodeInput({}, ROW_W, { buffering: true });
    await waitFor(() => calls.length === 1); // 上游已被打到(此刻被卡住)
    const t0 = Date.now();
    const src = await p;
    const elapsed = Date.now() - t0;
    // ~60ms 量级返回(远小于单次 deadline / 重试窗口),切渐进内存流(同一份填充,不直通)。
    expect(elapsed).toBeLessThan(2000);
    expect(src?.source).toContain("/rest/membuf/");
    // 填充仍在后台继续(请求返回不取消填充)。
    const fill = getMemFill(ROW_W.id);
    expect(fill).toBeTruthy();
    expect(fill!.ended).toBe(false);

    // 释放上游 ⇒ 同一份填充继续读完并落地(只此一路,无第二次取流)。
    releaseFirst();
    await waitFor(() => getMemFill(ROW_W.id)?.ended === true);
    expect(calls.length).toBe(1);
    // 下一个请求直接复用已落地内存/同一份填充,零额外上游。
    const src2 = await resolveTranscodeInput({}, ROW_W, { buffering: true });
    expect(src2?.source).toContain("/rest/membuf/");
    expect(calls.length).toBe(1);
  });

  it("(c) prefetchHit 命中路径零等待,不受 head-wait 影响", async () => {
    process.env.STREAM_BUFFER_HEAD_WAIT_MS = "1"; // 极小:命中路径若被波及会立刻露馅
    await prefetchSong(ROW_W.id);
    expect(calls.length).toBe(1);
    const hit = prefetchHit(ROW_W.id);
    expect(hit).toBeTruthy();
    const src = await resolveTranscodeInput({}, ROW_W, { buffering: true });
    expect(src?.source).toBe(hit); // 预取命中 ⇒ 直接内存回环,零上游往返
    expect(calls.length).toBe(1);
  });

  it("(d) 大文件直通已移除:旧 env / 旧 largeFileDirect 参数都不再生效,统一走内存缓冲", async () => {
    process.env.STREAM_BUFFER_SKIP_OVER_MB = "1"; // 旧运维阈值,应被忽略
    const src = await resolveTranscodeInput({}, ROW_W, { buffering: true, largeFileDirect: true } as any);
    expect(calls.length).toBe(1); // 仍正常起整曲缓冲
    expect(src?.source).toContain("/rest/membuf/");
    expect(src?.source).not.toContain("/rest/dlna/stream/");
  });

  it("(f) 播放路径判官:试听片段(实际 30s vs 期望 200s)⇒ 判死 + 负缓存 + 显式失败", async () => {
    mm.duration = 30;
    const row = seedWebRow("hw-web-f");
    mm.tags = { title: row.title, artist: "a" };
    const src = await resolveTranscodeInput({}, row, { buffering: true });
    expect(src).toBeNull();                       // 显式失败 ⇒ 客户端跳下一首
    expect(getCachedPlayability(row.id)).toBe("unplayable");
    expect(prefetchHit(row.id)).toBeNull();       // 判死的缓存不登记
  });

  it("(f2) 播放路径判官:无标签允许播放默认开 ⇒ 仅内存播放通过且不写锚点；关闭后恢复硬拒绝", async () => {
    mm.tags = {};
    const row = seedWebRow("hw-web-f2");
    const src = await resolveTranscodeInput({}, row, { buffering: true });
    // 默认打开：无标签在线音频仍过音频头/体积/时长等其余限制后放行本次内存播放
    expect(src?.source).toContain("/rest/membuf/");
    expect(getCachedPlayability(row.id)).toBe("unknown");
    expect(getRealTagsAnchor(row.id)).toBeNull(); // 不写真实标签锚点（歌词/封面仍要求确定）
    expect(prefetchHit(row.id)).toBeNull();

    // 关闭「无标签允许播放」⇒ 显式失败 + 不可播负缓存 + 不登记预取
    resetContentJudgeSettings();
    setContentJudgeSettings({ allowTaglessPlayback: false });
    const row2 = seedWebRow("hw-web-f2b");
    mm.tags = {};
    const src2 = await resolveTranscodeInput({}, row2, { buffering: true });
    expect(src2).toBeNull();
    expect(getCachedPlayability(row2.id)).toBe("unplayable");
    expect(prefetchHit(row2.id)).toBeNull();
  });

  it("(g) 播放路径判官:HTML 错误页当 200(>64KB)⇒ not-audio 判死 + 负缓存", async () => {
    htmlPayload = true;
    const row = seedWebRow("hw-web-g");
    mm.tags = { title: row.title, artist: "a" };
    const src = await resolveTranscodeInput({}, row, { buffering: true });
    expect(src).toBeNull();
    expect(getCachedPlayability(row.id)).toBe("unplayable");
  });

  it("(j) 预取请求(prefetch=1):宽限等整曲+判官,不走 8s/6s,不切渐进,单次上游", async () => {
    process.env.STREAM_BUFFER_HEAD_WAIT_MS = "60"; // 普通播放的 head-wait 极小,预取不应受影响
    blockFirst = true;
    const p = resolveTranscodeInput({}, ROW_W, { buffering: true, prefetch: true });
    await waitFor(() => calls.length === 1);
    let settled = false;
    void p.then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 150));
    expect(settled).toBe(false); // 超过 head-wait 也不切渐进
    releaseFirst();
    const src = await p;
    expect(src?.source).toContain("/rest/membuf/");
    expect(getMemFill(ROW_W.id)?.ended).toBe(true);
    expect(getMemFill(ROW_W.id)?.prefetched).toBe(true);
    expect(calls.length).toBe(1);
  });

  it("(k) 预取请求(prefetch=1)判官判死 ⇒ 显式失败,不切渐进、不登记缓存", async () => {
    htmlPayload = true;
    const row = seedWebRow("hw-web-k");
    mm.tags = { title: row.title, artist: "a" };
    const src = await resolveTranscodeInput({}, row, { buffering: true, prefetch: true });
    expect(src).toBeNull();
    expect(getCachedPlayability(row.id)).toBe("unplayable");
    expect(prefetchHit(row.id)).toBeNull();
    expect(calls.length).toBe(1);
  });

  it("(l) 预取宽限到期 ⇒ 显式失败不切渐进,共享填充不被取消", async () => {
    blockFirst = true;
    const fill = startMemFill(ROW_W.id)!;
    fill.startedAt = Date.now() - 200_000; // 超过默认 120s 宽限
    const p = resolveTranscodeInput({}, ROW_W, { buffering: true, prefetch: true });
    await waitFor(() => calls.length === 1);
    const src = await p;
    expect(src).toBeNull();
    expect(getMemFill(ROW_W.id)?.error).toBeFalsy();
    releaseFirst();
    await waitFor(() => getMemFill(ROW_W.id)?.ended === true);
  });

  it("(m) 手动请求撞上在途预取填充:保持 8s/6s 渐进,同一份填充不二次下载", async () => {
    process.env.STREAM_BUFFER_HEAD_WAIT_MS = "60";
    blockFirst = true;
    const pPrefetch = resolveTranscodeInput({}, ROW_W, { buffering: true, prefetch: true });
    await waitFor(() => calls.length === 1);
    const t0 = Date.now();
    const srcManual = await resolveTranscodeInput({}, ROW_W, { buffering: true });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(srcManual?.source).toContain("/rest/membuf/");
    expect(getMemFill(ROW_W.id)?.ended).toBe(false);
    expect(calls.length).toBe(1);
    releaseFirst();
    const srcPrefetch = await pPrefetch;
    expect(srcPrefetch?.source).toContain("/rest/membuf/");
    expect(getMemFill(ROW_W.id)?.ended).toBe(true);
    expect(calls.length).toBe(1);
  });

  it("(h) 播放路径判官:1KB 装不下 200s ⇒ too-small-hard 硬判死(2026-10-27,不再弱信号回退直通)", async () => {
    // 2026-10-27 起判官先过硬算术下界:1KB 连 32kbps 地板(800KB/200s)都装不下 ⇒
    // 「残缺」是硬结论 —— 记负缓存 + 显式失败(队列跳下一首),不再回退直通让用户
    // 听到播到一半断的歌(《纵身一跃》事故)。
    payloadBytes = 1024; // <64KB 且远小于 200s×32kbps
    const row = seedWebRow("hw-web-h");
    mm.tags = { title: row.title, artist: "a" };
    const src = await resolveTranscodeInput({}, row, { buffering: true });
    expect(src).toBeNull(); // 显式失败,不落直通(与 (f) 试听片段同语义)
    expect(getCachedPlayability(row.id)).toBe("unplayable");
  });

  it("(i) 播放路径判官:装得下期望时长但 <64KB 的 too-small 同样判死(2026-12-25 fail-closed)", async () => {
    payloadBytes = 45 * 1000; // > 10s×32kbps 硬地板(40KB)，但 < 64KB ⇒ too-small
    mm.duration = 10; // 时长与基准一致，只触发体积档
    const row = seedWebRow("hw-web-i", 10);
    mm.tags = { title: row.title, artist: "a" };
    const src = await resolveTranscodeInput({}, row, { buffering: true });
    expect(src).toBeNull();
    expect(getCachedPlayability(row.id)).toBe("unplayable");
  });

  it("(j) seek/flow(buffering:false) 在线未验证源仍过判官：无标签默认仅内存放行，关闭后拒绝", async () => {
    mm.tags = {};
    const row = seedWebRow("hw-web-seek");
    const src = await resolveTranscodeInput({}, row, { buffering: false });
    expect(src?.source).toContain("/rest/membuf/");
    expect(calls.length).toBe(1); // 判官实际整曲拉取验证
    expect(getRealTagsAnchor(row.id)).toBeNull();

    resetContentJudgeSettings();
    setContentJudgeSettings({ allowTaglessPlayback: false });
    const row2 = seedWebRow("hw-web-seek2");
    mm.tags = {};
    const src2 = await resolveTranscodeInput({}, row2, { buffering: false });
    expect(src2).toBeNull();
    expect(calls.length).toBe(2);
  });

  it("(n) 自有音源(WebDAV)不经过判官：无标签/试听片段/HTML 都正常返回 membuf，不写负缓存", async () => {
    mm.duration = 30;
    mm.tags = {};
    htmlPayload = true;
    const src = await resolveTranscodeInput({}, ROW_W, { buffering: true });
    expect(src?.source).toContain("/rest/membuf/");
    expect(getCachedPlayability(ROW_W.id)).toBe("unknown");
  });

  it("(o) 自有音源(SMB)不经过判官：无标签/试听片段/HTML 都正常返回 membuf，不写负缓存", async () => {
    mm.duration = 30;
    mm.tags = {};
    htmlPayload = true;
    const row = seedSmbRow("hw-smb");
    const src = await resolveTranscodeInput({}, row, { buffering: true });
    expect(src?.source).toContain("/rest/membuf/");
    expect(getCachedPlayability(row.id)).toBe("unknown");
  });

  it("(k) seek/flow 已验证过的同源直链放行且不再二次整曲下载", async () => {
    const first = await resolveTranscodeInput({}, ROW_W, { buffering: true });
    expect(first?.source).toContain("/rest/membuf/");
    expect(calls.length).toBe(1);
    const src = await resolveTranscodeInput({}, ROW_W, { buffering: false });
    expect(src?.source).toBeTruthy();
    expect(calls.length).toBe(1); // 已验内容直接复用/放行，无第二次上游下载
  });
});

// ==================== 跨仓契约:首字节等待 ↔ 客户端看门狗判死上界 ====================
//
// 客户端「平台未接管音源(idle)」一档的判死上界必须**严格大于**本服务的整曲缓冲
// 首字节等待,否则服务端仍在合法缓冲窗口内、客户端已抢先判死 → 无谓 reload/跳歌
// (还会拆掉在途请求、让服务端重开重试窗口)。客户端权威常量:
//   MusicFlow-client/lib/providers/player/player_watchdog_policy.dart
//     kStreamLoadIdleCeilingMs = 10000
//     kStreamLoadHeadWaitAlignmentMarginMs = 1500
// 对应客户端侧守卫:b50g_watchdog_queue_policy_test.dart「六、跨仓契约」组。
describe("跨仓契约:整曲缓冲首字节等待 ↔ 客户端 idle 判死上界", () => {
  it("默认 head-wait 须严格低于客户端 idle 判死上界,且留 ≥1500ms 余量", () => {
    const CLIENT_IDLE_STUCK_CEILING_MS = 10_000; // = 客户端 kStreamLoadIdleCeilingMs
    const MARGIN_MS = 1_500; // = 客户端 kStreamLoadHeadWaitAlignmentMarginMs
    expect(STREAM_BUFFER_HEAD_WAIT_MS).toBeLessThan(CLIENT_IDLE_STUCK_CEILING_MS);
    expect(STREAM_BUFFER_HEAD_WAIT_MS + MARGIN_MS).toBeLessThanOrEqual(
      CLIENT_IDLE_STUCK_CEILING_MS,
    );
  });

  it("2026-10-13 分档:已知 8s / 未知 6s,两档都满足跨仓契约", () => {
    // 客户端镜像 kServerStreamBufferHeadWaitMs 必须等于已知档 8000 —— v5.8.4 起
    // 对齐;客户端侧等值守卫在 b50g_watchdog_queue_policy_test.dart「六、跨仓契约」组。
    expect(STREAM_BUFFER_HEAD_WAIT_MS).toBe(8_000);
    expect(STREAM_BUFFER_HEAD_WAIT_UNKNOWN_MS).toBe(6_000);
    expect(headWaitCeilingMs(true)).toBe(8_000);
    expect(headWaitCeilingMs(false)).toBe(6_000);
    const CLIENT_IDLE_STUCK_CEILING_MS = 10_000;
    const MARGIN_MS = 1_500;
    for (const ceiling of [STREAM_BUFFER_HEAD_WAIT_MS, STREAM_BUFFER_HEAD_WAIT_UNKNOWN_MS]) {
      expect(ceiling).toBeLessThan(CLIENT_IDLE_STUCK_CEILING_MS);
      expect(ceiling + MARGIN_MS).toBeLessThanOrEqual(CLIENT_IDLE_STUCK_CEILING_MS);
    }
  });

  it("env 覆写被钳 ≤8000(反代 ~10s 超时线前的安全余量),且两档统一", () => {
    process.env.STREAM_BUFFER_HEAD_WAIT_MS = "99999";
    expect(headWaitCeilingMs(true)).toBe(8_000);
    expect(headWaitCeilingMs(false)).toBe(8_000);
    process.env.STREAM_BUFFER_HEAD_WAIT_MS = "3000"; // 调低允许(测试/运维注入)
    expect(headWaitCeilingMs(true)).toBe(3_000);
    expect(headWaitCeilingMs(false)).toBe(3_000);
  });

  it("投影判据护栏值(最小观测窗 / 最小采样 / tick)", () => {
    expect(PROJECTION_MIN_OBSERVE_MS).toBe(1_200);
    expect(PROJECTION_MIN_SAMPLE_BYTES).toBe(256 * 1024);
    expect(PROJECTION_TICK_MS).toBe(100);
  });
});
