// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "./_env.js";

import { describe, it, expect, beforeEach, beforeAll, vi } from "vitest";
import { initDatabase, sqlite } from "../../src/db/index.js";

// ---- 被 mock 的依赖:dlna/airplay 的传输层 + 音频管线 + 过期标记 ----
// 这两个 renderer 插件本身是「薄适配器」:把 services/dlna|airplay 的既有能力
// 包装成 RendererPlugin 契约。真正的 SSDP/mDNS/RTSP 都在被 mock 的模块里,
// 所以这里只验「适配层的映射与错误语义」。
const h = vi.hoisted(() => ({
  // dlna/control
  cachedDevices: [] as any[],
  effectiveBaseUrl: "http://192.168.1.5:46400" as string | null,
  castToDevice: vi.fn(),
  deviceDisplayName: vi.fn((d: any) => `disp:${d.id}`),
  // airplay/control
  airplayDevices: [] as any[],
  castToAirPlayDevice: vi.fn(),
  pauseAirPlay: vi.fn(),
  resumeAirPlay: vi.fn(),
  stopAirPlay: vi.fn(),
  seekAirPlay: vi.fn(),
  setAirPlayVolume: vi.fn(),
  setAirPlayMuted: vi.fn(),
  // dlna/control 的动态 import 面
  playDevice: vi.fn(),
  pauseDevice: vi.fn(),
  stopDevice: vi.fn(),
  seekDevice: vi.fn(),
  setDeviceVolume: vi.fn(),
  // audio/pipeline
  resolveDlnaOutput: vi.fn((suffix: string | null) => ({ mime: `mime:${suffix}` })),
}));

// [MA 迁移适配] 这些用例测的是 MA 模式下的渲染器行为;生产 240 已配置 MA,
// 未 mock 时 isMaBackend()=false 会让 discover/createPlayer/playerPageRows 全部
// 提前返回空,测试用例失去意义。显式声明 MA 已配置。
vi.mock("../../src/services/ma/config.js", () => ({
  isMaBackend: () => true,
}));

  // [A3 2026-12-10] 原 services/dlna/control.js 的 mock 已按新归属拆分；以下导出随 native DLNA 子树删除，mock 一并移除：castToDevice, pauseDevice, playDevice, seekDevice, stopDevice
vi.mock("../../src/services/deviceRegistry/index.js", () => ({
  getCachedDevices: () => h.cachedDevices,
}));
vi.mock("../../src/services/deviceRegistry/dlnaRecords.js", () => ({
  deviceDisplayName: h.deviceDisplayName,
}));
vi.mock("../../src/services/baseUrl.js", () => ({
  getEffectiveBaseUrl: () => h.effectiveBaseUrl,
}));
vi.mock("../../src/services/ma/dlnaDeviceView.js", () => ({
  // [A3 2026-12-10] 设备视图统一由 ma/dlnaDeviceView 提供（内置陈旧标记），
  // 渲染器的 discover/getDevices 都读它；底层仍是 deviceRegistry 台账。
  listDlnaDevices: () => h.cachedDevices,
  setDlnaVolume: h.setDeviceVolume,
}));

// [A3 2026-12-10] 已删除模块 services/dlna/discovery.js 的 mock 一并移除。

// 2026-12-10 A3：airplay 设备视图已从 services/airplay/* 移到 ma/airplayDeviceView
// （native 发现/会话层整树删除，台账由 MA 同步写回）。
vi.mock("../../src/services/ma/airplayDeviceView.js", () => ({
  listAirPlayDevices: () => h.airplayDevices,
  hasAirPlayDevice: (id: string) => h.airplayDevices.some((d: any) => d.id === id),
  getAirPlayStatus: (id: string) => ({ available: false, name: id }),
}));


vi.mock("../../src/services/audio/pipeline.js", () => ({
  resolveDlnaOutput: h.resolveDlnaOutput,
}));

import { dlnaRendererPlugin, dlnaRendererManifest, DLNA_RENDERER_ID } from "../../src/services/plugin/renderers/dlna.js";
import { airplayRendererPlugin, airplayRendererManifest, AIRPLAY_RENDERER_ID } from "../../src/services/plugin/renderers/airplay.js";

const iso = () => new Date().toISOString();

function seedSong(id: string, over: Record<string, any> = {}) {
  sqlite
    .prepare(
      `INSERT INTO songs (id, title, artist, album, duration, path, suffix, type, cover_art, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      id,
      over.title ?? `T ${id}`,
      over.artist ?? "A",
      over.album ?? "Al",
      over.duration === undefined ? 200 : over.duration,
      `l:src:/tmp/${id}.mp3`,
      over.suffix ?? "mp3",
      "local",
      over.coverArt ?? null,
      iso(),
    );
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
});

beforeEach(() => {
  vi.clearAllMocks();
  h.cachedDevices = [];
  h.airplayDevices = [];
  h.effectiveBaseUrl = "http://192.168.1.5:46400";
  h.deviceDisplayName.mockImplementation((d: any) => `disp:${d.id}`);
  h.resolveDlnaOutput.mockImplementation((suffix: string | null) => ({ mime: `mime:${suffix}` }));
  sqlite.prepare("DELETE FROM songs").run();
});

describe("DLNA 渲染器插件 manifest(适配层契约,不是设备实现)", () => {
  it("id/type/capabilities 与「默认开启、无配置项」约定", () => {
    expect(DLNA_RENDERER_ID).toBe("dlna-renderer");
    expect(dlnaRendererManifest.id).toBe("dlna-renderer");
    expect(dlnaRendererManifest.type).toBe("renderer");
    expect(dlnaRendererManifest.capabilities).toEqual(["renderer"]);
    expect(dlnaRendererManifest.defaultEnabled).toBe(true);
    // 2026-12-23:移除「大文件直通」配置项,所有链路统一走内存先缓存;
    // configSchema 为空 ⇒ 前端插件列表不再出现「配置」按钮。
    expect(dlnaRendererManifest.configSchema ?? []).toHaveLength(0);
    expect(dlnaRendererManifest.documentation).not.toContain("唯一选项是");
    expect((dlnaRendererManifest.i18n as any)?.en?.documentation).not.toContain("The only option is");
    expect(dlnaRendererPlugin.manifest).toBe(dlnaRendererManifest);
  });

  it("插件侧 i18n 只补 en(中文即默认文案),且 en 有 name/description/documentation", () => {
    expect(Object.keys(dlnaRendererManifest.i18n || {})).toEqual(["en"]);
    const en = (dlnaRendererManifest.i18n as any).en;
    expect(en.name).toBe("DLNA Renderer");
    expect(typeof en.description).toBe("string");
    expect(en.documentation).toContain("### What this plugin does now");
    // MA-Only 收尾(v5.1.5):文档只说「MA 干活、本插件适配」,不得再声称本进程
    // 自己做 SSDP/SOAP/device_queues(原 services/dlna/* 已整树删除)。
    for (const gone of ["SOAP 控制指令发给设备", "device_queues", "SSDP 多播在局域网发现"]) {
      expect(en.documentation).not.toContain(gone);
      expect(dlnaRendererManifest.documentation).not.toContain(gone);
    }
  });
});

describe("DLNA 渲染器 discover:设备投影", () => {
  it("listDlnaDevices() 结果逐台投影,字段一一对齐", async () => {
    h.cachedDevices = [
      { id: "d1", available: true, manufacturer: "HiVi", model: "H5", renderingControlUrl: "http://x/rc", alias: "主卧" },
      { id: "d2", available: false, manufacturer: "", model: "", renderingControlUrl: "", alias: "" },
    ];
    const list = await dlnaRendererPlugin.discover();
    expect(list).toEqual([
      {
        id: "d1",
        name: "disp:d1",
        type: "dlna",
        available: true,
        meta: { manufacturer: "HiVi", model: "H5", hasVolumeControl: true, alias: "主卧" },
      },
      {
        id: "d2",
        name: "disp:d2",
        type: "dlna",
        available: false,
        meta: { manufacturer: "", model: "", hasVolumeControl: false, alias: "" },
      },
    ]);
    // hasVolumeControl 是「有没有 RenderingControl 端点」的布尔投影,不是字符串
    expect(list[1].meta!.hasVolumeControl).toBe(false);
  });

  it("空设备表 → 空数组(不抛)", async () => {
    await expect(dlnaRendererPlugin.discover()).resolves.toEqual([]);
  });
});

describe("AirPlay 渲染器插件 manifest(默认开启:零配置;仍可手动关闭)", () => {
  it("id/type/capabilities 与「默认开启、零配置、可手动关闭」约定", () => {
    expect(AIRPLAY_RENDERER_ID).toBe("airplay-renderer");
    expect(airplayRendererManifest.id).toBe("airplay-renderer");
    expect(airplayRendererManifest.type).toBe("renderer");
    expect(airplayRendererManifest.capabilities).toEqual(["renderer"]);
    // 2026-10-21 用户拍板:AirPlay 是内建投屏主链路,新装默认开启(与 DLNA 渲染器对齐)。
    // 「默认开启」只改初始值:插件管理页的开关仍在,toggle 关 → 停会话/停 mDNS/注销
    // player,开 → 起发现,故这里同时断言**没有**任何「不可关闭」的标记位。
    expect(airplayRendererManifest.defaultEnabled).toBe(true);
    expect((airplayRendererManifest as any).toggleable).toBeUndefined();
    expect(airplayRendererManifest.configSchema).toEqual([]);
    expect(airplayRendererPlugin.manifest).toBe(airplayRendererManifest);
  });

  // 2026-12-11(MA-Only 收尾):文档此前整篇描述本进程的 RAOP/AP2 实现(RTSP 信令、
  // RSA 交换、ALAC 编码、AirPlay 桥、配对 PIN、成员延迟补偿),这些都随
  // services/airplay/* 在 v5.1.0 删除。现在钉的是「文档必须说明走 MA」+「已删能力的
  // 描述不得回归」——否则插件页会继续误导用户本进程在讲 RAOP。
  it("插件侧 i18n 只补 en,且文档说明走 MA(不得再声称本进程实现 RAOP/AP2)", () => {
    expect(Object.keys(airplayRendererManifest.i18n || {})).toEqual(["en"]);
    const en = (airplayRendererManifest.i18n as any).en;
    expect(en.name).toBe("AirPlay Renderer");
    expect(en.documentation).toContain("Music Assistant");
    expect(airplayRendererManifest.documentation).toContain("Music Assistant");
    for (const gone of [
      "### AirPlay 2 support",
      "### AirPlay 2 支持情况",
      "RSA-OAEP",
      "AirPlay 桥",
      "4 位 PIN",
      "延迟补偿",
    ]) {
      expect(en.documentation).not.toContain(gone);
      expect(airplayRendererManifest.documentation).not.toContain(gone);
    }
  });
});

describe("AirPlay 渲染器 discover:am 字段双用 + RSA 能力透传", () => {
  it("manufacturer/model 都取 d.am(缺失回落 AirPlay/RAOP),hasVolumeControl 恒 true", async () => {
    h.airplayDevices = [
      { id: "a1", name: "客厅", available: true, am: "阿音 WR320", supportsRsa: true },
      { id: "a2", name: "卧室", available: false, am: undefined, supportsRsa: false },
    ];
    await expect(airplayRendererPlugin.discover()).resolves.toEqual([
      {
        id: "a1",
        name: "客厅",
        type: "airplay",
        available: true,
        meta: { manufacturer: "阿音 WR320", model: "阿音 WR320", hasVolumeControl: true, supportsRsa: true },
      },
      {
        id: "a2",
        name: "卧室",
        type: "airplay",
        available: false,
        meta: { manufacturer: "AirPlay", model: "RAOP", hasVolumeControl: true, supportsRsa: false },
      },
    ]);
  });

  it("空设备表 → 空数组", async () => {
    await expect(airplayRendererPlugin.discover()).resolves.toEqual([]);
  });
});

// R6/D8:音乐投放一律走 AirPlay 桥(airplay/protocolPlayer.ts + 组泵),插件不再自建
// RAOP 会话 —— `cast()` 是**抛错桩**(RendererPlugin 契约必填),任何入参都必须抛,
// 且绝不触达底层 `castToAirPlayDevice`。durationSec 映射随直连分支一并删除。
