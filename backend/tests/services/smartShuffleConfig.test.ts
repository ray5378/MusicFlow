import "../plugins/_env.js";
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { db, initDatabase, sqlite } from "../../src/db/index.js";
import { plugins } from "../../src/db/schema.js";
import { eq } from "drizzle-orm";
import { registerBuiltinPlugins, seedPluginRows } from "../../src/plugins/builtins.js";
import { invalidatePluginCatalog } from "../../src/plugins/registry.js";
import { smartShuffleManifest } from "../../src/services/plugin/core/smartShuffle.js";
import {
  SMART_SHUFFLE_PLUGIN_ID,
  SMART_SHUFFLE_DEFAULT_DAYS,
} from "../../src/services/smartShuffle/constants.js";
import {
  getSmartShuffleConfigState,
  getEffectiveWindowDays,
  getRetentionDays,
  onPlaylistRemoved,
  onPluginDeclarationsChanged,
  normalizeSmartShufflePluginConfigForSave,
  smartShuffleResetConfig,
} from "../../src/services/smartShuffle/config.js";
import { smartShuffleApi } from "../../src/services/pluginAccess.js";

function setRawConfig(patch: Record<string, any>, enabled?: number): void {
  const row = db.select().from(plugins).where(eq(plugins.name, SMART_SHUFFLE_PLUGIN_ID)).get() as any;
  db.update(plugins)
    .set({ config: JSON.stringify(patch), ...(enabled !== undefined ? { enabled } : {}) })
    .where(eq(plugins.id, row.id))
    .run();
  invalidatePluginCatalog();
}

beforeAll(() => {
  registerBuiltinPlugins();
  initDatabase();
  seedPluginRows();
});

beforeEach(() => {
  sqlite.prepare("DELETE FROM play_history").run();
  sqlite.prepare("DELETE FROM keywords").run();
  sqlite.prepare("DELETE FROM playlists WHERE id LIKE 'pl-test-%' OR id LIKE 'pl-ordinary-%' OR id LIKE '%-kw-test%'").run();
  const row = db.select().from(plugins).where(eq(plugins.name, SMART_SHUFFLE_PLUGIN_ID)).get() as any;
  if (row) {
    db.update(plugins)
      .set({ enabled: 1, config: JSON.stringify({ defaultDays: SMART_SHUFFLE_DEFAULT_DAYS, baseUrl: "" }) })
      .where(eq(plugins.id, row.id))
      .run();
  } else {
    seedPluginRows();
  }
  invalidatePluginCatalog();
});

describe("core-smart-shuffle 插件 manifest 与注册", () => {
  it("manifest:core 类型 / smartShuffle 能力 / 默认启用 / 默认 7 天", () => {
    expect(smartShuffleManifest.id).toBe("core-smart-shuffle");
    expect(smartShuffleManifest.type).toBe("core");
    expect(smartShuffleManifest.capabilities).toEqual(["smartShuffle"]);
    expect(smartShuffleManifest.defaultEnabled).toBe(true);
    const f = smartShuffleManifest.configSchema.find((x) => x.key === "defaultDays");
    expect(f?.type).toBe("number");
    expect(f?.default).toBe(7);
    expect(f?.help).toContain("播放历史保留");
    expect(f?.help).toContain("二次确认");
    expect(smartShuffleManifest.configSchema.find((x) => x.key === "playlistOverrides")).toBeUndefined();
  });

  it("播种插件行 enabled=1,默认配置 defaultDays=7;能力门面可用", () => {
    const row = db.select().from(plugins).where(eq(plugins.name, SMART_SHUFFLE_PLUGIN_ID)).get() as any;
    expect(row).toBeTruthy();
    expect(row.enabled).toBe(1);
    expect(getSmartShuffleConfigState().defaultDays).toBe(7);
    expect(smartShuffleApi().isEnabled()).toBe(true);
  });
});

describe("全局窗口与保留期语义", () => {
  it("所有歌单统一使用 defaultDays;历史遗留 playlistOverrides 被忽略", () => {
    setRawConfig({ defaultDays: 7, playlistOverrides: { "pl-daily-local": 3, "pl-daily-roam": 30 } });
    expect(getEffectiveWindowDays("pl-daily-local")).toBe(7);
    expect(getEffectiveWindowDays("pl-daily-local:u1")).toBe(7);
    expect(getEffectiveWindowDays("pl-daily-today")).toBe(7);
    expect(getRetentionDays()).toBe(7);
  });

  it("停用插件后仍按已保存配置读取窗口/保留期", () => {
    setRawConfig({ defaultDays: 9, playlistOverrides: { "pl-daily-today": 21 } }, 0);
    expect(getEffectiveWindowDays("pl-daily-today")).toBe(9);
    expect(getRetentionDays()).toBe(9);
    expect(smartShuffleApi().isEnabled()).toBe(false);
  });

  it("歌单删除/插件声明变化不再影响窗口与保留期,只重算清理", () => {
    const r1 = onPlaylistRemoved("pl-ordinary-1");
    expect(r1.removedOverride).toBe(false);
    expect(r1.retentionDays).toBe(7);
    const r2 = onPluginDeclarationsChanged();
    expect(r2.removed).toEqual([]);
    expect(r2.retentionDays).toBe(7);
  });
});

describe("管理员写配置校验", () => {
  it("通用插件配置保存:校验 defaultDays、保留其它键", () => {
    const existing = JSON.stringify({ defaultDays: 7, baseUrl: "" });
    const keep = normalizeSmartShufflePluginConfigForSave(existing, { defaultDays: 5, baseUrl: "http://x" });
    expect(keep.ok).toBe(true);
    if (keep.ok) {
      expect(keep.config.defaultDays).toBe(5);
      expect(keep.config.baseUrl).toBe("http://x");
    }
    const bad = normalizeSmartShufflePluginConfigForSave(existing, { defaultDays: 0 });
    expect(bad.ok).toBe(false);
  });

  it("reset-config 恢复默认 defaultDays=7", () => {
    const fresh = smartShuffleResetConfig(JSON.stringify({ defaultDays: 15 }));
    expect(fresh).toEqual({ defaultDays: 7 });
  });
});

describe("smartShuffleApi 门面", () => {
  it("启用时 buildOrder 返回序列;停用后返回 null(消费方降级)", () => {
    sqlite.prepare("INSERT OR IGNORE INTO users (id, username, password, salt, subsonic_salt) VALUES ('u-api', 'u-api', '', '', '')").run();
    const items = [
      { entryKey: "k1", songId: "s-api-1", artist: "A" },
      { entryKey: "k2", songId: "s-api-2", artist: "B" },
    ];
    const ok = smartShuffleApi().buildOrder({ userId: "u-api", playlistId: "pl-daily-today", items });
    expect(ok?.order).toHaveLength(2);
    expect(ok?.windowDays).toBe(7);

    const row = db.select().from(plugins).where(eq(plugins.name, SMART_SHUFFLE_PLUGIN_ID)).get() as any;
    db.update(plugins).set({ enabled: 0 }).where(eq(plugins.id, row.id)).run();
    invalidatePluginCatalog();
    expect(smartShuffleApi().isEnabled()).toBe(false);
    expect(smartShuffleApi().buildOrder({ userId: "u-api", playlistId: "pl-daily-today", items })).toBeNull();
    // 停用不影响窗口/保留期读取
    expect(smartShuffleApi().getEffectiveWindowDays("pl-daily-today")).toBe(7);
    expect(smartShuffleApi().getRetentionDays()).toBe(7);
  });

  it("非法输入(重复 entryKey)时返回 null 而非抛错", () => {
    const out = smartShuffleApi().buildOrder({
      userId: "u-api",
      playlistId: "pl-daily-today",
      items: [{ entryKey: "dup", songId: "s1" }, { entryKey: "dup", songId: "s2" }],
    });
    expect(out).toBeNull();
  });
});
