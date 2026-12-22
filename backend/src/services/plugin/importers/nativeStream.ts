// ==================== MusicFlow 原生导出文件流式解析 ====================
//
// export-all 会输出任意数量的歌单块(单块也可能上千首曲目)。整文件 JSON.parse
// 会让内存随文件总大小线性增长；这里按块流式扫描：
//   - 顶层对象逐个 key 解析；
//   - `playlists` 数组逐个元素切出完整 JSON 文本后单独 JSON.parse / 归一化；
//   - 单歌单格式的顶层 `tracks` 数组也逐条切出，避免整文件进内存；
//   - 未知字段只做结构跳过，不保留内容。
//
// 峰值内存只与「当前最大单歌单块」有关，与歌单总数无关。调用方先跑一遍校验
// (消费全部 yield 但不落库)，再跑第二遍真正导入，可保持旧版整文件解析的
// 「文件无效则一个歌单都不建」语义。

import fs from "node:fs";
import type { ImportedPlaylistShape, ImportedTrackShape } from "../../../plugins/types.js";
import { NATIVE_APP, normalizeNativePlaylistBlock, normalizeNativeTrack } from "./native.js";

const CHUNK_SIZE = 256 * 1024;

export function jsonError(): Error {
  return new Error("歌单文件 JSON 格式错误");
}

export function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("歌单文件导入已取消");
}

/** 对字符串流做低层字符扫描；缓冲区内同步扫描，跨块边界时才 await 读取下一块。 */
export class JsonChunkReader {
  private iter: AsyncIterator<string>;
  private buf = "";
  private pos = 0;
  private ended = false;

  constructor(stream: fs.ReadStream) {
    this.iter = (stream as any)[Symbol.asyncIterator]();
  }

  private async refill(): Promise<boolean> {
    if (this.pos < this.buf.length) return true;
    while (!this.ended) {
      const r = await this.iter.next();
      if (r.done) {
        this.ended = true;
        break;
      }
      const v: any = r.value;
      const s = typeof v === "string" ? v : Buffer.isBuffer(v) ? v.toString("utf8") : String(v);
      if (s.length > 0) {
        this.buf = s;
        this.pos = 0;
        return true;
      }
    }
    return false;
  }

  async peek(): Promise<string | null> {
    if (!(await this.refill())) return null;
    return this.buf[this.pos];
  }

  async next(): Promise<string | null> {
    if (!(await this.refill())) return null;
    return this.buf[this.pos++];
  }

  async skipWs(): Promise<void> {
    for (;;) {
      if (!(await this.refill())) return;
      const b = this.buf;
      let i = this.pos;
      while (i < b.length) {
        const c = b.charCodeAt(i);
        if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) {
          i++;
          continue;
        }
        this.pos = i;
        return;
      }
      this.pos = i;
    }
  }

  async expect(ch: string): Promise<void> {
    const c = await this.next();
    if (c !== ch) throw jsonError();
  }

  /** 读取一个 JSON 字符串字面量（含引号原文），返回可交给 JSON.parse 的原文。 */
  async readStringRaw(): Promise<string> {
    await this.expect('"');
    const parts: string[] = ['"'];
    let escaped = false;
    for (;;) {
      if (!(await this.refill())) throw jsonError();
      const b = this.buf;
      let i = this.pos;
      const segStart = i;
      while (i < b.length) {
        const c = b.charCodeAt(i);
        if (escaped) {
          escaped = false;
          i++;
          continue;
        }
        if (c === 0x5c) { // backslash
          escaped = true;
          i++;
          continue;
        }
        if (c === 0x22) { // closing quote
          parts.push(b.slice(segStart, i + 1));
          this.pos = i + 1;
          return parts.join("");
        }
        i++;
      }
      parts.push(b.slice(segStart, i));
      this.pos = i;
    }
  }

  async readStringValue(): Promise<string> {
    if ((await this.peek()) !== '"') throw jsonError();
    const raw = await this.readStringRaw();
    let v: unknown;
    try {
      v = JSON.parse(raw);
    } catch {
      throw jsonError();
    }
    if (typeof v !== "string") throw jsonError();
    return v;
  }

  /** 读取并返回一个完整 JSON 值原文（对象/数组按括号深度截取，字符串原样返回，原始值读到分隔符）。 */
  async readValueText(): Promise<string> {
    await this.skipWs();
    const first = await this.peek();
    if (first === null) throw jsonError();
    if (first === '"') return this.readStringRaw();
    if (first === "{" || first === "[") {
      const parts: string[] = [];
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (;;) {
        if (!(await this.refill())) throw jsonError();
        const b = this.buf;
        let i = this.pos;
        const segStart = i;
        while (i < b.length) {
          const ch = b[i];
          if (inString) {
            if (escaped) {
              escaped = false;
              i++;
              continue;
            }
            if (ch === "\\") {
              escaped = true;
              i++;
              continue;
            }
            if (ch === '"') {
              inString = false;
              i++;
              continue;
            }
            i++;
            continue;
          }
          if (ch === '"') {
            inString = true;
            i++;
            continue;
          }
          if (ch === "{" || ch === "[") {
            depth++;
            i++;
            continue;
          }
          if (ch === "}" || ch === "]") {
            depth--;
            i++;
            if (depth === 0) {
              parts.push(b.slice(segStart, i));
              this.pos = i;
              return parts.join("");
            }
            continue;
          }
          i++;
        }
        parts.push(b.slice(segStart, i));
        this.pos = i;
      }
    }
    // number / true / false / null
    const parts: string[] = [];
    for (;;) {
      if (!(await this.refill())) {
        const out = parts.join("");
        if (!out) throw jsonError();
        return out;
      }
      const b = this.buf;
      let i = this.pos;
      while (i < b.length) {
        const ch = b.charCodeAt(i);
        if (ch === 0x20 || ch === 0x0a || ch === 0x0d || ch === 0x09 || ch === 0x2c || ch === 0x5d || ch === 0x7d) {
          if (i > this.pos) parts.push(b.slice(this.pos, i));
          this.pos = i;
          const out = parts.join("");
          if (!out) throw jsonError();
          return out;
        }
        i++;
      }
      if (i > this.pos) parts.push(b.slice(this.pos, i));
      this.pos = i;
    }
  }

  /** 跳过一个 JSON 值而不保留内容（未知字段用，避免把大字段读进内存）。 */
  async skipValue(): Promise<void> {
    await this.skipWs();
    const first = await this.peek();
    if (first === null) throw jsonError();
    if (first === '"') {
      await this.readStringRaw();
      return;
    }
    if (first === "{" || first === "[") {
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (;;) {
        if (!(await this.refill())) throw jsonError();
        const b = this.buf;
        let i = this.pos;
        while (i < b.length) {
          const ch = b[i++];
          if (inString) {
            if (escaped) escaped = false;
            else if (ch === "\\") escaped = true;
            else if (ch === '"') inString = false;
            continue;
          }
          if (ch === '"') {
            inString = true;
            continue;
          }
          if (ch === "{" || ch === "[") {
            depth++;
            continue;
          }
          if (ch === "}" || ch === "]") {
            depth--;
            if (depth === 0) {
              this.pos = i;
              return;
            }
          }
        }
        this.pos = i;
      }
    }
    for (;;) {
      if (!(await this.refill())) return;
      const b = this.buf;
      let i = this.pos;
      while (i < b.length) {
        const ch = b.charCodeAt(i);
        if (ch === 0x20 || ch === 0x0a || ch === 0x0d || ch === 0x09 || ch === 0x2c || ch === 0x5d || ch === 0x7d) {
          this.pos = i;
          return;
        }
        i++;
      }
      this.pos = i;
    }
  }
}

/**
 * 流式读取 MusicFlow 原生导出文件，逐个 yield 歌单。
 * 支持 export-all 的 `playlists[]` 信封与单歌单格式；空 `playlists: []` 时按旧规则回落为单歌单。
 */
export async function* streamNativePlaylistsFromFile(
  filePath: string,
  opts?: { signal?: AbortSignal },
): AsyncGenerator<ImportedPlaylistShape, void, void> {
  const stream = fs.createReadStream(filePath, { encoding: "utf8", highWaterMark: CHUNK_SIZE });
  const r = new JsonChunkReader(stream);
  try {
    await r.skipWs();
    await r.expect("{");
    let app: unknown = undefined;
    let topName = "";
    let topTracks: ImportedTrackShape[] | null = null;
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

        if (key === "app") {
          if ((await r.peek()) === '"') app = await r.readStringValue();
          else await r.skipValue();
        } else if (key === "name") {
          if ((await r.peek()) === '"') topName = await r.readStringValue();
          else await r.skipValue();
        } else if (key === "playlists") {
          if ((await r.peek()) === "[") {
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
                  throw jsonError();
                }
                const imp = normalizeNativePlaylistBlock(block);
                yieldedAny = true;
                yield imp;
                await r.skipWs();
                const sep = await r.next();
                if (sep === "]") break;
                if (sep !== ",") throw jsonError();
              }
            }
          } else {
            await r.skipValue();
          }
        } else if (key === "tracks") {
          if ((await r.peek()) === "[") {
            await r.next();
            await r.skipWs();
            const tracks: ImportedTrackShape[] = [];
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
                  throw jsonError();
                }
                const nt = normalizeNativeTrack(t);
                if (nt) tracks.push(nt);
                await r.skipWs();
                const sep = await r.next();
                if (sep === "]") break;
                if (sep !== ",") throw jsonError();
              }
            }
            topTracks = tracks;
          } else {
            await r.skipValue();
          }
        } else {
          await r.skipValue();
        }

        await r.skipWs();
        const sep = await r.next();
        if (sep === "}") break;
        if (sep !== ",") throw jsonError();
      }
    }

    await r.skipWs();
    if ((await r.next()) !== null) throw jsonError();
    if (app !== NATIVE_APP) throw new Error("不是 MusicFlow 导出的歌单文件");

    if (!yieldedAny) {
      const tracks = topTracks || [];
      if (tracks.length === 0) throw new Error("歌单文件里没有可用曲目");
      yield {
        name: topName.trim() || "导入歌单",
        platform: "local",
        tracks,
      };
    }
  } finally {
    stream.destroy();
  }
}
