// ==================== B10 守卫 · 反例夹具自测(§20.2 B7) ====================
//
// 证明守卫真的会红:在临时目录搭最小仓库骨架,注入协议字面量断言 rc=1 且命中 [B10];
// 干净骨架 rc=0;白名单文件(playerTargetMeta.ts)内的字面量必须放行。
// 零依赖,不读写真实源码。
//
// 用法:node backend/scripts/check-player-page-boundary.negtest.mjs
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const HERE = dirname(fileURLToPath(import.meta.url));
const GUARD = join(HERE, "check-player-page-boundary.mjs");
const P = (...parts) => parts.join("/");

const SCAN_FILES = [
  P("frontend", "src", "components", "PlayerSwitcher.vue"),
  P("frontend", "src", "views", "Groups", "PlayerPageShell.vue"),
  P("frontend", "src", "views", "Flows", "Editor.vue"),
  P("frontend", "src", "views", "Flows", "index.vue"),
  P("frontend", "src", "views", "Flows", "PlayerControl.vue"),
  P("frontend", "src", "views", "Playlists", "Detail.vue"),
  P("frontend", "src", "views", "admin", "Users", "index.vue"),
  P("frontend", "src", "views", "Audio", "index.vue"),
  P("frontend", "src", "layouts", "MainLayout.vue"),
  P("frontend", "src", "utils", "playerTargetMeta.ts"),
];

function writeFixture(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), "mf-player-page-guard-"));
  for (const rel of SCAN_FILES) {
    const abs = join(root, ...rel.split("/"));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, overrides[rel] ?? `<template><div /></template>\n`, "utf8");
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
function expectCase(name, overrides, wantCode, marker) {
  const root = writeFixture(overrides);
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

expectCase("干净骨架", {}, 0, "player-page-boundary: PASS");

expectCase(
  "播放器页壳出现 'dlna'",
  { [P("frontend", "src", "views", "Groups", "PlayerPageShell.vue")]: "const kind = 'dlna';\n" },
  1,
  "[B10]",
);

expectCase(
  "Flows 控制页出现双引号 \"airplay\"",
  { [P("frontend", "src", "views", "Flows", "PlayerControl.vue")]: "if (kind === \"airplay\") return;\n" },
  1,
  "[B10]",
);

expectCase(
  "Audio 页出现 sendspin 字面量",
  { [P("frontend", "src", "views", "Audio", "index.vue")]: "const ch = `sendspin`;\n" },
  1,
  "[B10]",
);

expectCase(
  "白名单 fallback 文件放行",
  { [P("frontend", "src", "utils", "playerTargetMeta.ts")]: "const fallback = { kind: 'airplay' };\n" },
  0,
  "player-page-boundary: PASS",
);

expectCase(
  "注释里的协议名不算违规",
  { [P("frontend", "src", "views", "Flows", "Editor.vue")]: "// 兼容 dlna / airplay / sendspin\nconst x = 1;\n" },
  0,
  "player-page-boundary: PASS",
);

if (failures > 0) {
  console.error(`player-page-boundary negtest: FAIL(${failures} 个反例未被拦截)`);
  process.exit(1);
}
console.log("player-page-boundary negtest: PASS(违规拦截 / 白名单 / 注释 3 类夹具全部符合预期)");
