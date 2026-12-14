// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import { db, initDatabase, encryptPassword, sqlite } from "../../src/db/index.js";
import { users } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { authMiddleware } from "../../src/middleware/auth.js";
import { registerPlugins } from "../../src/routes/api/plugins.js";

const app = new Hono();
app.use("/rest/api/*", authMiddleware);
const api = new Hono();
registerPlugins(api);
app.route("/rest/api", api);

const PLAIN = "alicepw";
const SALT = "clientsalt123";
const qs = () => `u=alice&t=${md5(PLAIN + SALT)}&s=${SALT}`;
async function call(method: string, path: string, body?: any) {
  const res = await app.request(`/rest/api${path}?${qs()}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status: res.status, body: parsed, text };
}

const PID = "reset-config-fixture";
const MANIFEST = {
  id: PID, name: "Fixture", version: "2.0.0", type: "source",
  description: "", capabilities: ["source"],
  configSchema: [
    { key: "sources", label: "Sources", type: "text-list", default: ["a=latest.js", "b=latest.js"] },
    { key: "quality", label: "Quality", type: "select", default: "320k" },
    { key: "enabled1", label: "Flag", type: "switch", default: true },
  ],
};

function insertRow(extra: { manifest: any; config: any; enabled?: number; version?: string }) {
  sqlite.prepare(
    `INSERT OR REPLACE INTO plugins (id, name, version, description, manifest, enabled, config, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    PID, PID, extra.version || "1.0.0", "old",
    JSON.stringify(extra.manifest), extra.enabled ?? 1,
    JSON.stringify(extra.config),
    new Date().toISOString(), new Date().toISOString(),
  );
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  if (!db.select().from(users).where(eq(users.username, "alice")).get()) {
    db.insert(users).values({ id: "u1", username: "alice", password: "", salt: "salt", subsonicSalt: SALT, passEnc: encryptPassword(PLAIN), isAdmin: 1, isActive: 1 }).run();
  }
});

describe("PUT /v1/plugins/:id/reset-config", () => {
  it("不存在的插件返回 404", async () => {
    const r = await call("PUT", "/v1/plugins/nope/reset-config");
    expect(r.status).toBe(404);
  });

  it("按 manifest.configSchema.default 重建 config", async () => {
    insertRow({ manifest: MANIFEST, config: { sources: ["stale=old.js"], quality: "flac", custom: "keep?" } });
    const r = await call("PUT", `/v1/plugins/${PID}/reset-config`);
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect(r.body.config.sources).toEqual(["a=latest.js", "b=latest.js"]);
    expect(r.body.config.quality).toBe("320k");
    expect(r.body.config.enabled1).toBe(true);
    // 未在 default 声明的自定义字段被丢弃(恢复默认语义)
    expect(r.body.config.custom).toBeUndefined();
    // baseUrl 兼容字段仍在
    expect(r.body.config.baseUrl).toBe("");
    const row = sqlite.prepare("SELECT config FROM plugins WHERE id=?").get(PID) as any;
    const stored = JSON.parse(row.config);
    expect(stored.sources).toEqual(["a=latest.js", "b=latest.js"]);
  });

  it("重置不改动 enabled 与 version", async () => {
    insertRow({ manifest: MANIFEST, config: { quality: "flac" }, enabled: 0, version: "9.9.9" });
    await call("PUT", `/v1/plugins/${PID}/reset-config`);
    const row = sqlite.prepare("SELECT enabled, version FROM plugins WHERE id=?").get(PID) as any;
    expect(row.enabled).toBe(0);
    expect(row.version).toBe("9.9.9");
  });

  it("无 configSchema 的插件返回 400", async () => {
    insertRow({ manifest: { ...MANIFEST, configSchema: [] }, config: {} });
    const r = await call("PUT", `/v1/plugins/${PID}/reset-config`);
    expect(r.status).toBe(400);
  });
});
