// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "./_env.js";

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import { initDatabase } from "../../src/db/index.js";
import {
  checkManifestContract,
  effectivePermissions,
  permissionCoveredBy,
} from "../../src/plugins/manifestConsistency.js";
import { discoverExternalPlugins, pluginSandboxes } from "../../src/plugins/discovery.js";
import { getPlugin, getPluginManifest } from "../../src/plugins/registry.js";
import { TMP_DATA_DIR } from "./_env.js";

const APP = "9.0.0";

beforeAll(() => {
  initDatabase();
});

function mkManifest(over: any = {}) {
  return {
    id: "demo", name: "Demo", version: "1.0.0", type: "recommender",
    capabilities: ["dailyPlaylist"], configSchema: [], permissions: ["net", "storage"],
    ...over,
  };
}

// ==================== A. 契约校验纯逻辑 ====================
describe("manifest 契约校验(checkManifestContract)", () => {
  it("完全一致 / index.js 为子集(plugin.json 更保守) 放行", () => {
    const contract = mkManifest({ permissions: ["net", "storage", "songs:read"] });
    expect(checkManifestContract(contract, mkManifest({ permissions: ["net", "storage", "songs:read"] }))).toBeNull();
    expect(checkManifestContract(contract, mkManifest({ permissions: ["net"] }))).toBeNull();
    expect(checkManifestContract(contract, mkManifest({ permissions: [] }))).toBeNull();
  });

  it("capabilities 不一致拒绝(顺序无关,集合比较)", () => {
    const contract = mkManifest({ capabilities: ["search", "stream"] });
    const declared = mkManifest({ capabilities: ["search"] });
    const err = checkManifestContract(contract, declared);
    expect(err).toMatch(/capabilities/);
    expect(err).toMatch(/不一致/);
    // 顺序不同但集合相同 → 通过
    expect(checkManifestContract(
      mkManifest({ capabilities: ["search", "stream"] }),
      mkManifest({ capabilities: ["stream", "search"] }),
    )).toBeNull();
  });

  it("index.js 声明的权限超出 plugin.json 契约 → 拒绝并列出多出的项", () => {
    const contract = mkManifest({ permissions: ["net"] });
    const declared = mkManifest({ permissions: ["net", "command"] });
    const err = checkManifestContract(contract, declared);
    expect(err).toMatch(/超出/);
    expect(err).toMatch(/command/);
  });

  it("按 capabilities 推导出的权限不算越界(plugin.json 未显式写 net 也能跑)", () => {
    // dailyPlaylist 推导 storage+net
    const contract = mkManifest({ capabilities: ["dailyPlaylist"], permissions: [] });
    const declared = mkManifest({ capabilities: ["dailyPlaylist"], permissions: ["net", "storage"] });
    expect(checkManifestContract(contract, declared)).toBeNull();
  });

  it("通配权限覆盖:plugin.json 的 songs.* 覆盖 index.js 的 songs:read;反向不覆盖", () => {
    expect(permissionCoveredBy("songs:read", ["songs.*"])).toBe(true);
    expect(permissionCoveredBy("songs:read", ["*"])).toBe(true);
    expect(permissionCoveredBy("songs:read", ["songs:read"])).toBe(true);
    expect(permissionCoveredBy("songs:*", ["songs:read"])).toBe(false);
    expect(checkManifestContract(
      mkManifest({ permissions: ["songs.*"] }),
      mkManifest({ permissions: ["songs:read", "songs:write"] }),
    )).toBeNull();
    expect(checkManifestContract(
      mkManifest({ permissions: ["songs:read"] }),
      mkManifest({ permissions: ["songs.*"] }),
    )).toMatch(/超出/);
  });

  it("effectivePermissions = 声明 ∪ 推导;source 类型必补 net", () => {
    const m = mkManifest({ type: "source", capabilities: ["stream"], permissions: ["storage"] });
    const perms = effectivePermissions(m).sort();
    expect(perms).toEqual(["net", "storage"]);
  });
});

// ==================== B. 真实 discover 行为 ====================
describe("discoverExternalPlugins 契约执行", () => {
  const root = path.join(TMP_DATA_DIR, `contract-${Date.now()}`);
  const plugins: any = {
    "contract-ok": mkManifest({ id: "contract-ok", name: "OK" }),
    "contract-extra": mkManifest({ id: "contract-extra", name: "Extra", permissions: ["net"] }),
    "contract-cap": mkManifest({ id: "contract-cap", name: "Cap" }),
  };

  function writePair(id: string, jsonManifest: any, jsManifest: any) {
    const dir = path.join(root, id);
    fs.mkdirSync(dir, { recursive: true });
    const js = `globalThis.__mfPlugin = {
      manifest: ${JSON.stringify(jsManifest)},
      create() { return { runDailyJob: async () => "ok" }; },
    };`;
    fs.writeFileSync(path.join(dir, "index.js"), js, "utf8");
    if (jsonManifest) fs.writeFileSync(path.join(dir, "plugin.json"), JSON.stringify(jsonManifest), "utf8");
  }

  let loadedN = -1;
  beforeAll(async () => {
    fs.mkdirSync(root, { recursive: true });
    // 1) 一致
    writePair("contract-ok", plugins["contract-ok"], plugins["contract-ok"]);
    // 2) index.js 多声明 command(plugin.json 没有)→ 应拒
    writePair(
      "contract-extra",
      plugins["contract-extra"],
      { ...plugins["contract-extra"], permissions: ["net", "command"] },
    );
    // 3) capabilities 不一致 → 应拒
    writePair(
      "contract-cap",
      plugins["contract-cap"],
      { ...plugins["contract-cap"], capabilities: ["search"] },
    );
    // 4) 裸目录(无 plugin.json):允许加载,页面标注 declaredIn="index.js"
    writePair("contract-bare", null, {
      id: "contract-bare", name: "Bare", version: "1.0.0", type: "source",
      capabilities: ["search"], configSchema: [], permissions: ["storage"],
    });
    // 一次性发现:vitest 开启 shuffle 后用例顺序随机,发现必须放 beforeAll,
    // 否则读 pluginSandboxes / 注册表的用例可能先于发现执行。
    loadedN = await discoverExternalPlugins(APP, root);
  });

  afterAll(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it("越界权限 / capabilities 不一致被拒绝,不注册也不残留沙箱", () => {
    // 只有 contract-ok 与 contract-bare 成功
    expect(loadedN).toBe(2);
    expect(getPlugin("contract-ok")).toBeTruthy();
    expect(getPlugin("contract-extra")).toBeUndefined();
    expect(pluginSandboxes.get("contract-extra")).toBeUndefined();
    expect(getPlugin("contract-cap")).toBeUndefined();
    expect(pluginSandboxes.get("contract-cap")).toBeUndefined();
  });

  it("加载成功的插件:展示权限 = 实际 env 权限 = 声明 ∪ 推导,declaredIn=plugin.json", async () => {
    const env: any = (pluginSandboxes.get("contract-ok") as any)?.env;
    const shown = getPluginManifest("contract-ok");
    expect(env.permissions.sort()).toEqual(["net", "storage"]);
    expect((shown?.permissions ?? []).sort()).toEqual(["net", "storage"]);
    expect(shown?.declaredIn).toBe("plugin.json");
  });

  it("裸目录插件可加载:权限照实展示并入沙箱,declaredIn=index.js", async () => {
    const env: any = (pluginSandboxes.get("contract-bare") as any)?.env;
    const shown = getPluginManifest("contract-bare");
    // capabilities 含 search → 推导 net;source 类型也补 net;声明 storage 保留
    expect(env.permissions.sort()).toEqual(["net", "storage"]);
    expect((shown?.permissions ?? []).sort()).toEqual(["net", "storage"]);
    expect(shown?.declaredIn).toBe("index.js");
  });
});
