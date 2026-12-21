// 批量优化:crossVerifySongs 库内优先短路 + matchUnmatchedPlaylistEntries 负缓存
import "../plugins/_env.js";

import { describe, it, expect, beforeEach, vi } from "vitest";
import { sqlite } from "../../src/db/index.js";

const H = vi.hoisted(() => ({
  importOnlineSong: vi.fn(async () => ({ success: true, songId: "s-new", deduped: false }) as any),
  importOnlineSongs: vi.fn(async () => ({ added: 0, deduped: 0, failed: 0, songs: [] as any[] }) as any),
  matchSongsToLibrary: vi.fn((): (string | null)[] => []),
  batchConcurrency: vi.fn(() => 1),
  sleepBetweenBatch: vi.fn(async () => {}),
  refreshPlaylistCounts: vi.fn(),
}));

vi.mock("../../src/services/source/online/service.js", async (io) => ({
  ...(await io<any>()),
  importOnlineSong: H.importOnlineSong,
  importOnlineSongs: H.importOnlineSongs,
}));
vi.mock("../../src/services/plugin/libraryMatch.js", async (io) => ({
  ...(await io<any>()),
  matchSongsToLibrary: H.matchSongsToLibrary,
}));
vi.mock("../../src/services/plugin/batchPacer.js", async (io) => ({
  ...(await io<any>()),
  batchConcurrency: H.batchConcurrency,
  sleepBetweenBatch: H.sleepBetweenBatch,
}));
vi.mock("../../src/services/covers.js", async (io) => ({
  ...(await io<any>()),
  runCoverBackfill: vi.fn(async () => ({}) as any),
}));
vi.mock("../../src/services/plugin/shared.js", async (io) => ({
  ...(await io<any>()),
  refreshPlaylistCounts: H.refreshPlaylistCounts,
}));

import { crossVerifySongs, matchUnmatchedPlaylistEntries } from "../../src/services/source/online/match.js";
import { resetSearchNegativeCache } from "../../src/services/source/online/searchNegativeCache.js";
import { resetSharedMatchCacheForTest } from "../../src/services/smartShuffle/matchSharedCache.js";

const iso = () => new Date().toISOString();
let seq = 0;
function seedPlaylist(id: string) {
  const owner = sqlite.prepare("SELECT id FROM users WHERE is_admin = 1 LIMIT 1").get() as any;
  if (!owner) {
    sqlite.prepare("INSERT INTO users (id, username, password, salt, subsonic_salt, is_admin) VALUES (?,?,?,?,?,1)").run("u-opt", "opt-admin", "x", "x", "x");
  }
  const oid = (sqlite.prepare("SELECT id FROM users WHERE is_admin = 1 LIMIT 1").get() as any).id;
  sqlite.prepare("INSERT INTO playlists (id, name, owner_id, created_at, updated_at) VALUES (?,?,?,?,?)")
    .run(id, `歌单-${id}`, oid, iso(), iso());
}
function addEntry(playlistId: string, over: Record<string, any> = {}): number {
  const r = sqlite.prepare(
    `INSERT INTO playlist_songs
       (playlist_id, song_id, position, playable, external_song_id, external_title, external_artist, external_album, external_duration)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  ).run(
    playlistId,
    over.songId ?? null,
    over.position ?? 0,
    over.playable ?? 0,
    over.externalSongId ?? null,
    over.externalTitle ?? null,
    over.externalArtist ?? null,
    over.externalAlbum ?? null,
    over.externalDuration ?? null,
  );
  return Number(r.lastInsertRowid);
}

function cand(over: Record<string, any> = {}) {
  return { id: "c1", source: "qq", name: "歌", artist: "歌手", album: "专辑", duration: 200, ...over } as any;
}
function provByQuery(map: Record<string, any[]>) {
  return {
    search: vi.fn(async (_cfg: any, params: any) => ({ songs: map[String(params?.query || "")] || [] })),
  } as any;
}

beforeEach(() => {
  H.matchSongsToLibrary.mockReset().mockReturnValue([]);
  H.importOnlineSongs.mockReset().mockResolvedValue({ added: 0, deduped: 0, failed: 0, songs: [] });
  H.sleepBetweenBatch.mockClear();
  resetSearchNegativeCache();
  resetSharedMatchCacheForTest();
});

describe("crossVerifySongs 库内优先短路", () => {
  it("库内已有的输入直接返回 libraryHits,不消耗在线搜索;其余仍在线核实", async () => {
    H.matchSongsToLibrary.mockReturnValue(["s-local", null]);
    const p = provByQuery({ "在线 人": [cand({ id: "good", name: "在线", artist: "人", album: "A" })] });
    const inputs = [
      { id: "u1", source: "qq", name: "库内", artist: "人", album: "A", duration: 200 },
      { id: "u2", source: "qq", name: "在线", artist: "人", album: "A", duration: 200 },
    ];
    const r = await crossVerifySongs("prov", {}, p, inputs as any, { interactive: true });

    expect(p.search).toHaveBeenCalledTimes(1);
    expect(p.search.mock.calls[0][1]).toEqual({ query: "在线 人" });
    expect(r.verified.length).toBe(1);
    expect(r.verified[0].id).toBe("good");
    expect(r.rejected).toBe(0);
    expect(r.libraryHits).toEqual(["s-local", null]);
    expect(r.verifiedAt).toEqual([1]);
  });

  it("全部库内命中时不发起任何在线搜索且 rejected=0", async () => {
    H.matchSongsToLibrary.mockReturnValue(["s-1"]);
    const p = provByQuery({});
    const r = await crossVerifySongs("prov", {}, p, [cand({ id: "u1", name: "库", artist: "人" })], { interactive: true });
    expect(p.search).not.toHaveBeenCalled();
    expect(r.verified).toEqual([]);
    expect(r.rejected).toBe(0);
    expect(r.libraryHits).toEqual(["s-1"]);
  });

  it("空数组保持原返回形状(向后兼容严格相等断言)", async () => {
    const p = provByQuery({});
    const r = await crossVerifySongs("prov", {}, p, []);
    expect(r).toEqual({ verified: [], rejected: 0 });
  });
});

describe("matchUnmatchedPlaylistEntries 负缓存", () => {
  it("带 externalSongId 的占位搜索无命中后记负缓存,下次同条目跳过搜索;bypass 可强制重搜", async () => {
    const pid = `pl-nc-${++seq}`;
    seedPlaylist(pid);
    const e = addEntry(pid, {
      externalSongId: "qq:nc1",
      externalTitle: "缓存失败曲",
      externalArtist: "歌手",
    });
    H.matchSongsToLibrary.mockReturnValue([null]);
    const p = provByQuery({});

    const r1 = await matchUnmatchedPlaylistEntries("prov", {}, p, pid);
    expect(r1.noMatch).toBe(1);
    expect(p.search).toHaveBeenCalledTimes(1);

    const r2 = await matchUnmatchedPlaylistEntries("prov", {}, p, pid);
    expect(r2.noMatch).toBe(1);
    expect(r2.results[0].entryId).toBe(e);
    expect(p.search).toHaveBeenCalledTimes(1); // 负缓存命中跳过在线搜索

    const r3 = await matchUnmatchedPlaylistEntries("prov", {}, p, pid, undefined, undefined, { bypassNegativeCache: true });
    expect(r3.noMatch).toBe(1);
    expect(p.search).toHaveBeenCalledTimes(2);
  });

  it("在线搜索命中后清除负缓存(此前失败,后恢复)", async () => {
    const pid = `pl-nc-${++seq}`;
    seedPlaylist(pid);
    addEntry(pid, { externalSongId: "qq:nc2", externalTitle: "恢复曲", externalArtist: "歌手" });
    H.matchSongsToLibrary.mockReturnValue([null]);
    const empty = provByQuery({});
    await matchUnmatchedPlaylistEntries("prov", {}, empty, pid);
    expect(empty.search).toHaveBeenCalledTimes(1);

    const hit = provByQuery({ "恢复曲 歌手": [cand({ id: "c-hit", name: "恢复曲", artist: "歌手" })] });
    // bypass 强制重搜:在线命中后清除负缓存
    const r2 = await matchUnmatchedPlaylistEntries("prov", {}, hit, pid, undefined, undefined, { bypassNegativeCache: true });
    expect(r2.matched).toBe(0); // 无 import 产物时由 phase2 报 error,但搜索本身已发出
    expect(hit.search).toHaveBeenCalledTimes(1);

    // 负缓存已清除 → 清掉共享匹配缓存后,再次不带 bypass 也会重新搜索(而非直接跳过)
    resetSharedMatchCacheForTest();
    await matchUnmatchedPlaylistEntries("prov", {}, hit, pid);
    expect(hit.search).toHaveBeenCalledTimes(2);
  });
});
