// Persistent disk cache for rendered covers (resized / re-encoded thumbnails).
//
// 2026-12-28 首页加载优化:封面渲染结果此前只缓存在内存,容器一重启就清空,
// 首页约 200 张歌单封面要重新走 sharp 缩放/转码(冷缓存总耗时 34s / p95 426ms)。
// 这里把渲染好的缩略图按内容 ETag 指纹落到 DATA_DIR/cache/cover-render/<md5>.{webp,jpg,png},
// 重启后直接读盘回填内存,不再重渲染。语义:
//   - 只做 best-effort 持久化:任何读写错误都被吞掉,调用方继续走渲染路径;
//   - 预算上限 maxBytes(由 COVER_RENDER_DISK_CACHE_MB 换算;0 = 关闭):超出时按
//     mtime 最旧优先清理到预算的 90%,避免目录无限增长;
//   - 原子写(临时文件 + rename),重启/崩溃不会留下半截封面被当成命中;
//   - 写入时增量记账,首次写入前扫描一次目录初始化已用字节。
import fs from "fs";
import path from "path";

export interface RenderedDiskEntry {
  buf: Uint8Array;
  contentType: string;
}

export interface RenderedDiskCacheStats {
  /** 命中落盘缓存的读取次数(命中即绕过 sharp 渲染)。 */
  hits: number;
  /** 未命中落盘缓存的读取次数(走渲染路径)。 */
  misses: number;
  /** 成功写入落盘缓存的次数。 */
  writes: number;
}

const EXT_TO_TYPE: Record<string, string> = {
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".png": "image/png",
};

const TYPE_TO_EXT: Record<string, string> = {
  "image/webp": "webp",
  "image/jpeg": "jpg",
  "image/png": "png",
};

const KEY_RE = /^[0-9a-f]{32}$/;
const ENTRY_RE = /^[0-9a-f]{32}\.(webp|jpg|png)$/;

export class RenderedCoverDiskCache {
  private initialized = false;
  private bytes = 0;
  private sweep: Promise<void> | null = null;
  private tmpSeq = 0;
  private hitCount = 0;
  private missCount = 0;
  private writeCount = 0;

  constructor(
    private readonly dir: string,
    private readonly maxBytes: number,
  ) {}

  get enabled(): boolean {
    return this.maxBytes > 0;
  }

  get stats(): RenderedDiskCacheStats {
    return { hits: this.hitCount, misses: this.missCount, writes: this.writeCount };
  }

  async get(key: string): Promise<RenderedDiskEntry | null> {
    if (!this.enabled || !KEY_RE.test(key)) return null;
    for (const ext of [".webp", ".jpg", ".png"]) {
      const file = path.join(this.dir, `${key}${ext}`);
      try {
        const buf = await fs.promises.readFile(file);
        // 刷新 mtime:清理按「最近使用」淘汰,而不是按「最早生成」。
        const now = new Date();
        fs.promises.utimes(file, now, now).catch(() => {});
        this.hitCount++;
        return { buf, contentType: EXT_TO_TYPE[ext] };
      } catch {
        /* 该扩展名不存在:试下一个 */
      }
    }
    this.missCount++;
    return null;
  }

  async put(key: string, contentType: string, buf: Uint8Array): Promise<void> {
    if (!this.enabled || !KEY_RE.test(key)) return;
    const ext = TYPE_TO_EXT[contentType];
    // 单条超过整个预算直接不落盘;未知类型(如降级原始字节)也不落盘。
    if (!ext || buf.byteLength > this.maxBytes) return;
    try {
      await this.ensureInit();
      await fs.promises.mkdir(this.dir, { recursive: true });
      const finalPath = path.join(this.dir, `${key}.${ext}`);
      let prevSize = 0;
      try {
        prevSize = (await fs.promises.stat(finalPath)).size;
      } catch {
        /* 首次写入该 key */
      }
      const tmpPath = path.join(this.dir, `${key}.tmp-${process.pid}-${++this.tmpSeq}`);
      await fs.promises.writeFile(tmpPath, buf);
      await fs.promises.rename(tmpPath, finalPath);
      this.bytes += buf.byteLength - prevSize;
      this.writeCount++;
      await this.maybeSweep();
    } catch {
      /* best-effort:写盘失败不影响本次响应 */
    }
  }

  /** 删除本缓存管理的全部文件(测试/维护用);不影响内存缓存。 */
  async clear(): Promise<void> {
    this.initialized = false;
    this.bytes = 0;
    this.hitCount = 0;
    this.missCount = 0;
    this.writeCount = 0;
    try {
      const names = await fs.promises.readdir(this.dir);
      await Promise.all(
        names
          .filter((n) => ENTRY_RE.test(n) || n.includes(".tmp-"))
          .map((n) => fs.promises.rm(path.join(this.dir, n), { force: true })),
      );
    } catch {
      /* 目录不存在 → 无需清理 */
    }
  }

  private async ensureInit(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    let total = 0;
    try {
      const entries = await fs.promises.readdir(this.dir, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isFile()) continue;
        const p = path.join(this.dir, e.name);
        if (ENTRY_RE.test(e.name)) {
          try {
            const st = await fs.promises.stat(p);
            total += st.size;
          } catch {
            /* 并发被清理:忽略 */
          }
        } else if (e.name.includes(".tmp-")) {
          // 上次进程崩溃遗留的临时文件:顺手清掉。
          fs.promises.rm(p, { force: true }).catch(() => {});
        }
      }
    } catch {
      /* 目录尚未创建 */
    }
    this.bytes = total;
  }

  private async maybeSweep(): Promise<void> {
    if (this.bytes <= this.maxBytes) return;
    if (this.sweep) {
      await this.sweep;
      return;
    }
    this.sweep = (async () => {
      try {
        const entries = await fs.promises.readdir(this.dir, { withFileTypes: true });
        const files: Array<{ p: string; size: number; mtime: number }> = [];
        for (const e of entries) {
          if (!e.isFile() || !ENTRY_RE.test(e.name)) continue;
          const p = path.join(this.dir, e.name);
          try {
            const st = await fs.promises.stat(p);
            files.push({ p, size: st.size, mtime: st.mtimeMs });
          } catch {
            /* ignore */
          }
        }
        files.sort((a, b) => a.mtime - b.mtime);
        const target = Math.floor(this.maxBytes * 0.9);
        let total = files.reduce((s, f) => s + f.size, 0);
        for (const f of files) {
          if (total <= target) break;
          try {
            await fs.promises.rm(f.p, { force: true });
            total -= f.size;
          } catch {
            /* ignore */
          }
        }
        this.bytes = total;
      } catch {
        /* ignore */
      }
    })().finally(() => {
      this.sweep = null;
    });
    await this.sweep;
  }
}
