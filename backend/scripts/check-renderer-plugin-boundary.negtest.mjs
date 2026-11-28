// ==================== 渲染器插件化边界守卫 · 反例夹具自测(阶段 5.0b) ====================
//
// 目的:守卫自己也要有「证明它会红」的证据。只看「主干绿」无法区分两种情况:
//   ① 真的没有越界;② 守卫写坏了、文件路径漂了,永远扫不到东西。
// 本脚本在临时目录里构造最小仓库骨架,分别注入 B1/B6/B8/B9 四类违规,断言守卫
// 以非零退出且命中对应规则;干净骨架断言 PASS。零依赖,不读写真实源码。
//
// CI 与 check-renderer-plugin-boundary.mjs 同 job 执行(plugin-spec)。
// 用法:node backend/scripts/check-renderer-plugin-boundary.negtest.mjs

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const HERE = dirname(fileURLToPath(import.meta.url));
const GUARD = join(HERE, "check-renderer-plugin-boundary.mjs");

// 用数组拼接而不是整串字面量:避免被 check-workflow-paths.mjs 当成仓库路径引用。
const P = (...parts) => parts.join("/");

const BASE_FILES = {
  [P("backend", "scripts", "check-workflow-paths.mjs")]:
    'const SCRIPT_DIRS = ["backend/scripts"];\n',
  [P("backend", "src", "plugins", "types.ts")]:
    "export interface RendererPlugin {\n  capabilities?: string[];\n  createPlayer?(protocol: string, deviceId: string): unknown;\n}\n",
  [P("backend", "src", "services", "player", "QueueController.ts")]:
    "export const queueControllerProbe = 1;\n",
  [P("backend", "src", "services", "player", "bindings.ts")]:
    "export const bindingsProbe = 1;\n",
  [P("backend", "src", "services", "player", "playContext.ts")]:
    "export const playContextProbe = 1;\n",
  [P("backend", "src", "services", "player", "UniversalPlayer.ts")]:
    "export const universalPlayerProbe = 1;\n",
  [P("backend", "src", "services", "player", "index.ts")]:
    "export const playerIndexProbe = 1;\n",
  [P("backend", "src", "services", "pluginAccess.ts")]:
    "export const pluginAccessProbe = 1;\n",
  [P("backend", "src", "services", "plugin", "renderers", "dlna.ts")]:
    'export const meta = { capabilities: ["renderer"], createPlayer() { return null; } };\n',
};

function writeFixture(files) {
  const root = mkdtempSync(join(tmpdir(), "mf-renderer-guard-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, ...rel.split("/"));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return root;
}

function runGuard(root) {
  const r = spawnSync(process.execPath, [GUARD], {
    env: { ...process.env, MF_GUARD_ROOT: root },
    encoding: "utf8",
  });
  return { code: r.status, out: `${r.stdout || ""}${r.stderr || ""}` };
}

let failures = 0;

function expectCase(name, mutate, wantCode, marker) {
  const files = { ...BASE_FILES, ...(mutate ? mutate() : {}) };
  const root = writeFixture(files);
  try {
    const { code, out } = runGuard(root);
    const ok = code === wantCode && (!marker || out.includes(marker));
    console.log(`${ok ? "PASS" : "FAIL"} ${name}(rc=${code}${marker ? `,expect=${marker}` : ""})`);
    if (!ok) {
      failures += 1;
      console.error(out.trim());
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

expectCase("干净骨架", null, 0, "renderer-plugin-boundary: PASS");

expectCase(
  "B1 核心静态引用协议实现",
  () => ({
    [P("backend", "src", "services", "player", "index.ts")]:
      'import { createX } from "../airplay/protocolPlayer.js";\nexport const probe = createX;\n',
  }),
  1,
  "[B1]",
);

expectCase(
  "B6 createPlayer 变 async",
  () => ({
    [P("backend", "src", "plugins", "types.ts")]:
      "export interface RendererPlugin {\n  async createPlayer?(protocol: string): Promise<unknown>;\n}\n",
  }),
  1,
  "[B6]",
);

expectCase(
  "B8 核心出现协议名字面量",
  () => ({
    [P("backend", "src", "services", "player", "QueueController.ts")]:
      'export const queueControllerProbe = "dlna";\n',
  }),
  1,
  "[B8]",
);

expectCase(
  "B9 核心读取协议私有 hints",
  () => ({
    [P("backend", "src", "services", "player", "bindings.ts")]:
      "export function readHints(h: { hints: Record<string, unknown> }) { return h.hints.sendspin; }\n",
  }),
  1,
  "[B9]",
);

if (failures > 0) {
  console.error(`renderer-plugin-boundary negtest: FAIL(${failures} 个反例未被拦截)`);
  process.exit(1);
}
console.log("renderer-plugin-boundary negtest: PASS(4 类反例全部被拦截,干净骨架放行)");
