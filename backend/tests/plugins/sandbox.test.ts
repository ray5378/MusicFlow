// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "../plugins/_env.js";

import { describe, it, expect, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";
import { loadSandboxedPlugin, SandboxLimitError, type SandboxedPlugin } from "../../src/plugins/sandbox.js";
import type { SandboxHostEnv } from "../../src/plugins/sandbox.js";

const TMP = path.join(os.tmpdir(), `mf-sandbox-${Date.now()}`);
const store = new Map<string, any>();

function makeEnv(overrides?: Partial<SandboxHostEnv>): SandboxHostEnv {
  return {
    version: "1.2.0",
    getConfig: () => ({ baseUrl: "http://demo:18080", apiKey: "k" }),
    permissions: ["net", "storage"],
    http: async (input, init) => {
      await new Promise((r) => setTimeout(r, 2));
      return { ok: true, status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ url: input, q: (init || {}).q }) };
    },
    storage: {
      get: async (k) => store.get(k) ?? null,
      set: async (k, v) => { store.set(k, v); },
      delete: async (k) => { store.delete(k); },
      keys: async () => [...store.keys()],
    },
    log: () => {},
    comm: {
      send: () => {},
      broadcast: () => {},
      on: () => {},
    },
    songs: {
      list: async () => [{ id: "so-1", title: "Demo Song" }],
      search: async (q) => [{ id: "so-1", title: "Demo Song", artist: "Demo" }],
      getById: async (id) => (id === "so-1" ? { id: "so-1", title: "Demo Song", artist: "Demo", album: "A", duration: 120 } : null),
    },
    plugin: {
      getHostUrl: async () => "http://host:46400",
      getNetworkAddresses: async () => ["127.0.0.1"],
    },
    // 受控写接口默认实现(权限门控在沙箱调用点,与实现是否存在无关)。
    playlists: {
      upsert: async (id: string, opts: any) => ({ ok: true, id, ...opts }),
      get: async () => ({ ok: true }),
      replaceEntries: async () => ({ ok: true }),
      updateCover: async () => ({ ok: true }),
    },
    sources: {
      complete: async (opts: any) => ({ ok: true, songId: "so-new", opts }),
    },
    crypto: {
      md5: (s: string) => { let h = 0; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) | 0; return "md5-" + (h >>> 0).toString(16); },
    },
    ...overrides,
  };
}

const PLUGIN_CODE = `
globalThis.__mfPlugin = {
  manifest: {
    id: "demo-sandbox",
    name: "沙箱演示",
    version: "1.0.0",
    type: "source",
    description: "test",
    capabilities: ["search", "stream", "recommend", "scrobbler"],
    platforms: ["demo"],
    configSchema: [],
    permissions: ["net", "storage"]
  },
  create(host) {
    return {
      async test(config) { return { success: true, message: "pong:" + (host.config && host.config.baseUrl) }; },
      async search(config, params) {
        const r = await host.http("https://demo/search?q=" + params.query, { q: params.query });
        const data = JSON.parse(r.body);
        return { songs: [{ id: "s1", title: "hit-" + params.query, source: "demo", data: data }] };
      },
      streamUrl(config, song, range) { return "http://demo/stream?id=" + song.id + "&apiKey=" + config.apiKey; },
      async onPlay(ev) { await host.storage.set("last", ev.songId); return { success: true }; },
      async onScrobble(ev) { const last = await host.storage.get("last"); return { ok: true, last: last }; }
    };
  }
};
`;

const HOST_API_PLUGIN_CODE = `
globalThis.__mfPlugin = {
  manifest: {
    id: "demo-hostapi",
    name: "host API 演示",
    version: "1.0.0",
    type: "source",
    capabilities: ["search"],
    configSchema: [],
    permissions: ["songs:read"]
  },
  create(host) {
    return {
      async search(config, params) {
        if (params.byId) {
          const s = await host.songs.getById(params.byId);
          if (s && s.ok === false) throw new Error("DENIED:" + (s.error && s.error.message));
          return { songs: s ? [{ id: s.id, title: s.title }] : [] };
        }
        const list = await host.songs.search(params.query);
        return { songs: list.map((s) => ({ id: s.id, title: s.title })) };
      },
      async test(config) {
        const url = await host.plugin.getHostUrl();
        const addrs = await host.plugin.getNetworkAddresses();
        return { success: true, message: "url=" + url + ";addrs=" + addrs.length };
      }
    };
  }
};
`;

const ARGS_PLUGIN_CODE = `
globalThis.__mfPlugin = {
  manifest: { id: "demo-args", name: "args", version: "1.0.0", type: "source", capabilities: ["search"], configSchema: [] },
  create(host) {
    globalThis.__cfgSeen = null;
    return {
      async echo(a, b, c) { return { n: arguments.length, a, b, c }; },
      echoSync(a, b, c) { return { n: arguments.length, a, b, c }; },
      async configEcho() { const same = globalThis.__cfgSeen === host.config; globalThis.__cfgSeen = host.config; return { same, cfg: host.config }; },
      configEchoSync() { const same = globalThis.__cfgSeen === host.config; globalThis.__cfgSeen = host.config; return { same, cfg: host.config }; }
    };
  }
};
`;

let sandboxRef: SandboxedPlugin | null = null;

afterAll(() => {
  try { sandboxRef?.dispose(); } catch { /* ignore */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe("QuickJS 插件沙箱", () => {
  it("加载沙箱插件并返回 manifest + impl 门面", async () => {
    const { sandbox, impl } = await loadSandboxedPlugin("demo-sandbox", PLUGIN_CODE, makeEnv(), {
      id: "demo-sandbox", name: "沙箱演示", version: "1.0.0",
    } as any);
    sandboxRef = sandbox;
    expect(sandbox.manifest.id).toBe("demo-sandbox");
    expect(sandbox.manifest.capabilities).toContain("search");
    // 只暴露插件实际实现的方法
    expect(typeof impl.search).toBe("function");
    expect(typeof impl.streamUrl).toBe("function");
    expect(typeof impl.onPlay).toBe("function");
    expect(impl.recommend).toBeUndefined(); // 未实现 → 不暴露
  });

  it("异步方法调用走 RPC,host.http 可用,中文参数完好", async () => {
    const { impl } = await loadSandboxedPlugin("demo-sandbox", PLUGIN_CODE, makeEnv());
    const res = await impl.search({ baseUrl: "http://demo:18080" }, { query: "周杰伦" });
    expect(res.songs[0].title).toBe("hit-周杰伦");
    expect(res.songs[0].data.q).toBe("周杰伦");
  });

  it("同步方法(streamUrl)同步返回字符串", async () => {
    const { impl } = await loadSandboxedPlugin("demo-sandbox", PLUGIN_CODE, makeEnv());
    const url = impl.streamUrl({ apiKey: "abc" }, { id: "s9" });
    expect(url).toBe("http://demo/stream?id=s9&apiKey=abc");
  });

  it("参数经全局 JSON 槽透传:多参数/嵌套对象/20KB 大参数/undefined→null(异步与同步一致)", async () => {
    const { sandbox } = await loadSandboxedPlugin("demo-args", ARGS_PLUGIN_CODE, makeEnv());
    sandboxRef = sandbox;
    const big = "x".repeat(20 * 1024);
    const nested = { a: 1, s: "中文\u2028换行\n\"quote\"", arr: [1, null, true, { deep: ["y"] }] };
    const r = await sandbox.invoke("echo", ["文本", nested, big]);
    expect(r.n).toBe(3);
    expect(r.a).toBe("文本");
    expect(r.b).toEqual({ ...nested, s: "中文\u2028换行\n\"quote\"" });
    expect(r.c.length).toBe(20 * 1024);
    expect(r.c).toBe(big);

    const und = await sandbox.invoke("echo", [undefined, 2]);
    expect(und.n).toBe(2);
    expect(und.a).toBeNull();
    expect(und.b).toBe(2);

    const s = sandbox.invokeSync("echoSync", ["同步", { k: [1, 2, 3] }, big]);
    expect(s.n).toBe(3);
    expect(s.a).toBe("同步");
    expect(s.b).toEqual({ k: [1, 2, 3] });
    expect(s.c).toBe(big);
    expect(s.c.length).toBe(20 * 1024);
  });

  it("refreshConfig:配置原始串未变时跳过重建 host.config,变化后立即刷新(异步与同步)", async () => {
    let raw = JSON.stringify({ baseUrl: "http://one" });
    let getCfgCalls = 0;
    const env = makeEnv({
      getConfigRaw: () => raw,
      getConfig: () => { getCfgCalls++; return JSON.parse(raw); },
    });
    const { sandbox } = await loadSandboxedPlugin("demo-args", ARGS_PLUGIN_CODE, env);
    const a = await sandbox.invoke("configEcho", []);
    expect(a.cfg.baseUrl).toBe("http://one");
    expect(a.same).toBe(false); // 首次注入
    const b = await sandbox.invoke("configEcho", []);
    expect(b.same).toBe(true); // raw 未变 → 跳过重建,复用同一 host.config 对象
    const c = sandbox.invokeSync("configEchoSync", []);
    expect(c.same).toBe(true);
    raw = JSON.stringify({ baseUrl: "http://two", extra: [1, 2] });
    const d = await sandbox.invoke("configEcho", []);
    expect(d.same).toBe(false); // raw 变化 → 重建
    expect(d.cfg.baseUrl).toBe("http://two");
    expect(d.cfg.extra).toEqual([1, 2]);
    expect(getCfgCalls).toBe(0); // 原始串合法时不回退 getConfig()
    sandbox.dispose();
  });

  it("host.storage 跨调用持久(插件内 KV)", async () => {
    const { impl } = await loadSandboxedPlugin("demo-sandbox", PLUGIN_CODE, makeEnv());
    await impl.onPlay({}, { songId: "so-1" });
    const r = await impl.onScrobble({}, { songId: "so-1" });
    expect(r.last).toBe("so-1");
  });

  it("权限拒绝:无 net 权限时 host.http 返回 SANDBOX_PERMISSION 信封", async () => {
    const { impl } = await loadSandboxedPlugin("demo-sandbox", PLUGIN_CODE, makeEnv({ permissions: ["storage"] }));
    // 插件代码不处理权限信封 → 搜索失败但宿主不崩(错误信息含 SANDBOX_PERMISSION/权限不足)
    await expect(impl.search({}, { query: "x" })).rejects.toThrow(/SANDBOX_PERMISSION|PERMISSION_DENIED|权限不足|unexpected|Unexpected|失败/);
  });

  it("插件抛错经信封传播为可读错误", async () => {
    const code = PLUGIN_CODE.replace('async search(config, params) {', 'async search(config, params) { throw new Error("boom-" + params.query);');
    const { impl } = await loadSandboxedPlugin("demo-sandbox", code, makeEnv());
    await expect(impl.search({}, { query: "42" })).rejects.toThrow(/boom-42/);
  });

  it("index.js manifest 与 plugin.json 不一致时拒绝加载", async () => {
    await expect(
      loadSandboxedPlugin("demo-sandbox", PLUGIN_CODE, makeEnv(), { id: "demo-sandbox", version: "9.9.9" } as any),
    ).rejects.toThrow(/不一致/);
  });

  it("加载失败后仍可继续加载其他插件(模块不毒化)", async () => {
    const bad = `globalThis.__mfPlugin = { manifest: { id: "demo-sandbox", name: "x", version: "1.0.0", type: "source", capabilities: ["search"], configSchema: [] }, create() { throw new Error("create-fail"); } };`;
    await expect(loadSandboxedPlugin("demo-sandbox", bad, makeEnv())).rejects.toThrow(/create-fail/);
    const { impl } = await loadSandboxedPlugin("demo-sandbox", PLUGIN_CODE, makeEnv());
    const r = await impl.test({});
    expect(r.success).toBe(true);
  });

  it("host.songs.getById / search 走 songs:read 权限查询曲库", async () => {
    const { impl } = await loadSandboxedPlugin("demo-hostapi", HOST_API_PLUGIN_CODE, makeEnv({ permissions: ["songs:read"] }));
    const byId = await impl.search({}, { byId: "so-1" });
    expect(byId.songs[0].title).toBe("Demo Song");
    const bySearch = await impl.search({}, { query: "demo" });
    expect(bySearch.songs[0].title).toBe("Demo Song");
  });

  it("host.songs 无 songs:read 权限时拒绝(SANDBOX_PERMISSION,信封带方法名)", async () => {
    const { impl } = await loadSandboxedPlugin("demo-hostapi", HOST_API_PLUGIN_CODE, makeEnv({ permissions: ["net"] }));
    await expect(impl.search({}, { byId: "so-1" })).rejects.toThrow(/SANDBOX_PERMISSION.*songs:read/);
  });

  it("host.http 非 2xx/网络错误时插件能读到透明信封(status + 真实原因)", async () => {
    // 验证:env.http 返回失败信封后,沙箱原样透传给插件(带 status 与 error.message),
    // 不再出现 "HTTP undefined" 这类丢失真因的报错。
    const code = `
      globalThis.__mfPlugin = {
        manifest: { id: "demo-sandbox", name: "x", version: "1.0.0", type: "source", capabilities: ["search"], configSchema: [], permissions: ["net"] },
        create(host) {
          return {
            async search(config, params) {
              const r = await host.http("https://demo/fail", {});
              const reason = (r.error && r.error.message) || r.error;
              return { ok: r.ok, status: r.status, err: reason };
            }
          };
        }
      };`;
    const env = makeEnv({ http: async () => ({ ok: false, status: 502, headers: {}, body: "", error: "Bad Gateway upstream" }) });
    const { impl } = await loadSandboxedPlugin("demo-sandbox", code, env);
    const r = await impl.search({}, {});
    expect(r.ok).toBe(false);
    expect(r.status).toBe(502);
    expect(String(r.err)).toContain("Bad Gateway upstream");
  });

  it("host.http 实现抛异常时沙箱兜底信封带 status:0,不泄露 undefined", async () => {
    // 验证:env.http 自身抛异常(如编程错误)时,沙箱兜底为 { ok:false, status:0, error },
    // 插件读到的 status 是 0 而非 undefined。
    const code = `
      globalThis.__mfPlugin = {
        manifest: { id: "demo-sandbox", name: "x", version: "1.0.0", type: "source", capabilities: ["search"], configSchema: [], permissions: ["net"] },
        create(host) {
          return {
            async search(config, params) {
              const r = await host.http("https://demo/boom", {});
              return { status: r.status, err: r.error && r.error.message };
            }
          };
        }
      };`;
    const env = makeEnv({ http: async () => { throw new Error("env http exploded"); } });
    const { impl } = await loadSandboxedPlugin("demo-sandbox", code, env);
    const r = await impl.search({}, {});
    expect(r.status).toBe(0);
    expect(String(r.err)).toContain("env http exploded");
  });

  it("host.plugin.getHostUrl / getNetworkAddresses 返回宿主信息", async () => {
    const { impl } = await loadSandboxedPlugin("demo-hostapi", HOST_API_PLUGIN_CODE, makeEnv({
      plugin: {
        getHostUrl: async () => "http://ha:46400",
        getNetworkAddresses: async () => ["192.168.1.5", "10.0.0.8"],
      },
    }));
    const r = await impl.test({});
    expect(r.message).toBe("url=http://ha:46400;addrs=2");
  });

  it("host.http 累计调用远超 MAX_DEFERS 仍正常(不按累计次数限流)", async () => {
    // 回归:defers 数组曾只增不减,累计 ~64 次调用后会永久误报
    // "调用过于密集,拒绝新请求",导致搜索等长跑功能间歇性全失败。
    // 修复后 defers 只统计在途请求,结算即移除,故顺序 120 次调用应全部成功。
    const code = `
      globalThis.__mfPlugin = {
        manifest: { id: "demo-sandbox", name: "x", version: "1.0.0", type: "source", capabilities: ["search"], configSchema: [], permissions: ["net"] },
        create(host) {
          return {
            async search(config, params) {
              let ok = 0;
              for (let i = 0; i < 120; i++) {
                const r = await host.http("https://demo/hit?i=" + i, {});
                if (!r.ok) throw new Error("HTTP_FAIL:" + (r.error && r.error.message));
                ok++;
              }
              return { ok };
            }
          };
        }
      };`;
    const { impl } = await loadSandboxedPlugin("demo-sandbox", code, makeEnv());
    const res = await impl.search({}, {});
    expect(res.ok).toBe(120);
  });

  it("并发在途 host.http 超 MAX_DEFERS 时仍按并发维度拒绝(防御失控并发)", async () => {
    // 验证限流仍是「并发维度」而非「累计维度」:同一时刻拉起大量未结算调用应被拒。
    const code = `
      globalThis.__mfPlugin = {
        manifest: { id: "demo-sandbox", name: "x", version: "1.0.0", type: "source", capabilities: ["search"], configSchema: [], permissions: ["net"] },
        create(host) {
          return {
            async search(config, params) {
              // 同时发出 300 个 host.http,但 env.http 永不 resolve(挂起),
              // 制造 300 个在途 deferred(> MAX_DEFERS 256),应触发限流拒绝(不崩溃)。
              const ps = [];
              for (let i = 0; i < 300; i++) ps.push(host.http("https://demo/h?i=" + i, {}));
              const rs = await Promise.allSettled(ps);
              let rejected = 0;
              const LIMIT_RE = /并发宿主调用过多|SANDBOX_CONCURRENCY/;
              for (const r of rs) {
                if (r.status === "rejected" && LIMIT_RE.test(String(r.reason && r.reason.message || r.reason))) rejected++;
                else if (r.status === "fulfilled" && r.value && r.value.error && LIMIT_RE.test(String(r.value.error.message))) rejected++;
              }
              return { rejected };
            }
          };
        }
      };`;
    // env.http 很快 resolve(否则在途请求永不结算,allSettled 会挂死);
    // 关键只在「同一时刻拉起 128 个未结算调用」这一瞬间触发并发限流。
    const env = makeEnv({ http: async () => { await new Promise((r) => setTimeout(r, 5)); return { ok: true, status: 200, body: "{}" }; } });
    const { impl } = await loadSandboxedPlugin("demo-sandbox", code, env);
    const res = await impl.search({}, {});
    expect(res.rejected).toBeGreaterThan(0);
  });

  it("host.comm.on 注册的监听器在 dispose 时被移除(防 hot-reload 重复投递)", async () => {
    // 回归:host.comm.on 把闭包注册到全局 env.comm,原实现 dispose 时从不 off,
    // hot-reload 重载插件会累积监听器,导致同一条消息被重复投递 N 次。
    const commListeners = new Set<(...args: any[]) => void>();
    const env = makeEnv({
      comm: {
        send: () => {},
        broadcast: () => {},
        on: (h: any) => commListeners.add(h),
        off: (h: any) => commListeners.delete(h),
      },
    });
    const code = `
      globalThis.__mfPlugin = {
        manifest: { id: "demo-comm", name: "x", version: "1.0.0", type: "source", capabilities: ["search"], configSchema: [], permissions: [] },
        create(host) {
          return {
            async search() {
              host.comm.on((m) => { globalThis.__last = m; });
              return { ok: true };
            }
          };
        }
      };`;
    const { sandbox, impl } = await loadSandboxedPlugin("demo-comm", code, env);
    await impl.search({}, {});
    // 调用 host.comm.on 后应已在 env.comm 上注册 1 个监听器
    expect(commListeners.size).toBe(1);
    // 模拟 hot-reload:dispose 旧实例
    sandbox.dispose();
    // dispose 后必须已 off,监听器清空(否则每次 reload 都 +1,消息重复投递)
    expect(commListeners.size).toBe(0);
  });
});

describe("QuickJS 沙箱 · host.playlists / host.sources 受控写", () => {
  const PL_CODE = `
    globalThis.__mfPlugin = {
      manifest: { id: "demo-pl", name: "x", version: "1.0.0", type: "recommender", capabilities: ["dailyPlaylist"], configSchema: [], permissions: ["playlists:write","songs:write"] },
      create(host) {
        return {
          async runDailyJob() {
            const deny = (r, what) => { if (!r || r.ok === false) throw new Error((r && r.error && r.error.message) || ("FAIL:" + what)); };
            const up = await host.playlists.upsert("pl-x", { name: "X", entries: [{ songId: "s1" }] });
            deny(up, "upsert");
            const cov = await host.playlists.updateCover("pl-x", "s1");
            deny(cov, "cover");
            const comp = await host.sources.complete({ artist: "A", title: "B" });
            deny(comp, "complete");
            return { up, cov, comp };
          }
        };
      }
    };`;

  it("有写权限时 host.playlists / host.sources 路由到宿主实现", async () => {
    const plCalls: any[] = [];
    const env = makeEnv({
      permissions: ["playlists:write", "songs:write"],
      playlists: {
        upsert: async (id: string, opts: any) => { plCalls.push({ id, opts }); return { ok: true, id, ...opts }; },
        get: async () => ({ ok: true }),
        replaceEntries: async () => ({ ok: true }),
        updateCover: async (id: string, sid: string) => { plCalls.push({ cover: { id, sid } }); return { ok: true }; },
      },
      sources: {
        complete: async (opts: any) => { plCalls.push({ complete: opts }); return { ok: true, songId: "so-new" }; },
      },
    });
    const { impl } = await loadSandboxedPlugin("demo-pl", PL_CODE, env);
    const r = await impl.runDailyJob();
    expect(r.up.id).toBe("pl-x");
    expect(r.cov.ok).toBe(true);
    expect(r.comp.songId).toBe("so-new");
    // 宿主实现被实际调用
    expect(plCalls.find((c) => c.id === "pl-x")).toBeTruthy();
    expect(plCalls.find((c) => c.cover && c.cover.sid === "s1")).toBeTruthy();
    expect(plCalls.find((c) => c.complete && c.complete.artist === "A" && c.complete.title === "B")).toBeTruthy();
  });

  it("无 playlists:write 时 host.playlists.upsert 被权限拒绝(SANDBOX_PERMISSION)", async () => {
    const env = makeEnv({ permissions: ["songs:write"] }); // 缺 playlists:write
    const { impl } = await loadSandboxedPlugin("demo-pl", PL_CODE, env);
    await expect(impl.runDailyJob()).rejects.toThrow(/SANDBOX_PERMISSION.*playlists:write/);
  });

  it("无 songs:write 时 host.sources.complete 被权限拒绝", async () => {
    const env = makeEnv({ permissions: ["playlists:write"] }); // 缺 songs:write
    const { impl } = await loadSandboxedPlugin("demo-pl", PL_CODE, env);
    await expect(impl.runDailyJob()).rejects.toThrow(/SANDBOX_PERMISSION.*songs:write/);
  });
});

describe("QuickJS 沙箱 · host.crypto.md5(签名工具)", () => {
  const PL_CODE = `
    globalThis.__mfPlugin = {
      manifest: { id: "demo-crypto", name: "x", version: "1.0.0", type: "recommender", capabilities: ["dailyPlaylist"], configSchema: [], permissions: ["crypto"] },
      create(host) {
        return {
          async runDailyJob() {
            return { sig: host.crypto.md5("api_keyabc123") };
          }
        };
      }
    };`;

  it("有 crypto 权限时路由到宿主 md5 实现", async () => {
    const env = makeEnv({
      permissions: ["crypto"],
      crypto: { md5: (s: string) => "ok-" + s },
    });
    const { impl } = await loadSandboxedPlugin("demo-crypto", PL_CODE, env);
    const r = await impl.runDailyJob();
    expect(r.sig).toBe("ok-api_keyabc123");
  });

  it("无 crypto 权限时 host.crypto.md5 被权限拒绝", async () => {
    const env = makeEnv({ permissions: [] }); // 缺 crypto
    const { impl } = await loadSandboxedPlugin("demo-crypto", PL_CODE, env);
    const r = await impl.runDailyJob();
    // hostSync 拒绝时返回 { error: "[SANDBOX_PERMISSION] 沙箱限制:权限不足(缺少 crypto)…" }(不抛,插件可读到)
    expect(String(r.sig?.error || "")).toContain("[SANDBOX_PERMISSION]");
    expect(String(r.sig?.error || "")).toContain("缺少 crypto");
  });

  it("长耗时方法:等网络无限合法(无墙钟,超预算仍完成)", async () => {
    // manifest.longRunning.runDailyJob=50ms(墙钟预算远小于任务实际时长);任务 80 次
    // await host.http(每次 ~2ms 延迟,总时长 ≫ 预算)。软看门狗:每步都在等 host
    // (removeDefer 重置 CPU 基准)→ 不触发空转检测 → 不被杀,任务完整完成。
    // 预算取 50ms 而非 200ms:断言 wall>50 留 4× 以上余量,不受定时器 1ms 级边界影响。
    // 迭代取 80 而非 200:本测试经批量 worker 执行,每次 host.http 都是 IPC 往返,
    // 全量测试负载下 200 次可能超过 vitest 默认 5s 超时(曾 "Test timed out in 5000ms");
    // 80 次在负载下约 1~2s,配合显式 testTimeout 15000 消除该 flake。
    const LONG_CODE = `
      globalThis.__mfPlugin = {
        manifest: { id: "demo-long", name: "x", version: "1.0.0", type: "source", capabilities: ["recommendPlaylist"], configSchema: [], permissions: ["net"], longRunning: { runDailyJob: 50 } },
        create(host) {
          return {
            async runDailyJob(opts) {
              for (let i = 0; i < 80; i++) {
                const r = await host.http("https://demo/w?i=" + i, {});
                if (!r || !r.ok) throw new Error("http fail");
              }
              return "long-ok:" + Date.now();
            }
          };
        }
      };`;
    const { impl } = await loadSandboxedPlugin("demo-long", LONG_CODE, makeEnv());
    const t0 = Date.now();
    const r = await impl.runDailyJob({ force: true });
    const wall = Date.now() - t0;
    expect(String(r)).toContain("long-ok");
    // 总耗时超过原墙钟预算(50ms)仍成功 = 批量任务无墙钟、只按 CPU 空转判定。
    expect(wall).toBeGreaterThan(50);
  }, 15000);

  it("长耗时方法:纯 CPU 死循环被软看门狗中断(空转检测)", async () => {
    // 死循环不 await 任何 host 调用 → QuickJS interrupt 检测到连续 cpuIdleLimitMs
    // 无进展 → 中断 → 归为 SANDBOX_TIMEOUT(CPU 空转超限)。用 env 缩短阈值加速测试。
    const prev = process.env.SANDBOX_CPU_IDLE_MS;
    process.env.SANDBOX_CPU_IDLE_MS = "1200";
    try {
      const LOOP_CODE = `
        globalThis.__mfPlugin = {
          manifest: { id: "demo-loop", name: "x", version: "1.0.0", type: "source", capabilities: ["recommendPlaylist"], configSchema: [], permissions: ["net"], longRunning: { runDailyJob: 600000 } },
          create(host) {
            return { async runDailyJob(opts) { let n = 0; while (true) { n++; } } };
          }
        };`;
      const { impl } = await loadSandboxedPlugin("demo-loop", LOOP_CODE, makeEnv());
      await expect(impl.runDailyJob({})).rejects.toThrow(/CPU 空转超限|SANDBOX_TIMEOUT/);
    } finally {
      if (prev === undefined) delete process.env.SANDBOX_CPU_IDLE_MS;
      else process.env.SANDBOX_CPU_IDLE_MS = prev;
    }
  });
});

describe("并发调用看门狗隔离(按调用登记,不共享 deadline)", () => {
  it("长任务与已完成交互调用共存:交互调用的墙钟不误杀仍在推进的长任务", async () => {
    // 回归:旧实现单个共享 deadline/currentIsLong 字段被并发调用互相覆盖——
    // 交互调用全部结束后,共享 deadline 冻结在「最后一个交互调用+15s」且
    // currentIsLong=false,interrupt 把仍在等网络的批量任务按墙钟超时杀掉
    // (8 worker 并发清理脚本实测沙箱雪崩、重建被误杀 "interrupted" 的根因)。
    // 新实现按调用登记:批量任务每次 host.http 刷新自己的进度基准,完整跑完;
    // 交互调用各自持有 15s 配额,互不越界。
    const CODE = `
      globalThis.__mfPlugin = {
        manifest: { id: "demo-concurrent", name: "x", version: "1.0.0", type: "source", capabilities: ["search", "recommendPlaylist"], configSchema: [], permissions: ["net"], longRunning: { runDailyJob: 600000 } },
        create(host) {
          return {
            async search(config, params) {
              const r = await host.http("https://demo/search?q=" + params.query, {});
              return { ok: !!(r && r.ok), q: params.query };
            },
            async runDailyJob(opts) {
              for (let i = 0; i < 20; i++) {
                const r = await host.http("https://demo/tick?i=" + i, {});
                if (!r || !r.ok) throw new Error("tick fail");
              }
              return "batch-ok";
            }
          };
        }
      };`;
    const env = makeEnv({
      http: async (input) => {
        const url = String(input);
        await new Promise((r) => setTimeout(r, url.includes("/tick") ? 1000 : 2));
        return { ok: true, status: 200, headers: { "content-type": "application/json" }, body: "{}" };
      },
    });
    const { impl } = await loadSandboxedPlugin("demo-concurrent", CODE, env);
    // 3 个交互调用先发出并在 ~10ms 内完成(总时长 ≪ 15s);批量任务随后独跑 ~20s。
    // 旧实现下共享 deadline 冻结在 ~15.1s,interrupt 会在 ~15s 处杀掉批量任务。
    const interactive = Promise.all([
      impl.search({}, { query: "a" }),
      impl.search({}, { query: "b" }),
      impl.search({}, { query: "c" }),
    ]);
    const batch = impl.runDailyJob({ force: true });
    const [searches, batchResult] = await Promise.all([interactive, batch]);
    for (const s of searches) expect(s.ok).toBe(true);
    expect(batchResult).toBe("batch-ok");
  }, 30000);
});

describe("沙箱内存自愈(SANDBOX_MEMORY)", () => {
  it("内存超限抛 SANDBOX_MEMORY 并自动重建沙箱,重建后可继续正常调用", async () => {
    // 插件把搜索结果累积进模块级数组(模拟跨调用泄漏);小内存限制加速触顶。
    // 注:8MB 下 while(true) 触顶实测 ~6.9s,故限制取 4MB。
    // 显式 testTimeout 60000:CI 并行 fork 下 OOM 识别+重建可能显著变慢,
    // 2026-08-20 CI 曾以 20000 超时(本地单跑可通过),放宽后不再抖动。
    const LEAK_CODE = `
      globalThis.__mfPlugin = {
        manifest: { id: "demo-leak", name: "泄漏演示", version: "1.0.0", type: "source", capabilities: ["search"], configSchema: [], permissions: ["storage"] },
        create(host) {
          const acc = [];
          return {
            async leak(config) { while (true) { acc.push("x".repeat(1024 * 1024)); } },
            async ping(config) { return { ok: true }; }
          };
        }
      };`;
    const prev = process.env.SANDBOX_MEMORY_LIMIT;
    process.env.SANDBOX_MEMORY_LIMIT = String(4 * 1024 * 1024);
    let sb: SandboxedPlugin | null = null;
    try {
      const { sandbox } = await loadSandboxedPlugin("demo-leak", LEAK_CODE, makeEnv());
      sb = sandbox;
      const rtBefore = (sandbox as any).runtime;
      expect(rtBefore).toBeTruthy();
      // 触发内存超限:leak() 无限分配 → guest 抛 InternalError "out of memory"
      // → 宿主识别为 OOM → 自愈重建 → 抛 SandboxLimitError(SANDBOX_MEMORY)。
      await expect(sandbox.invoke("leak", [])).rejects.toMatchObject({
        name: "SandboxLimitError",
        sandboxCode: "SANDBOX_MEMORY",
      });
      // 自愈生效:runtime 实例已更换(全新 VM,泄漏的模块级 acc 随之消失)。
      expect((sandbox as any).runtime).not.toBe(rtBefore);
      // 重建后正常方法可用(新沙箱无泄漏状态)。
      await expect(sandbox.invoke("ping", [])).resolves.toEqual({ ok: true });
    } finally {
      if (prev === undefined) delete process.env.SANDBOX_MEMORY_LIMIT;
      else process.env.SANDBOX_MEMORY_LIMIT = prev;
      try { sb?.dispose(); } catch { /* ignore */ }
    }
  }, 60000);

  it("内存超限错误可被 SandboxLimitError 类型识别(含 hint)", async () => {
    const prev = process.env.SANDBOX_MEMORY_LIMIT;
    process.env.SANDBOX_MEMORY_LIMIT = String(4 * 1024 * 1024);
    let sb: SandboxedPlugin | null = null;
    try {
      const LEAK_CODE = `
        globalThis.__mfPlugin = {
          manifest: { id: "demo-leak2", name: "泄漏2", version: "1.0.0", type: "source", capabilities: ["search"], configSchema: [], permissions: [] },
          create(host) { const acc = []; return { async leak(config) { while (true) { acc.push("y".repeat(1024 * 1024)); } } }; }
        };`;
      const { sandbox } = await loadSandboxedPlugin("demo-leak2", LEAK_CODE, makeEnv());
      sb = sandbox;
      const err = await sandbox.invoke("leak", []).then(
        () => null,
        (e: any) => e,
      );
      expect(err).toBeInstanceOf(SandboxLimitError);
      expect((err as SandboxLimitError).sandboxCode).toBe("SANDBOX_MEMORY");
      expect(String((err as SandboxLimitError).hint || "")).toContain("自动重建沙箱");
      expect(String((err as SandboxLimitError).message)).toContain("内存超限");
    } finally {
      if (prev === undefined) delete process.env.SANDBOX_MEMORY_LIMIT;
      else process.env.SANDBOX_MEMORY_LIMIT = prev;
      try { sb?.dispose(); } catch { /* ignore */ }
    }
  }, 60000);

  it("OOM 触顶耗尽 deadline 后重建仍成功(rebuild 重置看门狗,不被 interrupt 打断)", async () => {
    // CI 回归场景(2026-08-20 CI failure):256MB/慢机器上 while(true) 触顶耗时 > 15s
    // 交互看门狗 → rebuild() 若沿用旧 deadline,init 里重设的 interrupt handler 立即
    // 中断重建代码 → "沙箱重建失败: interrupted" → 沙箱半死(disposed=false 但
    // __mfImpl 未就绪)→ 后续调用 cannot read property of undefined。修复:rebuild()
    // 开头重置 deadline = now + REBUILD_TIMEOUT_MS。此处模拟 deadline 已过期后触发 OOM。
    const prev = process.env.SANDBOX_MEMORY_LIMIT;
    process.env.SANDBOX_MEMORY_LIMIT = String(4 * 1024 * 1024);
    let sb: SandboxedPlugin | null = null;
    try {
      const LEAK_CODE = `
        globalThis.__mfPlugin = {
          manifest: { id: "demo-leak3", name: "泄漏3", version: "1.0.0", type: "source", capabilities: ["search"], configSchema: [], permissions: [] },
          create(host) { const acc = []; return { async leak(config) { while (true) { acc.push("z".repeat(1024 * 1024)); } }, async ping(config) { return { ok: true }; } }; }
        };`;
      const { sandbox } = await loadSandboxedPlugin("demo-leak3", LEAK_CODE, makeEnv());
      sb = sandbox;
      const rtBefore = (sandbox as any).runtime;
      // 模拟慢触顶:deadline 拨到过去(等价触顶耗时已超 INVOKE_TIMEOUT_MS)。
      (sandbox as any).deadline = Date.now() - 1000;
      await expect(sandbox.invoke("leak", [])).rejects.toMatchObject({
        name: "SandboxLimitError",
        sandboxCode: "SANDBOX_MEMORY",
      });
      // 重建成功:runtime 换新 + 重建后 ping 正常(不再是 interrupted / cannot read property)。
      expect((sandbox as any).runtime).not.toBe(rtBefore);
      await expect(sandbox.invoke("ping", [])).resolves.toEqual({ ok: true });
    } finally {
      if (prev === undefined) delete process.env.SANDBOX_MEMORY_LIMIT;
      else process.env.SANDBOX_MEMORY_LIMIT = prev;
      try { sb?.dispose(); } catch { /* ignore */ }
    }
    // 预算 60s(原 30s):这个数字被量出来过,不是拍的。干净进程里本场景 12.7s
    // (load 36ms + leak 触顶与自愈重建 12695ms + ping 2ms);而本文件前面的 leak
    // 用例会在同一个 worker 进程里留下内存压力(每个循环最多吃到 256MB,堆越满
    // 同样的 1MB 字符串分配越慢),同一场景就此涨到 32.4s。产品侧给 rebuild 的
    // 独立预算是 REBUILD_TIMEOUT_MS = 30000,断言预算理应高于它而不是等于它 ——
    // 这里守的是"deadline 过期后仍能重建成功",不是"重建要多快"。
  }, 60000);
});

describe("并发 OOM 自愈:SIGABRT 防线", () => {
  it("两条 leak 并发触顶 OOM,重建不再把 worker 一起带走", async () => {
    // 根因(2026-09-28 实测,修复前 5/5 必现):dispose() 是**同步**的,而 evalAsync
    // 的 promiseHandle 在其 finally(**异步**)里释放。两条 leak 并发触顶时,rebuild
    // 的同步 teardown 会撞上仍在途调用钉住的 GC 对象 → JS_FreeRuntime 断言
    // `list_empty(&rt->gc_obj_list)` → SIGABRT,宿主 try/catch 抓不住,直接杀死整个
    // vitest worker(修复前连全量回归的汇总行都拿不到)。
    // 修复:rebuild 的 dispose 之前 await settleHandlers(),给在途 finally 留出释放时间。
    const prev = process.env.SANDBOX_MEMORY_LIMIT;
    process.env.SANDBOX_MEMORY_LIMIT = String(4 * 1024 * 1024);
    let sb: SandboxedPlugin | null = null;
    try {
      const LEAK_CODE = `
        globalThis.__mfPlugin = {
          manifest: { id: "demo-leak4", name: "泄漏4", version: "1.0.0", type: "source", capabilities: ["search"], configSchema: [], permissions: [] },
          create(host) { const acc = []; return { async leak(config) { while (true) { acc.push("x".repeat(1024 * 1024)); } }, async ping(config) { return { ok: true }; } }; }
        };`;
      const { sandbox } = await loadSandboxedPlugin("demo-leak4", LEAK_CODE, makeEnv());
      sb = sandbox;
      const rtBefore = (sandbox as any).runtime;
      // 并发发起:两条 leak 同时在途,制造「一枚 OOM、另一枚仍holding promiseHandle」的窗口
      const errs = await Promise.all(
        [sandbox.invoke("leak", []), sandbox.invoke("leak", [])].map((p) =>
          p.then(() => null, (e: any) => e),
        ),
      );
      // 实测两条都以 SANDBOX_MEMORY 结算(另一条若以「沙箱重建中」结算也属正常,
      // 由上层重试;关键是都不得把 worker 一起带走)。
      expect(errs.length).toBe(2);
      expect(errs.every((e: any) => e && e.sandboxCode === "SANDBOX_MEMORY")).toBe(true);
      // 重建确实发生,且沙箱未半死:新 runtime 可正常响应。
      expect((sandbox as any).runtime).not.toBe(rtBefore);
      await expect(sandbox.invoke("ping", [])).resolves.toEqual({ ok: true });
    } finally {
      if (prev === undefined) delete process.env.SANDBOX_MEMORY_LIMIT;
      else process.env.SANDBOX_MEMORY_LIMIT = prev;
      try { sb?.dispose(); } catch { /* ignore */ }
    }
  }, 90000);
});

describe("manifest.limits 资源上限 + 同插件交互调用串行(2026-12-29)", () => {
  it("manifest.limits 按插件生效:未声明项回落默认硬上限", async () => {
    const CODE = `
      globalThis.__mfPlugin = {
        manifest: {
          id: "demo-limits", name: "Limits", version: "1.0.0", type: "source",
          capabilities: ["search"], configSchema: [], permissions: ["net"],
          limits: { memoryMb: 64, invokeTimeoutMs: 3000, maxDefers: 32, cpuIdleMs: 9000 },
        },
        create(host) { return { async search() { return "ok"; } }; }
      };`;
    const { sandbox } = await loadSandboxedPlugin("demo-limits", CODE, makeEnv());
    try {
      const limits = (sandbox as any).limits;
      expect(limits.memoryMb).toBe(64);
      expect(limits.invokeTimeoutMs).toBe(3000);
      expect(limits.maxDefers).toBe(32);
      expect(limits.cpuIdleMs).toBe(9000);
      expect(limits.stackKb).toBe(1024);
      expect(limits.longRunningCapMs).toBe(600000);
      expect((sandbox as any).timeoutForMethod("search")).toBe(3000);
      await expect(sandbox.invoke("search", [])).resolves.toBe("ok");
    } finally {
      try { sandbox.dispose(); } catch { /* ignore */ }
    }
  });

  it("同插件交互调用串行:两个并发 search 不同时在 host.http 里重叠", async () => {
    const CODE = `
      globalThis.__mfPlugin = {
        manifest: { id: "demo-serial", name: "Serial", version: "1.0.0", type: "source", capabilities: ["search"], configSchema: [], permissions: ["net"] },
        create(host) {
          return { async search(config, p) { const r = await host.http("https://demo/q?x=" + p.x, {}); return r.body; } };
        }
      };`;
    let active = 0;
    let maxActive = 0;
    const env = makeEnv({
      http: async () => {
        active++;
        if (active > maxActive) maxActive = active;
        await new Promise((r) => setTimeout(r, 25));
        active--;
        return { ok: true, status: 200, headers: { "content-type": "application/json" }, body: "{}" };
      },
    });
    const { impl } = await loadSandboxedPlugin("demo-serial", CODE, env);
    const rs = await Promise.all([impl.search({}, { x: 1 }), impl.search({}, { x: 2 }), impl.search({}, { x: 3 })]);
    expect(rs.length).toBe(3);
    expect(maxActive).toBe(1);
  });

  it("longRunning 方法不进交互串行队列:与交互调用可并行", async () => {
    const CODE = `
      globalThis.__mfPlugin = {
        manifest: { id: "demo-long-par", name: "LongPar", version: "1.0.0", type: "source", capabilities: ["search", "dailyPlaylist"], configSchema: [], permissions: ["net"], longRunning: { runDailyJob: 60000 }, longRunningInMain: ["runDailyJob"] },
        create(host) {
          return {
            async search(config, p) { const r = await host.http("https://demo/s" + p.x, {}); return r.body; },
            async runDailyJob() { const r = await host.http("https://demo/long", {}); return r.body; },
          };
        }
      };`;
    let active = 0;
    let maxActive = 0;
    const env = makeEnv({
      http: async () => {
        active++;
        if (active > maxActive) maxActive = active;
        await new Promise((r) => setTimeout(r, 40));
        active--;
        return { ok: true, status: 200, headers: { "content-type": "application/json" }, body: "{}" };
      },
    });
    const { impl } = await loadSandboxedPlugin("demo-long-par", CODE, env);
    await Promise.all([impl.search({}, { x: 1 }), impl.runDailyJob({})]);
    expect(maxActive).toBe(2);
  });
});

describe("插件日志环形缓冲 + 调用指标(item 4)", () => {
  it("invoke 成功/失败计数、错误记录与日志环形缓冲可读", async () => {
    const { getPluginMetrics, _resetPluginMetricsForTest, getSandboxLogs, _resetSandboxLogsForTest } = await import("../../src/plugins/sandbox.js");
    const id = "demo-obs-" + Math.random().toString(36).slice(2, 6);
    const CODE = `
      globalThis.__mfPlugin = {
        manifest: { id: "${id}", name: "Obs", version: "1.0.0", type: "source", capabilities: ["search"], configSchema: [], permissions: [] },
        create(host) {
          return { async search(config, p) { if (p.fail) throw new Error("boom"); return "ok"; } };
        }
      };`;
    _resetPluginMetricsForTest();
    _resetSandboxLogsForTest();
    const { sandbox } = await loadSandboxedPlugin(id, CODE, makeEnv());
    try {
      await expect(sandbox.invoke("search", [{}, {}])).resolves.toBe("ok");
      await expect(sandbox.invoke("search", [{}, {}])).resolves.toBe("ok");
      await expect(sandbox.invoke("search", [{}, { fail: true }])).rejects.toThrow(/boom/);
      const m = getPluginMetrics(id);
      expect(m.invocations).toBe(3);
      expect(m.errors).toBe(1);
      expect(m.lastMethod).toBe("search");
      expect(m.lastError).toContain("boom");
      expect(m.methods.search.invocations).toBe(3);
      expect(m.methods.search.errors).toBe(1);
      expect(m.avgMs).toBeGreaterThanOrEqual(0);
      // 失败路径会写 ERROR 日志 → 环形缓冲可读
      const logs = getSandboxLogs(id, 50);
      expect(logs.length).toBeGreaterThan(0);
      expect(logs.some((e) => e.level === "ERROR")).toBe(true);
    } finally {
      try { sandbox.dispose(); } catch { /* ignore */ }
      _resetPluginMetricsForTest();
      _resetSandboxLogsForTest();
    }
  });
});

describe("sandbox 模块自包含(worker 子进程原生 ESM 可直载)", () => {
  it("sandbox.ts 不得含相对值导入(限类型导入;子进程不映射 .js→.ts)", () => {
    const src = fs.readFileSync(new URL("../../src/plugins/sandbox.ts", import.meta.url), "utf8");
    const cleaned = src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      // 类型导入/导出会被类型剥离,不产生运行时依赖
      .replace(/^\s*(?:import|export)\s+type\b[\s\S]*?from\s*["'][^"']+["'];?/gm, "");
    const offenders = [
      ...cleaned.matchAll(/\bfrom\s+["'](\.\.?\/[^"']+)["']/g),
      ...cleaned.matchAll(/^\s*import\s+["'](\.\.?\/[^"']+)["']/gm),
    ].map((m) => m[1]);
    expect(offenders).toEqual([]);
  });
});
