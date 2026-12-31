// 通知与监控路由契约:管理员权限、旧接口下线、目标格式校验、测试连接。
import "../plugins/_env.js";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerNotify } from "../../src/routes/api/notify.js";
import { registerMonitor } from "../../src/routes/api/monitor.js";
import { deleteNotifyHook, listNotifyHooks } from "../../src/services/notifications.js";

function makeApp(isAdmin: boolean) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("user", { id: "u1", username: "ray", isAdmin });
    await next();
  });
  registerNotify(app);
  registerMonitor(app);
  return app;
}
const adminApp = makeApp(true);
const userApp = makeApp(false);
const req = (app: Hono, path: string, method = "GET", body?: any) =>
  app.request("http://x" + path, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

beforeEach(() => {
  for (const h of listNotifyHooks()) deleteNotifyHook(h.id);
});
afterEach(() => {
  for (const h of listNotifyHooks()) deleteNotifyHook(h.id);
});

describe("管理员权限", () => {
  it("非管理员调通知与监控接口全部 403", async () => {
    for (const p of ["/v1/notify-hooks", "/v1/monitor/targets", "/v1/monitor/status"]) {
      expect((await req(userApp, p)).status).toBe(403);
    }
    expect((await req(userApp, "/v1/monitor/run", "POST")).status).toBe(403);
    expect((await req(userApp, "/v1/notify-hooks", "POST", { urls: ["http://127.0.0.1:1/h"] })).status).toBe(403);
    expect((await req(userApp, "/v1/notify-hooks/test", "POST", { urls: ["http://127.0.0.1:1/h"], targetId: "ma:backend" })).status).toBe(403);
    expect((await req(userApp, "/v1/notify-hooks/test", "POST", { urls: ["http://127.0.0.1:1/h"], targetId: "ma:backend", simulate: "ok" })).status).toBe(403);
  });

  it("旧 /v1/notify-hooks/devices 已下线返回 404", async () => {
    expect((await req(adminApp, "/v1/notify-hooks/devices")).status).toBe(404);
  });
});

describe("监控对象与状态接口", () => {
  it("targets 返回六类分组(2026-12-31 起 HAOS 连接状态纳入监控)", async () => {
    const r = await req(adminApp, "/v1/monitor/targets");
    expect(r.status).toBe(200);
    const d: any = await r.json();
    expect(Object.keys(d.groups).sort()).toEqual([
      "credentials", "haosBackend", "maBackend", "maDevices", "mediaSources", "sourcePlugins",
    ]);
    expect(d.groups.maBackend[0].id).toBe("ma:backend");
    expect(d.groups.maDevices[0].id).toBe("ma-devices:all");
    expect(d.groups.haosBackend[0].id).toBe("haos:backend");
    expect(d.config.failThreshold).toBe(2);
  });

  it("status 与 run 接口可用", async () => {
    const s = await req(adminApp, "/v1/monitor/status");
    expect(s.status).toBe(200);
    expect((await s.json()).statuses).toEqual([]);
    const run = await req(adminApp, "/v1/monitor/run", "POST");
    // 单测环境未装配 MonitorEngine 单例 → 统一错误体 UNAVAILABLE / 503
    expect(run.status).toBe(503);
    const d: any = await run.json();
    expect(d).toMatchObject({ success: false, code: "UNAVAILABLE", error: "巡检服务未启动" });
  });
});

describe("通知通道与测试连接", () => {
  it("订阅目标只校验格式,不做存在性校验;monitorEnabled 默认 0", async () => {
    const created = await req(adminApp, "/v1/notify-hooks", "POST", {
      name: "HA", urls: ["http://127.0.0.1:9999/hook"],
      monitorTargets: ["ma-device:missing", "source:go-music-dl", "bad:1"],
    });
    expect(created.status).toBe(200);
    const hook = (await created.json()).hook;
    expect(hook.monitorEnabled).toBe(false);
    expect(hook.monitorTargets).toEqual(["ma-device:missing", "source:go-music-dl"]);
  });

  it("MA 未连接时设备类测试不发假离线报文", async () => {
    const r = await req(adminApp, "/v1/notify-hooks/test", "POST", {
      urls: ["http://127.0.0.1:9999/hook"], targetId: "ma-devices:all",
    });
    expect(r.status).toBe(200);
    const d: any = await r.json();
    expect(d.ok).toBe(false);
    expect(d.error).toContain("MA 未连接");
    expect(d.payload).toBeUndefined();
  });

  it("模拟信号参数非法时返回 400/INVALID_PARAM", async () => {
    const badMode = await req(adminApp, "/v1/notify-hooks/test", "POST", {
      urls: ["http://127.0.0.1:9999/hook"], targetId: "ma:backend", simulate: "bad",
    });
    expect(badMode.status).toBe(400);
    expect((await badMode.json()).code).toBe("INVALID_PARAM");
    const badTarget = await req(adminApp, "/v1/notify-hooks/test", "POST", {
      urls: ["http://127.0.0.1:9999/hook"], targetId: "bad:1", simulate: "ok",
    });
    expect(badTarget.status).toBe(400);
    expect((await badTarget.json()).code).toBe("INVALID_PARAM");
  });
});
