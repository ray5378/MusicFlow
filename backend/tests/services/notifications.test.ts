// 2026-12-28「通知与监控」重写回归:
//   ① 地址规范化/HA 识别;② 监控报文契约(单对象/合并/测试);③ CRUD 与监控列;
//   ④ 真实 HTTP 发送(成功/5xx/拒绝/超时);⑤ 逐对象测试连接;⑥ 投递记录新列。
import "../plugins/_env.js";
import http from "node:http";
import Database from "better-sqlite3";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildMonitorPayload,
  createNotifyHook,
  deleteNotifyHook,
  detectNotifyType,
  formatNotifyMessage,
  getNotifyHook,
  isHomeAssistantWebhook,
  isWecomBotUrl,
  listNotifyDeliveries,
  listNotifyHooks,
  normalizeNotifyUrl,
  normalizeNotifyUrls,
  postNotifyText,
  postWecomBotText,
  sanitizeNotifyType,
  sendToHook,
  updateNotifyHook,
  enqueueMonitorPayload,
  testMonitorTarget,
} from "../../src/services/notifications.js";
import { sqlite } from "../../src/db/index.js";
import { ensureNotifyMonitorColumns } from "../../src/db/notifyMonitorColumns.js";
import {
  buildDeviceAlertPayload,
  buildSingleAlertPayload,
} from "../../src/services/monitor/healthMonitor.js";
import { PLATFORM_NAMES } from "../../src/services/monitor/checkers/platformCredential.js";

interface TestServer {
  url: string;
  bodies: string[];
  contentTypes: string[];
  readonly count: number;
  close: () => Promise<void>;
}

const servers: TestServer[] = [];
const PREFIX = "MusicFlow通知：";

async function startServer(opts: { status?: number; hang?: boolean; responseBody?: string } = {}): Promise<TestServer> {
  const bodies: string[] = [];
  const contentTypes: string[] = [];
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      contentTypes.push(String(req.headers["content-type"] || ""));
      if (opts.hang) return;
      res.statusCode = opts.status ?? 200;
      res.setHeader("content-type", "application/json");
      res.end(opts.responseBody ?? JSON.stringify({ ok: true }));
    });
  });
  server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const srv: TestServer = {
    url: `http://127.0.0.1:${port}/api/webhook/test`,
    bodies,
    contentTypes,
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
    expect(normalizeNotifyUrls(["192.168.10.1:8123/hook", " ", "http://192.168.10.1:8123/hook", "https://b.test/h"])).toEqual([
      "http://192.168.10.1:8123/hook",
      "https://b.test/h",
    ]);
    expect(() => normalizeNotifyUrls([])).toThrow("至少填写一个通知地址");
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
  it("monitorEnabled 默认 0,订阅目标仅校验格式;多地址 url/urls 同步", () => {
    const hook = createNotifyHook("u1", { name: "HA", url: "http://127.0.0.1:9999/hook" });
    expect(hook.monitorEnabled).toBe(false);
    expect(hook.monitorTargets).toEqual([]);
    expect(hook.urls).toEqual(["http://127.0.0.1:9999/hook"]);
    const multi = updateNotifyHook(hook.id, { urls: ["http://127.0.0.1:9999/a", "http://127.0.0.1:9999/b", ""] });
    expect(multi?.urls).toEqual(["http://127.0.0.1:9999/a", "http://127.0.0.1:9999/b"]);
    expect(multi?.url).toBe("http://127.0.0.1:9999/a");
    expect(getNotifyHook(hook.id)?.urls).toHaveLength(2);
    // 兼容旧 url 入参：单地址更新仍生效
    const legacy = updateNotifyHook(hook.id, { url: "http://127.0.0.1:9999/legacy" });
    expect(legacy?.urls).toEqual(["http://127.0.0.1:9999/legacy"]);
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
  it("纯文本单行短句发送并写入投递新列", async () => {
    const srv = await startServer();
    const hook = createNotifyHook("u1", { name: "HA", url: srv.url });
    const payload = buildMonitorPayload(hook, "monitor_issue", "source_plugin", "error", "音源插件 go-music-dl 异常", {
      object: { id: "source:go-music-dl", name: "go-music-dl", status: "error" },
      reason: "源不可达",
    });
    enqueueMonitorPayload(hook, payload);
    for (let i = 0; i < 200 && listNotifyDeliveries(hook.id).length < 1; i++) await new Promise<void>((r) => setImmediate(r));
    expect(srv.count).toBe(1);
    expect(srv.bodies[0]).toBe(PREFIX + "音源插件 go-music-dl 异常");
    expect(srv.contentTypes[0]).toContain("text/plain");
    const d = listNotifyDeliveries(hook.id, 20);
    expect(d[0].category).toBe("source_plugin");
    expect(d[0].objectId).toBe("source:go-music-dl");
    expect(d[0].objectName).toBe("go-music-dl");
    expect(d[0].url).toBe(srv.url);
    expect(d[0].ok).toBe(true);
  });

  it("多地址逐地址独立发送与记录,单地址失败不影响其它地址", async () => {
    const okSrv = await startServer();
    const badSrv = await startServer({ status: 503 });
    const hook = createNotifyHook("u1", { name: "HA", urls: [badSrv.url, okSrv.url] });
    const payload = buildMonitorPayload(hook, "monitor_issue", "media_source", "error", "媒体源 天翼云盘 连接失败", {
      object: { id: "media:m1", name: "天翼云盘", status: "error" },
    });
    enqueueMonitorPayload(hook, payload);
    for (let i = 0; i < 400 && listNotifyDeliveries(hook.id).length < 2; i++) await new Promise<void>((r) => setImmediate(r));
    expect(badSrv.count).toBe(1);
    expect(okSrv.count).toBe(1);
    expect(okSrv.bodies[0]).toBe(PREFIX + "媒体源 天翼云盘 连接失败");
    expect(badSrv.bodies[0]).toBe(PREFIX + "媒体源 天翼云盘 连接失败");
    const ds = listNotifyDeliveries(hook.id, 20);
    expect(ds).toHaveLength(2);
    const okDelivery = ds.find((d) => d.url === okSrv.url);
    const badDelivery = ds.find((d) => d.url === badSrv.url);
    expect(okDelivery?.ok).toBe(true);
    expect(badDelivery?.ok).toBe(false);
    expect(badDelivery?.statusCode).toBe(503);
  });

  it("postNotifyText 处理 HTTP 错误", async () => {
    const srv = await startServer({ status: 503 });
    const r = await postNotifyText(srv.url, {}, "测试通知", false);
    expect(r.ok).toBe(false);
    expect(r.statusCode).toBe(503);
    expect(r.request.headers["Content-Type"]).toContain("text/plain");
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
    expect(byUrl.payload?.message).toBe("音源插件 not-installed 测试");
    expect(byUrl.details?.[0].status).toBe("unconfigured");
    expect(srv.count).toBe(2);
  });

  it("测试/模拟发往通知全部地址并逐地址返回结果", async () => {
    const a = await startServer();
    const b = await startServer({ status: 500 });
    const hook = createNotifyHook("u1", { name: "HA", urls: [a.url, b.url] });
    const r = await testMonitorTarget({ hookId: hook.id, targetId: "ma:backend" });
    expect(r.ok).toBe(false);
    expect(r.results).toHaveLength(2);
    expect(r.results?.[0].ok).toBe(true);
    expect(r.results?.[1].ok).toBe(false);
    expect(r.results?.[1].statusCode).toBe(500);
    expect(a.bodies[0]).toBe(PREFIX + "MA 后端 测试");
    expect(b.bodies[0]).toBe(PREFIX + "MA 后端 测试");
    expect(a.count).toBe(1);
    expect(b.count).toBe(1);
    const sim = await testMonitorTarget({ hookId: hook.id, targetId: "ma:backend", simulate: "error" });
    expect(sim.results).toHaveLength(2);
    expect(sim.payload?.message).toBe("MA 后端 断开");
    expect(a.bodies[1]).toBe(PREFIX + "MA 后端 断开");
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
    expect(r.payload?.message).toBe("MA 设备 missing-device 掉线");
    expect(r.payload?.object?.id).toBe("ma-device:missing-device");
    expect(r.payload?.object?.scope).toBe("device");
    const all = await testMonitorTarget({ hookId: hook.id, targetId: "ma-devices:all", simulate: "ok" });
    expect(all.ok).toBe(true);
    expect(all.payload).toEqual({
      ...buildSingleAlertPayload(hook, {
        id: "ma-devices:all", name: "全部 MA 设备", category: "ma_device", health: "ok", reason: "",
      }, "monitor_recovered", { simulated: true, at: all.payload!.at }),
    });
    expect(all.payload?.message).toBe("MA 设备 已恢复");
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
    expect(sim.message).toBe("MA 设备 GGMM、MUZO 掉线");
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
    expect(r.payload?.message).toBe("MA 后端 断开");
  });

  it("多设备混合状态逐台分隔短句", () => {
    const hook = { id: "h1", name: "HA" };
    const p = buildDeviceAlertPayload(hook, [
      { id: "ma-device:a", name: "GGMM", status: "error", reason: "" },
      { id: "ma-device:b", name: "MUZO", status: "ok", reason: "" },
    ], { at: "2026-12-28T00:00:00.000Z" });
    expect(p.message).toBe("MA 设备 GGMM 掉线；MA 设备 MUZO 已恢复");
  });
});

describe("通知类型与企业微信群机器人", () => {
  const WECOM_OK = JSON.stringify({ errcode: 0, errmsg: "ok" });
  const WECOM_ERR = JSON.stringify({ errcode: 40008, errmsg: "invalid msgtype" });
  const WECOM_URL = "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test_placeholder";

  it("类型识别与校验", () => {
    expect(isWecomBotUrl(WECOM_URL)).toBe(true);
    expect(isWecomBotUrl("http://192.168.10.249:8123/api/webhook/abc")).toBe(false);
    expect(detectNotifyType([WECOM_URL])).toBe("wecom_bot");
    expect(detectNotifyType(["http://h/api/webhook/abc"])).toBe("webhook");
    expect(detectNotifyType([WECOM_URL], "webhook")).toBe("webhook");
    expect(sanitizeNotifyType("wecom_bot")).toBe("wecom_bot");
    expect(sanitizeNotifyType(undefined)).toBe("webhook");
    expect(() => sanitizeNotifyType("wecom_app")).toThrow("通知类型只支持");
  });

  it("CRUD:默认 webhook、qyapi 地址自动识别、显式切换与持久化", () => {
    const h1 = createNotifyHook("u1", { url: "http://127.0.0.1:9999/hook" });
    expect(h1.type).toBe("webhook");
    const h2 = createNotifyHook("u1", { url: WECOM_URL });
    expect(h2.type).toBe("wecom_bot");
    expect(getNotifyHook(h2.id)?.type).toBe("wecom_bot");
    const h3 = createNotifyHook("u1", { url: WECOM_URL, type: "webhook" });
    expect(h3.type).toBe("webhook");
    expect(updateNotifyHook(h3.id, { type: "wecom_bot" })?.type).toBe("wecom_bot");
    expect(getNotifyHook(h3.id)?.type).toBe("wecom_bot");
  });

  it("旧库迁移:首次加列回填 qyapi 地址为 wecom_bot,重跑幂等不覆盖", () => {
    const tmp = new Database(":memory:");
    try {
      tmp.exec(`CREATE TABLE notify_hooks (
        id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL, urls_json TEXT NOT NULL DEFAULT '[]', headers_json TEXT NOT NULL DEFAULT '{}',
        ignore_tls INTEGER NOT NULL DEFAULT 0, device_ids_json TEXT NOT NULL DEFAULT '[]',
        repeat_max INTEGER NOT NULL DEFAULT 6, monitor_enabled INTEGER NOT NULL DEFAULT 0,
        monitor_targets_json TEXT NOT NULL DEFAULT '[]', enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT DEFAULT '', updated_at TEXT DEFAULT '')`);
      tmp.exec("CREATE TABLE notify_deliveries (id TEXT PRIMARY KEY)");
      tmp.prepare("INSERT INTO notify_hooks (id, name, url, urls_json) VALUES (?, ?, ?, ?)")
        .run("old1", "企业微信", WECOM_URL, JSON.stringify([WECOM_URL]));
      tmp.prepare("INSERT INTO notify_hooks (id, name, url, urls_json) VALUES (?, ?, ?, ?)")
        .run("old2", "HA", "http://192.168.10.249:8123/api/webhook/abc", JSON.stringify(["http://192.168.10.249:8123/api/webhook/abc"]));
      ensureNotifyMonitorColumns(tmp);
      expect((tmp.prepare("SELECT type FROM notify_hooks WHERE id = 'old1'").get() as any).type).toBe("wecom_bot");
      expect((tmp.prepare("SELECT type FROM notify_hooks WHERE id = 'old2'").get() as any).type).toBe("webhook");
      tmp.prepare("UPDATE notify_hooks SET type = 'webhook' WHERE id = 'old1'").run();
      ensureNotifyMonitorColumns(tmp);
      expect((tmp.prepare("SELECT type FROM notify_hooks WHERE id = 'old1'").get() as any).type).toBe("webhook");
    } finally { tmp.close(); }
  });

  it("postWecomBotText 发 JSON msgtype:text 且严格判 errcode", async () => {
    const okSrv = await startServer({ responseBody: WECOM_OK });
    const r = await postWecomBotText(okSrv.url, "MA 后端 断开\n第二行");
    expect(r.ok).toBe(true);
    expect(r.request.headers["Content-Type"]).toContain("application/json");
    expect(JSON.parse(okSrv.bodies[0])).toEqual({ msgtype: "text", text: { content: PREFIX + "MA 后端 断开 第二行" } });

    const errSrv = await startServer({ responseBody: WECOM_ERR });
    const bad = await postWecomBotText(errSrv.url, "MA 后端 断开");
    expect(bad.ok).toBe(false);
    expect(bad.errorCode).toBe("WECOM_40008");
    expect(bad.errorMessage).toBe("invalid msgtype");

    const plain = await startServer({ responseBody: "not json" });
    const invalid = await postWecomBotText(plain.url, "MA 后端 断开");
    expect(invalid.ok).toBe(false);
    expect(invalid.errorCode).toBe("WECOM_INVALID_RESPONSE");
  });

  it("同一句纯文本在 webhook 与 wecom_bot 均可读,队列与投递记录按类型分派", async () => {
    const wh = await startServer();
    const wc = await startServer({ responseBody: WECOM_OK });
    const whHook = createNotifyHook("u1", { name: "HA", url: wh.url, type: "webhook" });
    const wcHook = createNotifyHook("u1", { name: "企微", url: wc.url, type: "wecom_bot" });
    const msg = "MA 设备 GGMM 掉线";
    const payload = buildMonitorPayload(wcHook, "monitor_issue", "ma_device", "error", msg);
    enqueueMonitorPayload(whHook, payload);
    enqueueMonitorPayload(wcHook, payload);
    for (let i = 0; i < 300 && (listNotifyDeliveries(whHook.id).length < 1 || listNotifyDeliveries(wcHook.id).length < 1); i++) {
      await new Promise<void>((r) => setImmediate(r));
    }
    expect(wh.bodies[0]).toBe(PREFIX + msg);
    expect(wh.contentTypes[0]).toContain("text/plain");
    expect(JSON.parse(wc.bodies[0])).toEqual({ msgtype: "text", text: { content: PREFIX + msg } });
    expect(wc.contentTypes[0]).toContain("application/json");
    expect(listNotifyDeliveries(wcHook.id)[0].ok).toBe(true);
    expect(listNotifyDeliveries(wcHook.id)[0].url).toBe(wc.url);
  });

  it("wecom_bot 的 errcode 失败写入投递记录;测试连接与模拟信号共用适配器", async () => {
    const errSrv = await startServer({ responseBody: WECOM_ERR });
    const hook = createNotifyHook("u1", { name: "企微", url: errSrv.url, type: "wecom_bot" });
    const payload = buildMonitorPayload(hook, "monitor_issue", "ma_backend", "error", "MA 后端 断开");
    enqueueMonitorPayload(hook, payload);
    for (let i = 0; i < 200 && listNotifyDeliveries(hook.id).length < 1; i++) await new Promise<void>((r) => setImmediate(r));
    const d = listNotifyDeliveries(hook.id)[0];
    expect(d.ok).toBe(false);
    expect(d.error).toContain("WECOM_40008");
    expect(d.error).toContain("invalid msgtype");

    const okSrv = await startServer({ responseBody: WECOM_OK });
    const temp = await testMonitorTarget({ type: "wecom_bot", urls: [okSrv.url], targetId: "ma:backend" });
    expect(temp.ok).toBe(true);
    expect(temp.detected?.type).toBe("wecom_bot");
    expect(temp.detected?.homeAssistant).toBe(false);
    expect(temp.sentMessage).toBe(PREFIX + "MA 后端 测试");
    expect(JSON.parse(okSrv.bodies[0])).toEqual({ msgtype: "text", text: { content: PREFIX + "MA 后端 测试" } });
    const sim = await testMonitorTarget({ hookId: hook.id, targetId: "ma:backend", simulate: "error" });
    expect(sim.ok).toBe(false);
    expect(sim.sentMessage).toBe(PREFIX + "MA 后端 断开");
    expect(JSON.parse(errSrv.bodies[1])).toEqual({ msgtype: "text", text: { content: PREFIX + "MA 后端 断开" } });
    const wr = await sendToHook({ type: "webhook", headers: {}, ignoreTls: false }, okSrv.url, "同一句");
    expect(wr.ok).toBe(true);
    expect(okSrv.bodies[1]).toBe(PREFIX + "同一句");
  });
});

describe("统一应用身份前缀", () => {
  it("所有对外报文均带 MusicFlow通知：前缀，幂等且单行", () => {
    expect(formatNotifyMessage("媒体源 天翼云盘 已恢复")).toBe("MusicFlow通知：媒体源 天翼云盘 已恢复");
    expect(formatNotifyMessage("MusicFlow通知：MA 后端 断开")).toBe("MusicFlow通知：MA 后端 断开");
    expect(formatNotifyMessage("MA 后端\n断开")).toBe("MusicFlow通知：MA 后端 断开");
    expect(formatNotifyMessage("")).toBe("MusicFlow通知：");
  });
});
