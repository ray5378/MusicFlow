import "../plugins/_env.js";
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { db, initDatabase, sqlite } from "../../src/db/index.js";
import { plugins, playlists } from "../../src/db/schema.js";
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
  getRetentionSource,
  getSmartShuffleSettings,
  setDefaultDays,
  setPlaylistOverride,
  cleanupInvalidOverrides,
  onPlaylistRemoved,
  onPluginDeclarationsChanged,
  normalizeSmartShufflePluginConfigForSave,
  smartShuffleResetConfig,
} from "../../src/services/smartShuffle/config.js";
import {
  isDeclaredLogicalPlaylist,
  toLogicalPlaylistId,
  findPlaylistDeclaration,
} from "../../src/services/smartShuffle/identity.js";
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
  // 每个用例恢复默认配置并清掉测试数据
  sqlite.prepare("DELETE FROM play_history").run();
  sqlite.prepare("DELETE FROM keywords").run();
  sqlite.prepare("DELETE FROM playlists WHERE id LIKE 'pl-test-%' OR id LIKE 'pl-ordinary-%' OR id LIKE '%-kw-test%'").run();
  const row = db.select().from(plugins).where(eq(plugins.name, SMART_SHUFFLE_PLUGIN_ID)).get() as any;
  if (row) {
    db.update(plugins)
      .set({ enabled: 1, config: JSON.stringify({ defaultDays: SMART_SHUFFLE_DEFAULT_DAYS, playlistOverrides: {}, baseUrl: "" }) })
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
  });

  it("播种插件行 enabled=1,默认配置 defaultDays=7;能力门面可用", () => {
    const row = db.select().from(plugins).where(eq(plugins.name, SMART_SHUFFLE_PLUGIN_ID)).get() as any;
    expect(row).toBeTruthy();
    expect(row.enabled).toBe(1);
    expect(getSmartShuffleConfigState().defaultDays).toBe(7);
    expect(smartShuffleApi().isEnabled()).toBe(true);
  });
});

describe("窗口与保留期语义", () => {
  it("默认窗口 7 天;逻辑 id 覆盖优先;物理副本 id 归一逻辑 id", () => {
    setRawConfig({ defaultDays: 7, playlistOverrides: { "pl-daily-local": 3 } });
    expect(getEffectiveWindowDays("pl-daily-local")).toBe(3);
    expect(getEffectiveWindowDays("pl-daily-local:u1")).toBe(3);
    expect(getEffectiveWindowDays("pl-daily-today")).toBe(7);
    expect(toLogicalPlaylistId("pl-daily-local:u1")).toBe("pl-daily-local");
  });

  it("保留期 = max(defaultDays, 有效覆盖),只决定存储,不扩大其它歌单窗口", () => {
    setRawConfig({ defaultDays: 7, playlistOverrides: { "pl-daily-roam": 30 } });
    expect(getEffectiveWindowDays("pl-daily-local")).toBe(7);
    expect(getEffectiveWindowDays("pl-daily-roam")).toBe(30);
    expect(getRetentionDays()).toBe(30);
    expect(getRetentionSource()).toEqual({ type: "override", playlistId: "pl-daily-roam", days: 30 });
  });

  it("无效覆盖键被忽略且不参与保留期;cleanupInvalidOverrides 清理并落库", () => {
    setRawConfig({ defaultDays: 5, playlistOverrides: { "pl-not-exist": 99, "pl-daily-today": 10 } });
    expect(getRetentionDays()).toBe(10);
    expect(getSmartShuffleSettings().invalidOverrides).toContain("pl-not-exist");
    expect(getRetentionDays()).toBe(10);
    const removed = cleanupInvalidOverrides();
    expect(removed).toEqual(["pl-not-exist"]);
    expect(getSmartShuffleConfigState().playlistOverrides).toEqual({ "pl-daily-today": 10 });
  });

  it("停用插件后仍按已保存配置推导窗口/保留期与设置", () => {
    setRawConfig({ defaultDays: 9, playlistOverrides: { "pl-daily-today": 21 } }, 0);
    expect(getEffectiveWindowDays("pl-daily-today")).toBe(21);
    expect(getRetentionDays()).toBe(21);
    const s = getSmartShuffleSettings();
    expect(s.enabled).toBe(false);
    expect(s.defaultDays).toBe(9);
    expect(smartShuffleApi().isEnabled()).toBe(false);
  });

  it("关键词逻辑 id 覆盖有效性要求关键词存在;删除关键词后清理失效", () => {
    sqlite
      .prepare("INSERT INTO keywords (id, keyword_raw, keyword_display, sort_order) VALUES ('kw-test01', '测试', '测试', 0)")
      .run();
    const logical = "pl-kw-test01";
    expect(isDeclaredLogicalPlaylist(logical)).toBe(true);
    expect(findPlaylistDeclaration(logical)?.kind).toBe("scope");
    const r = setPlaylistOverride(`${logical}:u1`, 14);
    expect(r.ok).toBe(true);
    expect(getSmartShuffleConfigState().playlistOverrides[logical]).toBe(14);
    expect(getEffectiveWindowDays(logical)).toBe(14);
    // 删关键词 → 声明失效 → 清理失效覆盖 + 重算保留期
    sqlite.prepare("DELETE FROM keywords WHERE id = 'kw-test01'").run();
    const res = onPluginDeclarationsChanged();
    expect(res.removed).toContain(logical);
    expect(getRetentionDays()).toBe(7);
  });

  it("普通歌单覆盖:删除歌单后清理覆盖并立即重算保留期清理历史", () => {
    sqlite
      .prepare("INSERT INTO users (id, username, password, salt, subsonic_salt) VALUES ('u-keep', 'u-keep', '', '', '')")
      .run();
    sqlite.prepare("INSERT INTO songs (id, title, path) VALUES ('s-keep', 's-keep', 'l:s:s-keep.mp3')").run();
    const now = new Date().toISOString();
    sqlite
      .prepare("INSERT INTO playlists (id, name, owner_id, is_public, created_at, updated_at) VALUES ('pl-ordinary-1', '普通歌单', 'u-keep', 0, ?, ?)")
      .run(now, now);
    const r = setPlaylistOverride("pl-ordinary-1", 30);
    expect(r.ok).toBe(true);
    expect(getRetentionDays()).toBe(30);
    // 20 天前的历史:保留期 30 时保留,回落到 7 后被立即清理
    const twentyDaysAgo = new Date(Date.now() - 20 * 86400000).toISOString();
    sqlite.prepare("INSERT INTO play_history (user_id, song_id, played_at) VALUES ('u-keep', 's-keep', ?)").run(twentyDaysAgo);
    sqlite.prepare("DELETE FROM playlists WHERE id = 'pl-ordinary-1'").run();
    const res = onPlaylistRemoved("pl-ordinary-1");
    expect(res.removedOverride).toBe(true);
    expect(res.retentionDays).toBe(7);
    expect(res.deleted).toBeGreaterThanOrEqual(1);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM play_history WHERE user_id='u-keep'").get()).toEqual({ n: 0 });
  });
});

describe("管理员写配置校验", () => {
  it("setDefaultDays 拒绝 <1 与非数字;合法值保存后立即生效", () => {
    expect(setDefaultDays(0).ok).toBe(false);
    expect(setDefaultDays("abc").ok).toBe(false);
    expect(setDefaultDays(14).ok).toBe(true);
    expect(getEffectiveWindowDays("pl-daily-today")).toBe(14);
  });

  it("setPlaylistOverride 校验目标存在/天数≥1;null 移除", () => {
    expect(setPlaylistOverride("pl-daily-today", 0).ok).toBe(false);
    expect(setPlaylistOverride("pl-no-such-playlist", 10).ok).toBe(false);
    const ok = setPlaylistOverride("pl-daily-today", 12);
    expect(ok.ok).toBe(true);
    expect(getEffectiveWindowDays("pl-daily-today")).toBe(12);
    const rm = setPlaylistOverride("pl-daily-today", null);
    expect(rm.ok).toBe(true);
    expect(getSmartShuffleConfigState().playlistOverrides["pl-daily-today"]).toBeUndefined();
  });

  it("通用插件配置保存:保留未传入的 playlistOverrides、归一物理 id、严格校验", () => {
    const existing = JSON.stringify({ defaultDays: 7, playlistOverrides: { "pl-daily-today": 12 }, baseUrl: "" });
    const keep = normalizeSmartShufflePluginConfigForSave(existing, { defaultDays: 5, baseUrl: "" });
    expect(keep.ok).toBe(true);
    if (keep.ok) {
      expect(keep.config.defaultDays).toBe(5);
      expect(keep.config.playlistOverrides).toEqual({ "pl-daily-today": 12 });
    }
    const bad = normalizeSmartShufflePluginConfigForSave(existing, { defaultDays: 0 });
    expect(bad.ok).toBe(false);
    const badOverride = normalizeSmartShufflePluginConfigForSave(existing, { playlistOverrides: { "pl-daily-today": -1 } });
    expect(badOverride.ok).toBe(false);
    const norm = normalizeSmartShufflePluginConfigForSave(existing, { playlistOverrides: { "pl-daily-roam:u1": 9 } });
    expect(norm.ok).toBe(true);
    if (norm.ok) expect(norm.config.playlistOverrides).toEqual({ "pl-daily-roam": 9 });
  });

  it("reset-config 保留已有 playlistOverrides,defaultDays 回 7", () => {
    const fresh = smartShuffleResetConfig(JSON.stringify({ defaultDays: 15, playlistOverrides: { "pl-daily-today": 10 } }));
    expect(fresh).toEqual({ defaultDays: 7, playlistOverrides: { "pl-daily-today": 10 } });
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

  it("getSettings 返回各逻辑歌单生效窗口与来源", () => {
    setRawConfig({ defaultDays: 7, playlistOverrides: { "pl-daily-local": 4 } });
    const s = smartShuffleApi().getSettings();
    expect(s.windows.find((w) => w.playlistId === "pl-daily-local")).toEqual({ playlistId: "pl-daily-local", days: 4, source: "override" });
    expect(s.windows.find((w) => w.playlistId === "pl-daily-today")).toEqual({ playlistId: "pl-daily-today", days: 7, source: "default" });
  });
});
