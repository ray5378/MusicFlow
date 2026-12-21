#!/usr/bin/env node
/**
 * check-smart-shuffle-guard.mjs 的反向验证（negtest）。
 *
 * 守卫最怕写成"永远绿"：正则写错、路径扫空、allow 豁免过宽都会让门禁形同虚设。
 * 这里造一份最小 src 树，逐个注入违规代码，断言守卫必须报红；再换成合规树
 * 断言转绿。任一方向不符即退出码 1。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GUARD = path.join(__dirname, "check-smart-shuffle-guard.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ss-guard-"));

function mk(rel, content) {
  const p = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

const DISCOVERY_OK = `
import { applyPluginPlaylistWritePolicy, listPluginManagedPlaylists, PLAYLIST_POLICY_VALUES } from "../services/smartShuffle/playlistGateway.js";
export function validateManifest(m:any){ if(m.playlistPolicy!=null && !(PLAYLIST_POLICY_VALUES as readonly string[]).includes(m.playlistPolicy)) return "bad"; return null; }
playlists: (() => {
  const legacyGateway = { upsert: upsertPluginPlaylist, delete: deletePlaylistCascade };
  const readableId = (raw:any)=>String(raw);
  return {
    upsert: async (id:string, o:any) => applyPluginPlaylistWritePolicy({ method:"upsert", pluginId:id, playlistId: readableId(id), opts:o, legacy:legacyGateway }),
    replaceEntries: async (id:string, e:any) => applyPluginPlaylistWritePolicy({ method:"replaceEntries", pluginId:id, playlistId: readableId(id), entries:e, legacy:legacyGateway }),
    updateCover: async (id:string, c:string) => applyPluginPlaylistWritePolicy({ method:"updateCover", pluginId:id, playlistId: readableId(id), coverSongId:c, legacy:legacyGateway }),
    delete: async (id:string) => applyPluginPlaylistWritePolicy({ method:"delete", pluginId:id, playlistId: readableId(id), legacy:legacyGateway }),
    list: async () => listPluginManagedPlaylists(),
  };
})();
`;
const GATEWAY_OK = `
export const PLAYLIST_POLICY_VALUES = ["user-scoped", "shared-source"] as const;
export function applyPluginPlaylistWritePolicy(a:any){
  if(a.method==="upsert"){}
  if(a.method==="replaceEntries"){}
  if(a.method==="updateCover"){}
  if(a.method==="delete"){}
}
`;
const ALGO_OK = `// 唯一洗牌实现\nexport function shuffle(a:any[]){ return a.sort(()=>Math.random-0.5); }\n`;

function reset() {
  for (const f of fs.readdirSync(tmp)) fs.rmSync(path.join(tmp, f), { recursive: true, force: true });
  mk("plugins/discovery.ts", DISCOVERY_OK);
  mk("services/smartShuffle/playlistGateway.ts", GATEWAY_OK);
  mk("services/smartShuffle/algorithm.ts", ALGO_OK);
  mk("services/smartShuffle/clean.ts", `import { systemOwnerId } from "../plugin/shared.js";\n`);
}
function run() {
  try {
    execFileSync(process.execPath, [GUARD, "--src", tmp], { encoding: "utf8", stdio: "pipe" });
    return { ok: true, out: "" };
  } catch (e) {
    return { ok: false, out: `${e.stdout || ""}${e.stderr || ""}` };
  }
}

let failures = 0;
function expectRed(name, mutate) {
  reset(); mutate();
  const r = run();
  if (r.ok) { console.error(`  FAIL ${name}: 守卫应报红却通过了`); failures++; }
  else console.log(`  ok  ${name}: 报红`);
}
function expectGreen(name) {
  reset();
  const r = run();
  if (!r.ok) { console.error(`  FAIL ${name}: 合规树应通过却报红\n${r.out}`); failures++; }
  else console.log(`  ok  ${name}: 通过`);
}

console.log("[negtest] check-smart-shuffle-guard");
expectGreen("合规树通过");

expectRed("R1 宿主桥 upsert 绕过网关", () => {
  // 把网关调用换成 legacy 直写：宿主桥文本里将不再出现 method:"upsert" 的网关调用。
  mk("plugins/discovery.ts", DISCOVERY_OK.replace(/applyPluginPlaylistWritePolicy\(\{\s*method:"upsert"[^}]*\}\)/, 'upsertPluginPlaylist(id, o)'));
});
expectRed("R2 网关缺 replaceEntries", () => {
  mk("services/smartShuffle/playlistGateway.ts", GATEWAY_OK.replace('  if(a.method==="replaceEntries"){}\n', ""));
});
expectRed("R3 合法值第二份字面量", () => {
  mk("services/smartShuffle/playlistGateway.ts", GATEWAY_OK.replace('export const PLAYLIST_POLICY_VALUES = ["user-scoped", "shared-source"] as const;', 'export const PLAYLIST_POLICY_VALUES = ["user-scoped"] as const;'));
});
expectRed("R4 核心 import 插件业务", () => {
  mk("services/smartShuffle/clean.ts", `import { x } from "../plugin/keywordRoam.js";\n`);
});
expectRed("R5 第二份洗牌", () => {
  mk("services/player/queue.ts", `// shuffle 洗牌\nexport function s(a:any[]){return a.sort(()=>Math.random-0.5)}\n`);
});
expectRed("R6 核心硬编码 pl-kw- 前缀", () => {
  mk("services/smartShuffle/prefixBranch.ts", `export function isKeyword(id:string){ return id.startsWith("pl-kw-"); }\n`);
});
expectRed("R7 调度器能力清单被改", () => {
  mk("batch/jobs.ts", `async function runSyncPipeline(gate:any, tag:string){ for (const cap of ["dailyPlaylist"]) {} }\n`);
});
expectRed("R7 smartShuffle 接入调度器", () => {
  mk(
    "batch/jobs.ts",
    `async function runSyncPipeline(gate:any, tag:string){ for (const cap of ["dailyPlaylist", "localPlaylist", "recommendPlaylist", "localPlatformRecommend"]) {} getEnabledByCapability("comboPlaylist"); getEnabledByCapability("smartShuffle"); }\n`,
  );
});
expectRed("R7 jobRunner 扩懒生成方法", () => {
  mk("services/plugin/jobRunner.ts", `export function generateForUser(){}\n`);
});
expectRed("R7 fixedRecommend 硬编码 BUILTIN_FIXED", () => {
  mk("services/plugin/fixedRecommend.ts", `const BUILTIN_FIXED = ["pl-daily-today"];\n`);
});

fs.rmSync(tmp, { recursive: true, force: true });
if (failures) { console.error(`[negtest] FAIL ${failures}`); process.exit(1); }
console.log("[negtest] OK all directions verified");
