// 学习歌单导出文件流式解析测试：单/多歌单、空曲目、上限截断、错误结构与取消信号。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { streamStudyPlaylistsFromFile, STUDY_IMPORT_MAX_TRACKS } from "../../src/services/study/playlistStream.js";

const dirs: string[] = [];
function writeTemp(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-study-stream-"));
  dirs.push(dir);
  const p = path.join(dir, "study.json");
  fs.writeFileSync(p, content, "utf8");
  return p;
}
async function collect(file: string) {
  const out: any[] = [];
  for await (const p of streamStudyPlaylistsFromFile(file)) out.push(p);
  return out;
}
afterEach(() => {
  for (const d of dirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("streamStudyPlaylistsFromFile", () => {
  it("单歌单格式：流式读 tracks，保留 name/comment，空曲目允许", async () => {
    const file = writeTemp(JSON.stringify({
      app: "MusicFlow-StudyPlaylists", version: 1, name: "单课", comment: "备注",
      tracks: [{ songId: "st1", title: "第01课" }, { title: "第02课", relPath: "数学/2.mp3" }],
    }));
    const list = await collect(file);
    expect(list).toEqual([{ name: "单课", comment: "备注", tracks: [{ songId: "st1", title: "第01课" }, { title: "第02课", relPath: "数学/2.mp3" }] }]);

    const empty = await collect(writeTemp(JSON.stringify({ name: "空课", tracks: [] })));
    expect(empty).toEqual([{ name: "空课", comment: "", tracks: [] }]);
  });

  it("多歌单信封：逐歌单输出；playlists 优先于顶层 tracks；空曲目歌单允许", async () => {
    const file = writeTemp(JSON.stringify({
      app: "MusicFlow-StudyPlaylists", exportAll: true,
      name: "顶层忽略", tracks: [{ title: "不应出现" }],
      playlists: [
        { name: "课程A", comment: "c1", tracks: [{ title: "a1" }] },
        { name: "空课程", tracks: [] },
        { name: "课程C", tracks: [{ title: "c1" }, { title: "c2" }] },
      ],
    }));
    const list = await collect(file);
    expect(list.map((p) => p.name)).toEqual(["课程A", "空课程", "课程C"]);
    expect(list[0].comment).toBe("c1");
    expect(list[1].tracks).toEqual([]);
    expect(list[2].tracks).toHaveLength(2);
  });

  it("单歌单 tracks 超过上限只保留前 5000 条，仍消费完整 JSON", async () => {
    const tracks = Array.from({ length: STUDY_IMPORT_MAX_TRACKS + 25 }, (_, i) => ({ title: `t${i}` }));
    const list = await collect(writeTemp(JSON.stringify({ name: "大课", tracks })));
    expect(list).toHaveLength(1);
    expect(list[0].tracks).toHaveLength(STUDY_IMPORT_MAX_TRACKS);
    expect(list[0].tracks[0].title).toBe("t0");
    expect(list[0].tracks[STUDY_IMPORT_MAX_TRACKS - 1].title).toBe(`t${STUDY_IMPORT_MAX_TRACKS - 1}`);
  });

  it("无效文件：空对象 / 空 playlists 数组 / 非对象 / 截断 JSON / 尾随垃圾 均抛错", async () => {
    await expect(collect(writeTemp("{}"))).rejects.toThrow("不是有效的学习歌单文件");
    await expect(collect(writeTemp(JSON.stringify({ playlists: [], tracks: [{ title: "t" }] })))).rejects.toThrow("不是有效的学习歌单文件");
    await expect(collect(writeTemp("[]"))).rejects.toThrow("不是有效的学习歌单文件");
    await expect(collect(writeTemp('{"playlists":[{"name":"A","tracks":[{"title":"t"}]}'))).rejects.toThrow("不是有效的学习歌单文件");
    await expect(collect(writeTemp('{"tracks":[]} trailing'))).rejects.toThrow("不是有效的学习歌单文件");
  });

  it("AbortSignal 触发后停止继续解析", async () => {
    const file = writeTemp(JSON.stringify({
      playlists: Array.from({ length: 4 }, (_, i) => ({ name: `P${i}`, tracks: [{ title: `t${i}` }] })),
    }));
    const ac = new AbortController();
    await expect((async () => {
      for await (const _p of streamStudyPlaylistsFromFile(file, { signal: ac.signal })) ac.abort();
    })()).rejects.toThrow("歌单文件导入已取消");
  });
});
