// 播放器页 schema 校验(§20.7.4)。
//
// 原则:插件下发的东西一律当作**不可信输入**。启动/首次请求时校验,不合法直接抛错
// (路由 500 + error 日志),绝不静默降级成「少渲染一个按钮」—— 那会变成难查的
// 「明明配了却没有」问题。
import type {
  PlayerPageActionSchema,
  PlayerPageFieldSchema,
  PlayerPageModuleSchema,
  PlayerPageRow,
} from "../../plugins/types.js";

const FIELD_TYPES = new Set(["text", "number", "select", "switch", "password", "readonly"]);
const METHODS = new Set(["GET", "POST", "PUT", "DELETE"]);

function fail(path: string, msg: string): never {
  throw new Error(`playerPage schema invalid at ${path}: ${msg}`);
}

function assertKey(path: string, val: unknown): asserts val is string {
  if (typeof val !== "string" || !val.trim()) fail(path, "must be a non-empty string");
}

/** 站内相对路径:必须以 `/` 开头,拒绝协议相对(`//host`)与绝对 URL。 */
function assertRelativeUrl(path: string, url: unknown): void {
  assertKey(path, url);
  if (!url.startsWith("/")) fail(path, `must start with "/" (got ${url})`);
  if (url.startsWith("//")) fail(path, `protocol-relative url rejected (${url})`);
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) fail(path, `absolute url rejected (${url})`);
}

function validateField(path: string, f: PlayerPageFieldSchema): void {
  assertKey(`${path}.key`, f?.key);
  assertKey(`${path}.labelKey`, f?.labelKey);
  if (!FIELD_TYPES.has(f?.type)) fail(`${path}.type`, `unknown field type "${String(f?.type)}"`);
  if (f.options !== undefined && !Array.isArray(f.options)) fail(`${path}.options`, "must be an array");
  for (const [i, o] of (f.options ?? []).entries()) {
    assertKey(`${path}.options[${i}].labelKey`, o?.labelKey);
    if (o?.value === undefined || o?.value === null) fail(`${path}.options[${i}].value`, "required");
  }
  if (f.multiple !== undefined && typeof f.multiple !== "boolean") fail(`${path}.multiple`, "must be boolean");
}

function validateAction(path: string, a: PlayerPageActionSchema): void {
  assertKey(`${path}.key`, a?.key);
  assertKey(`${path}.labelKey`, a?.labelKey);
  assertKey(`${path}.icon`, a?.icon);
  if (a.variant !== undefined && !["default", "primary", "danger"].includes(a.variant)) {
    fail(`${path}.variant`, `unknown variant "${a.variant}"`);
  }
  if (a.request) {
    if (!METHODS.has(a.request.method)) fail(`${path}.request.method`, `invalid method "${a.request.method}"`);
    assertRelativeUrl(`${path}.request.url`, a.request.url);
    if (a.request.body !== undefined && (typeof a.request.body !== "object" || Array.isArray(a.request.body))) {
      fail(`${path}.request.body`, "must be an object");
    }
  }
  if (a.dialog) {
    assertKey(`${path}.dialog.titleKey`, a.dialog.titleKey);
    if (!Array.isArray(a.dialog.fields) || a.dialog.fields.length === 0) fail(`${path}.dialog.fields`, "must be a non-empty array");
    const seen = new Set<string>();
    for (const [i, f] of a.dialog.fields.entries()) {
      validateField(`${path}.dialog.fields[${i}]`, f);
      if (seen.has(f.key)) fail(`${path}.dialog.fields`, `duplicate field key "${f.key}"`);
      seen.add(f.key);
    }
  }
  if (a.component !== undefined && !["audio-output", "pairing", "device-volume", "esphome-key", "airplay-latency"].includes(a.component)) {
    fail(`${path}.component`, `unknown component "${a.component}"`);
  }
  if (a.clientAction !== undefined && !["switch-peer", "rename-peer", "copy-text"].includes(a.clientAction)) {
    fail(`${path}.clientAction`, `unknown clientAction "${a.clientAction}"`);
  }
  if (!a.request && !a.component && !a.clientAction) {
    fail(path, "action needs request, component or clientAction");
  }
}

function validateRow(path: string, row: PlayerPageRow, seen: Set<string>): void {
  assertKey(`${path}.key`, row?.key);
  if (seen.has(row.key)) fail(`${path}.key`, `duplicate row key "${row.key}"`);
  seen.add(row.key);
  if (typeof row.title !== "string") fail(`${path}.title`, "must be a string");
  assertKey(`${path}.icon`, row?.icon);
  if (typeof row.available !== "boolean") fail(`${path}.available`, "must be boolean");
  if (!Array.isArray(row.tags)) fail(`${path}.tags`, "must be an array");
  for (const [i, t] of row.tags.entries()) {
    if (!["info", "success", "warning", "danger"].includes(t?.type)) fail(`${path}.tags[${i}].type`, "invalid tag type");
  }
  if (!Array.isArray(row.actions)) fail(`${path}.actions`, "must be an array");
  const actionKeys = new Set<string>();
  for (const [i, a] of row.actions.entries()) {
    validateAction(`${path}.actions[${i}]`, a);
    if (actionKeys.has(a.key)) fail(`${path}.actions`, `duplicate action key "${a.key}"`);
    actionKeys.add(a.key);
  }
  if (row.children !== undefined) {
    if (!Array.isArray(row.children)) fail(`${path}.children`, "must be an array");
    for (const [i, child] of row.children.entries()) validateRow(`${path}.children[${i}]`, child, seen);
  }
}

/** 校验一批模块 schema;同一批内 id 必须唯一。返回原数组(便于链式使用)。 */
export function validatePlayerPageModules(modules: PlayerPageModuleSchema[]): PlayerPageModuleSchema[] {
  if (!Array.isArray(modules)) fail("modules", "must be an array");
  const ids = new Set<string>();
  for (const [i, m] of modules.entries()) {
    const path = `modules[${i}]`;
    assertKey(`${path}.id`, m?.id);
    if (ids.has(m.id)) fail(`${path}.id`, `duplicate module id "${m.id}"`);
    ids.add(m.id);
    assertKey(`${path}.titleKey`, m?.titleKey);
    assertKey(`${path}.emptyKey`, m?.emptyKey);
    assertKey(`${path}.icon`, m?.icon);
    if (!Number.isFinite(m?.order)) fail(`${path}.order`, "must be a number");
    if (typeof m?.supportsScan !== "boolean") fail(`${path}.supportsScan`, "must be boolean");
    if (!["list", "card"].includes(m?.layout)) fail(`${path}.layout`, `invalid layout "${m?.layout}"`);
    if (!Array.isArray(m?.moduleActions)) fail(`${path}.moduleActions`, "must be an array");
    const actionKeys = new Set<string>();
    for (const [j, a] of m.moduleActions.entries()) {
      validateAction(`${path}.moduleActions[${j}]`, a);
      if (actionKeys.has(a.key)) fail(`${path}.moduleActions`, `duplicate action key "${a.key}"`);
      actionKeys.add(a.key);
    }
  }
  return modules;
}

/** 校验某模块的行数据(行键唯一)。 */
export function validatePlayerPageRows(moduleId: string, rows: PlayerPageRow[]): PlayerPageRow[] {
  if (!Array.isArray(rows)) fail(`${moduleId}.rows`, "must be an array");
  const seen = new Set<string>();
  for (const [i, row] of rows.entries()) validateRow(`${moduleId}.rows[${i}]`, row, seen);
  return rows;
}
