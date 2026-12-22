// 原生文件上传临时落盘工具：主进程只流式写磁盘，不整包 JSON.parse。
import fs from "node:fs";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { getDataDir } from "../../utils/env.js";

export function tempUploadDir(subdir: string): string {
  return path.join(getDataDir(), "tmp", subdir);
}

export function makeTempUploadPath(subdir: string, prefix: string): string {
  return path.join(tempUploadDir(subdir), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
}

/** 清理超过 maxAgeMs 的遗留临时上传文件。 */
export function cleanupStaleUploads(subdir: string, prefix: string, maxAgeMs = 24 * 60 * 60 * 1000): void {
  try {
    const dir = tempUploadDir(subdir);
    if (!fs.existsSync(dir)) return;
    const re = new RegExp(`^${prefix}-\\d+-[a-z0-9]+\\.json$`);
    const cutoff = Date.now() - maxAgeMs;
    for (const name of fs.readdirSync(dir)) {
      if (!re.test(name)) continue;
      const p = path.join(dir, name);
      try {
        if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p);
      } catch { /* 单文件清理失败忽略 */ }
    }
  } catch { /* 目录不存在/不可读忽略 */ }
}

/** 把请求体流式写入临时文件，超过 maxBytes 立即中止并删除。 */
export async function saveRequestStreamToFile(body: any, filePath: string, maxBytes: number): Promise<void> {
  if (!body) throw new Error("缺少歌单文件内容");
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  let bytes = 0;
  const limiter = new Transform({
    transform(chunk: any, _enc: any, cb: any) {
      const len = typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
      bytes += len;
      if (bytes > maxBytes) {
        cb(new Error("FILE_TOO_LARGE"));
        return;
      }
      cb(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(body as any), limiter, fs.createWriteStream(filePath));
  } catch (e) {
    try { await fs.promises.unlink(filePath); } catch { /* ignore */ }
    throw e;
  }
}

/** 读取请求体文本并强制上限（旧 JSON 包装体路径用）。 */
export async function readBodyTextWithLimit(body: any, maxBytes: number): Promise<{ text: string; tooLarge: boolean }> {
  if (!body) return { text: "", tooLarge: false };
  const chunks: Buffer[] = [];
  let bytes = 0;
  if (typeof body.getReader === "function") {
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        bytes += buf.length;
        if (bytes > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          return { text: "", tooLarge: true };
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock?.(); } catch { /* ignore */ }
    }
  } else {
    for await (const value of body) {
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
      bytes += buf.length;
      if (bytes > maxBytes) return { text: "", tooLarge: true };
      chunks.push(buf);
    }
  }
  return { text: Buffer.concat(chunks).toString("utf8"), tooLarge: false };
}
