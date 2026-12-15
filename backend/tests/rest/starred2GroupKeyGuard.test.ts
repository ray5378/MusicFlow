// getStarred2 组内多源查询的治本守卫(2026-12-08)。
//
// 背景:240 生产 15min 采样发现 4 次切歌被 /rest/getStarred2 慢请求(4~6s)拖住。
// 根因 = 组成员行查询 inArray(songs.groupId, ...) 在 15 万行 songs 表上走
// SCAN 全表扫(无 group_id 索引),三个并发收藏页请求叠加放大到 4~6s。
// 修复 = 用已建索引的 group_key 先筛候选,再 group_id 精确过滤。
//
// 守卫三条不变式:
//   1) 走索引:EXPLAIN QUERY PLAN 不再出现 "SCAN songs"(防止回退到全表扫);
//   2) 精确:共享 group_key 但 group_id 不同的行不得混入 sources(否则污染展示);
//   3) 完整:同 group 的多源行必须全部合并出来(零漏)。
import "../plugins/_env.js";

import { describe, it, expect, beforeAll } from "vitest";
import { Hono } from "hono";
import md5 from "md5";
import { db, initDatabase, encryptPassword, sqlite } from "../../src/db/index.js";
import { users, songs } from "../../src/db/schema.js";
import { authMiddleware } from "../../src/middleware/auth.js";
import { restRoutes } from "../../src/routes/rest/index.js";

const app = new Hono();
app.use("/rest/*", authMiddleware);
app.route("/rest", restRoutes);

const PLAIN = "hunter2";
const CLIENT_SALT = "clientsalt123";
const authQS = () => `u=alice&t=${md5(PLAIN + CLIENT_SALT)}&s=${CLIENT_SALT}`;
async function get(path: string) {
  const res = await app.request(`${path}${path.includes("?") ? "&" : "?"}${authQS()}`);
  return { res, body: await res.json().catch(() => null) };
}
const sr = (r: any) => r?.body?.["subsonic-response"] ?? null;

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  db.insert(users).values({
    id: "u1", username: "alice", password: "", salt: "salt", subsonicSalt: "subsalt",
    passEnc: encryptPassword(PLAIN), isAdmin: 1, isActive: 1, email: "a@b.c",
  }).run();
  // 关键构造:
  //  - mA1/mA2 同 group_id=gA、同 group_key=kA → 应合并进主行的 sources
  //  - mB1 与主行共享 group_key=kA 但 group_id=gB → 绝不能混入(否则污染)
  db.insert(songs).values([
    { id: "gmA", title: "Group A", artist: "X", duration: 100, path: "l:s:/a.mp3", suffix: "mp3", type: "local", groupId: "gA", groupKey: "kA" },
    { id: "gmB", title: "Group B", artist: "Y", duration: 100, path: "l:s:/b.mp3", suffix: "mp3", type: "local", groupId: "gB", groupKey: "kA" },
    // 真实数据规律(240 全库验证):同 group_id 内 group_key 恒一致,故 gA 组成员都是 kA。
    { id: "gmC", title: "Group C", artist: "Z", duration: 100, path: "l:s:/c.mp3", suffix: "mp3", type: "local", groupId: "gA", groupKey: "kA" },
    { id: "plain", title: "Plain", artist: "P", duration: 60, path: "l:s:/p.mp3", suffix: "mp3", type: "local" },
  ]).run();
});

describe("getStarred2 组内多源:group_key 索引 + group_id 精确过滤", () => {
  it("共享 group_key 但不同 group_id 的行不混入 sources(精确过滤)", async () => {
    await get("/rest/star?id=gmA");
    const r = await get("/rest/getStarred2");
    const song = sr(r)?.starred2?.song?.find((s: any) => s.id === "gmA");
    expect(song).toBeTruthy();
    const sourceIds = (song.sources ?? []).map((s: any) => s.id);
    // gA 组成员 = gmA + gmC;gmB 虽同 key(kA)但 id 不同(gB),不得混入。
    expect(sourceIds).toContain("gmC");
    expect(sourceIds).not.toContain("gmB");
    await get("/rest/unstar?id=gmA");
  });

  it("组合查询走 group_key/group_id 索引,不再 SCAN songs", () => {
    // 与实现一致的两条件查询;守卫防未来回退成裸 group_id 全表扫。
    // 用多值占位符(贴近生产 29 个 key),确保 SQLite 仍选索引而非扫描。
    // 2026-12-16(B1):新增 idx_songs_group_id_type(group_id,type) 后,规划器在
    // 「group_key IN + group_id IN」两条件间可能改选 group_id 索引 —— 两者都能避免
    // 全表扫描且精确过滤,故守卫接受任一;仍禁止 SCAN songs。
    const keys = ["kA", "kA2", "kA3", "kA4", "kA5"];
    const ids = ["gA", "gA2", "gA3", "gA4", "gA5"];
    const plan = sqlite.prepare(
      `EXPLAIN QUERY PLAN SELECT * FROM songs WHERE group_key IN (${keys.map(() => "?").join(",")}) AND group_id IN (${ids.map(() => "?").join(",")})`,
    ).all(...keys, ...ids) as any[];
    const detail = plan.map((p) => p.detail).join(" | ");
    expect(detail).toMatch(/idx_songs_group_(?:key|id_type)/);
    expect(detail).not.toContain("SCAN songs");
  });

  it("无 groupKey 的历史行仍能返回主行(不因缺 key 丢数据)", async () => {
    await get("/rest/star?id=plain");
    const r = await get("/rest/getStarred2");
    expect(sr(r)?.starred2?.song?.map((s: any) => s.id)).toContain("plain");
    await get("/rest/unstar?id=plain");
  });
});
