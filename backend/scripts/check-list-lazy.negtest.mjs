#!/usr/bin/env node
/**
 * check-list-lazy.mjs 的反向验证(negtest)。
 *
 * 守卫最怕写成"永远绿":正则写错、路径扫空、豁免过宽 —— 都会让门禁形同虚设。
 * 这里用临时 fixture 造出四类坏代码,断言守卫必须报红且四条规则都被命中;
 * 再换成合规代码,断言必须转绿。任何一边不符即退出码 1。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GUARD = path.join(__dirname, "check-list-lazy.mjs");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "list-lazy-"));
const routesDir = path.join(tmp, "routes");
const dbDir = path.join(tmp, "db");
fs.mkdirSync(routesDir, { recursive: true });
fs.mkdirSync(dbDir, { recursive: true });

const EMPTY_BASELINE = path.join(tmp, "baseline-empty.json");
fs.writeFileSync(EMPTY_BASELINE, JSON.stringify({ allow: [] }));

const INDEXES_OK = [
  "CREATE INDEX IF NOT EXISTS idx_songs_title ON songs(title);",
  "CREATE INDEX IF NOT EXISTS idx_songs_kind_title ON songs(kind, title);",
  "CREATE INDEX IF NOT EXISTS idx_songs_kind_artist ON songs(kind, artist);",
  "CREATE INDEX IF NOT EXISTS idx_songs_kind_album ON songs(kind, album);",
  "CREATE INDEX IF NOT EXISTS idx_songs_kind_duration ON songs(kind, duration);",
  "CREATE INDEX IF NOT EXISTS idx_songs_group_key ON songs(group_key);",
  "CREATE INDEX IF NOT EXISTS idx_albums_artist_name ON albums(artist, name);",
].join("\n");

function run() {
  try {
    const out = execFileSync(
      process.execPath,
      [GUARD, "--src", tmp, "--db", path.join(dbDir, "index.ts"), "--baseline", EMPTY_BASELINE],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return { code: 0, out };
  } catch (e) {
    return { code: e.status ?? 1, out: `${e.stdout || ""}${e.stderr || ""}` };
  }
}

let failed = 0;
function check(label, cond, detail = "") {
  if (cond) {
    console.log(`  ✓ ${label}`);
  } else {
    console.log(`  ✗ ${label}${detail ? `\n      ${detail}` : ""}`);
    failed++;
  }
}

// ---------- 1) 坏代码:四条规则必须同时命中 ----------
fs.writeFileSync(
  path.join(routesDir, "bad.ts"),
  [
    'import { db, songs } from "../db/index.js";',
    // R1:只用 group_id,没有 group_key
    "export function loadGroup(ids: string[]) {",
    "  return db.select().from(songs).where(inArray(songs.groupId, ids)).all();",
    "}",
    // R2 形态一:整表捞回再 JS 排序
    "export function sortedNaive() {",
    "  const rows = db.select().from(songs).all();",
    '  rows.sort((a, b) => (a.title || "").localeCompare(b.title || ""));',
    "  return rows;",
    "}",
    // R2 形态二:直接链式
    "export function sortedChained() {",
    '  return db.select().from(songs).all().sort((a, b) => a.id.localeCompare(b.id));',
    "}",
    // R3:大表全量无 limit
    "export function allSongs() {",
    "  return db.select().from(songs).where(eq(songs.kind, \"music\")).all();",
    "}",
    "",
  ].join("\n"),
);
fs.writeFileSync(path.join(dbDir, "index.ts"), "// 故意不声明任何必需索引(R4 必须报)\n");

const bad = run();
console.log("坏代码用例(期望红):");
check("退出码非 0", bad.code !== 0, `实际 exit=${bad.code}`);
for (const rule of ["R1", "R2", "R3", "R4"]) {
  check(`命中 ${rule}`, bad.out.includes(`[${rule}]`), bad.out.split("\n").filter((l) => l.includes("[")).slice(0, 4).join("\n      "));
}

// ---------- 2) 合规代码:必须转绿 ----------
fs.writeFileSync(
  path.join(routesDir, "bad.ts"),
  [
    'import { db, songs } from "../db/index.js";',
    // R1 合规:group_key 索引筛 + group_id 精确过滤
    "export function loadGroup(ids: string[], keys: string[]) {",
    "  return db.select().from(songs)",
    "    .where(and(inArray(songs.groupKey, keys), inArray(songs.groupId, ids))).all();",
    "}",
    // 排序与分页下推
    "export function sortedPaged() {",
    "  return db.select().from(songs).where(eq(songs.kind, \"music\"))",
    "    .orderBy(asc(songs.title), asc(songs.id)).limit(50).offset(0).all();",
    "}",
    "",
  ].join("\n"),
);
fs.writeFileSync(path.join(dbDir, "index.ts"), INDEXES_OK + "\n");

const good = run();
console.log("合规代码用例(期望绿):");
check("退出码 0", good.code === 0, `实际 exit=${good.code}\n${good.out}`);

// ---------- 3) 删掉必需索引也必须红(R4 回归保护) ----------
fs.writeFileSync(
  path.join(dbDir, "index.ts"),
  INDEXES_OK.replace("CREATE INDEX IF NOT EXISTS idx_songs_kind_title ON songs(kind, title);", "") + "\n",
);
const missingIdx = run();
console.log("删除必需索引用例(期望红):");
check("退出码非 0", missingIdx.code !== 0, `实际 exit=${missingIdx.code}`);
check("命中 R4", missingIdx.out.includes("[R4]"), missingIdx.out.slice(0, 300));

fs.rmSync(tmp, { recursive: true, force: true });

if (failed) {
  console.error(`\n[list-lazy-negtest] ✗ ${failed} 项不符合预期 —— 守卫可能失效。`);
  process.exit(1);
}
console.log("\n[list-lazy-negtest] ✓ 四条规则均可双向验证(改坏必红、改对必绿)。");
