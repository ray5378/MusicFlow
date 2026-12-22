// ==================== 自动建源：幂等 / 凭据 / 地址配置 / setup flow / 全失败降级 ====================
import { beforeEach, describe, expect, it, vi } from "vitest";

const s = vi.hoisted(() => ({
  existing: "" as string,
  passEnc: "enc" as string | null,
  decrypted: "secret" as string | null,
  commands: [] as Array<{ name: string; args: Record<string, unknown> }>,
  submitResult: { type: "finish", result: { instance_id: "opensubsonic--NEW123" } } as Record<string, unknown>,
  throwOn: "" as string,
  mfSourceUrl: "" as string,
  resolveCalls: 0,
  removeGoneAfterThrow: false,
  listResponses: null as Array<{ ok: boolean; total: number; ids: string[] }> | null,
  librarySync: {
    artists: false,
    albums: false,
    tracks: false,
    playlists: false,
    podcasts: false,
    radios: false,
    back: false,
  },
  getValue: false as boolean,
}));

vi.mock("../../src/db/index.js", () => ({
  db: {
    select: () => ({ from: () => ({ all: () => [{ username: "admin", passEnc: s.passEnc }] }) }),
  },
  decryptPassword: () => s.decrypted,
}));
vi.mock("../../src/db/schema.js", () => ({ users: { username: "username", passEnc: "pass_enc" } }));
vi.mock("../../src/services/ma/config.js", () => ({
  loadMaConfig: () => ({ mfSourceUrl: s.mfSourceUrl, librarySync: s.librarySync }),
}));
vi.mock("../../src/services/ma/subsonicProvider.js", () => ({
  listConfiguredMusicFlowProviderIds: async () => {
    s.resolveCalls += 1;
    if (s.listResponses && s.listResponses.length > 0) {
      return s.listResponses.length > 1 ? s.listResponses.shift()! : s.listResponses[0];
    }
    // 模拟 MA remove 命令超时但服务端已删：第一次仍见旧源，之后查不到。
    if (s.removeGoneAfterThrow && s.resolveCalls > 1) return { ok: true, total: 25, ids: [] };
    return { ok: true, total: 25, ids: s.existing ? [s.existing] : [] };
  },
  invalidateMaProviderCache: vi.fn(),
}));

import {
  ensureMaProvider,
  requestMaProviderRebuild,
  cancelMaProviderRebuild,
  resolveSourceEndpoint,
} from "../../src/services/ma/ensureProvider.js";

function fakeClient() {
  return {
    command: vi.fn(async (name: string, args: Record<string, unknown>) => {
      s.commands.push({ name, args });
      if (s.throwOn === name) throw new Error(`${name} boom`);
      if (name === "config/providers/setup") return { flow_id: "flow-1" };
      if (name === "config/flows/submit") return s.submitResult;
      if (name === "config/providers/get_value") return s.getValue;
      return {};
    }),
  } as never;
}

beforeEach(() => {
  s.existing = "";
  s.passEnc = "enc";
  s.decrypted = "secret";
  s.commands = [];
  s.throwOn = "";
  s.mfSourceUrl = "";
  s.resolveCalls = 0;
  s.removeGoneAfterThrow = false;
  s.listResponses = null;
  s.librarySync = {
    artists: false,
    albums: false,
    tracks: false,
    playlists: false,
    podcasts: false,
    radios: false,
    back: false,
  };
  s.getValue = false;
  s.submitResult = { type: "finish", result: { instance_id: "opensubsonic--NEW123" } };
  s.submitResult.result!.instance_id = "opensubsonic--NEW123";
  cancelMaProviderRebuild();
});

describe("resolveSourceEndpoint", () => {
  it("空配置 ⇒ 默认 127.0.0.1 + 46400", () => {
    expect(resolveSourceEndpoint()).toEqual({ baseURL: "http://127.0.0.1", port: 46400, path: "" });
  });

  it("用户填域名（无端口）⇒ 按填的域名 + 46400", () => {
    s.mfSourceUrl = "https://music.example.com";
    expect(resolveSourceEndpoint()).toEqual({
      baseURL: "https://music.example.com",
      port: 46400,
      path: "",
    });
  });

  it("用户填 IP:端口/路径 ⇒ 端口拆出、baseURL 不带端口", () => {
    s.mfSourceUrl = "http://192.168.10.240:5000/mf";
    expect(resolveSourceEndpoint()).toEqual({
      baseURL: "http://192.168.10.240",
      port: 5000,
      path: "/mf",
    });
  });

  it("无 scheme 的 host:port 也能解析", () => {
    s.mfSourceUrl = "mf.local:46400";
    expect(resolveSourceEndpoint()).toEqual({
      baseURL: "http://mf.local",
      port: 46400,
      path: "",
    });
  });
});

describe("ensureMaProvider", () => {
  it("已有可用实例 ⇒ exists 且零写命令", async () => {
    s.existing = "opensubsonic--musicflow";
    const r = await ensureMaProvider(fakeClient());
    expect(r.action).toBe("exists");
    // 只读现值做对齐判断，不产生任何写命令（不重建、不改配置）。
    expect(s.commands.every((c) => c.name === "config/providers/get_value")).toBe(true);
    expect(s.commands.some((c) => c.name === "config/providers/save")).toBe(false);
  });

  it("已有源 + 勾选同步项 ⇒ 只 save 勾选值，不重建", async () => {
    s.existing = "opensubsonic--musicflow";
    s.librarySync.tracks = true;
    s.getValue = false;
    const r = await ensureMaProvider(fakeClient());
    expect(r.action).toBe("exists");
    expect(s.commands.map((c) => c.name)).not.toContain("config/providers/setup");
    expect(s.commands.map((c) => c.name)).not.toContain("config/providers/remove");
    const save = s.commands.find((c) => c.name === "config/providers/save");
    expect(save?.args.values).toMatchObject({
      library_sync_tracks: true,
      library_sync_artists: false,
      library_sync_back: false,
    });
  });

  it("读不到 admin 明文密码 ⇒ skipped，不建源", async () => {
    s.decrypted = null;
    const r = await ensureMaProvider(fakeClient());
    expect(r.action).toBe("skipped");
    expect(s.commands).toEqual([]);
  });

  it("无客户端 ⇒ skipped", async () => {
    const r = await ensureMaProvider(null);
    expect(r.action).toBe("skipped");
  });

  it("默认地址建源：setup → submit(baseURL 不带端口) → save(name+raw)", async () => {
    const r = await ensureMaProvider(fakeClient());
    expect(r.action).toBe("created");
    expect(r.instanceId).toBe("opensubsonic--NEW123");
    expect(s.commands.map((c) => c.name)).toEqual([
      "config/providers/setup",
      "config/flows/submit",
      "config/providers/save",
    ]);
    expect(s.commands[0].args).toEqual({ provider_domain: "opensubsonic" });
    const submitArgs = s.commands[1].args.values as Record<string, unknown>;
    expect(submitArgs.baseURL).toBe("http://127.0.0.1");
    expect(submitArgs.port).toBe(46400);
    expect(submitArgs.path).toBe("");
    expect(submitArgs.username).toBe("admin");
    expect(submitArgs.password).toBe("secret");
    expect(submitArgs.enable_legacy_auth).toBe(true);
    expect(s.commands[2].args).toMatchObject({
      instance_id: "opensubsonic--NEW123",
      values: {
        name: "MusicFlow",
        request_raw_file: true,
        library_sync_artists: false,
        library_sync_albums: false,
        library_sync_tracks: false,
        library_sync_playlists: false,
        library_sync_podcasts: false,
        library_sync_radios: false,
        library_sync_back: false,
      },
    });
  });

  it("勾选的同步项在建源时写成 true，未勾选为 false", async () => {
    s.librarySync.albums = true;
    s.librarySync.playlists = true;
    await ensureMaProvider(fakeClient());
    const save = s.commands.find((c) => c.name === "config/providers/save");
    expect(save?.args.values).toMatchObject({
      library_sync_albums: true,
      library_sync_playlists: true,
      library_sync_artists: false,
      library_sync_tracks: false,
      library_sync_podcasts: false,
      library_sync_radios: false,
      library_sync_back: false,
      request_raw_file: true,
    });
  });

  it("用户填的地址写进 submit（域名/端口/路径）", async () => {
    s.mfSourceUrl = "http://mf.example.com:5123/sub";
    const r = await ensureMaProvider(fakeClient());
    expect(r.action).toBe("created");
    const submitArgs = s.commands[1].args.values as Record<string, unknown>;
    expect(submitArgs.baseURL).toBe("http://mf.example.com");
    expect(submitArgs.port).toBe(5123);
    expect(submitArgs.path).toBe("/sub");
  });

  it("地址变更标记 ⇒ 删旧源后按新地址重建", async () => {
    s.existing = "opensubsonic--OLD";
    s.mfSourceUrl = "https://mf.example.com";
    requestMaProviderRebuild();
    const r = await ensureMaProvider(fakeClient());
    expect(r.action).toBe("recreated");
    expect(s.commands[0]).toEqual({
      name: "config/providers/remove",
      args: { instance_id: "opensubsonic--OLD" },
    });
    const submitArgs = s.commands[2].args.values as Record<string, unknown>;
    expect(submitArgs.baseURL).toBe("https://mf.example.com");
  });

  it("remove 命令超时但服务端已删 ⇒ 复核后继续建源，不留缺源", async () => {
    s.existing = "opensubsonic--OLD";
    s.throwOn = "config/providers/remove";
    s.removeGoneAfterThrow = true;
    requestMaProviderRebuild();
    const r = await ensureMaProvider(fakeClient());
    expect(r.action).toBe("recreated");
    expect(s.commands.map((c) => c.name)).toContain("config/flows/submit");
    expect(s.commands.map((c) => c.name)).toContain("config/providers/save");
  });

  it("submit 被拒（仍是 form）⇒ failed 且中止 flow，不 save", async () => {
    s.submitResult = { type: "form", errors: { base: "401" } };
    const r = await ensureMaProvider(fakeClient());
    expect(r.action).toBe("failed");
    expect(s.commands.map((c) => c.name)).toContain("config/flows/abort");
    expect(s.commands.map((c) => c.name)).not.toContain("config/providers/save");
  });

  it("setup 抛错 ⇒ failed 降级（不抛出），无 abort", async () => {
    s.throwOn = "config/providers/setup";
    const r = await ensureMaProvider(fakeClient());
    expect(r.action).toBe("failed");
    expect(s.commands.map((c) => c.name)).not.toContain("config/flows/abort");
  });

  it("[2026-12-22] MA 启动加载期 config/providers 暂时读不到 ⇒ 重试后判 exists，不新建重复源", async () => {
    vi.useFakeTimers();
    try {
      s.listResponses = [
        { ok: false, total: 0, ids: [] },
        { ok: true, total: 25, ids: ["opensubsonic--OLD"] },
      ];
      const p = ensureMaProvider(fakeClient());
      await vi.advanceTimersByTimeAsync(1500);
      const r = await p;
      expect(r.action).toBe("exists");
      expect(r.instanceId).toBe("opensubsonic--OLD");
      expect(s.commands.map((c) => c.name)).not.toContain("config/providers/setup");
    } finally {
      vi.useRealTimers();
    }
  });

  it("[2026-12-22] 并发调用只建一次源（single-flight，首连 + 生命周期钩子不重复建）", async () => {
    const c = fakeClient();
    const [r1, r2] = await Promise.all([ensureMaProvider(c), ensureMaProvider(c)]);
    expect(r1.action).toBe("created");
    expect(r2.action).toBe("created");
    expect(s.commands.filter((x) => x.name === "config/providers/setup").length).toBe(1);
  });

  it("[2026-12-22] 地址变更重建：把多个历史重复源一并删掉", async () => {
    s.existing = "opensubsonic--OLD1";
    s.listResponses = [
      { ok: true, total: 25, ids: ["opensubsonic--OLD1", "opensubsonic--OLD2"] },
      { ok: true, total: 24, ids: ["opensubsonic--OLD2"] },
      { ok: true, total: 23, ids: [] },
    ];
    requestMaProviderRebuild();
    const r = await ensureMaProvider(fakeClient());
    expect(r.action).toBe("recreated");
    const removed = s.commands.filter((x) => x.name === "config/providers/remove").map((x) => x.args.instance_id);
    expect(removed).toEqual(["opensubsonic--OLD1", "opensubsonic--OLD2"]);
  });
});
