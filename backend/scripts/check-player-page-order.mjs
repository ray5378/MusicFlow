#!/usr/bin/env node
// ==================== 播放器页手动排序回归守卫 ====================
//
// 排序的设计是「用户自己排 + 按用户持久化」,不是写死顺序。链路上任何一环被删都会
// **静默退化**(页面看着正常,只是排序不再保存),所以用静态扫描钉住这些契约:
//   [ORDER-API]   两个接口都在,且都套 renderer.use 权限
//   [ORDER-STORE] 表定义/建表 DDL/清洗与上下限/删用户清理都在
//   [ORDER-WIRE]  前端复用抽出的纯逻辑并调用保存接口,没有退回内联实现或写死顺序
//   [ORDER-I18N]  中英文案齐全(缺 key 时页面直接显示原始 key)
//
// 行为正确性由三层测试兜底(本守卫只保证「接线没被拆掉」):
//   backend/tests/routes/playerPage.test.ts          —— 接口读回/清洗/400/403
//   frontend/src/views/Groups/playerPageLayout.test.ts —— 合并/回滚/移动
//   scripts/contract_smoke.cjs                        —— 隔离实例 PUT→GET 读回
//
// 失败响应:按输出的 [ORDER-*] 标签定位被破坏的一环,补回对应实现后重跑本脚本。
//
// 用法:node backend/scripts/check-player-page-order.mjs
// 负例:node backend/scripts/check-player-page-order.negtest.mjs
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ROOT = process.env.MF_GUARD_ROOT ? resolve(process.env.MF_GUARD_ROOT) : REPO;

const F = {
  route: "backend/src/routes/api/playerPrefs.ts",
  service: "backend/src/services/playerPrefs.ts",
  schema: "backend/src/db/schema.ts",
  ddl: "backend/src/db/index.ts",
  users: "backend/src/routes/api/users.ts",
  shell: "frontend/src/views/Groups/PlayerPageShell.vue",
  logic: "frontend/src/views/Groups/playerPageLayout.ts",
  logicTest: "frontend/src/views/Groups/playerPageLayout.test.ts",
  zh: "frontend/src/locales/zh-CN.json",
  en: "frontend/src/locales/en-US.json",
};

const API_PATH = "/v1/player-prefs/player-page-order";
const REST_PATH = "/rest/api/v1/player-prefs/player-page-order";
const I18N_KEYS = ["orderDragHint", "orderMoveUp", "orderMoveDown", "orderSaved", "orderSaveFailed"];

const i18nCheck = (rel, lang) => ({
  tag: "ORDER-I18N",
  rel,
  need: I18N_KEYS.map((key) => ({
    re: new RegExp(`"${key}"\\s*:\\s*"`),
    desc: `${lang}文案 ${key}`,
  })),
});

const CHECKS = [
  {
    tag: "ORDER-API",
    rel: F.route,
    need: [
      {
        re: /app\.get\(\s*"\/v1\/player-prefs\/player-page-order"\s*,\s*permMiddleware\(PERM\.RENDERER_USE\)/,
        desc: `GET ${API_PATH} 必须存在且套 renderer.use 权限`,
      },
      {
        re: /app\.put\(\s*"\/v1\/player-prefs\/player-page-order"\s*,\s*permMiddleware\(PERM\.RENDERER_USE\)/,
        desc: `PUT ${API_PATH} 必须存在且套 renderer.use 权限`,
      },
      { re: /getPlayerPageLayout\(\s*userId\s*\)/, desc: "GET 必须按当前用户读取" },
      { re: /setPlayerPageLayout\(\s*userId\s*,\s*layout\s*\)/, desc: "PUT 必须按当前用户保存" },
      { re: /typeof\s+layout\s*!==\s*"object"\s*\|\|\s*Array\.isArray\(\s*layout\s*\)/, desc: "PUT 必须校验布局形态" },
    ],
  },
  {
    tag: "ORDER-STORE",
    rel: F.service,
    need: [
      { re: /export function sanitizePlayerPageLayout/, desc: "必须清洗入参" },
      { re: /export function getPlayerPageLayout/, desc: "必须有读取函数" },
      { re: /export function setPlayerPageLayout/, desc: "必须有保存函数" },
      { re: /export function purgePlayerPageLayout/, desc: "必须有删用户清理函数" },
      { re: /MAX_LAYOUT_MODULES\s*=\s*\d+/, desc: "必须有分区数量上限" },
      { re: /MAX_LAYOUT_ROW_GROUPS\s*=\s*\d+/, desc: "必须有分区行组上限" },
      { re: /MAX_LAYOUT_ROWS_PER_MODULE\s*=\s*\d+/, desc: "必须有每分区行数上限" },
    ],
  },
  {
    tag: "ORDER-STORE",
    rel: F.schema,
    need: [{ re: /playerPageLayouts\s*=\s*sqliteTable\(\s*"player_page_layouts"/, desc: "必须有表定义" }],
  },
  {
    tag: "ORDER-STORE",
    rel: F.ddl,
    need: [{ re: /CREATE TABLE IF NOT EXISTS player_page_layouts/, desc: "必须有建表 DDL(老库自动补表)" }],
  },
  {
    tag: "ORDER-STORE",
    rel: F.users,
    need: [{ re: /db\.delete\(\s*playerPageLayouts\s*\)/, desc: "删除用户时必须清理其排序" }],
  },
  {
    tag: "ORDER-WIRE",
    rel: F.shell,
    need: [
      { re: /from\s+"\.\/playerPageLayout"/, desc: "壳必须复用抽出的纯逻辑(不得内联再实现一份)" },
      { re: /api\.get\(\s*"\/rest\/api\/v1\/player-prefs\/player-page-order"\s*\)/, desc: "必须读取已保存顺序" },
      { re: /api\.put\(\s*"\/rest\/api\/v1\/player-prefs\/player-page-order"/, desc: "必须保存排序结果" },
      { re: /sortByOrder\(\s*rows\s*,/, desc: "行加载后必须按保存顺序重排" },
      { re: /sortByOrder\(\s*states\s*,/, desc: "分区加载后必须按保存顺序重排" },
      { re: /mergeLayout\(\s*layout\.value\s*,/, desc: "保存前必须走合并规则收集" },
      { re: /moveItem\(/, desc: "拖拽/上下按钮必须走统一移动函数" },
    ],
    forbid: [
      {
        re: /function\s+(?:normalizeLayout|sortByOrder|mergeLayout)\s*\(/,
        desc: "不得在壳里重新内联排序/合并实现(必须复用 playerPageLayout.ts)",
      },
    ],
  },
  {
    tag: "ORDER-WIRE",
    rel: F.logic,
    need: [
      { re: /export function normalizeLayout/, desc: "纯逻辑必须导出 normalizeLayout" },
      { re: /export function sortByOrder/, desc: "纯逻辑必须导出 sortByOrder" },
      { re: /export function mergeLayout/, desc: "纯逻辑必须导出 mergeLayout" },
      { re: /export function moveItem/, desc: "纯逻辑必须导出 moveItem" },
      { re: /m\.skip/, desc: "合并时必须尊重 skip(加载失败的分区不覆盖)" },
    ],
  },
  {
    tag: "ORDER-WIRE",
    rel: F.logicTest,
    need: [
      { re: /mergeLayout/, desc: "单测必须覆盖 mergeLayout" },
      { re: /sortByOrder/, desc: "单测必须覆盖 sortByOrder" },
      { re: /moveItem/, desc: "单测必须覆盖 moveItem" },
    ],
  },
  i18nCheck(F.zh, "中文"),
  i18nCheck(F.en, "英文"),
];

// 允许空行/CRLF;规则本身按「文件全文」匹配(正则里用 \s 跨行)。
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
    console.log(`player-page-order: PASS(${CHECKS.length} 组契约,手动排序链路完整)`);
    return 0;
  }
  console.error("player-page-order: FAIL —— 手动排序链路被破坏,按标签补回实现:");
  for (const v of violations) console.error(`  ${v}`);
  return 1;
}

process.exit(main());
