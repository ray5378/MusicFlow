// 任务文档 line 487：插件身份 / capability / 签名 / 调度器未变守卫。
// MUST be the first import: 隔离 DATA_DIR 后再加载插件模块(部分模块顶层 import db)。
import "../plugins/_env.js";

import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initDatabase } from "../../src/db/index.js";
import { registerBuiltinPlugins } from "../../src/plugins/builtins.js";
import { BUILTIN_ONLY_CAPABILITIES, PLUGIN_CAPABILITIES } from "../../src/plugins/types.js";
import { dailyRoamManifest, dailyRoamPlugin } from "../../src/services/plugin/dailyRoam.js";
import {
  keywordRoamManifest,
  keywordRoamPlugin,
  runKeywordRoamDailyJob,
  recommendLocalKeywords,
  recommendLocalKeywordsFull,
} from "../../src/services/plugin/keywordRoam.js";
import { dailyRecommendManifest, dailyRecommendPlugin } from "../../src/services/plugin/dailyRecommend.js";
import { localRecommendManifest, localRecommendPlugin } from "../../src/services/plugin/localRecommend.js";
import { randomSongsManifest, randomSongsPlugin } from "../../src/services/plugin/randomSongs.js";
import { smartShuffleManifest, smartShufflePlugin } from "../../src/services/plugin/core/smartShuffle.js";

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");
const readSrc = (rel: string) => fs.readFileSync(path.join(SRC_ROOT, rel), "utf8");
const stripComments = (code: string) =>
  code.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");

const schemaKeys = (m: any): string[] => (m.configSchema || []).map((f: any) => f.key);

beforeAll(() => {
  if (!process.env.APP_VERSION) process.env.APP_VERSION = "1.0.0";
  initDatabase();
  registerBuiltinPlugins();
});

describe("插件身份与 capability 未变(阶段 3/4 改造只增可选钩子)", () => {
  it("daily-roam: 仍是原插件(comboPlaylist + homePlaylistId + 原 configSchema 键)", () => {
    expect(dailyRoamManifest.id).toBe("daily-roam");
    expect(dailyRoamManifest.type).toBe("recommender");
    expect(dailyRoamManifest.capabilities).toEqual(["comboPlaylist"]);
    expect(dailyRoamManifest.homePlaylistId).toBe("pl-daily-roam");
    expect(dailyRoamManifest.playlistPolicy).toBe("user-scoped");
    expect(schemaKeys(dailyRoamManifest)).toEqual([
      "count",
      "sourcePlaylists",
      "showOnHome",
      "homePosition",
      "scheduleEnabled",
      "runOnBoot",
      "batchParallel",
    ]);
  });

  it("keyword-roam: 仍是原插件(localPlatformRecommend + 原 configSchema 键,不新增 capability)", () => {
    expect(keywordRoamManifest.id).toBe("keyword-roam");
    expect(keywordRoamManifest.type).toBe("recommender");
    expect(keywordRoamManifest.capabilities).toEqual(["localPlatformRecommend"]);
    expect(keywordRoamManifest.playlistPolicy).toBe("user-scoped");
    expect((keywordRoamManifest as any).homePlaylistId).toBeUndefined();
    expect(schemaKeys(keywordRoamManifest)).toEqual([
      "count",
      "keywords",
      "homeCount",
      "sortOrder",
      "scheduleEnabled",
      "runOnBoot",
      "batchParallel",
    ]);
  });

  it("固定推荐四插件身份/capability/配置键未变,仅新增 playlistPolicy 与可选生成钩子", () => {
    expect([dailyRecommendManifest.id, dailyRecommendManifest.capabilities, dailyRecommendManifest.homePlaylistId]).toEqual([
      "daily-recommend",
      ["dailyPlaylist"],
      "pl-daily-today",
    ]);
    expect([localRecommendManifest.id, localRecommendManifest.capabilities, localRecommendManifest.homePlaylistId]).toEqual([
      "local-recommend",
      ["localPlaylist"],
      "pl-daily-local",
    ]);
    expect([randomSongsManifest.id, randomSongsManifest.capabilities, randomSongsManifest.homePlaylistId]).toEqual([
      "random-songs",
      ["recommendPlaylist"],
      "pl-random-songs",
    ]);
    for (const m of [dailyRecommendManifest, localRecommendManifest, randomSongsManifest]) {
      expect(m.type).toBe("recommender");
      expect(m.playlistPolicy).toBe("user-scoped");
      expect(m.defaultEnabled).toBe(true);
    }
    expect(schemaKeys(dailyRecommendManifest)).toEqual([
      "count",
      "candidates",
      "homeCount",
      "showOnHome",
      "homePosition",
      "scheduleEnabled",
      "runOnBoot",
      "batchParallel",
    ]);
    expect(schemaKeys(localRecommendManifest)).toEqual([
      "sourcePlaylists",
      "count",
      "excludeRecent",
      "showOnHome",
      "homePosition",
      "scheduleEnabled",
      "runOnBoot",
      "batchParallel",
    ]);
    expect(schemaKeys(randomSongsManifest)).toEqual([
      "count",
      "genre",
      "fromYear",
      "toYear",
      "refreshMinutes",
      "showOnHome",
      "homePosition",
      "scheduleEnabled",
      "runOnBoot",
      "batchParallel",
    ]);
  });

  it("core-smart-shuffle 是唯一新增内置插件(独立 core 插件 + 内置专用能力)", () => {
    expect(smartShuffleManifest.id).toBe("core-smart-shuffle");
    expect(smartShuffleManifest.type).toBe("core");
    expect(smartShuffleManifest.capabilities).toEqual(["smartShuffle"]);
    expect(smartShuffleManifest.defaultEnabled).toBe(true);
    expect(schemaKeys(smartShuffleManifest)).toEqual(["defaultDays"]);
    expect(BUILTIN_ONLY_CAPABILITIES).toContain("smartShuffle");
    expect(PLUGIN_CAPABILITIES.filter((c) => c === "smartShuffle")).toHaveLength(1);
  });
});

describe("插件方法签名未变", () => {
  it("runDailyJob()/recommendLocal() 签名与调度器调用面保持原样", () => {
    // 可选参数不增加必填位:runDailyJob(opts?)、recommendLocal(config?) 仍是 1 个参数。
    expect(dailyRoamPlugin.runDailyJob.length).toBe(1);
    expect(keywordRoamPlugin.runDailyJob.length).toBe(1);
    expect(keywordRoamPlugin.recommendLocal.length).toBe(1);
    expect(dailyRecommendPlugin.runDailyJob.length).toBe(1);
    expect(localRecommendPlugin.runDailyJob.length).toBe(1);
    expect(randomSongsPlugin.runDailyJob.length).toBe(1);
    expect(runKeywordRoamDailyJob.length).toBe(1);
    expect(recommendLocalKeywords.length).toBe(0);
    expect(recommendLocalKeywordsFull.length).toBe(0);
  });

  it("单用户生成钩子是可选新增:固定推荐/漫游/类合均已声明", () => {
    for (const impl of [dailyRoamPlugin, dailyRecommendPlugin, localRecommendPlugin, randomSongsPlugin, keywordRoamPlugin]) {
      expect(typeof (impl as any).generateForUser).toBe("function");
    }
    expect(typeof (keywordRoamPlugin as any).isDeclaredUserPlaylist).toBe("function");
    expect(typeof (keywordRoamPlugin as any).listDeclaredUserPlaylists).toBe("function");
  });

  it("smartShuffle 门面方法齐全且只读算法无第二份实现", () => {
    expect(typeof smartShufflePlugin.buildOrder).toBe("function");
    expect(typeof smartShufflePlugin.applyIncremental).toBe("function");
    expect(typeof smartShufflePlugin.getEffectiveWindowDays).toBe("function");
    expect(typeof smartShufflePlugin.getRetentionDays).toBe("function");
  });
});

describe("调度器与核心边界未变", () => {
  it("runSyncPipeline 仍按原能力清单与 comboPlaylist 遍历,不接入 smartShuffle", () => {
    const jobs = readSrc("batch/jobs.ts");
    expect(jobs).toMatch(/async\s+function\s+runSyncPipeline\s*\(/);
    expect(jobs).toMatch(
      /\[\s*["']dailyPlaylist["']\s*,\s*["']localPlaylist["']\s*,\s*["']recommendPlaylist["']\s*,\s*["']localPlatformRecommend["']\s*\]/,
    );
    expect(jobs).toMatch(/getEnabledByCapability\(\s*["']comboPlaylist["']\s*\)/);
    expect(jobs).not.toMatch(/getEnabledByCapability\(\s*["']smartShuffle["']\s*\)/);
    expect(readSrc("services/plugin/scheduleFields.ts")).not.toMatch(/SCHEDULED_CAPS[\s\S]*?["']smartShuffle["'][\s\S]*?\];/);
  });

  it("jobRunner 方法集合未扩展;fixedRecommend 无插件常量 import 与 BUILTIN_FIXED 硬编码", () => {
    const runner = stripComments(readSrc("services/plugin/jobRunner.ts"));
    expect(runner).not.toMatch(/generateForUser|ensureForUser/);
    const fixed = stripComments(readSrc("services/plugin/fixedRecommend.ts"));
    expect(fixed).not.toMatch(/BUILTIN_FIXED/);
    expect(fixed).not.toMatch(/from\s+["'][^"']*(keywordRoam|dailyRoam|dailyRecommend|localRecommend|randomSongs)\.js["']/);
  });

  it("核心(services/smartShuffle、services/player、fixedRecommend)无 pl-kw- 前缀或插件业务 import", () => {
    const files: string[] = [];
    for (const dir of ["services/smartShuffle", "services/player"]) {
      const abs = path.join(SRC_ROOT, dir);
      if (!fs.existsSync(abs)) continue;
      const walk = (d: string) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else if (e.name.endsWith(".ts")) files.push(p);
        }
      };
      walk(abs);
    }
    files.push(path.join(SRC_ROOT, "services/plugin/fixedRecommend.ts"));
    const biz = /(keywordRoam|dailyRoam|dailyRecommend|localRecommend|randomSongs|localPlatformRecommend|playlistSync)\.js/;
    for (const f of files) {
      const effective = stripComments(fs.readFileSync(f, "utf8"));
      expect(effective, `${f} 不得硬编码 pl-kw- 前缀`).not.toMatch(/pl-kw-/);
      const imports = effective.split("\n").filter((ln) => /import\s*.*from\s*["']/.test(ln));
      for (const ln of imports) {
        if (/plugin\/shared\.js["']/.test(ln)) continue;
        expect(biz.test(ln), `${f} 不得 import 插件业务: ${ln.trim()}`).toBe(false);
      }
    }
  });
});
