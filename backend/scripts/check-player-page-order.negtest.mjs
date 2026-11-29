// ==================== 手动排序守卫 · 反例夹具自测 ====================
//
// 证明守卫真的会红:在临时目录搭最小仓库骨架,逐类拆掉接线后断言 rc=1 且命中对应标签;
// 干净骨架必须 rc=0。零依赖,不读写真实源码。
//
// 用法:node backend/scripts/check-player-page-order.negtest.mjs
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const GUARD = join(HERE, "check-player-page-order.mjs");
const P = (...parts) => parts.join("/");

const FILES = {
  route: P("backend", "src", "routes", "api", "playerPrefs.ts"),
  service: P("backend", "src", "services", "playerPrefs.ts"),
  schema: P("backend", "src", "db", "schema.ts"),
  ddl: P("backend", "src", "db", "index.ts"),
  users: P("backend", "src", "routes", "api", "users.ts"),
  shell: P("frontend", "src", "views", "Groups", "PlayerPageShell.vue"),
  logic: P("frontend", "src", "views", "Groups", "playerPageLayout.ts"),
  logicTest: P("frontend", "src", "views", "Groups", "playerPageLayout.test.ts"),
  zh: P("frontend", "src", "locales", "zh-CN.json"),
  en: P("frontend", "src", "locales", "en-US.json"),
};

const ROUTE_OK = `app.get("/v1/player-prefs/player-page-order", permMiddleware(PERM.RENDERER_USE), (c) => {
  const userId = c.get("user")?.id || "";
  return c.json({ layout: getPlayerPageLayout(userId) });
});
app.put("/v1/player-prefs/player-page-order", permMiddleware(PERM.RENDERER_USE), async (c) => {
  const userId = c.get("user")?.id || "";
  const layout = (await c.req.json().catch(() => ({}))).layout;
  if (!layout || typeof layout !== "object" || Array.isArray(layout)) return c.json({}, 400);
  return c.json({ ok: true, layout: setPlayerPageLayout(userId, layout) });
});
`;

const SERVICE_OK = `export function sanitizePlayerPageLayout(input: unknown) { return input; }
export function getPlayerPageLayout(ownerUserId: string) { return ownerUserId; }
export function setPlayerPageLayout(ownerUserId: string, input: unknown) { return input; }
export function purgePlayerPageLayout(ownerUserId: string) { return ownerUserId; }
const MAX_LAYOUT_MODULES = 100;
const MAX_LAYOUT_ROW_GROUPS = 100;
const MAX_LAYOUT_ROWS_PER_MODULE = 500;
`;

const SCHEMA_OK = `export const playerPageLayouts = sqliteTable("player_page_layouts", {
  ownerUserId: text("owner_user_id").primaryKey(),
});
`;

const DDL_OK = `CREATE TABLE IF NOT EXISTS player_page_layouts (
  owner_user_id TEXT PRIMARY KEY
);
`;

const USERS_OK = `db.delete(playerPageLayouts).where(eq(playerPageLayouts.ownerUserId, id)).run();
`;

const SHELL_OK = `import { mergeLayout, moveItem, normalizeLayout, sortByOrder, type PlayerPageLayout } from "./playerPageLayout";
const got = await api.get("/rest/api/v1/player-prefs/player-page-order");
const put = await api.put("/rest/api/v1/player-prefs/player-page-order", { layout: next });
m.rows = sortByOrder(rows, layout.value.rows[m.schema.id] || [], (row) => row.key);
modules.value = sortByOrder(states, stored.modules, (m) => m.schema.id);
return mergeLayout(layout.value, modules.value.map((m) => ({ id: m.schema.id, rowKeys: [] })));
m.rows = moveItem(m.rows, 0, 1);
`;

const LOGIC_OK = `export interface PlayerPageLayout { modules: string[]; rows: Record<string, string[]> }
export function normalizeLayout(raw: unknown): PlayerPageLayout { return { modules: [], rows: {} }; }
export function sortByOrder<T>(items: T[]): T[] { return items; }
export function mergeLayout(layout: PlayerPageLayout, modules: any[]): PlayerPageLayout {
  for (const m of modules) { if (m.skip) continue; }
  return layout;
}
export function moveItem<T>(items: T[], a: number, b: number): T[] { return items; }
`;

const LOGIC_TEST_OK = `// 覆盖 mergeLayout / sortByOrder / moveItem
`;

const I18N_ZH = `{ "groups": { "orderDragHint": "x", "orderMoveUp": "x", "orderMoveDown": "x", "orderSaved": "x", "orderSaveFailed": "x" } }`;
const I18N_EN = `{ "groups": { "orderDragHint": "x", "orderMoveUp": "x", "orderMoveDown": "x", "orderSaved": "x", "orderSaveFailed": "x" } }`;

const BASE = {
  [FILES.route]: ROUTE_OK,
  [FILES.service]: SERVICE_OK,
  [FILES.schema]: SCHEMA_OK,
  [FILES.ddl]: DDL_OK,
  [FILES.users]: USERS_OK,
  [FILES.shell]: SHELL_OK,
  [FILES.logic]: LOGIC_OK,
  [FILES.logicTest]: LOGIC_TEST_OK,
  [FILES.zh]: I18N_ZH,
  [FILES.en]: I18N_EN,
};

function writeFixture(overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), "mf-player-page-order-guard-"));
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

expectCase("干净骨架", {}, 0, "player-page-order: PASS");

expectCase(
  "PUT 接口去掉 renderer.use 权限",
  { [FILES.route]: ROUTE_OK.replace(/app\.put\("[^"]+", permMiddleware\(PERM\.RENDERER_USE\), /, 'app.put("/v1/player-prefs/player-page-order", ') },
  1,
  "[ORDER-API]",
);

expectCase(
  "删除用户不再清理排序",
  { [FILES.users]: "// 清理逻辑被删掉了\n" },
  1,
  "[ORDER-STORE]",
);

expectCase(
  "壳内联回排序实现(绕过纯逻辑)",
  { [FILES.shell]: `${SHELL_OK}\nfunction sortByOrder(items: any[]) { return items; }\n` },
  1,
  "[ORDER-WIRE]",
);

expectCase(
  "壳不再保存排序(只读取)",
  { [FILES.shell]: SHELL_OK.replace(/const put = await api\.put\("[^"]+", \{ layout: next \}\);\n/, "") },
  1,
  "[ORDER-WIRE]",
);

expectCase(
  "英文缺 orderSaved 文案",
  { [FILES.en]: I18N_EN.replace(/\s*"orderSaved": "x",/, "") },
  1,
  "[ORDER-I18N]",
);

if (failures === 0) {
  console.log("player-page-order negtest: PASS(权限/清理/内联/保存/文案 5 类夹具全部符合预期)");
  process.exit(0);
}
console.error(`player-page-order negtest: FAIL(${failures} 个用例不符合预期)`);
process.exit(1);
