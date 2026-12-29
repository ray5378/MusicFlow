// ==================== 内置插件规范校验（CI 用） ====================
//
// 用法：cd backend && DATA_DIR=<临时目录> npx tsx scripts/check-builtins.mts
// （DATA_DIR 指向可写临时目录：部分内置插件模块 import db，加载时需可创建 SQLite 文件）
//
// 校验「已纳入下方 BUILTINS 清单」的内置插件 manifest 是否符合插件开发规范：
//   ✅ 2026-09-19 起覆盖**全部 18 个**内置插件（BUILTINS 13 → 18，
//      补 daily-roam / random-songs / local-random-recommend /
//      airplay-renderer / sendspin-renderer，并同步扩了能力/权限白名单）。
//   1. validateManifest（与 plugins/discovery.ts 同规则：字段/类型/能力/权限白名单）
//   2. documentation 字段必填（插件详情页「功能介绍 + 处理逻辑」）
//   3. capabilities 全部在 VALID_CAPS 白名单内
//   4. 每项 capability 在 CAP_METHODS 中有方法映射（即能力被核心消费，声明不会静默失效）
//      —— **例外**：CONFIG_ONLY_CAPS 里的 core 能力是纯配置面（逻辑在核心，无 impl 方法），
//      不要求方法映射，但要求 CAP_DOC 说明其在核心的消费点。
//
// 2026-09-11 起**把 core 插件也纳入**：此前 BUILTINS 列表只覆盖非 core 内置插件，
// 而 VALID_TYPES / VALID_CAPS 里都没有 "core" 与 core 能力 → core 插件
// 「声明了能力但核心从不调用」可以静默发生（正是本脚本存在的意义）。
//
// 外置插件契约校验（含方法存在性）由 MusicFlow-plugins 仓库的 scripts/check.mjs 负责，
// 插件仓库 CI 每次 push 自动执行。

import fs from "fs";
import os from "os";
import path from "path";

// 必须在 import 插件模块之前设置：部分内置插件顶层 import db，会打开 SQLite 文件。
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mf-check-builtins-"));

// ---- 与 backend/src/plugins/discovery.ts 保持一致 ----
const VALID_TYPES = ["source", "importer", "recommender", "sync", "lyrics", "cover", "metadata", "renderer", "scrobbler", "artist", "core"];
const VALID_CAPS = [
  "search", "recommend", "playlistSongs", "stream", "lyrics", "webRotation",
  "playlistImport", "playlistFile", "dailyPlaylist", "localPlaylist",
  "playlistSync", "autoMatch",
  // 组合/通用推荐与清理能力(types.ts 有、sandbox.ts CAP_METHODS 亦有,此前漏列)
  "comboPlaylist", "recommendPlaylist", "localPlatformRecommend", "playlistCleanup",
  "lyricProvider", "coverProvider", "metadataProvider", "renderer", "scrobbler",
  "artistInfo",
  // core 内置行为插件(配置面在插件、逻辑在核心)
  "songGroup", "importGate", "streamFallback", "playPreference", "preProbe",
  // HAOS 内置智能家居控制台(配置面仅 HA 地址/令牌,连接与仪表板逻辑在核心 services/haos/*)
  "haos",
];
// 纯配置型 core 能力:无 impl 方法(逻辑在核心),故豁免 CAP_METHODS 映射要求。
// 每项必须写明「核心消费点」,便于人工核对"声明不会静默失效"。
const CONFIG_ONLY_CAPS: Record<string, string> = {
  songGroup: "services/plugin/core/songGroup.ts + 匹配/写入 group_id 的核心路径",
  importGate: "services/source/online/importGate.ts(passesImportGate)",
  streamFallback: "services/source/online/streamFallback.ts(ensurePlayableStream/findFallbackStream)",
  playPreference: "routes/rest/index.ts(resolvePreferredSong)读 shouldPreferLocal/shouldFallbackToWeb",
  preProbe: "services/player/QueueController.ts 预探测调度器读 readPreProbeConfig()",
  haos: "services/haos/config.ts(readHaosConfig) + runtime.ts(startHaosRuntime/reloadHaosRuntime) + routes/api/haos.ts(/rest/api/v1/haos/*) + /ws/haos",
};
// 能力 → 方法映射:与 sandbox.ts CAP_METHODS 基本一致,但以核心真实消费点为准
// （renderer 经 rendererHost/discover,sandbox.ts 未列;comboPlaylist 经
//   pluginAccess.comboPlaylistApi() 调 runDailyJob,sandbox.ts 也未列）。
const CAP_METHODS: Record<string, string[]> = {
  search: ["search"],
  recommend: ["recommend"],
  playlistSongs: ["playlistSongs"],
  stream: ["streamUrl"],
  lyrics: ["lyricUrl"],
  lyricProvider: ["searchLyrics"],
  coverProvider: ["searchCover"],
  metadataProvider: ["searchMetadata"],
  renderer: ["discover"],
  autoMatch: ["search"],
  scrobbler: ["onPlay", "onScrobble"],
  artistInfo: ["fetchArtistInfo"],
  playlistImport: ["canHandle", "fetchPlaylist"],
  playlistFile: ["canHandleFile", "parseFile"],
  dailyPlaylist: ["runDailyJob"],
  localPlaylist: ["runDailyJob"],
  playlistSync: ["runSyncJob"],
  comboPlaylist: ["runDailyJob"],
  recommendPlaylist: ["runDailyJob", "recommend"],
  localPlatformRecommend: ["runDailyJob", "recommendLocal"],
  playlistCleanup: ["runDailyJob"],
};
// 与 backend/src/plugins/host.ts 的 KNOWN_PERMISSIONS 保持一致。
const KNOWN_PERMISSIONS = [
  "log", "storage", "net", "command", "fs", "fs:music", "fs:external",
  "websocket", "jsenv",
  "songs:read", "songs:write", "playlists:read", "playlists:write", "inter-plugin", "crypto",
];

function validateManifest(m: any): string | null {
  if (!m || typeof m !== "object") return "manifest 必须是对象";
  if (typeof m.id !== "string" || !m.id) return "manifest.id 缺失";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(m.id)) return "manifest.id 只能含字母/数字/连字符,且不以连字符开头";
  if (typeof m.name !== "string" || !m.name) return "manifest.name 缺失";
  if (typeof m.version !== "string" || !m.version) return "manifest.version 缺失";
  if (!VALID_TYPES.includes(m.type)) return `manifest.type 非法: ${String(m.type)}`;
  if (!Array.isArray(m.capabilities) || m.capabilities.length === 0) return "manifest.capabilities 必须是非空数组";
  for (const c of m.capabilities) if (!VALID_CAPS.includes(c)) return `manifest.capabilities 含非法能力: ${String(c)}`;
  if (!Array.isArray(m.configSchema)) return "manifest.configSchema 必须是数组";
  if (Array.isArray(m.permissions)) {
    for (const p of m.permissions) {
      if (p === "*") continue;
      const base = p.includes(":") ? p.split(":")[0] + ".*" : p;
      if (!KNOWN_PERMISSIONS.includes(p) && !KNOWN_PERMISSIONS.includes(base)) {
        return `manifest.permissions 含未知权限: ${p}`;
      }
    }
  }
  return null;
}

// id → 模块路径 + manifest 导出名
const BUILTINS: Array<{ id: string; file: string; exportName: string }> = [
  { id: "qq-playlist-importer", file: "../src/services/plugin/importers/qq.js", exportName: "qqImporterManifest" },
  { id: "netease-playlist-importer", file: "../src/services/plugin/importers/netease.js", exportName: "neteaseImporterManifest" },
  { id: "musicflow-file-importer", file: "../src/services/plugin/importers/native.js", exportName: "nativeImporterManifest" },
  { id: "daily-recommend", file: "../src/services/plugin/dailyRecommend.js", exportName: "dailyRecommendManifest" },
  { id: "local-recommend", file: "../src/services/plugin/localRecommend.js", exportName: "localRecommendManifest" },
  { id: "playlist-sync", file: "../src/services/plugin/playlistSync.js", exportName: "playlistSyncManifest" },
  { id: "playlist-cleaner", file: "../src/services/plugin/playlistCleaner.js", exportName: "playlistCleanerManifest" },
  { id: "daily-roam", file: "../src/services/plugin/dailyRoam.js", exportName: "dailyRoamManifest" },
  { id: "random-songs", file: "../src/services/plugin/randomSongs.js", exportName: "randomSongsManifest" },
  { id: "local-random-recommend", file: "../src/services/plugin/localPlatformRecommend.js", exportName: "localPlatformRecommendManifest" },
  { id: "keyword-roam", file: "../src/services/plugin/keywordRoam.js", exportName: "keywordRoamManifest" },
  { id: "dlna-renderer", file: "../src/services/plugin/renderers/dlna.js", exportName: "dlnaRendererManifest" },
  { id: "airplay-renderer", file: "../src/services/plugin/renderers/airplay.js", exportName: "airplayRendererManifest" },
  { id: "sendspin-renderer", file: "../src/services/plugin/renderers/sendspin.js", exportName: "sendspinRendererManifest" },
  { id: "artist-info", file: "../src/services/plugin/artistInfo.js", exportName: "artistInfoManifest" },
  // 在线标签补全(metadataProvider + coverProvider + lyricProvider 三合一内置 provider)
  { id: "tag-provider", file: "../src/services/plugin/tagProvider.js", exportName: "tagProviderManifest" },
  // ---- core 内置行为插件(2026-09-11 起纳入校验；此前完全没被校验过) ----
  { id: "core-song-group", file: "../src/services/plugin/core/songGroup.js", exportName: "songGroupManifest" },
  { id: "core-play-preference", file: "../src/services/plugin/core/playPreference.js", exportName: "playPreferenceManifest" },
  { id: "core-import-gate", file: "../src/services/plugin/core/importGate.js", exportName: "importGateManifest" },
  { id: "core-stream-fallback", file: "../src/services/plugin/core/streamFallbackPlugin.js", exportName: "streamFallbackManifest" },
  { id: "core-pre-probe", file: "../src/services/plugin/core/preProbe.js", exportName: "preProbeManifest" },
  // HAOS 内置智能家居控制台(2026-12-30;配置面只有 HA 地址/长期令牌,连接与仪表板逻辑在 core 服务)
  { id: "haos", file: "../src/services/plugin/core/haos.js", exportName: "haosManifest" },
];

const errors: string[] = [];
let ok = 0;

for (const { id, file, exportName } of BUILTINS) {
  try {
    const mod: any = await import(file);
    const m = mod[exportName];
    if (!m) { errors.push(`[${id}] 模块未导出 ${exportName}`); continue; }

    const reason = validateManifest(m);
    if (reason) { errors.push(`[${id}] manifest 不合规: ${reason}`); continue; }

    if (typeof m.documentation !== "string" || m.documentation.trim().length < 20) {
      errors.push(`[${id}] documentation 字段缺失或过短(需 ≥20 字符的「功能介绍 + 处理逻辑」)`);
      continue;
    }

    // 每项能力必须在 CAP_METHODS 有映射（否则声明不被核心消费 = 静默失效）
    // 例外：纯配置型 core 能力（CONFIG_ONLY_CAPS）无 impl 方法，逻辑在核心。
    for (const cap of m.capabilities) {
      if (CONFIG_ONLY_CAPS[cap]) continue;
      if (!CAP_METHODS[cap]) {
        errors.push(`[${id}] 能力 ${cap} 不在 CAP_METHODS 映射表中(核心不会调用它)`);
      }
    }

    ok++;
    console.log(`  ✓ ${id} (${m.type}, ${m.capabilities.join("/")}) · documentation ${m.documentation.length} 字`);
  } catch (e: any) {
    errors.push(`[${id}] 模块加载失败: ${e?.message || e}`);
  }
}

console.log(`\n内置插件校验: ${ok}/${BUILTINS.length} 通过`);
if (errors.length > 0) {
  console.error("\n校验失败:");
  for (const e of errors) console.error("  ✗ " + e);
  process.exit(1);
}
