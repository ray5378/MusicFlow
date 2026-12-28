// ==================== 核心插件化合规检查（CI 用） ====================
//
// 用法：cd backend && npx tsx scripts/check-core.mts
//
// 校验「框架核心符合功能插件化规范、不越界」：
//   规则 A：核心代码(非 plugins/、非 services/plugin/)不得出现硬编码的平台/provider 标识
//          (gmdl / go-music-dl / kugou / kuwo / migu / netease / musicdl 等)——平台只应存在于插件里
//   规则 B：核心代码不得 import services/plugin/ 下的具体插件实现(importers/.../dailyRecommend/...)
//          ——应通过 plugins/registry 按能力遍历或 services/pluginAccess 门面
//   规则 C：getConfiguredProvider("字面量") / getPluginImpl("字面量") 的实参必须是能力名(VALID_CAPS)
//          ——核心只能按能力分发，不得写死具体 provider id
//
// 存量耦合已全部收口(Phase2 完成)：核心经 pluginAccess 门面调用内置插件能力,白名单为空。
// 新增越界一律失败(零容忍)。

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");

// ---- 规则 A：平台/provider 标识黑名单(核心出现即越界) ----
const PLATFORM_TOKENS = [
  "gmdl", "go-music-dl", "musicdl", "kugou", "kuwo", "migu", "netease",
  "qqmusic", "qianqian", "fivesing", "jamendo", "joox",
];

// ---- 规则 C：能力名白名单(与 plugins/types.ts PluginCapability 保持一致) ----
const VALID_CAPS = [
  "search", "recommend", "playlistSongs", "stream", "lyrics", "webRotation",
  "playlistImport", "playlistFile", "dailyPlaylist", "localPlaylist",
  "playlistSync", "autoMatch",
  "lyricProvider", "coverProvider", "metadataProvider", "renderer", "scrobbler",
  "artistInfo",
  // core 内置行为插件能力(2026-09-11 补齐:此前与 types.ts 不同步)
  "songGroup", "importGate", "streamFallback", "playPreference", "preProbe",
];

// ---- 白名单：全部存量已收口(Phase2),新增越界零容忍 ----
const KNOWN_COUPLINGS: Array<{ file: string; importFrom: string; todo: string }> = [];
const PLATFORM_TOKEN_ALLOW: Array<{ file: string; token: string; reason: string }> = [
  // 通知监控的凭据对象协议:订阅 ID 为 cookie:<platform>,与 daily-rec-platform 经
  // host.notify 写出的 cookie-expired:<platform> 对应;此处仅作对象名显示映射,
  // 不构成对插件实现的直接耦合或平台能力分发。
  { file: "services/monitor/checkers/platformCredential.ts", token: "netease", reason: "cookie:<platform> 监控对象显示名映射" },
  { file: "services/monitor/checkers/platformCredential.ts", token: "kugou", reason: "cookie:<platform> 监控对象显示名映射" },
];

// 去掉注释(块注释 + 行注释)后的有效代码
function stripComments(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, " ");
}

const errors: string[] = [];
let checkedFiles = 0;
const allowListHits: string[] = [];

function walk(dir: string, rel: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const childRel = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      // 排除插件框架目录与内置插件实现目录(它们是插件体系的一部分)
      if (childRel === "plugins" || childRel.startsWith("services/plugin")) continue;
      out.push(...walk(path.join(dir, e.name), childRel));
    } else if (e.name.endsWith(".ts")) {
      out.push(path.join(dir, e.name));
    }
  }
  return out;
}

for (const file of walk(ROOT, "")) {
  const rel = path.relative(ROOT, file).replace(/\\/g, "/");
  const code = fs.readFileSync(file, "utf8");
  const effective = stripComments(code);
  checkedFiles++;

  // 规则 A：平台/provider 标识
  for (const tok of PLATFORM_TOKENS) {
    const re = new RegExp(`\\b${tok.replace(/[-\/]/g, "\\$&")}\\b`, "i");
    if (!re.test(effective)) continue;
    const allow = PLATFORM_TOKEN_ALLOW.find((a) => a.file === rel && a.token === tok);
    if (allow) {
      allowListHits.push(`${rel}: "${tok}" — ${allow.reason}`);
      continue;
    }
    errors.push(`[规则A] ${rel}: 核心代码出现硬编码平台/provider 标识 "${tok}"(平台名只应存在于插件 manifest/实现)`);
  }

  // 规则 B：import 具体插件实现
  const importRe = /import\s+[\s\S]*?from\s+"([^"]*services\/plugin\/(?:importers|dailyRecommend|localRecommend|playlistSync|renderers|artistInfo)[^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(code)) !== null) {
    const from = m[1];
    const known = KNOWN_COUPLINGS.find((k) => k.file === rel && from.includes(k.importFrom));
    if (!known) {
      errors.push(`[规则B] ${rel}: 核心代码直接 import 内置插件实现 "${from}"(应经 plugins/registry 按能力遍历或 pluginAccess 门面)`);
    } else {
      console.log(`  ! ${rel}: 存量耦合(已登记,勿新增) ${from} — ${known.todo}`);
    }
  }

  // 规则 C：按能力分发,不写死 provider id
  const capRe = /(?:getConfiguredProvider|getPluginImpl)\(\s*"([^"]+)"/g;
  while ((m = capRe.exec(effective)) !== null) {
    if (!VALID_CAPS.includes(m[1])) {
      errors.push(`[规则C] ${rel}: 按字符串 "${m[1]}" 取 provider——核心只能按能力名(VALID_CAPS)分发,不得写死平台/provider id`);
    }
  }
}

console.log(`\n核心插件化合规检查: 扫描 ${checkedFiles} 个文件`);
if (allowListHits.length > 0) {
  console.log("存量白名单(已登记,勿新增):");
  for (const h of allowListHits) console.log("  ! " + h);
}
if (errors.length > 0) {
  console.error("\n违规(新增越界,零容忍):");
  for (const e of errors) console.error("  ✗ " + e);
  process.exit(1);
}
console.log("✓ 核心代码符合功能插件化规范(平台名只存在于插件,核心按能力遍历,无存量耦合)");
