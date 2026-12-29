// 阶段 3 资源治理专项守卫:jsenv 子环境 / 常驻进程 / net socket / WS 连接上限与
// dispose 联动释放。每个用例通过 env 调小上限(工厂调用时读取)并用独立实例,互不干扰。
import "../plugins/_env.js";

import { describe, it, expect, afterEach, beforeAll } from "vitest";
import { WebSocketServer } from "ws";
import { makeCommandApi, makeNetApi, makeWsApi, makeJsenvApi } from "../../src/plugins/discovery.js";
import { loadSandboxedPlugin, type SandboxHostEnv } from "../../src/plugins/sandbox.js";
import { initDatabase } from "../../src/db/index.js";
import { readFetchConfigOverride, saveFetchConfigOverride } from "../../src/services/fetch/configStore.js";

/** 把本地回环目标加入「允许本项目访问的内网服务」，让出网守卫放行测试用 socket。 */
function trustHosts(entries: string[]) {
  const prev = readFetchConfigOverride();
  const cur = Array.isArray(prev.ssrfTrustedHosts) ? prev.ssrfTrustedHosts : [];
  saveFetchConfigOverride({ ...prev, ssrfTrustedHosts: [...new Set([...cur, ...entries])] });
}
beforeAll(() => { initDatabase(); });

const ENV_KEYS = ["MF_MAX_JSENV_ENVS", "MF_MAX_PLUGIN_PROCS", "MF_MAX_PLUGIN_SOCKETS"] as const;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
for (const k of ENV_KEYS) saved[k] = process.env[k];

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k]!;
  }
});

describe("资源治理:host.jsenv 子环境数量上限与 disposeAll", () => {
  it("超过 MF_MAX_JSENV_ENVS 明确拒绝;同名幂等不占名额;destroy 后释放;disposeAll 清空全部", async () => {
    process.env.MF_MAX_JSENV_ENVS = "1";
    const api = makeJsenvApi();
    await api.create("a", "globalThis.__v = 1");
    await expect(api.create("b")).rejects.toThrow(/jsenv 子环境数量已达上限\(1\)/);
    // 同名 create 仍幂等返回原名(不触发上限)
    expect(await api.create("a")).toBe("a");
    await api.destroy("a");
    await api.create("b", "globalThis.__v = 2");
    expect((await api.execute("b", "__v")).result).toBe(2);
    // disposeAll: 全部销毁并从登记表移除
    await api.disposeAll();
    await expect(api.execute("b", "1")).rejects.toThrow(/jsenv 不存在/);
    // 名额已释放
    await api.create("c");
    await api.destroy("c");
  });
});

describe("资源治理:host.jsenv 默认上限覆盖 lx-source 多源场景", () => {
  it("默认上限 32：可同时创建 22 个子环境（17 订阅源 + 5 手填源）并执行", async () => {
    delete process.env.MF_MAX_JSENV_ENVS;
    const api = makeJsenvApi();
    for (let i = 0; i < 22; i++) {
      expect(await api.create("lx-source:" + i, "globalThis.__i = " + i)).toBe("lx-source:" + i);
    }
    expect((await api.execute("lx-source:21", "__i")).result).toBe(21);
    // 22 已超旧上限 16，且 32 以内仍可继续创建
    expect(await api.create("lx-source:22")).toBe("lx-source:22");
    await api.disposeAll();
  }, 30_000);
});

describe("资源治理:host.command 常驻进程/并发命令上限与 dispose 强杀", () => {
  it("达到上限后 start/exec 明确拒绝;dispose 强杀全部并释放名额", async () => {
    process.env.MF_MAX_PLUGIN_PROCS = "1";
    const api = makeCommandApi();
    try {
      const started: any = await api.start("rg-p1", process.execPath, ["-e", "setInterval(()=>{},1000)"]);
      expect(started.running).toBe(true);
      expect(started.pid).toBeGreaterThan(0);
      await expect(api.start("rg-p2", process.execPath, ["-e", "setInterval(()=>{},1000)"])).rejects.toThrow(
        /常驻进程\/并发命令数量已达上限\(1\)/,
      );
      await expect(api.exec(process.execPath, ["-e", "1"])).rejects.toThrow(/数量已达上限\(1\)/);
      // 同名 start 仍是幂等复用(不新增进程、不因上限拒绝)
      expect(await api.start("rg-p1", process.execPath, ["-e", "1"])).toEqual({ name: "rg-p1", running: true, pid: started.pid });
      expect(await api.isRunning("rg-p1")).toBe(true);
      api.dispose();
      expect(await api.isRunning("rg-p1")).toBe(false);
      // 名额释放后可再启动
      const again: any = await api.start("rg-p3", process.execPath, ["-e", "setInterval(()=>{},1000)"]);
      expect(again.running).toBe(true);
    } finally {
      api.dispose();
    }
  });
});

describe("资源治理:host.net socket 上限与 dispose 关闭", () => {
  it("达到 MF_MAX_PLUGIN_SOCKETS 后 udpBind/tcpConnect 明确拒绝;dispose 清理全部并释放名额", async () => {
    process.env.MF_MAX_PLUGIN_SOCKETS = "1";
    trustHosts(["127.0.0.1:1"]);
    const api = makeNetApi();
    const a: any = await api.udpBind({ port: 0, address: "127.0.0.1" });
    await expect(api.udpBind({ port: 0, address: "127.0.0.1" })).rejects.toThrow(/网络 socket 数量已达上限\(1\)/);
    await expect(api.tcpConnect("127.0.0.1", 1, { timeout: 200 })).rejects.toThrow(/网络 socket 数量已达上限\(1\)/);
    api.dispose();
    await expect(api.udpSend(a.socketId, "x", { address: "127.0.0.1", port: 1 })).rejects.toThrow(/不存在/);
    // 名额释放后可再次绑定
    const b: any = await api.udpBind({ port: 0, address: "127.0.0.1" });
    expect(b.socketId).toBeTruthy();
    api.dispose();
  });
});

describe("资源治理:host.ws 连接上限与 dispose 终止", () => {
  it("达到 MF_MAX_PLUGIN_SOCKETS 后 connect 明确拒绝;dispose 终止现有连接并释放名额", async () => {
    process.env.MF_MAX_PLUGIN_SOCKETS = "1";
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.on("listening", r));
    const url = `ws://127.0.0.1:${(wss.address() as any).port}`;
    trustHosts([`127.0.0.1:${(wss.address() as any).port}`]);
    const api = makeWsApi();
    try {
      const c: any = await api.connect(url, { timeout: 2000 });
      await expect(api.connect(url, { timeout: 2000 })).rejects.toThrow(/WebSocket 数量已达上限\(1\)/);
      api.dispose();
      await expect(api.wsSend(c.socketId, "x")).rejects.toThrow(/不存在/);
      const c2: any = await api.connect(url, { timeout: 2000 });
      expect(c2.socketId).toBeTruthy();
      api.dispose();
    } finally {
      try { wss.close(); } catch { /* ignore */ }
    }
  });
});

describe("资源治理:SandboxedPlugin.dispose 联动 env.dispose", () => {
  it("沙箱销毁时调用宿主 env.dispose 恰好一次(二次 dispose 幂等)", async () => {
    let disposed = 0;
    const env: SandboxHostEnv = {
      version: "1.0.0",
      getConfig: () => ({}),
      permissions: [],
      http: async () => ({ ok: true, status: 200, headers: {}, body: "{}" }),
      crypto: {} as any,
      storage: {
        get: async () => null,
        set: async () => {},
        delete: async () => {},
        keys: async () => [],
      },
      notify: { upsert: async () => null, clear: async () => null },
      log: () => {},
      comm: { send: () => {}, broadcast: () => {}, on: () => {} },
      songs: { list: async () => [], search: async () => [], getById: async () => null },
    } as any as SandboxHostEnv;
    (env as any).dispose = () => { disposed++; };
    const code = `globalThis.__mfPlugin = {
      manifest: { id: "rg-envdispose", name: "x", version: "1.0.0", type: "source", capabilities: ["search"], configSchema: [] },
      create() { return { async search() { return { songs: [] }; } }; },
    };`;
    const { sandbox } = await loadSandboxedPlugin("rg-envdispose", code, env);
    sandbox.dispose();
    sandbox.dispose(); // 幂等
    expect(disposed).toBe(1);
  });
});
