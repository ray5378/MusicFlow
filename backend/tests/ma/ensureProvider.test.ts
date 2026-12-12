// ==================== 自动建源：幂等 / 凭据 / setup flow / 全失败降级 ====================
import { beforeEach, describe, expect, it, vi } from "vitest";

const s = vi.hoisted(() => ({
  existing: "" as string,
  passEnc: "enc" as string | null,
  decrypted: "secret" as string | null,
  commands: [] as Array<{ name: string; args: Record<string, unknown> }>,
  submitResult: { type: "finish", result: { instance_id: "opensubsonic--NEW123" } } as Record<string, unknown>,
  throwOn: "" as string,
}));

vi.mock("../../src/db/index.js", () => ({
  db: {
    select: () => ({ from: () => ({ all: () => [{ username: "admin", passEnc: s.passEnc }] }) }),
  },
  decryptPassword: () => s.decrypted,
}));
vi.mock("../../src/db/schema.js", () => ({ users: { username: "username", passEnc: "pass_enc" } }));
vi.mock("../../src/services/ma/subsonicProvider.js", () => ({
  resolveMaProviderInstance: async () => s.existing,
  invalidateMaProviderCache: vi.fn(),
}));

import { ensureMaProvider } from "../../src/services/ma/ensureProvider.js";

function fakeClient() {
  return {
    command: vi.fn(async (name: string, args: Record<string, unknown>) => {
      s.commands.push({ name, args });
      if (s.throwOn === name) throw new Error(`${name} boom`);
      if (name === "config/providers/setup") return { flow_id: "flow-1" };
      if (name === "config/flows/submit") return s.submitResult;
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
  s.submitResult = { type: "finish", result: { instance_id: "opensubsonic--NEW123" } };
  s.submitResult.result!.instance_id = "opensubsonic--NEW123";
});

describe("ensureMaProvider", () => {
  it("已有可用实例 ⇒ exists 且零写命令", async () => {
    s.existing = "opensubsonic--musicflow";
    const r = await ensureMaProvider(fakeClient());
    expect(r.action).toBe("exists");
    expect(s.commands).toEqual([]);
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

  it("正常建源：setup → submit(baseURL 不带端口) → save(name+raw)", async () => {
    const r = await ensureMaProvider(fakeClient());
    expect(r.action).toBe("created");
    expect(r.instanceId).toBe("opensubsonic--NEW123");
    const names = s.commands.map((c) => c.name);
    expect(names).toEqual([
      "config/providers/setup",
      "config/flows/submit",
      "config/providers/save",
    ]);
    expect(s.commands[0].args).toEqual({ provider_domain: "opensubsonic" });
    const submitArgs = s.commands[1].args.values as Record<string, unknown>;
    expect(submitArgs.baseURL).toBe("http://127.0.0.1");
    expect(submitArgs.port).toBe(46400);
    expect(submitArgs.username).toBe("admin");
    expect(submitArgs.password).toBe("secret");
    expect(submitArgs.enable_legacy_auth).toBe(true);
    expect(s.commands[2].args).toMatchObject({
      instance_id: "opensubsonic--NEW123",
      values: { name: "MusicFlow", request_raw_file: true },
    });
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
});
