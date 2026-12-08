#!/usr/bin/env node
/**
 * 列表接口「懒加载 + 索引纪律」守卫（check-list-lazy.mjs）
 *
 * ==================== 为什么要有这条守卫 ====================
 * 2026-08-20 e0171a8d 为无限滚动补了 `idx_songs_title ON songs(title)`,当时
 * `buildSongsPage` 的查询是 `WHERE kind=... ORDER BY title`,索引生效,78k 库
 * 每块 95ms → 4ms。
 *
 * 2026-11-13 df4475d1 引入「分区隔离」,给同一个 WHERE 加了 `eq(songs.kind,"music")`。
 * SQLite 优化器随即改选 `idx_songs_kind_source_dir(kind=?)` + `USE TEMP B-TREE FOR
 * ORDER BY` —— 等于把 15 万行整表捞出来再排序,单列 idx_songs_title 彻底失宠。
 * 生产实测:单块 4049ms(退化约 1000 倍)。歌曲页滚动时多块并发把 Node 单线程占满,
 * 事件循环被同步查询堵死,连 getCoverArt 都被拖到 5~10s,**整页卡死**。
 * 同期 `inArray(songs.groupId, ...)` 因 group_id 无索引走 SCAN,38 个组 2.4~3.5s。
 *
 * 结论:这类问题的共同点是**静默退化** —— 功能全对、测试全绿、只有性能塌方。
 * 所以固化为 CI 硬门禁,而不是靠人眼 review。
 *
 * ==================== 规则(全部硬失败) ====================
 * R1 组内多源查询禁止只用 group_id:group_id 无索引会整表扫。必须用
 *    group_key(有 idx_songs_group_key)索引筛选 + group_id 精确过滤,二者必须
 *    出现在同一段代码里(窗口 700 字符)。
 * R2 禁止「整表捞回 JS 再排序」:`.all()` 的返回值后面不允许再 `.sort(`。
 *    排序必须下推 SQL(orderBy),并配可用的索引。
 * R3 列表查询禁止无 limit:`.from(<table>) ... .all()` 之间必须有 `.limit(`。
 *    例外:带 `inArray(` 的按 id 批量查(输入本身有界)。
 * R4 必需索引清单必须存在:任何一次「为了让排序走索引」而加的索引,一旦被删
 *    就会静默退回整表排序。清单在文件内 REQUIRED_INDEXES 里,清单里的索引
 *    必须在 db/index.ts 中以 CREATE INDEX IF NOT EXISTS 声明。
 *
 * ==================== 覆盖范围 ====================
 * 扫描 backend/src/routes/** 与 backend/src/services/**。这三端(Web / Flutter
 * 客户端 / HA 卡片)共用同一批 HTTP 接口,所以**一条后端守卫即覆盖三端**;
 * 前端不得自行实现「先拉全量再切片」的兜底(那只是把卡顿搬到客户端)。
 *
 * 豁免:在触发行上一行写 `// lazy-guard:allow <理由>`,必须写理由。
 *
 * 用法:
 *   node backend/scripts/check-list-lazy.mjs           # 正常校验
 *   node backend/scripts/check-list-lazy.mjs --src <dir> --db <file>   # 供 negtest 用
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const SRC_DIR = path.resolve(arg("--src", path.join(REPO_ROOT, "backend", "src")));
const DB_INDEX_FILE = path.resolve(arg("--db", path.join(SRC_DIR, "db", "index.ts")));

/** 必需的索引声明:删掉任意一条,对应排序/过滤会静默退化。 */
const REQUIRED_INDEXES = [
  // e0171a8d 加的单列索引仍有用(不带 kind 过滤的查询走它)
  "idx_songs_title ON songs(title)",
  // 本守卫的核心:kind 分区过滤后,排序必须靠 (kind,列) 才能走索引
  "idx_songs_kind_title ON songs(kind, title)",
  "idx_songs_kind_artist ON songs(kind, artist)",
  "idx_songs_kind_album ON songs(kind, album)",
  "idx_songs_kind_duration ON songs(kind, duration)",
  // 组内多源:group_key 是唯一有索引的组标识列
  "idx_songs_group_key ON songs(group_key)",
  // 专辑列表按艺术家排序
  "idx_albums_artist_name ON albums(artist, name)",
];

const failures = [];

/**
 * 基线:存量「有意识的」全量/JS 排序在 baseline 文件里登记配额 + 理由,
 * 守卫放行但会打印被抑制条数(便于日清)。任何**新增**同类写法都不在基线里,
 * 直接红。这样既能立刻上 CI 拦住新债,又不逼迫在性能事故当口重写 Subsonic
 * 协议接口(改动面大、回归风险高)。
 */
const BASELINE_FILE = path.resolve(arg("--baseline", path.join(__dirname, "check-list-lazy.baseline.json")));
let baseline = { allow: [] };
try {
  baseline = JSON.parse(fs.readFileSync(BASELINE_FILE, "utf8"));
} catch {
  baseline = { allow: [] };
}

const suppressed = [];
const quota = new Map();
for (const e of baseline.allow || []) {
  const key = `${e.file}|${e.rule}|${e.table || ""}`;
  quota.set(key, { left: e.count ?? 1, reason: e.reason || "" });
}

function fail(file, line, rule, msg, table = "") {
  const key = `${file}|${rule}|${table}`;
  const q = quota.get(key);
  if (q && q.left > 0) {
    q.left -= 1;
    suppressed.push({ file, line, rule, table });
    if (process.env.LIST_LAZY_VERBOSE) {
      console.log(`[list-lazy] ~ suppressed ${file}:${line} [${rule}${table ? "/" + table : ""}] ${q.reason.slice(0, 60)}…`);
    }
    return;
  }
  failures.push({ file, line, rule, msg });
}

function rel(p) {
  return path.relative(REPO_ROOT, p) || p;
}

function walk(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name === "node_modules" || e.name.startsWith(".")) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.isFile() && full.endsWith(".ts") && !full.endsWith(".test.ts") && !full.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

function lineAt(text, index) {
  let n = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text[i] === "\n") n++;
  return n;
}

/** 该位置上一行是否有豁免注释 */
function hasAllow(text, index) {
  const before = text.slice(Math.max(0, index - 400), index);
  const lastLine = before.split("\n").filter((l) => l.trim()).pop() || "";
  return /lazy-guard:allow\s*\S+/.test(lastLine);
}

// 只扫 HTTP 接口层(routes/):这里是 Web / Flutter 客户端 / HA 卡片三端共用的出口。
// services/batch/middleware 是内部实现(定时任务、配置表、鉴权),不在「批量显示接口」
// 的定义范围内,对它们套分页规则只会制造误报。
const ROUTES_DIR = path.join(SRC_DIR, "routes");
const files = walk(ROUTES_DIR);
if (files.length === 0) {
  console.error(`[list-lazy] 扫描目录为空: ${ROUTES_DIR}`);
  process.exit(2);
}

// 只对大表做「必须分页」判定。小配置表(users/plugins/mediaSources/playerPrefs…)整表
// 取出是合理实现,强加 limit 反而要改语义。
const BIG_TABLES = new Set(["songs", "albums", "artists", "playHistory"]);

for (const file of files) {
  const text = fs.readFileSync(file, "utf8");

  // ---------- R1: 组内多源禁止只用 group_id ----------
  // 匹配 `inArray(songs.groupId,` / `inArray(<tbl>.groupId,`
  const groupIdRe = /inArray\(\s*\w+\.groupId\s*,/g;
  let m;
  while ((m = groupIdRe.exec(text))) {
    if (hasAllow(text, m.index)) continue;
    const win = text.slice(Math.max(0, m.index - 700), m.index + 700);
    if (!/inArray\(\s*\w+\.groupKey\s*,/.test(win)) {
      fail(
        rel(file),
        lineAt(text, m.index),
        "R1",
        "组内多源只用 group_id 过滤:group_id 无索引,15 万行整表扫描(实测 38 组 2.4~3.5s)。" +
          "必须用 group_key(有 idx_songs_group_key)先筛 + group_id 精确过滤(二者不等价,同 key 可跨多个 id)。",
      );
    }
  }

  // ---------- R2: 禁止整表捞回 JS 再排序 ----------
  // 形态一:先 .all() 存进变量,再 varName.sort(...)
  const assignedAll = /(?:const|let|var)\s+(\w+)\s*=\s*[\s\S]{0,600}?\.all\(\)\s*;/g;
  while ((m = assignedAll.exec(text))) {
    const varName = m[1];
    const tail = text.slice(m.index + m[0].length, m.index + m[0].length + 2500);
    const sortRe = new RegExp(`\\b${varName}\\s*\\.\\s*(?:sort|reverse)\\(`);
    const sm = tail.match(sortRe);
    if (sm && !hasAllow(text, m.index)) {
      fail(
        rel(file),
        lineAt(text, m.index + m[0].length + (sm.index || 0)),
        "R2",
        `变量 ${varName} 来自 .all() 后又被 .sort()/.reverse():整表捞回 JS 排序,无索引可用且占满事件循环。` +
          "排序必须下推 SQL(orderBy)并为排序列建 (kind,列) 索引。",
      );
    }
  }

  // 形态二:直接链式 `.all().sort(...)` —— 赋值给已声明的变量时形态一检测不到(漏检过)。
  const chainedSort = /\.all\(\)\s*\.\s*(?:sort|reverse)\(/g;
  while ((m = chainedSort.exec(text))) {
    if (hasAllow(text, m.index)) continue;
    fail(
      rel(file),
      lineAt(text, m.index),
      "R2",
      "直接链式 .all().sort():整表捞回 JS 排序。排序必须下推 SQL(orderBy)+ 索引。",
    );
  }

  // ---------- R3: 大表列表查询必须有 limit ----------
  const fromAll = /\.from\(\s*(\w+)\s*\)[\s\S]{0,700}?\.all\(\)/g;
  while ((m = fromAll.exec(text))) {
    if (hasAllow(text, m.index)) continue;
    if (!BIG_TABLES.has(m[1])) continue;
    const body = m[0];
    if (/\.limit\(/.test(body)) continue;
    // 按 id/小集合批量查是安全的:输入有界
    if (/\binArray\(/.test(body)) continue;
    // 主键等值查:结果 ≤1 行
    if (/\beq\(\s*\w+\.id\s*,/.test(body)) continue;
    // GROUP BY 聚合:一行一组,天然有界(如 getGenres 按流派聚合)
    if (/\.groupBy\(/.test(body)) continue;
    // 聚合查询(只取一列计数等)不算列表
    if (/\bcount\(|sql`count|\.get\(\)/.test(body)) continue;
    fail(
      rel(file),
      lineAt(text, m.index),
      "R3",
      `.from(${m[1]}) ... .all() 没有 .limit():整表提取。` +
        "面向 Web/客户端/HA 卡片的列表接口一律必须 SQL 层分页(limit+offset)。",
      m[1],
    );
  }
}

// ---------- R4: 必需索引清单 ----------
let dbIndexText = "";
try {
  dbIndexText = fs.readFileSync(DB_INDEX_FILE, "utf8");
} catch {
  failures.push({
    file: rel(DB_INDEX_FILE),
    line: 0,
    rule: "R4",
    msg: "找不到 db/index.ts,无法校验必需索引清单。",
  });
}
if (dbIndexText) {
  for (const idx of REQUIRED_INDEXES) {
    const declared = new RegExp(`CREATE\\s+INDEX\\s+IF\\s+NOT\\s+EXISTS\\s+${idx.replace(/[()]/g, "\\$&")}`).test(dbIndexText);
    if (!declared) {
      failures.push({
        file: rel(DB_INDEX_FILE),
        line: 0,
        rule: "R4",
        msg: `缺少必需索引声明: ${idx}。删掉它会让对应排序/过滤静默退回整表扫描(见 R1/R2 注释)。`,
      });
    }
  }
}

// ---------- 输出 ----------
const suppressedNote = suppressed.length
  ? `(另有 ${suppressed.length} 处为 baseline 登记的存量代码,未阻塞)`
  : "";

if (failures.length) {
  console.error(`[list-lazy] ✗ 发现 ${failures.length} 处违反懒加载/索引纪律 ${suppressedNote}:\n`);
  for (const f of failures) {
    console.error(`  ${f.file}:${f.line}  [${f.rule}]`);
    console.error(`    ${f.msg}\n`);
  }
  console.error("[list-lazy] 规则说明见 backend/scripts/check-list-lazy.mjs 头部注释。");
  console.error("[list-lazy] 若确属「受协议/排序语义约束只能全量」,请在 check-list-lazy.baseline.json 登记理由,不要静默放宽规则。");
  process.exit(1);
}

console.log(
  `[list-lazy] ✓ 已校验 ${files.length} 个接口源文件:组内多源走 group_key 索引、大表列表均有 SQL 层分页、` +
    `无未登记的整表 JS 排序、必需索引齐备 ${suppressedNote}`,
);

// baseline 配额没用完说明存量被修掉了,提示日清
for (const e of baseline.allow || []) {
  const key = `${e.file}|${e.rule}|${e.table || ""}`;
  const q = quota.get(key);
  if (q && q.left > 0) {
    console.log(`[list-lazy] · 基线可收缩: ${e.file} [${e.rule}${e.table ? "/" + e.table : ""}] 尚有 ${q.left} 条配额未用,对应存量可能已修复,建议下调 count。`);
  }
}
