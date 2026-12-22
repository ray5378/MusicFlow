// MusicFlow 原生导出文件流式解析测试：验证与整文件 parseNativePlaylists 语义一致，
// 并覆盖跨 256KB 块边界、转义字符串、单/多歌单、回退规则与错误路径。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { streamNativePlaylistsFromFile } from "../../src/services/plugin/importers/nativeStream.js";
import { parseNativePlaylists } from "../../src/services/plugin/importers/native.js";

const dirs: string[] = [];

function writeTemp(content: string, name = "export.json"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-native-stream-"));
  dirs.push(dir);
  const p = path.join(dir, name);
  fs.writeFileSync(p, content, "utf8");
  return p;
}

async function collect(file: string) {
  const out: any[] = [];
  for await (const p of streamNativePlaylistsFromFile(file)) out.push(p);
  return out;
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("streamNativePlaylistsFromFile", () => {
  it("多歌单信封：与整文件解析结果一致（含转义/Unicode/非法字段）", async () => {
    const raw = {
      app: "MusicFlow",
      version: 1,
      exportedAt: "2026-12-22T00:00:00.000Z",
      exportAll: true,
      playlists: [
        {
          name: '早间 "歌单" \\ 测试',
          tracks: [
            { externalId: "s:1", title: " 歌A ", artist: " artistA ", album: " alb ", duration: 200 },
            { title: "   " }, // 空标题过滤
            { title: "歌B", duration: -5 }, // 非法时长 → undefined
          ],
        },
        {
          name: "   ",
          tracks: [{ title: "曲\t目\n换行", artist: "A\\B", album: '专辑"引号"' }],
        },
      ],
    };
    const file = writeTemp(JSON.stringify(raw));
    const streamed = await collect(file);
    expect(streamed).toEqual(parseNativePlaylists(raw));
    expect(streamed[0].tracks[0]).toEqual({
      externalId: "s:1", title: "歌A", artist: " artistA ", album: " alb ", duration: 200,
    });
    expect(streamed[1].name).toBe("导入歌单");
    expect(streamed[1].tracks[0].title).toBe("曲\t目\n换行");
    expect(streamed[1].tracks[0].artist).toBe("A\\B");
  });

  it("跨多个 256KB 读取块仍逐歌单正确解析", async () => {
    const count = 900;
    const playlists = Array.from({ length: count }, (_, i) => ({
      name: `歌单-${i}`,
      tracks: [
        { title: `曲-${i}-a`, artist: `歌手-${i}`, album: "专辑", duration: 180 + i },
        { title: `曲-${i}-b`, artist: "A".repeat(600) },
      ],
    }));
    const raw = { app: "MusicFlow", exportAll: true, playlists };
    const file = writeTemp(JSON.stringify(raw));
    expect(fs.statSync(file).size).toBeGreaterThan(256 * 1024 * 2);
    const streamed = await collect(file);
    expect(streamed).toHaveLength(count);
    expect(streamed[0].name).toBe("歌单-0");
    expect(streamed[count - 1].name).toBe(`歌单-${count - 1}`);
    expect(streamed[count - 1].tracks).toHaveLength(2);
    expect(streamed).toEqual(parseNativePlaylists(raw));
  });

  it("单歌单格式：顶层 tracks 逐条解析", async () => {
    const raw = {
      app: "MusicFlow",
      name: "单歌单",
      tracks: [{ title: "t1" }, { title: "t2", duration: 10 }],
    };
    const file = writeTemp(JSON.stringify(raw));
    expect(await collect(file)).toEqual(parseNativePlaylists(raw));
  });

  it("playlists 为空数组时回落为单歌单（与旧解析一致）", async () => {
    const raw = { app: "MusicFlow", name: "回退", playlists: [], tracks: [{ title: "t1" }] };
    const file = writeTemp(JSON.stringify(raw));
    expect(await collect(file)).toEqual(parseNativePlaylists(raw));
  });

  it("app 字段在 playlists 之后也能识别；非 MusicFlow 抛错", async () => {
    const ok = { playlists: [{ name: "P", tracks: [{ title: "t" }] }], app: "MusicFlow" };
    expect(await collect(writeTemp(JSON.stringify(ok)))).toEqual(parseNativePlaylists(ok));
    await expect(collect(writeTemp(JSON.stringify({ app: "Other", tracks: [{ title: "t" }] }))))
      .rejects.toThrow("不是 MusicFlow 导出的歌单文件");
  });

  it("错误文件：空曲目 / 截断 JSON / 尾随垃圾 均抛错", async () => {
    await expect(collect(writeTemp(JSON.stringify({ app: "MusicFlow", tracks: [{ title: "" }] }))))
      .rejects.toThrow("歌单文件里没有可用曲目");
    await expect(collect(writeTemp('{"app":"MusicFlow","tracks":[{"title":"t"}')))
      .rejects.toThrow("歌单文件 JSON 格式错误");
    await expect(collect(writeTemp('{"app":"MusicFlow","tracks":[{"title":"t"}]} trailing')))
      .rejects.toThrow("歌单文件 JSON 格式错误");
    await expect(collect(writeTemp("[]"))).rejects.toThrow("歌单文件 JSON 格式错误");
  });

  it("AbortSignal 触发后停止继续解析", async () => {
    const raw = {
      app: "MusicFlow",
      playlists: Array.from({ length: 5 }, (_, i) => ({ name: `P${i}`, tracks: [{ title: `t${i}` }] })),
    };
    const file = writeTemp(JSON.stringify(raw));
    const ac = new AbortController();
    await expect((async () => {
      for await (const _p of streamNativePlaylistsFromFile(file, { signal: ac.signal })) {
        ac.abort();
      }
    })()).rejects.toThrow("歌单文件导入已取消");
  });
});
