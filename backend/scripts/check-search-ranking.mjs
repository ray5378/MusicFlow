#!/usr/bin/env node
// ==================== 搜索相关度排序回归守卫 ====================
//
// 2026-12-02 240 实测:搜「泪海」命中 53 首,旧排序(默认按标题字面序)把专辑名叫
// 《泪海》但歌名无关的曲目(《不要用我的爱来伤害我》《八月一日加减法》…)排在前 14,
// 真正的《泪海》(许茹芸)第 15 位。客户端本地搜索当时只取首屏 12 条 ⇒ 原唱完全
// 不可见。修复是双向的:服务端相关度排序 + 客户端分页取满。
//
// 这条链的破坏是**静默的**:删掉 CASE、把 orderBy 改回单一列,接口照样 200、
// 测试不一定会红,只是「搜出来的第一条又不是它」。本守卫静态钉住接线:
//   [SEARCH-SONG]  歌曲:歌名完全等于 0 / 歌手完全等于 1 / 歌名前缀 2 / 歌手前缀 3 /
//                  专辑完全等于 4 / 包含 5-6;显式 sortField 必须优先(不被相关度覆盖)
//   [SEARCH-ALBUM] 专辑:名称完全等于 0 / 歌手完全等于 1 / 前缀 2-3;无 query 时回落入库时间倒序
//   [SEARCH-ARTIST] 歌手:名称完全等于 → 前缀 → 其余,再 localeCompare
//   [SEARCH-PLAYLIST] 歌单:名称完全等于 → 前缀 → 其余,再走每日推荐 + 最近更新
//   [SEARCH-TEST]  行为回归用例存在(泪海:原唱必须第一;显式排序仍然生效)
//
// 行为正确性由 tests/routes/searchRanking.test.ts 兜底;本守卫只保证「前提还在」。
//
// 用法:node backend/scripts/check-search-ranking.mjs
// 负例:node backend/scripts/check-search-ranking.negtest.mjs
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ROOT = process.env.MF_GUARD_ROOT ? resolve(process.env.MF_GUARD_ROOT) : REPO;

const F = {
  library: "backend/src/routes/api/library.ts",
  shared: "backend/src/routes/api/shared.ts",
  playlists: "backend/src/routes/api/playlists.ts",
  test: "backend/tests/routes/searchRanking.test.ts",
};

const CHECKS = [
  {
    tag: "SEARCH-SONG",
    rel: F.library,
    need: [
      {
        re: /const explicitSort = !!sortField && !!SORT_COLUMNS\[sortField\];/,
        desc: "必须区分「显式指定排序」,否则用户选的名称排序会被相关度覆盖",
      },
      { re: /const searchOrder[\s\S]{0,200}query && !explicitSort/, desc: "相关度排序必须只在带 query 且无显式排序时启用" },
      {
        re: /WHEN lower\(trim\(\$\{songs\.title\}\)\) = lower\(\$\{query\}\) THEN 0/,
        desc: "歌名完全等于关键词必须排第 0 档(泪海原唱必须在最前)",
      },
      {
        re: /WHEN lower\(trim\(\$\{songs\.artist\}\)\) = lower\(\$\{query\}\) THEN 1/,
        desc: "歌手名完全等于关键词必须排第 1 档",
      },
      { re: /WHEN \$\{songs\.title\} LIKE \$\{query \+ "%"\} THEN 2/, desc: "歌名前缀命中必须排第 2 档" },
      { re: /WHEN \$\{songs\.artist\} LIKE \$\{query \+ "%"\} THEN 3/, desc: "歌手前缀命中必须排第 3 档" },
      {
        re: /WHEN lower\(trim\(\$\{songs\.album\}\)\) = lower\(\$\{query\}\) THEN 4/,
        desc: "专辑名完全等于关键词排第 4 档(不得再压过歌名/歌手命中)",
      },
      { re: /WHEN \$\{songs\.title\} LIKE \$\{"%" \+ query \+ "%"\} THEN 5/, desc: "歌名包含必须排第 5 档" },
      { re: /WHEN \$\{songs\.artist\} LIKE \$\{"%" \+ query \+ "%"\} THEN 6/, desc: "歌手包含必须排第 6 档" },
      { re: /const pageOrder[^=]*= searchOrder \?\? \[orderBy\]/, desc: "分页必须使用相关度排序(pageOrder)" },
      { re: /from\(songs\)\.where\(where\)\.orderBy\(\.\.\.pageOrder\)/, desc: "带过滤的歌曲查询必须按 pageOrder 排序" },
      { re: /from\(songs\)\.orderBy\(\.\.\.pageOrder\)/, desc: "无过滤的歌曲查询必须按 pageOrder 排序" },
    ],
    forbid: [
      { re: /\.orderBy\(orderBy\)/, desc: "不得退回旧的单一列排序(会把专辑同名曲目排到原唱前面)" },
    ],
  },
  {
    tag: "SEARCH-ALBUM",
    rel: F.library,
    need: [
      { re: /WHEN lower\(trim\(\$\{albums\.name\}\)\) = lower\(\$\{query\}\) THEN 0/, desc: "专辑名完全等于必须排第 0 档" },
      { re: /WHEN lower\(trim\(\$\{albums\.artist\}\)\) = lower\(\$\{query\}\) THEN 1/, desc: "歌手名完全等于必须排第 1 档" },
      { re: /WHEN \$\{albums\.name\} LIKE \$\{query \+ "%"\} THEN 2/, desc: "专辑名前缀必须排第 2 档" },
      { re: /const albumOrder[^=]*= query/, desc: "专辑搜索必须走 albumOrder" },
      { re: /from\(albums\)\.where\(where\)\.orderBy\(\.\.\.albumOrder\)/, desc: "带过滤专辑查询必须按 albumOrder 排序" },
      { re: /from\(albums\)\.orderBy\(\.\.\.albumOrder\)/, desc: "无过滤专辑查询必须按 albumOrder 排序" },
      { re: /: \[desc\(albums\.createdAt\)\]/, desc: "无 query 时必须保留入库时间倒序" },
    ],
  },
  {
    tag: "SEARCH-ARTIST",
    rel: F.shared,
    need: [
      { re: /const rank = \(name: string \| null\): number/, desc: "歌手列表必须有相关度打分函数" },
      { re: /if \(!q \|\| n === q\) return 0;/, desc: "名称完全等于必须排第 0 档" },
      { re: /if \(n\.startsWith\(q\)\) return 1;/, desc: "名称前缀必须排第 1 档" },
      { re: /rank\(a\.name\) - rank\(b\.name\)/, desc: "排序必须按相关度优先,再 localeCompare" },
    ],
  },
  {
    tag: "SEARCH-PLAYLIST",
    rel: F.playlists,
    need: [
      { re: /const relevance = query/, desc: "歌单搜索必须有相关度表达式" },
      { re: /WHEN lower\(trim\(\$\{playlists\.name\}\)\) = lower\(\$\{query\}\) THEN 0/, desc: "歌单名完全等于必须排第 0 档" },
      { re: /WHEN \$\{playlists\.name\} LIKE \$\{query \+ "%"\} THEN 1/, desc: "歌单名前缀必须排第 1 档" },
      { re: /orderByExpr = relevance/, desc: "歌单排序必须把 relevance 放在第一优先级" },
    ],
  },
  {
    tag: "SEARCH-TEST",
    rel: F.test,
    need: [
      { re: /泪海/, desc: "回归用例必须覆盖真实样本「泪海」" },
      { re: /expect\(titles\[0\]\)\.toBe\(Q\)/, desc: "必须断言歌名完全命中的歌排第一" },
      { re: /sortField=name/, desc: "必须断言显式 sortField 仍然生效(不被相关度覆盖)" },
    ],
  },
];

function readText(rel) {
  const abs = join(ROOT, ...rel.split("/"));
  return existsSync(abs) ? readFileSync(abs, "utf8") : null;
}

function main() {
  const violations = [];
  for (const check of CHECKS) {
    const text = readText(check.rel);
    if (text === null) {
      violations.push(`[${check.tag}] ${check.rel}: 文件不存在`);
      continue;
    }
    for (const rule of check.need || []) {
      if (!rule.re.test(text)) violations.push(`[${check.tag}] ${check.rel}: 缺少${rule.desc}`);
    }
    for (const rule of check.forbid || []) {
      if (rule.re.test(text)) violations.push(`[${check.tag}] ${check.rel}: ${rule.desc}`);
    }
  }
  if (violations.length === 0) {
    console.log(`search-ranking: PASS(${CHECKS.length} 组契约,完全命中优先排序接线完整)`);
    return 0;
  }
  console.error("search-ranking: FAIL —— 搜索相关度排序链路被破坏,按标签补回实现:");
  for (const v of violations) console.error(`  ${v}`);
  return 1;
}

process.exit(main());
