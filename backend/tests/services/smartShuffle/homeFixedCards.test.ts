// MUST be first: redirect DATA_DIR before backend opens SQLite at module load.
import "../../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { sqlite, initDatabase } from "../../../src/db/index.js";
import { registerPlugin, unregisterPlugin } from "../../../src/plugins/registry.js";
import { resolveHomeCardMeta, scheduleHomeCardGeneration } from "../../../src/services/smartShuffle/homeFixedCards.js";
import { saveSnapshot } from "../../../src/services/smartShuffle/snapshots.js";
import { physicalPlaylistId } from "../../../src/services/smartShuffle/userPlaylists.js";

const LOGICAL = "pl-home-test";
function manifest(declares: boolean) {
  return {
    id: "home-test-plugin",
    name: "home test",
    version: "1.0.0",
    type: "recommender",
    capabilities: ["dailyPlaylist"],
    configSchema: [],
    playlistPolicy: "user-scoped",
    ...(declares ? { homePlaylistId: LOGICAL } : {}),
  } as any;
}
function seedUser(id: string) {
  sqlite.prepare(
    "INSERT OR IGNORE INTO users (id,username,password,salt,subsonic_salt,pass_enc,is_admin,is_active,created_at,updated_at) VALUES (?,?,'','s','ss','',0,1,?,?)",
  ).run(id, id, new Date().toISOString(), new Date().toISOString());
}

beforeAll(() => {
  initDatabase();
  seedUser("u-home");
});
beforeEach(() => {
  sqlite.prepare("DELETE FROM playlists WHERE id IN (?,?)").run(LOGICAL, physicalPlaylistId(LOGICAL, "u-home"));
  sqlite.prepare("DELETE FROM plugin_playlist_snapshots WHERE logical_id=?").run(LOGICAL);
  sqlite.prepare("DELETE FROM plugin_playlist_user_state WHERE logical_id=?").run(LOGICAL);
});

describe("阶段4B:首页固定卡缺卡按快照展示", () => {
  it("逻辑行存在 → 直接取行元数据,source=row", () => {
    sqlite.prepare(
      "INSERT INTO playlists (id,name,song_count,owner_id,is_public,kind,created_at,updated_at) VALUES (?,?,?,?,0,'music',?,?)",
    ).run(LOGICAL, "逻辑行名", 30, "u-home", new Date().toISOString(), new Date().toISOString());
    const m = resolveHomeCardMeta(LOGICAL, "u-home");
    expect(m.source).toBe("row");
    expect(m.name).toBe("逻辑行名");
    expect(m.songCount).toBe(30);
    expect(m.generating).toBe(false);
    expect(m.coverArt).toBe(`pl-${LOGICAL}`);
  });

  it("逻辑行缺、本人物理副本存在 → 取副本元数据,source=copy", () => {
    sqlite.prepare(
      "INSERT INTO playlists (id,name,song_count,owner_id,is_public,plugin_logical_id,kind,created_at,updated_at) VALUES (?,?,?,?,0,?,'music',?,?)",
    ).run(physicalPlaylistId(LOGICAL, "u-home"), "副本名", 45, "u-home", LOGICAL, new Date().toISOString(), new Date().toISOString());
    const m = resolveHomeCardMeta(LOGICAL, "u-home");
    expect(m.source).toBe("copy");
    expect(m.name).toBe("副本名");
    expect(m.songCount).toBe(45);
    expect(m.coverArt).toBe(`pl-${LOGICAL}`); // 对外逻辑 ref
  });

  it("逻辑行与副本都缺、快照存在 → 快照兜底展示,generating=true,不写库", () => {
    saveSnapshot(LOGICAL, {
      name: "快照名",
      comment: "",
      coverArt: null,
      items: [{ entryKey: "e:1", songId: null, externalTitle: "歌" }],
      snapshotDate: "2026-12-21",
      songCount: 88,
    });
    const before = (sqlite.prepare("SELECT COUNT(*) AS n FROM playlists").get() as any).n;
    const m = resolveHomeCardMeta(LOGICAL, "u-home");
    expect(m.source).toBe("snapshot");
    expect(m.name).toBe("快照名");
    expect(m.songCount).toBe(88);
    expect(m.generating).toBe(true);
    expect((sqlite.prepare("SELECT COUNT(*) AS n FROM playlists").get() as any).n).toBe(before); // 只读
  });

  it("都没有 → source=none", () => {
    const m = resolveHomeCardMeta(LOGICAL, "u-home");
    expect(m.source).toBe("none");
    expect(m.coverArt).toBeNull();
  });
});

describe("阶段4B:后台 single-flight 补充生成", () => {
  it("非声明逻辑 id 不调度", () => {
    registerPlugin(manifest(false), {} as any);
    try {
      expect(scheduleHomeCardGeneration(LOGICAL, "u-home")).toBe(false);
    } finally {
      unregisterPlugin("home-test-plugin");
    }
  });

  it("无 actor 不调度", () => {
    registerPlugin(manifest(true), {} as any);
    try {
      expect(scheduleHomeCardGeneration(LOGICAL, "")).toBe(false);
    } finally {
      unregisterPlugin("home-test-plugin");
    }
  });

  it("声明 id + actor → 调度后台生成(非阻塞)", () => {
    registerPlugin(manifest(true), {} as any);
    try {
      expect(scheduleHomeCardGeneration(LOGICAL, "u-home")).toBe(true);
    } finally {
      unregisterPlugin("home-test-plugin");
    }
  });
});
