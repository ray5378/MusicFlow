// MUST be first: redirect DATA_DIR before backend opens SQLite at module load.
import "../../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";

const sendToUserMock = vi.hoisted(() => vi.fn());
vi.mock("../../../src/services/ws/index.js", () => ({ sendToUser: sendToUserMock }));

import { sqlite, initDatabase } from "../../../src/db/index.js";
import { registerPlugin, unregisterPlugin } from "../../../src/plugins/registry.js";
import {
  ensureUserPlaylist,
  isUserPlaylistFreshToday,
  physicalPlaylistId,
  readUserPlaylistState,
  markUserPlaylistState,
} from "../../../src/services/smartShuffle/userPlaylists.js";
import { scheduleHomeCardGeneration } from "../../../src/services/smartShuffle/homeFixedCards.js";
import { saveSnapshot } from "../../../src/services/smartShuffle/snapshots.js";

const UID = "u-ensure";
const LOGICAL_A = "pl-ensure-a";
const LOGICAL_B = "pl-ensure-b";
const LOGICAL_C = "pl-ensure-c";
const PLUGIN_A = "ensure-test-a";
const PLUGIN_B = "ensure-test-b";

function manifest(id: string, homeIds: string[]) {
  return {
    id,
    name: id,
    version: "1.0.0",
    type: "recommender",
    capabilities: ["dailyPlaylist"],
    configSchema: [],
    playlistPolicy: "user-scoped",
    homePlaylistIds: homeIds.map((hid) => ({ id: hid })),
  } as any;
}

function enablePlugin(id: string) {
  sqlite
    .prepare(
      "INSERT INTO plugins (id, name, version, description, manifest, enabled, config, created_at, updated_at) VALUES (?,?,?,'','{}',1,'{}',?,?) ON CONFLICT(id) DO UPDATE SET enabled = 1",
    )
    .run(id, id, "1.0.0", new Date().toISOString(), new Date().toISOString());
}

function createCopy(logicalId: string, songIds: string[] = [], pluginId = PLUGIN_A) {
  const id = physicalPlaylistId(logicalId, UID);
  const now = new Date().toISOString();
  sqlite
    .prepare(
      "INSERT OR REPLACE INTO playlists (id, name, owner_id, is_public, comment, created_at, updated_at, plugin_logical_id, source_plugin) VALUES (?,?,?,0,'',?,?,?,?)",
    )
    .run(id, logicalId, UID, now, now, logicalId, pluginId);
  sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id = ?").run(id);
  const ins = sqlite.prepare("INSERT INTO playlist_songs (playlist_id, song_id, position, playable, created_at) VALUES (?,?,?,1,?)");
  songIds.forEach((sid, idx) => ins.run(id, sid, idx, now));
  return id;
}

beforeAll(() => {
  initDatabase();
});

beforeEach(() => {
  sendToUserMock.mockReset();
  sqlite.prepare("DELETE FROM playlist_songs").run();
  sqlite.prepare("DELETE FROM playlists").run();
  sqlite.prepare("DELETE FROM plugin_playlist_user_state").run();
  sqlite.prepare("DELETE FROM plugin_playlist_snapshots").run();
  sqlite.prepare("DELETE FROM plugin_auto_match_jobs").run();
  sqlite.prepare("DELETE FROM users").run();
  sqlite.prepare("DELETE FROM songs").run();
  const now = new Date().toISOString();
  sqlite
    .prepare(
      "INSERT INTO users (id, username, password, salt, subsonic_salt, pass_enc, is_admin, is_active, created_at, updated_at) VALUES (?,?,'','s','ss','',0,1,?,?)",
    )
    .run(UID, UID, now, now);
  sqlite
    .prepare("INSERT INTO songs (id, title, artist, album, duration, path, suffix, type, kind, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run("es-1", "Song 1", "Artist", "Album", 200, "l:src:/tmp/es-1.mp3", "mp3", "local", "music", now);
});

afterEach(() => {
  unregisterPlugin(PLUGIN_A);
  unregisterPlugin(PLUGIN_B);
});

describe("用户级副本 ensure:请求级共享 deadline 与生成状态", () => {
  it("嵌套 ensure 共用同一 deadline/visiting,不逐层重新计时", async () => {
    const fixedDeadline = Date.now() + 5000;
    let seenDeadlineB: number | undefined;
    let seenVisitingB: string[] = [];
    let callsA = 0;
    registerPlugin(manifest(PLUGIN_A, [LOGICAL_A]), {
      async generateForUser(uid: string, opts: any) {
        callsA++;
        const r = await ensureUserPlaylist(LOGICAL_B, uid, {
          deadline: opts.deadline,
          visiting: opts.visiting,
          depth: opts.depth,
        });
        expect(r.ok).toBe(true);
        createCopy(LOGICAL_A, ["es-1"]);
        return { status: "ready" };
      },
    });
    registerPlugin(manifest(PLUGIN_B, [LOGICAL_B]), {
      async generateForUser(uid: string, opts: any) {
        seenDeadlineB = opts.deadline;
        seenVisitingB = [...(opts.visiting || [])];
        createCopy(LOGICAL_B, ["es-1"], PLUGIN_B);
        return { status: "ready" };
      },
    });
    enablePlugin(PLUGIN_A);
    enablePlugin(PLUGIN_B);

    const r = await ensureUserPlaylist(LOGICAL_A, UID, { deadline: fixedDeadline });
    expect(r.ok).toBe(true);
    expect(callsA).toBe(1);
    expect(seenDeadlineB).toBe(fixedDeadline);
    expect(seenVisitingB).toContain(LOGICAL_A);
  });

  it("deadline 已耗尽:有旧副本返回 timeout/partial,无副本返回 timeout 失败", async () => {
    registerPlugin(manifest(PLUGIN_A, [LOGICAL_A, LOGICAL_C]), {
      async generateForUser() {
        throw new Error("不应在预算耗尽后触发生成");
      },
    });
    enablePlugin(PLUGIN_A);
    createCopy(LOGICAL_A, []);

    const withRow = await ensureUserPlaylist(LOGICAL_A, UID, { deadline: Date.now() - 1 });
    expect(withRow.ok).toBe(true);
    expect(withRow.reason).toBe("timeout");
    expect(withRow.partial).toBe(true);

    const noRow = await ensureUserPlaylist(LOGICAL_C, UID, { deadline: Date.now() - 1 });
    expect(noRow.ok).toBe(false);
    expect(noRow.reason).toBe("timeout");
  });

  it("生成状态落库:generating/partial 超 10 分钟视为失败可重试,失败状态不新鲜", async () => {
    let calls = 0;
    let mode: "partial" | "ready" = "partial";
    registerPlugin(manifest(PLUGIN_A, [LOGICAL_A]), {
      async generateForUser() {
        calls++;
        if (mode === "partial") {
          createCopy(LOGICAL_A, []);
          return { status: "generating", partial: true };
        }
        createCopy(LOGICAL_A, ["es-1"]);
        return { status: "ready" };
      },
    });
    enablePlugin(PLUGIN_A);

    const first = await ensureUserPlaylist(LOGICAL_A, UID);
    expect(first.ok).toBe(true);
    expect(first.partial).toBe(true);
    const st1 = readUserPlaylistState(LOGICAL_A, UID);
    expect(st1.status).toBe("generating");
    expect(st1.partial).toBe(1);
    expect(isUserPlaylistFreshToday(LOGICAL_A, UID)).toBe(true);

    // 模拟 generating 滞留超过 10 分钟 → 不新鲜,可重试。
    const stale = new Date(Date.now() - 11 * 60_000).toISOString();
    sqlite
      .prepare("UPDATE plugin_playlist_user_state SET started_at = ?, updated_at = ? WHERE logical_id = ? AND user_id = ?")
      .run(stale, stale, LOGICAL_A, UID);
    expect(isUserPlaylistFreshToday(LOGICAL_A, UID)).toBe(false);

    mode = "ready";
    const retried = await ensureUserPlaylist(LOGICAL_A, UID);
    expect(retried.ok).toBe(true);
    expect(retried.partial).toBe(false);
    expect(calls).toBe(2);
    const st2 = readUserPlaylistState(LOGICAL_A, UID);
    expect(st2.status).toBe("ready");
    expect(st2.partial).toBe(0);

    markUserPlaylistState(LOGICAL_A, UID, { status: "failed", partial: true });
    expect(isUserPlaylistFreshToday(LOGICAL_A, UID)).toBe(false);
  });

  it("生成中(10 分钟内)的既有副本不被覆盖:手工修改保留,不重复触发钩子", async () => {
    let calls = 0;
    registerPlugin(manifest(PLUGIN_A, [LOGICAL_A]), {
      async generateForUser() {
        calls++;
        createCopy(LOGICAL_A, []);
        return { status: "ready" };
      },
    });
    enablePlugin(PLUGIN_A);
    createCopy(LOGICAL_A, ["es-1"]); // 手工/已有可播条目
    markUserPlaylistState(LOGICAL_A, UID, {
      status: "generating",
      startedAt: new Date().toISOString(),
      lastGeneratedAt: new Date().toISOString(),
      partial: true,
    });

    const r = await ensureUserPlaylist(LOGICAL_A, UID);
    expect(r.ok).toBe(true);
    expect(calls).toBe(0);
    const songCount = (sqlite.prepare("SELECT COUNT(*) AS n FROM playlist_songs WHERE playlist_id = ?").get(physicalPlaylistId(LOGICAL_A, UID)) as any).n;
    expect(songCount).toBe(1);
  });

  it("后台补充生成完成后按 userId 定向推 WS playlist:generated", async () => {
    registerPlugin(manifest(PLUGIN_A, [LOGICAL_A]), {
      async generateForUser() {
        createCopy(LOGICAL_A, ["es-1"]);
        return { status: "ready" };
      },
    });
    enablePlugin(PLUGIN_A);

    expect(scheduleHomeCardGeneration(LOGICAL_A, UID)).toBe(true);
    await vi.waitFor(() => {
      expect(sendToUserMock).toHaveBeenCalled();
    });
    expect(sendToUserMock).toHaveBeenCalledWith(
      UID,
      expect.objectContaining({ type: "playlist:generated", playlistId: LOGICAL_A }),
    );
  });

  it("生成器慢于 deadline:请求按时返回 timeout,后台完成后 WS 通知", async () => {
    registerPlugin(manifest(PLUGIN_A, [LOGICAL_A]), {
      async generateForUser() {
        await new Promise((r) => setTimeout(r, 120));
        createCopy(LOGICAL_A, ["es-1"]);
        return { status: "ready" };
      },
    });
    enablePlugin(PLUGIN_A);
    const t0 = Date.now();
    const r = await ensureUserPlaylist(LOGICAL_A, UID, { deadline: Date.now() + 30 });
    expect(Date.now() - t0).toBeLessThan(100);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("timeout");
    await vi.waitFor(() => {
      expect(sendToUserMock).toHaveBeenCalledWith(
        UID,
        expect.objectContaining({ type: "playlist:generated", playlistId: LOGICAL_A }),
      );
    }, { timeout: 1500 });
  });

  it("外置无生成钩子:有最新快照时按 actor 从快照懒物化副本", async () => {
    const now = new Date().toISOString();
    sqlite
      .prepare("INSERT INTO songs (id, title, artist, album, duration, path, suffix, type, kind, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run("es-2", "Song 2", "Artist 2", "Album", 180, "l:src:/tmp/es-2.mp3", "mp3", "local", "music", now);
    registerPlugin(manifest(PLUGIN_A, [LOGICAL_A]), {});
    enablePlugin(PLUGIN_A);
    saveSnapshot(LOGICAL_A, {
      name: "外置日推快照",
      comment: "snapshot",
      items: [
        { songId: "es-1", entryKey: "e:1", artist: "Artist" },
        { songId: "es-2", entryKey: "e:2", artist: "Artist 2" },
      ],
      snapshotDate: "2026-12-21",
    });

    const r = await ensureUserPlaylist(LOGICAL_A, UID);
    expect(r.ok).toBe(true);
    expect(r.generated).toBe(true);
    expect(r.partial).toBe(false);
    const pid = physicalPlaylistId(LOGICAL_A, UID);
    expect(r.physicalId).toBe(pid);
    const row = sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(pid) as any;
    expect(row.owner_id).toBe(UID);
    expect(row.plugin_logical_id).toBe(LOGICAL_A);
    expect(row.source_plugin).toBe(PLUGIN_A);
    const songs = sqlite.prepare("SELECT song_id FROM playlist_songs WHERE playlist_id = ? ORDER BY position").all(pid) as any[];
    expect(songs.map((s) => s.song_id).sort()).toEqual(["es-1", "es-2"]);
    const st = readUserPlaylistState(LOGICAL_A, UID);
    expect(st.status).toBe("ready");
    expect(st.partial).toBe(0);
    expect(st.target_count).toBe(2);
  });

  it("外置无生成钩子且无快照:仍返回 no_generator", async () => {
    registerPlugin(manifest(PLUGIN_A, [LOGICAL_A]), {});
    enablePlugin(PLUGIN_A);
    const r = await ensureUserPlaylist(LOGICAL_A, UID);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("no_generator");
    const cnt = (sqlite.prepare("SELECT COUNT(*) AS n FROM playlists WHERE plugin_logical_id = ?").get(LOGICAL_A) as any).n;
    expect(cnt).toBe(0);
  });
});
