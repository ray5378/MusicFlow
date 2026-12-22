// 智能随机配置接口回归:全局默认窗口(默认 7 天)、管理员写/普通用户只读、
// 调小保留期 409 二次确认、保存后立即清理并返回 deleted。
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import { initDatabase, encryptPassword, sqlite } from "../../src/db/index.js";
import { authMiddleware } from "../../src/middleware/auth.js";
import { apiRoutes } from "../../src/routes/api/index.js";
import { registerBuiltinPlugins } from "../../src/plugins/builtins.js";

const app = new Hono();
app.use("/rest/api/*", authMiddleware);
app.route("/rest/api", apiRoutes);

const PLAIN = "hunter2";
const SALT = "clientsalt123";
const authQS = (username: string) => `u=${username}&t=${md5(PLAIN + SALT)}&s=${SALT}`;

async function req(method: string, p: string, username: string, body?: any) {
  const res = await app.request(`/rest/api${p}${p.includes("?") ? "&" : "?"}${authQS(username)}`, {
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

function seedUser(id: string, username: string, admin: number) {
  const now = new Date().toISOString();
  sqlite
    .prepare(
      "INSERT INTO users (id, username, password, salt, subsonic_salt, pass_enc, is_admin, is_active, email, created_at, updated_at, last_active_at) VALUES (?,?,'','s',?,?,?,1,'a@b.c',?,?,?)",
    )
    .run(id, username, SALT, encryptPassword(PLAIN), admin, now, now, now);
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  registerBuiltinPlugins();
  seedUser("u-admin", "alice", 1);
  seedUser("u-normal", "bob", 0);
});

beforeEach(() => {
  sqlite
    .prepare("UPDATE plugins SET config = ? WHERE name = ?")
    .run(JSON.stringify({ defaultDays: 7 }), "core-smart-shuffle");
  sqlite.prepare("DELETE FROM play_history").run();
});

describe("智能随机配置接口", () => {
  it("普通用户只读:GET 返回全局默认窗口/canEdit=false,PUT 一律 403;逐歌单覆盖接口已移除", async () => {
    const get = await req("GET", "/v1/smart-shuffle/settings", "bob");
    expect(get.status, get.text).toBe(200);
    expect(get.body.canEdit).toBe(false);
    expect(get.body.defaultDays).toBe(7);
    expect(get.body.retentionDays).toBe(7);
    expect(get.body.retentionSource).toMatchObject({ type: "default", days: 7 });
    expect(get.body.windows).toBeUndefined();

    const putDefault = await req("PUT", "/v1/smart-shuffle/default-days", "bob", { defaultDays: 30 });
    expect(putDefault.status).toBe(403);
    const putOverride = await req("PUT", "/v1/smart-shuffle/overrides", "bob", {
      playlistId: "pl-daily-local",
      days: 30,
    });
    expect(putOverride.status).toBe(404);
  });

  it("管理员调小保留期需 confirm:true,返回 deleted;调大无需确认", async () => {
    const up = await req("PUT", "/v1/smart-shuffle/default-days", "alice", { defaultDays: 30 });
    expect(up.status, up.text).toBe(200);
    expect(up.body.defaultDays).toBe(30);
    expect(up.body.retentionDays).toBe(30);
    expect(typeof up.body.deleted).toBe("number");

    const downNoConfirm = await req("PUT", "/v1/smart-shuffle/default-days", "alice", { defaultDays: 10 });
    expect(downNoConfirm.status).toBe(409);
    expect(downNoConfirm.body.code).toBe("RETENTION_DECREASE_CONFIRM_REQUIRED");
    expect(downNoConfirm.body.oldRetentionDays).toBe(30);
    expect(downNoConfirm.body.newRetentionDays).toBe(10);
    // 未确认不得落库
    const still = await req("GET", "/v1/smart-shuffle/settings", "alice");
    expect(still.body.defaultDays).toBe(30);

    const downConfirmed = await req("PUT", "/v1/smart-shuffle/default-days", "alice", {
      defaultDays: 10,
      confirm: true,
    });
    expect(downConfirmed.status, downConfirmed.text).toBe(200);
    expect(downConfirmed.body.defaultDays).toBe(10);
    expect(downConfirmed.body.retentionDays).toBe(10);
    expect(typeof downConfirmed.body.deleted).toBe("number");
  });

  it("非法参数被拒绝", async () => {
    const badDays = await req("PUT", "/v1/smart-shuffle/default-days", "alice", { defaultDays: 0 });
    expect(badDays.status).toBe(400);
    const badDays2 = await req("PUT", "/v1/smart-shuffle/default-days", "alice", { defaultDays: "abc" });
    expect(badDays2.status).toBe(400);
  });

  it("调小默认窗口未确认不删历史,确认后立即清理超期播放历史", async () => {
    const old = new Date(Date.now() - 20 * 24 * 3600_000).toISOString();
    const recent = new Date().toISOString();
    const ins = sqlite.prepare("INSERT INTO play_history (user_id, song_id, played_at) VALUES (?,?,?)");
    sqlite
      .prepare(
        "INSERT INTO songs (id, title, artist, album, duration, path, suffix, type, kind, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
      )
      .run("ph-s1", "Song", "Artist", "Album", 200, "l:src:/tmp/ph-s1.mp3", "mp3", "local", "music", recent);
    ins.run("u-admin", "ph-s1", old);
    ins.run("u-admin", "ph-s1", recent);

    // 先调到 30 天,让 20 天前的历史处于保留期内
    const up = await req("PUT", "/v1/smart-shuffle/default-days", "alice", { defaultDays: 30 });
    expect(up.status, up.text).toBe(200);
    expect((sqlite.prepare("SELECT COUNT(*) AS n FROM play_history WHERE user_id = ?").get("u-admin") as any).n).toBe(2);

    // 调小未确认:409 且历史不动
    const downNoConfirm = await req("PUT", "/v1/smart-shuffle/default-days", "alice", { defaultDays: 7 });
    expect(downNoConfirm.status).toBe(409);
    expect((sqlite.prepare("SELECT COUNT(*) AS n FROM play_history WHERE user_id = ?").get("u-admin") as any).n).toBe(2);

    // 确认后立即清理 20 天前的旧历史
    const res = await req("PUT", "/v1/smart-shuffle/default-days", "alice", { defaultDays: 7, confirm: true });
    expect(res.status, res.text).toBe(200);
    expect(res.body.deleted).toBeGreaterThanOrEqual(1);
    const remaining = (sqlite.prepare("SELECT COUNT(*) AS n FROM play_history WHERE user_id = ?").get("u-admin") as any).n;
    expect(remaining).toBe(1);
  });
});
