// 智能随机配置唯一入口(插件配置保存/恢复默认)回归:
// 旧系统设置专用接口已移除;调小保留期(会立即不可逆清理更早播放历史)需 confirm:true,
// 未确认返回 409 且不落库不清理;确认后立即清理超期历史。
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
const PLUGIN_PATH = "/v1/plugins/core-smart-shuffle";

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

function readConfig(): any {
  const row = sqlite.prepare("SELECT config FROM plugins WHERE name = ?").get("core-smart-shuffle") as any;
  return JSON.parse(row.config);
}

function historyCount(userId: string): number {
  return (sqlite.prepare("SELECT COUNT(*) AS n FROM play_history WHERE user_id = ?").get(userId) as any).n;
}

function seedHistoryWithOld(): void {
  const old = new Date(Date.now() - 20 * 24 * 3600_000).toISOString();
  const recent = new Date().toISOString();
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO songs (id, title, artist, album, duration, path, suffix, type, kind, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    )
    .run("ph-s1", "Song", "Artist", "Album", 200, "l:src:/tmp/ph-s1.mp3", "mp3", "local", "music", recent);
  const ins = sqlite.prepare("INSERT INTO play_history (user_id, song_id, played_at) VALUES (?,?,?)");
  ins.run("u-admin", "ph-s1", old);
  ins.run("u-admin", "ph-s1", recent);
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

describe("智能随机配置唯一入口:插件配置保存/恢复默认", () => {
  it("旧系统设置专用接口已移除(GET settings / PUT default-days 均 404)", async () => {
    const get = await req("GET", "/v1/smart-shuffle/settings", "alice");
    expect(get.status).toBe(404);
    const putDefault = await req("PUT", "/v1/smart-shuffle/default-days", "alice", { defaultDays: 30 });
    expect(putDefault.status).toBe(404);
  });

  it("普通用户提交插件配置返回 403", async () => {
    const res = await req("PUT", PLUGIN_PATH, "bob", { config: { defaultDays: 30 } });
    expect(res.status).toBe(403);
  });

  it("管理员保存配置:调大直接成功;调小未确认 409 不落库,confirm:true 后落库并立即清理历史", async () => {
    const up = await req("PUT", PLUGIN_PATH, "alice", { config: { defaultDays: 30, playlistOverrides: { "pl-daily-local": 3 } } });
    expect(up.status, up.text).toBe(200);
    expect(readConfig().defaultDays).toBe(30);
    expect(readConfig().playlistOverrides).toBeUndefined();

    seedHistoryWithOld();
    expect(historyCount("u-admin")).toBe(2);

    const downNoConfirm = await req("PUT", PLUGIN_PATH, "alice", { config: { defaultDays: 10 } });
    expect(downNoConfirm.status).toBe(409);
    expect(downNoConfirm.body.code).toBe("RETENTION_DECREASE_CONFIRM_REQUIRED");
    expect(downNoConfirm.body.oldRetentionDays).toBe(30);
    expect(downNoConfirm.body.newRetentionDays).toBe(10);
    // 未确认:不落库、不清理历史
    expect(readConfig().defaultDays).toBe(30);
    expect(historyCount("u-admin")).toBe(2);

    const downConfirmed = await req("PUT", PLUGIN_PATH, "alice", { config: { defaultDays: 10 }, confirm: true });
    expect(downConfirmed.status, downConfirmed.text).toBe(200);
    expect(readConfig().defaultDays).toBe(10);
    expect(historyCount("u-admin")).toBe(1);
  });

  it("非法参数被拒绝", async () => {
    const badDays = await req("PUT", PLUGIN_PATH, "alice", { config: { defaultDays: 0 } });
    expect(badDays.status).toBe(400);
    const badDays2 = await req("PUT", PLUGIN_PATH, "alice", { config: { defaultDays: "abc" } });
    expect(badDays2.status).toBe(400);
    expect(readConfig().defaultDays).toBe(7);
  });

  it("reset-config 恢复默认 7 天:调小未确认 409 不落库,确认后落库并清理历史", async () => {
    const up = await req("PUT", PLUGIN_PATH, "alice", { config: { defaultDays: 30 } });
    expect(up.status, up.text).toBe(200);
    seedHistoryWithOld();
    expect(historyCount("u-admin")).toBe(2);

    const resetNoConfirm = await req("PUT", `${PLUGIN_PATH}/reset-config`, "alice");
    expect(resetNoConfirm.status).toBe(409);
    expect(resetNoConfirm.body.code).toBe("RETENTION_DECREASE_CONFIRM_REQUIRED");
    expect(resetNoConfirm.body.oldRetentionDays).toBe(30);
    expect(resetNoConfirm.body.newRetentionDays).toBe(7);
    expect(readConfig().defaultDays).toBe(30);
    expect(historyCount("u-admin")).toBe(2);

    const resetConfirmed = await req("PUT", `${PLUGIN_PATH}/reset-config`, "alice", { confirm: true });
    expect(resetConfirmed.status, resetConfirmed.text).toBe(200);
    expect(resetConfirmed.body.config).toEqual({ defaultDays: 7 });
    expect(readConfig().defaultDays).toBe(7);
    expect(historyCount("u-admin")).toBe(1);
  });
});
