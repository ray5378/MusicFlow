// ==================== A 方案：MA 侧 provider 实例的识别与 URI 互转 ====================
//
// 这里的判定决定「推 provider URI 还是退回旧路的 membuf URL」，写错会直接表现为
// 播放页曲名/封面全丢或每首歌白打一次 MA，所以逐条钉住。
import { beforeEach, describe, expect, it, vi } from "vitest";

const cfg = vi.hoisted(() => ({ provider: "" }));

vi.mock("../../src/services/ma/config.js", () => ({
  loadMaConfig: () => ({ opensubsonicProvider: cfg.provider }),
  isMaBackend: () => true,
}));

import {
  buildProviderTrackUri,
  listConfiguredMusicFlowProviderIds,
  parseProviderTrackUri,
  resetMaProviderCacheForTest,
  resolveMaProviderInstance,
} from "../../src/services/ma/subsonicProvider.js";

function clientReturning(rows: unknown) {
  return { command: vi.fn(async () => rows) } as never;
}

const MF_ROW = {
  domain: "opensubsonic",
  instance_id: "opensubsonic--musicflow",
  name: "MusicFlow",
  available: true,
  is_streaming_provider: false,
};

beforeEach(() => {
  cfg.provider = "";
  resetMaProviderCacheForTest();
});

describe("provider URI 互转", () => {
  it("拼出来是 MA 的 `<instance>://track/<id>` 形态", () => {
    expect(buildProviderTrackUri("opensubsonic--musicflow", "abc-1")).toBe(
      "opensubsonic--musicflow://track/abc-1",
    );
  });

  it("反解只认 opensubsonic 实例", () => {
    expect(parseProviderTrackUri("opensubsonic--musicflow://track/abc-1")).toEqual({
      instanceId: "opensubsonic--musicflow",
      songId: "abc-1",
    });
    // builtin 包的是 MF 的 URL，反解它会把 URL 当 songId 用（→ 一直误判换歌）。
    expect(parseProviderTrackUri("builtin://track/http%3A%2F%2Fmf.local%2Frest%2Fmembuf%2Fx")).toBeNull();
    expect(parseProviderTrackUri("http://mf.local:46400/rest/membuf/tok")).toBeNull();
    expect(parseProviderTrackUri("opensubsonic--musicflow://artist/abc")).toBeNull();
    expect(parseProviderTrackUri("")).toBeNull();
  });
});

describe("resolveMaProviderInstance", () => {
  it("唯一一个指向 MusicFlow 的实例 ⇒ 自动选中", async () => {
    const c = clientReturning([{ domain: "builtin", instance_id: "builtin" }, MF_ROW]);
    await expect(resolveMaProviderInstance(c)).resolves.toBe("opensubsonic--musicflow");
  });

  it("实例 id 不像 musicflow 但名字就是 MusicFlow ⇒ 也算", async () => {
    const c = clientReturning([
      { domain: "opensubsonic", instance_id: "opensubsonic--ab12cd", name: "MusicFlow", available: true },
    ]);
    await expect(resolveMaProviderInstance(c)).resolves.toBe("opensubsonic--ab12cd");
  });

  it("别人的 Navidrome 不能被误认（否则每首歌都往错实例推）", async () => {
    const c = clientReturning([
      { domain: "opensubsonic", instance_id: "opensubsonic--navidrome", name: "Navidrome", available: true },
    ]);
    await expect(resolveMaProviderInstance(c)).resolves.toBe("");
  });

  it("流媒体实例与不可用实例都排除", async () => {
    const c = clientReturning([
      { ...MF_ROW, is_streaming_provider: true },
    ]);
    await expect(resolveMaProviderInstance(c)).resolves.toBe("");
    resetMaProviderCacheForTest();
    const c2 = clientReturning([{ ...MF_ROW, available: false }]);
    await expect(resolveMaProviderInstance(c2)).resolves.toBe("");
  });

  it("显式配置优先；配了但不存在 ⇒ 退回旧路（不报错）", async () => {
    const c = clientReturning([MF_ROW]);
    cfg.provider = "opensubsonic--myserver";
    // 配置的实例不在列表里
    await expect(resolveMaProviderInstance(c)).resolves.toBe("");
    resetMaProviderCacheForTest();
    const c2 = clientReturning([
      MF_ROW,
      { domain: "opensubsonic", instance_id: "opensubsonic--myserver", name: "自建", available: true },
    ]);
    await expect(resolveMaProviderInstance(c2)).resolves.toBe("opensubsonic--myserver");
  });

  it("没有候选 / 没有 client / 命令报错 ⇒ 空串（调用方退回 builtin）", async () => {
    await expect(resolveMaProviderInstance(clientReturning([]))).resolves.toBe("");
    await expect(resolveMaProviderInstance(null)).resolves.toBe("");
    const boom = { command: vi.fn(async () => { throw new Error("MA down"); }) } as never;
    await expect(resolveMaProviderInstance(boom)).resolves.toBe("");
  });

  it("列表按 60s 缓存，不在每首歌上重复打 MA", async () => {
    const c = clientReturning([MF_ROW]) as unknown as { command: ReturnType<typeof vi.fn> };
    await resolveMaProviderInstance(c as never);
    await resolveMaProviderInstance(c as never);
    expect(c.command).toHaveBeenCalledTimes(1);
    expect(c.command).toHaveBeenCalledWith("providers", {});
  });

  it("多个候选取第一个并继续可用（不因歧义放弃）", async () => {
    const c = clientReturning([
      MF_ROW,
      { domain: "opensubsonic", instance_id: "opensubsonic--musicflow-2", name: "MusicFlow", available: true },
    ]);
    await expect(resolveMaProviderInstance(c)).resolves.toBe("opensubsonic--musicflow");
  });
});

describe("listConfiguredMusicFlowProviderIds（建源幂等判定）", () => {
  it("[2026-12-22] available=false 的已有实例仍算存在（MA 加载期不误判成没有源）", async () => {
    const c = clientReturning([
      { domain: "opensubsonic", instance_id: "opensubsonic--q5qWE9Hv", name: "MusicFlow", available: false },
    ]);
    await expect(listConfiguredMusicFlowProviderIds(c)).resolves.toEqual({
      ok: true,
      total: 1,
      ids: ["opensubsonic--q5qWE9Hv"],
    });
  });

  it("别人的 opensubsonic 不算；显式配置的实例算存在", async () => {
    const c = clientReturning([
      { domain: "opensubsonic", instance_id: "opensubsonic--navidrome", name: "Navidrome", available: true },
    ]);
    await expect(listConfiguredMusicFlowProviderIds(c)).resolves.toEqual({ ok: true, total: 1, ids: [] });
    cfg.provider = "opensubsonic--navidrome";
    await expect(listConfiguredMusicFlowProviderIds(c)).resolves.toEqual({
      ok: true,
      total: 1,
      ids: ["opensubsonic--navidrome"],
    });
  });

  it("命令失败 ⇒ ok=false（调用方重试，不建源）", async () => {
    const boom = { command: vi.fn(async () => { throw new Error("MA down"); }) } as never;
    await expect(listConfiguredMusicFlowProviderIds(boom)).resolves.toEqual({ ok: false, total: 0, ids: [] });
  });
});
