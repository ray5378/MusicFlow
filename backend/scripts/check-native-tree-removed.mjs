// ==================== native 协议子树「不得复活」守卫(阶段二 A3) ====================
//
// 2026-12-10 native 整树删除开工：MA 是唯一渲染后端（SPEC §1.9 推论 7 + 负面清单第 14 条），
// native 渲染实现是**单向删除**，不得以回退/降级/离线兜底任何名义恢复。
//
// 本守卫对「已删完的子树」做双重断言：
//   ① 目录不存在；
//   ② backend/src 里不再出现指向该子树的 import 说明符（静态 / 动态 / 副作用式）。
//
// 删除按 airplay → dlna → sendspin 推进；MA-Only 落地后，为 native 渲染器服务的
// 进程隔离宿主（playerHost / rendererHost）也一并删除，加入 REMOVED_HOST_DIRS。
// 用法：cd backend && node scripts/check-native-tree-removed.mjs
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SRC = join(ROOT, "backend/src");

/** 已整树删除的协议子树（相对 backend/src）。 */
const REMOVED_DIRS = ["services/airplay", "services/dlna", "services/sendspin"];

/** 为 native 渲染器服务的进程隔离宿主，随 native 退役一并删除（v5.1.2）。 */
const REMOVED_HOST_DIRS = ["services/playerHost", "services/rendererHost"];

/** native 时代从已删协议树平移出来的纯工具模块，随调用方一并消失（v5.1.4）。
 *  曾以「MA-only 仍需要」为由保留，实测三个导出全仓零调用，故整树删除。 */
const REMOVED_LEGACY_DIRS = ["services/protocol"];

const ALL_REMOVED = [...REMOVED_DIRS, ...REMOVED_HOST_DIRS, ...REMOVED_LEGACY_DIRS];

/** 每棵子树一条说明符正则：`…/airplay/…` / `…/sendspin/…`（静态 / 动态 / 副作用 import）。 */
const SPECS = ALL_REMOVED.map((rel) => {
  const name = rel.split("/").pop();
  return new RegExp(
    `(?:from\\s+|import\\s*\\(\\s*|import\\s+)["'][^"']*(?:^|/)${name}/`,
  );
});

const problems = [];

for (const rel of ALL_REMOVED) {
  if (existsSync(join(SRC, rel))) problems.push(`目录仍存在: backend/src/${rel}`);
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (name.endsWith(".ts")) out.push(p);
  }
  return out;
}

const files = existsSync(SRC) ? walk(SRC) : [];
for (const abs of files) {
  const src = readFileSync(abs, "utf8");
  // 只认说明符形态；注释里引用历史路径（如「原 services/airplay/session.ts」）不算违规。
  const hits = src
    .split("\n")
    .map((l, i) => [l, i + 1])
    .filter(([l]) => SPECS.some((re) => re.test(l)) && !/^\s*(\/\/|\*|\/\*)/.test(l));
  for (const [, no] of hits) problems.push(`残留引用: ${relative(ROOT, abs)}:${no}`);
}

if (problems.length) {
  console.error("✗ native 子树不得复活：");
  for (const p of problems.slice(0, 20)) console.error("  - " + p);
  if (problems.length > 20) console.error(`  … 共 ${problems.length} 条`);
  process.exit(1);
}
console.log(
  `✓ 已删除的 native 子树未复活（${ALL_REMOVED.join(", ")}；扫描 ${files.length} 文件）`,
);
