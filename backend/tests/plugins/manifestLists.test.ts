// 清单一致性守卫(阶段 3 项 9):类型/能力单一清单 + 内置专用分类 + configSchema 校验。
import { describe, it, expect } from "vitest";
import {
  PLUGIN_TYPES,
  PLUGIN_CAPABILITIES,
  BUILTIN_ONLY_TYPES,
  BUILTIN_ONLY_CAPABILITIES,
  LEGACY_MARKER_CAPABILITIES,
  CONFIG_FIELD_TYPES,
} from "../../src/plugins/types.js";
import { CAP_METHODS } from "../../src/plugins/sandbox.js";
import { validateManifest } from "../../src/plugins/discovery.js";

const base = (patch: any = {}) => ({
  id: "p1",
  name: "P1",
  version: "1.0.0",
  type: "source",
  capabilities: ["search"],
  configSchema: [],
  ...patch,
});

describe("类型/能力单一清单", () => {
  it("数量与唯一性:12 类型 / 40 能力", () => {
    expect(PLUGIN_TYPES).toHaveLength(12);
    expect(new Set(PLUGIN_TYPES).size).toBe(PLUGIN_TYPES.length);
    expect(PLUGIN_CAPABILITIES).toHaveLength(40);
    expect(new Set(PLUGIN_CAPABILITIES).size).toBe(PLUGIN_CAPABILITIES.length);
  });

  it("能力清单被完整划分为三组:有沙箱方法 / 仅内置 / 遗留标记(互不重叠,无遗漏)", () => {
    const methodCaps = Object.keys(CAP_METHODS);
    for (const c of methodCaps) {
      expect(PLUGIN_CAPABILITIES as readonly string[]).toContain(c);
    }
    const builtin = new Set(BUILTIN_ONLY_CAPABILITIES as readonly string[]);
    const legacy = new Set(LEGACY_MARKER_CAPABILITIES as readonly string[]);
    const methods = new Set(methodCaps);
    for (const c of PLUGIN_CAPABILITIES) {
      const hits = Number(methods.has(c)) + Number(builtin.has(c)) + Number(legacy.has(c));
      if (c === "localPlaylist") {
        // localPlaylist 有 CAP_METHODS 映射(runDailyJob),唯一命中
        expect(hits).toBe(1);
      } else {
        expect(hits, `capability ${c} 应恰属一组`).toBe(1);
      }
    }
    for (const c of builtin) expect(methods.has(c)).toBe(false);
    for (const c of legacy) expect(methods.has(c)).toBe(false);
  });

  it("内置专用类型 ⊆ PLUGIN_TYPES(core / playerPage)", () => {
    expect(BUILTIN_ONLY_TYPES).toEqual(["core", "playerPage"]);
    for (const t of BUILTIN_ONLY_TYPES) expect(PLUGIN_TYPES as readonly string[]).toContain(t);
  });

  it("CONFIG_FIELD_TYPES 覆盖 ConfigField.type 的 13 种取值且唯一", () => {
    expect(CONFIG_FIELD_TYPES).toHaveLength(13);
    expect(new Set(CONFIG_FIELD_TYPES).size).toBe(13);
    for (const t of ["text", "url", "password", "number", "select", "multiselect", "multi-select", "radio", "switch", "playlist-multi", "candidate-list", "text-list", "action"]) {
      expect(CONFIG_FIELD_TYPES as readonly string[]).toContain(t);
    }
  });
});

describe("validateManifest 增强:builtin-only 明确报错 + configSchema 校验", () => {
  it("合法样本通过", () => {
    expect(validateManifest(base())).toBeNull();
    expect(validateManifest(base({ capabilities: ["webRotation"] }))).toBeNull(); // 遗留标记能力放行
    expect(validateManifest(base({ capabilities: ["lyrics"] }))).toBeNull();
  });

  it("内置专用类型(core / playerPage)给出明确报错,未知类型仍报非法", () => {
    expect(validateManifest(base({ type: "core" }))).toMatch(/内置专用类型.*core/);
    expect(validateManifest(base({ type: "playerPage" }))).toMatch(/内置专用类型.*playerPage/);
    expect(validateManifest(base({ type: "nope" }))).toMatch(/manifest\.type 非法: nope/);
  });

  it("内置专用能力给出明确报错,未知能力仍报非法", () => {
    for (const cap of ["renderer", "metadataProvider", "songGroup", "importGate", "streamFallback", "searchFallback", "preProbe", "playPreference", "playerPage", "comboPlaylist", "prefetchJudge", "playlistCoverRepair", "runtimeMonitor"]) {
      expect(validateManifest(base({ capabilities: [cap] })), cap).toMatch(/内置专用能力.*/);
    }
    expect(validateManifest(base({ capabilities: ["godMode"] }))).toMatch(/含非法能力: godMode/);
  });

  it("configSchema 字段校验:对象/key 非空唯一/type 合法", () => {
    expect(validateManifest(base({ configSchema: [null] }))).toMatch(/configSchema\[0\] 必须是对象/);
    expect(validateManifest(base({ configSchema: [[]] }))).toMatch(/configSchema\[0\] 必须是对象/);
    expect(validateManifest(base({ configSchema: [{ key: "", type: "text" }] }))).toMatch(/key 缺失或为空/);
    expect(validateManifest(base({ configSchema: [{ key: "  ", type: "text" }] }))).toMatch(/key 缺失或为空/);
    expect(validateManifest(base({ configSchema: [{ key: 1, type: "text" }] }))).toMatch(/key 缺失或为空/);
    expect(validateManifest(base({ configSchema: [{ key: "a", type: "text" }, { key: "a", type: "url" }] }))).toMatch(/重复 key: a/);
    expect(validateManifest(base({ configSchema: [{ key: "a" }] }))).toMatch(/type 非法/);
    expect(validateManifest(base({ configSchema: [{ key: "a", type: "button" }] }))).toMatch(/type 非法: button/);
    for (const t of CONFIG_FIELD_TYPES) {
      expect(validateManifest(base({ configSchema: [{ key: "k_" + t, type: t }] })), t).toBeNull();
    }
  });

  it("回归:官方外置插件使用 password / multi-select 字段类型不被跳过", () => {
    // go-music-dl v1.7.1 configSchema 含 type=password;lastfm/listenbrainz 含 multi-select。
    // 5.1.27 白名单漏收会把整份 manifest 判非法并跳过插件,导致推荐 provider 缺失、
    // 首页一直停在「平台精选后台准备中」。
    const goMusicDl = base({
      configSchema: [
        { key: "baseUrl", type: "url" },
        { key: "username", type: "text" },
        { key: "password", type: "password" },
        { key: "recommendPlatforms", type: "multiselect" },
      ],
    });
    expect(validateManifest(goMusicDl)).toBeNull();
    const lastfm = base({ configSchema: [{ key: "apiKey", type: "password" }, { key: "tags", type: "multi-select" }] });
    expect(validateManifest(lastfm)).toBeNull();
  });
});
