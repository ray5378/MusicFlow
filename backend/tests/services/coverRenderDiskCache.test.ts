// 封面渲染结果落盘缓存(coverRenderDiskCache)契约测试:
// 2026-12-28 首页加载优化引入。守住的点:
//   - 重启后可读回持久化的缩略图(新实例读旧实例写的文件);
//   - 预算内按最旧 mtime 淘汰,且不会无限增长;
//   - 非法 key / 未知类型 / 超大单条 / 关闭开关(0) 不写盘、不抛错;
//   - 读写失败 best-effort 静默降级(目录不可用时不拖垮封面响应);
//   - clear 只删本缓存管理的文件,不动目录里的其它文件。
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { RenderedCoverDiskCache } from "../../src/services/coverRenderDiskCache.js";

let dir = "";

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cover-render-disk-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const KEY1 = "a".repeat(32);
const KEY2 = "b".repeat(32);
const KEY3 = "c".repeat(32);
const KEY4 = "d".repeat(32);

describe("RenderedCoverDiskCache", () => {
  it("写入后按 key 读回,扩展名与 contentType 对应", async () => {
    const cache = new RenderedCoverDiskCache(dir, 10_000);
    const webp = Buffer.from("webp-bytes");
    const jpeg = Buffer.from("jpeg-bytes");
    const png = Buffer.from("png-bytes");
    await cache.put(KEY1, "image/webp", webp);
    await cache.put(KEY2, "image/jpeg", jpeg);
    await cache.put(KEY3, "image/png", png);

    expect(fs.readdirSync(dir).sort()).toEqual([
      `${KEY1}.webp`,
      `${KEY2}.jpg`,
      `${KEY3}.png`,
    ]);

    const r1 = await cache.get(KEY1);
    const r2 = await cache.get(KEY2);
    const r3 = await cache.get(KEY3);
    expect(r1?.contentType).toBe("image/webp");
    expect(Buffer.from(r1!.buf).toString()).toBe("webp-bytes");
    expect(r2?.contentType).toBe("image/jpeg");
    expect(r3?.contentType).toBe("image/png");
    expect(cache.stats).toEqual({ hits: 3, misses: 0, writes: 3 });
    // 没有遗留原子写临时文件
    expect(fs.readdirSync(dir).some((n) => n.includes(".tmp-"))).toBe(false);
  });

  it("重启语义:新实例能读到旧实例写下的文件(不依赖内存状态)", async () => {
    const first = new RenderedCoverDiskCache(dir, 10_000);
    await first.put(KEY1, "image/webp", Buffer.from("persisted"));
    const restarted = new RenderedCoverDiskCache(dir, 10_000);
    expect(restarted.stats).toEqual({ hits: 0, misses: 0, writes: 0 });
    const hit = await restarted.get(KEY1);
    expect(Buffer.from(hit!.buf).toString()).toBe("persisted");
    expect(restarted.stats).toEqual({ hits: 1, misses: 0, writes: 0 });
  });

  it("未命中返回 null 并计数", async () => {
    const cache = new RenderedCoverDiskCache(dir, 10_000);
    await expect(cache.get(KEY4)).resolves.toBeNull();
    expect(cache.stats).toEqual({ hits: 0, misses: 1, writes: 0 });
  });

  it("maxBytes=0 关闭:不读不写但调用不抛错", async () => {
    const cache = new RenderedCoverDiskCache(dir, 0);
    expect(cache.enabled).toBe(false);
    await cache.put(KEY1, "image/jpeg", Buffer.from("x"));
    expect(fs.readdirSync(dir)).toEqual([]);
    await expect(cache.get(KEY1)).resolves.toBeNull();
    expect(cache.stats).toEqual({ hits: 0, misses: 0, writes: 0 });
  });

  it("非法 key / 未知 contentType / 单条超预算 一律跳过", async () => {
    const cache = new RenderedCoverDiskCache(dir, 10);
    await cache.put("../escape", "image/jpeg", Buffer.from("x"));
    await cache.put(KEY1, "image/gif", Buffer.from("x"));
    await cache.put(KEY2, "image/jpeg", Buffer.alloc(11, 1));
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(cache.stats.writes).toBe(0);
    await expect(cache.get("../escape")).resolves.toBeNull();
    await expect(cache.get("not-a-hex-key")).resolves.toBeNull();
  });

  it("超过预算时按最旧 mtime 淘汰到预算的 90%", async () => {
    // 每条 400B,预算 1000B → 3 条共 1200B 超预算,目标 900B:删掉最旧 1 条(A)。
    const cache = new RenderedCoverDiskCache(dir, 1000);
    const body = Buffer.alloc(400, 7);
    await cache.put(KEY1, "image/webp", body);
    await cache.put(KEY2, "image/webp", body);
    // 固定 mtime:KEY1 最旧 < KEY2 < KEY3(KEY3 写入时自然最新)。
    const old = new Date(Date.now() - 60_000);
    const mid = new Date(Date.now() - 30_000);
    fs.utimesSync(path.join(dir, `${KEY1}.webp`), old, old);
    fs.utimesSync(path.join(dir, `${KEY2}.webp`), mid, mid);

    await cache.put(KEY3, "image/webp", body);
    const names = fs.readdirSync(dir).sort();
    expect(names).toEqual([`${KEY2}.webp`, `${KEY3}.webp`]);
    expect(await cache.get(KEY1)).toBeNull();
    expect(await cache.get(KEY2)).not.toBeNull();
  });

  it("新实例首次写入会先扫描目录已有占用,避免重启后预算失控", async () => {
    // 旧实例写入两条(各 400B),预算 1000B。
    const first = new RenderedCoverDiskCache(dir, 1000);
    const body = Buffer.alloc(400, 3);
    await first.put(KEY1, "image/jpeg", body);
    await first.put(KEY2, "image/jpeg", body);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(dir, `${KEY1}.jpg`), old, old);

    // 新实例(重启)写入第三条 → 扫描到已有 800B,总计 1200B 超预算 → 淘汰最旧的 KEY1。
    const restarted = new RenderedCoverDiskCache(dir, 1000);
    await restarted.put(KEY3, "image/jpeg", body);
    expect(fs.readdirSync(dir).sort()).toEqual([`${KEY2}.jpg`, `${KEY3}.jpg`]);
  });

  it("clear 只清本缓存管理的文件,目录不可用时静默返回", async () => {
    const cache = new RenderedCoverDiskCache(dir, 10_000);
    await cache.put(KEY1, "image/webp", Buffer.from("x"));
    fs.writeFileSync(path.join(dir, "keep-me.txt"), "user file");
    await cache.clear();
    expect(fs.readdirSync(dir)).toEqual(["keep-me.txt"]);
    expect(cache.stats).toEqual({ hits: 0, misses: 0, writes: 0 });

    // 目录指向普通文件:读/写/清都不抛错(best-effort)。
    const broken = new RenderedCoverDiskCache(path.join(dir, "keep-me.txt"), 10_000);
    await expect(broken.get(KEY1)).resolves.toBeNull();
    await expect(broken.put(KEY1, "image/jpeg", Buffer.from("x"))).resolves.toBeUndefined();
    await expect(broken.clear()).resolves.toBeUndefined();
  });
});
