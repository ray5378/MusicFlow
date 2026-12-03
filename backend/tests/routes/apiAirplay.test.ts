// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import { db, initDatabase, encryptPassword } from "../../src/db/index.js";
import { users } from "../../src/db/schema.js";
import { authMiddleware } from "../../src/middleware/auth.js";

const { airplayState, controlMock, discoveryMock, deviceStateMock } = vi.hoisted(() => ({
  airplayState: { enabled: true },
  deviceStateMock: {
    getAirPlayVolumeState: vi.fn(() => ({ volume: 80, muted: false, ap2LatencyMs: 0 })),
    saveAirPlayVolumeState: vi.fn(),
  },
  controlMock: {
    isAirPlayEnabled: vi.fn(() => airplayState.enabled),
    listAirPlayDevices: vi.fn(() => [
      { id: "ap1", name: "客厅 HomePod", alias: "客厅", available: true, disabled: false, ap2Capable: false, ap2Paired: false, ap2Only: false },
      { id: "ap2", name: "书房", alias: "", available: true, disabled: true, ap2Capable: true, ap2Paired: true, ap2Only: false },
    ] as any[]),
    setAirPlayAlias: vi.fn((id: string, alias: string) => (id === "ap1" ? { id, alias } : undefined)),
    setAirPlayDisabled: vi.fn((id: string, disabled: boolean) => (id === "ap1" ? { id, disabled, name: "n", alias: "" } : undefined)),
    deleteAirPlayDeviceRecord: vi.fn((id: string) => id === "ap1"),
    castToAirPlayDevice: vi.fn(async () => ({ ok: true })),
    stopAirPlaySession: vi.fn(async () => undefined),
    getAirPlayPeerStatus: vi.fn(() => ({ media: { title: "T" } } as any)),
    setAirPlayMuted: vi.fn(async () => undefined),
  },
  discoveryMock: {
    rescanAirPlayDevices: vi.fn(async () => undefined),
  },
}));

vi.mock("../../src/services/airplay/control.js", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, ...controlMock };
});
vi.mock("../../src/services/airplay/discovery.js", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, ...discoveryMock };
});
// [C-14/O-03] 按设备 buffer_depth 走真实路由 + 假状态层(不碰 DB)。
vi.mock("../../src/services/airplay/deviceState.js", async (importOriginal) => {
  const actual = await importOriginal<any>();
  return { ...actual, ...deviceStateMock };
});

import { registerAirplay } from "../../src/routes/api/airplay.js";
import { getAirPlayEncryptionMode } from "../../src/services/airplay/encryptionPref.js";
import { getAirPlayStreamingMode } from "../../src/services/airplay/streamingPref.js";
import { getAirPlayHires } from "../../src/services/airplay/hiresPref.js";

const app = new Hono();
app.use("/rest/api/*", authMiddleware);
const api = new Hono();
registerAirplay(api);
app.route("/rest/api", api);

const A_PLAIN = "alicepw";
const A_SALT = "asalt123456";
const B_PLAIN = "bobpw";
const B_SALT = "bsalt123456";
const qs = (who: "alice" | "bob") => who === "alice"
  ? `u=alice&t=${md5(A_PLAIN + A_SALT)}&s=${A_SALT}`
  : `u=bob&t=${md5(B_PLAIN + B_SALT)}&s=${B_SALT}`;
async function call(who: "alice" | "bob", method: string, path: string, body?: any) {
  const res = await app.request(`/rest/api${path}${path.includes("?") ? "&" : "?"}${qs(who)}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: res.status, body: parsed, text };
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  db.insert(users).values([
    { id: "u1", username: "alice", password: "", salt: "s1", subsonicSalt: A_SALT, passEnc: encryptPassword(A_PLAIN), isAdmin: 1, isActive: 1 },
    { id: "u2", username: "bob", password: "", salt: "s2", subsonicSalt: B_SALT, passEnc: encryptPassword(B_PLAIN), isAdmin: 0, isActive: 1 },
  ]).run();
});

beforeEach(() => {
  airplayState.enabled = true;
  controlMock.setAirPlayAlias.mockClear();
  discoveryMock.rescanAirPlayDevices.mockClear();
  deviceStateMock.saveAirPlayVolumeState.mockClear();
});

describe("airplay 域:总开关", () => {
  it("服务未启用时全部 /v1/airplay/* 直接 409", async () => {
    airplayState.enabled = false;
    for (const [m, p] of [["GET", "/v1/airplay/devices"], ["GET", "/v1/airplay/active"], ["POST", "/v1/airplay/scan"]] as const) {
      const r = await call("alice", m, p);
      expect(r.status, p).toBe(409);
    }
    const cast = await call("alice", "POST", "/v1/airplay/cast", { songId: "s1", deviceId: "ap1" });
    expect(cast.status).toBe(409);
  });
});

describe("airplay 域:设备列表与重扫", () => {
  it("GET /v1/airplay/devices 管理员看全部,普通用户只见已授权设备", async () => {
    const admin = await call("alice", "GET", "/v1/airplay/devices");
    expect(admin.status).toBe(200);
    expect(admin.body.devices.map((d: any) => d.id)).toEqual(["ap1", "ap2"]);
    // bob 无 renderer.use / 无设备授权 → 空(禁用设备也过滤掉)
    const normal = await call("bob", "GET", "/v1/airplay/devices");
    expect(normal.body.devices).toEqual([]);
  });

  it("POST /v1/airplay/scan 触发 mDNS 重扫并回列表", async () => {
    const r = await call("alice", "POST", "/v1/airplay/scan");
    expect(r.status).toBe(200);
    expect(discoveryMock.rescanAirPlayDevices).toHaveBeenCalled();
    expect(r.body.devices.length).toBe(2);
    const denied = await call("bob", "POST", "/v1/airplay/scan");
    expect(denied.status).toBe(403); // 普通用户无 renderer.use
  });

  it("GET /v1/airplay/active 挂上各设备的 currentMedia", async () => {
    const r = await call("alice", "GET", "/v1/airplay/active");
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body.active)).toBe(true);
  });
});

describe("airplay 域:AP2 缓冲深度（C-14/O-03）", () => {
  it("非法值 400 / 设备不存在 404 / 成功写库并回读", async () => {
    const bad = await call("alice", "PUT", "/v1/airplay/devices/ap1/ap2-latency", { latencyMs: 100 });
    expect(bad.status).toBe(400);
    const missing = await call("alice", "PUT", "/v1/airplay/devices/nope/ap2-latency", { latencyMs: 600 });
    expect(missing.status).toBe(404);
    deviceStateMock.getAirPlayVolumeState.mockReturnValueOnce({ volume: 80, muted: false, ap2LatencyMs: 600 });
    const ok = await call("alice", "PUT", "/v1/airplay/devices/ap1/ap2-latency", { latencyMs: 600 });
    expect(ok.status).toBe(200);
    expect(deviceStateMock.saveAirPlayVolumeState).toHaveBeenCalledWith("ap1", { ap2LatencyMs: 600 });
    expect(ok.body.device).toMatchObject({ id: "ap1", ap2LatencyMs: 600 });
  });

  it("0 = 自动；普通用户无 renderer.manage ⇒ 403", async () => {
    const zero = await call("alice", "PUT", "/v1/airplay/devices/ap1/ap2-latency", { latencyMs: 0 });
    expect(zero.status).toBe(200);
    expect(deviceStateMock.saveAirPlayVolumeState).toHaveBeenCalledWith("ap1", { ap2LatencyMs: 0 });
    const denied = await call("bob", "PUT", "/v1/airplay/devices/ap1/ap2-latency", { latencyMs: 600 });
    expect(denied.status).toBe(403);
  });
});

describe("airplay 域:RAOP 加密模式（P2 D03）", () => {
  it("非法值 400 / 设备不存在 404 / 成功按设备写设置", async () => {
    const bad = await call("alice", "PUT", "/v1/airplay/devices/ap1/encryption", { mode: "yes" });
    expect(bad.status).toBe(400);
    const missing = await call("alice", "PUT", "/v1/airplay/devices/nope/encryption", { mode: "on" });
    expect(missing.status).toBe(404);
    const ok = await call("alice", "PUT", "/v1/airplay/devices/ap1/encryption", { mode: "on" });
    expect(ok.status).toBe(200);
    expect(ok.body.device).toMatchObject({ id: "ap1", encryption: "on" });
    expect(getAirPlayEncryptionMode("ap1")).toBe("on");
  });

  it("off/auto 可切换;普通用户无 renderer.manage ⇒ 403", async () => {
    expect((await call("alice", "PUT", "/v1/airplay/devices/ap1/encryption", { mode: "off" })).status).toBe(200);
    expect(getAirPlayEncryptionMode("ap1")).toBe("off");
    expect((await call("alice", "PUT", "/v1/airplay/devices/ap1/encryption", { mode: "auto" })).status).toBe(200);
    expect(getAirPlayEncryptionMode("ap1")).toBe("auto");
    expect((await call("bob", "PUT", "/v1/airplay/devices/ap1/encryption", { mode: "on" })).status).toBe(403);
  });
});

describe("airplay 域:桥协议偏好（P2 C02）", () => {
  it("非法值 400 / 设备不存在 404 / ap2-realtime 前提不满足 400", async () => {
    expect((await call("alice", "PUT", "/v1/airplay/devices/ap1/streaming-mode", { mode: "ap2-buffered" })).status).toBe(400);
    expect((await call("alice", "PUT", "/v1/airplay/devices/nope/streaming-mode", { mode: "raop" })).status).toBe(404);
    // ap1 无 AP2 能力 ⇒ 强制 realtime 无意义
    expect((await call("alice", "PUT", "/v1/airplay/devices/ap1/streaming-mode", { mode: "ap2-realtime" })).status).toBe(400);
  });

  it("raop / ap2-realtime 按设备写入;普通用户 ⇒ 403", async () => {
    const raop = await call("alice", "PUT", "/v1/airplay/devices/ap2/streaming-mode", { mode: "raop" });
    expect(raop.status).toBe(200);
    expect(raop.body.device).toMatchObject({ id: "ap2", streamingMode: "raop" });
    expect(getAirPlayStreamingMode("ap2")).toBe("raop");

    const ap2 = await call("alice", "PUT", "/v1/airplay/devices/ap2/streaming-mode", { mode: "ap2-realtime" });
    expect(ap2.status).toBe(200);
    expect(getAirPlayStreamingMode("ap2")).toBe("ap2-realtime");

    expect((await call("bob", "PUT", "/v1/airplay/devices/ap2/streaming-mode", { mode: "raop" })).status).toBe(403);
  });
});

describe("airplay 域:24bit hires 开关（C04 后续）", () => {
  it("非法 body 400 / 设备不存在 404 / 前提不满足开启 400 / 关闭 200", async () => {
    expect((await call("alice", "PUT", "/v1/airplay/devices/ap2/hires", { enabled: "yes" })).status).toBe(400);
    expect((await call("alice", "PUT", "/v1/airplay/devices/nope/hires", { enabled: true })).status).toBe(404);
    // 真实发现层无该设备 ⇒ isAirPlayHiresEligible=false ⇒ 开启被拒
    expect((await call("alice", "PUT", "/v1/airplay/devices/ap2/hires", { enabled: true })).status).toBe(400);
    const off = await call("alice", "PUT", "/v1/airplay/devices/ap2/hires", { enabled: false });
    expect(off.status).toBe(200);
    expect(off.body.device).toMatchObject({ id: "ap2", hires: false });
    expect(getAirPlayHires("ap2")).toBe(false);
  });

  it("普通用户无 renderer.manage ⇒ 403", async () => {
    expect((await call("bob", "PUT", "/v1/airplay/devices/ap2/hires", { enabled: false })).status).toBe(403);
  });
});

describe("airplay 域:设备管理", () => {
  it("PUT /v1/airplay/devices/:deviceId 别名长度校验 / 设备不存在 / 成功", async () => {
    const long = await call("alice", "PUT", "/v1/airplay/devices/ap1", { alias: "x".repeat(51) });
    expect(long.status).toBe(400);
    const missing = await call("alice", "PUT", "/v1/airplay/devices/nope", { alias: "nm" });
    expect(missing.status).toBe(404);
    const ok = await call("alice", "PUT", "/v1/airplay/devices/ap1", { alias: "  客厅音箱  " });
    expect(ok.body).toMatchObject({ success: true, device: { id: "ap1", alias: "客厅音箱" } });
    expect(controlMock.setAirPlayAlias).toHaveBeenCalledWith("ap1", "客厅音箱");
  });

  it("DELETE /v1/airplay/devices/:deviceId 清队列+peer+会话,不存在 404", async () => {
    const missing = await call("alice", "DELETE", "/v1/airplay/devices/nope");
    expect(missing.status).toBe(404);
    const ok = await call("alice", "DELETE", "/v1/airplay/devices/ap1");
    expect(ok.status, ok.text.slice(0, 200)).toBe(200);
    expect(ok.body).toMatchObject({ success: true });
    expect(controlMock.stopAirPlaySession).toHaveBeenCalledWith("ap1");
  });

  it("PUT /v1/airplay/devices/:deviceId/disabled 禁用停播清队列,启用只写状态", async () => {
    const on = await call("alice", "PUT", "/v1/airplay/devices/ap1/disabled", { disabled: true });
    expect(on.body).toMatchObject({ success: true, disabled: true, device: { id: "ap1", disabled: true } });
    const off = await call("alice", "PUT", "/v1/airplay/devices/ap1/disabled", { disabled: false });
    expect(off.body).toMatchObject({ success: true, disabled: false });
    const missing = await call("alice", "PUT", "/v1/airplay/devices/nope/disabled", { disabled: true });
    expect(missing.status).toBe(404);
  });

  it("设备子路径受播放器授权中间件保护(普通用户 403)", async () => {
    const r = await call("bob", "PUT", "/v1/airplay/devices/ap1/disabled", { disabled: true });
    expect(r.status).toBe(403);
  });
});

describe("airplay 域:投放", () => {
  it("POST /v1/airplay/cast 缺参数 400", async () => {
    expect((await call("alice", "POST", "/v1/airplay/cast", {})).status).toBe(400);
    expect((await call("alice", "POST", "/v1/airplay/cast", { songId: "s1" })).status).toBe(400);
  });

  it("POST /v1/airplay/cast 普通用户无设备授权 403", async () => {
    const r = await call("bob", "POST", "/v1/airplay/cast", { songId: "s1", deviceId: "ap1" });
    expect(r.status).toBe(403);
  });

  it("[D10] POST /v1/airplay/cast 管理员成功;上游失败 -> 502(原写 500,与 UPSTREAM_ERROR 映射打架)", async () => {
    const ok = await call("alice", "POST", "/v1/airplay/cast", { songId: "s1", deviceId: "ap1" });
    expect(ok.body).toMatchObject({ success: true });
    expect(controlMock.castToAirPlayDevice).toHaveBeenCalled();
    controlMock.castToAirPlayDevice.mockRejectedValueOnce(new Error("raop refused"));
    const bad = await call("alice", "POST", "/v1/airplay/cast", { songId: "s2", deviceId: "ap1" });
    expect(bad.status).toBe(502);
    expect(bad.body).toMatchObject({ success: false, code: "UPSTREAM_ERROR" });
    expect(bad.body.error).toContain("raop refused");
  });
});
