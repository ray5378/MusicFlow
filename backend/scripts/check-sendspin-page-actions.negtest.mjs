// ==================== Sendspin 管理入口守卫 · 反例夹具自测 ====================
//
// 证明守卫真的会红:在临时目录搭最小仓库骨架,逐类拆掉接线后断言 rc=1 且命中对应标签;
// 干净骨架必须 rc=0。零依赖,不读写真实源码。
//
// 用法:node backend/scripts/check-sendspin-page-actions.negtest.mjs
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const GUARD = join(HERE, "check-sendspin-page-actions.mjs");
const P = (...parts) => parts.join("/");

const FILES = {
  renderer: P("backend", "src", "services", "plugin", "renderers", "sendspin.ts"),
  test: P("backend", "tests", "plugins", "playerPage.test.ts"),
  zh: P("frontend", "src", "locales", "zh-CN.json"),
  en: P("frontend", "src", "locales", "en-US.json"),
};

const RENDERER_OK = `import type { PlayerPageContext, PlayerPageModuleSchema, PlayerPageRow } from "../../../plugins/types.js";
export const spin = {
  playerPageModules(ctx: PlayerPageContext): PlayerPageModuleSchema[] {
    return [{
      id: "sendspin",
      moduleActions: ctx.isAdmin ? [{
        key: "add-dial-target",
        labelKey: "groups.sendspinAdd",
        dialog: {
          titleKey: "groups.sendspinAdd",
          fields: [
            { key: "host", labelKey: "groups.sendspinDialHost", type: "text" },
            { key: "port", labelKey: "groups.sendspinDialPort", type: "number" },
          ],
        },
        request: { method: "POST", url: "/v1/sendspin/dial", body: { host: "{{host}}", port: "{{port}}" } },
        successKey: "groups.sendspinDialStarted",
      }] : [],
    }];
  },
  async playerPageRows(_id: string, ctx: PlayerPageContext): Promise<PlayerPageRow[]> {
    const rows: PlayerPageRow[] = [];
    const onlineDialKeys = new Set<string>();
    const knownHosts = new Set<string>();
    for (const dev of [] as any[]) {
      if (dev.paired) rows.push({} as any);
      else if (dev.host) rows.push({} as any);
    }
    const { listDialTargets } = await import("../../../services/sendspin/index.js");
    const targets = await listDialTargets();
    for (const tg of targets) {
      rows.push({
        key: "sendspin:target:" + tg.host + ":" + tg.port,
        actions: [{
          key: "unbind-target",
          labelKey: "groups.sendspinUnpair",
          request: { method: "DELETE", url: "/v1/sendspin/dial-targets", body: { host: tg.host, port: tg.port } },
          successKey: "groups.sendspinUnbound",
        }],
      } as any);
    }
    return rows;
  },
};
`;

const TEST_OK = `import { sendspinRendererPlugin } from "../../src/services/plugin/renderers/sendspin.js";
const [mod] = sendspinRendererPlugin.playerPageModules!({ ...ctx, isAdmin: false });
expect(mod.moduleActions.find((a) => a.key === "add-dial-target")).toBeTruthy();
`;

const I18N_OK = (currency) => `{
  "groups": {
    "sendspinAdd": "${currency}",
    "sendspinDialHost": "${currency}",
    "sendspinDialPort": "${currency}",
    "sendspinDialStarted": "${currency}",
    "sendspinReconnect": "${currency}",
    "sendspinUnpair": "${currency}",
    "sendspinTargetTag": "${currency}",
    "sendspinUnbound": "${currency}",
    "sendspinUnbindTargetConfirm": "${currency}"
  }
}`;

const BASE = {
  [FILES.renderer]: RENDERER_OK,
  [FILES.test]: TEST_OK,
  [FILES.zh]: I18N_OK("x"),
  [FILES.en]: I18N_OK("x"),
};

function writeFixture(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), "mf-sendspin-page-actions-guard-"));
  const files = { ...BASE, ...overrides };
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(root, ...rel.split("/"));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text, "utf8");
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

expectCase("干净骨架", {}, 0, "sendspin-page-actions: PASS");

expectCase(
  "「添加播放器」不再按管理员权限下发",
  { [FILES.renderer]: RENDERER_OK.replace("moduleActions: ctx.isAdmin ?", "moduleActions: true ?") },
  1,
  "[SPIN-MODULE]",
);

expectCase(
  "行数据不再并入已记住的拨号目标",
  { [FILES.renderer]: RENDERER_OK.replace("const targets = await listDialTargets();", "const targets: any[] = [];") },
  1,
  "[SPIN-ROW]",
);

expectCase(
  "拨号目标/明文直连设备的解绑入口被删",
  { [FILES.renderer]: RENDERER_OK.replace("else if (dev.host)", "else if (false)") },
  1,
  "[SPIN-ROW]",
);

expectCase(
  "英文缺 sendspinUnbound 文案",
  { [FILES.en]: I18N_OK("x").replace(/\s*"sendspinUnbound": "x",/, "") },
  1,
  "[SPIN-I18N]",
);

if (failures === 0) {
  console.log("sendspin-page-actions negtest: PASS(门禁/拨号目标/解绑/文案 5 类夹具全部符合预期)");
  process.exit(0);
}
console.error(`sendspin-page-actions negtest: FAIL(${failures} 个用例不符合预期)`);
process.exit(1);
