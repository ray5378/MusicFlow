// ==================== 阶段 5.7:设备级配置 ====================
//
// 验证:
// - GET 不支持插件 → HTTP 200 {supported:false,schema:[],config:{}};
// - 合法 PUT → 落库 `renderer.deviceConfig.<deviceId>` 且 onConfigChanged 恰好一次;
// - 类型 / 必填 / 选项越界 / min / max 各返回 400 INVALID_DEVICE_CONFIG,
//   库不变、钩子 0 次;
// - PUT 不支持插件 → 400 UNSUPPORTED_DEVICE_CONFIG。
import { Hono } from "hono";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ enabled: [] as any[] }));

vi.mock("../../src/plugins/registry.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, any>>();
  return {
    ...actual,
    getEnabledByCapability: (cap: string) =>
      cap === "renderer" ? h.enabled : actual.getEnabledByCapability(cap),
  };
});

import { initDatabase, sqlite } from "../../src/db/index.js";
import { _resetSettingsCacheForTest } from "../../src/services/settings.js";
import {
  DEVICE_CONFIG_SETTING_PREFIX,
  deviceConfigView,
  readDeviceConfig,
  validateDeviceConfig,
} from "../../src/services/player/deviceConfig.js";
import { registerPeers } from "../../src/routes/api/peers.js";
import type { DeviceConfigField } from "../../src/plugins/types.js";

const PROTOCOL = "config-fixture";
const DEVICE_ID = "dev-1";
const PEER_ID = `${PROTOCOL}:${DEVICE_ID}`;

const SCHEMA: DeviceConfigField[] = [
  { key: "name", label: "Name", type: "string", required: true },
  { key: "gain", label: "Gain", type: "number", required: true, min: 0, max: 10 },
  { key: "enabled", label: "Enabled", type: "boolean" },
  {
    key: "mode",
    label: "Mode",
    type: "select",
    options: [
      { value: "a", label: "A" },
      { value: "b", label: "B" },
    ],
  },
];

function plugin(implExtra: Record<string, any>) {
  const manifest = {
    id: "config-renderer",
    type: "renderer",
    capabilities: ["renderer"],
    protocols: [PROTOCOL],
  };
  return { manifest, impl: { manifest, createPlayer: () => null, ...implExtra } };
}

// 真实 peers 路由 + 只把 user 注入成管理员(与相邻 peer 端点同一道 canControlPeer 门禁)。
const app = new Hono();
app.use("*", async (c: any, next: any) => {
  c.set("user", { id: "admin", username: "admin", isAdmin: true });
  await next();
});
registerPeers(app as any);

const url = `http://x/v1/peers/${PEER_ID}/device-config`;
const get = () => app.request(url);
const put = (body: unknown) =>
  app.request(url, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const json = async (r: Response) => (await r.json()) as any;
const stored = () =>
  sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(DEVICE_CONFIG_SETTING_PREFIX + DEVICE_ID) as any;

beforeAll(() => {
  initDatabase();
});

beforeEach(() => {
  h.enabled.length = 0;
  sqlite.prepare("DELETE FROM settings WHERE key LIKE ?").run(DEVICE_CONFIG_SETTING_PREFIX + "%");
  _resetSettingsCacheForTest();
});

describe("阶段 5.7 设备级配置", () => {
  it("GET 不支持的插件 → 200 {supported:false,schema:[],config:{}}", async () => {
    h.enabled.push(plugin({}));
    expect(deviceConfigView(PROTOCOL, DEVICE_ID)).toEqual({ supported: false, schema: [], config: {} });
    const r = await get();
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({ supported: false, schema: [], config: {} });
  });

  it("合法 PUT → 落库 + onConfigChanged 恰好一次", async () => {
    const onConfigChanged = vi.fn();
    h.enabled.push(plugin({ getDeviceConfigSchema: () => SCHEMA, onConfigChanged }));
    const config = { name: "客厅", gain: 3, mode: "a", enabled: true };

    const r = await put({ config });
    expect(r.status).toBe(200);
    expect(await json(r)).toEqual({ supported: true, config });

    expect(onConfigChanged).toHaveBeenCalledTimes(1);
    expect(onConfigChanged).toHaveBeenCalledWith(DEVICE_ID, config);
    expect(JSON.parse(stored().value)).toEqual(config);
    expect(readDeviceConfig(DEVICE_ID)).toEqual(config);
  });

  it("GET 已支持的插件 → schema + 已落库配置", async () => {
    h.enabled.push(plugin({ getDeviceConfigSchema: () => SCHEMA }));
    await put({ config: { name: "客厅", gain: 3 } });
    const r = await get();
    expect(r.status).toBe(200);
    const body = await json(r);
    expect(body.supported).toBe(true);
    expect(body.schema).toEqual(SCHEMA);
    expect(body.config).toEqual({ name: "客厅", gain: 3 });
  });

  const invalidCases: { label: string; config: Record<string, unknown>; field: string }[] = [
    { label: "类型错误", config: { name: "x", gain: "3" }, field: "gain" },
    { label: "必填缺失", config: { gain: 1 }, field: "name" },
    { label: "选项越界", config: { name: "x", gain: 1, mode: "z" }, field: "mode" },
    { label: "低于 min", config: { name: "x", gain: -1 }, field: "gain" },
    { label: "高于 max", config: { name: "x", gain: 99 }, field: "gain" },
  ];

  it.each(invalidCases)("$label → 400 INVALID_DEVICE_CONFIG，不写库、钩子 0 次", async ({ config, field }) => {
    const onConfigChanged = vi.fn();
    h.enabled.push(plugin({ getDeviceConfigSchema: () => SCHEMA, onConfigChanged }));

    const r = await put({ config });
    expect(r.status).toBe(400);
    const body = await json(r);
    expect(body.code).toBe("INVALID_DEVICE_CONFIG");
    expect(body.field).toBe(field);
    expect(typeof body.message).toBe("string");
    expect(onConfigChanged).not.toHaveBeenCalled();
    expect(stored()).toBeUndefined();
  });

  it("PUT 不支持的插件 → 400 UNSUPPORTED_DEVICE_CONFIG，不写库", async () => {
    h.enabled.push(plugin({}));
    const r = await put({ config: { name: "x", gain: 1 } });
    expect(r.status).toBe(400);
    const body = await json(r);
    expect(body.code).toBe("UNSUPPORTED_DEVICE_CONFIG");
    expect(stored()).toBeUndefined();
  });

  it("未知键被忽略；再次保存按 schema 合并旧值", async () => {
    h.enabled.push(plugin({ getDeviceConfigSchema: () => SCHEMA }));
    await put({ config: { name: "x", gain: 1, mode: "a" } });
    const r = await put({ config: { name: "x", gain: 2, unknownKey: "ignored" } });
    expect(r.status).toBe(200);
    expect(readDeviceConfig(DEVICE_ID)).toEqual({ name: "x", gain: 2, mode: "a" });
  });

  it("onConfigChanged 抛错不阻断保存", async () => {
    h.enabled.push(plugin({
      getDeviceConfigSchema: () => SCHEMA,
      onConfigChanged: () => { throw new Error("device rejected"); },
    }));
    const r = await put({ config: { name: "x", gain: 2 } });
    expect(r.status).toBe(200);
    expect(readDeviceConfig(DEVICE_ID)).toEqual({ name: "x", gain: 2 });
  });

  it("validateDeviceConfig 不做静默强转", () => {
    expect(validateDeviceConfig(SCHEMA, { name: "x", gain: "1" }).ok).toBe(false);
    expect(validateDeviceConfig(SCHEMA, { name: "x", gain: 1, enabled: "true" }).ok).toBe(false);
    expect(validateDeviceConfig(SCHEMA, null).ok).toBe(false);
  });
});
