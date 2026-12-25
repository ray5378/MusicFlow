#!/usr/bin/env node
// ==================== 弹层/下拉窗口主题样式守卫(全局静态扫描) ====================
// 背景:歌单/音乐/专辑/艺术家等页面的搜索来源(聚合等)、筛选、排序、卡片菜单、管理菜单,
// 以及各管理页的 el-select 下拉,均走 Element Plus 的 teleported 浮层(el-dropdown /
// el-select / el-popover / el-tooltip / el-popconfirm / el-time-picker)。
// 这些浮层若主题处理不当,会出现用户可见的"弹窗没匹配好":
//   1) .el-dropdown-menu / .el-select-dropdown 是浮层内部面板,若和 .el-popper 一样
//      加边框/阴影/底色 → 双层边框 + 双层阴影;
//   2) el-dropdown 悬停默认用 EP 的 --el-color-primary-light-9(#fde2e8 固定浅粉),
//      深色皮肤下会闪一块亮粉;必须覆写为语义令牌;
//   3) .el-popper__arrow::before 被 border-color !important 硬覆写 → EP 原本按
//      placement 把两条边设 transparent 的菱形箭头变成整圈方框;
//   4) el-select 选中项实际类名是 .is-selected(不是 .selected),写错会落回 EP 默认色;
//   5) el-select 触发器 .el-select__wrapper 未覆写 → 与 el-input 观感不一致;
//   6) 浮层相关样式里写死颜色字面量 → 换皮肤后不跟随。
//
// 本守卫把上述约束固化为 CI 检查(零依赖 node 脚本,由 run-all-guards 自动枚举):
//   R1 .el-popper 容器必须用语义令牌声明 background/border/box-shadow
//   R2 内部面板(.el-dropdown-menu/.el-select-dropdown/.el-time-panel/.el-picker-panel)
//      不得再声明非 transparent 的底色 / 非 none 的边框或阴影(防双层框)
//   R3 el-dropdown 必须覆写 --el-dropdown-menuItem-hover-fill/color 为语义令牌,
//      且 .el-dropdown-menu__item 的 hover/focus 使用令牌
//   R4 el-select 下拉项必须覆盖 hover / .is-selected / .is-disabled 且用令牌
//   R5 禁止在 .el-popper__arrow 规则里写 border/border-color(会破坏菱形透明边)
//   R6 el-select 触发器 .el-select__wrapper 必须使用令牌声明底色/描边
//   R7 已使用的浮层组件必须有其专属主题覆写类名(防新增组件漏主题)
//   R8 浮层相关规则内禁止硬编码颜色字面量
//
// 用法: node backend/scripts/check-popper-theme.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const FRONT_SRC = path.join(ROOT, "frontend/src");
const GLOBAL_SCSS = path.join(FRONT_SRC, "assets/styles/global.scss");
const THEMES_SCSS = path.join(FRONT_SRC, "assets/styles/themes.scss");

const violations = [];
const rel = (p) => path.relative(ROOT, p).replace(/\\/g, "/");

// 浮层组件 → 必须存在的专属主题覆写类名
const REQUIRED_CLASSES = {
  "el-dropdown": ["el-dropdown-menu__item"],
  "el-select": ["el-select-dropdown__item", "el-select__wrapper"],
  "el-popover": ["el-popover"],
  "el-tooltip": ["el-tooltip"],
  "el-popconfirm": ["el-popconfirm"],
  "el-time-picker": ["el-time-panel"],
  "el-date-picker": ["el-picker-panel"],
  "el-cascader": ["el-popper"],
  "el-autocomplete": ["el-popper"],
  "el-color-picker": ["el-popper"],
  "el-tree-select": ["el-popper"],
  "el-mention": ["el-popper"],
};
const POPPER_COMPONENTS = Object.keys(REQUIRED_CLASSES);
const INNER_PANELS = ["el-dropdown-menu", "el-select-dropdown", "el-time-panel", "el-picker-panel"];
const POPPER_SELECTOR_TOKENS = [
  "el-popper", "el-dropdown-menu", "el-select-dropdown", "el-select__wrapper",
  "el-popover", "el-tooltip", "el-popconfirm", "el-time-panel", "el-picker-panel",
];
const HEX_RE = /(?<![&\w])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![0-9a-zA-Z_-])/g;
const FUNC_RE = /\b(?:rgba?|hsla?)\([^)]*\)/gi;

/** 去掉注释但保留换行,避免注释里的示例/说明误报。 */
function stripComments(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  let state = "normal";
  while (i < n) {
    const c = src[i];
    const next = src[i + 1];
    if (state === "normal") {
      if (c === "'") { state = "single"; out += c; i++; continue; }
      if (c === '"') { state = "double"; out += c; i++; continue; }
      if (c === "`") { state = "backtick"; out += c; i++; continue; }
      if (c === "/" && next === "*") { state = "block"; out += "  "; i += 2; continue; }
      if (c === "/" && next === "/" && src[i - 1] !== ":") { state = "line"; out += "  "; i += 2; continue; }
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
    if (c === "\\") { out += c + (next ?? ""); i += 2; continue; }
    if ((state === "single" && c === "'") || (state === "double" && c === '"') || (state === "backtick" && c === "`")) {
      state = "normal"; out += c; i++; continue;
    }
    out += c; i++;
  }
  return out;
}

/** 轻量 SCSS 解析:展开嵌套选择器,产出 { selector, prop, value, line } 声明列表。 */
function parseScss(src, file) {
  const text = stripComments(src);
  const decls = [];
  const stack = []; // { selector, at }
  let i = 0;
  const n = text.length;
  let line = 1;
  let prelude = "";
  let preludeLine = 1;

  function flushDecl() {
    const raw = prelude.trim();
    prelude = "";
    if (!raw || !stack.length) return;
    const top = stack[stack.length - 1];
    if (top.at) return;
    const idx = raw.indexOf(":");
    if (idx <= 0) return;
    const prop = raw.slice(0, idx).trim();
    const value = raw.slice(idx + 1).trim();
    if (!/^-{0,2}[a-zA-Z]/.test(prop)) return;
    decls.push({ selector: top.selector, prop, value, line: preludeLine, file });
  }

  while (i < n) {
    const c = text[i];
    if (c === "\n") line++;
    if (!prelude.trim()) preludeLine = line;
    if (c === "{") {
      const selRaw = prelude.trim();
      prelude = "";
      const parent = stack.length ? stack[stack.length - 1].selector : "";
      if (selRaw.startsWith("@")) {
        stack.push({ selector: parent, at: true });
      } else {
        const parts = selRaw.split(",").map((s) => s.trim()).filter(Boolean);
        const resolved = parts.map((p) => {
          if (!parent) return p;
          return p.includes("&") ? p.replace(/&/g, parent) : `${parent} ${p}`;
        }).join(", ");
        stack.push({ selector: resolved, at: false });
      }
      i++; continue;
    }
    if (c === "}") {
      flushDecl();
      stack.pop();
      prelude = "";
      i++; continue;
    }
    if (c === ";") {
      flushDecl();
      i++; continue;
    }
    prelude += c;
    i++;
  }
  return decls;
}

const norm = (s) => s.replace(/\s+/g, " ").trim();
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function rulesFor(decls, classToken) {
  const re = new RegExp(`\\.${esc(classToken)}(?![\\w-])`);
  return decls.filter((d) => re.test(d.selector));
}
function hasSelectorClass(decls, classToken) {
  return rulesFor(decls, classToken).length > 0;
}
const usesVar = (v) => /var\(\s*--/.test(v);
const stripImp = (v) => v.toLowerCase().replace(/!important/g, "").trim();

// ---------- 1. 扫描已使用的浮层组件 ----------
const used = new Set();
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
      walk(full);
    } else if (/\.(vue|ts|tsx|js|mjs)$/.test(entry.name)) {
      const s = fs.readFileSync(full, "utf8");
      for (const m of s.matchAll(/<el-[a-z][a-z0-9-]*\b/gi)) {
        const name = m[0].slice(1).toLowerCase();
        if (POPPER_COMPONENTS.includes(name)) used.add(name);
      }
    }
  }
}
walk(FRONT_SRC);

// ---------- 2. 解析全局样式 ----------
const globalDecls = parseScss(fs.readFileSync(GLOBAL_SCSS, "utf8"), GLOBAL_SCSS);
const themeDecls = parseScss(fs.readFileSync(THEMES_SCSS, "utf8"), THEMES_SCSS);

function push(rule, msg, d) {
  violations.push({
    rule,
    file: d ? rel(d.file) : rel(GLOBAL_SCSS),
    line: d ? d.line : 0,
    msg,
  });
}

// R1 .el-popper 容器令牌化
{
  const popperRoot = globalDecls.filter((d) => norm(d.selector) === ".el-popper");
  for (const prop of ["background", "border", "box-shadow"]) {
    const hit = popperRoot.find((d) => d.prop.toLowerCase() === prop && usesVar(d.value));
    if (!hit) {
      violations.push({
        rule: "R1",
        file: rel(GLOBAL_SCSS),
        line: 0,
        msg: `缺少 .el-popper { ${prop}: var(--…) } —— 浮层容器必须使用语义令牌(底/框/阴影)`,
      });
    }
  }
}

// R2 内部面板不得重复声明底色/边框/阴影
for (const panel of INNER_PANELS) {
  for (const d of rulesFor(globalDecls, panel)) {
    const prop = d.prop.toLowerCase();
    const val = stripImp(d.value);
    if (prop === "background" || prop === "background-color") {
      if (!/^(transparent|none)$/.test(val)) {
        push("R2", `.${panel} 是浮层内部面板,不能再声明底色(${d.prop}: ${d.value}) —— 由外层 .el-popper 承担,否则出现双层底/框`, d);
      }
    } else if (prop === "box-shadow") {
      if (!/^(none|0)$/.test(val)) {
        push("R2", `.${panel} 是浮层内部面板,不能再声明阴影(${d.prop}: ${d.value}) —— 由外层 .el-popper 承担`, d);
      }
    } else if (prop === "border" || (prop.startsWith("border-") && !prop.startsWith("border-radius"))) {
      if (!/^(none|0|0px|transparent)/.test(val)) {
        push("R2", `.${panel} 是浮层内部面板,不能再声明边框(${d.prop}: ${d.value}) —— 由外层 .el-popper 承担`, d);
      }
    }
  }
}

// R3 el-dropdown 悬停变量 + item hover/focus 令牌化
if (used.has("el-dropdown")) {
  for (const prop of ["--el-dropdown-menuItem-hover-fill", "--el-dropdown-menuItem-hover-color"]) {
    if (!globalDecls.some((d) => d.prop === prop && usesVar(d.value))) {
      violations.push({
        rule: "R3",
        file: rel(GLOBAL_SCSS),
        line: 0,
        msg: `缺少 ${prop}: var(--…) 覆写 —— EP 默认悬停色是固定浅粉/品牌红,深色皮肤下会闪亮粉`,
      });
    }
  }
  const itemRules = rulesFor(globalDecls, "el-dropdown-menu__item");
  const hoverOk = itemRules.some((d) => /hover|focus/i.test(d.selector) && usesVar(d.value));
  if (!hoverOk) {
    violations.push({
      rule: "R3",
      file: rel(GLOBAL_SCSS),
      line: 0,
      msg: ".el-dropdown-menu__item 的 :hover/:focus 必须使用语义令牌(建议同时加 !important 压过 EP 的 :not(.is-disabled):hover)",
    });
  }
}

// R4 el-select 下拉项状态令牌化
if (used.has("el-select")) {
  const itemRules = rulesFor(globalDecls, "el-select-dropdown__item");
  const checks = [
    { re: /hover|hovering/i, name: "hover/hovering" },
    { re: /is-selected/i, name: ".is-selected(注意 EP 实际类名,不是 .selected)" },
    { re: /is-disabled/i, name: ".is-disabled" },
  ];
  for (const c of checks) {
    const ok = itemRules.some((d) => c.re.test(d.selector) && usesVar(d.value));
    if (!ok) {
      violations.push({
        rule: "R4",
        file: rel(GLOBAL_SCSS),
        line: 0,
        msg: `.el-select-dropdown__item 缺少 ${c.name} 的语义令牌覆写`,
      });
    }
  }
}

// R5 箭头规则禁止写 border/border-color(会覆盖 EP 按方向透明的菱形边)
for (const d of [...globalDecls, ...themeDecls]) {
  if (!/\.el-popper__arrow(?![\w-])/.test(d.selector)) continue;
  const prop = d.prop.toLowerCase();
  const val = stripImp(d.value);
  if ((prop === "border" || (prop.startsWith("border-") && !prop.startsWith("border-radius"))) && !/^(none|0)/.test(val)) {
    push("R5", `.el-popper__arrow 禁止写 ${d.prop}(${d.value}) —— 会覆盖 EP 的方向透明边,把菱形箭头变成整圈方框`, d);
  }
}

// R6 el-select 触发器令牌化
if (used.has("el-select")) {
  const wrapperRules = rulesFor(globalDecls, "el-select__wrapper");
  const bgOk = wrapperRules.some((d) => d.prop.toLowerCase() === "background" && usesVar(d.value));
  const shadowOk = wrapperRules.some((d) => d.prop.toLowerCase() === "box-shadow" && usesVar(d.value));
  if (!bgOk || !shadowOk) {
    violations.push({
      rule: "R6",
      file: rel(GLOBAL_SCSS),
      line: 0,
      msg: ".el-select__wrapper 必须用语义令牌声明 background 与 box-shadow —— 否则触发器与 el-input 观感不一致",
    });
  }
}

// R7 已使用浮层组件必须有专属主题覆写类名
for (const comp of used) {
  for (const cls of REQUIRED_CLASSES[comp] || []) {
    if (!hasSelectorClass(globalDecls, cls)) {
      violations.push({
        rule: "R7",
        file: rel(GLOBAL_SCSS),
        line: 0,
        msg: `页面使用了 <${comp}>,但 global.scss 缺少 .${cls} 主题覆写`,
      });
    }
  }
}

// R8 浮层相关规则禁止硬编码颜色
for (const d of [...globalDecls, ...themeDecls]) {
  const isPopper = POPPER_SELECTOR_TOKENS.some((t) => new RegExp(`\\.${esc(t)}(?![\\w-])`).test(d.selector));
  if (!isPopper) continue;
  const hits = [];
  for (const m of d.value.matchAll(HEX_RE)) hits.push(m[0]);
  for (const m of d.value.matchAll(FUNC_RE)) if (!/var\(/.test(m[0])) hits.push(m[0]);
  if (hits.length) {
    push("R8", `浮层规则内硬编码颜色 ${hits.join(", ")} —— 改用 themes.scss 语义令牌`, d);
  }
}

// ---------- 输出 ----------
const byRule = {};
for (const v of violations) (byRule[v.rule] ||= []).push(v);

console.log("弹层/下拉窗口主题样式守卫");
console.log(`  used popup components: ${[...used].sort().join(", ") || "(none)"}`);
console.log(`  global popper decls:   ${globalDecls.length}`);
console.log(`  violations:            ${violations.length}`);
console.log("");

const titles = {
  R1: "R1 — .el-popper 容器未使用语义令牌",
  R2: "R2 — 内部面板重复声明底色/边框/阴影(双层框)",
  R3: "R3 — el-dropdown 悬停态未令牌化",
  R4: "R4 — el-select 下拉项状态未令牌化",
  R5: "R5 — 箭头规则破坏 EP 菱形透明边",
  R6: "R6 — el-select 触发器未令牌化",
  R7: "R7 — 已用浮层组件缺少专属主题覆写",
  R8: "R8 — 浮层规则内硬编码颜色",
};
for (const rule of ["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8"]) {
  const list = byRule[rule] || [];
  if (!list.length) continue;
  console.log(`${titles[rule]} (${list.length})`);
  for (const v of list) {
    const loc = v.line ? `${v.file}:${v.line}` : v.file;
    console.log(`  ✗ ${loc}  ${v.msg}`);
  }
  console.log("");
}

if (violations.length) {
  console.log("✘ check failed — 修复以上弹层/下拉主题问题后重跑");
  process.exit(1);
} else {
  console.log("✓ check passed — 弹层/下拉窗口主题样式均使用语义令牌且无双层框/悬停色错配");
}
