// 导入封面去重（2026-12-26 L9/D15 调整后）：
// 在线导入的搜索结果封面改为「待验证候选」——导入时**不下载不落盘不写库**，
// 只按 songId 登记候选 URL + 候选元数据证据；等该歌曲首次音频判官通过后，
// 再用候选元数据过 L1 才缓存/写库（covers.consumePendingCover）。
// MUST be the first import: re-exports the isolated DATA_DIR env for this file.
import "../plugins/_env.js";

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import { initDatabase, db, sqlite } from "../../src/db/index.js";
import { songs, users } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { registerPlugin, unregisterPlugin } from "../../src/plugins/registry.js";
import { importOnlineSongs } from "../../src/services/source/online/service.js";
import { getDataDir } from "../../src/utils/env.js";
import { clearPendingCover, getPendingCover } from "../../src/services/contentJudge/anchor.js";

const PROVIDER = "cover-dedup";
const USER = "cover-dedup-user";
const ONLINE_DIR = path.join(getDataDir(), "online-covers");

const manifestOf = {
  id: PROVIDER,
  name: PROVIDER,
  version: "1.0.0",
  type: "source",
  capabilities: ["search", "stream"],
  platforms: ["netease"],
  configSchema: [],
  permissions: ["net"],
} as const;

const provider = {
  id: PROVIDER,
  manifest: manifestOf,
  search: async () => ({ songs: [] }),
  streamUrl: () => "http://gm:18080/music/download",
};

const SHARED_COVER = "https://example.com/shared-cover.jpg";
const IMAGE_BYTES = Buffer.from(Array(256).fill(0xaa));

const realFetch = globalThis.fetch;
beforeAll(() => {
  initDatabase();
  registerPlugin(manifestOf as any, provider);
  sqlite.prepare(`
    INSERT INTO plugins (id, name, version, description, manifest, enabled, config, created_at, updated_at)
    VALUES (?, ?, '1.0.0', '', ?, 1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET enabled = 1, config = excluded.config, manifest = excluded.manifest
  `).run(PROVIDER, PROVIDER, JSON.stringify(manifestOf), JSON.stringify({}), new Date().toISOString(), new Date().toISOString());
  db.insert(users).values({ id: USER, username: "cover-dedup", password: "x", salt: "x", subsonicSalt: "x" }).run();
  globalThis.fetch = (async () => ({ ok: true, arrayBuffer: async () => IMAGE_BYTES })) as any;
});

afterAll(() => {
  globalThis.fetch = realFetch;
  const rows = db.select().from(songs).where(eq(songs.pluginEntry, PROVIDER)).all();
  for (const r of rows) clearPendingCover(r.id);
  sqlite.prepare("DELETE FROM songs WHERE plugin_entry = ?").run(PROVIDER);
  sqlite.prepare("DELETE FROM users WHERE id = ?").run(USER);
  sqlite.prepare("DELETE FROM plugins WHERE id = ?").run(PROVIDER);
  unregisterPlugin(PROVIDER);
});

describe("importOnlineSongs — 导入封面只登记待验证候选，不直接下载/写库", () => {
  it("每首歌登记独立待验证候选（带候选元数据证据），不落 online-covers、不写 cover_art", async () => {
    const res = await importOnlineSongs(PROVIDER, [
      { id: "d1", source: "netease", name: "歌1", artist: "封面歌手", album: "封面专辑", duration: 180, cover: SHARED_COVER },
      { id: "d2", source: "netease", name: "歌2", artist: "封面歌手", album: "封面专辑", duration: 200, cover: SHARED_COVER },
      { id: "d3", source: "netease", name: "歌3", artist: "封面歌手", album: "封面专辑", duration: 210, cover: SHARED_COVER },
    ], { gate: "skip" });

    expect(res.added).toBe(3);
    expect(res.failed).toBe(0);

    const rows = db.select().from(songs).where(eq(songs.pluginEntry, PROVIDER)).all();
    expect(rows.length).toBe(3);
    for (const s of rows) {
      expect((s as any).coverArt || null).toBeNull();
      const pending = getPendingCover(s.id);
      expect(pending?.url).toBe(SHARED_COVER);
      expect(pending?.evidence.title).toBeTruthy();
      expect(pending?.evidence.artist).toBe("封面歌手");
      expect(pending?.evidence.album).toBe("封面专辑");
    }
    // 未经过首次判官通过，不得落盘任何在线封面文件
    if (fs.existsSync(ONLINE_DIR)) {
      expect(fs.readdirSync(ONLINE_DIR)).toHaveLength(0);
    }
  });
});
