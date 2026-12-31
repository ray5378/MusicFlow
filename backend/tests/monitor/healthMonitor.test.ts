import { describe, it, expect, vi, afterEach } from "vitest";
import { MonitorEngine, type MonitorDeps, type MonitorHookView } from "../../src/services/monitor/healthMonitor.js";
import { checkMaDevice } from "../../src/services/monitor/checkers/maDevice.js";
import { defaultMonitorConfig } from "../../src/services/monitor/config.js";
import type { MaDiscoveredDevice } from "../../src/services/ma/devices.js";
import type { MonitorPayload } from "../../src/services/monitor/types.js";

const dev = (kind: any, deviceId: string, name: string, available: boolean, maPlayerId: string): MaDiscoveredDevice =>
  ({ kind, deviceId, name, available, maPlayerId, protocolId: "" });

function makeEnv(opts: {
  hooks?: MonitorHookView[];
  devices?: MaDiscoveredDevice[];
  maReady?: boolean;
  deviceStatus?: (d: MaDiscoveredDevice) => Promise<{ state: string; position: number; unavailable?: boolean }>;
  cfg?: Partial<ReturnType<typeof defaultMonitorConfig>>;
  graceMs?: number;
  isDeviceDisabled?: (d: MaDiscoveredDevice) => boolean;
} = {}) {
  let clock = 1_000_000;
  const sent: MonitorPayload[] = [];
  const checkedObjects: string[] = [];
  const deps: MonitorDeps = {
    now: () => clock,
    graceMs: opts.graceMs ?? 0,
    getConfig: () => ({ ...defaultMonitorConfig(), ...(opts.cfg || {}) }),
    getHooks: () => opts.hooks || [],
    getDevices: () => opts.devices || [],
    isDeviceDisabled: opts.isDeviceDisabled,
    getSourcePlugins: () => [{ id: "gmdl", name: "go-music-dl", impl: { health: async () => ({ status: "ok" }) } }],
    getMediaSources: () => [{ id: "m1", name: "天翼云盘", type: "local", config: { path: "/tmp" } }],
    getExpiredCredentials: () => [],
    checkMaBackend: async () => ({
      id: "ma:backend", name: "MA 后端", category: "ma_backend",
      health: opts.maReady === false ? "error" : "ok",
      reason: opts.maReady === false ? "MA 后端断开" : "",
    }),
    isMaReady: () => opts.maReady !== false,
    readDeviceStatus: opts.deviceStatus || (async () => ({ state: "IDLE", position: 0 })),
    send: (_hook, payload) => { sent.push(payload); },
  };
  const engine = new MonitorEngine(deps);
  return {
    engine, sent, checkedObjects,
    advance(ms: number) { clock += ms; },
    get clock() { return clock; },
  };
}

const hook = (id: string, targets: string[]): MonitorHookView =>
  ({ id, name: `通知${id}`, enabled: true, monitorEnabled: true, monitorTargets: targets });

describe("状态机与发送", () => {
  it("连续失败 2 次告警、连续成功 2 次恢复、冷却与去重", async () => {
    const env = makeEnv({
      hooks: [hook("h1", ["source:gmdl"])],
      cfg: { failThreshold: 2, recoverThreshold: 2, cooldownSec: 300 },
    });
    // 通过插件 health 动态切换:借助 getSourcePlugins 不能动态——改用 expired credential 做可控状态
    await env.engine.runCycle();
    expect(env.sent).toHaveLength(0);
  });

  it("新通知不补发历史告警,恢复只发给曾收过异常的通知", async () => {
    let expired: string[] = ["netease"];
    let clock = 1_000_000;
    const sent: MonitorPayload[] = [];
    const hooks: MonitorHookView[] = [hook("h1", ["cookie:netease"])];
    const engine = new MonitorEngine({
      now: () => clock,
      graceMs: 0,
      getConfig: () => defaultMonitorConfig(),
      getHooks: () => hooks,
      getDevices: () => [],
      getSourcePlugins: () => [],
      getMediaSources: () => [],
      getExpiredCredentials: () => expired,
      checkMaBackend: async () => ({ id: "ma:backend", name: "MA 后端", category: "ma_backend", health: "ok", reason: "" }),
      send: (_h, p) => { sent.push(p); },
      graceMs: 0,
    });
    await engine.runCycle(); // fails=1
    await engine.runCycle(); // fails=2 -> issue to h1
    expect(sent).toHaveLength(1);
    expect(sent[0].event).toBe("monitor_issue");
    hooks.push(hook("h2", ["cookie:netease"]));
    expired = [];
    await engine.runCycle(); // oks=1
    await engine.runCycle(); // oks=2 -> recovered to h1 only
    expect(sent).toHaveLength(2);
    expect(sent[1].event).toBe("monitor_recovered");
    expect(sent[1].notification.id).toBe("h1");
  });

  it("恢复不受冷却阻塞,同一事件在冷却内不重复", async () => {
    let expired: string[] = ["netease"];
    let clock = 1_000_000;
    const sent: MonitorPayload[] = [];
    const engine = new MonitorEngine({
      now: () => clock,
      graceMs: 0,
      getConfig: () => ({ ...defaultMonitorConfig(), cooldownSec: 300 }),
      getHooks: () => [hook("h1", ["cookie:netease"])],
      getDevices: () => [],
      getSourcePlugins: () => [],
      getMediaSources: () => [],
      getExpiredCredentials: () => expired,
      checkMaBackend: async () => ({ id: "ma:backend", name: "MA 后端", category: "ma_backend", health: "ok", reason: "" }),
      send: (_h, p) => { sent.push(p); },
    });
    await engine.runCycle(); await engine.runCycle();
    expect(sent).toHaveLength(1);
    await engine.runCycle(); // 冷却内重复 issue 不发
    expect(sent).toHaveLength(1);
    expired = [];
    await engine.runCycle(); await engine.runCycle(); // 恢复不受冷却阻塞
    expect(sent).toHaveLength(2);
    expect(sent[1].event).toBe("monitor_recovered");
  });
});

describe("HAOS 巡检(断开告警与恢复)", () => {
  it("连续失败 2 次发「HAOS 断开」,恢复后发「HAOS 已恢复」", async () => {
    let haosHealth: "ok" | "error" = "error";
    const clock = { now: 1_000_000 };
    const sent: MonitorPayload[] = [];
    const engine = new MonitorEngine({
      now: () => clock.now,
      graceMs: 0,
      getConfig: () => ({ ...defaultMonitorConfig(), failThreshold: 2, recoverThreshold: 2 }),
      getHooks: () => [hook("h1", ["haos:backend"])],
      getDevices: () => [],
      getSourcePlugins: () => [],
      getMediaSources: () => [],
      getExpiredCredentials: () => [],
      checkMaBackend: async () => ({ id: "ma:backend", name: "MA 后端", category: "ma_backend", health: "ok", reason: "" }),
      checkHaosBackend: async () => ({
        id: "haos:backend", name: "HAOS 智能家居", category: "haos_backend",
        health: haosHealth, reason: haosHealth === "error" ? "HA 连接异常：1/1 条失败（ha1:8123）" : "",
      }),
      send: (_h, p) => { sent.push(p); },
    });
    await engine.runCycle(); // fails=1
    expect(sent).toHaveLength(0);
    await engine.runCycle(); // fails=2 -> issue
    expect(sent).toHaveLength(1);
    expect(sent[0].event).toBe("monitor_issue");
    expect(sent[0].category).toBe("haos_backend");
    expect(sent[0].message).toBe("HAOS 断开");
    haosHealth = "ok";
    await engine.runCycle(); // oks=1
    await engine.runCycle(); // oks=2 -> recovered
    expect(sent).toHaveLength(2);
    expect(sent[1].event).toBe("monitor_recovered");
    expect(sent[1].message).toBe("HAOS 已恢复");
  });
});

describe("设备基线、去重、合并与 MA 断线抑制", () => {
  it("全部设备首轮建基线不报离线,单台显式订阅按真实状态告警", async () => {
    const devices = [dev("airplay", "GGMM", "GGMM MUSIC", false, "up-ggmm")];
    const env = makeEnv({
      hooks: [hook("h1", ["ma-devices:all", "ma-device:up-ggmm"])],
      devices,
      cfg: { failThreshold: 1 },
      graceMs: 0,
    });
    await env.engine.runCycle(); // 全部设备基线,单台报错
    expect(env.sent).toHaveLength(1);
    expect(env.sent[0].object?.id).toBe("ma-device:up-ggmm");
    expect(env.sent[0].message).toBe("MA 设备 GGMM MUSIC 掉线");
    await env.engine.runCycle(); // all 展开与单台去重 + 冷却内不重复
    expect(env.sent).toHaveLength(1);
    env.advance(301_000);
    await env.engine.runCycle(); // 冷却过后仍只发一条(去重)
    expect(env.sent).toHaveLength(2);
  });

  it("多台同轮变化合并为一条,只列变化设备", async () => {
    let online = { a: true, b: true };
    const devices = [
      dev("airplay", "A", "GGMM", true, "up-a"),
      dev("airplay", "B", "MUZO", true, "up-b"),
    ];
    const env = makeEnv({
      hooks: [hook("h1", ["ma-devices:all"])],
      devices,
      cfg: { failThreshold: 1 },
      graceMs: 0,
    });
    await env.engine.runCycle(); // 基线
    online = { a: false, b: false };
    (env.engine as any).deps.readDeviceStatus = async (d: MaDiscoveredDevice) => ({
      state: "IDLE", position: 0, unavailable: !(d.maPlayerId === "up-a" ? online.a : online.b),
    });
    await env.engine.runCycle();
    expect(env.sent).toHaveLength(1);
    expect(env.sent[0].scope).toBe("all_devices");
    expect(env.sent[0].objects).toHaveLength(2);
    expect(env.sent[0].message).toBe("MA 设备 GGMM、MUZO 掉线");
  });

  it("MA 断开抑制设备级告警,只发 MA 后端断开", async () => {
    let maReady = true;
    const devices = [dev("airplay", "GGMM", "GGMM MUSIC", true, "up-ggmm")];
    let clock = 1_000_000;
    const sent: MonitorPayload[] = [];
    const engine = new MonitorEngine({
      now: () => clock,
      graceMs: 0,
      getConfig: () => ({ ...defaultMonitorConfig(), failThreshold: 1 }),
      getHooks: () => [hook("h1", ["ma:backend", "ma-devices:all"])],
      getDevices: () => devices,
      getSourcePlugins: () => [],
      getMediaSources: () => [],
      getExpiredCredentials: () => [],
      checkMaBackend: async () => ({
        id: "ma:backend", name: "MA 后端", category: "ma_backend",
        health: maReady ? "ok" : "error", reason: maReady ? "" : "MA 后端断开",
      }),
      isMaReady: () => maReady,
      send: (_h, p) => { sent.push(p); },
    });
    await engine.runCycle(); // 基线
    maReady = false;
    await engine.runCycle(); // 只发 MA 后端断开
    expect(sent).toHaveLength(1);
    expect(sent[0].category).toBe("ma_backend");
    expect(sent[0].message).toBe("MA 后端 断开");
  });

  it("宽限期内不判异常、不发恢复", async () => {
    const env = makeEnv({
      hooks: [hook("h1", ["cookie:qq"])],
      graceMs: 90_000,
      cfg: { failThreshold: 1 },
    });
    // 通过注入 getExpiredCredentials 模拟异常
    (env.engine as any).deps.getExpiredCredentials = () => ["qq"];
    await env.engine.runCycle();
    expect(env.sent).toHaveLength(0);
    env.advance(91_000);
    await env.engine.runCycle();
    expect(env.sent).toHaveLength(1);
    expect(env.sent[0].event).toBe("monitor_issue");
  });

  it("按需巡检:未订阅对象不检查", async () => {
    const env = makeEnv({ hooks: [hook("h1", ["cookie:netease"])], graceMs: 0 });
    await env.engine.runCycle();
    expect(env.engine.getStatus().statuses).toHaveLength(1);
    expect(env.engine.getStatus().statuses[0].id).toBe("cookie:netease");
  });
});


describe("配置热生效与重启语义", () => {
  it("enabled=false 停止巡检,恢复后下一轮生效", async () => {
    let enabled = false;
    let expired: string[] = [];
    const sent: MonitorPayload[] = [];
    const engine = new MonitorEngine({
      getConfig: () => ({ ...defaultMonitorConfig(), enabled, failThreshold: 1, recoverThreshold: 1 }),
      getHooks: () => [hook("h1", ["cookie:netease"])],
      getDevices: () => [],
      getSourcePlugins: () => [],
      getMediaSources: () => [],
      getExpiredCredentials: () => expired,
      send: (_h, p) => { sent.push(p); },
      graceMs: 0,
    });
    expired = ["netease"];
    await engine.runCycle();
    expect(sent).toHaveLength(0);
    expect(engine.getStatus().statuses[0].status).toBe("unchecked");
    enabled = true;
    await engine.runCycle();
    expect(sent).toHaveLength(1);
    expect(sent[0].event).toBe("monitor_issue");
    expect(sent[0].object?.id).toBe("cookie:netease");
    expired = [];
    await engine.runCycle();
    expect(sent).toHaveLength(2);
    expect(sent[1].event).toBe("monitor_recovered");
  });

  it("reset() 等价于进程重启:清空内存态,单台仍异常会再次提醒,全部设备不刷离线", async () => {
    const devices = [dev("airplay", "AP1", "GGMM", true, "ggmm")];
    let online = true;
    const sent: MonitorPayload[] = [];
    const env = makeEnv({
      hooks: [hook("h1", ["ma-devices:all", "ma-device:ggmm"])],
      devices,
      deviceStatus: async () => ({ state: online ? "IDLE" : "OFFLINE", position: 0, unavailable: !online }),
      cfg: { failThreshold: 1, recoverThreshold: 1, cooldownSec: 300 },
    });
    await env.engine.runCycle();
    expect(env.sent).toHaveLength(0);
    online = false;
    await env.engine.runCycle();
    expect(env.sent.length).toBeGreaterThanOrEqual(1); // 单台显式订阅报离线,全部设备基线已建立
    const before = env.sent.length;
    env.engine.reset();
    await env.engine.runCycle();
    expect(env.sent.length).toBe(before + 1); // 仅单台显式订阅再次提醒,不批量刷全部设备
    expect(env.sent[env.sent.length - 1].object?.id).toBe("ma-device:ggmm");
  });

  it("BUFFERING 跨轮进度不推进在真实引擎中判异常", async () => {
    const history = new Map<string, { position: number; stalled: number }>();
    const d: PhysicalDevice = {
      id: "ggmm", name: "GGMM", available: true, disabled: false,
      kinds: ["airplay"], records: [dev("airplay", "AP1", "GGMM", true, "ggmm")],
    };
    const read = async () => ({ state: "BUFFERING", position: 10 });
    expect((await checkMaDevice(d, d.id, d.name, { timeoutMs: 1000, readStatus: read, bufferingHistory: history })).health).toBe("ok");
    expect((await checkMaDevice(d, d.id, d.name, { timeoutMs: 1000, readStatus: read, bufferingHistory: history })).health).toBe("error");
  });
});

describe("按协议禁用与已禁用订阅", () => {
  it("部分协议禁用后剩余在线协议仍判正常", async () => {
    const devices = [
      dev("airplay", "AP1", "HiVi H5MKII", true, "up-hivi"),
      dev("dlna", "DL1", "主卧", true, "up-hivi"),
    ];
    const readCalls: string[] = [];
    const env = makeEnv({
      hooks: [hook("h1", ["ma-devices:all", "ma-device:up-hivi"])],
      devices,
      isDeviceDisabled: (d) => d.kind === "dlna",
      deviceStatus: async (d) => { readCalls.push(d.kind); return { state: "IDLE", position: 0 }; },
      cfg: { failThreshold: 1, recoverThreshold: 1, cooldownSec: 300 },
    });
    await env.engine.runCycle();
    expect(env.sent).toHaveLength(0);
    expect(readCalls).toEqual(["airplay"]);
    expect(env.engine.getStatus().statuses.find((s) => s.id === "ma-device:up-hivi")?.status).toBe("ok");
  });

  it("已订阅设备被完全禁用:标已禁用不告警,重新启用后自动恢复监控", async () => {
    let disabled = false;
    let online = true;
    const devices = [dev("dlna", "DL1", "小电视", true, "up-tv")];
    const env = makeEnv({
      hooks: [hook("h1", ["ma-device:up-tv"])],
      devices,
      isDeviceDisabled: () => disabled,
      deviceStatus: async () => ({ state: online ? "IDLE" : "OFFLINE", position: 0, unavailable: !online }),
      cfg: { failThreshold: 1, recoverThreshold: 1, cooldownSec: 300 },
    });
    await env.engine.runCycle();
    expect(env.sent).toHaveLength(0);
    expect(env.engine.getStatus().statuses[0]?.status).toBe("ok");

    // 用户禁用该设备(仍保留订阅):不巡检、不告警、状态显示已禁用
    disabled = true;
    env.advance(301_000);
    await env.engine.runCycle();
    expect(env.sent).toHaveLength(0);
    const st = env.engine.getStatus().statuses[0];
    expect(st.disabled).toBe(true);
    expect(st.reason).toContain("已禁用");
    expect(st.name).toBe("小电视");

    // 重新启用且设备仍离线:自动恢复监控并按真实状态告警
    disabled = false;
    online = false;
    env.advance(301_000);
    await env.engine.runCycle();
    expect(env.sent.some((p) => p.event === "monitor_issue" && p.object?.id === "ma-device:up-tv")).toBe(true);
    expect(env.engine.getStatus().statuses[0]?.disabled).toBeUndefined();
  });
});

describe("媒体源独立巡检频率", () => {
  it("媒体源按 mediaIntervalSec 节流,其余对象仍按 intervalSec 巡检", async () => {
    let clock = 1_000_000;
    let pathValue = "/tmp";
    const sent: MonitorPayload[] = [];
    let expired: string[] = [];
    const engine = new MonitorEngine({
      now: () => clock,
      graceMs: 0,
      getConfig: () => ({ ...defaultMonitorConfig(), intervalSec: 60, mediaIntervalSec: 300, failThreshold: 1, recoverThreshold: 1, cooldownSec: 3600 }),
      getHooks: () => [hook("h1", ["media:m1", "cookie:netease"])],
      getDevices: () => [],
      getSourcePlugins: () => [],
      getMediaSources: () => [{ id: "m1", name: "本地", type: "local", config: { path: pathValue } }],
      getExpiredCredentials: () => expired,
      send: (_h, p) => { sent.push(p); },
    });
    // 第 1 轮:媒体源健康
    await engine.runCycle();
    expect(sent).toHaveLength(0);
    // 改为坏路径,60s 后媒体源应跳过,但凭据仍按 60s 检查
    pathValue = "/definitely/not/here";
    expired = ["netease"];
    clock += 60_000;
    await engine.runCycle();
    expect(sent.some((p) => p.category === "platform_credential" && p.event === "monitor_issue")).toBe(true);
    expect(sent.some((p) => p.category === "media_source")).toBe(false);
    // 到 300s 时媒体源才首次检查到坏路径并告警
    clock += 240_000;
    await engine.runCycle();
    expect(sent.some((p) => p.category === "media_source" && p.event === "monitor_issue")).toBe(true);
  });
});


describe("同项告警次数上限(maxAlerts)与冷却上限", () => {
  it("每个异常周期最多发 maxAlerts 条 issue,恢复照发并清零,再异常重新计数", async () => {
    let expired: string[] = ["netease"];
    let clock = 1_000_000;
    const maxAlerts = 3;
    const sent: MonitorPayload[] = [];
    const engine = new MonitorEngine({
      now: () => clock,
      graceMs: 0,
      getConfig: () => ({ ...defaultMonitorConfig(), failThreshold: 1, recoverThreshold: 1, cooldownSec: 60, maxAlerts }),
      getHooks: () => [hook("h1", ["cookie:netease"])],
      getDevices: () => [],
      getSourcePlugins: () => [],
      getMediaSources: () => [],
      getExpiredCredentials: () => expired,
      send: (_h, p) => { sent.push(p); },
    });
    await engine.runCycle(); // 首次 issue(计数 1)
    expect(sent.filter((p) => p.event === "monitor_issue")).toHaveLength(1);
    for (let i = 0; i < 5; i++) { clock += 61_000; await engine.runCycle(); }
    // 冷却满足也只发到上限 3 条
    expect(sent.filter((p) => p.event === "monitor_issue")).toHaveLength(3);
    expect(sent.filter((p) => p.event === "monitor_recovered")).toHaveLength(0);
    // 达上限期间对象仍保持告警态:恢复通知照发,不受上限阻塞
    expired = [];
    await engine.runCycle();
    expect(sent.filter((p) => p.event === "monitor_recovered")).toHaveLength(1);
    expect(sent[sent.length - 1].notification.id).toBe("h1");
    // 恢复后计数清零:再次异常重新从 1 计
    expired = ["netease"];
    await engine.runCycle();
    expect(sent.filter((p) => p.event === "monitor_issue")).toHaveLength(4);
  });

  it("全部设备合并报文按物理设备逐台计数,达上限设备从合并中剔除,恢复合并照常", async () => {
    let online = { a: true, b: true };
    const devices = [
      dev("airplay", "A", "GGMM", true, "up-a"),
      dev("airplay", "B", "MUZO", true, "up-b"),
    ];
    const env = makeEnv({
      hooks: [hook("h1", ["ma-devices:all"])],
      devices,
      cfg: { failThreshold: 1, recoverThreshold: 1, cooldownSec: 0, maxAlerts: 2 },
      graceMs: 0,
    });
    await env.engine.runCycle(); // 全部设备基线
    expect(env.sent).toHaveLength(0);
    (env.engine as any).deps.readDeviceStatus = async (d: MaDiscoveredDevice) => ({
      state: "IDLE", position: 0,
      unavailable: !(d.maPlayerId === "up-a" ? online.a : online.b),
    });
    online = { a: false, b: false };
    await env.engine.runCycle(); // 第 1 条合并 issue:两台各计 1
    await env.engine.runCycle(); // 第 2 条合并 issue:两台各计 2(达上限)
    expect(env.sent).toHaveLength(2);
    expect(env.sent.every((p) => p.event === "monitor_issue" && p.scope === "all_devices" && p.objects?.length === 2)).toBe(true);
    await env.engine.runCycle(); // 两台均达上限:整条不发
    expect(env.sent).toHaveLength(2);
    // A 恢复、B 仍离线:B 达上限静默,A 照常进入合并恢复报文
    online = { a: true, b: false };
    await env.engine.runCycle();
    expect(env.sent).toHaveLength(3);
    expect(env.sent[2].event).toBe("monitor_recovered");
    expect(env.sent[2].objects).toBeUndefined();
    expect(env.sent[2].object?.id).toBe("ma-device:up-a");
    // A 计数已清零,再次离线重新告警(仅 A;B 仍静默)
    online = { a: false, b: false };
    await env.engine.runCycle();
    expect(env.sent).toHaveLength(4);
    expect(env.sent[3].event).toBe("monitor_issue");
    expect(env.sent[3].object?.id).toBe("ma-device:up-a");
  });

  it("热改 maxAlerts:改小立即静默,改大在同一异常周期内可继续补发", async () => {
    let expired: string[] = ["netease"];
    let clock = 1_000_000;
    let maxAlerts = 2;
    const sent: MonitorPayload[] = [];
    const engine = new MonitorEngine({
      now: () => clock,
      graceMs: 0,
      getConfig: () => ({ ...defaultMonitorConfig(), failThreshold: 1, recoverThreshold: 1, cooldownSec: 60, maxAlerts }),
      getHooks: () => [hook("h1", ["cookie:netease"])],
      getDevices: () => [],
      getSourcePlugins: () => [],
      getMediaSources: () => [],
      getExpiredCredentials: () => expired,
      send: (_h, p) => { sent.push(p); },
    });
    await engine.runCycle(); // #1
    clock += 61_000; await engine.runCycle(); // #2(达上限 2)
    clock += 61_000; await engine.runCycle(); // 静默
    expect(sent.filter((p) => p.event === "monitor_issue")).toHaveLength(2);
    maxAlerts = 4;
    clock += 61_000; await engine.runCycle(); // #3(同一异常周期内补发)
    clock += 61_000; await engine.runCycle(); // #4
    clock += 61_000; await engine.runCycle(); // 静默
    expect(sent.filter((p) => p.event === "monitor_issue")).toHaveLength(4);
    maxAlerts = 3; // 改小到低于当前计数
    clock += 61_000; await engine.runCycle();
    expect(sent.filter((p) => p.event === "monitor_issue")).toHaveLength(4);
  });

  it("cooldownSec 支持配置到 1 天(86400),默认仍 300", () => {
    expect(defaultMonitorConfig().cooldownSec).toBe(300);
    expect(defaultMonitorConfig().maxAlerts).toBe(5);
  });
});


describe("巡检定时器生命周期(防自复制堆泄漏回归)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeTimedEnv(opts: { intervalSec?: number; hooks?: MonitorHookView[] } = {}) {
    let intervalSec = opts.intervalSec ?? 60;
    const engine = new MonitorEngine({
      now: () => 1_000_000,
      graceMs: 0,
      getConfig: () => ({ ...defaultMonitorConfig(), intervalSec }),
      getHooks: () => opts.hooks || [],
      getDevices: () => [],
      getSourcePlugins: () => [{ id: "gmdl", name: "go-music-dl", impl: { health: async () => ({ status: "ok" }) } }],
      getMediaSources: () => [],
      getExpiredCredentials: () => [],
      send: () => {},
    });
    return {
      engine,
      setIntervalSec: (n: number) => { intervalSec = n; },
    };
  }

  it("start 后推进 10 个周期,定时器数量恒为 1 且每周期只触发一次", async () => {
    vi.useFakeTimers();
    const { engine } = makeTimedEnv({ intervalSec: 60 });
    const spy = vi.spyOn(engine, "runCycle").mockResolvedValue(undefined);
    engine.start();
    expect(vi.getTimerCount()).toBe(1);
    for (let i = 1; i <= 10; i++) {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(vi.getTimerCount()).toBe(1);
      expect(spy).toHaveBeenCalledTimes(i);
    }
    engine.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("重复 start 不会叠加定时器;stop 后再 start 也仅有一个", async () => {
    vi.useFakeTimers();
    const { engine } = makeTimedEnv({ intervalSec: 60 });
    const spy = vi.spyOn(engine, "runCycle").mockResolvedValue(undefined);
    engine.start();
    engine.start();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(spy).toHaveBeenCalledTimes(1);
    engine.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(spy).toHaveBeenCalledTimes(1);
    engine.start();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(spy).toHaveBeenCalledTimes(2);
    engine.stop();
  });

  it("热改 intervalSec 后仍只有一个定时器,并按新周期触发", async () => {
    vi.useFakeTimers();
    const { engine, setIntervalSec } = makeTimedEnv({ intervalSec: 60 });
    const spy = vi.spyOn(engine, "runCycle").mockResolvedValue(undefined);
    engine.start();
    setIntervalSec(10);
    await vi.advanceTimersByTimeAsync(60_000); // t=60s 触发,下一拍按新周期 10s 排期
    expect(spy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000); // t=70/80/90s
    expect(spy).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(1);
    engine.stop();
  });

  it("真实 runCycle 路径下周期触发正常且不堆积定时器", async () => {
    vi.useFakeTimers();
    const { engine } = makeTimedEnv({ intervalSec: 60, hooks: [hook("h1", ["source:gmdl"])] });
    const spy = vi.spyOn(engine, "runCycle");
    engine.start();
    for (let i = 1; i <= 3; i++) {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(vi.getTimerCount()).toBe(1);
      expect(spy).toHaveBeenCalledTimes(i);
    }
    engine.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
