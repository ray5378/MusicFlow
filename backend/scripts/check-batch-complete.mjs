#!/usr/bin/env node
// ==================== 批量补全契约守卫(主仓库内置插件 + 宿主接线) ====================
//
// 背景:榜单/推荐/歌单导入这类批量任务若逐首调用 host.sources.complete,会变成
// 「每首歌一次宿主 RPC + 一次 importOnlineSongs」——指纹/歌手/专辑预载、事务、
// 计数刷新、封面回填全部按曲目数线性放大。外置插件统一走 host.sources.completeBatch
// (搜索仍串行,命中候选合并为一次批量入库);主仓库侧锁两件事:
//   1. 宿主接线不能丢:discovery 的 completeBatchFromSources / completeBatch 绑定、
//      sandbox 的 completeBatch 权限桥、sandboxWorker 的转发都必须存在;
//   2. 内置插件不得绕过批量通道:内置插件源码不得直接逐首 importOnlineSong( 或
//      在 TS 里调 host.sources.complete;批量导入路径(remoteImport)必须用
//      importOnlineSongs(,歌单同步/自动匹配必须走 matchUnmatchedPlaylistEntries(。
//
// 零依赖 node 脚本(同 check-home-perf.mjs),挂 ci.yml + guards.yml 自动枚举。
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const errors = [];
let checks = 0;

function textOf(rel) {
  const abs = join(root, rel);
  if (!existsSync(abs)) {
    errors.push(`缺少文件：${rel}`);
    return "";
  }
  return readFileSync(abs, "utf8");
}

function mustContain(rel, re, why) {
  checks += 1;
  const t = textOf(rel);
  if (!t) return;
  if (!re.test(t)) errors.push(`${rel}: ${why}`);
}

// 通用扫描:去掉注释与字符串(保留换行/行号),用于识别真实调用点
function stripCommentsAndStrings(code) {
  let out = "";
  let i = 0;
  const n = code.length;
  while (i < n) {
    const c = code[i];
    const d = i + 1 < n ? code[i + 1] : "";
    if (c === "/" && d === "/") {
      while (i < n && code[i] !== "\n") { out += " "; i++; }
      continue;
    }
    if (c === "/" && d === "*") {
      out += "  "; i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) {
        out += code[i] === "\n" ? "\n" : " "; i++;
      }
      if (i < n) { out += "  "; i += 2; }
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      out += " "; i++;
      while (i < n) {
        if (code[i] === "\\") { out += "  "; i += 2; continue; }
        if (code[i] === quote) { out += " "; i++; break; }
        out += code[i] === "\n" ? "\n" : " "; i++;
      }
      continue;
    }
    out += c; i++;
  }
  return out;
}

/** 返回内置/插件源码里的违规描述(空数组 = 通过)。供真实扫描与反例自测共用。 */
function scanPluginSource(rel, code) {
  const out = [];
  const stripped = stripCommentsAndStrings(code);
  const completeSites = stripped.match(/host\s*\.\s*sources\s*\.\s*complete\s*\(/g) || [];
  const batchSites = stripped.match(/host\s*\.\s*sources\s*\.\s*completeBatch\s*\(/g) || [];
  if (completeSites.length > 0 && batchSites.length === 0) {
    out.push(`${rel}: 调用了 host.sources.complete 但未接入 completeBatch —— 批量补全必须走完整批通道`);
  }
  if (completeSites.length > 1) {
    out.push(`${rel}: host.sources.complete 有 ${completeSites.length} 处调用点 —— 只允许保留 1 处旧宿主回退`);
  }
  const singleImport = stripped.match(/\bimportOnlineSong\s*\(/g) || [];
  if (singleImport.length > 0) {
    out.push(`${rel}: 内置插件不得直接调用单曲 importOnlineSong( —— 批量场景必须走 importOnlineSongs( / matchUnmatchedPlaylistEntries(`);
  }
  return out;
}

// ---------- 1. 宿主接线 ----------
mustContain(
  "backend/src/plugins/discovery.ts",
  /async function completeBatchFromSources\(/,
  "必须实现 completeBatchFromSources(批量补全:串行搜索 + 命中合并一次批量入库)",
);
mustContain(
  "backend/src/plugins/discovery.ts",
  /completeBatch:\s*async\s*\(/,
  "宿主 env.sources 必须绑定 completeBatch",
);
mustContain(
  "backend/src/plugins/sandbox.ts",
  /completeBatch\s*\(/,
  "SandboxHostEnv.sources 类型/绑定必须暴露 completeBatch",
);
mustContain(
  "backend/src/plugins/sandbox.ts",
  /hostAsync\("completeBatch"/,
  "sandbox 必须通过 hostAsync 暴露 completeBatch(并继承 songs:write 权限)",
);
mustContain(
  "backend/src/plugins/sandboxWorker.ts",
  /completeBatch:\s*\(list\)\s*=>\s*hostCall\("sources\.completeBatch"/,
  "sandboxWorker 必须转发 sources.completeBatch(否则 worker 线程插件调用不存在)",
);
mustContain(
  "docs/PLUGIN_DEV.md",
  /completeBatch\(list\)/,
  "PLUGIN_DEV.md 必须记录 host.sources.completeBatch 契约",
);

// ---------- 2. 内置插件批量路径 ----------
mustContain(
  "backend/src/services/plugin/remoteImport.ts",
  /importOnlineSongs\(/,
  "remoteImport 必须走批量 importOnlineSongs(",
);
mustContain(
  "backend/src/services/plugin/shared.ts",
  /matchUnmatchedPlaylistEntries\(/,
  "后台 auto-match 必须走批量 matchUnmatchedPlaylistEntries(",
);
mustContain(
  "backend/src/services/plugin/playlistSync.ts",
  /rebuildPlaylistEntries|matchPlaylistInBackground/,
  "歌单同步必须保留批量重建/后台匹配接线",
);

// 扫描内置插件实现目录,禁止单曲逐首入库/逐首宿主补全
const SCAN_DIRS = ["backend/src/services/plugin", "backend/src/plugins"];
const SKIP_FILES = new Set([
  "backend/src/plugins/discovery.ts",
  "backend/src/plugins/sandbox.ts",
  "backend/src/plugins/sandboxWorker.ts",
]);
function walk(relDir, acc) {
  const abs = join(root, relDir);
  if (!existsSync(abs)) return;
  for (const name of readdirSync(abs)) {
    const rel = `${relDir}/${name}`;
    const absChild = join(root, rel);
    if (statSync(absChild).isDirectory()) walk(rel, acc);
    else if (rel.endsWith(".ts") && !SKIP_FILES.has(rel) && !rel.includes("/__tests__/")) acc.push(rel);
  }
}
const files = [];
for (const d of SCAN_DIRS) walk(d, files);
for (const rel of files) {
  checks += 1;
  const code = readFileSync(join(root, rel), "utf8");
  for (const e of scanPluginSource(rel, code)) errors.push(e);
}

// ---------- 3. 守卫反例自测(证明规则不会空转) ----------
{
  const badOnlySingle = scanPluginSource("fixture-bad-single.js", `
    async function run(items) {
      for (const it of items) await host.sources.complete({ artist: it.a, title: it.t, album: "", duration: 0 });
    }`);
  checks += 1;
  if (badOnlySingle.length === 0) errors.push("守卫自测失败:仅逐首 complete 的夹具应被拦截");

  const badTwoSingle = scanPluginSource("fixture-bad-two.js", `
    function a() { return host.sources.complete({ album: "", duration: 0 }); }
    function b() { return host.sources.complete({ album: "", duration: 0 }); }
    function c(list) { return host.sources.completeBatch(list.map((x) => ({ album: "", duration: 0 }))); }`);
  checks += 1;
  if (!badTwoSingle.some((x) => x.includes("只允许保留 1 处"))) errors.push("守卫自测失败:两处 complete 夹具应被拦截");

  const good = scanPluginSource("fixture-good.js", `
    async function run(items) {
      if (host.sources && typeof host.sources.completeBatch === "function") {
        return await host.sources.completeBatch(items.map((it) => ({ artist: it.a, title: it.t, album: "", duration: 0 })));
      }
      const out = [];
      for (const it of items) out.push(await host.sources.complete({ artist: it.a, title: it.t, album: "", duration: 0 }));
      return out;
    }`);
  checks += 1;
  if (good.length !== 0) errors.push(`守卫自测失败:合规夹具不应被拦截(${good.join("; ")})`);
}

if (errors.length) {
  console.error(`✗ 批量补全契约守卫失败:${errors.length} 项违规(共 ${checks} 条断言)`);
  for (const e of errors) console.error(`  ✗ ${e}`);
  process.exit(1);
}
console.log(`✅ 批量补全契约守卫通过:${checks} 条断言全部成立(宿主 completeBatch 接线 + 内置插件批量路径 + 反例自测)`);
