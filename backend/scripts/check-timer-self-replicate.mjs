#!/usr/bin/env node
// ==================== 定时器自复制守卫(2026-12-31) ====================
// 背景:v5.6.0–v5.8.0 的 healthMonitor.start() 在 setInterval 回调里重新调用 arm(),
// 且旧的 timer 只有「配置变化」才 clear -> 定时器数量每分钟翻倍 1→2→4→…→2^n,
// 约 20 分钟把 V8 堆(256MB)打爆,容器每 20 分钟 OOM 重启一次。
//
// 规则(零依赖 node 脚本,自动被 run-all-guards.mjs 收纳):
//   R1 backend/src/services/monitor/healthMonitor.ts 的 start() 必须使用链式自调度
//      (setTimeout + 回调内先 this.timer = null 再 arm()),不得再出现 setInterval;
//   R2 全仓(backend/src + frontend/src)任何 setInterval 回调体内不得再创建 setInterval
//      (除非回调体内显式 clearInterval 了外层句柄);
//   R3 全仓任何「自身函数体内创建 setInterval,且其回调里又调用自身」的挂载函数,
//      回调内必须先置空句柄(timer = null / clearInterval / clearTimeout),否则判为自复制泄漏
//      (setTimeout 链式自调度是标准写法,不在此规则内);
//   R4 backend/tests/monitor/healthMonitor.test.ts 必须保留定时器数量回归断言(getTimerCount)。
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");

/** 去掉注释(保留字符串,字符串内的括号会在括号平衡时跳过)。 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

/** 从 openIdx 处的 ( 或 { 开始找配对的右括号,跳过字符串。找不到返回 -1。 */
function findBalanced(src, openIdx) {
  const open = src[openIdx];
  const close = open === "(" ? ")" : open === "{" ? "}" : "]";
  let depth = 0;
  let q = null;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (q) {
      if (ch === "\\") { i++; continue; }
      if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") { q = ch; continue; }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 收集所有 setInterval / setTimeout 调用: { kind, start, end, cbStart, cbEnd, cb }。 */
function collectTimerCalls(src) {
  const out = [];
  const re = /\b(setInterval|setTimeout)\s*\(/g;
  let m;
  while ((m = re.exec(src))) {
    const openParen = m.index + m[0].length - 1;
    const closeParen = findBalanced(src, openParen);
    if (closeParen < 0) continue;
    const inner = src.slice(openParen + 1, closeParen);
    // 回调参数:第一个 `{` 或 `=>` 之后;这里用「首个顶层逗号前的参数」近似,再对其中括号/花括号平衡。
    let depthP = 0, depthB = 0, comma = -1;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (ch === "(") depthP++;
      else if (ch === ")") depthP--;
      else if (ch === "{") depthB++;
      else if (ch === "}") depthB--;
      else if (ch === "," && depthP === 0 && depthB === 0) { comma = i; break; }
    }
    const firstArg = comma >= 0 ? inner.slice(0, comma) : inner;
    out.push({ kind: m[1], start: m.index, end: closeParen + 1, cb: firstArg, idx: out.length });
    // 避免正则在同一调用内重复扫描已覆盖内容
    re.lastIndex = closeParen + 1;
  }
  return out;
}

function walk(dir, exts, acc = []) {
  let entries;
  try { entries = readdirSync(dir); } catch { return acc; }
  for (const name of entries) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, exts, acc);
    else if (exts.some((e) => name.endsWith(e))) acc.push(full);
  }
  return acc;
}

let failures = 0;
function check(cond, msg) {
  if (cond) console.log("  \u2713 " + msg);
  else {
    failures++;
    console.error("  \u2717 " + msg);
  }
}
const relOf = (abs) => relative(ROOT, abs).replace(/\\/g, "/");

// ---------- R1: healthMonitor.start() 必须是单定时器链式自调度 ----------
const monitorPath = "backend/src/services/monitor/healthMonitor.ts";
const monitor = stripComments(read(monitorPath));
const startIdx = monitor.indexOf("start(): void");
const startBody = startIdx >= 0 ? monitor.slice(startIdx, startIdx + 1400) : "";
check(startIdx >= 0, "R1 healthMonitor.ts 存在 start(): void");
check(!/\bsetInterval\s*\(/.test(startBody), "R1 healthMonitor.start() 不得使用 setInterval(防自复制)");
check(/this\.timer\s*=\s*setTimeout\s*\(/.test(startBody), "R1 healthMonitor.start() 使用 setTimeout 链式自调度");
check(/this\.timer\s*=\s*null\s*;[\s\S]*?\barm\s*\(/.test(startBody), "R1 定时器回调内先置空 this.timer 再重挂 arm()");
check(/clearTimeout\s*\(\s*this\.timer\s*\)/.test(monitor), "R1 stop() 用 clearTimeout 清理 this.timer");

// ---------- R2/R3: 全仓扫描自复制定时器 ----------
const files = [
  ...walk(join(ROOT, "backend/src"), [".ts"]),
  ...walk(join(ROOT, "frontend/src"), [".ts", ".vue"]),
];
const r2Bad = [];
const r3Bad = [];

for (const abs of files) {
  const rel = relOf(abs);
  const src = stripComments(readFileSync(abs, "utf8"));
  const calls = collectTimerCalls(src);

  // R2: setInterval 回调体内不得再出现 setInterval
  for (const c of calls) {
    if (c.kind !== "setInterval") continue;
    if (/\bsetInterval\s*\(/.test(c.cb) && !/\bclearInterval\s*\(/.test(c.cb)) {
      r2Bad.push(`${rel}:${src.slice(0, c.start).split("\n").length}`);
    }
  }

  // R3: 函数体含 setInterval/setTimeout,且其中某定时器回调调用了函数自身,但回调未先置空/清理句柄
  const fnRe = /(?:\bfunction\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{|(?:\bconst|\blet|\bvar)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{)/g;
  const seenFn = new Set();
  let fm;
  while ((fm = fnRe.exec(src))) {
    const name = fm[1] || fm[2];
    if (!name || seenFn.has(name + "@" + fm.index)) continue;
    seenFn.add(name + "@" + fm.index);
    const braceIdx = src.indexOf("{", fm.index);
    if (braceIdx < 0) continue;
    const braceEnd = findBalanced(src, braceIdx);
    if (braceEnd < 0) continue;
    const body = src.slice(braceIdx, braceEnd + 1);
    if (!/\b(?:setInterval|setTimeout)\s*\(/.test(body)) continue;
    const innerCalls = collectTimerCalls(body);
    const selfRe = new RegExp(`\\b${name}\\s*\\(`);
    for (const ic of innerCalls) {
      // 只约束 setInterval:setTimeout 链式自调度(回调末尾再 setTimeout 下一拍)是标准单定时器模式;
      // 真正会指数复制的是 setInterval 回调里重入挂载函数(旧 healthMonitor 缺陷)。
      if (ic.kind !== "setInterval") continue;
      if (!selfRe.test(ic.cb)) continue;
      const hasReset = /\btimer\w*\s*=\s*null\b|[\w$.]*[Tt]imer\s*=\s*null\b|\bclearInterval\s*\(|\bclearTimeout\s*\(/.test(ic.cb);
      if (!hasReset) {
        const line = src.slice(0, fm.index + braceIdx).split("\n").length;
        r3Bad.push(`${rel}:${line} ${name} 在 ${ic.kind} 回调中自调用且未先置空/清理句柄`);
        break;
      }
    }
  }
}

check(r2Bad.length === 0, `R2 全仓无 setInterval 回调内再创建 setInterval${r2Bad.length ? " -> " + r2Bad.join(", ") : ""}`);
check(r3Bad.length === 0, `R3 全仓无「回调内自调用挂载函数且未置空句柄」的定时器自复制${r3Bad.length ? " -> " + r3Bad.join("; ") : ""}`);

// ---------- R4: 测试回归断言保留 ----------
const monitorTest = stripComments(read("backend/tests/monitor/healthMonitor.test.ts"));
check(/getTimerCount\s*\(\s*\)/.test(monitorTest), "R4 healthMonitor.test.ts 保留定时器数量回归断言(getTimerCount)");
check(/engine\.start\s*\(\s*\)/.test(monitorTest) && /advanceTimersByTimeAsync/.test(monitorTest), "R4 healthMonitor.test.ts 覆盖 start 后推进周期的定时器数量");

if (failures > 0) {
  console.error(`\n\u2717 定时器自复制守卫失败:${failures} 项违规`);
  process.exit(1);
}
console.log("\n\u2713 定时器自复制守卫通过");
