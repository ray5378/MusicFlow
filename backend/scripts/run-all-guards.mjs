#!/usr/bin/env node
// ==================== 全量回归守卫执行器（2026-12-10） ====================
//
// 为什么需要它：
//   仓库里已有 39 个 check-*.mjs 守卫，但 ci.yml 是**手写枚举** —— 每条守卫都要人工
//   往 yml 里加一行 step。实际后果：
//     · check-playback-regression.mjs（播放进度/预灌/接管回归，v5.0.4 的核心守卫）
//     · check-lyrics-ownership.mjs
//   从来没出现在任何 workflow 里，只在本机手工跑；而以后新增的守卫默认也进不了 CI。
//   守卫写了不上 CI = 等于没写。
//
// 本脚本改为**目录枚举**：backend/scripts/check-*.mjs 一律自动纳入，新增文件零改动生效。
// ci.yml 里的显式 step 保留（它们承载历史语义注释与 job 分组），本脚本是兜底全集 ——
// 某条 step 被误删、或新脚本忘了登记，都由这里接住。
//
// 不纳入：check-builtins.mts / check-core.mts（不是 .mjs，且需要 tsx + DATA_DIR），
// 仍由 ci.yml 的 plugin-spec job 负责。
//
// 用法：
//   node backend/scripts/run-all-guards.mjs            跑全部
//   node backend/scripts/run-all-guards.mjs playlist   只跑文件名含该子串的（可多参数）
//   node backend/scripts/run-all-guards.mjs --list     只列名单不执行
//   环境变量 GUARDS_LOG=<path> 时同时落盘（CI 上传失败 artifact 用）
//
// 退出码：全部通过 0；任一失败 1。
import { spawnSync } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(SCRIPTS_DIR, "../.."); // 仓库根：与 ci.yml 里 `node backend/scripts/…` 同口径
const TIMEOUT_MS = 240_000;

// 豁免表：确需外部环境的脚本在此登记，**必须写原因**（空实现等于放弃守卫）。
const SKIP = new Map([
  // ["check-xxx.mjs", "原因"],
]);

const args = process.argv.slice(2);
const listOnly = args.includes("--list");
const filters = args.filter((a) => !a.startsWith("-"));

const all = readdirSync(SCRIPTS_DIR)
  .filter((f) => /^check-.*\.mjs$/.test(f))
  .sort();
const skipped = all.filter((f) => SKIP.has(f));
const names = all.filter((f) => !SKIP.has(f));
const targets = filters.length ? names.filter((f) => filters.some((q) => f.includes(q))) : names;

if (listOnly) {
  for (const f of targets) console.log(f);
  console.log(`# total=${targets.length} skipped=${skipped.length}`);
  process.exit(0);
}

const logLines = [];
const say = (s = "") => {
  console.log(s);
  logLines.push(s);
};

say(`[run-all-guards] root=${ROOT}  targets=${targets.length}  skipped=${skipped.length}`);
for (const f of skipped) say(`  SKIP ${f}  (${SKIP.get(f)})`);
say("");

const failures = [];
for (const f of targets) {
  const t0 = Date.now();
  // cwd 固定为仓库根：脚本内部用 import.meta.url / process.cwd() 解析 ROOT 两种写法都有，
  // ci.yml 的历史口径是「从根调用」，这里保持一致，避免同一脚本在两处行为不同。
  const r = spawnSync(process.execPath, [join("backend", "scripts", f)], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: TIMEOUT_MS,
    env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
  });
  const ms = Date.now() - t0;
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  const timedOut = r.error && r.error.code === "ETIMEDOUT";
  const ok = r.status === 0 && !timedOut;
  say(`${ok ? "PASS" : "FAIL"}  ${f}  ${ms}ms${timedOut ? "  (TIMEOUT)" : ""}`);
  if (!ok) {
    failures.push({ f, ms, out, timedOut, status: r.status, signal: r.signal });
    const tail = out.trim().split("\n").filter(Boolean).slice(-20);
    for (const line of tail) say(`      ${line}`);
    say("");
  }
}

say("");
if (failures.length === 0) {
  say(`✅ 全部守卫通过（${targets.length} 个）`);
} else {
  say(`❌ ${failures.length}/${targets.length} 个守卫失败：`);
  for (const x of failures) say(`   - ${x.f}${x.timedOut ? " (TIMEOUT)" : ` (exit=${x.status})`}`);
}

const logPath = process.env.GUARDS_LOG;
if (logPath) {
  try {
    writeFileSync(logPath, logLines.join("\n") + "\n", "utf8");
  } catch (err) {
    console.error(`[run-all-guards] 写日志失败: ${err}`);
  }
}

process.exit(failures.length === 0 ? 0 : 1);
