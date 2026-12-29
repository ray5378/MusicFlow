#!/usr/bin/env node
// ==================== data 根目录单文件守卫 ====================
//
// 背景（2026-12-29）：`/app/backend/data` 根目录曾散落 4 个单文件 —— `.jwt-secret`、
// `.server-uuid`、`.preloaded-plugins`、`heap-limit.txt`。它们分别属于「应用持久化数据」
// 与「容器启动桥接状态」，却都写在数据根目录，既难以备份/迁移，也容易继续长出新的
// 零散文件。现约定：
//   · data 根目录只允许 **SQLite 数据库本体**：musicflow.db / musicflow.db-wal / musicflow.db-shm；
//   · 其余内容一律放进**子目录**（plugins / covers / online-covers / online-lyrics / cache / tmp / backups）；
//   · 需要持久化的配置/密钥/标记统一存数据库 settings 表，不再落根目录文件。
//
// 本守卫同时检查：
//   1) `backend/src/**/*.ts`：通过 `getDataDir()`（或由其赋值的变量）拼 data 根路径时，
//      首段必须是允许的子目录或 DB 文件名；动态拼接（变量/插值）一律拒绝。
//   2) `backend/entrypoint.sh` / `Dockerfile` / `docker-compose.yml` / `.github/workflows/*.yml` /
//      `backend/scripts/**/*`：出现 `/app/backend/data/<单文件>` 或 `${DATA_DIR}/<单文件>` 字面量
//      即拒绝（注释行不计）。
//   3) 内置自检：用若干已知反例片段验证规则能被触发，防止正则被改坏后假绿。
//
// 零依赖 node，挂 ci.yml 的 data-root-files-guard 作业 + 全量守卫自动枚举。
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "./lib/strip-comments.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SELF_REL = "backend/scripts/check-data-root-files.mjs";

/** data 根目录允许的子目录（新目录请同时在本表登记并说明用途）。 */
const ALLOWED_ROOT_DIRS = new Set([
  "plugins",
  "covers",
  "online-covers",
  "online-lyrics",
  "cache",
  "tmp",
  "backups",
]);
/** data 根目录允许的单文件：仅 SQLite 本体及其 WAL/SHM。 */
const ALLOWED_ROOT_FILES = new Set(["musicflow.db", "musicflow.db-wal", "musicflow.db-shm"]);

const errors = [];
let checks = 0;

const relOf = (p) => relative(ROOT, p).replace(/\\/g, "/");
const isAllowedSegment = (seg) => {
  const first = String(seg || "").split(/[\\/]/)[0].trim();
  if (!first) return true;
  return ALLOWED_ROOT_DIRS.has(first) || ALLOWED_ROOT_FILES.has(first);
};
const allowedHint = () =>
  `允许的 DB 文件: ${[...ALLOWED_ROOT_FILES].join(" / ")}; 允许的子目录: ${[...ALLOWED_ROOT_DIRS].join(" / ")}`;

/** 检查一个 data 根路径首段是否合法；返回违规描述或 null。 */
function checkSegment(file, seg, via) {
  checks += 1;
  if (isAllowedSegment(seg)) return null;
  return `${file}: 禁止在 data 根目录放置单文件（命中 "${seg}"，来源 ${via}）。data 根目录只允许 DB 文件与子目录 —— ${allowedHint()}`;
}

/** 检查一段代码/配置文本（已决定是否剥注释）。返回违规列表（不写全局 errors）。 */
function inspectContent(file, raw, { stripJsComments }) {
  const out = [];
  let text = raw;
  if (stripJsComments) {
    text = stripComments(raw);
  } else {
    // shell / yaml / Dockerfile：去掉整行 # 注释，避免说明文字误报
    text = raw
      .split("\n")
      .filter((l) => !l.trim().startsWith("#"))
      .join("\n");
  }

  // 1) /app/backend/data/<seg> 绝对路径字面量
  for (const m of text.matchAll(/\/app\/backend\/data\/([A-Za-z0-9_.-]+)/g)) {
    const v = checkSegment(file, m[1], `绝对路径字面量 /app/backend/data/${m[1]}`);
    if (v) out.push(v);
  }

  // 2) ${DATA_DIR...}/<seg> 模板/变量拼接
  for (const m of text.matchAll(/\$\{DATA_DIR[^}]*\}\/([^\s"'`/]+)/g)) {
    const seg = m[1];
    checks += 1;
    if (seg.includes("$") || seg.includes("{") || !isAllowedSegment(seg)) {
      out.push(
        `${file}: 禁止在 data 根目录放置单文件（命中 "${seg}"，来源 \${DATA_DIR}/...）。data 根目录只允许 DB 文件与子目录 —— ${allowedHint()}`,
      );
    }
  }

  if (!stripJsComments) return out;

  // 3) getDataDir() 及其派生变量参与的 path.join / path.resolve / 模板 / 拼接
  const dirVars = new Set();
  for (const m of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*getDataDir\s*\(\s*\)/g)) {
    dirVars.add(m[1]);
  }
  // 兼容脚本/代码里直接从 DATA_DIR 解析出的 dataDir 变量
  if (/\bdataDir\b/.test(text)) dirVars.add("dataDir");
  if (/\bdata_dir\b/.test(text)) dirVars.add("data_dir");

  const baseParts = ["getDataDir\\(\\)"];
  for (const v of dirVars) baseParts.push(`\\b${v}\\b`);
  const bases = baseParts.join("|");

  // 3a) path.join(base, "seg"...)
  const callRe = new RegExp(`(?:path\\.)?(?:join|resolve)\\(\\s*(?:${bases})\\s*,\\s*`, "g");
  for (const m of text.matchAll(callRe)) {
    const rest = text.slice(m.index + m[0].length);
    const lit = /^(['"`])([^'"`]*)\1/.exec(rest);
    if (lit) {
      const v = checkSegment(file, lit[2], `join/resolve 根路径 "${lit[2]}"`);
      if (v) out.push(v);
    } else {
      // 动态拼接无法静态确认不会写到根目录单文件 → 拒绝
      const tok = rest.slice(0, 60).split(/[,\n)]/)[0].trim();
      checks += 1;
      out.push(
        `${file}: data 根路径拼接禁止使用动态首段（"${tok}"）；请显式使用允许的子目录字面量或 DB 文件名 —— ${allowedHint()}`,
      );
    }
  }

  // 3b) 模板字面量 `${getDataDir()}/seg...`
  const tplRe = new RegExp(`\\$\\{\\s*(?:${bases})\\s*\\}\\/([^/\\s"'\`)]*)`, "g");
  for (const m of text.matchAll(tplRe)) {
    const seg = m[1];
    if (seg.includes("$") || seg.includes("{")) {
      checks += 1;
      out.push(
        `${file}: data 根路径模板禁止动态首段（"\${...}/${seg}"）；请显式使用允许的子目录字面量或 DB 文件名 —— ${allowedHint()}`,
      );
      continue;
    }
    const v = checkSegment(file, seg, `模板字符串 \${getDataDir()}/...`);
    if (v) out.push(v);
  }

  // 3c) 字符串拼接 base + "/seg..."
  const concatRe = new RegExp(`(?:${bases})\\s*\\+\\s*(['"\`])\\/([^'"\`]*)`, "g");
  for (const m of text.matchAll(concatRe)) {
    const v = checkSegment(file, m[2], `字符串拼接 base + "/..."`);
    if (v) out.push(v);
  }

  return out;
}

function walkFiles(dir, exts) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry);
    const st = statSync(abs);
    if (st.isDirectory()) {
      if (entry === "node_modules" || entry === "dist" || entry === ".git") continue;
      out.push(...walkFiles(abs, exts));
    } else if (exts.some((e) => entry.endsWith(e))) {
      out.push(abs);
    }
  }
  return out;
}

// ---------- 扫描目标 ----------
// 1) backend/src 下 TS 源码
for (const abs of walkFiles(join(ROOT, "backend/src"), [".ts"])) {
  const rel = relOf(abs);
  const raw = readFileSync(abs, "utf8");
  errors.push(...inspectContent(rel, raw, { stripJsComments: true }));
}

// 2) backend/scripts 下脚本（排除本守卫自身），防止脚本直接往 data 根落文件
for (const abs of walkFiles(join(ROOT, "backend/scripts"), [".mjs", ".cjs", ".mts"])) {
  const rel = relOf(abs);
  if (rel === SELF_REL) continue;
  const raw = readFileSync(abs, "utf8");
  errors.push(...inspectContent(rel, raw, { stripJsComments: true }));
}

// 3) 容器/部署配置
for (const rel of ["backend/entrypoint.sh", "Dockerfile", "docker-compose.yml"]) {
  const abs = join(ROOT, rel);
  if (!existsSync(abs)) {
    checks += 1;
    errors.push(`缺少文件：${rel}`);
    continue;
  }
  errors.push(...inspectContent(rel, readFileSync(abs, "utf8"), { stripJsComments: false }));
}

// 4) GitHub workflows（防止 workflow 步骤写/挂 data 根单文件）
for (const abs of walkFiles(join(ROOT, ".github/workflows"), [".yml", ".yaml"])) {
  const rel = relOf(abs);
  errors.push(...inspectContent(rel, readFileSync(abs, "utf8"), { stripJsComments: false }));
}

// ---------- 守卫自检：反例必须被规则命中（防止正则改坏假绿） ----------
function selfTest() {
  const badCases = [
    { code: 'const p = path.join(getDataDir(), "secret.txt");', seg: "secret.txt" },
    { code: 'const dataDir = getDataDir(); writeFileSync(path.join(dataDir, "cache.json"));', seg: "cache.json" },
    { code: 'writeFileSync(`${getDataDir()}/.flag`, "1");', seg: ".flag" },
    { code: 'const base = getDataDir(); writeFileSync(base + "/state.bin");', seg: "state.bin" },
    { code: 'writeFileSync(path.join(getDataDir(), dynName));', seg: "动态首段" },
    { code: 'const p = "/app/backend/data/legacy.key";', seg: "legacy.key" },
  ];
  for (const c of badCases) {
    const hits = inspectContent("__selftest__", c.code, { stripJsComments: true });
    if (!hits.some((h) => h.includes(c.seg))) {
      errors.push(`守卫自检失败：反例未被命中（期望命中 "${c.seg}"）：${c.code}`);
    }
  }
  const goodCases = [
    'const a = path.join(getDataDir(), "plugins", id);',
    'const b = path.join(getDataDir(), "covers");',
    'const c = path.join(dataDir, "musicflow.db");',
    'writeFileSync(`${getDataDir()}/cache/cover-render/x.webp`, buf);',
    'const d = "/app/backend/data/online-covers";',
  ];
  for (const code of goodCases) {
    const hits = inspectContent("__selftest__", code, { stripJsComments: true });
    if (hits.length) errors.push(`守卫自检失败：合法样例被误判（${hits[0]}）：${code}`);
  }
}
selfTest();

if (errors.length) {
  console.error(`✗ data 根目录单文件守卫失败：${errors.length} 项违规（共 ${checks} 条检查）`);
  for (const e of errors) console.error("  ✗ " + e);
  process.exit(1);
}
console.log(
  `✅ data 根目录单文件守卫通过：${checks} 条检查全部成立（data 根只允许 DB 三件套 + 子目录 ${[...ALLOWED_ROOT_DIRS].join("/")}）`,
);
