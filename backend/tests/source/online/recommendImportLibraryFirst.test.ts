// 批量优化:每日推荐导入库内优先短路(真实 DB + replacePlaylistSongs)
import "../../plugins/_env.js";

import { describe, it, expect, beforeEach, vi } from "vitest";
import { db, sqlite } from "../../../src/db/index.js";
import { playlistSongs } from "../../../src/db/schema.js";
import { eq } from "drizzle-orm";

const H = vi.hoisted(() => ({
  configured: null as any,
  crossVerify: vi.fn(async () => ({ verified: [] as any[], rejected: 0 })),
  importOnline: vi.fn(async () => ({ songs: [] as any[], added: 0, deduped: 0, failed: 0 })),
  matchLib: vi.fn((): (string | null)[] => []),
  coverCalls: [] as any[],
}));

vi.mock("../../../src/plugins/registry.js", async (io) => ({
  ...(await io<any>()),
  getPluginManifest: (id: string) => (id === "gmdl-ri" ? { id, recommendPrefix: "gmdl://recommend/" } : undefined),
  listRegistered: () => [{ manifest: { recommendPrefix: "gmdl://recommend/" } }],
}));
vi.mock("../../../src/services/source/online/index.js", () => ({
  getConfiguredProvider: () => H.configured,
}));
vi.mock("../../../src/services/source/online/service.js", () => ({ importOnlineSongs: H.importOnline }));
vi.mock("../../../src/services/source/online/match.js", () => ({ crossVerifySongs: H.crossVerify }));
vi.mock("../../../src/services/plugin/libraryMatch.js", () => ({ matchSongsToLibrary: H.matchLib }));
vi.mock("../../../src/services/playlistCover.js", () => ({
  cacheRemoteCover: async (url: string, key: string, force?: boolean) => {
    H.coverCalls.push({ url, key, force });
    return null;
  },
  clearPlaylistCoverCache: () => {},
}));
vi.mock("../../../src/services/plugin/batchPacer.js", () => ({
  acquireBatchLock: async () => () => {},
  sleepBetweenBatch: async () => {},
}));

import { importRecommendPlaylist } from "../../../src/services/source/online/recommendImport.js";

function seed() {
  sqlite.prepare(
    "INSERT OR IGNORE INTO users (id, username, password, salt, subsonic_salt, is_admin) VALUES (?,?,?,?,?,0)",
  ).run("u-rec-ri", "rec-ri", "x", "x", "x");
  for (const id of ["lib-1", "web-o2"]) {
    sqlite.prepare("DELETE FROM songs WHERE id = ?").run(id);
    sqlite.prepare("INSERT INTO songs (id, title, artist, album, duration, path, type) VALUES (?,?,?,?,?,?,?)")
      .run(id, `T-${id}`, "A", "Al", 200, `web:src:/tmp/${id}`, "web");
  }
  sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id IN (SELECT id FROM playlists WHERE name = '推荐单')").run();
  sqlite.prepare("DELETE FROM playlists WHERE name = '推荐单'").run();
}

beforeEach(() => {
  seed();
  H.crossVerify.mockReset();
  H.importOnline.mockReset();
  H.matchLib.mockReset().mockReturnValue([]);
  H.coverCalls = [];
  H.configured = null;
});

describe("importRecommendPlaylist 库内优先", () => {
  it("库内已有歌曲直接绑定,不再在线核实/入库;其余在线项正常入库且顺序保持", async () => {
    const original = [
      { id: "u1", source: "qq", name: "库内曲", artist: "人", album: "A", duration: 200 },
      { id: "u2", source: "qq", name: "在线曲", artist: "人", album: "A", duration: 200 },
    ];
    const verifiedOnline = { id: "o2", source: "qq", name: "在线曲", artist: "人", album: "A", duration: 200 };
    H.crossVerify.mockResolvedValue({
      verified: [verifiedOnline],
      rejected: 0,
      libraryHits: ["lib-1", null],
      verifiedAt: [1],
    });
    H.importOnline.mockImplementation(async (_pid: string, list: any[]) => ({
      added: list.length,
      deduped: 0,
      failed: 0,
      songs: list.map((s) => ({ id: `web-${s.id}`, title: s.name, fingerprint: `gmdl-ri:${s.source}:${s.id}` })),
    }));
    H.configured = {
      config: {},
      provider: { playlistSongs: async () => ({ songs: original }) },
    };

    const r = await importRecommendPlaylist("gmdl-ri", { id: "r1", source: "qq", name: "推荐单", cover: "" } as any, { userId: "u-rec-ri" });

    expect(r.success).toBe(true);
    expect(r.trackCount).toBe(2);
    expect(r.added).toBe(1);
    expect(H.importOnline).toHaveBeenCalledTimes(1);
    expect(H.importOnline.mock.calls[0][1].map((s: any) => s.id)).toEqual(["o2"]);

    const rows = db.select().from(playlistSongs).where(eq(playlistSongs.playlistId, r.playlistId!)).all() as any[];
    expect(rows).toHaveLength(2);
    expect(rows[0].songId).toBe("lib-1");
    expect(rows[0].position).toBe(0);
    expect(rows[1].songId).toBe("web-o2");
    expect(rows[1].position).toBe(1);
    expect(rows.every((x) => x.playable === 1)).toBe(true);
  });
});
