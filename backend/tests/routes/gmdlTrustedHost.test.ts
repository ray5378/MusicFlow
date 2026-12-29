// 「允许本项目访问的内网服务」（fetch.config.ssrfTrustedHosts）回归：
//   1) 保存入口只接受「IP:端口」（IPv4:port / [IPv6]:port），CIDR、域名、通配符、
//      不带端口条目一律 400 拒绝；
//   2) 自建信源/推荐类插件（manifest.type = source / recommender）保存 baseUrl 后
//      自动追加对应「IP:端口」（仅 IP 字面量、仅内网/回环/保留 IP），去重追加、
//      不覆盖原有条目与其它 fetch 配置；逻辑按 manifest 类型判定，不写死插件 id。
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import { initDatabase, encryptPassword, sqlite } from "../../src/db/index.js";
import { authMiddleware } from "../../src/middleware/auth.js";
import { apiRoutes } from "../../src/routes/api/index.js";
import { saveFetchConfigOverride } from "../../src/services/fetch/configStore.js";

const app = new Hono();
app.use("/rest/api/*", authMiddleware);
app.route("/rest/api", apiRoutes);

const PLAIN = "hunter2";
const SALT = "clientsalt123";
const authQS = () => `u=alice&t=${md5(PLAIN + SALT)}&s=${SALT}`;
const GMDL_PATH = "/v1/plugins/go-music-dl";
const RENDERER_PATH = "/v1/plugins/sample-renderer";
const FETCH_CONFIG_PATH = "/v1/fetch/config";
const FETCH_CONFIG_KEY = "fetch.config";
const BASE_ENTRY = "10.0.0.5:9000";

async function req(method: string, p: string, body?: any) {
  const res = await app.request(`/rest/api${p}${p.includes("?") ? "&" : "?"}${authQS()}`, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, body: json, text };
}

function readFetchConfig(): any {
  const row = sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(FETCH_CONFIG_KEY) as any;
  return row ? JSON.parse(row.value) : {};
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  const now = new Date().toISOString();
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO users (id, username, password, salt, subsonic_salt, pass_enc, is_admin, is_active, email, created_at, updated_at, last_active_at) VALUES (?,?,'','s',?,?,?,1,'a@b.c',?,?,?)",
    )
    .run("u-admin", "alice", SALT, encryptPassword(PLAIN), 1, now, now, now);
});

beforeEach(() => {
  const now = new Date().toISOString();
  // source 类插件：保存 baseUrl 应触发自动追加
  sqlite
    .prepare(
      "INSERT OR REPLACE INTO plugins (id, name, version, description, manifest, enabled, config, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
    )
    .run("go-music-dl", "go-music-dl", "1.8.1", "", JSON.stringify({ type: "source" }), 1, '{"baseUrl":"http://192.168.10.240:18180"}', now, now);
  // renderer 类插件：同样有 baseUrl，但不属于信源/推荐类，不得自动写入信任列表
  sqlite
    .prepare(
      "INSERT OR REPLACE INTO plugins (id, name, version, description, manifest, enabled, config, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
    )
    .run("sample-renderer", "sample-renderer", "1.0.0", "", JSON.stringify({ type: "renderer" }), 1, "{}", now, now);
  // 用业务写入口重置，确保 settings 内存缓存同步刷新，避免测试间串值。
  saveFetchConfigOverride({ downloadRoot: "/MUSIC/DOWNLOAD", ssrfTrustedHosts: [BASE_ENTRY] });
});

describe("允许本项目访问的内网服务：保存校验仅接受 IP:端口", () => {
  it("合法的 IPv4:端口 / [IPv6]:端口 可保存并去重", async () => {
    const r = await req("PUT", FETCH_CONFIG_PATH, {
      ssrfTrustedHosts: ["192.168.10.240:18180", "[fd00::1]:18180", " 192.168.10.240:18180 "],
    });
    expect(r.status).toBe(200);
    expect(readFetchConfig().ssrfTrustedHosts).toEqual(["192.168.10.240:18180", "[fd00::1]:18180"]);
  });

  it.each([
    ["CIDR 网段", "192.168.10.0/24"],
    ["域名", "music-dl.lan:80"],
    ["通配子域", "*.example.com:80"],
    ["不带端口的主机", "192.168.10.240"],
    ["带 scheme", "http://192.168.10.240:18180"],
    ["端口越界", "192.168.10.240:70000"],
    ["非法 IPv4", "999.1.1.1:80"],
  ])("非法条目（%s）返回 400 且不落库", async (_label, entry) => {
    const r = await req("PUT", FETCH_CONFIG_PATH, { ssrfTrustedHosts: [BASE_ENTRY, entry] });
    expect(r.status).toBe(400);
    expect(readFetchConfig().ssrfTrustedHosts).toEqual([BASE_ENTRY]);
  });
});

describe("自建信源插件地址自动同步允许访问的内网服务", () => {
  it("source 插件保存 baseUrl 后自动追加 IP:端口，且不覆盖其它 fetch 配置", async () => {
    const r = await req("PUT", GMDL_PATH, { config: { baseUrl: "http://192.168.10.240:18180" } });
    expect(r.status).toBe(200);
    const cfg = readFetchConfig();
    expect(cfg.ssrfTrustedHosts).toEqual([BASE_ENTRY, "192.168.10.240:18180"]);
    expect(cfg.downloadRoot).toBe("/MUSIC/DOWNLOAD");
  });

  it("recommender 插件保存 baseUrl 同样自动追加", async () => {
    const r = await req("PUT", GMDL_PATH, { config: { baseUrl: "http://192.168.10.240:18180" } });
    expect(r.status).toBe(200);
    // 改类型模拟推荐类插件：DB 快照 manifest 回退路径生效
    sqlite.prepare("UPDATE plugins SET manifest = ? WHERE id = ?").run(JSON.stringify({ type: "recommender" }), "go-music-dl");
    await req("PUT", GMDL_PATH, { config: { baseUrl: "http://192.168.10.242:18181" } });
    expect(readFetchConfig().ssrfTrustedHosts).toEqual([
      BASE_ENTRY,
      "192.168.10.240:18180",
      "192.168.10.242:18181",
    ]);
  });

  it("非 source/recommender 类型（如 renderer）保存 baseUrl 不追加", async () => {
    const r = await req("PUT", RENDERER_PATH, { config: { baseUrl: "http://192.168.10.250:8095" } });
    expect(r.status).toBe(200);
    expect(readFetchConfig().ssrfTrustedHosts).toEqual([BASE_ENTRY]);
  });

  it("公网 IP 字面量 baseUrl 不写入信任列表", async () => {
    const r = await req("PUT", GMDL_PATH, { config: { baseUrl: "http://8.8.8.8:8080" } });
    expect(r.status).toBe(200);
    expect(readFetchConfig().ssrfTrustedHosts).toEqual([BASE_ENTRY]);
  });

  it("重复保存同一地址不产生重复条目", async () => {
    await req("PUT", GMDL_PATH, { config: { baseUrl: "http://192.168.10.240:18180" } });
    await req("PUT", GMDL_PATH, { config: { baseUrl: "http://192.168.10.240:18180" } });
    expect(readFetchConfig().ssrfTrustedHosts).toEqual([BASE_ENTRY, "192.168.10.240:18180"]);
  });

  it("换成新地址时追加新 IP:端口并保留旧条目", async () => {
    const r = await req("PUT", GMDL_PATH, { config: { baseUrl: "http://192.168.10.241:19090" } });
    expect(r.status).toBe(200);
    expect(readFetchConfig().ssrfTrustedHosts).toEqual([
      BASE_ENTRY,
      "192.168.10.241:19090",
    ]);
  });

  it("缺省端口的 IP 地址显式补齐 80/443", async () => {
    await req("PUT", GMDL_PATH, { config: { baseUrl: "http://192.168.10.240" } });
    expect(readFetchConfig().ssrfTrustedHosts).toContain("192.168.10.240:80");
  });

  it("域名 baseUrl 不自动写入（仅允许 IP:端口）", async () => {
    await req("PUT", GMDL_PATH, { config: { baseUrl: "http://music-dl.lan" } });
    expect(readFetchConfig().ssrfTrustedHosts).toEqual([BASE_ENTRY]);
  });

  it("非法 baseUrl 不追加任何条目", async () => {
    await req("PUT", GMDL_PATH, { config: { baseUrl: "not-a-url" } });
    expect(readFetchConfig().ssrfTrustedHosts).toEqual([BASE_ENTRY]);
  });
});
