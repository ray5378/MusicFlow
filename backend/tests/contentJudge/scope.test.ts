// 内容确定性判官作用域：只对在线平台（web）音源生效；本地 / SMB / WebDAV 不经过判官。
import { describe, it, expect, beforeEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const j = vi.hoisted(() => ({
  judgeFile: vi.fn(async () => ({ dead: false, realTags: { title: "x", artist: "y" } })),
  judgeBuffer: vi.fn(async () => ({ dead: false, realTags: { title: "x", artist: "y" } })),
}));

vi.mock("../../src/services/contentJudge/judge.js", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, judgeFile: j.judgeFile, judgeBuffer: j.judgeBuffer };
});

import { isOnlineJudgeSong } from "../../src/services/contentJudge/scope.js";
import { resolveSongRealTagsAnchor } from "../../src/services/contentJudge/anchorResolve.js";

const SRC_DIR = fileURLToPath(new URL("../../src", import.meta.url));

function codeLines(rel: string): string[] {
  return fs
    .readFileSync(path.join(SRC_DIR, rel), "utf8")
    .split("\n")
    .filter((l) => !l.trimStart().startsWith("//"));
}

beforeEach(() => {
  j.judgeFile.mockClear();
  j.judgeBuffer.mockClear();
});

describe("内容确定性判官作用域：仅在线平台", () => {
  it("isOnlineJudgeSong 只认 web / web: 路径；local/smb/webdav 全部排除", () => {
    expect(isOnlineJudgeSong({ type: "web", path: "web:plugin:x" })).toBe(true);
    expect(isOnlineJudgeSong({ type: "web", path: "" })).toBe(true);
    expect(isOnlineJudgeSong({ type: "local", path: "web:plugin:x" })).toBe(true);
    expect(isOnlineJudgeSong({ type: "local", path: "l:localdisk:/MUSIC/a.flac" })).toBe(false);
    expect(isOnlineJudgeSong({ type: "smb", path: "s:smbsrc:/a.flac" })).toBe(false);
    expect(isOnlineJudgeSong({ type: "webdav", path: "w:davsrc:/a.flac" })).toBe(false);
    expect(isOnlineJudgeSong({ type: "local", path: "w:davsrc:/a.flac" })).toBe(false);
    expect(isOnlineJudgeSong(null)).toBe(false);
  });

  it("本地/SMB/WebDAV 锚点直接取曲库元数据，不调用 judgeFile/judgeBuffer", async () => {
    for (const song of [
      { id: "scope-l", type: "local", path: "l:localdisk:/MUSIC/a.flac" },
      { id: "scope-s", type: "smb", path: "s:smbsrc:/a.flac" },
      { id: "scope-w", type: "webdav", path: "w:davsrc:/a.flac" },
    ]) {
      const anchor = await resolveSongRealTagsAnchor(
        { ...song, title: "七里香", artist: "周杰伦", album: "七里香", duration: 299 },
        { purpose: "play", waitMs: 0 },
      );
      expect(anchor).toMatchObject({
        title: "七里香",
        artist: "周杰伦",
        album: "七里香",
        durationSec: 299,
      });
    }
    expect(j.judgeFile).not.toHaveBeenCalled();
    expect(j.judgeBuffer).not.toHaveBeenCalled();
  });

  it("自有音源缺标题/歌手时不判音频，返回 null", async () => {
    const anchor = await resolveSongRealTagsAnchor(
      { id: "scope-w2", type: "webdav", path: "w:davsrc:/b.flac", title: "", artist: "", duration: 200 },
      { purpose: "play", waitMs: 0 },
    );
    expect(anchor).toBeNull();
    expect(j.judgeFile).not.toHaveBeenCalled();
    expect(j.judgeBuffer).not.toHaveBeenCalled();
  });

  it("在线 web 行无缓存锚点且不等待 ⇒ 返回 null，不误判本地文件", async () => {
    const anchor = await resolveSongRealTagsAnchor(
      { id: "scope-web-none", type: "web", path: "web:plugin:x", title: "t", artist: "a", duration: 200 },
      { purpose: "play", waitMs: 0 },
    );
    expect(anchor).toBeNull();
    expect(j.judgeFile).not.toHaveBeenCalled();
  });

  it("本地/WebDAV 标签修复链路不引用内容判官", () => {
    for (const rel of ["services/fetch/tagRepair.ts", "services/fetch/tagRepairWdav.ts"]) {
      const code = codeLines(rel).join("\n");
      expect(code).not.toContain("contentJudge");
      expect(code).not.toMatch(/judgeFile\s*\(/);
      expect(code).not.toMatch(/judgeBuffer\s*\(/);
    }
  });

  it("锚点解析只对在线行调用 judgeFile，且不再对 WebDAV 调 judgeBuffer", () => {
    const code = codeLines("services/contentJudge/anchorResolve.ts").join("\n");
    expect(code).toContain("isOnlineJudgeSong(song)");
    expect(code).not.toMatch(/judgeBuffer\s*\(/);
    const prefetch = codeLines("services/source/prefetchCache.ts").join("\n");
    expect(prefetch).toContain("isOnlineJudgeSong(cand)");
    expect(prefetch).toContain("if (needJudge)");
    const rest = codeLines("routes/rest/index.ts").join("\n");
    expect(rest).toContain("isOnlineJudgeSong(song)");
    expect(rest).toContain("if (online)");
  });

  it("歌词/封面/回填已退出内容确定性判官（判官只作用于音频）", () => {
    // 元数据（歌词/封面）恢复旧归属校验/源证据逻辑，不再要求判官锚点与判官凭证；
    // 音频播放/下载仍由内容确定性判官把关。
    const lyrics = codeLines("services/lyrics.ts").join("\n");
    expect(lyrics).not.toContain("contentJudge");
    expect(lyrics).not.toContain("isOnlineJudgeSong");
    expect(lyrics).toContain("lrcBelongsToSong");
    expect(lyrics).toContain("saveLyricFile(song.id, content)");

    const covers = codeLines("services/covers.ts").join("\n");
    expect(covers).not.toContain("isOnlineJudgeSong");
    expect(covers).toContain("searchCover(");
    expect(covers).toContain("cacheRemoteCover(url, song.id)");

    const backfill = codeLines("services/backfill.ts").join("\n");
    expect(backfill).not.toContain("contentJudge");
    expect(backfill).not.toContain("isOnlineJudgeSong");
    expect(backfill).toContain("searchLyrics(");
    expect(backfill).toContain("saveLyricFile(");

    const store = codeLines("services/lyricsStore.ts").join("\n");
    expect(store).toContain("export function saveLyricFileForOwnedSource");
  });
});
