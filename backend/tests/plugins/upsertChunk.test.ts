// ==================== P2-2 大 upsert 分块(影子暂存表 + 原子切换)回归 ====================
// 走真实外置插件沙箱 → host.playlists.upsert / replaceEntries → 宿主真实 SQLite 路径:
//   - 小批量(≤500)仍走原单事务路径,行为零变化(匹配行 id 稳定/未匹配旧行删除);
//   - 超阈值(620 条)走分块路径:分块写影子暂存表 + 单事务原子切换,顺序/位置/匹配行 id 正确;
//   - 切换阶段失败(外键约束)→ 整事务回滚,旧数据原样,残留暂存行下次写入被清理;
//   - replaceEntries 同样受益并保留既有歌单元数据;
//   - MF_PLUGIN_UPSERT_CHUNK 阈值钳制。
import "./_env.js";

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import { db, sqlite, initDatabase } from "../../src/db/index.js";
import { users, songs } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import {
  discoverExternalPlugins,
  playlistUpsertChunkSize,
  PLAYLIST_UPSERT_CHUNK_DEFAULT,
} from "../../src/plugins/discovery.js";
import { getPlugin } from "../../src/plugins/registry.js";
import { TMP_DATA_DIR } from "./_env.js";

const U = Math.random().toString(36).slice(2, 8);
const PLUGIN_ID = `chunk-test-${U}`;
const PLUGIN_DIR = path.join(TMP_DATA_DIR, "plugins", PLUGIN_ID);

const SEED = [
  { songId: "s1" },
  { externalSongId: "ext-keep", externalTitle: "外部保留", externalArtist: "A" },
  { externalSongId: "ext-drop", externalTitle: "将被删除", externalArtist: "B" },
];

// 620 条(>默认阈值 500):匹配 s1 与 ext-keep + 618 条新外部占位
const BIG: any[] = [
  { songId: "s1" },
  { externalSongId: "ext-keep", externalTitle: "外部保留-更新", externalArtist: "A", externalDuration: 1000 },
];
for (let i = 0; i < 618; i++) {
  BIG.push({ externalSongId: `big-ext-${i}`, externalTitle: `外部曲${i}`, externalArtist: "歌姬" });
}

// 601 条:末条引用不存在的 song(外键失败) → 切换事务必失败
const BIG_FAIL: any[] = [];
for (let i = 0; i < 600; i++) {
  BIG_FAIL.push({ externalSongId: `bad-ext-${i}`, externalTitle: `坏${i}` });
}
BIG_FAIL.push({ songId: "missing-song-id" });

const REPLACE: any[] = [{ songId: "s2" }];
for (let i = 0; i < 599; i++) {
  REPLACE.push({ externalSongId: `rep-ext-${i}`, externalTitle: `替换${i}` });
}

beforeAll(async () => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "dev";
  initDatabase();
  // admin 用户(upsertPluginPlaylist 的 owner 取首个 admin)
  if (!db.select().from(users).where(eq(users.username, "adminx")).get()) {
    db.insert(users)
      .values({ id: "u-admin", username: "adminx", password: "", salt: "", subsonicSalt: "", isAdmin: 1, isActive: 1 })
      .run();
  }
  // 本地曲:s1..s4(供 songId 匹配/外键)
  for (const id of ["s1", "s2", "s3", "s4"]) {
    db.delete(songs).where(eq(songs.id, id)).run();
    db.insert(songs).values({ id, title: `曲${id}`, artist: "本地人", path: `/x/${id}.mp3`, coverArt: null }).run();
  }
  fs.mkdirSync(PLUGIN_DIR, { recursive: true });
  const indexJs = `
    globalThis.__mfPlugin = {
      manifest: {
        id: ${JSON.stringify(PLUGIN_ID)}, name: "Chunk Test", version: "1.0.0", type: "recommender",
        capabilities: ["dailyPlaylist"], playlistPolicy: "shared-source", configSchema: [],
        permissions: ["net","storage","songs:read","songs:write","playlists:read","playlists:write"],
        jobs: [
          { method: "seed", cron: "5 4 * * *" },
          { method: "big", cron: "6 4 * * *" },
          { method: "bigFail", cron: "7 4 * * *" },
          { method: "bigReplace", cron: "8 4 * * *" },
          { method: "small", cron: "9 4 * * *" },
        ],
      },
      create(host) {
        const SEED = ${JSON.stringify(SEED)};
        const BIG = ${JSON.stringify(BIG)};
        const BIG_FAIL = ${JSON.stringify(BIG_FAIL)};
        const REPLACE = ${JSON.stringify(REPLACE)};
        const pidOf = (o) => String((o && o.pid) || "pl-chunk");
        return {
          async runDailyJob() { return "ok"; },
          async seed(o) {
            await host.playlists.upsert(pidOf(o), { name: "大歌单", entries: SEED, skipAutoMatch: true });
            return "ok";
          },
          async big(o) {
            await host.playlists.upsert(pidOf(o), { name: "大歌单", entries: BIG, skipAutoMatch: true });
            return "ok";
          },
          async bigFail(o) {
            const r = await host.playlists.upsert(pidOf(o), { name: "大歌单", entries: BIG_FAIL, skipAutoMatch: true });
            // 宿主异常以信封 {ok:false, error} 返回(不 reject 插件 promise),此处主动抛出便于断言
            if (r && r.ok === false) throw new Error((r.error && r.error.message) || "upsert failed");
            return "ok";
          },
          async bigReplace(o) {
            await host.playlists.replaceEntries(pidOf(o), REPLACE);
            return "ok";
          },
          async small(o) {
            await host.playlists.upsert(pidOf(o), { name: "大歌单", entries: [{ songId: "s1" }], skipAutoMatch: true });
            return "ok";
          },
        };
      }
    };`;
  fs.writeFileSync(path.join(PLUGIN_DIR, "index.js"), indexJs, "utf8");
  fs.writeFileSync(
    path.join(PLUGIN_DIR, "plugin.json"),
    JSON.stringify({
      id: PLUGIN_ID,
      name: "Chunk Test",
      version: "1.0.0",
      type: "recommender",
      capabilities: ["dailyPlaylist"],
      playlistPolicy: "shared-source",
      configSchema: [],
      permissions: ["net", "storage", "songs:read", "songs:write", "playlists:read", "playlists:write"],
      jobs: [
        { method: "seed", cron: "5 4 * * *" },
        { method: "big", cron: "6 4 * * *" },
        { method: "bigFail", cron: "7 4 * * *" },
        { method: "bigReplace", cron: "8 4 * * *" },
        { method: "small", cron: "9 4 * * *" },
      ],
    }),
    "utf8",
  );
  const loaded = await discoverExternalPlugins(process.env.APP_VERSION || "dev");
  expect(loaded).toBeGreaterThanOrEqual(1);
  expect(getPlugin(PLUGIN_ID)).toBeTruthy();
});

afterAll(() => {
  try { fs.rmSync(PLUGIN_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
});

function rowsOf(pid: string) {
  return sqlite
    .prepare(
      "SELECT id, song_id, position, playable, external_song_id, external_title, external_duration, unavailable_reason FROM playlist_songs WHERE playlist_id = ? ORDER BY position, id",
    )
    .all(pid) as any[];
}
function stageCount(pid: string): number {
  return Number((sqlite.prepare("SELECT COUNT(*) AS n FROM playlist_songs_stage WHERE playlist_id = ?").get(pid) as any)?.n || 0);
}
function pidOf(tag: string): string {
  return `pl-chunk-${U}-${tag}`;
}

describe("P2-2 大 upsert 分块", () => {
  it("小批量(≤500)走原单事务路径:条目/顺序/匹配行 id 稳定,未匹配旧行被删", async () => {
    const pid = pidOf("small");
    const reg = getPlugin(PLUGIN_ID);
    await reg.impl.seed({ pid });
    let rows = rowsOf(pid);
    expect(rows.length).toBe(3);
    expect(rows.map((r) => r.position)).toEqual([0, 1, 2]);
    expect(rows[0].song_id).toBe("s1");
    expect(rows[0].playable).toBe(1);
    expect(rows[1].external_song_id).toBe("ext-keep");
    expect(rows[1].playable).toBe(0);
    const s1Id = rows[0].id;
    const keepId = rows[1].id;
    // 再写一次:匹配行 id 不变
    await reg.impl.seed({ pid });
    rows = rowsOf(pid);
    expect(rows.length).toBe(3);
    expect(rows.find((r) => r.song_id === "s1").id).toBe(s1Id);
    expect(rows.find((r) => r.external_song_id === "ext-keep").id).toBe(keepId);
    // 只写 1 条 → 其余旧行被删除,匹配行 id 仍保留
    await reg.impl.small({ pid });
    rows = rowsOf(pid);
    expect(rows.length).toBe(1);
    expect(rows[0].song_id).toBe("s1");
    expect(rows[0].id).toBe(s1Id);
    expect(stageCount(pid)).toBe(0);
  });

  it("超过阈值(620 条)走分块路径:顺序/位置/匹配行 id/删旧行正确,暂存表清空", async () => {
    const pid = pidOf("big");
    const reg = getPlugin(PLUGIN_ID);
    await reg.impl.seed({ pid });
    const seedRows = rowsOf(pid);
    const s1Id = seedRows.find((r) => r.song_id === "s1").id;
    const keepId = seedRows.find((r) => r.external_song_id === "ext-keep").id;
    const dropId = seedRows.find((r) => r.external_song_id === "ext-drop").id;

    await reg.impl.big({ pid });

    const rows = rowsOf(pid);
    expect(rows.length).toBe(620);
    expect(rows.map((r) => r.position)).toEqual(Array.from({ length: 620 }, (_, i) => i));
    // 匹配行保留原行 id 并更新字段
    expect(rows[0].id).toBe(s1Id);
    expect(rows[0].song_id).toBe("s1");
    expect(rows[0].playable).toBe(1);
    const keep = rows.find((r) => r.external_song_id === "ext-keep");
    expect(keep.id).toBe(keepId);
    expect(keep.external_title).toBe("外部保留-更新");
    expect(keep.position).toBe(1);
    expect(keep.external_duration).toBe(1000);
    // 未匹配旧行被删除
    expect(rows.some((r) => r.id === dropId)).toBe(false);
    expect(rows.some((r) => r.external_song_id === "ext-drop")).toBe(false);
    // 新增行齐备
    expect(rows.filter((r) => String(r.external_song_id || "").startsWith("big-ext-")).length).toBe(618);
    // 暂存表清空
    expect(stageCount(pid)).toBe(0);
    // 计数刷新(1 首本地可播 + 619 条带标题外部占位)
    const pl = sqlite.prepare("SELECT name, song_count FROM playlists WHERE id = ?").get(pid) as any;
    expect(pl.name).toBe("大歌单");
    expect(pl.song_count).toBe(620);
  });

  it("分块切换阶段失败(外键错误)→ 整事务回滚旧数据原样,残留暂存行下次写入被清理", async () => {
    const pid = pidOf("fail");
    const reg = getPlugin(PLUGIN_ID);
    await reg.impl.seed({ pid });
    const before = rowsOf(pid);
    await expect(reg.impl.bigFail({ pid })).rejects.toThrow();
    const after = rowsOf(pid);
    expect(after).toEqual(before);
    // 分块阶段已提交的暂存行残留(切换事务回滚不会删它们)
    expect(stageCount(pid)).toBeGreaterThan(0);
    // 下一次任意 upsert 开头惰性清理该歌单暂存行
    await reg.impl.small({ pid });
    expect(stageCount(pid)).toBe(0);
    expect(rowsOf(pid).length).toBe(1);
  });

  it("replaceEntries 同样走分块,并保留既有歌单名等元数据", async () => {
    const pid = pidOf("replace");
    const reg = getPlugin(PLUGIN_ID);
    await reg.impl.seed({ pid });
    // 模拟既有歌单已被改名/改描述:replaceEntries 不得用默认值覆盖
    sqlite.prepare("UPDATE playlists SET name = ?, comment = ? WHERE id = ?").run("自定义歌单名", "自定义描述", pid);
    await reg.impl.bigReplace({ pid });
    const rows = rowsOf(pid);
    expect(rows.length).toBe(600);
    expect(rows[0].song_id).toBe("s2");
    expect(rows[0].position).toBe(0);
    expect(rows.filter((r) => String(r.external_song_id || "").startsWith("rep-ext-")).length).toBe(599);
    expect(stageCount(pid)).toBe(0);
    const pl = sqlite.prepare("SELECT name, comment FROM playlists WHERE id = ?").get(pid) as any;
    expect(pl.name).toBe("自定义歌单名");
    expect(pl.comment).toBe("自定义描述");
  });

  it("playlistUpsertChunkSize:默认 500;环境变量钳制 100~2000;非法回落默认", () => {
    const old = process.env.MF_PLUGIN_UPSERT_CHUNK;
    try {
      delete process.env.MF_PLUGIN_UPSERT_CHUNK;
      expect(PLAYLIST_UPSERT_CHUNK_DEFAULT).toBe(500);
      expect(playlistUpsertChunkSize()).toBe(500);
      process.env.MF_PLUGIN_UPSERT_CHUNK = "50";
      expect(playlistUpsertChunkSize()).toBe(100);
      process.env.MF_PLUGIN_UPSERT_CHUNK = "99999";
      expect(playlistUpsertChunkSize()).toBe(2000);
      process.env.MF_PLUGIN_UPSERT_CHUNK = "250";
      expect(playlistUpsertChunkSize()).toBe(250);
      process.env.MF_PLUGIN_UPSERT_CHUNK = "abc";
      expect(playlistUpsertChunkSize()).toBe(500);
    } finally {
      if (old === undefined) delete process.env.MF_PLUGIN_UPSERT_CHUNK;
      else process.env.MF_PLUGIN_UPSERT_CHUNK = old;
    }
  });
});
