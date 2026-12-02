// 2026-12-02 音流页「通知」全链路回归:
//   ① 地址规范化/HA 识别;② 报文契约;③ CRUD;④ 真实 HTTP 发送(成功/5xx/拒绝/超时);
//   ⑤ 测试连接;⑥ 设备 IP 解析;⑦ 监控状态机(首次/提醒上限/恢复/ping 抑制与中途关机);
//   ⑧ 发送失败 30s×5 重试与投递记录。
import "../plugins/_env.js";

import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pingState = vi.hoisted(() => ({ fail: false }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (
      _file: string,
      _args: readonly string[],
      _opts: unknown,
      cb: (err: Error | null, stdout: string, stderr: string) => void,
    ) => {
      cb(pingState.fail ? new Error("ping: unreachable") : null, "", "");
      return undefined as any;
    },
  };
});

import {
  buildNotifyPayload,
  createNotifyHook,
  deleteNotifyHook,
  dispatchNotifyEvent,
  getNotifyHook,
  isHomeAssistantWebhook,
  listNotifyDeliveries,
  listNotifyHooks,
  normalizeNotifyUrl,
  notifyMonitorTickOnce,
  pingHost,
  postNotifyJson,
  resetNotifyMonitorForTest,
  resolveNotifyDeviceIp,
  testNotifyHook,
  updateNotifyHook,
  type NotifyDevice,
} from "../../src/services/notifications.js";
import { bridgeAvailability } from "../../src/services/airplay/bridgeHealth.js";
import {
  addPersistedAirPlayDevice,
  getAirPlayDevices,
  removeAirPlayDevice,
} from "../../src/services/airplay/discovery.js";
import { setSetting } from "../../src/services/settings.js";
import { DEVICE_LAST_IP_SETTING_PREFIX, listAirPlayDevices } from "../../src/services/airplay/control.js";
import { registerNotifySources } from "../../src/services/notifySources.js";

// B1:生产由 index.ts 注入数据源;测试等价接线(设备列表 + 可用性快照)。
registerNotifySources({
  listDevices: listAirPlayDevices,
  availability: () => bridgeAvailability.all(),
});

interface TestServer {
  url: string;
  readonly count: number;
  close: () => Promise<void>;
}

const servers: TestServer[] = [];

async function startServer(opts: { status?: number; hang?: boolean } = {}): Promise<TestServer> {
  let count = 0;
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    count += 1;
    req.resume();
    req.on("end", () => {
      if (opts.hang) return;
      res.statusCode = opts.status ?? 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const srv: TestServer = {
    url: `http://127.0.0.1:${port}/api/webhook/test`,
    get count() {
      return count;
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  servers.push(srv);
  return srv;
}

async function waitUntil(pred: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 20_000; i++) {
    if (pred()) return;
    await new Promise<void>((r) => setImmediate(r));
  }
  throw new Error(`等待超时: ${label}`);
}

function addDev(id = "dev-1", host = "127.0.0.1"): void {
  addPersistedAirPlayDevice({
    id,
    name: "客厅音箱",
    host,
    port: 5000,
    supportsRsa: true,
    lastSeen: Date.now(),
    available: true,
  });
}

function markAvail(
  id: string,
  availability: "ok" | "unavailable",
  extra: Partial<{ unavailableSinceMs: number; recoveredAtMs: number; healthyForMs: number }> = {},
): void {
  bridgeAvailability.record(id, {
    availability,
    unavailableSinceMs: 0,
    recoveredAtMs: 0,
    healthyForMs: 0,
    consecutiveRebuildFailures: 0,
    ...extra,
  });
}

beforeEach(() => {
  resetNotifyMonitorForTest();
  bridgeAvailability.reset();
  for (const h of listNotifyHooks()) deleteNotifyHook(h.id);
  for (const d of getAirPlayDevices()) removeAirPlayDevice(d.id);
  pingState.fail = false;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterEach(async () => {
  resetNotifyMonitorForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (servers.length) await servers.pop()!.close();
  for (const h of listNotifyHooks()) deleteNotifyHook(h.id);
  for (const d of getAirPlayDevices()) removeAirPlayDevice(d.id);
});

describe("地址规范化与 HA 识别", () => {
  it("缺协议自动补 http://,保留 https", () => {
    expect(normalizeNotifyUrl("192.168.1.2:8123/api/webhook/x"))
      .toBe("http://192.168.1.2:8123/api/webhook/x");
    expect(normalizeNotifyUrl("https://ha.local/api/webhook/x"))
      .toBe("https://ha.local/api/webhook/x");
  });

  it("空地址 / 非 http(s) 拒绝", () => {
    expect(() => normalizeNotifyUrl("   ")).toThrow("不能为空");
    expect(() => normalizeNotifyUrl("ftp://x/y")).toThrow("只支持 http/https");
    expect(() => normalizeNotifyUrl("http://")).toThrow("格式无效");
  });

  it("识别 HA webhook 路径", () => {
    expect(isHomeAssistantWebhook("http://ha:8123/api/webhook/abc")).toBe(true);
    expect(isHomeAssistantWebhook("http://ha:8123/api/other")).toBe(false);
    expect(isHomeAssistantWebhook("not-a-url")).toBe(false);
  });
});

describe("报文契约", () => {
  const dev: NotifyDevice = { id: "d1", name: "客厅", host: "10.0.0.5", port: 5000, available: true };

  it("version/source/event/device/notification 字段固定", () => {
    const p = buildNotifyPayload({ id: "h1", name: "通知A" }, dev, "unavailable") as any;
    expect(p.version).toBe(1);
    expect(p.source).toBe("musicflow");
    expect(p.event).toBe("device_unavailable");
    expect(p.message).toBe("AirPlay 设备不可用:客厅");
    expect(p.device).toEqual({ id: "d1", name: "客厅", peerId: "airplay:d1", host: "10.0.0.5", port: 5000 });
    expect(p.notification).toEqual({ id: "h1", name: "通知A" });
    expect("test" in p).toBe(false);
  });

  it("恢复事件 + test 标记", () => {
    const p = buildNotifyPayload({ id: "h1", name: "通知A" }, dev, "recovered", true) as any;
    expect(p.event).toBe("device_recovered");
    expect(p.test).toBe(true);
    expect(p.message).toBe("AirPlay 设备已恢复:客厅");
  });
});

describe("CRUD", () => {
  it("创建/更新/删除,以及默认值与清洗", () => {
    const h = createNotifyHook("u1", {
      name: "   ",
      url: "192.168.1.9:8123/api/webhook/abc",
      headers: { "X-A": "1", "bad header": "x" },
      deviceIds: ["d1", "d1", 2 as unknown as string],
      repeatMax: -1,
      enabled: false,
      ignoreTls: 1,
    });
    expect(h.name).toBe("通知 1");
    expect(h.url).toBe("http://192.168.1.9:8123/api/webhook/abc");
    expect(h.headers).toEqual({ "X-A": "1" });
    expect(h.deviceIds).toEqual(["d1"]);
    expect(h.repeatMax).toBe(6);
    expect(h.enabled).toBe(false);
    expect(h.ignoreTls).toBe(true);

    const up = updateNotifyHook(h.id, { name: "改名", enabled: true, repeatMax: 1 })!;
    expect(up.name).toBe("改名");
    expect(up.enabled).toBe(true);
    expect(up.repeatMax).toBe(1);
    expect(up.url).toBe(h.url);

    expect(getNotifyHook(h.id)?.name).toBe("改名");
    expect(listNotifyHooks("u1").some((x) => x.id === h.id)).toBe(true);
    expect(deleteNotifyHook(h.id)).toBe(true);
    expect(getNotifyHook(h.id)).toBeUndefined();
  });

  it("非法地址创建失败", () => {
    expect(() => createNotifyHook("u1", { url: "ftp://x/y" })).toThrow("只支持 http/https");
  });
});

describe("postNotifyJson:真实 HTTP 发送", () => {
  it("2xx:返回完整请求与响应", async () => {
    const srv = await startServer({ status: 200 });
    const r = await postNotifyJson(srv.url, { "X-Token": "t" }, { hello: "world" }, false);
    expect(r.ok).toBe(true);
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.request.body)).toEqual({ hello: "world" });
    expect(r.request.method).toBe("POST");
    expect(r.request.headers["Content-Type"]).toBe("application/json");
    expect(r.request.headers["X-Token"]).toBe("t");
    expect(r.body).toContain("\"ok\":true");
    expect(r.errorCode).toBe("");
  });

  it("5xx:ok=false 且带 HTTP_500", async () => {
    const srv = await startServer({ status: 500 });
    const r = await postNotifyJson(srv.url, {}, {}, false);
    expect(r.ok).toBe(false);
    expect(r.statusCode).toBe(500);
    expect(r.errorCode).toBe("HTTP_500");
    expect(r.errorMessage).toContain("HTTP 500");
  });

  it("连接拒绝:ok=false 且 errorCode/errorMessage 有原因", async () => {
    const srv = await startServer({ status: 200 });
    await srv.close();
    servers.splice(servers.indexOf(srv), 1);
    const r = await postNotifyJson(srv.url, {}, {}, false);
    expect(r.ok).toBe(false);
    expect(r.statusCode).toBe(0);
    expect(`${r.errorCode} ${r.errorMessage}`).toMatch(/ECONNREFUSED|connect/i);
  });

  it("超时:destroy 请求并报「请求超时」", async () => {
    const srv = await startServer({ hang: true });
    const r = await postNotifyJson(srv.url, {}, {}, false, 150);
    expect(r.ok).toBe(false);
    expect(r.errorMessage).toContain("请求超时");
    expect(r.elapsedMs).toBeGreaterThanOrEqual(100);
  });
});

describe("测试连接 testNotifyHook", () => {
  it("构造 test:true 报文并回传 ping 结果", async () => {
    const srv = await startServer({ status: 200 });
    addDev("d-test", "127.0.0.1");
    const r = await testNotifyHook({
      url: srv.url,
      name: "测试通知",
      deviceId: "d-test",
      event: "unavailable",
    });
    expect((r.payload as any).test).toBe(true);
    expect((r.payload as any).device.id).toBe("d-test");
    expect(r.detected.normalizedUrl).toBe(srv.url);
    expect(r.devicePing).toEqual({ ip: "127.0.0.1", reachable: true });
    expect(r.result.ok).toBe(true);
    expect(srv.count).toBe(1);
  });

  it("ping 不通时 devicePing.reachable=false", async () => {
    const srv = await startServer({ status: 200 });
    addDev("d-test2", "127.0.0.1");
    pingState.fail = true;
    const r = await testNotifyHook({ url: srv.url, deviceId: "d-test2", event: "recovered" });
    expect(r.devicePing.reachable).toBe(false);
    expect((r.payload as any).event).toBe("device_recovered");
  });

  it("未选设备直接报错", async () => {
    await expect(testNotifyHook({ url: "http://127.0.0.1:1/x" })).rejects.toThrow("请选择要测试的设备");
  });
});

describe("设备 IP 解析(DHCP)", () => {
  it("优先 mDNS 最新地址,并回写连接时记录值", async () => {
    setSetting(DEVICE_LAST_IP_SETTING_PREFIX + "d-ip", "10.0.0.9");
    expect(resolveNotifyDeviceIp("d-ip")).toBe("10.0.0.9");
    addDev("d-ip", "10.0.0.10");
    expect(resolveNotifyDeviceIp("d-ip")).toBe("10.0.0.10");
    expect(resolveNotifyDeviceIp("d-ip")).toBe("10.0.0.10");
  });

  it("发现列表没有该设备 ⇒ 回落到记录值;两者都没有 ⇒ 空串", () => {
    expect(resolveNotifyDeviceIp("nope")).toBe("");
    setSetting(DEVICE_LAST_IP_SETTING_PREFIX + "recorded-only", "10.0.0.11");
    expect(resolveNotifyDeviceIp("recorded-only")).toBe("10.0.0.11");
  });
});

describe("pingHost", () => {
  it("空 IP 直接 false;命令成功 true;命令失败 false", async () => {
    expect(await pingHost("")).toBe(false);
    pingState.fail = false;
    expect(await pingHost("127.0.0.1")).toBe(true);
    pingState.fail = true;
    expect(await pingHost("127.0.0.1")).toBe(false);
  });
});

describe("监控状态机", () => {
  it("★ ping 不通 ⇒ 抑制不发送;恢复网络后补发,并走 10 分钟提醒 + 恢复通知", async () => {
    const srv = await startServer({ status: 200 });
    const hook = createNotifyHook("u1", { name: "客厅断电重启", url: srv.url, deviceIds: ["dev-1"], repeatMax: 6 });
    addDev("dev-1");
    const base = Date.now();
    let t = base;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => t);

    pingState.fail = true;
    markAvail("dev-1", "unavailable", { unavailableSinceMs: t });
    await notifyMonitorTickOnce();
    expect(srv.count).toBe(0);

    t = base + 61_000;
    await notifyMonitorTickOnce();
    expect(srv.count).toBe(0);

    pingState.fail = false;
    t = base + 122_000;
    await notifyMonitorTickOnce();
    await waitUntil(() => srv.count === 1, "首次补发");

    t = base + 122_000 + 10 * 60 * 1000;
    markAvail("dev-1", "unavailable", { unavailableSinceMs: base });
    await notifyMonitorTickOnce();
    await waitUntil(() => srv.count === 2, "10 分钟提醒");

    t += 1_000;
    markAvail("dev-1", "ok", { recoveredAtMs: t, healthyForMs: 60_000 });
    await notifyMonitorTickOnce();
    await waitUntil(() => listNotifyDeliveries(hook.id).length === 3, "恢复通知落库");

    const events = listNotifyDeliveries(hook.id).map((d) => d.event);
    expect(events).toEqual(["recovered", "unavailable", "unavailable"]);
    spy.mockRestore();
  });

  it("提醒次数上限:repeatMax=1 ⇒ 首次 + 1 次提醒后不再发", async () => {
    const srv = await startServer({ status: 200 });
    const hook = createNotifyHook("u1", { name: "限次", url: srv.url, deviceIds: ["dev-1"], repeatMax: 1 });
    addDev("dev-1");
    const base = Date.now();
    let t = base;
    vi.spyOn(Date, "now").mockImplementation(() => t);

    markAvail("dev-1", "unavailable", { unavailableSinceMs: t });
    await notifyMonitorTickOnce();
    await waitUntil(() => srv.count === 1, "首次");

    t = base + 10 * 60 * 1000;
    await notifyMonitorTickOnce();
    await waitUntil(() => listNotifyDeliveries(hook.id).length === 2, "第 1 次提醒");

    t = base + 20 * 60 * 1000;
    await notifyMonitorTickOnce();
    await new Promise<void>((r) => setImmediate(r));
    expect(srv.count).toBe(2);
    expect(listNotifyDeliveries(hook.id).length).toBe(2);
  });

  it("提醒前被关机(ping 不通)⇒ 停发并抑制;重新 ping 通后恢复通知链", async () => {
    const srv = await startServer({ status: 200 });
    createNotifyHook("u1", { name: "中途关机", url: srv.url, deviceIds: ["dev-1"], repeatMax: 6 });
    addDev("dev-1");
    const base = Date.now();
    let t = base;
    vi.spyOn(Date, "now").mockImplementation(() => t);

    markAvail("dev-1", "unavailable", { unavailableSinceMs: t });
    await notifyMonitorTickOnce();
    await waitUntil(() => srv.count === 1, "首次");

    pingState.fail = true;
    t = base + 10 * 60 * 1000;
    await notifyMonitorTickOnce();
    await new Promise<void>((r) => setImmediate(r));
    expect(srv.count).toBe(1);

    t = base + 10 * 60 * 1000 + 61_000;
    await notifyMonitorTickOnce();
    expect(srv.count).toBe(1);

    pingState.fail = false;
    t += 61_000;
    await notifyMonitorTickOnce();
    await waitUntil(() => srv.count === 2, "恢复网络后补发");
  });

  it("不监控未在播设备:没有 availability 行 ⇒ 不发送", async () => {
    const srv = await startServer({ status: 200 });
    createNotifyHook("u1", { name: "空闲", url: srv.url, deviceIds: ["dev-1"] });
    addDev("dev-1");
    await notifyMonitorTickOnce();
    await new Promise<void>((r) => setImmediate(r));
    expect(srv.count).toBe(0);
  });
});

describe("发送失败重试:30s,最多 5 次", () => {
  it("★ 500 连续失败 ⇒ 共尝试 5 次后停止,并留下 5 条失败投递记录", async () => {
    const srv = await startServer({ status: 500 });
    const hook = createNotifyHook("u1", { name: "重试", url: srv.url });
    const dev: NotifyDevice = { id: "dev-r", name: "重试设备", host: "127.0.0.1", port: 5000, available: true };

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    dispatchNotifyEvent(hook, dev, "unavailable");
    await waitUntil(() => srv.count === 1, "第 1 次");

    for (let attempt = 2; attempt <= 5; attempt++) {
      await vi.advanceTimersByTimeAsync(30_000);
      await waitUntil(() => srv.count === attempt, `第 ${attempt} 次`);
    }

    await vi.advanceTimersByTimeAsync(30_000);
    for (let i = 0; i < 50; i++) await new Promise<void>((r) => setImmediate(r));
    expect(srv.count).toBe(5);

    const rows = listNotifyDeliveries(hook.id);
    expect(rows.length).toBe(5);
    expect(rows.every((r) => r.ok === false && r.statusCode === 500)).toBe(true);
    vi.useRealTimers();
  });
});
