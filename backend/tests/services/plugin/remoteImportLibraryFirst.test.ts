// 批量优化:歌单/专辑「加入库」库内优先短路(真实 DB + replacePlaylistSongs)
import "../../plugins/_env.js";

import { describe, it, expect, beforeEach, vi } from "vitest";
import { db, sqlite } from "../../../src/db/index.js";
import { playlistSongs, playlists } from "../../../src/db/schema.js";
import { eq } from "drizzle-orm";

const H = vi.hoisted(() => ({
  crossVerify: vi.fn(async () => ({ verified: [] as any[], rejected: 0 })),
  importOnline: vi.fn(async () => ({ songs: [] as any[], added: 0, deduped: 0, failed: 0 })),
  matchLib: vi.fn((): (string | null)[] => []),
}));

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

function seedUserAndSongs() {
  sqlite.prepare(
    "INSERT OR IGNORE INTO users (id, username, password, salt, subsonic_salt, is_admin) VALUES (?,?,?,?,?,0)",
  ).run("u-ri", "ri-user", "x", "x", "x");
  for (const id of ["lib-1", "web-2"]) {
    sqlite.prepare("DELETE FROM songs WHERE id = ?").run(id);
    sqlite.prepare("INSERT INTO songs (id, title, artist, album, duration, path, type) VALUES (?,?,?,?,?,?,?)")
      .run(id, `T-${id}`, "A", "Al", 200, `web:src:/tmp/${id}`, "web");
  }
  sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id LIKE 'pl-ri-%'").run();
  sqlite.prepare("DELETE FROM playlists WHERE id LIKE 'pl-ri-%'").run();
}

beforeEach(() => {
  seedUserAndSongs();
  H.crossVerify.mockReset().mockResolvedValue({ verified: [], rejected: 0 });
  H.importOnline.mockReset().mockResolvedValue({ songs: [], added: 0, deduped: 0, failed: 0 });
  H.matchLib.mockReset().mockReturnValue([]);
});

describe("importRemotePlaylistLike 库内优先短路", () => {
  it("库内已有条目直接绑定,不送入在线核实/入库;在线核实项仍入库并按原顺序写歌单", async () => {
    const original = [
      { id: "u1", source: "qq", name: "库内曲", artist: "人", album: "A", duration: 200 },
      { id: "u2", source: "qq", name: "在线曲", artist: "人", album: "A", duration: 200 },
    ];
    H.crossVerify.mockResolvedValue({
      verified: [{ id: "o2", source: "qq", name: "在线曲", artist: "人", album: "A", duration: 200 }],
      rejected: 0,
      libraryHits: ["lib-1", null],
      verifiedAt: [1],
    });
    H.matchLib.mockReturnValue([null]); // 对 verified 的二次库内匹配:未命中
    H.importOnline.mockResolvedValue({
      songs: [{ id: "web-2", title: "在线曲", fingerprint: "p1:qq:o2" }],
      added: 1, deduped: 0, failed: 0,
    });

    const r = await importRemotePlaylistLike({
      providerId: "p1",
      plugin: { playlistSongs: async () => ({ songs: original }) },
      config: {},
      userId: "u-ri",
      source: "qq",
      id: "pl-id",
      sourceUrl: "playlist://qq/pl-id",
    });

    expect(H.crossVerify).toHaveBeenCalledWith("p1", {}, expect.anything(), original, { interactive: true });
    expect(H.importOnline).toHaveBeenCalledTimes(1);
    const imported = H.importOnline.mock.calls[0][1];
    expect(imported.map((s: any) => s.id)).toEqual(["o2"]);

    expect(r.success).toBe(true);
    expect(r.libraryMatched).toBe(1);
    expect(r.added).toBe(1);
    expect(r.trackCount).toBe(2);
    const rows = db.select().from(playlistSongs).where(eq(playlistSongs.playlistId, r.playlistId)).all() as any[];
    expect(rows).toHaveLength(2);
    expect(rows[0].songId).toBe("lib-1");
    expect(rows[0].position).toBe(0);
    expect(rows[1].songId).toBe("web-2");
    expect(rows[1].position).toBe(1);
    expect(rows.every((x) => x.playable === 1)).toBe(true);
  });
});
