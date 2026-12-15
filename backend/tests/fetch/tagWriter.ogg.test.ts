import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFile } from "music-metadata";
import { resolveFfmpeg } from "../../src/services/transcode.js";
import { buildTagArgs, writeTags } from "../../src/services/fetch/tagWriter.js";

const DIR = mkdtempSync(join(tmpdir(), "mf-tag-ogg-"));
const FF = resolveFfmpeg();
const TMO = { timeout: 60_000 };

function ff(args: string[]): void {
  execFileSync(FF, args, { stdio: ["ignore", "ignore", "pipe"] });
}

let OGG = "";
let OPUS = "";
let COVER: Buffer;
let seq = 0;

/** 每个用例用独立副本：Vitest 会按 seed 乱序执行用例，共享可变文件会互相污染。 */
function fresh(base: string, ext: string): string {
  const p = join(DIR, `case-${++seq}.${ext}`);
  copyFileSync(base, p);
  return p;
}

beforeAll(() => {
  OGG = join(DIR, "a.ogg");
  OPUS = join(DIR, "a.opus");
  ff(["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "libvorbis", OGG]);
  ff(["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "libopus", OPUS]);
  const coverPath = join(DIR, "cover.jpg");
  ff(["-y", "-f", "lavfi", "-i", "color=c=blue:s=32x32:d=1", "-frames:v", "1", coverPath]);
  COVER = readFileSync(coverPath);
}, TMO.timeout);

afterAll(() => rmSync(DIR, { recursive: true, force: true }));

describe("writeTags — ogg/opus（C1b regression: 禁止映射图像流）", () => {
  it("buildTagArgs: ogg/opus 只映射音频流，封面走 ffmetadata", () => {
    const args = buildTagArgs({
      src: "in.ogg",
      out: "out.ogg",
      container: "ogg",
      tags: { title: "x" },
      keepSourceCover: true,
      oggMetaPath: "/tmp/meta.txt",
    });
    expect(args).toContain("-map");
    expect(args[args.indexOf("-map") + 1]).toBe("0:a:0");
    expect(args).not.toContain("0:v?");
    expect(args).not.toContain("1:v");
    expect(args).not.toContain("mjpeg");
    expect(args).toContain("-f");
    expect(args[args.indexOf("-f") + 1]).toBe("ffmetadata");
    expect(args).toContain("-map_metadata:s:a:0");
  });

  it("ogg: 带新封面写标签成功，可读回全部字段与封面，碟号为空", async () => {
    const file = fresh(OGG, "ogg");
    const r = await writeTags(file, {
      title: "中文标题",
      artist: "歌手A",
      album: "专辑B",
      albumArtist: "AA",
      track: 3,
      trackTotal: 12,
      year: 2024,
      genre: "Pop",
      comment: "备注C",
      lyric: "第一行\n第二行",
      cover: COVER,
    });
    expect(r.ok).toBe(true);
    const m = await parseFile(file, { duration: true });
    expect(m.common.title).toBe("中文标题");
    expect(m.common.artist).toBe("歌手A");
    expect(m.common.album).toBe("专辑B");
    expect(m.common.albumartist).toBe("AA");
    expect(m.common.track.no).toBe(3);
    expect(m.common.track.of).toBe(12);
    expect(m.common.year).toBe(2024);
    expect(m.common.genre).toContain("Pop");
    expect(m.common.disk?.no ?? null).toBeNull();
    expect(m.common.picture?.length).toBeGreaterThan(0);
    expect(m.common.picture![0]!.format).toBe("image/jpeg");
    expect(Buffer.from(m.common.picture![0]!.data)).toEqual(COVER);
  }, TMO.timeout);

  it("ogg: keepSourceCover 修复时保留原封面与未覆写标签", async () => {
    const file = fresh(OGG, "ogg");
    // 先写入完整标签+封面，再以 keepSourceCover 仅修 genre（不依赖其它用例的执行顺序）
    const first = await writeTags(file, {
      title: "中文标题",
      artist: "歌手A",
      album: "专辑B",
      genre: "Pop",
      cover: COVER,
    });
    expect(first.ok).toBe(true);
    const r = await writeTags(file, { genre: "Rock" }, { keepSourceCover: true });
    expect(r.ok).toBe(true);
    const m = await parseFile(file, { duration: true });
    expect(m.common.title).toBe("中文标题");
    expect(m.common.artist).toBe("歌手A");
    expect(m.common.genre).toContain("Rock");
    expect(m.common.picture?.length).toBeGreaterThan(0);
    expect(Buffer.from(m.common.picture![0]!.data)).toEqual(COVER);
  }, TMO.timeout);

  it("opus: 带封面写标签成功不死锁在 exit=234", async () => {
    const file = fresh(OPUS, "opus");
    const r = await writeTags(file, { title: "Opus标题", artist: "A", cover: COVER });
    expect(r.ok).toBe(true);
    const m = await parseFile(file, { duration: true });
    expect(m.common.title).toBe("Opus标题");
    expect(m.common.picture?.length).toBeGreaterThan(0);
  }, TMO.timeout);
});
