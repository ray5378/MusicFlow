import "../../plugins/_env.js";

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { sqlite, initDatabase } from "../../../src/db/index.js";
import { registerPlugin, unregisterPlugin } from "../../../src/plugins/registry.js";
import { applyPluginPlaylistWritePolicy, listPluginManagedPlaylists } from "../../../src/services/smartShuffle/playlistGateway.js";
import { systemOwnerId } from "../../../src/services/plugin/shared.js";

const legacy = {
  upsert: vi.fn(async (id: string, o: any) => ({ id, ...o })),
  delete: vi.fn(async (id: string) => true),
  updateCover: vi.fn(async (id: string, c: string) => ({ ok: true })),
  replaceEntries: vi.fn(async (id: string, e: any[]) => ({ id, entries: e.length })),
};

function cleanupManifest(id: string) {
  return { id, name: id, version: "1.0.0", type: "recommender", capabilities: ["playlistCleanup"], configSchema: [] } as any;
}

function seedPlaylistRow(id: string, owner: string, extra: Record<string, any> = {}) {
  const now = new Date().toISOString();
  sqlite.prepare(
    `INSERT INTO playlists (id, name, owner_id, is_public, comment, cover_art, source_url, source_platform, source_plugin, plugin_logical_id, external_id, sync_enabled, kind, created_at, updated_at)
     VALUES (?,?,?,1,'',NULL,?,?,?,?,NULL,0,'music',?,?)`,
  ).run(
    id,
    `PL ${id}`,
    owner,
    extra.sourceUrl ?? "https://example.com/chart",
    extra.sourcePlatform ?? "online",
    extra.sourcePlugin === null ? null : (extra.sourcePlugin ?? "chart-x"),
    extra.pluginLogicalId ?? null,
    now,
    now,
  );
}

let adminId = "";

beforeAll(() => {
  initDatabase();
  const now = new Date().toISOString();
  // 外置普通用户(用于他人歌单拒绝用例)
  sqlite.prepare(
    "INSERT INTO users (id, username, password, salt, subsonic_salt, pass_enc, is_admin, is_active, email, created_at, updated_at) VALUES (?,?,'','s','ss','',0,1,'o@b.c',?,?)",
  ).run("u-someone", "someone", now, now);
  adminId = systemOwnerId();
  registerPlugin(cleanupManifest("gw-cleaner"), {} as any);
  registerPlugin({ ...cleanupManifest("gw-fixed-host"), capabilities: ["dailyPlaylist"], homePlaylistId: "pl-fixed-clean" } as any, {} as any);
});

beforeEach(() => {
  vi.clearAllMocks();
  sqlite.prepare("DELETE FROM playlists").run();
});

describe("playlistCleanup delete 白名单(阶段 6 / line 537)", () => {
  it("允许删 owner=system、非副本、非保护、source_plugin 非空的共享歌单", async () => {
    seedPlaylistRow("pl-shared-1", adminId);
    const r = await applyPluginPlaylistWritePolicy({
      method: "delete", pluginId: "gw-cleaner", playlistId: "pl-shared-1", opts: {}, legacy,
    });
    expect(r).toBe(true);
    expect(legacy.delete).toHaveBeenCalledWith("pl-shared-1");
  });

  it("拒绝删 user-scoped 副本 / 固定保护歌单 / 用户自建歌单 / 他人歌单", async () => {
    seedPlaylistRow("pl-copy-1", adminId, { pluginLogicalId: "pl-x", sourcePlugin: "gw-x" });
    seedPlaylistRow("pl-fixed-clean", adminId, { sourcePlugin: "gw-fixed-host" });
    seedPlaylistRow("pl-admin-own", adminId, { sourcePlugin: null as any });
    seedPlaylistRow("pl-other-user", "u-someone", { sourcePlugin: "chart-x" });

    for (const id of ["pl-copy-1", "pl-fixed-clean", "pl-admin-own", "pl-other-user"]) {
      await expect(applyPluginPlaylistWritePolicy({
        method: "delete", pluginId: "gw-cleaner", playlistId: id, opts: {}, legacy,
      })).rejects.toThrow();
    }
    expect(legacy.delete).not.toHaveBeenCalled();
  });

  it("清理插件非 delete 写方法仍 fail-closed(未声明 playlistPolicy)", async () => {
    await expect(applyPluginPlaylistWritePolicy({
      method: "upsert", pluginId: "gw-cleaner", playlistId: "pl-new", opts: {}, legacy,
    })).rejects.toThrow(/playlistPolicy/);
    expect(legacy.upsert).not.toHaveBeenCalled();
  });

  it("list() 仅返回非自建歌单并带 protected/user_scoped/owner_is_system 标记", () => {
    seedPlaylistRow("pl-shared-2", adminId);
    seedPlaylistRow("pl-copy-2", adminId, { pluginLogicalId: "pl-y", sourcePlugin: "gw-y" });
    seedPlaylistRow("pl-user-owned", adminId, { sourcePlugin: null as any });
    seedPlaylistRow("pl-fixed-clean", adminId, { sourcePlugin: "gw-fixed-host" });
    const rows = listPluginManagedPlaylists();
    const byId = new Map(rows.map((r: any) => [r.id, r]));
    expect(byId.has("pl-user-owned")).toBe(false);
    expect(byId.get("pl-shared-2")).toMatchObject({ user_scoped: 0, protected: 0, owner_is_system: 1 });
    expect(byId.get("pl-copy-2")).toMatchObject({ user_scoped: 1, protected: 1, plugin_logical_id: "pl-y" });
    expect(byId.get("pl-fixed-clean")).toMatchObject({ user_scoped: 0, protected: 1 });
  });
});
