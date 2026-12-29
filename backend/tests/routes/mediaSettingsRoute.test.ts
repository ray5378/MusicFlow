// MUST be the first import: redirects DATA_DIR to an isolated temp dir before
// the backend opens its SQLite DB at module-load time.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import { db, initDatabase, encryptPassword } from "../../src/db/index.js";
import { users } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { authMiddleware } from "../../src/middleware/auth.js";
import { apiRoutes } from "../../src/routes/api/index.js";
import { getSetting } from "../../src/services/settings.js";

const app = new Hono();
app.use("/rest/api/*", authMiddleware);
app.route("/rest/api", apiRoutes);

const PLAIN = "hunter2";
const CLIENT_SALT = "clientsalt123";
const authQS = () => `u=alice&t=${md5(PLAIN + CLIENT_SALT)}&s=${CLIENT_SALT}`;

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  if (!db.select().from(users).where(eq(users.username, "alice")).get()) {
    db.insert(users).values({ id: "u1", username: "alice", password: "", salt: "salt", subsonicSalt: "subsalt", passEnc: encryptPassword(PLAIN), isAdmin: 1, isActive: 1, email: "a@b.c" }).run();
  }
});

async function req(method: string, path: string, body?: any) {
  const res = await app.request(`/rest/api/v1${path}?${authQS()}`, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

describe("媒体获取(歌词/封面)设置落库", () => {
  it("封面设置:PUT providerPriority 后 GET 回读一致,写入 cover.* 键(非 covers.*),不写旧 providerId", async () => {
    await req("PUT", "/covers/settings", { providerPriority: ["go-cover"], onDemand: false, persist: false });
    const { body } = await req("GET", "/covers/settings");
    expect(body).toMatchObject({ providerPriority: ["go-cover"], onDemand: false, persist: false });
    // 必须是 cover.* 前缀,与 providers.ts / covers.ts / GET 一致
    expect(getSetting("cover.providerPriority", "")).toBe(JSON.stringify(["go-cover"]));
    expect(getSetting("cover.providerId", "UNSET")).toBe("UNSET");
    expect(getSetting("covers.providerPriority", "SHOULD_NOT_EXIST")).toBe("SHOULD_NOT_EXIST");
    // 复位
    await req("PUT", "/covers/settings", { providerPriority: [], onDemand: true, persist: true });
    const reset = await req("GET", "/covers/settings");
    expect(reset.body).toMatchObject({ providerPriority: [], onDemand: true, persist: true });
  });

  it("歌词设置:PUT providerPriority 后 GET 回读一致", async () => {
    await req("PUT", "/lyrics/settings", { providerPriority: ["go-lyrics"], onDemand: false, persist: true });
    const { body } = await req("GET", "/lyrics/settings");
    expect(body).toMatchObject({ providerPriority: ["go-lyrics"], onDemand: false, persist: true });
    expect(getSetting("lyrics.providerPriority", "")).toBe(JSON.stringify(["go-lyrics"]));
    // 复位
    await req("PUT", "/lyrics/settings", { providerPriority: [], onDemand: true, persist: false });
    const reset = await req("GET", "/lyrics/settings");
    expect(reset.body).toMatchObject({ providerPriority: [], onDemand: true, persist: false });
  });
});
