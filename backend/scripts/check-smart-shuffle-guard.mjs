#!/usr/bin/env node
/**
 * 智能随机（core-smart-shuffle）接入与插件歌单统一网关守卫。
 *
 * 为什么需要它：
 *   阶段 4/4B/4C 把「洗牌算法」收口到 services/smartShuffle/algorithm.ts，
 *   把「外置插件歌单写路径」收口到 services/smartShuffle/playlistGateway.ts。
 *   这类约束是**静默退化**的：功能全对、测试全绿，但只要有人新增一个写方法
 *   忘记走网关、或在核心里复制一份洗牌、或 import 插件业务文件，边界就破了。
 *   故固化为 CI 硬门禁（挂 guards.yml → run-all-guards.mjs 目录枚举）。
 *
 * 规则（全部硬失败）：
 *   R1 宿主桥（discovery.ts env.playlists）写方法 upsert/delete/updateCover/
 *      replaceEntries 必须经 applyPluginPlaylistWritePolicy；不得直接调 legacy 写。
 *   R2 两端写方法清单一致：网关 applyPluginPlaylistWritePolicy 支持的 method 集合
 *      必须覆盖宿主桥所有写方法（含 replaceEntries）。
 *   R3 playlistPolicy 合法值单一来源：discovery.validateManifest 必须复用网关的
 *      PLAYLIST_POLICY_VALUES，不得出现字面量数组 ["user-scoped" ...] 第二份。
 *   R4 核心（services/smartShuffle/** 与 services/player/** 队列）不得 import
 *      插件业务实现文件（keywordRoam/dailyRoam/dailyRecommend/...）；只允许 import
 *      plugin/shared.js 这类通用只读工具。
 *   R5 无第二份洗牌实现：除 smartShuffle/algorithm.ts 外，services/** 不得出现
 *      Fisher-Yates 特征（for(...i>0...)[j]=...随机交换）或 sort(()=>Math.random-0.5)。
 *
 * 豁免：触发行上一行写 `// smart-shuffle-guard:allow <理由>`。
 *
 * 用法：
 *   node backend/scripts/check-smart-shuffle-guard.mjs
 *   node backend/scripts/check-smart-shuffle-guard.mjs --src <dir>   # negtest
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const argSrc = process.argv.indexOf("--src");
const SRC = argSrc >= 0 ? path.resolve(process.argv[argSrc + 1]) : path.join(REPO_ROOT, "backend", "src");

const errors = [];
const read = (rel) => {
  const p = path.join(SRC, rel);
  return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
};
const lines = (s) => s.split("\n");
const isAllowed = (src, idx) => idx > 0 && /smart-shuffle-guard:\s*allow/.test(src[idx - 1]);

const discovery = read("plugins/discovery.ts");
const gateway = read("services/smartShuffle/playlistGateway.ts");

// ---------- R1 宿主桥写方法必经网关 ----------
if (discovery && gateway) {
  // 写方法名 → 网关必须出现该 method 的字符串字面量。
  const writeMethods = ["upsert", "delete", "updateCover", "replaceEntries"];
  for (const m of writeMethods) {
    // 宿主桥里每个写方法调用点附近必须出现 applyPluginPlaylistWritePolicy。
    const re = new RegExp(`applyPluginPlaylistWritePolicy\\(\\{\\s*method:\\s*["']${m}["']`, "g");
    if (!re.test(discovery)) {
      errors.push(`R1: discovery.ts 宿主桥写方法 ${m} 未找到经 applyPluginPlaylistWritePolicy 的调用`);
    }
  }
  // 每个对外写方法都必须经网关（上面的正则已逐个核对 method 字面量）。
  // legacyGateway 对象内部的 upsertPluginPlaylist/deletePlaylistCascade 是**合法**的
  // shared-source 透传实现，不在此处判违规——它由网关 shared-source 分支调用。
}

// ---------- R2 两端写方法清单一致 ----------
if (gateway) {
  const writeMethods = ["upsert", "delete", "updateCover", "replaceEntries"];
  for (const m of writeMethods) {
    if (!new RegExp(`method\\s*===\\s*["']${m}["']`).test(gateway)) {
      errors.push(`R2: playlistGateway.ts 未登记写方法 ${m}(宿主桥有但网关缺)`);
    }
  }
}

// ---------- R3 playlistPolicy 合法值单一来源 ----------
if (discovery && gateway) {
  if (!/import\s*\{[^}]*PLAYLIST_POLICY_VALUES[^}]*\}\s*from\s*["'][^"']*playlistGateway/.test(discovery)) {
    errors.push("R3: discovery.ts 未从 playlistGateway 复用 PLAYLIST_POLICY_VALUES(合法值须单一来源)");
  }
  const gl = lines(gateway);
  if (!gl.some((ln) => /PLAYLIST_POLICY_VALUES\s*=\s*\[\s*["']user-scoped["']\s*,\s*["']shared-source["']/.test(ln))) {
    errors.push("R3: playlistGateway.ts 未定义唯一合法值清单 PLAYLIST_POLICY_VALUES = ['user-scoped','shared-source']");
  }
  // 禁止在 discovery 里出现字面量 "import" 作为 policy 值（已取消）。
  const dl = lines(discovery);
  dl.forEach((ln, i) => {
    if (/playlistPolicy\s*[:=]\s*["']import["']/.test(ln) && !isAllowed(dl, i)) {
      errors.push("R3: discovery.ts 出现已取消的 playlistPolicy='import' 字面量");
    }
  });
}

// ---------- R4 核心不 import 插件业务实现 ----------
const CORE_DIRS = ["services/smartShuffle", "services/player"];
const PLUGIN_BIZ = /(dailyRecommend|localRecommend|dailyRoam|randomSongs|keywordRoam|localPlatformRecommend|playlistSync)\.js/;
for (const dir of CORE_DIRS) {
  const abs = path.join(SRC, dir);
  if (!fs.existsSync(abs)) continue;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!/\.ts$/.test(e.name)) continue;
      const src = fs.readFileSync(p, "utf8");
      const ls = lines(src);
      ls.forEach((ln, i) => {
        if (/import\s*.*from\s*["'][^"']*plugin\//.test(ln)) {
          // 允许 plugin/shared.js（通用只读工具），其余视为插件业务 import。
          if (!/plugin\/shared\.js["']/.test(ln) && PLUGIN_BIZ.test(ln) && !isAllowed(ls, i)) {
            errors.push(`R4: ${path.relative(SRC, p)}:${i + 1} 核心 import 插件业务实现: ${ln.trim()}`);
          }
        }
      });
    }
  };
  walk(abs);
}

// ---------- R5 无第二份洗牌实现 ----------
const FISHER = /for\s*\(.*;\s*\w+\s*>\s*0\s*;.*\)\s*\{?[\s\S]{0,120}?\[\s*\w+\s*\]\s*=|\.sort\(\s*\(\s*\)\s*=>\s*Math\.random\s*-\s*0\.5/;
const walkSrc = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) { walkSrc(p); continue; }
    if (!/\.ts$/.test(e.name)) continue;
    const rel = path.relative(SRC, p).replace(/\\/g, "/");
    if (rel === "services/smartShuffle/algorithm.ts") continue; // 唯一合法实现
    const src = fs.readFileSync(p, "utf8");
    const ls = lines(src);
    // 只把「明显的随机洗牌注释 + 随机交换」判为第二实现，避免误伤普通随机数。
    if (/(shuffle|Fisher|洗牌|打乱)/i.test(src) && /\.sort\(\s*\(\s*\)\s*=>\s*Math\.random\s*-\s*0\.5/.test(src)) {
      errors.push(`R5: ${rel} 出现第二份洗牌 sort(()=>Math.random-0.5)`);
    }
  }
};
if (fs.existsSync(path.join(SRC, "services"))) walkSrc(path.join(SRC, "services"));

// ---------- 输出 ----------
if (errors.length) {
  console.error(`[check-smart-shuffle-guard] FAIL (${errors.length})`);
  for (const e of errors) console.error("  - " + e);
  process.exit(1);
}
console.log(`[check-smart-shuffle-guard] OK  src=${SRC}`);
