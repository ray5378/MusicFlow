// MUST be first: redirect DATA_DIR before backend opens SQLite at module load.
import "../../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { sqlite, initDatabase } from "../../../src/db/index.js";
import { registerPlugin, unregisterPlugin } from "../../../src/plugins/registry.js";
import {
  applyPluginPlaylistWritePolicy,
  listPluginManagedPlaylists,
  PLAYLIST_POLICY_VALUES,
} from "../../../src/services/smartShuffle/playlistGateway.js";
import { materializeUserCopy } from "../../../src/services/smartShuffle/snapshots.js";

const legacy = {
  upsert: vi.fn(async (id: string, o: any) => ({ id, ...o })),
  delete: vi.fn(async (id: string) => true),
  updateCover: vi.fn(async (id: string, c: string) => ({ ok: true })),
  replaceEntries: vi.fn(async (id: string, e: any[]) => ({ id, entries: e.length })),
};

function manifest(id: string, policy?: string, extra: any = {}) {
  return {
    id,
    name: id,
    version: "1.0.0",
    type: "recommender",
    capabilities: ["dailyPlaylist"],
    configSchema: [],
    ...(policy ? { playlistPolicy: policy } : {}),
    ...extra,
  } as any;
}

function seedUser(id: string) {
  sqlite.prepare(
    "INSERT OR IGNORE INTO users (id, username, password, salt, subsonic_salt, pass_enc, is_admin, is_active, created_at, updated_at) VALUES (?,?,'','s','ss','',0,1,?,?)",
  ).run(id, id, new Date().toISOString(), new Date().toISOString());
}

beforeAll(() => {
  initDatabase();
  sqlite.prepare("UPDATE users SET is_active=0").run();
  seedUser("u-gw");
});

beforeEach(() => {
  vi.clearAllMocks();
  sqlite.prepare("DELETE FROM plugin_playlist_snapshots").run();
  sqlite.prepare("DELETE FROM plugin_auto_match_jobs").run();
  sqlite.prepare("DELETE FROM plugin_playlist_user_state").run();
  sqlite.prepare("DELETE FROM playlist_songs").run();
  sqlite.prepare("DELETE FROM playlists").run();
});

describe("阶段4C:playlistPolicy 网关负向", () => {
  it("合法值清单仅两值", () => {
    expect([...PLAYLIST_POLICY_VALUES]).toEqual(["user-scoped", "shared-source"]);
  });

  it("未声明 policy 的插件写歌单被拒(fail-closed),legacy 未调用", async () => {
    registerPlugin(manifest("gw-nopolicy"), {} as any);
    try {
      await expect(applyPluginPlaylistWritePolicy({
        method: "upsert", pluginId: "gw-nopolicy", playlistId: "pl-x", opts: {}, legacy,
      })).rejects.toThrow(/playlistPolicy/);
      expect(legacy.upsert).not.toHaveBeenCalled();
    } finally {
      unregisterPlugin("gw-nopolicy");
    }
  });

  it("非法 policy(import)被 validateManifest 拒,网关同样拒绝", async () => {
    registerPlugin(manifest("gw-badpolicy", "import"), {} as any);
    try {
      await expect(applyPluginPlaylistWritePolicy({
        method: "upsert", pluginId: "gw-badpolicy", playlistId: "pl-x", opts: {}, legacy,
      })).rejects.toThrow(/playlistPolicy/);
    } finally {
      unregisterPlugin("gw-badpolicy");
    }
  });

  it("user-scoped 写未声明的逻辑 id 被拒", async () => {
    registerPlugin(manifest("gw-user", "user-scoped", { homePlaylistId: "pl-declared" }), {} as any);
    try {
      await expect(applyPluginPlaylistWritePolicy({
        method: "upsert", pluginId: "gw-user", playlistId: "pl-notdeclared", opts: {}, legacy,
      })).rejects.toThrow(/未声明/);
    } finally {
      unregisterPlugin("gw-user");
    }
  });

  it("物理副本 id(含冒号)在 upsert/get 边界一律拒绝", async () => {
    registerPlugin(manifest("gw-user2", "user-scoped", { homePlaylistId: "pl-declared2" }), {} as any);
    try {
      await expect(applyPluginPlaylistWritePolicy({
        method: "upsert", pluginId: "gw-user2", playlistId: "pl-declared2:u-gw", opts: {}, legacy,
      })).rejects.toThrow(/物理副本/);
      await expect(applyPluginPlaylistWritePolicy({
        method: "delete", pluginId: "gw-user2", playlistId: "pl-declared2%3Au-gw", legacy,
      })).rejects.toThrow(/编码|物理副本/);
      await expect(applyPluginPlaylistWritePolicy({
        method: "updateCover", pluginId: "gw-user2", playlistId: "pl-declared2:u-gw", opts: {}, legacy,
      })).rejects.toThrow(/物理副本/);
      await expect(applyPluginPlaylistWritePolicy({
        method: "replaceEntries", pluginId: "gw-user2", playlistId: "pl-declared2:u-gw", opts: { entries: [] }, legacy,
      })).rejects.toThrow(/物理副本/);
    } finally {
      unregisterPlugin("gw-user2");
    }
  });

  it("shared-source 结果非公开/缺 sourceUrl 被拒", async () => {
    registerPlugin(manifest("gw-shared", "shared-source"), {} as any);
    const sys = (sqlite.prepare("SELECT id FROM users WHERE is_admin=1 LIMIT 1").get() as any)?.id || "admin";
    const seed = (isPublic: number, srcUrl: string | null) => {
      sqlite.prepare("DELETE FROM playlists WHERE id='pl-s'").run();
      sqlite.prepare(
        "INSERT INTO playlists (id,name,owner_id,is_public,source_url,source_plugin,kind,created_at,updated_at) VALUES ('pl-s','S',?,?,?, 'gw-shared','music',?,?)",
      ).run(sys, isPublic, srcUrl, new Date().toISOString(), new Date().toISOString());
    };
    try {
      seed(0, "http://x");
      await expect(applyPluginPlaylistWritePolicy({
        method: "upsert", pluginId: "gw-shared", playlistId: "pl-s", opts: {}, legacy,
      })).rejects.toThrow(/公开/);
      seed(1, null);
      await expect(applyPluginPlaylistWritePolicy({
        method: "upsert", pluginId: "gw-shared", playlistId: "pl-s", opts: {}, legacy,
      })).rejects.toThrow(/sourceUrl/);
      seed(1, "http://x");
      await expect(applyPluginPlaylistWritePolicy({
        method: "upsert", pluginId: "gw-shared", playlistId: "pl-s", opts: {}, legacy,
      })).resolves.toBeTruthy();
    } finally {
      unregisterPlugin("gw-shared");
    }
  });

  it("user-scoped upsert 写快照+扇出副本+待匹配标记", async () => {
    registerPlugin(manifest("gw-user3", "user-scoped", { homePlaylistId: "pl-decl3" }), {} as any);
    try {
      const r: any = await applyPluginPlaylistWritePolicy({
        method: "upsert", pluginId: "gw-user3", playlistId: "pl-decl3",
        opts: { name: "测试歌单", entries: [{ externalSongId: "e1", externalTitle: "歌", externalArtist: "手", externalDuration: 100 }] },
        legacy,
      });
      expect(r.id).toBe("pl-decl3");
      const snap = sqlite.prepare("SELECT * FROM plugin_playlist_snapshots WHERE logical_id=?").get("pl-decl3") as any;
      expect(snap).toBeTruthy();
      expect(snap.name).toBe("测试歌单");
      const copies = sqlite.prepare("SELECT * FROM playlists WHERE plugin_logical_id=?").all("pl-decl3") as any[];
      expect(copies.length).toBeGreaterThanOrEqual(1);
      expect(copies[0].owner_id).toBe("u-gw");
      expect(copies[0].is_public).toBe(0);
      const jobs = sqlite.prepare("SELECT * FROM plugin_auto_match_jobs WHERE playlist_id=?").get(copies[0].id) as any;
      expect(jobs).toBeTruthy();
    } finally {
      unregisterPlugin("gw-user3");
    }
  });
});

describe("阶段4C:host.playlists.list() 视图", () => {
  it("不含用户自建歌单,含插件托管副本标记", () => {
    // 用户自建歌单
    sqlite.prepare(
      "INSERT INTO playlists (id,name,owner_id,is_public,source_plugin,plugin_logical_id,kind,created_at,updated_at) VALUES ('pl-self','自建','u-gw',1,'',NULL,'music',?,?)",
    ).run(new Date().toISOString(), new Date().toISOString());
    // 插件托管副本
    sqlite.prepare(
      "INSERT INTO playlists (id,name,owner_id,is_public,source_plugin,plugin_logical_id,kind,created_at,updated_at) VALUES ('pl-decl3:u-gw','副本','u-gw',0,'gw-user3','pl-decl3','music',?,?)",
    ).run(new Date().toISOString(), new Date().toISOString());
    const rows = listPluginManagedPlaylists();
    expect(rows.some((r) => r.id === "pl-self")).toBe(false);
    const copy = rows.find((r) => r.id === "pl-decl3:u-gw");
    expect(copy).toBeTruthy();
    expect(copy.user_scoped).toBe(1);
    expect(copy.protected).toBe(1);
    expect(copy).not.toHaveProperty("entries");
  });
});

describe("快照物化:脏 songId 外键兜底", () => {
  it("快照中已不存在的 songId 落库时清空,不触发外键失败", () => {
    const liveId = "s-live-" + Date.now();
    let physicalId = "";
    sqlite.prepare("INSERT INTO songs (id,title,artist,duration,path) VALUES (?,?,?,?,?)")
      .run(liveId, "Live", "A", 120, "/tmp/live.mp3");
    try {
      const res = materializeUserCopy({
        logicalId: "pl-stale-fx",
        userId: "u-gw",
        name: "Stale FX",
        items: [
          { entryKey: "e:missing", songId: "missing-song-id", artist: "Ghost", artistId: null },
          { entryKey: "e:live", songId: liveId, artist: "A", artistId: null },
        ],
        pluginId: null,
        markState: false,
        enqueueMatch: false,
      } as any);
      physicalId = res.physicalId;
      const rows = sqlite.prepare("SELECT song_id, playable FROM playlist_songs WHERE playlist_id = ? ORDER BY position").all(physicalId) as any[];
      expect(rows).toHaveLength(2);
      expect(rows[0]).toEqual({ song_id: null, playable: 0 });
      expect(rows[1]).toEqual({ song_id: liveId, playable: 1 });
    } finally {
      sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id = ?").run(physicalId);
      sqlite.prepare("DELETE FROM playlists WHERE id = ?").run(physicalId);
      sqlite.prepare("DELETE FROM songs WHERE id = ?").run(liveId);
    }
  });
});
