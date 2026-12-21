// 阶段 0 / line 439:插件卸载清理 —— 声明失效物理副本 + 孤儿快照。
// MUST be first: redirect DATA_DIR before backend opens SQLite at module load.
import "../../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import { sqlite, initDatabase } from "../../../src/db/index.js";
import { registerPlugin, unregisterPlugin } from "../../../src/plugins/registry.js";
import { pruneUndeclaredPluginPlaylists } from "../../../src/services/smartShuffle/userPlaylists.js";
import { saveSnapshot, pruneOrphanSnapshots } from "../../../src/services/smartShuffle/snapshots.js";

const DECL = "pl-uninst-declared";
const GONE = "pl-uninst-gone";
const EXT = "uninst-test-plugin";

function seedUser(id: string) {
  sqlite.prepare(
    "INSERT OR IGNORE INTO users (id,username,password,salt,subsonic_salt,pass_enc,is_admin,is_active,created_at,updated_at) VALUES (?,?,'','s','ss','',0,1,?,?)",
  ).run(id, id, new Date().toISOString(), new Date().toISOString());
}
function seedSong(id: string) {
  sqlite.prepare("INSERT OR IGNORE INTO songs (id,title,path) VALUES (?,?,?)").run(id, id, `/tmp/${id}.mp3`);
}
function seedCopy(id: string, logicalId: string, owner: string) {
  const now = new Date().toISOString();
  sqlite.prepare(
    "INSERT INTO playlists (id,name,owner_id,is_public,plugin_logical_id,kind,created_at,updated_at) VALUES (?,?,?,0,?,'music',?,?)",
  ).run(id, id, owner, logicalId, now, now);
  sqlite.prepare("INSERT INTO playlist_songs (playlist_id, song_id, position, playable) VALUES (?,?,0,1)").run(id, "s-prune");
  sqlite.prepare("INSERT INTO playlist_favorites (user_id, playlist_id) VALUES (?,?)").run(owner, id);
  sqlite.prepare("INSERT INTO study_playlist_progress (user_id, playlist_id, song_id) VALUES (?,?,?)")
    .run(owner, id, "s-prune");
}
function registerDeclaringPlugin() {
  registerPlugin(
    {
      id: EXT,
      name: "uninst",
      version: "1.0.0",
      type: "recommender",
      capabilities: ["recommendPlaylist"],
      playlistPolicy: "user-scoped",
      homePlaylistId: DECL,
      configSchema: [],
    } as any,
    {} as any,
  );
}

beforeAll(() => {
  initDatabase();
  seedUser("u-prune");
  seedSong("s-prune");
});

beforeEach(() => {
  for (const lid of [DECL, GONE]) {
    const ids = sqlite.prepare("SELECT id FROM playlists WHERE plugin_logical_id = ?").all(lid) as { id: string }[];
    for (const r of ids) {
      sqlite.prepare("DELETE FROM playlist_songs WHERE playlist_id = ?").run(r.id);
      sqlite.prepare("DELETE FROM playlist_favorites WHERE playlist_id = ?").run(r.id);
      sqlite.prepare("DELETE FROM study_playlist_progress WHERE playlist_id = ?").run(r.id);
      sqlite.prepare("DELETE FROM playlists WHERE id = ?").run(r.id);
    }
    sqlite.prepare("DELETE FROM plugin_playlist_snapshots WHERE logical_id = ?").run(lid);
  }
});

afterEach(() => {
  unregisterPlugin(EXT);
  sqlite.prepare("DELETE FROM plugins WHERE name = ?").run(EXT);
});

describe("插件卸载清理:声明失效副本 + 孤儿快照", () => {
  it("已声明副本保留;未声明逻辑 id 的副本被清(含 FK 引用行)", () => {
    registerDeclaringPlugin();
    seedCopy(`${DECL}:u-prune`, DECL, "u-prune");
    seedCopy(`${GONE}:u-prune`, GONE, "u-prune");

    const r = pruneUndeclaredPluginPlaylists();
    expect(r.playlists).toBe(1);
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(`${DECL}:u-prune`)).toBeTruthy();
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(`${GONE}:u-prune`)).toBeUndefined();
    expect(sqlite.prepare("SELECT COUNT(*) AS c FROM playlist_songs WHERE playlist_id = ?").get(`${GONE}:u-prune`)).toEqual({ c: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS c FROM study_playlist_progress WHERE playlist_id = ?").get(`${GONE}:u-prune`)).toEqual({ c: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS c FROM playlist_favorites WHERE playlist_id = ?").get(`${GONE}:u-prune`)).toEqual({ c: 0 });
  });

  it("插件卸载后(声明消失)其副本被清;孤儿快照一并清理", () => {
    registerDeclaringPlugin();
    seedCopy(`${DECL}:u-prune`, DECL, "u-prune");
    saveSnapshot(DECL, { name: "n1", comment: "", items: [], snapshotDate: "2026-12-21" });
    saveSnapshot(GONE, { name: "n2", comment: "", items: [], snapshotDate: "2026-12-21" });

    unregisterPlugin(EXT);
    const r = pruneUndeclaredPluginPlaylists();
    expect(r.playlists).toBe(1);
    expect(sqlite.prepare("SELECT id FROM playlists WHERE id = ?").get(`${DECL}:u-prune`)).toBeUndefined();

    const n = pruneOrphanSnapshots();
    expect(n).toBe(2);
    expect(sqlite.prepare("SELECT COUNT(*) AS c FROM plugin_playlist_snapshots WHERE logical_id IN (?,?)").get(DECL, GONE)).toEqual({ c: 0 });
  });
});
