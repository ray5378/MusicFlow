// MUST be the first import: redirects DATA_DIR to a temp dir before the backend
// opens its SQLite DB at module-load time.
import "./_env.js";

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import os from "os";
import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { initDatabase } from "../../src/db/index.js";
import { hasTar, TMP_DATA_DIR } from "./_env.js";
import { installPlugin, listTarEntries } from "../../src/plugins/registryCatalog.js";

const tarOk = hasTar() && process.platform !== "win32";

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
});

afterAll(() => {
  try { fs.rmSync(TMP_DATA_DIR, { recursive: true, force: true }); } catch {}
});

/** 构造一个模拟 BusyBox tar 的 shim:遇到 GNU 专有参数 --quoting-style=* 时报与 240 容器一致的错误并退出 1，
 *  其余参数透传给真实 tar；每次调用把参数追加进日志文件用于断言调用次数/参数。 */
function makeBusyBoxTarShim(tag: string, rejectGnuFlag = true): { binDir: string; logFile: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `mf-bbtar-${tag}-`));
  const logFile = path.join(dir, "calls.log");
  const realTar = execFileSync("sh", ["-c", "command -v tar"], { encoding: "utf8" }).trim() || "/usr/bin/tar";
  const shim = path.join(dir, "tar");
  const lines = [
    "#!/bin/sh",
    `echo "$@" >> "${logFile}"`,
  ];
  if (rejectGnuFlag) {
    lines.push(
      "for a in \"$@\"; do",
      "  case \"$a\" in",
      "    --quoting-style=*) echo \"tar: unrecognized option: quoting-style=literal\" >&2; exit 1;;",
      "  esac",
      "done",
    );
  }
  lines.push(`exec "${realTar}" "$@"`, "");
  fs.writeFileSync(shim, lines.join("\n"), { mode: 0o755 });
  return { binDir: dir, logFile, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function withPathPrefix<T>(binDir: string, fn: () => Promise<T>): Promise<T> {
  const oldPath = process.env.PATH || "";
  process.env.PATH = `${binDir}${path.delimiter}${oldPath}`;
  return fn().finally(() => {
    process.env.PATH = oldPath;
  });
}

describe.skipIf(!tarOk)("installPlugin 兼容 BusyBox tar", () => {
  it("listTarEntries: GNU 专有参数被拒绝时去掉重试一次并返回成员列表", async () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), "mf-bbtar-src-"));
    const archive = path.join(os.tmpdir(), `mf-bbtar-${Date.now()}.tar`);
    fs.writeFileSync(path.join(src, "plugin.json"), "{}");
    execFileSync("tar", ["-cf", archive, "-C", src, "."], { windowsHide: true });
    const shim = makeBusyBoxTarShim("list");
    try {
      const listing = await withPathPrefix(shim.binDir, () => listTarEntries(archive));
      expect(listing).toContain("plugin.json");
      const calls = fs.readFileSync(shim.logFile, "utf8").trim().split("\n");
      expect(calls.length).toBe(2);
      expect(calls[0]).toContain("--quoting-style=literal");
      expect(calls[1]).not.toContain("--quoting-style=literal");
    } finally {
      shim.cleanup();
      fs.rmSync(src, { recursive: true, force: true });
      fs.rmSync(archive, { force: true });
    }
  });

  it("listTarEntries: 非「参数不支持」类错误不重试、原样抛出", async () => {
    const shim = makeBusyBoxTarShim("err", false);
    try {
      await expect(
        withPathPrefix(shim.binDir, () => listTarEntries(path.join(os.tmpdir(), "mf-no-such-archive.tgz"))),
      ).rejects.toThrow(/tar|无法|No such|Cannot open|not found/i);
      const calls = fs.readFileSync(shim.logFile, "utf8").trim().split("\n");
      expect(calls.length).toBe(1);
    } finally {
      shim.cleanup();
    }
  });

  it("installPlugin: BusyBox tar 环境(无 --quoting-style)仍能下载、解包并注册插件", async () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), "mf-bbtar-inst-"));
    fs.writeFileSync(
      path.join(src, "plugin.json"),
      JSON.stringify({ id: "busybox-tar-plug", name: "BusyBoxTarPlug", version: "1.0.0", type: "lyrics", capabilities: ["lyricProvider"], configSchema: [] }),
    );
    fs.writeFileSync(path.join(src, "index.js"), "export const manifest = globalThis.__m; export const impl = {};");
    const archive = path.join(os.tmpdir(), `mf-bbtar-inst-${Date.now()}.tar`);
    execFileSync("tar", ["-cf", archive, "-C", src, "."], { windowsHide: true });
    const shim = makeBusyBoxTarShim("inst");
    const origFetch = globalThis.fetch;
    (globalThis as any).fetch = async (): Promise<any> => {
      const buf = fs.readFileSync(archive);
      return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    };
    const dest = path.join(TMP_DATA_DIR, "plugins", "busybox-tar-plug");
    try {
      const r = await withPathPrefix(shim.binDir, () => installPlugin("https://x/busybox-tar-plug.tgz"));
      expect(r.id).toBe("busybox-tar-plug");
      expect(fs.existsSync(path.join(dest, "plugin.json"))).toBe(true);
      expect(fs.existsSync(path.join(dest, "index.js"))).toBe(true);
    } finally {
      (globalThis as any).fetch = origFetch;
      shim.cleanup();
      fs.rmSync(dest, { recursive: true, force: true });
      fs.rmSync(src, { recursive: true, force: true });
      fs.rmSync(archive, { force: true });
    }
  });
});
