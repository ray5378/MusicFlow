#!/usr/bin/env node
// ==================== 可插拔导航解耦守卫(2026-12-30) ====================
// 目标:左侧导航栏条目必须「数据驱动」——核心页面表 + 插件 manifest.navEntry,
// 核心不得写死 HAOS(或任何具体插件)的菜单标题/图标/条目。
//
// 规则:
//   R1 frontend/src/layouts/MainLayout.vue 不得出现 haos(不区分大小写)或 HomeAssistant;
//   R2 frontend/src/nav/navEntries.ts 核心条目表不得出现 haos;
//   R3 中英文 locale 的 layout 命名空间不得有 haos 键(标题由插件 manifest 提供);
//   R4 MainLayout 的菜单必须由数据驱动渲染(v-for="... visibleNavEntries"),不得写死静态 el-menu-item index=;
//   R5 HAOS 插件 manifest 必须自己声明 navEntry(标题/图标/路由/开关)与 configSchema 开关字段(默认关闭);
//   R6 /haos 路由必须标 meta.pluginEntry = true,由守卫按插件条目是否启用放行;
//   R7 HAOS /ws/haos 升级处理器不得被开关关闭逻辑置空(否则重新开启后首连崩进程)。
// 零依赖 node 脚本,自动被 run-all-guards.mjs 收纳。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
/** 去掉注释后再做字面量断言(注释里提到 HAOS 属说明文字,不算硬编码)。 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

let failures = 0;
function check(cond, msg) {
  if (cond) console.log("  \u2713 " + msg);
  else {
    failures++;
    console.error("  \u2717 " + msg);
  }
}

// R1/R2:核心导航代码不得写死 HAOS 菜单
const mainLayout = stripComments(read("frontend/src/layouts/MainLayout.vue"));
check(!/haos/i.test(mainLayout), "R1 MainLayout.vue 不含 haos 硬编码菜单/路由");
check(!/HomeAssistant/.test(mainLayout), "R1 MainLayout.vue 不含 HomeAssistant 图标硬编码");

const navEntries = stripComments(read("frontend/src/nav/navEntries.ts"));
check(!/haos/i.test(navEntries), "R2 核心页面表 navEntries.ts 不含 haos");

// R3:locale layout 命名空间不再有 haos 标题键
for (const lang of ["zh-CN", "en-US"]) {
  const locale = JSON.parse(read(`frontend/src/locales/${lang}.json`));
  check(!(locale.layout && Object.prototype.hasOwnProperty.call(locale.layout, "haos")), `R3 ${lang} layout 无 haos 键`);
}

// R4:菜单数据驱动渲染
check(/v-for="[^"]*visibleNavEntries/.test(mainLayout), "R4 MainLayout 菜单由 visibleNavEntries 数据驱动渲染");
check(!/<el-menu-item[^>]*\sindex="\//.test(mainLayout), "R4 MainLayout 无写死 index 的静态 el-menu-item");

// R5:HAOS 插件自己声明导航条目与开关
const haosPlugin = read("backend/src/services/plugin/core/haos.ts");
check(/navEntry:\s*\{/.test(haosPlugin), "R5 HAOS manifest 声明 navEntry");
check(/path:\s*"\/haos"/.test(haosPlugin), "R5 HAOS navEntry.path = /haos");
check(/configSwitch:\s*HAOS_ENABLED_CONFIG_KEY/.test(haosPlugin), "R5 HAOS navEntry.configSwitch 关联开关字段");
check(/type:\s*"switch"/.test(haosPlugin) && /default:\s*false/.test(haosPlugin), "R5 HAOS configSchema 含 switch 开关且默认关闭");

// R6:插件页面路由必须标记 pluginEntry 由守卫判定
const router = read("frontend/src/router/index.ts");
check(/path:\s*"haos"[^\n]*meta:\s*\{\s*pluginEntry:\s*true\s*\}/.test(router), "R6 /haos 路由标记 meta.pluginEntry=true");

// R7:HAOS WS 升级处理器生命周期(关闭开关只断客户端,不销毁处理器)
const haosWs = stripComments(read("backend/src/services/haos/ws.ts"));
check(!/haosWss\s*=\s*null/.test(haosWs), "R7 ws.ts 不得置空 haosWss(否则重新开启后升级崩进程)");
check(!/haosWss!\s*\.\s*handleUpgrade/.test(haosWs), "R7 ws.ts 不得对 haosWss 使用非空断言 handleUpgrade");
check(/const wss = haosWss;/.test(haosWs) && /wss\.handleUpgrade\(/.test(haosWs), "R7 ws.ts 升级前先判空再 handleUpgrade");

if (failures > 0) {
  console.error(`\n\u2717 可插拔导航解耦守卫失败:${failures} 项违规`);
  process.exit(1);
}
console.log("\n\u2713 可插拔导航解耦守卫通过");
