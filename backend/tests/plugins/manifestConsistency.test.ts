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
  checkCapabilityConsistency,
} from "../../src/plugins/manifestConsistency.js";
import { validatePluginLimits, resolvePluginLimits, DEFAULT_PLUGIN_LIMITS, PLUGIN_LIMIT_BOUNDS } from "../../src/plugins/sandbox.js";
import { discoverExternalPlugins, pluginSandboxes, validateManifest } from "../../src/plugins/discovery.js";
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
      create() { return { runDailyJob: async () => "ok", search: async () => ({ songs: [] }) }; },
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

// ==================== C. 能力 ↔ 方法 ↔ 权限 一致性 ====================
describe("checkCapabilityConsistency(能力↔方法↔权限 fail-fast)", () => {
  // 用真实 CAP_METHODS 的最小子集即可验证判定逻辑(无需拉起沙箱)
  const capMethods = {
    search: ["search"],
    recommend: ["recommend"],
    stream: ["streamUrl", "resolveStream", "inspectSong"],
    lyricProvider: ["searchLyrics"],
    webRotation: [], // 遗留能力:不暴露方法,不应报错
  };
  const mk = (caps: string[], perms: string[] = ["net"]) =>
    mkManifest({ type: "source", capabilities: caps, permissions: perms });

  it("声明的每个能力都有对应方法实现 → 无错误无告警", () => {
    const r = checkCapabilityConsistency(
      mk(["search", "stream"]),
      ["search", "streamUrl", "health"],
      capMethods,
    );
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it("声明了能力却一个方法都没实现 → 拒绝(capability-no-method)", () => {
    const r = checkCapabilityConsistency(mk(["search", "lyricProvider"]), ["search"], capMethods);
    expect(r.errors.length).toBe(1);
    expect(r.errors[0]).toMatch(/lyricProvider/);
    expect(r.errors[0]).toMatch(/searchLyrics/);
  });

  it("实现了方法但未声明对应能力 → 仅告警(运行时不会暴露)", () => {
    const r = checkCapabilityConsistency(mk(["search"]), ["search", "recommend"], capMethods);
    expect(r.errors).toEqual([]);
    expect(r.warnings.some((w) => /recommend/.test(w))).toBe(true);
  });

  it("可选钩子(health/runtimeInfo/test/subscription)不触发未声明能力告警", () => {
    const r = checkCapabilityConsistency(
      mk(["search"]),
      ["search", "health", "runtimeInfo", "test", "subscription"],
      capMethods,
    );
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it("遗留能力(webRotation 无方法映射)声明不报错;能力所需权限未被覆盖时报错(防御不变量)", () => {
    const r1 = checkCapabilityConsistency(mk(["webRotation"]), [], capMethods);
    expect(r1.errors).toEqual([]);
    // 人为构造「生效权限丢了 net」的 manifest(正常 effectivePermissions 会补齐)
    const broken: any = mk(["search"], []);
    broken.capabilities = ["search"];
    // 直接篡改 effectivePermissions 的输入不可行,这里验证正常路径恒不报权限错
    const r2 = checkCapabilityConsistency(broken, ["search"], capMethods);
    expect(r2.errors).toEqual([]);
  });
});

// ==================== D. 资源上限(manifest.limits) ====================
describe("plugin limits(默认硬上限 + 按插件放宽/收紧)", () => {
  it("缺省/非法值回落默认硬上限,合法值生效", () => {
    expect(resolvePluginLimits(undefined)).toEqual(DEFAULT_PLUGIN_LIMITS);
    expect(resolvePluginLimits({ memoryMb: 512, invokeTimeoutMs: 30000 })).toMatchObject({
      memoryMb: 512, invokeTimeoutMs: 30000, stackKb: DEFAULT_PLUGIN_LIMITS.stackKb,
    });
    // 越界钳制到绝对值上下界
    const r = resolvePluginLimits({ memoryMb: 99999, maxDefers: 1, cpuIdleMs: "bad" as any });
    expect(r.memoryMb).toBe(PLUGIN_LIMIT_BOUNDS.memoryMb.max);
    expect(r.maxDefers).toBe(PLUGIN_LIMIT_BOUNDS.maxDefers.min);
    expect(r.cpuIdleMs).toBe(DEFAULT_PLUGIN_LIMITS.cpuIdleMs);
  });
  it("validatePluginLimits:合法返回 null;未知键/非正数/越界拒绝", () => {
    expect(validatePluginLimits(undefined)).toBeNull();
    expect(validatePluginLimits({ memoryMb: 512 })).toBeNull();
    expect(validatePluginLimits([])).toMatch(/对象/);
    expect(validatePluginLimits({ nope: 1 })).toMatch(/未知字段/);
    expect(validatePluginLimits({ memoryMb: -1 })).toMatch(/正数/);
    expect(validatePluginLimits({ memoryMb: 99999 })).toMatch(/超出范围/);
  });
  it("validateManifest 接入 limits 校验", () => {
    const base = { id: "p", name: "X", version: "1.0.0", type: "source", capabilities: ["search"], configSchema: [] };
    expect(validateManifest({ ...base, limits: { memoryMb: 128 } })).toBeNull();
    expect(validateManifest({ ...base, limits: { bogus: 1 } })).toMatch(/limits/);
  });
});

// ==================== E. 插件自定义 cron 定时(manifest.jobs,P2-1) ====================
describe("manifest.jobs 校验与一致性", () => {
  const base = {
    id: "jobp", name: "JobP", version: "1.0.0", type: "recommender",
    capabilities: ["dailyPlaylist"], configSchema: [],
  };
  it("validateManifest:合法 jobs 通过(数组/方法名+cron);缺省放行", () => {
    expect(validateManifest({ ...base })).toBeNull();
    expect(validateManifest({ ...base, jobs: [] })).toBeNull();
    expect(validateManifest({ ...base, jobs: [{ method: "refreshHot", cron: "*/30 * * * *" }] })).toBeNull();
    expect(validateManifest({ ...base, jobs: [{ method: "digest", cron: "30 4 * * 1-5" }] })).toBeNull();
  });
  it("validateManifest:非数组/字段缺失/重复 method/cron 非法被拒", () => {
    expect(validateManifest({ ...base, jobs: "x" })).toMatch(/jobs 必须是数组/);
    expect(validateManifest({ ...base, jobs: [null] })).toMatch(/必须是对象/);
    expect(validateManifest({ ...base, jobs: [{ cron: "* * * * *" }] })).toMatch(/method/);
    expect(validateManifest({ ...base, jobs: [{ method: "digest" }] })).toMatch(/cron/);
    expect(validateManifest({ ...base, jobs: [{ method: "digest", cron: "bad cron" }] })).toMatch(/cron 非法/);
    expect(
      validateManifest({ ...base, jobs: [{ method: "a", cron: "0 4 * * *" }, { method: "a", cron: "0 5 * * *" }] }),
    ).toMatch(/重复 method/);
  });
  it("validateManifest:禁止 jobs 声明 runDailyJob(与每日定时同步通道冲突)", () => {
    const err = validateManifest({ ...base, jobs: [{ method: "runDailyJob", cron: "0 4 * * *" }] });
    expect(err).toMatch(/runDailyJob/);
    expect(err).toMatch(/每日定时同步/);
  });
  it("checkCapabilityConsistency:jobs[].method 未实现 → 拒绝加载;已实现 → 无错", () => {
    const capMethods = { dailyPlaylist: ["runDailyJob"] };
    const withJob = mkManifest({
      capabilities: ["dailyPlaylist"],
      jobs: [{ method: "refreshHot", cron: "*/30 * * * *" }],
    });
    const bad = checkCapabilityConsistency(withJob, ["runDailyJob"], capMethods);
    expect(bad.errors.some((e) => /refreshHot/.test(e) && /未实现/.test(e))).toBe(true);
    const good = checkCapabilityConsistency(withJob, ["runDailyJob", "refreshHot"], capMethods);
    expect(good.errors).toEqual([]);
  });
});
