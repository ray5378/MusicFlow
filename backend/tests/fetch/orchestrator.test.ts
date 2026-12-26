// orchestrator 流水线测试：**全程用 deps 注入桩**，零真实网络 / 零真实 ffmpeg。
// 唯一涉及真实文件系统的是「缓存目录里的 .part → 正确扩展名」这一步 rename（用 os.tmpdir），
// 数据库侧仅做只读反查（setup.ts 已建表）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  runFetchPipeline,
  type FetchDeps,
  type FetchPipelineResult,
  type RunFetchPipelineOptions,
} from "../../src/services/fetch/orchestrator.js";
import { rankCandidates as realRankCandidates } from "../../src/services/fetch/quality.js";
import type { Candidate } from "../../src/services/fetch/types.js";
import type { FetchConfig } from "../../src/services/fetch/config.js";
import type { FetchTarget } from "../../src/services/fetch/candidates.js";
import { sqlite } from "../../src/db/index.js";

// ==================== 现场 ====================

let DL = "";
let CA = "";

beforeEach(() => {
  DL = mkdtempSync(join(tmpdir(), "mf-orch-dl-"));
  CA = mkdtempSync(join(tmpdir(), "mf-orch-ca-"));
});

afterEach(() => {
  rmSync(DL, { recursive: true, force: true });
  rmSync(CA, { recursive: true, force: true });
});

// ==================== 桩 ====================

async function defaultDownload(o: { url: string; destPath: string }) {
  if (o.url.includes("fail")) {
    const e = new Error("源站 403") as Error & { code: string };
    e.code = "HTTP_403";
    throw e;
  }
  mkdirSync(dirname(o.destPath), { recursive: true });
  writeFileSync(o.destPath, "DATA");
  return {
    bytes: o.url.includes("flac") ? 22_500_000 : 8_000_000,
    httpStatus: 200,
    sha256: `sha-${o.url}`,
    rangeSupported: true,
    finalUrl: o.url,
    partial: false,
  };
}

type AnyDeps = { [K in keyof FetchDeps]?: any };

/** 空的死链清理结果（PATCH21 桩默认值）。 */
const emptyPurge = {
  enabled: true,
  threshold: 2,
  candidates: 0,
  purged: 0,
  skippedLocal: 0,
  deferred: 0,
  playlistEntries: 0,
  covers: 0,
  lyrics: 0,
  errors: 0,
  details: [] as unknown[],
};

function makeDeps(over: AnyDeps = {}): FetchDeps {
  const base: FetchDeps = {
    collectCandidates: (async () => []) as any,
    downloadToFile: defaultDownload as any,
    probeRemoteSize: (async () => null) as any,
    verifyIntegrity: (async () => ({
      ok: true,
      level: "probe",
      detail: { bytes: 1000 },
      warnings: [],
      realTags: {
        title: "Song", artist: "A", album: "Alb", albumArtist: "A",
        trackNo: null, trackTotal: null, year: null, genre: "", lyric: "", hasCover: false, durationSec: 200,
      },
    })) as any,
    probeFile: (async (file: string) => {
      const flac = file.endsWith(".flac");
      return {
        path: file,
        bytes: flac ? 22_500_000 : 8_000_000,
        container: flac ? "flac" : "mp3",
        bitDepth: flac ? 16 : undefined,
        bitrateKbps: flac ? 900 : 320,
        sampleRateHz: 44100,
        durationSec: 200,
        hasCover: false,
      };
    }) as any,
    writeTags: (async (src: string) => ({ ok: true, file: src, bytes: 1000, mtimeMs: Date.now(), warnings: [] })) as any,
    transcodeFile: (async (src: string) => ({
      ok: true,
      srcPath: src,
      dstPath: src,
      skipped: true,
      bytes: 1000,
      warnings: [],
    })) as any,
    finalizeFile: (() => ({ action: "write", finalPath: join(DL, "out.mp3"), warnings: [] })) as any,
    findExistingPlayable: (() => null) as any,
    scanLocalFiles: (async () => ({ added: 0, updated: 0, failed: 0, skipped: 0 })) as any,
    ensureDownloadSource: (() => ({
      sourceId: "src-1",
      created: true,
      reusedExisting: false,
      ancestorSourceId: null,
    })) as any,
    rankCandidates: ((c: Candidate[]) => c) as any,
    // 增值项（歌词/封面/元数据 provider）：默认关闭，避免单测触达真实插件沙箱。
    searchLyrics: (async () => null) as any,
    searchCover: (async () => null) as any,
    searchMetadata: (async () => null) as any,
    searchLyricsWithEvidence: (async () => null) as any,
    searchCoverWithEvidence: (async () => null) as any,
    searchMetadataWithEvidence: (async () => null) as any,
    // 专辑多平台一致判定：默认无一致结果（走既有的候选投票/歌名兜底路径）。
    searchAlbumConsensus: (async () => null) as any,
    // PATCH17 下载尝试台账：默认桩掉（真实实现是 DB 单例，跨用例污染 —— 用例 A 记过的
    // 键会让用例 B 的同键 target 被冷却秒跳）。台账行为由 attempts.test.ts 专测；
    // 2026-10-11 定调 B 后冷却入口是 shouldSkipByCooldown（永久失效类不冷却）。
    shouldSkipByCooldown: (() => false) as any,
    lastDownloadAttempt: (() => null) as any,
    recordDownloadAttempt: (() => undefined) as any,
    // PATCH21 死链清理：同样桩掉。真实实现直连 DB 单例（会跨用例污染），且它删库是
    // 不可逆动作，单测里绝不该真跑。结算逻辑由 deadSongPurge.test.ts 与本文件 29-31 专测。
    purgeDeadSongs: (() => ({ ...emptyPurge })) as any,
    rollbackPermanentFailure: (() => undefined) as any,
  };
  const merged = { ...base, ...over } as any;
  // 兼容旧用例只 mock 旧 provider 函数：WithEvidence 版本自动包一层候选证据 + 判官校验。
  if (!("searchLyricsWithEvidence" in (over as any))) {
    merged.searchLyricsWithEvidence = async (input: any, opts: any) => {
      const text = await merged.searchLyrics(input, opts);
      if (!text) return null;
      const match = { title: input?.title, artist: input?.artist, album: input?.album, durationSec: input?.duration };
      if (opts?.validateLyrics && !opts.validateLyrics(text, match)) return null;
      return { text, match };
    };
  }
  if (!("searchCoverWithEvidence" in (over as any))) {
    merged.searchCoverWithEvidence = async (input: any, opts: any) => {
      const url = await merged.searchCover(input, opts);
      if (!url) return null;
      const match = { title: input?.title, artist: input?.artist, album: input?.album, durationSec: input?.duration };
      if (opts?.validateCover && !opts.validateCover(url, match)) return null;
      return { url, match };
    };
  }
  if (!("searchMetadataWithEvidence" in (over as any))) {
    merged.searchMetadataWithEvidence = async (input: any, opts: any) => {
      const meta = await merged.searchMetadata(input, opts);
      if (!meta) return null;
      const match = meta.match || { title: input?.title, artist: input?.artist, album: input?.album, durationSec: input?.duration };
      if (opts?.validateMetadata && !opts.validateMetadata(meta, match)) return null;
      return { metadata: { ...meta, match }, match };
    };
  }
  return merged as FetchDeps;
}

function cand(o: {
  id: string;
  url: string;
  container?: string;
  bitrateKbps?: number;
  bitDepth?: number;
}): Candidate {
  return {
    id: o.id,
    pluginId: "gmd",
    platform: "wy",
    url: o.url,
    sourceRank: 0,
    declared: { container: o.container, bitrateKbps: o.bitrateKbps, bitDepth: o.bitDepth },
  };
}

function tgt(o: { id: string; title: string; artist?: string; album?: string; durationSec?: number }): FetchTarget {
  return { id: o.id, title: o.title, artist: o.artist, album: o.album, durationSec: o.durationSec };
}

/** 统一注入合法的下载/缓存目录（避免 orchestrator 真的去 /MUSIC 下建目录）。 */
function run(
  over: Omit<Partial<RunFetchPipelineOptions>, "config"> & { config?: Partial<FetchConfig> },
): Promise<FetchPipelineResult> {
  return runFetchPipeline({
    ...over,
    config: { downloadRoot: DL, cacheRoot: CA, ...(over.config ?? {}) },
  });
}

const oneMp3 = async () => [cand({ id: "c", url: "http://h/a.mp3", container: "mp3", bitrateKbps: 320 })];

// ==================== 用例 ====================

describe("runFetchPipeline", () => {
  it("1. 本地已有 → skipped + ALREADY_IN_LIBRARY，零取链零下载（需求 3）", async () => {
    const collect = vi.fn(async () => [cand({ id: "c1", url: "http://h/a.mp3", container: "mp3", bitrateKbps: 320 })]);
    const dl = vi.fn(defaultDownload);
    const deps = makeDeps({
      collectCandidates: collect,
      downloadToFile: dl,
      findExistingPlayable: () => ({
        songId: "s1",
        path: "l:src:/m/a.mp3",
        kind: "local",
        title: "Song",
        artist: "A",
        album: "",
        durationSec: 200,
      }),
    });
    const r = await run({
      targets: [tgt({ id: "t1", title: "Song", artist: "A", durationSec: 200 })],
      sourceId: "src-1",
      deps,
    });
    expect(r.items[0].status).toBe("skipped");
    expect(r.items[0].errorCode).toBe("ALREADY_IN_LIBRARY");
    expect(collect).not.toHaveBeenCalled();
    expect(dl).not.toHaveBeenCalled();
  });

  it("2. 最优档失败 → 降档兜底：flac 404 后继续试 320k（v5.1.18，不再整曲判死）", async () => {
    const dl = vi.fn(defaultDownload);
    const deps = makeDeps({
      collectCandidates: async () => [
        cand({ id: "c128", url: "http://h/128.mp3", container: "mp3", bitrateKbps: 128 }),
        cand({ id: "c320", url: "http://h/320.mp3", container: "mp3", bitrateKbps: 320 }),
        cand({ id: "cflac", url: "http://h/fail.flac", container: "flac", bitrateKbps: 900, bitDepth: 16 }),
      ],
      downloadToFile: dl,
      rankCandidates: realRankCandidates as any,
    });
    const r = await run({
      targets: [tgt({ id: "t1", title: "Song", durationSec: 200 })],
      sourceId: "src-1",
      config: { quality: { preferLossless: false } },
      deps,
    });
    expect(r.items[0].status).toBe("done");
    expect(dl).toHaveBeenCalledTimes(2);
    // 先试最优档（flac），失败后降到 320k —— 而不是把整曲判死。
    expect(dl.mock.calls[0][0].url).toContain("flac");
    expect(String(dl.mock.calls[1][0].url)).toContain("320");
  });

  it("2b. strictBestTier=false → 只在最优档内换源，最优档全失败即失败（旧行为保留）", async () => {
    const dl = vi.fn(defaultDownload);
    const deps = makeDeps({
      collectCandidates: async () => [
        cand({ id: "c320", url: "http://h/320.mp3", container: "mp3", bitrateKbps: 320 }),
        cand({ id: "cflac", url: "http://h/fail.flac", container: "flac", bitrateKbps: 900, bitDepth: 16 }),
      ],
      downloadToFile: dl,
      rankCandidates: realRankCandidates as any,
    });
    const r = await run({
      targets: [tgt({ id: "t1", title: "Song", durationSec: 200 })],
      sourceId: "src-1",
      config: { quality: { preferLossless: false }, strictBestTier: false },
      deps,
    });
    expect(r.items[0].status).toBe("failed");
    expect(dl).toHaveBeenCalledTimes(1);
    expect(dl.mock.calls[0][0].url).toContain("flac");
  });

  it("3. 同档内可换源：第一个 flac 失败 → 第二个 flac 成功（attempts=2）", async () => {
    const dl = vi.fn(defaultDownload);
    const deps = makeDeps({
      collectCandidates: async () => [
        cand({ id: "f1", url: "http://h/fail.flac", container: "flac", bitrateKbps: 900, bitDepth: 16 }),
        cand({ id: "f2", url: "http://h/ok.flac", container: "flac", bitrateKbps: 900, bitDepth: 16 }),
      ],
      downloadToFile: dl,
    });
    const r = await run({ targets: [tgt({ id: "t1", title: "Song", durationSec: 200 })], sourceId: "src-1", deps });
    expect(r.items[0].status).toBe("done");
    expect(r.items[0].attempts).toBe(2);
    expect(dl).toHaveBeenCalledTimes(2);
  });

  it("4. 降档兜底只在质量门槛之内：低于门槛的 128k 一次都不试", async () => {
    const dl = vi.fn(defaultDownload);
    const deps = makeDeps({
      collectCandidates: async () => [
        cand({ id: "f1", url: "http://h/fail.flac", container: "flac", bitrateKbps: 900, bitDepth: 16 }),
        cand({ id: "m320", url: "http://h/320.mp3", container: "mp3", bitrateKbps: 320 }),
        cand({ id: "m128", url: "http://h/128.mp3", container: "mp3", bitrateKbps: 128 }),
      ],
      downloadToFile: dl,
      rankCandidates: realRankCandidates as any,
    });
    const r = await run({
      targets: [tgt({ id: "t1", title: "Song", durationSec: 200 })],
      sourceId: "src-1",
      config: { quality: { qualityFloor: "320", minBitrateKbps: 320, preferLossless: false } },
      deps,
    });
    expect(r.items[0].status).toBe("done");
    expect(String(dl.mock.calls[dl.mock.calls.length - 1][0].url)).toContain("320");
    expect(dl.mock.calls.some((c: any[]) => String(c[0].url).includes("128"))).toBe(false);
  });

  it("5. 完整性失败 → 换候选；全失败 → failed + 最后错误码，rejected 长度=尝试次数", async () => {
    const verify = vi.fn(async () => ({
      ok: false,
      level: "probe",
      code: "INTEGRITY_FAILED",
      detail: { bytes: 1 },
      warnings: ["文件头不是音频"],
    }));
    const deps = makeDeps({
      collectCandidates: async () => [
        cand({ id: "a", url: "http://h/a.flac", container: "flac", bitrateKbps: 900, bitDepth: 16 }),
        cand({ id: "b", url: "http://h/b.flac", container: "flac", bitrateKbps: 900, bitDepth: 16 }),
      ],
      verifyIntegrity: verify,
    });
    const r = await run({ targets: [tgt({ id: "t1", title: "Song", durationSec: 200 })], sourceId: "src-1", deps });
    const it0 = r.items[0];
    expect(it0.status).toBe("failed");
    expect(it0.errorCode).toBe("INTEGRITY_FAILED");
    expect(it0.attempts).toBe(2);
    expect(it0.rejected.length).toBe(it0.attempts);
  });

  it("6. 假无损（flac 实测 300kbps）不再单独拒：按真实码率归 320 档，照常落盘", async () => {
    const finalize = vi.fn(() => ({ action: "write" as const, finalPath: join(DL, "x.flac"), warnings: [] }));
    const deps = makeDeps({
      collectCandidates: async () => [
        cand({ id: "fl", url: "http://h/fake.flac", container: "flac", bitrateKbps: 900, bitDepth: 16 }),
      ],
      // 声明 900kbps，下载后实测只有 300kbps（有损转 flac）。7.5MB / 200s = 300kbps。
      // 注意 downloadToFile 报的体积必须与之一致：probed.bytes 取的是**下载回执**的字节数。
      downloadToFile: (async (o: { url: string; destPath: string }) => {
        mkdirSync(dirname(o.destPath), { recursive: true });
        writeFileSync(o.destPath, "DATA");
        return {
          bytes: 7_500_000,
          httpStatus: 200,
          sha256: "s",
          rangeSupported: true,
          finalUrl: o.url,
          partial: false,
        };
      }) as any,
      probeFile: async (file: string) => ({
        path: file,
        bytes: 7_500_000,
        container: "flac",
        bitDepth: 16,
        sampleRateHz: 44100,
        durationSec: 200,
        bitrateKbps: 300,
        hasCover: false,
      }),
      finalizeFile: finalize,
    });
    const r = await run({ targets: [tgt({ id: "t1", title: "Song", durationSec: 200 })], sourceId: "src-1", deps });
    // 「flac 只是容器」：300kbps 归 320 档 → any 门槛放行 → 不落无损目录、不报假无损
    expect(r.items[0].status).toBe("done");
    expect(r.items[0].rejected ?? []).toHaveLength(0);
    expect(finalize).toHaveBeenCalledTimes(1);
    const arg = finalize.mock.calls[0][0] as any;
    expect(arg.destRootOverride).toBeUndefined();
    expect(arg.destDirOverride).toBeUndefined();
  });

  it("7. 试听片段被拒（时长超差），不落盘", async () => {
    const finalize = vi.fn();
    const deps = makeDeps({
      collectCandidates: oneMp3,
      probeFile: async (file: string) => ({
        path: file,
        bytes: 8_000_000,
        container: "mp3",
        bitrateKbps: 320,
        sampleRateHz: 44100,
        durationSec: 30,
        hasCover: false,
      }),
      finalizeFile: finalize,
    });
    const r = await run({ targets: [tgt({ id: "t1", title: "Song", durationSec: 200 })], sourceId: "src-1", deps });
    expect(r.items[0].status).toBe("failed");
    expect(r.items[0].rejected[0].detail).toMatch(/时长/);
    // 时长超差在本流水线里可能由两道守卫拦截：上游 meetsFloor → BELOW_BAR（本例先命中），
    // 或完整歌曲守卫 → DURATION_MISMATCH。真正要钉死的是**两道都绝不能落成
    // INTEGRITY_FAILED** —— 它在永久失效白名单里，会把「只是下了别的版本、歌还能在线
    // 播放」的条目判成死链移出曲库（2026-10-11 生产实测）。
    expect(["BELOW_BAR", "DURATION_MISMATCH"]).toContain(r.items[0].errorCode);
    expect(r.items[0].errorCode).not.toBe("INTEGRITY_FAILED");
    expect(finalize).not.toHaveBeenCalled();
  });

  it("8. 任务内重复 target → 第二个 DUPLICATE_TARGET", async () => {
    const deps = makeDeps({ collectCandidates: oneMp3 });
    const r = await run({
      targets: [
        tgt({ id: "t1", title: "Same", artist: "A", durationSec: 200 }),
        tgt({ id: "t2", title: "Same", artist: "A", durationSec: 200 }),
      ],
      sourceId: "src-1",
      deps,
    });
    expect(r.items[0].status).toBe("done");
    expect(r.items[1].status).toBe("skipped");
    expect(r.items[1].errorCode).toBe("DUPLICATE_TARGET");
  });

  it("10. 转码开关：开→调用且 finalPath 来自转码后路径；关→不调用", async () => {
    const captured: string[] = [];
    const fin = vi.fn((o: any) => {
      captured.push(o.cachePath);
      return { action: "write" as const, finalPath: join(DL, "f.flac"), warnings: [] };
    });
    const tr = vi.fn(async (src: string) => ({
      ok: true,
      srcPath: src,
      dstPath: src.replace(/\.mp3$/, ".flac"),
      skipped: false,
      bytes: 1000,
      warnings: [],
    }));
    const deps = makeDeps({ collectCandidates: oneMp3, finalizeFile: fin, transcodeFile: tr });
    const r = await run({ targets: [tgt({ id: "t1", title: "A", durationSec: 200 })], sourceId: "src-1", deps });
    expect(r.items[0].status).toBe("done");
    expect(tr).toHaveBeenCalledTimes(1);
    expect(String(captured[0]).endsWith(".flac")).toBe(true);

    const tr2 = vi.fn();
    const deps2 = makeDeps({ collectCandidates: oneMp3, transcodeFile: tr2 });
    await run({
      targets: [tgt({ id: "t1", title: "A", durationSec: 200 })],
      sourceId: "src-1",
      config: { transcodeEnabled: false },
      deps: deps2,
    });
    expect(tr2).not.toHaveBeenCalled();
  });

  it("11. 转码失败 = 硬前置失败：候选判失败换下一候选，绝不落未转码成品（产品定调 2026-10-10）", async () => {
    const tr = vi.fn(async () => {
      throw new Error("ffmpeg boom");
    });
    const deps = makeDeps({ collectCandidates: oneMp3, transcodeFile: tr });
    const r = await run({ targets: [tgt({ id: "t1", title: "A", durationSec: 200 })], sourceId: "src-1", deps });
    expect(r.items[0].status).toBe("failed");
    expect(r.items[0].errorCode).toBe("TRANSCODE_FAILED");
  });

  it("12. 落盘时已存在更优文件（finalize=keep）→ skipped，且不再试其他候选", async () => {
    const dl = vi.fn(defaultDownload);
    const deps = makeDeps({
      collectCandidates: async () => [
        cand({ id: "a", url: "http://h/a.flac", container: "flac", bitrateKbps: 900, bitDepth: 16 }),
        cand({ id: "b", url: "http://h/b.flac", container: "flac", bitrateKbps: 900, bitDepth: 16 }),
      ],
      downloadToFile: dl,
      finalizeFile: () => ({ action: "keep" as const, warnings: [] }),
    });
    const r = await run({ targets: [tgt({ id: "t1", title: "A", durationSec: 200 })], sourceId: "src-1", deps });
    expect(r.items[0].status).toBe("skipped");
    expect(r.items[0].errorCode).toBe("ALREADY_IN_LIBRARY");
    expect(r.items[0].attempts).toBe(1);
    expect(dl).toHaveBeenCalledTimes(1);
  });

  it("13. 入库攒批：scanBatchSize=3 时 5 首成功 → scanLocalFiles 调 2 次（3+2）", async () => {
    const scan = vi.fn(async () => ({ added: 1, updated: 0, failed: 0, skipped: 0 }));
    const fin = vi.fn((o: any) => ({
      action: "write" as const,
      finalPath: join(DL, `${o.target.title}.mp3`),
      warnings: [],
    }));
    const deps = makeDeps({ collectCandidates: oneMp3, finalizeFile: fin, scanLocalFiles: scan });
    const targets = ["A", "B", "C", "D", "E"].map((s, i) => tgt({ id: `t${i}`, title: s, durationSec: 200 }));
    const r = await run({ targets, sourceId: "src-1", config: { scanBatchSize: 3 }, deps });
    expect(r.items.filter((i) => i.status === "done").length).toBe(5);
    expect(scan).toHaveBeenCalledTimes(2);
    expect(scan.mock.calls[0][1].length).toBe(3);
    expect(scan.mock.calls[1][1].length).toBe(2);
    expect(r.counts.added).toBe(2);
  });

  it("14. abort → 剩余 target 全 cancelled", async () => {
    const ac = new AbortController();
    ac.abort();
    const deps = makeDeps({ collectCandidates: oneMp3 });
    const r = await run({
      targets: [tgt({ id: "t1", title: "A" }), tgt({ id: "t2", title: "B" })],
      sourceId: "src-1",
      signal: ac.signal,
      deps,
    });
    expect(r.items.length).toBe(2);
    expect(r.items.every((i) => i.status === "cancelled")).toBe(true);
  });

  it("15. 非法配置（cacheRoot 在 downloadRoot 内）→ 整体失败，warnings 含中文原因", async () => {
    const r = await run({
      targets: [tgt({ id: "t1", title: "A" })],
      sourceId: "src-1",
      config: { downloadRoot: "/MUSIC/DL", cacheRoot: "/MUSIC/DL/cache" },
      deps: makeDeps(),
    });
    expect(r.items.length).toBe(0);
    expect(r.warnings.some((w) => w.includes("cacheRoot 位于 downloadRoot 之内"))).toBe(true);
  });

  it("16. 无质量声明的候选（聚合源）不再被判 BELOW_BAR 误杀，可正常下完（生产回归）", async () => {
    // 贴近真实：go-music-dl 只给 URL + 平台歌曲 id，不声明容器/比特率。
    const bare: Candidate = {
      id: "go-music-dl:kg:B6A303C9CDA8E6C4C0B2FB0B23A570C6",
      pluginId: "go-music-dl",
      platform: "kg",
      url: "https://cdn.example.com/x.mp3",
      sourceRank: 0,
      title: "Shape of You",
      artist: "Ed Sheeran",
    };
    const deps = makeDeps({ collectCandidates: async () => [bare], rankCandidates: realRankCandidates as any });
    const r = await run({
      targets: [tgt({ id: "t1", title: "Shape of You", artist: "Ed Sheeran", durationSec: 200 })],
      sourceId: "src-1",
      deps,
    });
    // 关键：不能被质量预筛一票否决（历史上「全部候选未达质量门槛」的主因之一），
    // 必须真的进入下载并下完（真实码率由下载后探针给出，不靠信源声明）。
    expect(r.items[0].errorCode).not.toBe("BELOW_BAR");
    expect(r.items[0].status).toBe("done");
  });

  it("17. 增值标签：genre / lyric / cover 都写入，封面优先用候选自带 coverUrl", async () => {
    let got: any;
    const writeTags = vi.fn(async (src: string, tags: any) => {
      got = tags;
      return { ok: true, file: src, bytes: 1000, mtimeMs: Date.now(), warnings: [] };
    });
    const coverSearch = vi.fn(async () => "http://h/should-not-be-called.jpg");
    const deps = makeDeps({
      collectCandidates: async () => [
        {
          ...cand({ id: "c", url: "http://h/a.mp3", container: "mp3", bitrateKbps: 320 }),
          title: "Song",
          artist: "A",
          album: "Alb",
          genre: "Pop",
          coverUrl: "http://h/cover.jpg",
        },
      ],
      writeTags,
      searchLyrics: (async () => "[00:01.00]la la\n[00:02.00]la la\n[00:03.00]la la\n[00:04.00]la la\n[00:05.00]la la") as any,
      searchCover: coverSearch as any,
    });
    const r = await run({
      targets: [tgt({ id: "t1", title: "Song", artist: "A", album: "Alb", durationSec: 200 })],
      sourceId: "src-1",
      deps,
    });
    expect(r.items[0].status).toBe("done");
    expect(got.genre).toBe("Pop");
    expect(got.lyric).toBe("[00:01.00]la la\n[00:02.00]la la\n[00:03.00]la la\n[00:04.00]la la\n[00:05.00]la la");
    expect(Buffer.isBuffer(got.cover)).toBe(true);
    expect((got.cover as Buffer).length).toBeGreaterThan(0);
    expect(coverSearch).not.toHaveBeenCalled(); // 候选自带 coverUrl → 不调 provider
  });

  it("17b. D7 真实标签写入：别名等价保留目标规范写法，其余真实标签优先，占位专辑被清理", async () => {
    sqlite
      .prepare(
        "INSERT OR REPLACE INTO artist_alias (alias, alias_norm, canonical, canonical_norm, kind, source, updated_at) VALUES (?,?,?,?,?,?,?)",
      )
      .run("A-Lin", "alin", "黄丽玲", "黄丽玲", "alias", "test", "");
    let got: any;
    const writeTags = vi.fn(async (src: string, tags: any) => {
      got = tags;
      return { ok: true, file: src, bytes: 1000, mtimeMs: Date.now(), warnings: [] };
    });
    const lyricSearch = vi.fn(async (_input: any, opts: any) => {
      const text = "[00:01.00]一\n[00:10.00]二\n[00:20.00]三\n[00:30.00]四\n[00:40.00]五";
      const match = { title: "Song", artist: "A-Lin", album: "真专辑", durationSec: 200 };
      if (opts?.validateLyrics && !opts.validateLyrics(text, match)) return null;
      return { text, match };
    });
    const deps = makeDeps({
      collectCandidates: async () => [
        {
          ...cand({ id: "c", url: "http://h/a.mp3", container: "mp3", bitrateKbps: 320 }),
          title: "Song",
          artist: "黄丽玲",
          album: "Unknown Album",
          genre: "Pop",
        },
      ],
      verifyIntegrity: async () => ({
        ok: true,
        level: "probe",
        detail: { bytes: 1000 },
        warnings: [],
        realTags: {
          title: "Song", artist: "A-Lin", album: "真专辑", albumArtist: "AA",
          trackNo: 3, trackTotal: 12, year: 2024, genre: "Rock",
          lyric: "", hasCover: false, durationSec: 200,
        },
      }),
      writeTags,
      searchLyricsWithEvidence: lyricSearch,
    });
    const r = await run({
      targets: [tgt({ id: "t1", title: "Song", artist: "黄丽玲", album: "Unknown Album", durationSec: 200 })],
      sourceId: "src-1",
      deps,
    });
    expect(r.items[0].status).toBe("done");
    expect(got.title).toBe("Song");
    expect(got.artist).toBe("黄丽玲"); // 别名等价 ⇒ 保留目标规范写法
    expect(got.album).toBe("真专辑");
    expect(got.albumArtist).toBe("AA");
    expect(got.track).toBe(3);
    expect(got.trackTotal).toBe(12);
    expect(got.year).toBe(2024);
    expect(got.genre).toBe("Rock"); // 真实标签优先于信源声明 Pop
    expect(got.lyric).toContain("一");
    expect(lyricSearch).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Song", artist: "A-Lin", album: "真专辑", duration: 200 }),
      expect.anything(),
    );
  });

  it("18. 无候选封面 → 回落 searchCover provider 取图", async () => {
    const coverSearch = vi.fn(async () => "http://h/from-provider.jpg");
    const writeTags = vi.fn(async (src: string, tags: any) => {
      expect(Buffer.isBuffer(tags.cover)).toBe(true);
      return { ok: true, file: src, bytes: 1000, mtimeMs: Date.now(), warnings: [] };
    });
    const deps = makeDeps({ collectCandidates: oneMp3, searchCover: coverSearch as any, writeTags });
    const r = await run({ targets: [tgt({ id: "t1", title: "A", durationSec: 200 })], sourceId: "src-1", deps });
    expect(r.items[0].status).toBe("done");
    expect(coverSearch).toHaveBeenCalledTimes(1);
  });

  it("19. 增值项全失败不致命：仍 done，只多 warnings（歌词/封面各一条）", async () => {
    const deps = makeDeps({
      collectCandidates: async () => [
        {
          ...cand({ id: "c", url: "http://h/a.mp3", container: "mp3", bitrateKbps: 320 }),
          coverUrl: "http://h/fail-cover.jpg",
        },
      ],
      searchLyrics: (async () => {
        throw new Error("lyric provider down");
      }) as any,
      searchCover: (async () => {
        throw new Error("cover provider down");
      }) as any,
    });
    const r = await run({ targets: [tgt({ id: "t1", title: "A", durationSec: 200 })], sourceId: "src-1", deps });
    expect(r.items[0].status).toBe("done");
    expect(r.warnings.some((w) => w.includes("歌词获取失败"))).toBe(true);
    expect(r.warnings.some((w) => w.includes("封面下载失败") || w.includes("封面获取失败"))).toBe(true);
  });

  it("21. 洗版原地替换：假无损但有效码率高于原件 → done，落回原目录，按原 sourceId 入库", async () => {
    const origDir = join(DL, "Artist");
    mkdirSync(origDir, { recursive: true });
    const origFile = join(origDir, "old.mp3");
    writeFileSync(origFile, "OLD");
    const upgTarget: FetchTarget = {
      id: "upgrade:old-1",
      title: "Song",
      artist: "Artist",
      sourceData: JSON.stringify({
        upgrade: { songId: "old-1", path: `l:dl-x:${origFile}`, suffix: "mp3", bitRate: 500 },
      }),
    };
    // 候选 flac：13,750,000 字节 / 200s = 550kbps —— 假无损（<700）但 > 原件基准 500 → 接受。
    const finalize = vi.fn(() => ({
      action: "write" as const,
      finalPath: join(origDir, "Song - Artist.flac"),
      warnings: [],
    }));
    const scans: string[] = [];
    const deps = makeDeps({
      collectCandidates: async () => [
        cand({ id: "fl", url: "http://h/x.flac", container: "flac", bitrateKbps: 999, bitDepth: 16 }),
      ],
      downloadToFile: (async (o: { url: string; destPath: string }) => {
        mkdirSync(dirname(o.destPath), { recursive: true });
        writeFileSync(o.destPath, Buffer.alloc(13_750_000, 1));
        return {
          bytes: 13_750_000,
          httpStatus: 200,
          sha256: "s",
          rangeSupported: true,
          finalUrl: o.url,
          partial: false,
        };
      }) as any,
      probeFile: (async (file: string) => ({
        path: file,
        bytes: 13_750_000,
        container: "flac",
        bitDepth: 16,
        bitrateKbps: 550,
        sampleRateHz: 44100,
        durationSec: 200,
        hasCover: false,
      })) as any,
      finalizeFile: finalize,
      scanLocalFiles: (async (sid: string) => {
        scans.push(sid);
        return { added: 1, updated: 0, failed: 0, skipped: 0 };
      }) as any,
    });
    const r = await run({
      targets: [upgTarget],
      sourceId: "src-1",
      deps,
      originalDisposal: { action: "keep", allowedRoots: [DL] },
    });
    expect(r.items[0].status).toBe("done");
    expect(r.items[0].inPlace).toEqual({ fsPath: origFile, sourceId: "dl-x" });
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(finalize.mock.calls[0][0].destDirOverride).toBe(origDir);
    expect(scans).toContain("dl-x");
  });

  it("22. 原地替换基线：假无损且有效码率不高于原件 → 仍 FAKE_LOSSLESS，不落盘", async () => {
    const origFile = join(DL, "Artist", "old.mp3");
    const upgTarget: FetchTarget = {
      id: "upgrade:old-2",
      title: "Song",
      artist: "Artist",
      sourceData: JSON.stringify({
        upgrade: { songId: "old-2", path: `l:dl-x:${origFile}`, suffix: "mp3", bitRate: 600 },
      }),
    };
    const finalize = vi.fn(() => ({ action: "write" as const, finalPath: join(DL, "x.flac"), warnings: [] }));
    const deps = makeDeps({
      collectCandidates: async () => [
        cand({ id: "fl", url: "http://h/x.flac", container: "flac", bitrateKbps: 999, bitDepth: 16 }),
      ],
      downloadToFile: (async (o: { url: string; destPath: string }) => {
        mkdirSync(dirname(o.destPath), { recursive: true });
        writeFileSync(o.destPath, Buffer.alloc(13_750_000, 1));
        return {
          bytes: 13_750_000,
          httpStatus: 200,
          sha256: "s",
          rangeSupported: true,
          finalUrl: o.url,
          partial: false,
        };
      }) as any,
      probeFile: (async (file: string) => ({
        path: file,
        bytes: 13_750_000,
        container: "flac",
        bitDepth: 16,
        bitrateKbps: 550,
        sampleRateHz: 44100,
        durationSec: 200,
        hasCover: false,
      })) as any,
      finalizeFile: finalize,
    });
    const r = await run({
      targets: [upgTarget],
      sourceId: "src-1",
      deps,
      originalDisposal: { action: "keep", allowedRoots: [DL] },
    });
    expect(r.items[0].status).toBe("failed");
    expect(r.items[0].errorCode).toBe("FAKE_LOSSLESS");
    expect(finalize).not.toHaveBeenCalled();
  });

  it("23. 洗版抢救通道：rank 全拒但声明无损高于原件 → 下载验证后原地替换", async () => {
    const origDir = join(DL, "Artist");
    mkdirSync(origDir, { recursive: true });
    const origFile = join(origDir, "old.mp3");
    writeFileSync(origFile, "OLD");
    const upgTarget: FetchTarget = {
      id: "upgrade:old-3",
      title: "Song",
      artist: "Artist",
      sourceData: JSON.stringify({
        upgrade: { songId: "old-3", path: `l:dl-x:${origFile}`, suffix: "mp3", bitRate: 500 },
      }),
    };
    const finalize = vi.fn(() => ({
      action: "write" as const,
      finalPath: join(origDir, "Song - Artist.flac"),
      warnings: [],
    }));
    const downloads = vi.fn();
    const deps = makeDeps({
      collectCandidates: async () => [
        cand({ id: "fl", url: "http://h/x.flac", container: "flac", bitrateKbps: 600, bitDepth: 16 }),
      ],
      rankCandidates: (() => []) as any, // 预筛全军覆没 → 触发抢救通道
      downloadToFile: (async (o: { url: string; destPath: string }) => {
        downloads();
        mkdirSync(dirname(o.destPath), { recursive: true });
        writeFileSync(o.destPath, Buffer.alloc(13_750_000, 1)); // 实测 550kbps：假无损但 > 500
        return { bytes: 13_750_000, httpStatus: 200, sha256: "s", rangeSupported: true, finalUrl: o.url, partial: false };
      }) as any,
      probeFile: (async (file: string) => ({
        path: file,
        bytes: 13_750_000,
        container: "flac",
        bitDepth: 16,
        bitrateKbps: 550,
        sampleRateHz: 44100,
        durationSec: 200,
        hasCover: false,
      })) as any,
      finalizeFile: finalize,
      scanLocalFiles: (async () => ({ added: 1, updated: 0, failed: 0, skipped: 0 })) as any,
    });
    const r = await run({
      targets: [upgTarget],
      sourceId: "src-1",
      deps,
      originalDisposal: { action: "keep", allowedRoots: [DL] },
    });
    expect(r.items[0].status).toBe("done");
    expect(r.items[0].inPlace).toEqual({ fsPath: origFile, sourceId: "dl-x" });
    expect(downloads).toHaveBeenCalledTimes(1);
    expect(finalize.mock.calls[0][0].destDirOverride).toBe(origDir);
  });

  it("24. 洗版抢救通道：声明码率不高于原件 → 不浪费下载，照旧 BELOW_BAR", async () => {
    const origFile = join(DL, "old2.mp3");
    const upgTarget: FetchTarget = {
      id: "upgrade:old-4",
      title: "Song",
      artist: "Artist",
      sourceData: JSON.stringify({
        upgrade: { songId: "old-4", path: `l:dl-x:${origFile}`, suffix: "mp3", bitRate: 500 },
      }),
    };
    const downloads = vi.fn();
    const deps = makeDeps({
      collectCandidates: async () => [
        cand({ id: "fl", url: "http://h/x.flac", container: "flac", bitrateKbps: 400, bitDepth: 16 }),
        cand({ id: "mp", url: "http://h/a.mp3", container: "mp3", bitrateKbps: 320 }),
      ],
      rankCandidates: (() => []) as any,
      downloadToFile: (async (o: { url: string; destPath: string }) => {
        downloads();
        throw new Error("不应下载");
      }) as any,
    });
    const r = await run({
      targets: [upgTarget],
      sourceId: "src-1",
      deps,
      originalDisposal: { action: "keep", allowedRoots: [DL] },
    });
    expect(r.items[0].status).toBe("failed");
    expect(r.items[0].errorCode).toBe("BELOW_BAR");
    expect(downloads).not.toHaveBeenCalled();
  });

  it("25. 直链体积预探：声明码率缺失 → 估算回填，但**不再**据估算在下载前预拒", async () => {
    const probes: string[] = [];
    const downloadedUrls: string[] = [];
    const deps = makeDeps({
      collectCandidates: async () => [
        cand({ id: "lx1", url: "http://h/a.flac", container: "flac" }), // 无声明码率
        cand({ id: "g1", url: "http://h/b.flac", container: "flac", bitrateKbps: 999, bitDepth: 16 }),
      ],
      probeRemoteSize: (async (o: { url: string }) => {
        probes.push(o.url);
        return o.url.endsWith("a.flac") ? 10_000_000 : null; // 10MB / 200s = 400kbps
      }) as any,
      downloadToFile: (async (o: { url: string; destPath: string }) => {
        downloadedUrls.push(o.url);
        mkdirSync(dirname(o.destPath), { recursive: true });
        writeFileSync(o.destPath, Buffer.alloc(22_500_000, 1));
        return { bytes: 22_500_000, httpStatus: 200, sha256: "s", rangeSupported: true, finalUrl: o.url, partial: false };
      }) as any,
    });
    const r = await run({
      targets: [tgt({ id: "t25", title: "Song", artist: "Artist", durationSec: 200 })],
      sourceId: "src-1",
      deps,
      // 不传 originalDisposal → 非洗版路径
    });
    expect(r.items[0].status).toBe("done");
    expect(probes).toEqual(["http://h/a.flac"]); // 只有缺声明的 lx1 被预探
    // 产品定调 2026-10-11：估算值只用于**排序**，不再据此在下载前拒收 ——
    // 「没下载过的歌即便是假无损也该落流媒体目录」，真假一律以下载后探针为准。
    expect(downloadedUrls).toEqual(["http://h/a.flac"]);
    expect(r.items[0].rejected ?? []).toHaveLength(0);
  });

  it("20. 转码透传响度归一化参数（cfg 默认开，目标 -14 LUFS）", async () => {
    const seen: any[] = [];
    const tr = vi.fn(async (src: string, o: any) => {
      seen.push(o);
      return { ok: true, srcPath: src, dstPath: src.replace(/\.mp3$/, ".flac"), skipped: false, bytes: 1000, warnings: [] };
    });
    const deps = makeDeps({ collectCandidates: oneMp3, transcodeFile: tr });
    await run({ targets: [tgt({ id: "t1", title: "A", durationSec: 200 })], sourceId: "src-1", deps });
    expect(tr).toHaveBeenCalledTimes(1);
    expect(seen[0].loudnessNormalize).toBe(true);
    expect(seen[0].loudnessTargetLufs).toBe(-14);
    expect(seen[0].loudnessTwoPass).toBe(true);
  });

  it("26. 台账冷却（PATCH17）：最近试过 → 秒跳，不取链不下载；终态回调落 onItem", async () => {
    const collect = vi.fn(oneMp3);
    const dl = vi.fn(defaultDownload);
    const seenItems: any[] = [];
    const deps = makeDeps({
      collectCandidates: collect,
      downloadToFile: dl,
      shouldSkipByCooldown: ((k: string) => k === "t1") as any,
    });
    const r = await run({
      targets: [tgt({ id: "t1", title: "A", durationSec: 200 })],
      sourceId: "src-1",
      deps,
      onItem: (o) => seenItems.push(o),
    });
    expect(r.items[0].status).toBe("skipped");
    expect(r.items[0].errorCode).toBe("COOLDOWN_SKIPPED");
    expect(collect).not.toHaveBeenCalled(); // 不取链
    expect(dl).not.toHaveBeenCalled(); // 不下载
    expect(seenItems).toHaveLength(1); // skipped 即时回调
    expect(seenItems[0].errorCode).toBe("COOLDOWN_SKIPPED");
  });

  it("26b. 孤儿 done 放行（2026-10-12 240 事故修复）：上次 done 但行仍在池 → 不秒跳，照常取链", async () => {
    // 240 实证：26 首 fetch_download_attempts=done（文件在磁盘）但 DB 无本地行 →
    // 每批 COOLDOWN_SKIPPED，而秒跳不写库冷却表 → 池子永不收缩，卡死最多 15 天。
    const songId = "orph-done-1";
    sqlite
      .prepare(
        `INSERT INTO songs (id, type, path, title, artist, album, suffix, bit_rate, duration, size)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(songId, "web", "web:go-music-dl:netease", "A", "AA", "", "flac", 700, 200, 1000);
    const collect = vi.fn(oneMp3);
    const dl = vi.fn(defaultDownload);
    const deps = makeDeps({
      collectCandidates: collect,
      downloadToFile: dl,
      shouldSkipByCooldown: (() => true) as any,
      lastDownloadAttempt: (() =>
        ({ status: "done", attemptedAt: new Date().toISOString(), errorCode: null })) as any,
    });
    try {
      const r = await run({
        targets: [
          {
            id: `library:${songId}`,
            title: "A",
            artist: "AA",
            durationSec: 200,
            sourceData: JSON.stringify({ library: { songId, path: "web:go-music-dl:netease" } }),
          },
        ],
        sourceId: "src-1",
        deps,
      });
      expect(r.items[0].errorCode).not.toBe("COOLDOWN_SKIPPED"); // 放行重试
      expect(collect).toHaveBeenCalled(); // 真去取链（没被冷却门挡下）
    } finally {
      sqlite.prepare("DELETE FROM songs WHERE id = ?").run(songId);
    }
  });

  it("26c. 对照：done 且行已是本地(l:) → 仍照常冷却秒跳（不误放行）", async () => {
    const songId = "orph-done-2";
    sqlite
      .prepare(
        `INSERT INTO songs (id, type, path, title, artist, album, suffix, bit_rate, duration, size)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(songId, "local", "l:src-1:/music/a.flac", "A", "AA", "", "flac", 700, 200, 1000);
    const collect = vi.fn(oneMp3);
    const deps = makeDeps({
      collectCandidates: collect,
      shouldSkipByCooldown: (() => true) as any,
      lastDownloadAttempt: (() =>
        ({ status: "done", attemptedAt: new Date().toISOString(), errorCode: null })) as any,
    });
    try {
      const r = await run({
        targets: [
          {
            id: `library:${songId}`,
            title: "A",
            artist: "AA",
            durationSec: 200,
            sourceData: JSON.stringify({ library: { songId, path: "l:src-1:/music/a.flac" } }),
          },
        ],
        sourceId: "src-1",
        deps,
      });
      expect(r.items[0].errorCode).toBe("COOLDOWN_SKIPPED"); // 已入库的 done 照样冷却
      expect(collect).not.toHaveBeenCalled();
    } finally {
      sqlite.prepare("DELETE FROM songs WHERE id = ?").run(songId);
    }
  });

  it("27. 单任务并发歌曲数（PATCH20）：上限从 8 放开，12 首可同时推进", async () => {
    // 回归守卫：旧实现在此硬夹 `Math.min(8, maxConcurrentTargets)`，且该键从未出现在配置界面，
    // 于是「最大并发下载数=16」永远吃不满（240 实测 8 核 load 仅 2.0，纯属并发被饿死）。
    let inFlight = 0;
    let maxInFlight = 0;
    const collect = vi.fn(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
      return [cand({ id: "c", url: "http://h/a.mp3", container: "mp3", bitrateKbps: 320 })];
    });
    const targets = Array.from({ length: 12 }, (_, i) => tgt({ id: `t${i}`, title: `T${i}` }));
    const r = await run({
      targets,
      sourceId: "src-1",
      deps: makeDeps({ collectCandidates: collect, downloadToFile: vi.fn(defaultDownload) }),
      config: { maxConcurrentTargets: 12, maxConcurrentDownloads: 64, maxConcurrentPerHost: 64 },
    });
    expect(r.items).toHaveLength(12);
    expect(maxInFlight).toBeGreaterThan(8); // 旧行为（硬夹 8）在此必红
    expect(maxInFlight).toBe(12);
  });

  it("28. 单任务并发歌曲数：显式设 1 时退化回严格串行（旧行为可复现）", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const collect = vi.fn(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return [cand({ id: "c", url: "http://h/a.mp3", container: "mp3", bitrateKbps: 320 })];
    });
    const targets = Array.from({ length: 5 }, (_, i) => tgt({ id: `t${i}`, title: `T${i}` }));
    await run({
      targets,
      sourceId: "src-1",
      deps: makeDeps({ collectCandidates: collect, downloadToFile: vi.fn(defaultDownload) }),
      config: { maxConcurrentTargets: 1 },
    });
    expect(maxInFlight).toBe(1);
  });

  it("29. 终态结算（PATCH21）：purgeDeadSongs 被调用一次，结果透出到 result.purge", async () => {
    const purge = vi.fn(() => ({
      ...emptyPurge,
      candidates: 1,
      purged: 1,
      playlistEntries: 1,
      details: [{ songId: "s1", title: "T", errorCode: "HTTP_404", failCount: 2, playlistEntries: 1 }],
    }));
    const r = await run({
      targets: [tgt({ id: "t1", title: "T1" })],
      sourceId: "src-1",
      deps: makeDeps({ collectCandidates: vi.fn(oneMp3), purgeDeadSongs: purge }),
    });
    expect(purge).toHaveBeenCalledTimes(1);
    expect(r.purge?.purged).toBe(1);
    expect(r.purge?.details[0]?.songId).toBe("s1");
  });

  it("30. 源整体故障保护（PATCH21）：整轮 100+ 首全灭且零成功 → 回滚计数且跳过清理", async () => {
    // C1（2026-12-16）：上游源失效（NO_CANDIDATE/HTTP_404…）已不计永久失效、也不参与
    // 死链删除；永久失效白名单只剩 INTEGRITY_FAILED（本机确认文件坏）。这里用整批
    // INTEGRITY_FAILED 覆盖「源整体故障保护」回滚路径（例如本机存储损坏导致的批量校验失败）。
    // 用户定调 2026-10-11「0/100 才判定」：样本量必须 ≥ 100 才够格判定源故障。
    const purge = vi.fn(() => ({ ...emptyPurge, purged: 99 }));
    const rollback = vi.fn();
    const badDownload = vi.fn(async () => {
      const e = new Error("坏文件") as Error & { code: string };
      e.code = "INTEGRITY_FAILED";
      throw e;
    });
    const deps = makeDeps({
      // 每首用独立 host：避免同主机限流器把 120 次请求串行拖过测试超时。
      collectCandidates: vi.fn(async (p: { target?: { id?: string } }) => [
        cand({
          id: "c",
          url: `http://${p?.target?.id ?? "h"}.test/a.mp3`,
          container: "mp3",
          bitrateKbps: 320,
        }),
      ]) as never,
      downloadToFile: badDownload as any,
      purgeDeadSongs: purge,
      rollbackPermanentFailure: rollback,
    });
    const targets = Array.from({ length: 120 }, (_, i) => tgt({ id: `t${i}`, title: `T${i}` }));

    const r = await run({ targets, sourceId: "src-1", deps });

    expect(r.counts.failed).toBe(120);
    expect(r.counts.localFailed).toBe(120);
    expect(rollback).toHaveBeenCalledTimes(120); // 每首误加的计数都退回
    expect(purge).not.toHaveBeenCalled(); // 且本轮不清理
    expect(r.purge).toBeUndefined();
    expect(r.warnings.some((w) => w.includes("源整体故障"))).toBe(true);
  });

  it("31. 保护不误伤：失败数不足样本量门槛（<100）时照常清理", async () => {
    const purge = vi.fn(() => ({ ...emptyPurge, purged: 3 }));
    const deps = makeDeps({
      collectCandidates: vi.fn(async () => []),
      purgeDeadSongs: purge,
    });
    const targets = Array.from({ length: 3 }, (_, i) => tgt({ id: `t${i}`, title: `T${i}` }));

    const r = await run({ targets, sourceId: "src-1", deps });

    expect(purge).toHaveBeenCalledTimes(1); // 3 首失败 < 样本量门槛 100 → 视为零散死链
    expect(r.purge?.purged).toBe(3);
  });

  it("32. 源故障保护不误判（PATCH21 生产修复）：A 类占比过半但本轮有歌成功 → 照常累计与清理", async () => {
    // 240 生产实测：一轮 500 首里 done 83 / failed 134，A 类占比 54.5% ≥ 50%，
    // 但同一轮有 83 首成功 —— 源明明在工作，只是这批歌本身有问题。
    // 只看 A 类占比的旧条件会把这种轮次也判成「源整体故障」并回滚计数，
    // 于是 fail_count 永远停在 0/1，死链清理一次都跑不起来。成功率条件正是修这个误判。
    const purge = vi.fn(() => ({ ...emptyPurge, purged: 4 }));
    const rollback = vi.fn();
    const deps = makeDeps({
      // 6 首取不到候选（A 类失败），4 首正常下完（本轮有成功 → 不该判源故障）
      collectCandidates: vi.fn(async (p: { target?: { id?: string } }) =>
        String(p?.target?.id ?? "").startsWith("dead") ? [] : oneMp3(),
      ) as never,
      purgeDeadSongs: purge,
      rollbackPermanentFailure: rollback,
    });
    const targets = [
      ...Array.from({ length: 6 }, (_, i) => tgt({ id: `dead${i}`, title: `D${i}` })),
      ...Array.from({ length: 4 }, (_, i) => tgt({ id: `ok${i}`, title: `O${i}` })),
    ];

    const r = await run({ targets, sourceId: "src-1", deps });

    expect(r.counts.failed).toBe(6);
    expect(r.counts.done).toBe(4);
    expect(rollback).not.toHaveBeenCalled(); // 源没挂，不许回滚
    expect(purge).toHaveBeenCalledTimes(1); // 照常清理
    expect(r.purge?.purged).toBe(4);
    expect(r.warnings.some((w) => w.includes("源整体故障"))).toBe(false);
  });

  it("33. 源真的挂了（100 首零成功）仍必须触发保护：0/100 → 回滚且不清理", async () => {
    const purge = vi.fn(() => ({ ...emptyPurge, purged: 99 }));
    const rollback = vi.fn();
    const badDownload = vi.fn(async () => {
      const e = new Error("坏文件") as Error & { code: string };
      e.code = "INTEGRITY_FAILED";
      throw e;
    });
    const deps = makeDeps({
      // 每首用独立 host：避免同主机限流器把 120 次请求串行拖过测试超时。
      collectCandidates: vi.fn(async (p: { target?: { id?: string } }) => [
        cand({
          id: "c",
          url: `http://${p?.target?.id ?? "h"}.test/a.mp3`,
          container: "mp3",
          bitrateKbps: 320,
        }),
      ]) as never,
      downloadToFile: badDownload as any,
      purgeDeadSongs: purge,
      rollbackPermanentFailure: rollback,
    });
    const targets = Array.from({ length: 100 }, (_, i) => tgt({ id: `t${i}`, title: `T${i}` }));

    const r = await run({ targets, sourceId: "src-1", deps });

    expect(rollback).toHaveBeenCalledTimes(100);
    expect(purge).not.toHaveBeenCalled();
    expect(r.warnings.some((w) => w.includes("源整体故障"))).toBe(true);
  });

  it("34. 样本量边界：99 首零成功**不**判源故障（0/100 门槛），照常清理", async () => {
    // 「0/100 才判定」的**下边界**：只有 99 次尝试时，样本量不够，宁可多跑一轮清理也不判源故障。
    const purge = vi.fn(() => ({ ...emptyPurge, purged: 99 }));
    const rollback = vi.fn();
    const deps = makeDeps({
      collectCandidates: vi.fn(async () => []),
      purgeDeadSongs: purge,
      rollbackPermanentFailure: rollback,
    });
    const targets = Array.from({ length: 99 }, (_, i) => tgt({ id: `t${i}`, title: `T${i}` }));

    const r = await run({ targets, sourceId: "src-1", deps });

    expect(r.counts.failed).toBe(99);
    expect(rollback).not.toHaveBeenCalled(); // 样本不足 → 不判源故障
    expect(purge).toHaveBeenCalledTimes(1); // 照常清理
    expect(r.warnings.some((w) => w.includes("源整体故障"))).toBe(false);
  });

  it("35. 成功率必须严格为 0：100 首里只要 1 首成功，A 类占比再高也不判源故障", async () => {
    // 「0/100」的另一个维度：样本够了但**有成功** → 不判源故障。
    // 旧的「成功率 < 20%」宽松版会判（1/100 = 1%），把源好使的轮次误判成源挂 → 死链清理永不生效。
    const purge = vi.fn(() => ({ ...emptyPurge, purged: 99 }));
    const rollback = vi.fn();
    const deps = makeDeps({
      collectCandidates: vi.fn(async (p: { target?: { id?: string } }) =>
        String(p?.target?.id ?? "").startsWith("dead") ? [] : oneMp3(),
      ) as never,
      purgeDeadSongs: purge,
      rollbackPermanentFailure: rollback,
    });
    const targets = [
      ...Array.from({ length: 99 }, (_, i) => tgt({ id: `dead${i}`, title: `D${i}` })),
      ...Array.from({ length: 1 }, (_, i) => tgt({ id: `ok${i}`, title: `O${i}` })),
    ];

    const r = await run({ targets, sourceId: "src-1", deps });

    expect(r.counts.failed).toBe(99);
    expect(r.counts.done).toBe(1);
    expect(rollback).not.toHaveBeenCalled(); // 有成功 → 源没挂，绝不回滚
    expect(purge).toHaveBeenCalledTimes(1); // 照常清理
    expect(r.warnings.some((w) => w.includes("源整体故障"))).toBe(false);
  });

  it("36. 冷却不拦永久失效（2026-10-11 定调 B）：上次 404 → 放行重试，照常取链并下载", async () => {
    // 回归守卫：冷却入口必须是 shouldSkipByCooldown（它内部对永久失效类放行）。
    // 若退回无差别 isRecentlyAttempted，同一首 404 歌每轮都被秒跳 → fail_count 停在 1
    // → deadSongPurge 阈值(2) 永远达不到 → 死链清理永不生效（240 生产实测 fail_count>=2 恒 0）。
    const collect = vi.fn(oneMp3);
    const dl = vi.fn(defaultDownload);
    const skip = vi.fn(() => false); // 台账里有行，但最近一次是 HTTP_404 → 不跳过
    const deps = makeDeps({
      collectCandidates: collect,
      downloadToFile: dl,
      shouldSkipByCooldown: skip as any,
    });

    const r = await run({
      targets: [tgt({ id: "t1", title: "A", durationSec: 200 })],
      sourceId: "src-1",
      deps,
    });

    expect(skip).toHaveBeenCalledTimes(1);
    expect(skip.mock.calls[0][0]).toBe("t1"); // 台账键
    expect(r.items[0].errorCode).not.toBe("COOLDOWN_SKIPPED");
    expect(r.items[0].status).toBe("done"); // 真的重新下载（放行），而非静默跳过
    expect(collect).toHaveBeenCalledTimes(1);
    expect(dl).toHaveBeenCalledTimes(1);
  });

  it("37. 洗版模式不查下载冷却（洗版有自己的 upgradeCooldownDays 台账）", async () => {
    const origDir = join(DL, "Artist");
    mkdirSync(origDir, { recursive: true });
    const origFile = join(origDir, "old.mp3");
    writeFileSync(origFile, "OLD");
    const upgTarget: FetchTarget = {
      id: "upgrade:old-9",
      title: "Song",
      artist: "Artist",
      sourceData: JSON.stringify({
        upgrade: { songId: "old-9", path: `l:dl-x:${origFile}`, suffix: "mp3", bitRate: 500 },
      }),
    };
    const skip = vi.fn(() => true); // 即使会命中也不该被调用
    const deps = makeDeps({
      collectCandidates: (async () => [
        cand({ id: "fl", url: "http://h/x.flac", container: "flac", bitrateKbps: 999, bitDepth: 16 }),
      ]) as any,
      downloadToFile: (async (o: { url: string; destPath: string }) => {
        mkdirSync(dirname(o.destPath), { recursive: true });
        writeFileSync(o.destPath, Buffer.alloc(13_750_000, 1));
        return {
          bytes: 13_750_000,
          httpStatus: 200,
          sha256: "s",
          rangeSupported: true,
          finalUrl: o.url,
          partial: false,
        };
      }) as any,
      probeFile: (async (file: string) => ({
        path: file,
        bytes: 13_750_000,
        container: "flac",
        bitDepth: 16,
        bitrateKbps: 550,
        sampleRateHz: 44100,
        durationSec: 200,
        hasCover: false,
      })) as any,
      finalizeFile: (() => ({
        action: "write" as const,
        finalPath: join(origDir, "Song - Artist.flac"),
        warnings: [],
      })) as any,
      shouldSkipByCooldown: skip as any,
    });

    await run({
      targets: [upgTarget],
      sourceId: "src-1",
      deps,
      originalDisposal: { action: "keep", allowedRoots: [DL] },
    });

    expect(skip).not.toHaveBeenCalled(); // 洗版不走下载冷却
  });
});

// ==================== 失败语义归正（2026-10-12 · A+C 修复） ====================
//
// `INTEGRITY_FAILED` 在 attempts.ts 的 PERMANENT_FAILURE_CODES 白名单里 —— 命中即累计
// 「永久失效」计数，连续两次就让 deadSongPurge 把这首歌移出曲库（用户侧表现为「歌莫名
// 消失」）。所以**只有真·文件坏**才配用它：源侧返错误页 → SOURCE_INVALID，
// 容器读不出时长 → DURATION_UNKNOWN，两者都是可恢复的。

describe("runFetchPipeline — 失败语义归正", () => {
  it("30. 探针拿不到时长 → DURATION_UNKNOWN（不得冒充 INTEGRITY_FAILED）", async () => {
    const finalize = vi.fn(() => ({ action: "write" as const, finalPath: join(DL, "out.flac"), warnings: [] }));
    const deps = makeDeps({
      collectCandidates: async () => [
        cand({ id: "f1", url: "http://h/ok.flac", container: "flac", bitrateKbps: 900, bitDepth: 16 }),
      ],
      probeFile: (async (file: string) => ({
        path: file,
        bytes: 22_500_000,
        container: "flac",
        bitDepth: 16,
        bitrateKbps: 900,
        sampleRateHz: 44100,
        // durationSec 故意缺失：部分 Ogg/Opus 容器根本不写时长 → 只能证明「读不出」，
        // 不能证明「文件坏」。
        hasCover: false,
      })) as any,
      finalizeFile: finalize as any,
    });
    const r = await run({ targets: [tgt({ id: "t1", title: "Song", durationSec: 200 })], sourceId: "src-1", deps });
    expect(r.items[0].status).toBe("failed");
    expect(r.items[0].errorCode).toBe("DURATION_UNKNOWN");
    expect(r.items[0].errorCode).not.toBe("INTEGRITY_FAILED");
    expect(finalize).not.toHaveBeenCalled();
  });

  it("31. 源侧返回非音频（SOURCE_INVALID）→ 换候选重试，不当成文件坏", async () => {
    const dl = vi.fn(defaultDownload);
    const verify = vi.fn(async () => ({
      ok: false,
      level: "magic",
      code: "SOURCE_INVALID",
      detail: { bytes: 17, sniff: "text" },
      warnings: ["文件头不是音频(sniff=text)，源站返回的疑似错误页/非音频内容"],
    }));
    const deps = makeDeps({
      collectCandidates: async () => [
        cand({ id: "bad", url: "http://h/bad.flac", container: "flac", bitrateKbps: 900, bitDepth: 16 }),
        cand({ id: "good", url: "http://h/good.flac", container: "flac", bitrateKbps: 900, bitDepth: 16 }),
      ],
      downloadToFile: dl,
      verifyIntegrity: verify as any,
    });
    const r = await run({ targets: [tgt({ id: "t1", title: "Song", durationSec: 200 })], sourceId: "src-1", deps });
    // 两个候选都「非音频」→ 最终错误码如实反映源侧问题（非 INTEGRITY_FAILED），
    // 且两个候选都被逐一试过（没有第一个失败就整首放弃）。
    expect(r.items[0].status).toBe("failed");
    expect(r.items[0].errorCode).toBe("SOURCE_INVALID");
    expect(dl).toHaveBeenCalledTimes(2);
  });
});
