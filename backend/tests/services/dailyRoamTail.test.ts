// 覆盖率长尾补充:services/plugin/dailyRoam.ts 的残余分支(每用户副本版)。
//   - 配置读取抛错(registry 层异常)→ 回落默认两张固定源,不冒泡
//   - 存量物理漫游行被改名 → 生成时自愈回「今日漫游」
//   - 插件对象 runDailyJob / generateComboPlaylist 两个入口
//   - 无内容时不写当天日期(保持可重试)
// MUST be the first import: redirects DATA_DIR to an isolated temp dir.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { initDatabase, sqlite } from "../../src/db/index.js";
import { registerBuiltinPlugins } from "../../src/plugins/builtins.js";

vi.mock("../../src/plugins/registry.js", async (imp) => {
  const real: any = await imp();
  return {
    ...real,
    // 模拟 plugins 表读取失败(引擎异常/并发锁)。loadSources 必须吞掉并回落默认。
    getPluginConfig: () => {
      throw new Error("plugins table read failed");
    },
  };
});

import {
  generateRoamPlaylistForUser,
  dailyRoamPlugin,
  ROAM_PLAYLIST_ID,
  ROAM_TAG,
} from "../../src/services/plugin/dailyRoam.js";
import { resetDailyCoverClaims } from "../../src/services/playlistCover.js";
import { physicalPlaylistId } from "../../src/services/smartShuffle/userPlaylists.js";

const UID = "u1";
const ROAM_PHYS = physicalPlaylistId(ROAM_PLAYLIST_ID, UID);
const TODAY_PHYS = physicalPlaylistId("pl-daily-today", UID);
const LOCAL_PHYS = physicalPlaylistId("pl-daily-local", UID);

function seedSongs(n: number) {
  const ins = sqlite.prepare("INSERT OR REPLACE INTO songs (id, title, artist, album, duration, path, suffix, type, kind, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)");
  for (let i = 0; i < n; i++) {
    ins.run(`tail-s${i}`, `Song ${i}`, "Artist", "Album", 200, `l:src:/tmp/tail-s${i}.mp3`, "mp3", "local", "music", new Date().toISOString());
  }
}

function seedUserCopy(id: string, name: string, logicalId: string, from: number, to: number) {
  const now = new Date().toISOString();
  if (!sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(id)) {
    sqlite.prepare(
      "INSERT INTO playlists (id, name, owner_id, is_public, comment, created_at, updated_at, plugin_logical_id, source_plugin) VALUES (?,?,?,0,?,?,?,?,?)",
    ).run(id, name, UID, "", now, now, logicalId, "test-src");
  }
  sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id = ?").run(id);
  const ins = sqlite.prepare("INSERT INTO playlist_songs (playlist_id, song_id, position, playable, created_at) VALUES (?,?,?,1,?)");
  for (let i = from; i < to; i++) ins.run(id, `tail-s${i}`, i - from, now);
}

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  registerBuiltinPlugins();
  const now = new Date().toISOString();
  if (!sqlite.prepare("SELECT id FROM users WHERE id = ?").get(UID)) {
    sqlite.prepare(
      "INSERT INTO users (id, username, password, salt, subsonic_salt, pass_enc, is_admin, is_active, email, created_at, updated_at, last_active_at) VALUES (?,?,'','s','ss','',1,1,'a@b.c',?,?,?)",
    ).run(UID, "roam-admin", now, now, now);
  }
  seedSongs(5);
});

beforeEach(() => {
  resetDailyCoverClaims();
  for (const id of [ROAM_PHYS, TODAY_PHYS, LOCAL_PHYS]) {
    sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id = ?").run(id);
  }
  sqlite.prepare("DELETE FROM playlists WHERE id = ?").run(ROAM_PHYS);
});

describe("dailyRoam 长尾", () => {
  it("读配置抛错 → 回落默认两张固定源,日调度不中断", async () => {
    // 隔离:随机顺序执行时其它用例可能已在曲库补入 tail-s5+;固定回基线 5 首。
    sqlite.prepare("DELETE FROM playlist_songs WHERE song_id LIKE 'tail-s%'").run();
    sqlite.prepare("DELETE FROM songs WHERE id LIKE 'tail-s%'").run();
    seedSongs(5);
    seedUserCopy(TODAY_PHYS, "每日推荐", "pl-daily-today", 0, 3);
    seedUserCopy(LOCAL_PHYS, "本地推荐", "pl-daily-local", 2, 5);
    const r = await generateRoamPlaylistForUser(UID, { force: true });
    expect(r.skipped).toBe(false);
    expect(r.total).toBe(5);
    expect(r.sources).toContain("pl-daily-today");
    expect(r.sources).toContain("pl-daily-local");
  });

  it("存量物理漫游行被改过名 → 生成时自愈回「今日漫游」", async () => {
    const now = new Date().toISOString();
    sqlite.prepare(
      "INSERT INTO playlists (id, name, owner_id, is_public, comment, created_at, updated_at, plugin_logical_id) VALUES (?,?,?,0,?,?,?,?)",
    ).run(ROAM_PHYS, "被改坏的名字", UID, "", now, now, ROAM_PLAYLIST_ID);
    seedUserCopy(TODAY_PHYS, "每日推荐", "pl-daily-today", 0, 2);
    await generateRoamPlaylistForUser(UID, { force: true });
    const row = sqlite.prepare("SELECT name FROM playlists WHERE id = ?").get(ROAM_PHYS) as any;
    expect(row.name).toBe("今日漫游");
  });

  it("插件 runDailyJob / generateComboPlaylist 两个入口可用", async () => {
    seedUserCopy(TODAY_PHYS, "每日推荐", "pl-daily-today", 0, 4);
    const msg = await dailyRoamPlugin.runDailyJob({ force: true });
    expect(msg).toBeTruthy();
    expect(msg).toContain("今日漫游");
    const r = await dailyRoamPlugin.generateComboPlaylist({ force: true });
    expect(r.ok).toBe(true);
  });

  it("无内容时不写当天时间戳(保持可重试)", async () => {
    // 清空全库歌曲,使全库随机补足也无内容
    const backup = sqlite.prepare("SELECT COUNT(*) AS n FROM songs").get() as any;
    try {
      sqlite.prepare("DELETE FROM playlist_songs").run();
      sqlite.prepare("DELETE FROM songs WHERE id LIKE 'tail-s%'").run();
      const r = await generateRoamPlaylistForUser(UID, { force: true });
      expect(r.skipped).toBe(true);
      const row = sqlite.prepare("SELECT comment FROM playlists WHERE id = ?").get(ROAM_PHYS) as any;
      // 没有可用内容时不写 "ROAM_TAG 日期"(否则当天幂等会卡死后续重试)
      expect(String(row?.comment || "")).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    } finally {
      if (backup?.n) seedSongs(20);
    }
  });
});
