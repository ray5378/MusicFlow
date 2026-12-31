import { describe, it, expect } from "vitest";
import { checkMaBackend } from "../../src/services/monitor/checkers/maBackend.js";
import { checkSourcePlugin } from "../../src/services/monitor/checkers/sourcePlugin.js";
import { checkMediaSource } from "../../src/services/monitor/checkers/mediaSource.js";
import { checkMaDevice } from "../../src/services/monitor/checkers/maDevice.js";
import { checkPlatformCredential } from "../../src/services/monitor/checkers/platformCredential.js";
import { checkHaosBackend } from "../../src/services/monitor/checkers/haos.js";
import { aggregatePhysicalDevices } from "../../src/services/monitor/deviceAggregation.js";
import type { MaDiscoveredDevice } from "../../src/services/ma/devices.js";
import type { PhysicalDevice } from "../../src/services/monitor/deviceAggregation.js";

const rec = (kind: any, deviceId: string, maPlayerId = "up-a"): MaDiscoveredDevice =>
  ({ kind, deviceId, name: "GGMM", available: true, maPlayerId, protocolId: "" });

describe("MA 后端检查器", () => {
  it("未配置返回 unconfigured,不计故障", async () => {
    const r = await checkMaBackend({ isConfigured: () => false });
    expect(r.health).toBe("unconfigured");
  });
  it("未连接返回 error", async () => {
    const r = await checkMaBackend({ isConfigured: () => true, isConnected: () => false });
    expect(r.health).toBe("error");
    expect(r.reason).toContain("断开");
  });
  it("同步超时返回 error", async () => {
    const r = await checkMaBackend({ isConfigured: () => true, isConnected: () => true, lastSyncTime: () => 1000, now: () => 300_000, maxSyncAgeMs: 120_000 });
    expect(r.health).toBe("error");
    expect(r.reason).toContain("同步超时");
  });
});

describe("MA 设备检查器", () => {
  it("设备消失按离线", async () => {
    const r = await checkMaDevice(null, "missing", "未知设备", { timeoutMs: 1000 });
    expect(r.health).toBe("error");
    expect(r.id).toBe("ma-device:missing");
  });
  it("IDLE / PAUSED 正常", async () => {
    const dev: PhysicalDevice = aggregatePhysicalDevices([rec("airplay", "AP1")])[0];
    for (const state of ["IDLE", "PAUSED"]) {
      const r = await checkMaDevice(dev, dev.id, dev.name, {
        timeoutMs: 1000,
        readStatus: async () => ({ state, position: 12 }),
      });
      expect(r.health).toBe("ok");
    }
  });
  it("BUFFERING 连续 2 次进度不推进算异常", async () => {
    const dev: PhysicalDevice = aggregatePhysicalDevices([rec("airplay", "AP1")])[0];
    const history = new Map();
    const reader = async () => ({ state: "BUFFERING", position: 10 });
    expect((await checkMaDevice(dev, dev.id, dev.name, { timeoutMs: 1000, readStatus: reader, bufferingHistory: history })).health).toBe("ok");
    expect((await checkMaDevice(dev, dev.id, dev.name, { timeoutMs: 1000, readStatus: reader, bufferingHistory: history })).health).toBe("error");
  });
  it("读面不可用返回 error", async () => {
    const dev: PhysicalDevice = aggregatePhysicalDevices([rec("sendspin", "spb_1")])[0];
    const r = await checkMaDevice(dev, dev.id, dev.name, {
      timeoutMs: 1000,
      readStatus: async () => ({ state: "IDLE", position: 0, unavailable: true }),
    });
    expect(r.health).toBe("error");
  });
});

describe("平台凭据检查器", () => {
  it("notice 存在为异常、消失为恢复", () => {
    expect(checkPlatformCredential("netease", ["netease"]).health).toBe("error");
    expect(checkPlatformCredential("netease", []).health).toBe("ok");
  });
});


describe("音源插件检查器(直连 pingPlugin,不走 60s 缓存)", () => {
  it("ok / 未知 / down / degraded / 抛错 / 超时", async () => {
    const ok = await checkSourcePlugin("gmdl", "go-music-dl", { health: async () => ({ status: "ok" }) }, 1000);
    expect(ok.health).toBe("ok");
    const unknown = await checkSourcePlugin("gmdl", "go-music-dl", { health: async () => ({ status: "weird" }) }, 1000);
    expect(unknown.health).toBe("ok");
    const down = await checkSourcePlugin("gmdl", "go-music-dl", { health: async () => ({ status: "down", message: "baseUrl 不可达" }) }, 1000);
    expect(down.health).toBe("error");
    expect(down.reason).toContain("baseUrl");
    const degraded = await checkSourcePlugin("gmdl", "go-music-dl", { health: async () => ({ status: "degraded", message: "响应慢" }) }, 1000);
    expect(degraded.health).toBe("error");
    const thrown = await checkSourcePlugin("gmdl", "go-music-dl", { health: async () => { throw new Error("boom"); } }, 1000);
    expect(thrown.health).toBe("error");
    const slow = await checkSourcePlugin("gmdl", "go-music-dl", { health: () => new Promise(() => {}) }, 30);
    expect(slow.health).toBe("unknown");
  });
});

describe("媒体源检查器", () => {
  it("本地路径成功与失败", async () => {
    const ok = await checkMediaSource({ id: "m1", name: "本地", type: "local", config: { path: "/tmp" } }, 1000);
    expect(ok.health).toBe("ok");
    const bad = await checkMediaSource({ id: "m2", name: "本地坏", type: "local", config: { path: "/definitely/not/here" } }, 1000);
    expect(bad.health).toBe("error");
    expect(bad.reason).toContain("/definitely/not/here");
  });
  it("WebDAV 快速拒连与未知类型返回 error", async () => {
    const dav = await checkMediaSource({ id: "m3", name: "DAV", type: "webdav", config: { url: "http://127.0.0.1:1/dav" } }, 1500);
    expect(dav.health).toBe("error");
    const unk = await checkMediaSource({ id: "m4", name: "未知", type: "weird", config: {} }, 1000);
    expect(unk.health).toBe("error");
  });
});

describe("MA 后端版本页容忍", () => {
  it("404 与超时均不判故障", async () => {
    const r404 = await checkMaBackend({
      isConfigured: () => true,
      isConnected: () => true,
      lastSyncTime: () => Date.now(),
      versionFetch: (async () => ({ ok: false, status: 404 })) as any,
    });
    expect(r404.health).toBe("ok");
    expect(r404.meta?.versionNote).toBe("未提供版本页");
    const rErr = await checkMaBackend({
      isConfigured: () => true,
      isConnected: () => true,
      lastSyncTime: () => Date.now(),
      versionFetch: (async () => { throw new Error("ECONNREFUSED"); }) as any,
    });
    expect(rErr.health).toBe("ok");
    const rSkip = await checkMaBackend({ isConfigured: () => true, isConnected: () => true, lastSyncTime: () => Date.now(), skipVersionProbe: true });
    expect(rSkip.health).toBe("ok");
  });
});

describe("MA 设备三协议读面", () => {
  it("AirPlay / DLNA / Sendspin 各自按注入读面判定", async () => {
    for (const kind of ["airplay", "dlna", "sendspin"]) {
      const dev: PhysicalDevice = aggregatePhysicalDevices([rec(kind as any, "D1")])[0];
      const seen: string[] = [];
      const r = await checkMaDevice(dev, dev.id, dev.name, {
        timeoutMs: 1000,
        readStatus: async (d) => { seen.push(d.kind); return { state: "PLAYING", position: 10 }; },
      });
      expect(seen).toEqual([kind]);
      expect(r.health).toBe("ok");
      const offline = await checkMaDevice(dev, dev.id, dev.name, {
        timeoutMs: 1000,
        readStatus: async () => ({ state: "IDLE", position: 0, unavailable: true }),
      });
      expect(offline.health).toBe("error");
    }
  });
});

describe("HAOS 检查器", () => {
  const haosCfg = (url: string, token = "tok", allowSelfSigned = false) => ({
    userId: "u1", url, token, allowSelfSigned,
  });
  const probeOk = async () => ({ ok: true, status: 200 });

  it("插件未启用返回 unconfigured", async () => {
    const r = await checkHaosBackend({ isEnabled: () => false });
    expect(r.health).toBe("unconfigured");
    expect(r.id).toBe("haos:backend");
    expect(r.category).toBe("haos_backend");
  });
  it("无已配置用户返回 unconfigured", async () => {
    const r = await checkHaosBackend({ isEnabled: () => true, listConfigs: () => [] });
    expect(r.health).toBe("unconfigured");
    expect(r.reason).toContain("未配置");
  });
  it("全部连接探测通过返回 ok", async () => {
    const r = await checkHaosBackend({
      isEnabled: () => true,
      listConfigs: () => [haosCfg("http://ha1:8123"), haosCfg("https://ha2:8123", "t2", true)],
      probe: probeOk,
    });
    expect(r.health).toBe("ok");
    expect(r.reason).toBe("");
  });
  it("任一连接失败返回 error,reason 只含主机名不含令牌", async () => {
    const r = await checkHaosBackend({
      isEnabled: () => true,
      listConfigs: () => [haosCfg("http://ha1:8123"), haosCfg("http://bad-host:8123")],
      probe: async (t) => (t.url.includes("bad-host") ? { ok: false, status: 0, error: "connect ECONNREFUSED" } : probeOk()),
    });
    expect(r.health).toBe("error");
    expect(r.reason).toContain("1/2");
    expect(r.reason).toContain("bad-host:8123");
    expect(r.reason).not.toContain("tok");
  });
  it("skipProbe 时全部视为正常(测试模式)", async () => {
    const r = await checkHaosBackend({
      isEnabled: () => true,
      listConfigs: () => [haosCfg("http://ha1:8123")],
      skipProbe: true,
    });
    expect(r.health).toBe("ok");
  });
});
