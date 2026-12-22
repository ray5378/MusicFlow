// 榜单类插件歌单导入:本地曲库 → go-music-dl → 未命中占位;不再用榜单平台自身搜索入库。
import "../../plugins/_env.js";

import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { db, sqlite } from "../../../src/db/index.js";
import { playlistSongs } from "../../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { registerPlugin, unregisterPlugin } from "../../../src/plugins/registry.js";

const H = vi.hoisted(() => ({
  completeBatch: vi.fn(async () => [] as any[]),
  importOnline: vi.fn(async () => ({ songs: [] as any[], added: 0, deduped: 0, failed: 0 })),
  crossVerify: vi.fn(async () => ({ verified: [] as any[], rejected: 0 })),
  matchLib: vi.fn((): (string | null)[] => []),
}));

vi.mock("../../../src/plugins/discovery.js", () => ({ completeBatchFromSources: H.completeBatch }));
vi.mock("../../../src/services/source/online/service.js", () => ({ importOnlineSongs: H.importOnline }));
vi.mock("../../../src/services/source/online/match.js", () => ({ crossVerifySongs: H.crossVerify }));
vi.mock("../../../src/services/plugin/libraryMatch.js", () => ({ matchSongsToLibrary: H.matchLib }));
vi.mock("../../../src/services/plugin/batchPacer.js", () => ({
  markInteractiveStart: () => {},
  markInteractiveEnd: () => {},
  acquireBatchLock: async () => () => {},
  sleepBetweenBatch: async () => {},
  batchConcurrency: () => 1,
  interactiveConcurrency: () => 1,
}));
vi.mock("../../../src/services/memory/reclaim.js", () => ({ touch: () => {} }));

import { importRemotePlaylistLike } from "../../../src/services/plugin/remoteImport.js";

const CHART_ID = "test-chart-rec";

function seed() {
  sqlite.prepare(
    "INSERT OR IGNORE INTO users (id, username, password, salt, subsonic_salt, is_admin) VALUES (?,?,?,?,?,0)",
  ).run("u-chart", "chart-user", "x", "x", "x");
  sqlite.prepare(
    "DELETE FROM playlist_songs WHERE playlist_id IN (SELECT id FROM playlists WHERE source_url LIKE 'playlist://apple/pl-chart-%')",
  ).run();
  sqlite.prepare("DELETE FROM playlists WHERE source_url LIKE 'playlist://apple/pl-chart-%'").run();
  for (const [id, title, path, type] of [
    ["lib-chart-1", "库内曲", "/tmp/lib-chart-1", "local"],
    ["gmdl-chart-1", "gmdl曲", "web:src:/tmp/gmdl-chart-1", "web"],
  ] as const) {
    sqlite.prepare("DELETE FROM songs WHERE id = ?").run(id);
    sqlite.prepare("INSERT INTO songs (id, title, artist, album, duration, path, type) VALUES (?,?,?,?,?,?,?)")
      .run(id, title, "人", "A", 200, path, type);
  }
}

registerPlugin({
  id: CHART_ID,
  name: "Test Chart",
  version: "1.0.0",
  type: "recommender",
  capabilities: ["localPlatformRecommend", "playlistSearch", "playlistSongs"],
  permissions: [],
  configSchema: [],
} as any, {});

afterAll(() => unregisterPlugin(CHART_ID));

beforeEach(() => {
  seed();
  H.completeBatch.mockReset().mockResolvedValue([]);
  H.importOnline.mockReset().mockResolvedValue({ songs: [], added: 0, deduped: 0, failed: 0 });
  H.crossVerify.mockReset().mockResolvedValue({ verified: [], rejected: 0 });
  H.matchLib.mockReset().mockReturnValue([]);
});

const list = [
  { id: "a1", source: "apple", name: "库内曲", artist: "人", album: "A", duration: 200 },
  { id: "a2", source: "apple", name: "gmdl曲", artist: "人", album: "A", duration: 180 },
  { id: "a3", source: "apple", name: "没命中", artist: "某人", album: "B", duration: 123 },
];

function input() {
  return {
    providerId: CHART_ID,
    plugin: { playlistSongs: async () => ({ songs: list }) },
    config: {},
    userId: "u-chart",
    source: "apple",
    id: "pl-chart-1",
    name: "Apple榜单",
    sourceUrl: "playlist://apple/pl-chart-1",
  };
}

describe("榜单类插件歌单导入", () => {
  it("本地命中 → gmdl 命中 → 未命中占位,不使用榜单平台自身搜索入库", async () => {
    H.matchLib.mockReturnValue(["lib-chart-1", null, null]);
    H.completeBatch.mockResolvedValue([
      { songId: "gmdl-chart-1" },
      { songId: null },
    ]);

    const r = await importRemotePlaylistLike(input() as any);

    expect(H.crossVerify).not.toHaveBeenCalled();
    expect(H.importOnline).not.toHaveBeenCalled();
    expect(H.completeBatch).toHaveBeenCalledTimes(1);
    const reqs = H.completeBatch.mock.calls[0][0] as any[];
    expect(reqs).toHaveLength(2);
    expect(reqs[0]).toMatchObject({
      title: "gmdl曲", artist: "人", album: "A", duration: 180,
      sourceId: "go-music-dl", source: "apple", remoteId: "a2",
    });
    expect(reqs[1]).toMatchObject({ title: "没命中", sourceId: "go-music-dl", source: "apple", remoteId: "a3" });

    expect(r.success).toBe(true);
    expect(r.trackCount).toBe(3);
    expect(r.libraryMatched).toBe(1);
    expect(r.gmdlMatched).toBe(1);
    expect(r.unmatched).toBe(1);
    expect(r.added).toBe(2);

    const rows = db.select().from(playlistSongs).where(eq(playlistSongs.playlistId, r.playlistId)).all() as any[];
    rows.sort((a, b) => Number(a.position) - Number(b.position));
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ songId: "lib-chart-1", playable: 1, externalTitle: "库内曲" });
    expect(rows[1]).toMatchObject({ songId: "gmdl-chart-1", playable: 1, externalTitle: "gmdl曲" });
    expect(rows[2]).toMatchObject({
      songId: null,
      playable: 0,
      externalSongId: "apple:a3",
      externalTitle: "没命中",
      externalArtist: "某人",
      externalAlbum: "B",
      externalDuration: 123000,
      unavailableReason: "曲库中未找到",
    });
  });

  it("gmdl 补全异常时全部未命中仍按占位导入,不抛拒导错误", async () => {
    H.matchLib.mockReturnValue([null, null, null]);
    H.completeBatch.mockRejectedValue(new Error("gmdl down"));

    const r = await importRemotePlaylistLike(input() as any);
    expect(r.success).toBe(true);
    expect(r.trackCount).toBe(3);
    expect(r.unmatched).toBe(3);
    expect(r.libraryMatched).toBe(0);
    const rows = db.select().from(playlistSongs).where(eq(playlistSongs.playlistId, r.playlistId)).all() as any[];
    expect(rows).toHaveLength(3);
    expect(rows.every((x) => x.songId === null && x.playable === 0 && x.unavailableReason === "曲库中未找到")).toBe(true);
    expect(rows.map((x) => x.externalSongId).sort()).toEqual(["apple:a1", "apple:a2", "apple:a3"]);
  });
});
