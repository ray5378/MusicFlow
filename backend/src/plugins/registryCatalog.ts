// ==================== Plugin distribution registry + marketplace ====================
//
// songloft distributes plugins through a remote `registry.json` (an array of
// plugin.json URLs, with optional recursive `includes`). We mirror that:
//   - registry URLs are persisted in the `plugin_registries` table.
//   - listMarketplace() fetches + merges every enabled registry. 同一插件来自
//     不同注册表/plugin.json 地址的来源互不合并——每个来源保留为独立条目并带
//     sourceUrl,由前端让用户手动选择安装哪个源头(平台也作为区分维度展示)。
//   - installPlugin(downloadUrl) downloads the archive, extracts it into
//     data/plugins/<id>/, and (re)discovers external plugins so it's live
//     immediately — no restart needed.
//
// 不做任何 GitHub→Gitee 镜像回退(2026-08-12 按用户要求取消):插件包走 raw 仓库
// 文件分发,网络不可达时直接报错,由运维侧自行解决网络,避免镜像 404 掩盖真相。
//
// Security caveat (see docs/RESEARCH-...): external plugins run in the QuickJS
// sandbox (v1.3.0+), so they have no Node process powers; still, the services a
// plugin reaches (e.g. its baseUrl) are configured by the admin, so installing a
// third-party plugin remains a trust decision. The UI surfaces a warning; the
// manifest is validated before it is registered.

import fs from "fs";
import path from "path";
import { createHash } from "crypto";
import { execFile } from "child_process";
import { eq } from "drizzle-orm";
import { promisify } from "util";
import { getDataDir } from "../utils/env.js";
import { db } from "../db/index.js";
import { pluginRegistries, settings, plugins } from "../db/schema.js";
import { discoverExternalPlugins } from "./discovery.js";
import { validateManifest } from "./discovery.js";
import type { PluginManifest } from "./types.js";
import { proxyFetch } from "../services/proxy.js";
import { createLogger } from "../utils/logger.js";

const execFileAsync = promisify(execFile);
const APP_VERSION = process.env.APP_VERSION || "dev";

// BSD `tar` (the one Windows bundles) mis-parses `C:\Users\...` paths: the
// `C:` looks like a remote host, and — worse — the backslash is treated as an
// escape character, so the path is silently mangled and extraction fails with
// "Cannot open: No such file or directory". Forcing local mode (`--force-local`)
// plus forward slashes makes extraction work on Windows dev machines and on
// Linux/macOS containers alike.
function toTarPath(p: string): string {
  return process.platform === "win32" ? p.replace(/\\/g, "/") : p;
}

interface RegistryEntry {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  homepage?: string;
  downloadUrl: string; // archive (zip / tgz) containing index.js + manifest
  /** 安装包 sha256(可选,来自 plugin.json 的 `sha256` 字段):带则安装时强制校验,
   *  不带不拦(仅绑定本地包的完整性校验,不设签名门槛)。 */
  sha256?: string;
  sourceUrl: string;   // 该条目来自哪个 plugin.json 地址(同一插件不同来源据此区分)
  registryUrl: string; // 该条目归属于哪个注册表(前端按注册表分组展示)
  minAppVersion?: string;
  type?: string;              // 插件类型标签(source/importer/recommender/sync/...)
  capabilities?: string[];    // 能力清单(便于市场页展示"能干什么")
  platforms?: string[];       // source/importer 支持的平台 slug
  /** 长任务声明(方法名 → 预算毫秒,来自 plugin.json 的 longRunning):市场页据此显示
   *  「含长任务」徽标与悬停预算;非法/非正数项归一化时丢弃。 */
  longRunning?: Record<string, number>;
  manifest?: string;          // 完整 manifest(JSON 字符串),前端配置表单/能力渲染复用
  builtin?: boolean;          // 官方内置插件(随服务端发行,无需安装)
  installed?: boolean;        // 本地已安装(plugins 表有行)
  installedVersion?: string;  // 本地已安装版本(前端据此显示"更新"按钮)
  enabled?: number;           // 当前启用状态(0/1,与 plugins 表一致)
  stale?: boolean;            // 本轮刷新时该来源拉取失败,内容是上一轮缓存的(4.12.12)
}

/** Persisted registry sources. */
const log = createLogger("PLUGIN");
export function listRegistries(): { id: string; url: string; enabled: number }[] {
  return db.select().from(pluginRegistries).all() as any[];
}

export function addRegistry(url: string): string {
  if (!/^https?:\/\//.test(url)) throw new Error("registry URL 必须是 http(s) 链接");
  // Date.now() alone collides when several registries are added in the same
  // millisecond (e.g. in a tight test loop), so mix in a random suffix.
  const id = `reg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  db.insert(pluginRegistries).values({ id, url, enabled: 1, createdAt: new Date().toISOString() }).run();
  clearMarketplaceCache();
  return id;
}

export function removeRegistry(id: string): void {
  db.delete(pluginRegistries).where(eq(pluginRegistries.id, id)).run();
  clearMarketplaceCache();
}

// ==================== Official registry bootstrap ====================
//
// With no registry configured the marketplace page is simply empty, so every
// fresh install would need an admin to hand-paste the official URL before they
// could install anything. We seed it once on first boot instead.
//
// Seeding is guarded by a *settings flag*, not by "is this URL already there?".
// That distinction matters: an admin who deliberately removes the official
// registry must not have it silently re-added on the next restart.
//
// 官方源默认走 Gitee raw(2026-08-12 起):插件分发全链路(registry.json /
// plugin.json / 安装包 tar.gz)的地址均指向 gitee.com,与 GitHub 完全解耦——
// GitHub 是否可达不影响插件市场与安装;源码仍同步在 GitHub 仓库。可用
// MUSICFLOW_OFFICIAL_REGISTRY 覆盖:
//   MUSICFLOW_OFFICIAL_REGISTRY=https://example.com/registry.json   (自建/镜像)
//   MUSICFLOW_OFFICIAL_REGISTRY=                                    (空 = 完全关闭)
const OFFICIAL_REGISTRY_URL =
  process.env.MUSICFLOW_OFFICIAL_REGISTRY ??
  "https://gitee.com/ray5378/music-flow-plugins/raw/master/registry.json";

// ==================== 拉取(直连;可走系统代理) ====================
// 2026-08-12 曾取消「GitHub → Gitee 镜像回退」;2026-11-10 按用户要求改为
// **Gitee 镜像优先 + 失败回退 GitHub 原地址**,仅作用于注册表 / 插件清单这类只读
// 元数据。安装包仍按 plugin.json 里的 downloadUrl 直连——Gitee 仓库没有上传
// release 附件(实测 404),对下载地址做镜像优先只会白等一次 404。
//
// 2026-08-13 起支持系统设置里的「网络代理」:启用后 registry/plugin.json/安装包
// 全部经 proxyFetch 走代理(undici dispatcher,仅本链路,不影响其它后端网络)。
async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const res = await proxyFetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}

const REGISTRY_TIMEOUT_MS = 10_000;
const MANIFEST_TIMEOUT_MS = 8_000;
/** 清单拉取并发上限:此前 22 条串行 × 1.5~2.5 s 是市场页 6~15 s 的主因。 */
const MANIFEST_CONCURRENCY = 12;

/** 已知有 Gitee 镜像的 GitHub 仓库(GitHub `owner/repo` → Gitee 仓库名)。 */
const GITEE_MIRROR_REPOS: Record<string, string> = {
  "ray5378/MusicFlow-plugins": "music-flow-plugins",
};

/** raw.githubusercontent.com/{owner}/{repo}/{branch}/{path} → 对应的 Gitee 镜像地址。 */
function giteeMirrors(url: string): string[] {
  const m = /^https?:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/i.exec(url);
  if (!m) return [];
  const [, owner, repo, branch, rest] = m;
  const mirrorRepo = GITEE_MIRROR_REPOS[`${owner}/${repo}`] || repo;
  return [`https://gitee.com/${owner}/${mirrorRepo}/raw/${branch}/${rest}`];
}

/** 一个地址的完整尝试顺序:Gitee 镜像 → 原地址 → 自动补全候选(候选同样优先镜像)。
 *  对非 GitHub raw 的地址,镜像列表为空,行为与原来一致。 */
function urlChain(url: string): string[] {
  const out: string[] = [];
  const push = (u: string) => {
    if (u && !out.includes(u)) out.push(u);
  };
  // 自动补全候选(raw 地址)优先:仓库主页 / blob 浏览页本身不是 JSON,先打它只会
  // 换回一段 HTML,白跑一次 RTT。
  for (const c of registryUrlCandidates(url)) {
    for (const g of giteeMirrors(c)) push(g);
    push(c);
  }
  for (const g of giteeMirrors(url)) push(g);
  push(url);
  return out;
}

/** 拉一个 JSON:按 urlChain 依次尝试,第一个能解析的胜出。 */
async function fetchJson(url: string, timeoutMs: number): Promise<any> {
  let lastErr: unknown = null;
  for (const u of urlChain(url)) {
    try {
      const res = await fetchWithTimeout(u, timeoutMs);
      return await res.json();
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`拉取失败: ${url}`);
}

const OFFICIAL_REGISTRY_SEEDED_KEY = "official_registry_seeded";

/** Add the official plugin registry on first boot so the marketplace works out
 *  of the box. Idempotent, and never re-adds a registry the admin removed.
 *
 *  MUST run after `initDatabase()` (needs the schema). Returns true only when a
 *  row was actually inserted, so callers/tests can assert on the first run. */
export function seedDefaultRegistry(): boolean {
  const url = OFFICIAL_REGISTRY_URL.trim();
  if (!url) return false; // explicitly opted out (air-gapped deployments)
  try {
    const flag = db
      .select()
      .from(settings)
      .where(eq(settings.key, OFFICIAL_REGISTRY_SEEDED_KEY))
      .get() as any;
    if (flag?.value === "1") return false; // already seeded once — respect removals

    const already = (db.select().from(pluginRegistries).all() as any[]).some((r) => r.url === url);
    if (!already) {
      addRegistry(url);
      log.info(`[REGISTRY] 已添加官方插件注册表: ${url}`);
    }

    const now = new Date().toISOString();
    db.insert(settings)
      .values({ key: OFFICIAL_REGISTRY_SEEDED_KEY, value: "1", updatedAt: now })
      .onConflictDoUpdate({ target: settings.key, set: { value: "1", updatedAt: now } })
      .run();
    return !already;
  } catch (e: any) {
    // A failed seed must never block boot — the admin can still add the URL by hand.
    log.warn(`[REGISTRY] 官方注册表种子写入失败: ${e?.message || e}`);
    return false;
  }
}

/** The official registry URL in effect (empty string when seeding is opted out).
 *  Exported for diagnostics + tests. */
export function officialRegistryUrl(): string {
  return OFFICIAL_REGISTRY_URL.trim();
}

/** 仓库主页 / blob 浏览页 → 自动补全 registry.json 候选地址(用户可只填网页地址)。
 *  Gitee:  gitee.com/{owner}/{repo}[/blob/{branch}/{path}] → gitee.com/{owner}/{repo}/raw/{branch}/{path}
 *  GitHub: github.com/{owner}/{repo}[/blob/{branch}/{path}] → raw.githubusercontent.com/{owner}/{repo}/{branch}/{path} */
export function registryUrlCandidates(url: string): string[] {
  const u = String(url).trim();
  // blob 浏览页 → raw(如 .../blob/master/registry.json → .../raw/master/registry.json)
  let m = u.match(/^https?:\/\/(?:www\.)?gitee\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/);
  if (m) return [`https://gitee.com/${m[1]}/${m[2]}/raw/${m[3]}/${m[4]}`];
  m = u.match(/^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/);
  if (m) return [`https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}/${m[4]}`];
  // 仓库主页 → registry.json
  m = u.match(/^https?:\/\/(?:www\.)?gitee\.com\/([^/]+)\/([^/]+)\/?$/);
  if (m) return [`https://gitee.com/${m[1]}/${m[2]}/raw/master/registry.json`];
  m = u.match(/^https?:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)\/?$/);
  if (m) return [`https://raw.githubusercontent.com/${m[1]}/${m[2]}/master/registry.json`];
  return [];
}

/** Fetch a single registry manifest. Supports either a bare array of plugin
 *  JSON URLs, or an object `{ plugins: [...], includes: [...] }`.
 *  若给定地址不是有效 registry JSON(如填了仓库主页),依次尝试自动补全候选。 */
async function fetchOneRegistry(url: string): Promise<{ plugins: string[]; includes: string[] }> {
  let lastErr: unknown = null;
  for (const u of urlChain(url)) {
    try {
      const res = await fetchWithTimeout(u, REGISTRY_TIMEOUT_MS);
      const data: any = await res.json();
      if (Array.isArray(data)) return { plugins: data, includes: [] };
      if (data && Array.isArray(data.plugins)) return { plugins: data.plugins, includes: data.includes || [] };
      lastErr = new Error(`${u} 不是有效的注册表 JSON`);
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`拉取注册表失败: ${url}`);
}

/** 一个注册表分组的聚合结果:用户添加的每一个启用注册表对应一个分组。
 *  - `pluginUrls`:本注册表自身 + 其 `includes` 展开后的全部 plugin.json 地址(组内去重)。
 *  - 跨注册表不去重:同一插件若多个注册表都有,在各组分别出现,由前端按注册表分组展示、用户手动选装。
 *  - `error` 非空表示该注册表(顶层 URL)拉取失败,前端据此显式提示"加载失败",而不是静默消失。 */
export interface RegistryGroup {
  registryUrl: string;
  pluginUrls: string[];
  error?: string;
}

/** 按注册表分组聚合插件引用。
 *
 *  每个启用的注册表独立成组——组内去重、跨组不去重(满足"同一插件可来自多个注册表、
 *  各组独立显示"的需求);且把拉取失败(网络不可达 / 404 / 超时等)的注册表也保留下来
 *  (带 `error`),让前端能显式提示,而不是像以前那样整组静默跳过。 */
async function collectGroupsRaw(): Promise<RegistryGroup[]> {
  const regRows = listRegistries().filter((r) => r.enabled);
  // 注册表之间互不依赖 → 并行;组内 includes 是 BFS,保持串行。
  return Promise.all(
    regRows.map(async (reg): Promise<RegistryGroup> => {
      const registryUrl = reg.url;
      const seenInGroup = new Set<string>();
      const pluginUrls: string[] = [];
      const seenUrls = new Set<string>(); // 防 includes 成环
      let error: string | undefined;
      const queue = [reg.url];
      while (queue.length) {
        const url = queue.shift()!;
        if (seenUrls.has(url)) continue;
        seenUrls.add(url);
        try {
          const { plugins, includes } = await fetchOneRegistry(url);
          for (const p of plugins) {
            if (seenInGroup.has(p)) continue;
            seenInGroup.add(p);
            pluginUrls.push(p);
          }
          for (const inc of includes) {
            if (!seenUrls.has(inc)) queue.push(inc);
          }
        } catch (e: any) {
          // 顶层注册表 URL 拉取失败 → 整组失败;includes 失败仅跳过该分支。
          if (url === reg.url) error = e?.message || String(e);
        }
      }
      return { registryUrl, pluginUrls, error };
    }),
  );
}

/** 并发限流映射(保持结果顺序)。 */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

// ==================== 市场结果缓存(SWR + single-flight) ====================
//
// 打开插件市场此前每次都要把注册表 + 全部 plugin.json 重拉一遍(6~15 s),而这份
// 数据只随插件仓库发版变化。这里做进程内 SWR 缓存:
//   - 10 分钟内命中缓存 → 立即返回,不发任何网络请求;
//   - 过期 → **先返回旧值**(打开页面仍然秒开),后台刷新一次;
//   - 并发请求合流(开展开两次 tab 也只打一轮上游);
//   - 刷新整体失败时保留旧缓存,不再让整页 502。
// 添加/删除注册表会清空缓存,因此运维操作仍然即时生效。

const MARKET_TTL_MS = 10 * 60 * 1000;

interface MarketplaceBundle {
  key: string;
  groups: RegistryGroup[];
  entries: RegistryEntry[];
  at: number;
}

let marketCache: MarketplaceBundle | null = null;
let marketFlight: { key: string; promise: Promise<MarketplaceBundle> } | null = null;

/** 清空市场缓存(添加/删除注册表、单测共用)。 */
export function clearMarketplaceCache(): void {
  marketCache = null;
  marketFlight = null;
}

/** 缓存快照(路由透出给前端展示"数据时间/是否过期")。 */
export function marketplaceCacheState(): { cachedAt: number | null; stale: boolean } {
  if (!marketCache) return { cachedAt: null, stale: false };
  return { cachedAt: marketCache.at, stale: Date.now() - marketCache.at >= MARKET_TTL_MS };
}

/** 缓存键 = 当前启用的注册表 URL 集合。任何增删/启停都会换 key。 */
function registryKey(): string {
  return listRegistries()
    .filter((r) => r.enabled)
    .map((r) => r.url)
    .sort()
    .join("|");
}

/** 归一化 manifest.longRunning(方法名 → 预算毫秒):仅保留有限正数项;无有效项返回 undefined。 */
export function normalizeLongRunning(v: unknown): Record<string, number> | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out: Record<string, number> = {};
  let n = 0;
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (!k) continue;
    if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) continue;
    out[k] = val;
    n++;
  }
  return n > 0 ? out : undefined;
}

function toEntry(m: any, url: string, registryUrl: string): RegistryEntry {
  return {
    id: m.id,
    name: m.name,
    version: m.version,
    description: m.description,
    author: m.author,
    homepage: m.homepage,
    downloadUrl: m.downloadUrl || (m as any).url || url,
    sha256: normalizeSha256(m.sha256) || undefined,
    sourceUrl: url,
    registryUrl,
    minAppVersion: m.minAppVersion,
    type: m.type,
    capabilities: Array.isArray(m.capabilities) ? m.capabilities : undefined,
    platforms: Array.isArray(m.platforms) ? m.platforms : undefined,
    longRunning: normalizeLongRunning(m.longRunning),
    manifest: JSON.stringify(m),
  };
}

async function buildBundle(key: string): Promise<MarketplaceBundle> {
  const groups = await collectGroupsRaw();
  // 跨注册表按 sourceUrl 去重:gitee / github 两个入口指向同一批 plugin.json 时
  // 只拉一次,再分发到各自分组(分组语义不变,仍按注册表分开显示)。
  const urls = Array.from(new Set(groups.flatMap((g) => g.pluginUrls)));
  const prev = marketCache && marketCache.key === key ? marketCache : null;
  const byUrl = new Map<string, RegistryEntry[]>();

  await mapLimit(urls, MANIFEST_CONCURRENCY, async (url) => {
    try {
      const m: any = await fetchJson(url, MANIFEST_TIMEOUT_MS);
      if (validateManifest(m)) return;
      byUrl.set(url, [toEntry(m, url, "")]);
    } catch (e: any) {
      // 单条失败:沿用上一轮同来源的条目(标 stale),避免"刷新一次插件就少一个"。
      const carried = (prev?.entries || [])
        .filter((x) => x.sourceUrl === url)
        .map((x) => ({ ...x, stale: true }));
      if (carried.length) byUrl.set(url, carried);
      log.warn(`[REGISTRY] 无法读取插件清单 ${url}: ${e?.message || e}`);
    }
  });

  const entries: RegistryEntry[] = [];
  const seen = new Set<string>();
  for (const g of groups) {
    for (const url of g.pluginUrls) {
      for (const base of byUrl.get(url) || []) {
        // key 含 registryUrl:同一插件来自不同注册表时各自保留为独立条目,
        // 前端按 registryUrl 分组即可分别展示、独立安装。
        const k = `${base.id}::${url}::${g.registryUrl}`;
        if (seen.has(k)) continue;
        seen.add(k);
        entries.push({ ...base, registryUrl: g.registryUrl });
      }
    }
  }
  return { key, groups, entries, at: Date.now() };
}

/** 取市场结果(缓存 / SWR / single-flight 的统一入口)。 */
export async function loadMarketplaceBundle(opts: { force?: boolean } = {}): Promise<MarketplaceBundle> {
  const key = registryKey();
  if (!opts.force && marketCache && marketCache.key === key && Date.now() - marketCache.at < MARKET_TTL_MS) {
    return marketCache;
  }
  if (marketFlight && marketFlight.key === key) return marketFlight.promise;

  const hasStale = !!marketCache && marketCache.key === key;
  const promise = buildBundle(key)
    .then((b) => {
      marketCache = b;
      return b;
    })
    .catch((e: any) => {
      if (hasStale) {
        log.warn(`[REGISTRY] 市场刷新失败,继续使用旧缓存: ${e?.message || e}`);
        return marketCache!;
      }
      throw e;
    })
    .finally(() => {
      if (marketFlight?.promise === promise) marketFlight = null;
    });
  marketFlight = { key, promise };
  // SWR:有旧缓存时先回旧值,后台刷新(force 时等真实结果)。
  if (hasStale && !opts.force) return marketCache!;
  return promise;
}

export async function collectRegistryGroups(opts: { force?: boolean } = {}): Promise<RegistryGroup[]> {
  return (await loadMarketplaceBundle(opts)).groups;
}

/** Build the marketplace listing.
 *
 *  同一插件的不同来源(不同注册表 / 不同 plugin.json 地址)不按 id 合并——每个
 *  来源保留为独立条目并带 sourceUrl + registryUrl,前端按注册表分组展示、用户
 *  手动选择安装哪个源头;同一 (id, sourceUrl) 组合去重(注册表递归 includes
 *  可能重复列出同一地址)。 */
export async function listMarketplace(opts: { force?: boolean } = {}): Promise<RegistryEntry[]> {
  return (await loadMarketplaceBundle(opts)).entries;
}

/** 安装/升级外置插件后同步 DB 行：已存在（升级）则刷新 manifest/version/
 *  description（保留用户 enabled/config）。修复"升级提示成功但插件页版本不变"。
 *  注意：**不改 name 列**——plugins.name 语义 = 插件 id（seed 播种时
 *  name=manifest.id），getPluginConfig/getSourcePluginConfig 等均按 name=id 查询，
 *  误改会导致升级后插件配置/启用状态全部失效。Exported for unit testing. */
export function syncPluginRowAfterInstall(manifest: PluginManifest): void {
  const existing = db.select().from(plugins).where(eq(plugins.name, manifest.id)).get() as any;
  if (!existing) return;
  db.update(plugins)
    .set({
      manifest: JSON.stringify(manifest),
      version: manifest.version,
      description: manifest.description || existing.description,
      updatedAt: new Date().toISOString(),
    })
    .where(eq(plugins.name, manifest.id))
    .run();
}

/** 归一化 sha256 字符串(去掉 `sha256:` 前缀/空白、转小写);格式非法返回 null。 */
export function normalizeSha256(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase().replace(/^sha256:?/, "");
  return /^[0-9a-f]{64}$/.test(s) ? s : null;
}

/** 计算 Buffer 的 sha256 十六进制摘要(安装校验用)。 */
export function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/** 插件包下载/解包上限:防止异常/恶意压缩包耗尽内存或磁盘(正常插件 < 2MB)。 */
export const MAX_PLUGIN_ARCHIVE_BYTES = 50 * 1024 * 1024;

/** 读取响应体并强制大小上限(优先流式累计,避免 arrayBuffer 先把超大包读进内存)。 */
export async function readBodyLimited(res: any, maxBytes = MAX_PLUGIN_ARCHIVE_BYTES): Promise<Buffer> {
  const cl = Number(res?.headers?.get?.("content-length") ?? 0);
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw new Error(`插件包过大(${cl} 字节 > 上限 ${maxBytes} 字节)`);
  }
  const reader = res?.body && typeof res.body.getReader === "function" ? res.body.getReader() : null;
  if (reader) {
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const b = Buffer.from(value);
        total += b.length;
        if (total > maxBytes) {
          try { await reader.cancel?.(); } catch { /* ignore */ }
          throw new Error(`插件包过大(> 上限 ${maxBytes} 字节)`);
        }
        chunks.push(b);
      }
    } finally {
      try { reader.releaseLock?.(); } catch { /* ignore */ }
    }
    return Buffer.concat(chunks, total);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error(`插件包过大(${buf.length} 字节 > 上限 ${maxBytes} 字节)`);
  return buf;
}

/** 校验 tar 成员名:拒绝绝对路径与 `..` 路径穿越。返回错误信息或 null。 */
export function validateTarEntries(listing: string): string | null {
  const names = String(listing || "").split(/\r?\n/).filter((l) => l.length > 0);
  if (names.length === 0) return "插件包为空";
  for (const name of names) {
    if (name.includes("\0")) return "插件包含非法文件名(NUL)";
    if (name.startsWith("/") || name.startsWith("\\") || /^[a-zA-Z]:[\\/]/.test(name)) {
      return `插件包含绝对路径成员: ${name}`;
    }
    const segs = name.split(/[\\/]/);
    if (segs.some((s) => s === "..")) return `插件包含路径穿越成员: ${name}`;
  }
  return null;
}

/** 递归检查解包产物:拒绝符号链接/硬链接/特殊文件，并限制总大小。 */
export function assertSafeExtractedTree(root: string, maxBytes = MAX_PLUGIN_ARCHIVE_BYTES): void {
  let total = 0;
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) throw new Error(`插件包不允许包含符号链接: ${entry.name}`);
      if (st.isDirectory()) { walk(p); continue; }
      if (!st.isFile()) throw new Error(`插件包包含不支持的文件类型: ${entry.name}`);
      if (st.nlink > 1) throw new Error(`插件包不允许包含硬链接: ${entry.name}`);
      total += st.size;
      if (total > maxBytes) throw new Error(`插件包解压后过大(> 上限 ${maxBytes} 字节)`);
    }
  };
  walk(root);
}

/** 列出 tar 归档成员名。Linux 上优先给 GNU tar 传 `--quoting-style=literal`(避免特殊文件名被转义)；
 *  BusyBox tar / BSD tar 不认识该 GNU 专有参数(如 Alpine 容器会报 unrecognized option) → 去掉参数重试一次。
 *  其它错误(包损坏等)不吞，原样抛出。 */
export async function listTarEntries(archivePath: string): Promise<string> {
  const baseArgs = ["-tf", archivePath];
  if (process.platform === "win32") baseArgs.unshift("--force-local");
  const run = async (args: string[]): Promise<string> => {
    const r = await execFileAsync("tar", args, { windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
    return String((r as any).stdout || "");
  };
  if (process.platform !== "linux") return run(baseArgs);
  try {
    return await run([...baseArgs, "--quoting-style=literal"]);
  } catch (e: any) {
    const msg = String(e?.stderr || e?.message || e);
    // 注意只认「选项不支持」类 stderr；e.message 会带命令行本身(--quoting-style=literal),不能用来判断。
    if (!/unrecognized option|invalid option|illegal option|unknown option|unsupported option|not supported/i.test(msg)) throw e;
    return run(baseArgs);
  }
}

/** Download + extract a plugin archive into data/plugins/<id>/ and (re)discover
 *  it. Uses the OS `tar` (handles both .zip and .tgz on modern systems).
 *  expectedSha256 可选:传了就必须与下载包实际摘要一致(不一致拒绝安装);
 *  未传则不校验(条目带 sha256 才校验、不带不拦)。 */
export async function installPlugin(
  downloadUrl: string,
  opts: { expectedSha256?: string | null } = {},
): Promise<{ id: string; name: string; sha256: string; sha256Verified: boolean }> {
  // 声明了 sha256 却格式非法 → 直接拒绝(不静默降级为不校验)。
  let expected: string | null = null;
  if (opts.expectedSha256 !== undefined && opts.expectedSha256 !== null && opts.expectedSha256 !== "") {
    expected = normalizeSha256(opts.expectedSha256);
    if (!expected) throw new Error(`插件 sha256 格式非法(需 64 位十六进制): ${String(opts.expectedSha256).slice(0, 80)}`);
  }
  const tmp = path.join(getDataDir(), "plugins", `.install-${Date.now().toString(36)}`);
  const archive = path.join(tmp, "plugin.archive");
  fs.mkdirSync(tmp, { recursive: true });
  try {
    // 直连下载(无镜像回退),失败抛错由上层转成可读错误。
    const res = await fetchWithTimeout(downloadUrl, 25000);
    const buf = await readBodyLimited(res);
    const actualSha = sha256Hex(buf);
    if (expected && expected !== actualSha) {
      throw new Error(`插件包 sha256 校验失败:期望 ${expected},实际 ${actualSha}(下载包可能被篡改或损坏,已拒绝安装)`);
    }
    fs.writeFileSync(archive, buf);

    // Extract into a staging dir, then read the manifest to learn the id.
    const stage = path.join(tmp, "stage");
    fs.mkdirSync(stage, { recursive: true });
    const archivePath = toTarPath(archive);
    let listing = "";
    try {
      listing = await listTarEntries(archivePath);
    } catch (e: any) {
      throw new Error(`插件包无法读取(tar 列表失败): ${e?.message || e}`);
    }
    const entryErr = validateTarEntries(listing);
    if (entryErr) throw new Error(entryErr);
    // BSD `tar` (the one Windows bundles) treats a `C:\...` path as a remote
    // host (`Cannot connect to C:`). `--force-local` disables that interpretation
    // so extraction works on Windows dev machines as well as Linux containers.
    const tarArgs = ["-xf", archivePath, "-C", toTarPath(stage)];
    if (process.platform === "win32") tarArgs.unshift("--force-local");
    await execFileAsync("tar", tarArgs, { windowsHide: true });
    assertSafeExtractedTree(stage);

    const manifestPath = findFile(stage, "plugin.json") || findFile(stage, "manifest.json");
    if (!manifestPath) throw new Error("插件包缺少 manifest (plugin.json)");
    const manifest: PluginManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const reason = validateManifest(manifest);
    if (reason) throw new Error(`插件清单无效: ${reason}`);

    const dest = path.join(getDataDir(), "plugins", manifest.id);
    // The archive may nest everything under a single top folder.
    const src = findTopDir(stage) || stage;
    // 原子替换:旧目录先挪到暂存区备份，新目录就位后 finally 统一清理备份；
    // 替换失败恢复旧目录，避免 rm 后中途失败留下半成品并丢旧版本。
    const backup = path.join(tmp, "previous");
    const hadOld = fs.existsSync(dest);
    if (hadOld) fs.renameSync(dest, backup);
    try {
      fs.renameSync(src, dest);
    } catch (e) {
      if (hadOld && !fs.existsSync(dest)) {
        try { fs.renameSync(backup, dest); } catch { /* ignore restore failure, 原错误优先 */ }
      }
      throw e;
    }

    // Register + seed immediately (no restart needed).
    // 升级（同 id 重装）必须 reload：dispose 旧沙箱、覆盖注册，并同步 DB 行版本，
    // 否则内存/DB 都停留在旧版本（此前"升级成功但插件页仍显示旧版本"的根因）。
    syncPluginRowAfterInstall(manifest);
    await discoverExternalPlugins(APP_VERSION, undefined, { reload: true, lazy: true });
    return { id: manifest.id, name: manifest.name, sha256: actualSha, sha256Verified: !!expected };
  } catch (e) {
    // 把真实失败原因打进服务端日志(响应体只有 error message,容器日志此前看不到原因)。
    log.error(`安装失败(downloadUrl=${downloadUrl})`, { err: e });
    throw e;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function findFile(root: string, name: string): string | null {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const p = path.join(root, entry.name);
    if (entry.isDirectory()) {
      const found = findFile(p, name);
      if (found) return found;
    } else if (entry.name === name) {
      return p;
    }
  }
  return null;
}

/** If the extracted tree has exactly one top-level directory AND no other
 *  top-level files, treat it as a wrapper dir and unwrap one level.
 *
 *  Bugfix: a plugin tarball whose root has real files (plugin.json/index.js)
 *  plus a single data dir (e.g. `files/` for lx-source sources) used to be
 *  mis-detected as "one top dir" — the installer then copied only `files/`
 *  into dest and dropped the plugin body, leaving a broken install with
 *  "缺少 index.js". Only unwrap when there are NO sibling top-level files. */
function findTopDir(root: string): string | null {
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const dirs = entries.filter((e) => e.isDirectory());
  const files = entries.filter((e) => !e.isDirectory());
  return dirs.length === 1 && files.length === 0 ? path.join(root, dirs[0].name) : null;
}

/** Exported for unit testing the extraction traversal (no network / tar). */
export { findFile, findTopDir };
