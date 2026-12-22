// ==================== 学习歌单导出文件流式解析 ====================
//
// 与音乐原生导出文件解析共用 JsonChunkReader：整文件不进内存，按歌单块/逐曲目流式扫描。
// 兼容单歌单格式(顶层 tracks)与 export-all 信封(顶层 playlists[])；结构与旧版导入口径一致：
//   - 顶层 playlists 为数组时以它为准（即使为空数组也视为无效，不回落到顶层 tracks）；
//   - 顶层 tracks 为数组时视为单歌单；空 tracks 也允许（创建空学习歌单）；
//   - 每歌单最多保留 STUDY_IMPORT_MAX_TRACKS 条曲目（超出部分跳过但仍消费完 JSON）。
import fs from "node:fs";
import { JsonChunkReader, checkAbort } from "../plugin/importers/nativeStream.js";

export const STUDY_IMPORT_MAX_TRACKS = 5000;
const CHUNK_SIZE = 256 * 1024;

export interface StudyExportPlaylistBlock {
  name: string;
  comment: string;
  tracks: any[];
}

function invalidFile(): Error {
  return new Error("不是有效的学习歌单文件");
}

export async function* streamStudyPlaylistsFromFile(
  filePath: string,
  opts?: { signal?: AbortSignal },
): AsyncGenerator<StudyExportPlaylistBlock, void, void> {
  const stream = fs.createReadStream(filePath, { encoding: "utf8", highWaterMark: CHUNK_SIZE });
  const r = new JsonChunkReader(stream);
  try {
    await r.skipWs();
    if ((await r.peek()) !== "{") throw invalidFile();
    await r.expect("{");

    let topName = "";
    let topComment = "";
    let sawPlaylistsArray = false;
    let sawTracksArray = false;
    let topTracks: any[] = [];
    let yieldedAny = false;

    await r.skipWs();
    if ((await r.peek()) === "}") {
      await r.next();
    } else {
      for (;;) {
        checkAbort(opts?.signal);
        await r.skipWs();
        const key = await r.readStringValue();
        await r.skipWs();
        await r.expect(":");
        await r.skipWs();

        if (key === "name") {
          if ((await r.peek()) === '"') topName = await r.readStringValue();
          else await r.skipValue();
        } else if (key === "comment") {
          if ((await r.peek()) === '"') topComment = await r.readStringValue();
          else await r.skipValue();
        } else if (key === "playlists") {
          if ((await r.peek()) === "[") {
            sawPlaylistsArray = true;
            await r.next();
            await r.skipWs();
            if ((await r.peek()) === "]") {
              await r.next();
            } else {
              for (;;) {
                checkAbort(opts?.signal);
                await r.skipWs();
                const raw = await r.readValueText();
                let block: any;
                try {
                  block = JSON.parse(raw);
                } catch {
                  throw invalidFile();
                }
                const obj = block && typeof block === "object" ? block : {};
                const tracks = Array.isArray(obj.tracks) ? obj.tracks.slice(0, STUDY_IMPORT_MAX_TRACKS) : [];
                yieldedAny = true;
                yield {
                  name: String(obj.name ?? ""),
                  comment: String(obj.comment ?? ""),
                  tracks,
                };
                await r.skipWs();
                const sep = await r.next();
                if (sep === "]") break;
                if (sep !== ",") throw invalidFile();
              }
            }
          } else {
            await r.skipValue();
          }
        } else if (key === "tracks") {
          if ((await r.peek()) === "[") {
            sawTracksArray = true;
            await r.next();
            await r.skipWs();
            if ((await r.peek()) === "]") {
              await r.next();
            } else {
              for (;;) {
                checkAbort(opts?.signal);
                await r.skipWs();
                const raw = await r.readValueText();
                let t: any;
                try {
                  t = JSON.parse(raw);
                } catch {
                  throw invalidFile();
                }
                if (topTracks.length < STUDY_IMPORT_MAX_TRACKS) topTracks.push(t);
                await r.skipWs();
                const sep = await r.next();
                if (sep === "]") break;
                if (sep !== ",") throw invalidFile();
              }
            }
          } else {
            await r.skipValue();
          }
        } else {
          await r.skipValue();
        }

        await r.skipWs();
        const sep = await r.next();
        if (sep === "}") break;
        if (sep !== ",") throw invalidFile();
      }
    }

    await r.skipWs();
    if ((await r.next()) !== null) throw invalidFile();

    if (!sawPlaylistsArray && sawTracksArray) {
      yield { name: topName, comment: topComment, tracks: topTracks };
    } else if (!yieldedAny) {
      throw invalidFile();
    }
  } catch (e) {
    if (e instanceof Error && (e.message === "不是有效的学习歌单文件" || e.message === "歌单文件导入已取消")) {
      throw e;
    }
    // 低层 JSON 扫描错误与旧路由 c.req.json() 失败口径对齐：统一视为无效学习歌单文件。
    throw invalidFile();
  } finally {
    stream.destroy();
  }
}
