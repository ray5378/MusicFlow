#!/usr/bin/env node
// ==================== B10 播放器页/下游协议字面量守卫(§20.2 B7) ====================
//
// 插件化完成后,前端这些页面只允许读服务端下发的 DTO / meta:
//   播放器页壳、PlayerSwitcher、Flows(目标/控制)、歌单、用户授权、Audio 设置、主布局。
// 出现 `'airplay' | 'dlna' | 'sendspin'` 字面量(含双引号 / 反引号、含 `kind ===` 比较)
// 即判红 —— 新增协议必须由服务端插件下发,不能在前端补分支。
//
// 唯一允许协议字面量的前端文件:`frontend/src/utils/playerTargetMeta.ts`(fallback 表),
// 它不在扫描清单里,也在白名单里做了双保险。
//
// 用法:node backend/scripts/check-player-page-boundary.mjs
// 负例:node backend/scripts/check-player-page-boundary.negtest.mjs
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ROOT = process.env.MF_GUARD_ROOT ? resolve(process.env.MF_GUARD_ROOT) : REPO;

const SCAN_FILES = [
  "frontend/src/components/PlayerSwitcher.vue",
  "frontend/src/views/Groups/PlayerPageShell.vue",
  "frontend/src/views/Flows/Editor.vue",
  "frontend/src/views/Flows/index.vue",
  "frontend/src/views/Flows/PlayerControl.vue",
  "frontend/src/views/Playlists/Detail.vue",
  "frontend/src/views/admin/Users/index.vue",
  "frontend/src/views/Audio/index.vue",
  "frontend/src/layouts/MainLayout.vue",
];

const ALLOWED = new Set([
  "frontend/src/utils/playerTargetMeta.ts",
]);

// 注释里的协议名是说明文字,不是分支 —— 先剥注释再判。
const COMMENT = /(^\s*\/\/.*$)|(^\s*\*.*$)|(^\s*\/\*[\s\S]*?\*\/)/gm;
// 单/双/反引号包起来的协议名(前后不能紧贴单词字符,避免误伤变量名)。
const PROTOCOL_LITERAL = /(['"`])(?:airplay|dlna|sendspin)\1/;

function stripComments(text) {
  return text.replace(COMMENT, "");
}

function main() {
  const violations = [];
  for (const rel of SCAN_FILES) {
    if (ALLOWED.has(rel)) continue;
    const abs = join(ROOT, ...rel.split("/"));
    if (!existsSync(abs)) continue;
    const text = stripComments(readFileSync(abs, "utf8"));
    text.split(/\r?\n/).forEach((line, i) => {
      if (PROTOCOL_LITERAL.test(line)) violations.push(`${rel}:${i + 1}: ${line.trim()}`);
    });
  }
  if (violations.length === 0) {
    console.log(`player-page-boundary: PASS(${SCAN_FILES.length} 个页面,协议字面量 0)`);
    return 0;
  }
  console.error("player-page-boundary: FAIL —— 播放器页/下游出现协议字面量,请改读 DTO / meta:");
  for (const v of violations) console.error(`  [B10] ${v}`);
  return 1;
}

process.exit(main());
