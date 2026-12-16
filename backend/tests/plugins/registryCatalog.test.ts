// MUST be the first import: redirects DATA_DIR to a temp dir before the backend
// opens its SQLite DB at module-load time.
import "./_env.js";

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import os from "os";
import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { initDatabase, sqlite } from "../../src/db/index.js";
import { hasTar, TMP_DATA_DIR } from "./_env.js";
import {
  addRegistry,
  listRegistries,
  removeRegistry,
  listMarketplace,
  findFile,
  findTopDir,
  installPlugin,
  seedDefaultRegistry,
  officialRegistryUrl,
  validateTarEntries,
  assertSafeExtractedTree,
  readBodyLimited,
  MAX_PLUGIN_ARCHIVE_BYTES,
} from "../../src/plugins/registryCatalog.js";

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
});

afterAll(() => {
  try { fs.rmSync(TMP_DATA_DIR, { recursive: true, force: true }); } catch {}
});

describe("registry CRUD", () => {
  it("rejects a non-http(s) registry URL", () => {
    expect(() => addRegistry("ftp://example.com/reg.json")).toThrow(/http/);
  });

  it("adds, lists and removes a registry", () => {
    const id = addRegistry("https://example.com/registry.json");
    expect(typeof id).toBe("string");
    expect(listRegistries().some((r) => r.id === id && r.url === "https://example.com/registry.json")).toBe(true);
    removeRegistry(id);
    expect(listRegistries().some((r) => r.id === id)).toBe(false);
  });
});

describe("marketplace listing", () => {
  const registryUrls = [
    "https://reg.test/a.json",
    "https://reg.test/b.json",
    "https://reg.test/dead.json",
  ];
  const added: string[] = [];

  const mockFetch = async (url: any): Promise<any> => {
    const u = String(url);
    if (u === "https://reg.test/a.json") {
      return { ok: true, status: 200, json: async () => ({ plugins: ["https://reg.test/p1.json", "https://reg.test/p1-v2.json"], includes: ["https://reg.test/b.json"] }) };
    }
    if (u === "https://reg.test/b.json") {
      return { ok: true, status: 200, json: async () => ({ plugins: ["https://reg.test/p3.json"], includes: [] }) };
    }
    if (u === "https://reg.test/dead.json") {
      return { ok: false, status: 500, json: async () => ({}) };
    }
    // 仓库主页自动补全:Gitee 主页(HTML) → /raw/master/registry.json
    if (u === "https://gitee.com/reg/repo") {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    if (u === "https://gitee.com/reg/repo/raw/master/registry.json") {
      return { ok: true, status: 200, json: async () => ({ plugins: ["https://reg.test/gitee-p.json"], includes: [] }) };
    }
    if (u === "https://reg.test/gitee-p.json") {
      return { ok: true, status: 200, json: async () => ({ id: "gitee-p", name: "GiteeP", version: "1.0.0", type: "lyrics", capabilities: ["lyricProvider"], configSchema: [], downloadUrl: "https://x/gitee-p.zip" }) };
    }
    if (u === "https://reg.test/p1.json") {
      return { ok: true, status: 200, json: async () => ({ id: "p1", name: "P1", version: "1.0.0", type: "lyrics", capabilities: ["lyricProvider"], configSchema: [], downloadUrl: "https://x/p1.zip" }) };
    }
    if (u === "https://reg.test/p1-v2.json") {
      return { ok: true, status: 200, json: async () => ({ id: "p1", name: "P1", version: "2.0.0", type: "lyrics", capabilities: ["lyricProvider"], configSchema: [], downloadUrl: "https://x/p1-v2.zip" }) };
    }
    if (u === "https://reg.test/p3.json") {
      return { ok: true, status: 200, json: async () => ({ id: "p3", name: "P3", version: "1.0.0", type: "lyrics", capabilities: ["lyricProvider"], configSchema: [], downloadUrl: "https://x/p3.zip" }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  let origFetch: any;
  beforeAll(() => {
    origFetch = globalThis.fetch;
    (globalThis as any).fetch = mockFetch as any;
    for (const u of registryUrls) added.push(addRegistry(u));
  });
  afterAll(() => {
    (globalThis as any).fetch = origFetch;
    for (const id of added) removeRegistry(id);
  });

  it("keeps every source of the same id (user picks which to install) and follows includes", async () => {
    const m = await listMarketplace();
    // 同一注册表(a.json)内 p1 有两个来源(p1.json v1.0.0 / p1-v2.json v2.0.0),都不合并;每个来源带 sourceUrl。
    const p1Sources = m.filter((x) => x.id === "p1");
    expect(p1Sources).toHaveLength(2);
    expect(p1Sources.map((x) => x.sourceUrl).sort()).toEqual([
      "https://reg.test/p1-v2.json",
      "https://reg.test/p1.json",
    ]);
    const v1 = p1Sources.find((x) => x.version === "1.0.0");
    expect(v1?.downloadUrl).toBe("https://x/p1.zip");
    const v2 = p1Sources.find((x) => x.version === "2.0.0");
    expect(v2?.downloadUrl).toBe("https://x/p1-v2.zip");
    // p3 同时出现在 a.json(includes b.json 展开)和独立注册的 b.json 两组里,
    // 跨注册表不去重——这正是「同一插件可来自多个注册表、各组独立显示」的预期行为。
    expect(m.filter((x) => x.id === "p3")).toHaveLength(2);
    expect(m.find((x) => x.id === "p3")?.sourceUrl).toBe("https://reg.test/p3.json");
  });

  it("does not de-duplicate the same plugin across different registries (each registry is its own group)", async () => {
    // a.json includes b.json,且 b.json 本身也是独立注册的注册表:
    // p3 应分别在两组出现一次(registryUrl 不同),而不是被全局去重成一条。
    const m = await listMarketplace();
    const p3Entries = m.filter((x) => x.id === "p3");
    expect(p3Entries).toHaveLength(2);
    const regUrls = p3Entries.map((x) => x.registryUrl).sort();
    expect(regUrls).toEqual(["https://reg.test/a.json", "https://reg.test/b.json"]);
  });

  it("tolerates an unreachable registry without dropping the rest", async () => {
    const m = await listMarketplace();
    expect(m.find((x) => x.id === "p3")).toBeTruthy();
  });

  it("auto-completes a Gitee repo homepage to its registry.json", async () => {
    // 只填仓库主页(HTML/404),应自动补全 /raw/master/registry.json 并拉到插件。
    const id = addRegistry("https://gitee.com/reg/repo");
    try {
      const m = await listMarketplace();
      const gp = m.find((x) => x.id === "gitee-p");
      expect(gp).toBeTruthy();
      expect(gp?.sourceUrl).toBe("https://reg.test/gitee-p.json");
      expect(gp?.downloadUrl).toBe("https://x/gitee-p.zip");
    } finally {
      removeRegistry(id);
    }
  });

  it("auto-completes a Gitee blob URL to its raw registry.json", async () => {
    // 用户从 Gitee 网页复制的是 blob 浏览地址:.../blob/master/registry.json
    const id = addRegistry("https://gitee.com/reg/repo/blob/master/registry.json");
    try {
      const m = await listMarketplace();
      expect(m.find((x) => x.id === "gitee-p")).toBeTruthy();
    } finally {
      removeRegistry(id);
    }
  });
});

describe("extraction helpers", () => {
  it("finds a manifest nested in a subdirectory", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-extr-"));
    fs.mkdirSync(path.join(root, "sub"), { recursive: true });
    fs.writeFileSync(path.join(root, "sub", "plugin.json"), JSON.stringify({ id: "x" }));
    expect(findFile(root, "plugin.json")).toBe(path.join(root, "sub", "plugin.json"));
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("prefers a single top-level directory", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-top-"));
    fs.mkdirSync(path.join(root, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(root, "pkg", "index.js"), "x");
    expect(findTopDir(root)).toBe(path.join(root, "pkg"));
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("returns null when one top dir coexists with top-level files (plugin body + files/)", () => {
    // Why: lx-source tarball = plugin.json/index.js/package.json + files/.
    // Mis-unwrapping to files/ dropped the plugin body on reinstall.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-top3-"));
    fs.mkdirSync(path.join(root, "files"), { recursive: true });
    fs.writeFileSync(path.join(root, "files", "latest.js"), "x");
    fs.writeFileSync(path.join(root, "plugin.json"), "{}");
    fs.writeFileSync(path.join(root, "index.js"), "x");
    expect(findTopDir(root)).toBeNull();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("returns null when there are multiple top-level entries", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-top2-"));
    fs.mkdirSync(path.join(root, "a"));
    fs.mkdirSync(path.join(root, "b"));
    expect(findTopDir(root)).toBeNull();
    fs.rmSync(root, { recursive: true, force: true });
  });
});

// Kept last: it mutates the shared registry table (and sets the seeded flag),
// so running it after the marketplace tests avoids perturbing their fixtures.
describe("official registry seeding", () => {
  const url = officialRegistryUrl();

  // 两个用例都依赖 seeded 标志的初始状态,须各自从"未种子化"开始,否则
  // 用例间通过该标志耦合(shuffle 时先跑"已删除"用例会先种子化→断言失败)。
  beforeEach(() => {
    sqlite.prepare("DELETE FROM settings WHERE key = 'official_registry_seeded'").run();
    for (const r of listRegistries()) if (r.url === url) removeRegistry(r.id);
  });

  afterAll(() => {
    for (const r of listRegistries()) if (r.url === url) removeRegistry(r.id);
  });

  it("seeds the official registry once, then is a no-op", () => {
    expect(url).toMatch(/^https:\/\/.+registry\.json$/);
    expect(seedDefaultRegistry()).toBe(true);
    expect(listRegistries().filter((r) => r.url === url).length).toBe(1);
    // Re-running (i.e. every subsequent boot) must not duplicate the row.
    expect(seedDefaultRegistry()).toBe(false);
    expect(listRegistries().filter((r) => r.url === url).length).toBe(1);
  });

  it("does not re-add a registry the admin deliberately removed", () => {
    // 先手动种一次(置起 seeded 标志),模拟"已种子化后被管理员删除"。
    expect(seedDefaultRegistry()).toBe(true);
    for (const r of listRegistries()) if (r.url === url) removeRegistry(r.id);
    expect(listRegistries().some((r) => r.url === url)).toBe(false);
    // The seeded flag survives the removal, so boot must leave it removed.
    expect(seedDefaultRegistry()).toBe(false);
    expect(listRegistries().some((r) => r.url === url)).toBe(false);
  });
});

const tarOk = hasTar();

describe("installPlugin hardening helpers", () => {
  it("validateTarEntries:合法列表通过,绝对路径与 .. 穿越拒绝", () => {
    expect(validateTarEntries("plugin.json\nindex.js\n./lib/a.js")).toBeNull();
    expect(validateTarEntries("../evil.js")).toMatch(/穿越/);
    expect(validateTarEntries("a/../../etc/passwd")).toMatch(/穿越/);
    expect(validateTarEntries("/etc/passwd")).toMatch(/绝对路径/);
    expect(validateTarEntries("C:\\evil\\x.js")).toMatch(/绝对路径/);
    expect(validateTarEntries("")).toMatch(/为空/);
  });

  it("readBodyLimited:arrayBuffer 与流式读取都强制大小上限", async () => {
    await expect(readBodyLimited({ arrayBuffer: async () => new ArrayBuffer(10) }, 5)).rejects.toThrow(/过大/);
    const chunks = [new Uint8Array(4), new Uint8Array(4)];
    let i = 0;
    const body = { getReader: () => ({ read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }), cancel: async () => {}, releaseLock: () => {} }) };
    await expect(readBodyLimited({ body }, 5)).rejects.toThrow(/过大/);
    expect((await readBodyLimited({ body: { getReader: () => ({ read: async () => ({ done: true }), cancel: async () => {}, releaseLock: () => {} }) } }, 5)).length).toBe(0);
  });

  it("assertSafeExtractedTree:拒绝符号链接与超限文件", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mf-tree-"));
    try {
      fs.writeFileSync(path.join(root, "ok.txt"), "12345");
      expect(assertSafeExtractedTree(root, 10)).toBeUndefined();
      expect(() => assertSafeExtractedTree(root, 3)).toThrow(/过大/);
      try {
        fs.symlinkSync(path.join(root, "ok.txt"), path.join(root, "link.txt"));
        expect(() => assertSafeExtractedTree(root, 100)).toThrow(/符号链接/);
      } catch (e: any) {
        if (!["EPERM", "EACCES", "ENOSYS"].includes(e?.code)) throw e;
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("纯函数模块常量:下载上限为正数", () => {
    expect(MAX_PLUGIN_ARCHIVE_BYTES).toBeGreaterThan(1024 * 1024);
  });
});

describe.skipIf(!tarOk)("installPlugin (download + extract + hot-register)", () => {
  const mkArchive = (prefix: string, files: Record<string, string>): { archive: string; cleanup: () => void } => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    for (const [name, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), body);
    }
    const archive = path.join(os.tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tar`);
    const toTar = (p: string) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);
    const args = ["-cf", toTar(archive), "-C", toTar(dir), "."];
    if (process.platform === "win32") args.unshift("--force-local");
    execFileSync("tar", args, { windowsHide: true });
    return { archive, cleanup: () => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(archive, { force: true }); } };
  };
  const withMockFetch = async <T>(archive: string, fn: () => Promise<T>): Promise<T> => {
    const orig = globalThis.fetch;
    (globalThis as any).fetch = async (): Promise<any> => {
      const buf = fs.readFileSync(archive);
      return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    };
    try { return await fn(); } finally { (globalThis as any).fetch = orig; }
  };

  it("downloads a tarball, extracts it and re-discovers the plugin", async () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), "mf-plug-"));
    fs.writeFileSync(
      path.join(src, "plugin.json"),
      JSON.stringify({ id: "installed-plug", name: "Installed", version: "1.0.0", type: "lyrics", capabilities: ["lyricProvider"], configSchema: [] }),
    );
    fs.writeFileSync(path.join(src, "index.js"), "export const manifest = globalThis.__m; export const impl = {};");
    const archive = path.join(os.tmpdir(), `mf-plug-${Date.now()}.tar`);
    const toTarPath = (p: string) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);
    const tarArgs = ["-cf", toTarPath(archive), "-C", toTarPath(src), "."];
    if (process.platform === "win32") tarArgs.unshift("--force-local");
    execFileSync("tar", tarArgs, { windowsHide: true });

    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = async (): Promise<any> => {
      const buf = fs.readFileSync(archive);
      return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    };

    try {
      const r = await installPlugin("https://x/installed-plug.tar");
      expect(r.id).toBe("installed-plug");
      const dest = path.join(TMP_DATA_DIR, "plugins", "installed-plug");
      expect(fs.existsSync(path.join(dest, "index.js"))).toBe(true);
      expect(fs.existsSync(path.join(dest, "plugin.json"))).toBe(true);
    } finally {
      (globalThis as any).fetch = origFetch;
      fs.rmSync(path.join(TMP_DATA_DIR, "plugins", "installed-plug"), { recursive: true, force: true });
      fs.rmSync(archive, { force: true });
    }
  });

  it("包含符号链接的包被拒绝且不落地插件目录", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mf-plug-sym-"));
    const manifest = JSON.stringify({ id: "symlink-plug", name: "Sym", version: "1.0.0", type: "source", capabilities: ["search"], configSchema: [] });
    fs.writeFileSync(path.join(dir, "plugin.json"), manifest);
    fs.writeFileSync(path.join(dir, "index.js"), "globalThis.__mfPlugin={manifest:{id:'symlink-plug',name:'Sym',version:'1.0.0',type:'source',capabilities:['search'],configSchema:[]},create(){return{}};};");
    let linked = false;
    try { fs.symlinkSync("/etc/hosts", path.join(dir, "evil-link")); linked = true; } catch { /* platform without symlink perm */ }
    const archive = path.join(os.tmpdir(), `mf-plug-sym-${Date.now()}.tar`);
    const toTar = (p: string) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);
    const args = ["-cf", toTar(archive), "-C", toTar(dir), "."];
    if (process.platform === "win32") args.unshift("--force-local");
    execFileSync("tar", args, { windowsHide: true });
    try {
      if (linked) {
        await withMockFetch(archive, async () => {
          await expect(installPlugin("https://x/sym.tar")).rejects.toThrow(/符号链接/);
        });
      }
      expect(fs.existsSync(path.join(TMP_DATA_DIR, "plugins", "symlink-plug"))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(archive, { force: true });
    }
  });

  it("升级安装后旧目录中的残留文件被清掉(整目录替换)", async () => {
    const dest = path.join(TMP_DATA_DIR, "plugins", "atomic-plug");
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, "stale.txt"), "old");
    const made = mkArchive("mf-plug-atomic", {
      "plugin.json": JSON.stringify({ id: "atomic-plug", name: "Atomic", version: "1.1.0", type: "source", capabilities: ["search"], configSchema: [] }),
      "index.js": "globalThis.__mfPlugin={manifest:{id:'atomic-plug',name:'Atomic',version:'1.1.0',type:'source',capabilities:['search'],configSchema:[]},create(){return{}};};",
    });
    try {
      await withMockFetch(made.archive, async () => { await installPlugin("https://x/atomic.tar"); });
      expect(fs.existsSync(path.join(dest, "stale.txt"))).toBe(false);
      expect(JSON.parse(fs.readFileSync(path.join(dest, "plugin.json"), "utf8")).version).toBe("1.1.0");
    } finally {
      made.cleanup();
      fs.rmSync(dest, { recursive: true, force: true });
    }
  });

  it("替换阶段 rename 失败时恢复旧插件目录(原子回滚)", async () => {
    const dest = path.join(TMP_DATA_DIR, "plugins", "rollback-plug");
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, "old.txt"), "keep-me");
    const made = mkArchive("mf-plug-rollback", {
      "plugin.json": JSON.stringify({ id: "rollback-plug", name: "Rollback", version: "1.0.0", type: "source", capabilities: ["search"], configSchema: [] }),
      "index.js": "globalThis.__mfPlugin={manifest:{id:'rollback-plug',name:'Rollback',version:'1.0.0',type:'source',capabilities:['search'],configSchema:[]},create(){return{}};};",
    });
    const origRename = fs.renameSync.bind(fs);
    const spy = vi.spyOn(fs, "renameSync").mockImplementation(((from: any, to: any) => {
      if (String(to) === dest && String(from).includes("stage")) throw new Error("simulated rename failure");
      return (origRename as any)(from, to);
    }) as any);
    try {
      await withMockFetch(made.archive, async () => {
        await expect(installPlugin("https://x/rollback.tar")).rejects.toThrow(/simulated rename failure/);
      });
      expect(fs.existsSync(path.join(dest, "old.txt"))).toBe(true);
      expect(fs.readFileSync(path.join(dest, "old.txt"), "utf8")).toBe("keep-me");
    } finally {
      spy.mockRestore();
      made.cleanup();
      fs.rmSync(dest, { recursive: true, force: true });
    }
  });
});
