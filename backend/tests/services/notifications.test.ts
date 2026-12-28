// 2026-12-28「通知与监控」重写回归:
//   ① 地址规范化/HA 识别;② 监控报文契约(单对象/合并/测试);③ CRUD 与监控列;
//   ④ 真实 HTTP 发送(成功/5xx/拒绝/超时);⑤ 逐对象测试连接;⑥ 投递记录新列。
import "../plugins/_env.js";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildMonitorPayload,
  createNotifyHook,
  deleteNotifyHook,
  getNotifyHook,
  isHomeAssistantWebhook,
  listNotifyDeliveries,
  listNotifyHooks,
  normalizeNotifyUrl,
  postNotifyJson,
  updateNotifyHook,
  enqueueMonitorPayload,
  testMonitorTarget,
} from "../../src/services/notifications.js";
import {
  buildDeviceAlertPayload,
  buildSingleAlertPayload,
} from "../../src/services/monitor/healthMonitor.js";
import { PLATFORM_NAMES } from "../../src/services/monitor/checkers/platformCredential.js";

interface TestServer {
  url: string;
  bodies: any[];
  readonly count: number;
  close: () => Promise<void>;
}

const servers: TestServer[] = [];

async function startServer(opts: { status?: number; hang?: boolean } = {}): Promise<TestServer> {
  const bodies: any[] = [];
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      try { bodies.push(JSON.parse(raw)); } catch { /* ignore */ }
      if (opts.hang) return;
      res.statusCode = opts.status ?? 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const srv: TestServer = {
    url: `http://127.0.0.1:${port}/api/webhook/test`,
    bodies,
    get count() { return bodies.length; },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  servers.push(srv);
  return srv;
}

beforeEach(() => {
  for (const h of listNotifyHooks()) deleteNotifyHook(h.id);
});

afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

describe("地址规范化", () => {
  it("自动补协议并识别 HA webhook", () => {
    expect(normalizeNotifyUrl("192.168.10.249:8123/api/webhook/abc")).toBe("http://192.168.10.249:8123/api/webhook/abc");
    expect(isHomeAssistantWebhook("http://192.168.10.249:8123/api/webhook/abc")).toBe(true);
    expect(isHomeAssistantWebhook("http://127.0.0.1:8080/hook")).toBe(false);
    expect(() => normalizeNotifyUrl("")).toThrow();
    expect(() => normalizeNotifyUrl("ftp://host/x")).toThrow();
  });
});

describe("监控报文契约", () => {
  it("单对象 issue 报文含全部关键字段", () => {
    const p = buildMonitorPayload({ id: "h1", name: "HA 通知" }, "monitor_issue", "ma_device", "error", "GGMM MUSIC 掉线", {
      object: { id: "ma-device:upa5b26934", name: "GGMM MUSIC", status: "error", reason: "设备离线", scope: "device" },
      reason: "设备离线",
    });
    expect(p.version).toBe(1);
    expect(p.source).toBe("musicflow");
    expect(p.event).toBe("monitor_issue");
    expect(p.category).toBe("ma_device");
    expect(p.object?.id).toBe("ma-device:upa5b26934");
    expect(p.status).toBe("error");
    expect(p.message).toBe("GGMM MUSIC 掉线");
    expect(p.notification).toEqual({ id: "h1", name: "HA 通知" });
    expect(p.at).toBeTruthy();
  });

  it("多设备合并报文带 objects 与 scope", () => {
    const p = buildMonitorPayload({ id: "h1", name: "HA 通知" }, "monitor_issue", "ma_device", "error", "GGMM 掉线；MUZO 掉线", {
      scope: "all_devices",
      objects: [
        { id: "ma-device:a", name: "GGMM", status: "error" },
        { id: "ma-device:b", name: "MUZO", status: "error" },
      ],
    });
    expect(p.scope).toBe("all_devices");
    expect(p.objects).toHaveLength(2);
    expect(p.object).toBeUndefined();
  });

  it("测试报文 test=true 且脱敏", () => {
    const p = buildMonitorPayload({ id: "test", name: "测试通知" }, "monitor_test", "media_source", "error", "连接失败", {
      test: true,
      reason: "http://user:secret@192.168.10.240:18180/api?token=abc",
    });
    expect(p.test).toBe(true);
    expect(p.event).toBe("monitor_test");
    expect(p.reason).not.toContain("secret");
    expect(p.reason).not.toContain("abc");
  });
});

describe("通知 CRUD 与监控列", () => {
  it("monitorEnabled 默认 0,订阅目标仅校验格式", () => {
    const hook = createNotifyHook("u1", { name: "HA", url: "http://127.0.0.1:9999/hook" });
    expect(hook.monitorEnabled).toBe(false);
    expect(hook.monitorTargets).toEqual([]);
    const upd = updateNotifyHook(hook.id, {
      monitorEnabled: true,
      monitorTargets: ["ma-devices:all", "ma-device:missing-device", "source:go-music-dl", "invalid:1"],
    });
    expect(upd?.monitorEnabled).toBe(true);
    expect(upd?.monitorTargets).toEqual(["ma-devices:all", "ma-device:missing-device", "source:go-music-dl"]);
    expect(getNotifyHook(hook.id)?.monitorTargets).toHaveLength(3);
  });
});

describe("HTTP 发送与投递记录", () => {
  it("成功发送写入新列", async () => {
    const srv = await startServer();
    const hook = createNotifyHook("u1", { name: "HA", url: srv.url });
    const payload = buildMonitorPayload(hook, "monitor_issue", "source_plugin", "error", "音源插件 go-music-dl 异常", {
      object: { id: "source:go-music-dl", name: "go-music-dl", status: "error" },
      reason: "源不可达",
    });
    enqueueMonitorPayload(hook, payload);
    for (let i = 0; i < 200 && listNotifyDeliveries(hook.id).length < 1; i++) await new Promise<void>((r) => setImmediate(r));
    expect(srv.count).toBe(1);
    expect(srv.bodies[0].event).toBe("monitor_issue");
    const d = listNotifyDeliveries(hook.id, 20);
    expect(d[0].category).toBe("source_plugin");
    expect(d[0].objectId).toBe("source:go-music-dl");
    expect(d[0].objectName).toBe("go-music-dl");
    expect(d[0].ok).toBe(true);
  });

  it("postNotifyJson 处理 HTTP 错误", async () => {
    const srv = await startServer({ status: 503 });
    const r = await postNotifyJson(srv.url, {}, { event: "monitor_test" }, false);
    expect(r.ok).toBe(false);
    expect(r.statusCode).toBe(503);
  });
});


describe("逐对象测试连接两种传参", () => {
  it("hookId 传参复用已存地址,显式 url 传参独立发送", async () => {
    const srv = await startServer();
    const hook = createNotifyHook("u1", { name: "HA", url: srv.url });
    const byHook = await testMonitorTarget({ hookId: hook.id, targetId: "cookie:netease" });
    expect(byHook.ok).toBe(true);
    expect(byHook.detected?.normalizedUrl).toBe(srv.url);
    expect(byHook.payload?.event).toBe("monitor_test");
    expect(byHook.payload?.category).toBe("platform_credential");
    expect(byHook.payload?.notification.id).toBe(hook.id);
    const byUrl = await testMonitorTarget({ url: srv.url, name: "临时", targetId: "source:not-installed" });
    expect(byUrl.ok).toBe(true);
    expect(byUrl.payload?.notification.id).toBe("test");
    expect(byUrl.payload?.category).toBe("source_plugin");
    expect(byUrl.details?.[0].status).toBe("unconfigured");
    expect(srv.count).toBe(2);
  });
});

describe("模拟成功/失败信号", () => {
  it("五类对象的模拟报文与真实告警逐字一致,仅多 simulated 标记且不写投递记录", async () => {
    const srv = await startServer();
    const hook = createNotifyHook("u1", { name: "HA", url: srv.url });
    const cases: Array<{ targetId: string; name: string; category: any }> = [
      { targetId: "ma:backend", name: "MA 后端", category: "ma_backend" },
      { targetId: "cookie:netease", name: `${PLATFORM_NAMES.netease}凭据`, category: "platform_credential" },
      { targetId: "source:not-installed", name: "not-installed", category: "source_plugin" },
      { targetId: "media:missing", name: "missing", category: "media_source" },
      { targetId: "ma-device:missing-device", name: "missing-device", category: "ma_device" },
    ];
    for (const c of cases) {
      for (const mode of ["error", "ok"] as const) {
        const r = await testMonitorTarget({ hookId: hook.id, targetId: c.targetId, simulate: mode });
        const event = mode === "ok" ? "monitor_recovered" : "monitor_issue";
        const status = mode === "ok" ? "ok" : "error";
        const real = buildSingleAlertPayload(hook, {
          id: c.targetId, name: c.name, category: c.category, health: status, reason: "",
        }, event, { at: r.payload!.at });
        expect(r.ok, `${c.targetId}/${mode}`).toBe(true);
        expect(r.payload, `${c.targetId}/${mode}`).toEqual({ ...real, simulated: true });
        expect(r.payload?.simulated).toBe(true);
        expect(r.payload?.test).toBeUndefined();
        expect(r.payload?.reason).toBeUndefined();
        expect(r.details?.[0]).toEqual({ id: c.targetId, name: c.name, status, reason: "" });
      }
    }
    expect(srv.count).toBe(10);
    expect(listNotifyDeliveries(hook.id)).toHaveLength(0);
  });

  it("MA 未连接/设备不存在仍可模拟,全部设备走同一合并构造器且不执行真实探测", async () => {
    const srv = await startServer();
    const hook = createNotifyHook("u1", { name: "HA", url: srv.url });
    const r = await testMonitorTarget({ hookId: hook.id, targetId: "ma-device:missing-device", simulate: "error" });
    expect(r.ok).toBe(true);
    expect(r.payload?.event).toBe("monitor_issue");
    expect(r.payload?.message).toBe("missing-device 掉线");
    expect(r.payload?.object?.id).toBe("ma-device:missing-device");
    expect(r.payload?.object?.scope).toBe("device");
    const all = await testMonitorTarget({ hookId: hook.id, targetId: "ma-devices:all", simulate: "ok" });
    expect(all.ok).toBe(true);
    expect(all.payload).toEqual({
      ...buildSingleAlertPayload(hook, {
        id: "ma-devices:all", name: "全部 MA 设备", category: "ma_device", health: "ok", reason: "",
      }, "monitor_recovered", { simulated: true, at: all.payload!.at }),
    });
    expect(all.payload?.message).toBe("全部 MA 设备 恢复");
    expect(all.payload?.devices).toBeUndefined();
    expect(srv.count).toBe(2);
    expect(listNotifyDeliveries(hook.id)).toHaveLength(0);
  });

  it("多设备合并报文与真实多设备告警逐字一致", () => {
    const hook = { id: "h1", name: "HA" };
    const events = [
      { id: "ma-device:a", name: "GGMM", status: "error" as const, reason: "" },
      { id: "ma-device:b", name: "MUZO", status: "error" as const, reason: "" },
    ];
    const real = buildDeviceAlertPayload(hook, events, { at: "2026-12-28T00:00:00.000Z" });
    const sim = buildDeviceAlertPayload(hook, events, { simulated: true, at: "2026-12-28T00:00:00.000Z" });
    expect(sim).toEqual({ ...real, simulated: true });
    expect(sim.message).toBe("GGMM 掉线；MUZO 掉线");
    expect(sim.scope).toBe("all_devices");
    expect(sim.objects).toHaveLength(2);
    expect(sim.devices).toBeUndefined();
    expect(sim.reason).toBeUndefined();
  });

  it("非法模拟类型拒绝,HTTP 失败照常返回失败", async () => {
    const srv = await startServer({ status: 503 });
    await expect(testMonitorTarget({ url: srv.url, targetId: "ma:backend", simulate: "maybe" })).rejects.toThrow("模拟信号类型");
    const r = await testMonitorTarget({ url: srv.url, targetId: "ma:backend", simulate: "error" });
    expect(r.ok).toBe(false);
    expect(r.result?.statusCode).toBe(503);
    expect(r.payload?.simulated).toBe(true);
    expect(r.payload?.message).toBe("MA 后端断开");
  });
});
