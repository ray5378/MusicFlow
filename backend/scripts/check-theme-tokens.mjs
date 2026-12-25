#!/usr/bin/env node
// ==================== 主题样式令牌守卫(全局静态扫描) ====================
// 背景:MusicFlow 有 4 套皮肤(dark-glass / dark-clean / light-clean / light-glass),
// 由 frontend/src/assets/styles/themes.scss 的语义令牌驱动。组件/弹窗若直接写死
// 颜色(例如 `background:#181a1f`、`rgba(0,0,0,.55)`),在另一套皮肤下就会露出
// 错误的深/浅色底或低对比文字(默认皮肤是 light-clean,写死深色尤其明显)。
//
// 本守卫是全项目防回归(零依赖 node 脚本,无需 npm install):
//   R1 颜色字面量禁用:frontend/src/** 内组件/页面/脚本不得出现硬编码 hex/rgb/hsl,
//      必须消费 themes.scss 语义令牌。仅 themes.scss(令牌定义)与 global.scss
//      (Element Plus 全局映射)豁免。
//   R2 四套皮肤令牌键一致:themes.scss 四个主题块必须定义完全相同的自定义属性集合,
//      防止新增令牌只补了部分皮肤导致另一套皮肤回退到初始值。
//   R3 令牌引用必须已定义:frontend/src 内所有 var(--mf-*) / var(--fnos-*) 必须在
//      令牌定义文件中存在,避免拼错或删令牌后静默失效。
//   R4 主题选择器集中管理:除 themes.scss / stores/theme.ts 外,组件不得写
//      [data-theme=...] 针对单套皮肤打补丁(应通过语义令牌表达)。
//
// 豁免方式(必须写原因,便于审计):
//   1) 文件级:文件前 40 行内写 `theme-exempt-file: 原因`
//      (仅限平台品牌色映射、浏览器 theme-color 这类必须写死字面量的文件)
//   2) 块级:`theme-exempt-start: 原因` ... `theme-exempt-end`
//      (仅限主题预览缩略图、品牌插画等四主题保持同一固定配色的区域)
//   3) 行级:行尾 `/* theme-exempt: 原因 */` 或 `// theme-exempt: 原因`
//
// 用法:
//   node backend/scripts/check-theme-tokens.mjs
// 退出码:通过 0;存在违规 1。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FRONT_SRC = path.join(ROOT, "frontend/src");
const THEMES_SCSS = path.join(FRONT_SRC, "assets/styles/themes.scss");
const GLOBAL_SCSS = path.join(FRONT_SRC, "assets/styles/global.scss");
const TOKEN_FILES = new Set([THEMES_SCSS, GLOBAL_SCSS]);
const THEME_SKINS = ["dark-glass", "dark-clean", "light-clean", "light-glass"];
const DATA_THEME_ALLOWED = new Set([THEMES_SCSS, path.join(FRONT_SRC, "stores/theme.ts")]);

const violations = [];
const rel = (p) => path.relative(ROOT, p).replace(/\\/g, "/");

/** 去掉注释但保留换行与字符串内容,避免注释里的示例颜色/主题名误报。 */
function stripComments(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  let state = "normal"; // normal | single | double | backtick | line | block | html
  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    if (state === "normal") {
      if (c === "'") { state = "single"; out += c; i++; continue; }
      if (c === '"') { state = "double"; out += c; i++; continue; }
      if (c === "`") { state = "backtick"; out += c; i++; continue; }
      if (c === "/" && next === "*") { state = "block"; out += "  "; i += 2; continue; }
      if (c === "/" && next === "/" && src[i - 1] !== ":") { state = "line"; out += "  "; i += 2; continue; }
      if (c === "<" && next === "!" && src[i + 2] === "-" && src[i + 3] === "-") {
        state = "html"; out += "    "; i += 4; continue;
      }
      out += c; i++; continue;
    }
    if (state === "line") {
      if (c === "\n") { state = "normal"; out += c; } else out += " ";
      i++; continue;
    }
    if (state === "block") {
      if (c === "*" && next === "/") { state = "normal"; out += "  "; i += 2; continue; }
      out += c === "\n" ? "\n" : " "; i++; continue;
    }
    if (state === "html") {
      if (c === "-" && next === "-" && src[i + 2] === ">") { state = "normal"; out += "   "; i += 3; continue; }
      out += c === "\n" ? "\n" : " "; i++; continue;
    }
    // 字符串内部:处理转义,保留内容
    if (c === "\\") { out += c + (next ?? ""); i += 2; continue; }
    if ((state === "single" && c === "'") || (state === "double" && c === '"') || (state === "backtick" && c === "`")) {
      state = "normal"; out += c; i++; continue;
    }
    out += c; i++;
  }
  return out;
}

/** 按花括号层级解析 themes.scss 的顶层主题块。 */
function parseThemeBlocks(scss) {
  const src = stripComments(scss);
  const blocks = new Map();
  let i = 0;
  const n = src.length;
  while (i < n) {
    const open = src.indexOf("{", i);
    if (open < 0) break;
    const prevClose = src.lastIndexOf("}", open);
    const sel = src.slice(prevClose + 1, open).trim();
    let depth = 1;
    let p = open + 1;
    while (p < n && depth > 0) {
      if (src[p] === "{") depth++;
      else if (src[p] === "}") depth--;
      p++;
    }
    const body = src.slice(open + 1, p - 1);
    const m = /^(?::root,\s*)?html\[data-theme="([a-z-]+)"\]$/.exec(sel);
    if (m) blocks.set(m[1], body);
    i = p;
  }
  return blocks;
}

function listFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
      out.push(...listFiles(full));
    } else if (/\.(vue|scss|css|ts|tsx|js|mjs)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

// ---------- R2: 四套皮肤令牌键一致 ----------
{
  const scss = fs.readFileSync(THEMES_SCSS, "utf8");
  const blocks = parseThemeBlocks(scss);
  const sets = new Map();
  for (const skin of THEME_SKINS) {
    const body = blocks.get(skin);
    if (!body) {
      violations.push({ rule: "R2", file: rel(THEMES_SCSS), line: 0, msg: `缺少主题块 html[data-theme="${skin}"]` });
      continue;
    }
    sets.set(skin, new Set([...body.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1])));
  }
  if (sets.size > 1) {
    const all = new Set([...sets.values()].flatMap((s) => [...s]));
    for (const [skin, set] of sets) {
      const missing = [...all].filter((k) => !set.has(k)).sort();
      if (missing.length) {
        violations.push({
          rule: "R2",
          file: rel(THEMES_SCSS),
          line: 0,
          msg: `主题 ${skin} 缺少令牌(其他皮肤已定义): ${missing.join(", ")}`,
        });
      }
    }
  }
}

// ---------- 扫描全部前端源码 ----------
const files = listFiles(FRONT_SRC);
const definedTokens = new Set();
const usedTokens = [];

// 注意:末尾禁止字母/数字/下划线/连字符,避免把 Vue 插槽简写 `#default`/`#badge` 误判成 hex。
const HEX_RE = /(?<![&\w])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![0-9a-zA-Z_-])/g;
const FUNC_RE = /\b(?:rgba?|hsla?)\([^)]*\)/gi;
const TOKEN_DEF_RE = /(--(?:mf|fnos)-[a-z0-9-]+)\s*:/g;
const VAR_USE_RE = /var\(\s*(--(?:mf|fnos)-[a-z0-9-]+)/g;

for (const file of files) {
  const raw = fs.readFileSync(file, "utf8");
  const stripped = stripComments(raw);
  const rawLines = raw.split("\n");
  const lines = stripped.split("\n");

  // 收集令牌定义(所有文件,含 themes/global)
  for (const m of stripped.matchAll(TOKEN_DEF_RE)) definedTokens.add(m[1]);
  // 收集令牌引用
  for (let i = 0; i < lines.length; i++) {
    for (const m of lines[i].matchAll(VAR_USE_RE)) {
      usedTokens.push({ token: m[1], file, line: i + 1 });
    }
  }

  if (TOKEN_FILES.has(file)) continue;

  // 文件级豁免
  const head = rawLines.slice(0, 40).join("\n");
  if (/theme-exempt-file\s*:/.test(head)) continue;

  // 行级/块级豁免 + R1 颜色字面量
  let inBlock = false;
  let blockReason = "";
  for (let i = 0; i < lines.length; i++) {
    const rawLine = rawLines[i] ?? "";
    const line = lines[i] ?? "";
    if (/theme-exempt-start\s*:/.test(rawLine)) {
      inBlock = true;
      blockReason = rawLine.trim();
      continue;
    }
    if (/theme-exempt-end/.test(rawLine)) {
      inBlock = false;
      blockReason = "";
      continue;
    }
    if (inBlock) continue;
    if (/theme-exempt\s*:/.test(rawLine)) continue;

    const hits = [];
    for (const m of line.matchAll(HEX_RE)) hits.push(m[0]);
    for (const m of line.matchAll(FUNC_RE)) {
      if (!/var\(/.test(m[0])) hits.push(m[0]);
    }
    if (hits.length) {
      violations.push({
        rule: "R1",
        file: rel(file),
        line: i + 1,
        msg: `硬编码颜色 ${hits.join(", ")} —— 改用 themes.scss 语义令牌，或加 theme-exempt 注释说明原因`,
        snippet: rawLine.trim().slice(0, 140),
      });
    }
  }

  // R4: 主题选择器集中管理
  if (!DATA_THEME_ALLOWED.has(file)) {
    for (let i = 0; i < lines.length; i++) {
      if (/data-theme\s*=/.test(lines[i]) || /\[data-theme/.test(lines[i])) {
        violations.push({
          rule: "R4",
          file: rel(file),
          line: i + 1,
          msg: "禁止在组件内写死 [data-theme=...] 单皮肤补丁 —— 应改为 themes.scss 语义令牌",
          snippet: (rawLines[i] ?? "").trim().slice(0, 140),
        });
      }
    }
  }
}

// ---------- R3: 引用必须已定义 ----------
for (const u of usedTokens) {
  if (!definedTokens.has(u.token)) {
    violations.push({
      rule: "R3",
      file: rel(u.file),
      line: u.line,
      msg: `引用了未定义的主题令牌 ${u.token}`,
    });
  }
}

// ---------- 输出 ----------
const byRule = { R1: [], R2: [], R3: [], R4: [] };
for (const v of violations) (byRule[v.rule] ||= []).push(v);

console.log("主题样式令牌守卫");
console.log(`  scanned:   ${files.length} files under frontend/src`);
console.log(`  tokens:    ${definedTokens.size} defined (4 skins × same key set)`);
console.log(`  violations: ${violations.length}`);
console.log("");

const titles = {
  R1: "R1 — 组件内硬编码颜色(必须改用语义令牌或显式豁免)",
  R2: "R2 — 四套皮肤令牌键不一致",
  R3: "R3 — 引用了未定义的令牌",
  R4: "R4 — 组件内写死单皮肤选择器",
};
for (const rule of ["R1", "R2", "R3", "R4"]) {
  const list = byRule[rule] || [];
  if (!list.length) continue;
  console.log(`${titles[rule]} (${list.length})`);
  for (const v of list) {
    const loc = v.line ? `${v.file}:${v.line}` : v.file;
    console.log(`  ✗ ${loc}  ${v.msg}`);
    if (v.snippet) console.log(`      ${v.snippet}`);
  }
  console.log("");
}

if (violations.length) {
  console.log("✘ check failed — 修复以上主题样式违规后重跑");
  process.exit(1);
} else {
  console.log("✓ check passed — 四套主题令牌一致,组件/弹窗均未硬编码颜色");
}
