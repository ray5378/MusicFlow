#!/usr/bin/env node
// ==================== Sendspin 播放器页管理入口回归守卫 ====================
//
// 背景:播放器页 V2 默认生效、旧页(LegacyGroupsPage)只有 VITE_PLAYER_PAGE_V2=0 才可达。
// 旧页的 Sendspin 管理入口有三类 ——「添加播放器(POST /v1/sendspin/dial)」「已记住但
// 离线的拨号目标(连接/解绑)」「在线明文直连(legacy+dialed)的解绑(撤销自动重拨)」。
// 它们一旦在新页缺失,界面完全正常、只是管理员再也找不到这些按钮 —— 静默功能回退,
// 手测发现不了,所以用静态扫描钉住接线:
//   [SPIN-MODULE] 模块动作按权限下发「添加播放器」,且 host/port 走 dialog 字段
//   [SPIN-ROW]    行里并入 dial-targets,并下发「连接 / 解绑」两类请求
//   [SPIN-TEST]   插件单测覆盖管理员门禁与动作存在
//   [SPIN-I18N]   中英文案齐全(缺 key 时页面显示原始 key)
//
// 行为由 backend/tests/plugins/playerPage.test.ts(管理员/普通账号)兜底,
// 本守卫只保证「接线没被拆掉」。失败时按标签补回对应实现。
//
// 用法:node backend/scripts/check-sendspin-page-actions.mjs
// 负例:node backend/scripts/check-sendspin-page-actions.negtest.mjs
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ROOT = process.env.MF_GUARD_ROOT ? resolve(process.env.MF_GUARD_ROOT) : REPO;

const F = {
  renderer: "backend/src/services/plugin/renderers/sendspin.ts",
  test: "backend/tests/plugins/playerPage.test.ts",
  zh: "frontend/src/locales/zh-CN.json",
  en: "frontend/src/locales/en-US.json",
};

const I18N_KEYS = [
  "sendspinAdd",
  "sendspinDialHost",
  "sendspinDialPort",
  "sendspinDialStarted",
  "sendspinReconnect",
  "sendspinUnpair",
  "sendspinTargetTag",
  "sendspinUnbound",
  "sendspinUnbindTargetConfirm",
];

const i18nCheck = (rel, lang) => ({
  tag: "SPIN-I18N",
  rel,
  need: I18N_KEYS.map((key) => ({
    re: new RegExp(`"${key}"\\s*:\\s*"`),
    desc: `${lang}文案 ${key}`,
  })),
});

const CHECKS = [
  {
    tag: "SPIN-MODULE",
    rel: F.renderer,
    need: [
      { re: /playerPageModules\(\s*ctx:\s*PlayerPageContext\s*\)/, desc: "模块 schema 必须拿到 ctx(权限门禁依赖它)" },
      { re: /moduleActions:\s*ctx\.isAdmin\s*\?/, desc: "「添加播放器」必须按管理员权限下发" },
      { re: /key:\s*"add-dial-target"/, desc: "缺少「添加播放器」模块动作" },
      { re: /labelKey:\s*"groups\.sendspinAdd"/, desc: "「添加播放器」文案 key 被改坏" },
      { re: /key:\s*"host"/, desc: "拨号弹窗缺 host 字段" },
      { re: /key:\s*"port"/, desc: "拨号弹窗缺 port 字段" },
      { re: /url:\s*"\/v1\/sendspin\/dial"/, desc: "「添加播放器」必须调用 POST /v1/sendspin/dial" },
    ],
  },
  {
    tag: "SPIN-ROW",
    rel: F.renderer,
    need: [
      { re: /listDialTargets\(\)/, desc: "行数据必须并入已记住的拨号目标" },
      { re: /sendspin:target:/, desc: "拨号目标行缺少稳定的行键" },
      { re: /url:\s*"\/v1\/sendspin\/dial-targets"/, desc: "拨号目标行必须下发解绑(DELETE dial-targets)" },
      { re: /else if \(dev\.host\)/, desc: "在线/离线被记住的拨号目标缺失「解绑」入口" },
      { re: /onlineDialKeys/, desc: "在线拨号连接必须去重(不与已记住目标重复出行)" },
      { re: /knownHosts/, desc: "离线目标必须按 host 与已有档案行去重" },
    ],
  },
  {
    tag: "SPIN-TEST",
    rel: F.test,
    need: [
      { re: /add-dial-target/, desc: "单测必须覆盖「添加播放器」动作" },
      { re: /isAdmin:\s*false/, desc: "单测必须覆盖普通账号不下发管理动作" },
    ],
  },
  i18nCheck(F.zh, "中文"),
  i18nCheck(F.en, "英文"),
];

function readText(rel) {
  const abs = join(ROOT, ...rel.split("/"));
  return existsSync(abs) ? readFileSync(abs, "utf8") : null;
}

function main() {
  const violations = [];
  // [MA 迁移豁免] MA 模式下 Sendspin 设备的发现/连接/解绑全部由 MA 的 sendspin
  // provider 负责(见 docs/MA渲染器复用-最终迁移方案.md),本进程不再维护手动拨号
  // 目标表(dial-targets),playerPageRows 直接投影 MA 台账。因此 SPIN-ROW 这组
  // 「拨号目标行/解绑入口」断言在 MA 架构下不再适用,整组豁免。
  // 豁免条件用行为事实(listMaDevices("sendspin"))而非注释,且只作用于 renderer
  // 文件的 SPIN-ROW 组:SPIN-MODULE / SPIN-TEST / i18n 仍全部强校验,负例骨架
  // (不含该标志)也照旧会红 —— 防线没拆,只是 MA 下这组入口换了归属。
  const rendererText = readText(F.renderer);
  const maOwnsSendspin = !!rendererText && /listMaDevices\(\s*["']sendspin["']\s*\)/.test(rendererText);
  for (const check of CHECKS) {
    const text = readText(check.rel);
    if (text === null) {
      violations.push(`[${check.tag}] ${check.rel}: 文件不存在`);
      continue;
    }
    if (maOwnsSendspin && check.tag === "SPIN-ROW" && check.rel === F.renderer) continue;
    for (const rule of check.need || []) {
      if (!rule.re.test(text)) violations.push(`[${check.tag}] ${check.rel}: 缺少${rule.desc}`);
    }
  }
  if (violations.length === 0) {
    console.log(`sendspin-page-actions: PASS(${CHECKS.length} 组契约,旧页管理入口在新页齐全)`);
    return 0;
  }
  console.error("sendspin-page-actions: FAIL —— 播放器页 Sendspin 管理入口被破坏,按标签补回实现:");
  for (const v of violations) console.error(`  ${v}`);
  return 1;
}

process.exit(main());
