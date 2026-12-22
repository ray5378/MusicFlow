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
  getRetentionSource,
  getSmartShuffleSettings,
  setDefaultDays,
  onPlaylistRemoved,
  onPluginDeclarationsChanged,
  normalizeSmartShufflePluginConfigForSave,
  smartShuffleResetConfig,
  purgeLegacyRetentionSetting,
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
    expect(getRetentionSource()).toEqual({ type: "default", days: 7 });
  });

  it("停用插件后仍按已保存配置读取窗口/保留期与设置", () => {
    setRawConfig({ defaultDays: 9, playlistOverrides: { "pl-daily-today": 21 } }, 0);
    expect(getEffectiveWindowDays("pl-daily-today")).toBe(9);
    expect(getRetentionDays()).toBe(9);
    const s = getSmartShuffleSettings();
    expect(s.enabled).toBe(false);
    expect(s.defaultDays).toBe(9);
    expect(s.retentionDays).toBe(9);
    expect((s as any).windows).toBeUndefined();
    expect(smartShuffleApi().isEnabled()).toBe(false);
  });

  it("purgeLegacyRetentionSetting 清理旧设置键并剔除 playlistOverrides 字段", () => {
    setRawConfig({ defaultDays: 8, playlistOverrides: { "pl-daily-local": 30 }, baseUrl: "" });
    sqlite.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('app.playHistoryRetentionDays', '30', 'x')").run();
    purgeLegacyRetentionSetting();
    const legacy = sqlite.prepare("SELECT value FROM settings WHERE key = 'app.playHistoryRetentionDays'").get();
    expect(legacy).toBeUndefined();
    const row = sqlite.prepare("SELECT config FROM plugins WHERE name = ?").get(SMART_SHUFFLE_PLUGIN_ID) as any;
    const cfg = JSON.parse(row.config);
    expect(cfg.defaultDays).toBe(8);
    expect(cfg.playlistOverrides).toBeUndefined();
    expect(cfg.baseUrl).toBe("");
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
  it("setDefaultDays 拒绝 <1 与非数字;合法值保存后立即生效并剔除旧覆盖表", () => {
    setRawConfig({ defaultDays: 7, playlistOverrides: { "pl-daily-local": 30 } });
    expect(setDefaultDays(0).ok).toBe(false);
    expect(setDefaultDays("abc").ok).toBe(false);
    expect(setDefaultDays(14).ok).toBe(true);
    expect(getEffectiveWindowDays("pl-daily-today")).toBe(14);
    expect(getRetentionDays()).toBe(14);
    const row = sqlite.prepare("SELECT config FROM plugins WHERE name = ?").get(SMART_SHUFFLE_PLUGIN_ID) as any;
    const cfg = JSON.parse(row.config);
    expect(cfg.defaultDays).toBe(14);
    expect(cfg.playlistOverrides).toBeUndefined();
  });

  it("通用插件配置保存:校验 defaultDays、剔除 playlistOverrides、保留其它键", () => {
    const existing = JSON.stringify({ defaultDays: 7, playlistOverrides: { "pl-daily-today": 12 }, baseUrl: "" });
    const keep = normalizeSmartShufflePluginConfigForSave(existing, { defaultDays: 5, baseUrl: "http://x" });
    expect(keep.ok).toBe(true);
    if (keep.ok) {
      expect(keep.config.defaultDays).toBe(5);
      expect(keep.config.baseUrl).toBe("http://x");
      expect(keep.config.playlistOverrides).toBeUndefined();
    }
    const bad = normalizeSmartShufflePluginConfigForSave(existing, { defaultDays: 0 });
    expect(bad.ok).toBe(false);
    // 旧客户端仍提交 playlistOverrides:忽略并从结果剔除
    const legacy = normalizeSmartShufflePluginConfigForSave(existing, { playlistOverrides: { "pl-daily-roam": 9 } });
    expect(legacy.ok).toBe(true);
    if (legacy.ok) expect(legacy.config.playlistOverrides).toBeUndefined();
  });

  it("reset-config 恢复默认 defaultDays=7 且不带覆盖表", () => {
    const fresh = smartShuffleResetConfig(JSON.stringify({ defaultDays: 15, playlistOverrides: { "pl-daily-today": 10 } }));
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

  it("getSettings 返回全局默认窗口与保留期", () => {
    setRawConfig({ defaultDays: 7, playlistOverrides: { "pl-daily-local": 4 } });
    const s = smartShuffleApi().getSettings();
    expect(s.defaultDays).toBe(7);
    expect(s.retentionDays).toBe(7);
    expect(s.retentionSource).toEqual({ type: "default", days: 7 });
  });
});
