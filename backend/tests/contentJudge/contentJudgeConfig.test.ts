// ==================== 内容确定性判官配置(core-content-judge)回归守卫 ====================
// 判官配置真源 = plugins 表 core-content-judge 行 config；播放/下载/洗版共用。
// 2026-12-26 最高原则：判官永久开启不可关闭；唯一例外「无标签允许播放」默认 true（仅播放不落盘）；
// 无标签允许下载已移除；新增歌手别名核对开关（默认 true）。
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { sqlite } from "../../src/db/index.js";
import { invalidatePluginCatalog } from "../../src/plugins/registry.js";
import { CONTENT_JUDGE_PLUGIN_ID } from "../../src/services/plugin/core/contentJudge.js";
import {
  CONTENT_JUDGE_NUM_SPECS,
  getContentJudgeSettings,
  isContentJudgeEnabled,
  resetContentJudgeSettings,
  setContentJudgeSettings,
} from "../../src/services/contentJudge/config.js";

function writePluginConfig(config: Record<string, unknown> | string, enabled = 1): void {
  const raw = typeof config === "string" ? config : JSON.stringify(config);
  const now = new Date().toISOString();
  sqlite.prepare("DELETE FROM plugins WHERE name = ?").run(CONTENT_JUDGE_PLUGIN_ID);
  sqlite
    .prepare(
      `INSERT INTO plugins (id, name, version, description, manifest, enabled, config, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(CONTENT_JUDGE_PLUGIN_ID, CONTENT_JUDGE_PLUGIN_ID, "1.0.0", "", "{}", enabled, raw, now, now);
  invalidatePluginCatalog();
}

function pluginRow(): { enabled: number; config: string } | undefined {
  return sqlite
    .prepare("SELECT enabled, config FROM plugins WHERE name = ?")
    .get(CONTENT_JUDGE_PLUGIN_ID) as any;
}

function clearConfig(): void {
  sqlite.prepare("DELETE FROM plugins WHERE name = ?").run(CONTENT_JUDGE_PLUGIN_ID);
  invalidatePluginCatalog();
}

beforeEach(() => {
  clearConfig();
});

afterEach(() => {
  delete process.env.PREFETCH_INTEGRITY_DELTA_SEC;
  delete process.env.PREFETCH_INTEGRITY_DELTA_SEC_BITRATE;
  delete process.env.PREFETCH_INTEGRITY_OFF;
  delete process.env.PREFETCH_PRECHECK_WAIT_MS;
  clearConfig();
});

describe("contentJudgeConfig 读优先级与钳制(core-content-judge 插件配置)", () => {
  it("① 无插件行:回落模块默认(判官永久开 / 无标签允许播放开 / 别名开 / 3s / 10s / 64KB / 3000ms)", () => {
    const s = getContentJudgeSettings();
    expect(isContentJudgeEnabled()).toBe(true);
    expect(s.allowTaglessPlayback).toBe(true);
    expect(s.allowArtistAlias).toBe(true);
    expect(s.durationDeltaSec).toBe(3);
    expect(s.bitrateDeltaSec).toBe(10);
    expect(s.minAudioKB).toBe(64);
    expect(s.precheckWaitMs).toBe(3000);
    // 已移除字段不再存在于设置对象
    expect("enabled" in (s as any)).toBe(false);
    expect("allowTaglessDownload" in (s as any)).toBe(false);
  });

  it("⑩ 无标签允许播放/歌手别名开关默认 true；可保存/重置；非布尔值忽略；旧字段被清理", () => {
    expect(getContentJudgeSettings().allowArtistAlias).toBe(true);
    expect(getContentJudgeSettings().allowTaglessPlayback).toBe(true);

    const off = setContentJudgeSettings({ allowArtistAlias: false });
    expect(off.allowArtistAlias).toBe(false);
    expect(JSON.parse(pluginRow()!.config).allowArtistAlias).toBe(false);

    // 非布尔值不生效（保持现值）
    const ignored = setContentJudgeSettings({ allowArtistAlias: "no" });
    expect(ignored.allowArtistAlias).toBe(false);

    // 无标签允许播放可保存 false/true；非布尔值忽略
    expect(setContentJudgeSettings({ allowTaglessPlayback: false }).allowTaglessPlayback).toBe(false);
    expect(JSON.parse(pluginRow()!.config).allowTaglessPlayback).toBe(false);
    expect(setContentJudgeSettings({ allowTaglessPlayback: "no" } as any).allowTaglessPlayback).toBe(false);
    expect(setContentJudgeSettings({ allowTaglessPlayback: true }).allowTaglessPlayback).toBe(true);

    // 保存时携带旧字段：enabled/allowTaglessDownload 忽略并清理；allowTaglessPlayback 保留
    const cleaned = setContentJudgeSettings({
      enabled: false,
      allowTaglessPlayback: false,
      allowTaglessDownload: true,
      allowArtistAlias: true,
    } as any);
    expect(cleaned.allowArtistAlias).toBe(true);
    expect(cleaned.allowTaglessPlayback).toBe(false);
    const stored = JSON.parse(pluginRow()!.config);
    expect(stored.allowArtistAlias).toBe(true);
    expect(stored.allowTaglessPlayback).toBe(false);
    expect("enabled" in stored).toBe(false);
    expect("allowTaglessDownload" in stored).toBe(false);

    const reset = resetContentJudgeSettings();
    expect(reset.allowArtistAlias).toBe(true);
    expect(reset.allowTaglessPlayback).toBe(true);
  });

  it("② 无配置时 env 兜底:数值 env 生效，PREFETCH_INTEGRITY_OFF 无法关闭判官", () => {
    process.env.PREFETCH_INTEGRITY_OFF = "1";
    process.env.PREFETCH_INTEGRITY_DELTA_SEC = "30";
    process.env.PREFETCH_INTEGRITY_DELTA_SEC_BITRATE = "120";
    process.env.PREFETCH_PRECHECK_WAIT_MS = "1500";
    const s = getContentJudgeSettings();
    expect(isContentJudgeEnabled()).toBe(true);
    expect(s.durationDeltaSec).toBe(30);
    expect(s.bitrateDeltaSec).toBe(120);
    expect(s.precheckWaitMs).toBe(1500);
  });

  it("③ 插件配置优先于 env；旧 enabled:false 配置无法关闭判官", () => {
    process.env.PREFETCH_INTEGRITY_DELTA_SEC = "30";
    setContentJudgeSettings({ durationDeltaSec: 45 });
    expect(getContentJudgeSettings().durationDeltaSec).toBe(45);
    writePluginConfig({ enabled: false, durationDeltaSec: 45 });
    expect(isContentJudgeEnabled()).toBe(true);
    expect(getContentJudgeSettings().durationDeltaSec).toBe(45);
    // 保存时旧 enabled 字段被清理
    setContentJudgeSettings({ durationDeltaSec: 50 });
    expect("enabled" in JSON.parse(pluginRow()!.config)).toBe(false);
  });

  it("④ 越界值 clamp 到范围端(单字段坏不掉整包)", () => {
    const s = setContentJudgeSettings({
      durationDeltaSec: 0, // < 1 ⇒ 1
      bitrateDeltaSec: 99999, // > 1800 ⇒ 1800
      minAudioKB: 1, // < 8 ⇒ 8
      precheckWaitMs: 99999, // > 9000 ⇒ 9000
    });
    expect(s.durationDeltaSec).toBe(1);
    expect(s.bitrateDeltaSec).toBe(1800);
    expect(s.minAudioKB).toBe(8);
    expect(s.precheckWaitMs).toBe(9000);
    expect(setContentJudgeSettings({ precheckWaitMs: 0 }).precheckWaitMs).toBe(0);
  });

  it("⑤ 合并语义 + 落库 plugins 表即时生效 + 强制 enabled=1", () => {
    setContentJudgeSettings({ durationDeltaSec: 40 });
    const s = setContentJudgeSettings({ minAudioKB: 128 });
    expect(s.durationDeltaSec).toBe(40);
    expect(s.minAudioKB).toBe(128);
    const row = pluginRow()!;
    expect(row.enabled).toBe(1);
    const stored = JSON.parse(row.config);
    expect(stored.durationDeltaSec).toBe(40);
    expect(stored.minAudioKB).toBe(128);
  });

  it("⑥ 旧字段名(integrityEnabled / integrityDeltaSec / allowTaglessDownload)不再读取；allowTaglessPlayback 读取", () => {
    writePluginConfig({
      integrityEnabled: false,
      integrityDeltaSec: 25,
      integrityBitrateDeltaSec: 70,
      allowTaglessPlayback: false,
      allowTaglessDownload: true,
      enabled: false,
    });
    const s = getContentJudgeSettings();
    expect(isContentJudgeEnabled()).toBe(true);
    expect(s.durationDeltaSec).toBe(3);
    expect(s.bitrateDeltaSec).toBe(10);
    expect(s.allowArtistAlias).toBe(true);
    expect(s.allowTaglessPlayback).toBe(false);
    expect("allowTaglessDownload" in (s as any)).toBe(false);
  });

  it("⑦ 坏 JSON / 非数值字段不坏包", () => {
    writePluginConfig("{not-json");
    expect(getContentJudgeSettings().durationDeltaSec).toBe(3);
    writePluginConfig(JSON.stringify({ durationDeltaSec: "abc", minAudioKB: 128 }));
    const s = getContentJudgeSettings();
    expect(s.durationDeltaSec).toBe(3);
    expect(s.minAudioKB).toBe(128);
  });

  it("⑧ 恢复默认:清空插件 config ⇒ 回落 env/默认", () => {
    process.env.PREFETCH_INTEGRITY_DELTA_SEC = "25";
    setContentJudgeSettings({ durationDeltaSec: 40 });
    const s = resetContentJudgeSettings();
    expect(s.durationDeltaSec).toBe(25);
    expect(JSON.parse(pluginRow()!.config)).toEqual({});
  });

  it("⑨ 范围规格表自洽:min ≤ def ≤ max(新默认 3/10/64/3000)", () => {
    for (const [k, spec] of Object.entries(CONTENT_JUDGE_NUM_SPECS)) {
      expect(spec.min, k).toBeLessThanOrEqual(spec.def);
      expect(spec.def, k).toBeLessThanOrEqual(spec.max);
    }
    expect(CONTENT_JUDGE_NUM_SPECS.durationDeltaSec.def).toBe(3);
    expect(CONTENT_JUDGE_NUM_SPECS.bitrateDeltaSec.def).toBe(10);
    expect(CONTENT_JUDGE_NUM_SPECS.minAudioKB.def).toBe(64);
    expect(CONTENT_JUDGE_NUM_SPECS.precheckWaitMs.def).toBe(3000);
  });
});
