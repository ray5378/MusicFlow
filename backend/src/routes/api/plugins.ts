// 自动生成 —— 由 index.ts 物理拆分而来（plugins 域，14 条路由）。零逻辑改动。
import type { Hono } from "hono";
import { forgetExternalPlugin } from "../../plugins/discovery.js";
import {
  BusinessErrorCode,
  MAX_PROBE_BATCH,
  addRegistry,
  adminMiddleware,
  apiError,
  apiErrorStatus,
  collectRegistryGroups,
  db,
  discoverRenderers,
  ensurePlayableStream,
  eq,
  fs,
  getCachedPlayability,
  getDataDir,
  getEnabledByCapability,
  getPluginJobState,
  getPluginManifest,
  getRendererPlugins,
  getScrobblerPlugins,
  homePositionConflictForSave,
  installPlugin,
  isBatchCapable,
  isBuiltinRow,
  listMarketplace,
  listRegistries,
  marketplaceCacheState,
  log,
  path,
  pingAllHealth,
  pluginSandboxes,
  plugins,
  registerBatchWorker,
  removeRegistry,
  unregisterBatchWorker,
  unregisterPlugin,
  uuidv4,
} from "./shared.js";
import { isQrActionMethod, withImageDataUrl } from "../../plugins/qrAction.js";
import { getPluginImpl } from "../../plugins/registry.js";
import { getSandboxLogs, getPluginMetrics } from "../../plugins/sandbox.js";
import { listTaskRuns } from "../../services/plugin/taskStore.js";
// MA id 常量取 MA 配置层(非插件实现),避免核心直 import renderers/ 违反 check-core 规则B。
import { MA_RENDERER_ID } from "../../services/ma/configStore.js";
import { clearPluginNotices } from "../../plugins/notices.js";
import { smartShuffleAdmin } from "../../services/pluginAccess.js";
import { pruneUndeclaredPluginPlaylists } from "../../services/smartShuffle/userPlaylists.js";
import { pruneOrphanSnapshots } from "../../services/smartShuffle/snapshots.js";
import { toLogicalPlaylistId } from "../../services/smartShuffle/identity.js";
// 2026-12-29 配置钩子收敛:插件专属配置预处理/保存后副作用(智能随机/内容判官)统一登记在
// plugins/configHooks.ts,路由不再出现具体插件 id 的 if 分支。
import {
  isSmartShuffleRow,
  isContentJudgeRow,
  retentionDecreaseReject,
  sanitizeContentJudgeConfig,
  clearPlaybackCachesForContentJudge,
  runConfigPrepareHooks,
  runConfigAfterSaveHooks,
  type PluginConfigSaveContext,
} from "../../plugins/configHooks.js";
import { readFetchConfigOverride, saveFetchConfigOverride } from "../../services/fetch/configStore.js";
import { isValidTrustedHostEntry, isBlockedIp } from "../../utils/ssrf.js";
import net from "node:net";
import { createLogger } from "../../utils/logger.js";

/** 需要自动放行 baseUrl 主机端口的插件类型：source / recommender 的自建媒体服务
 *  （如 go-music-dl 及其榜单插件）返回的音频/封面直链会进入下载器并受 SSRF 守卫拦截。
 *  只按 manifest 声明的类型与配置字段判定，不写死任何具体插件 id（check-core 规则 A）。 */
const BASE_URL_TRUSTED_PLUGIN_TYPES = new Set(["source", "recommender"]);

/** 从插件配置的 baseUrl 解析「主机 + 可信内网主机条目（IP:端口）」；
 *  仅接受 IP 字面量（域名不写入），URL 会省略默认端口，显式补齐 80/443。 */
function parseBaseUrlHostPort(raw: unknown): { host: string; entry: string } | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const host = u.hostname.replace(/^\[/, "").replace(/\]$/, "");
    if (!host || !net.isIP(host)) return null;
    const port = u.port || (u.protocol === "https:" ? "443" : "80");
    const entry = host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
    return isValidTrustedHostEntry(entry) ? { host, entry } : null;
  } catch {
    return null;
  }
}

/** 插件 manifest 取最新值：优先注册表内存（升级后最新），无注册时回退 DB 快照。 */
function resolvePluginManifest(p: { id?: string | null; name?: string | null; manifest?: unknown }): any {
  const live = (p.name ? getPluginManifest(p.name) : undefined) ?? (p.id ? getPluginManifest(p.id) : undefined);
  if (live) return live;
  try {
    const m = typeof p.manifest === "string" && p.manifest ? JSON.parse(p.manifest) : {};
    return m && typeof m === "object" ? m : {};
  } catch {
    return {};
  }
}

/** 插件保存 baseUrl 后自动把对应「IP:端口」追加到 fetch.config.ssrfTrustedHosts
 *  （去重追加、保留原有条目与其它下载设置；仅内网/回环/保留 IP 字面量写入——
 *  公网 IP 本来就被 SSRF 守卫放行，域名不写入，无需扩大信任面）。 */
function appendTrustedHostFromBaseUrl(baseUrl: unknown): void {
  const parsed = parseBaseUrlHostPort(baseUrl);
  if (!parsed) return;
  // 公网 IP 字面量（isBlockedIp=false）无需写入。
  if (!isBlockedIp(parsed.host)) return;
  const override = readFetchConfigOverride();
  const existing = Array.isArray(override.ssrfTrustedHosts) ? override.ssrfTrustedHosts : [];
  if (existing.includes(parsed.entry)) return;
  // 覆盖项整体替换语义：必须带上原 override 其余字段，避免清空别的下载设置。
  saveFetchConfigOverride({ ...override, ssrfTrustedHosts: [...existing, parsed.entry] });
}

/** Derive a fresh default config from a plugin manifest's configSchema.
 *  Generic "restore defaults" for any plugin: only fields that declare a
 *  `default` are emitted; `baseUrl` is always present for source plugins'
 *  compat (mirrors builtins.defaultConfigFor). Used by reset-config. */
function configDefaultsFromManifest(manifest: any): Record<string, any> {
  const cfg: Record<string, any> = {};
  const schema = manifest && Array.isArray(manifest.configSchema) ? manifest.configSchema : [];
  for (const f of schema) {
    if (!f || typeof f.key !== "string") continue;
    if (f.default !== undefined) {
      cfg[f.key] = Array.isArray(f.default)
        ? f.default.slice()
        : (f.default && typeof f.default === "object")
          ? JSON.parse(JSON.stringify(f.default))
          : f.default;
    }
  }
  if (!("baseUrl" in cfg)) cfg.baseUrl = "";
  return cfg;
}

export function registerPlugins(app: Hono): void {
app.get("/v1/plugins", adminMiddleware, (c) => {
  const rows = db.select().from(plugins).all() as any[];
  // MA 渲染后端是最重要的内置插件,管理页「内置插件」分组按返回顺序展示,
  // 故置顶(其余保持 DB 原顺序)。DB 无排序字段,在此统一保证新装/升级/老库一致。
  // 用稳定排序:仅比较是否 MA,相同返回 0,引擎保序其余行。
  rows.sort((a, b) => {
    if (a.name === MA_RENDERER_ID) return -1;
    if (b.name === MA_RENDERER_ID) return 1;
    return 0;
  });
  return c.json(rows.map((r) => {
    const builtin = isBuiltinRow(r);
    // manifest/version 以注册表内存为准:DB 可能是升级前的旧快照(缺新增配置项
    // 或版本停留旧值),这里统一覆盖返回;已卸载/不再注册的插件行回退 DB 数据。
    let manifest = r.manifest;
    let version = r.version;
    const m = getPluginManifest(r.name);
    if (m) {
      manifest = JSON.stringify(m);
      version = m.version;
    }
    return { ...r, manifest, version, builtin };
  }));
});

app.post("/v1/plugins", adminMiddleware, async (c) => { const body = await c.req.json(); const id = uuidv4(); db.insert(plugins).values({ id, name: body.name, version: body.version || "", description: body.description || "", manifest: JSON.stringify(body.manifest || {}), enabled: body.enabled ? 1 : 0, config: JSON.stringify(body.config || {}) }).run(); return c.json({ id }); });

app.put("/v1/plugins/:id", adminMiddleware, async (c) => {
  const p = db.select().from(plugins).where(eq(plugins.id, c.req.param("id")!)).get();
  if (!p) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.plugin.notFound"), 404);
  const body = await c.req.json().catch(() => ({}));
  // sourcePlaylists 保存归一:插件托管歌单(物理副本/逻辑 id)一律归一为逻辑 id,
  // 运行时再按 actor 解析到本人副本(阶段 3 / line 465)。
  if (body && body.config && typeof body.config === "object" && Array.isArray(body.config.sourcePlaylists)) {
    body.config = {
      ...body.config,
      sourcePlaylists: body.config.sourcePlaylists
        .filter((x: any) => typeof x === "string" && x.trim().length > 0)
        .map((x: string) => toLogicalPlaylistId(x.trim())),
    };
  }
  // MA 音乐源地址变更检测：保存后通知建源模块删旧源重建（其余插件无副作用）。
  let previousMaCfg: Record<string, unknown> = {};
  try { previousMaCfg = p.config ? JSON.parse(p.config) : {}; } catch { /* ignore */ }
  const builtin = isBuiltinRow(p);
  // 内置插件永久启用(2026-12-29):显式传 enabled=false/0 试图关闭一律 400 拒绝,
  // 不静默吞掉;不传或传 true 时正常保存配置并保持 enabled=1。
  if (builtin && body.enabled !== undefined && !body.enabled) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.common.builtinPluginAlwaysEnabled"), 400);
  }
  // 首页位次冲突预检:推荐插件保存 showOnHome/homePosition 时,与其它「显示在首页」
  // 的插件位次重复则拒绝保存(自己占自己位次不算冲突)。
  if (body.config !== undefined) {
    const conflict = homePositionConflictForSave(p.id, body.config);
    if (conflict) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, conflict), apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  }
  // 插件专属配置保存预处理(由 plugins/configHooks.ts 按插件登记,路由不写死插件 id):
  //  - 智能随机:校验 defaultDays≥1、清理遗留 playlistOverrides;调小保留期未带 confirm → 409;
  //  - 内容判官:保存时清理已删除的 enabled/allowTaglessDownload/baseUrl 旧字段。
  let nextConfig: any = body.config;
  const hookCtx: PluginConfigSaveContext = {
    row: p,
    manifest: resolvePluginManifest(p),
    prevConfig: previousMaCfg,
    body: body ?? {},
    nextConfig,
  };
  const hookReject = runConfigPrepareHooks(hookCtx);
  if (hookReject) return c.json(hookReject.body, hookReject.status as any);
  nextConfig = hookCtx.nextConfig;
  // 内置插件永久启用(2026-12-29):保存配置等 PUT 一律保持 enabled=1;外置插件
  // 按传入 enabled 更新,不传则保留原启停状态。
  db.update(plugins).set({
    config: nextConfig !== undefined ? JSON.stringify(nextConfig) : p.config,
    enabled: builtin ? 1 : (body.enabled !== undefined ? (body.enabled ? 1 : 0) : p.enabled),
    description: typeof body.description === "string" ? body.description : p.description,
    version: typeof body.version === "string" ? body.version : p.version,
    name: typeof body.name === "string" ? body.name : p.name,
    updatedAt: new Date().toISOString(),
  }).where(eq(plugins.id, p.id)).run();
  // 自建信源/推荐类插件（manifest.type = source | recommender）保存地址后，自动把对应
  // 「主机:端口」加入可信内网主机（去重追加，不删旧条目；不写死具体插件 id）。
  if (
    body.config !== undefined &&
    BASE_URL_TRUSTED_PLUGIN_TYPES.has(String(resolvePluginManifest(p)?.type || ""))
  ) {
    appendTrustedHostFromBaseUrl((nextConfig as Record<string, unknown> | undefined)?.baseUrl);
  }
  // 保存后副作用(钩子登记在 plugins/configHooks.ts):
  //  - 智能随机:按新保留期立即清理播放历史;
  //  - 内容判官:清空播放侧缓存,避免旧的正/负缓存让开关不生效。
  await runConfigAfterSaveHooks({ ...hookCtx, nextConfig });
  // 并行开关实时联动:该插件参与批量任务队列 && 「允许并行执行」切换
  // → 同步批量并发上限(register/unregisterBatchWorker 幂等,无需重启,重复保存不重复计)。
  // 内置与外置、声明与否 longRunning 一律按批量能力(isBatchCapable)纳入。
  if (body.config !== undefined && isBatchCapable(getPluginManifest(p.name))) {
    let oldCfg: any = {};
    try { oldCfg = p.config ? JSON.parse(p.config) : {}; } catch { /* keep {} */ }
    const oldOn = oldCfg?.batchParallel === true;
    const newOn = body.config?.batchParallel === true;
    if (!oldOn && newOn) registerBatchWorker(p.id);
    else if (oldOn && !newOn) unregisterBatchWorker(p.id);
  }
  // MA 渲染后端热重连:保存地址/Token 等配置后立即按新配置重连,无需重启容器。
  // 校验即连接:已配置 MA 时连不上则回滚到保存前的配置并把错误返回页面。
  if (body.config !== undefined && (p.id === MA_RENDERER_ID || p.name === MA_RENDERER_ID)) {
    const previous = p.config;
    const { refreshMaConfig } = await import("../../services/ma/configStore.js");
    const { reloadMaRuntime } = await import("../../services/ma/lifecycle.js");
    let cancelMaRebuild: (() => void) | null = null;
    if (String(previousMaCfg.mfSourceUrl ?? "") !== String(body.config?.mfSourceUrl ?? "")) {
      const ensureMod = await import("../../services/ma/ensureProvider.js");
      ensureMod.requestMaProviderRebuild();
      cancelMaRebuild = ensureMod.cancelMaProviderRebuild;
    }
    try {
      refreshMaConfig();
      await reloadMaRuntime();
    } catch (e: any) {
      cancelMaRebuild?.();
      // 回滚配置并尽力恢复上一套可用的运行时。
      db.update(plugins)
        .set({ config: previous, updatedAt: new Date().toISOString() })
        .where(eq(plugins.id, p.id))
        .run();
      refreshMaConfig();
      try { await reloadMaRuntime(); } catch { /* 旧配置也连不上时保持停止,等下次保存 */ }
      const msg = `MA 连接失败，已回滚到上次配置：${e?.message || String(e)}`;
      log.warn(`[PLUGIN] ${msg}`);
      return c.json(
        apiError(BusinessErrorCode.UPSTREAM_ERROR, msg),
        apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR),
      );
    }
  }
  return c.json({ success: true });
});

// PUT /v1/plugins/:id/reset-config — 通用「恢复默认配置」。
// 从该插件 DB manifest 的 configSchema.default 重建 config 写回,让升级后新版
// 内置默认值(如 lx-source 的内置音源列表)即时生效——升级只同步 manifest/version,
// 不覆盖用户 config(见 syncPluginRowAfterInstall),旧实例因此一直停在旧默认。
// 权限:adminMiddleware;无 configSchema 的插件返回 400;不改动 enabled/version。
app.put("/v1/plugins/:id/reset-config", adminMiddleware, async (c) => {
  const p = db.select().from(plugins).where(eq(plugins.id, c.req.param("id")!)).get();
  if (!p) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.plugin.notFound"), 404);
  const body = await c.req.json().catch(() => ({} as any));
  let manifest: any = {};
  try { manifest = p.manifest ? JSON.parse(p.manifest) : {}; } catch { /* keep {} */ }
  const contentJudge = isContentJudgeRow(p);
  if (contentJudge) {
    // 旧 DB manifest 可能还带已删除字段；内容判官重置时以注册表最新 manifest 为准。
    const live = getPluginManifest(p.name);
    if (live) manifest = live;
  }
  const schema = Array.isArray(manifest.configSchema) ? manifest.configSchema : [];
  if (schema.length === 0) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "No resettable config for this plugin"), 400);
  }
  // 智能随机:恢复默认全局窗口 defaultDays=7。
  const fresh = isSmartShuffleRow(p)
    ? smartShuffleAdmin.resetConfig(p.config)
    : contentJudge
      ? sanitizeContentJudgeConfig(configDefaultsFromManifest(manifest))
      : configDefaultsFromManifest(manifest);
  if (isSmartShuffleRow(p)) {
    const currentRetention = smartShuffleAdmin.getRetentionDays();
    const nextRetention = Number(fresh?.defaultDays);
    // 恢复默认(7 天)若小于当前保留期同样会立即清理更早历史 → 未确认返回 409。
    if (Number.isFinite(nextRetention) && nextRetention < currentRetention && body?.confirm !== true) {
      const rej = retentionDecreaseReject(currentRetention, nextRetention);
      return c.json(rej.body, rej.status as any);
    }
  }
  db.update(plugins)
    .set({ config: JSON.stringify(fresh), updatedAt: new Date().toISOString() })
    .where(eq(plugins.id, p.id))
    .run();
  if (isSmartShuffleRow(p)) {
    smartShuffleAdmin.recomputeRetentionAndCleanup();
  }
  if (contentJudge) {
    await clearPlaybackCachesForContentJudge();
  }
  // 2026-12-30:恢复默认配置后同样执行「保存后钩子」,与 PUT 保存配置链路一致
  // (如 HAOS 开关恢复默认关闭时立刻断开已有 HA 会话/WS,不靠路由里再加特判)。
  let prevResetCfg: any = {};
  try { prevResetCfg = p.config ? JSON.parse(p.config) : {}; } catch { /* keep {} */ }
  await runConfigAfterSaveHooks({
    row: p,
    manifest,
    prevConfig: prevResetCfg,
    body: { config: fresh },
    nextConfig: fresh,
  });
  return c.json({ success: true, config: fresh });
});

app.put("/v1/plugins/:id/toggle", adminMiddleware, (c) => {
  const p = db.select().from(plugins).where(eq(plugins.id, c.req.param("id")!)).get();
  if (!p) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.plugin.notFound"), 404);
  // 内置插件永久启用(2026-12-29 用户裁决):无插件级开关,toggle 一律 400 拒绝,
  // 不改 DB、不联动任何服务启停。启停开关只保留给外置插件。
  if (isBuiltinRow(p)) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.common.builtinPluginAlwaysEnabled"), 400);
  }
  // 启用外置插件时若其已配置首页显示位次,与其它插件位次冲突则拒绝启用。
  if (!p.enabled) {
    let cfg: any = {};
    try { cfg = p.config ? JSON.parse(p.config) : {}; } catch {}
    const conflict = homePositionConflictForSave(p.id, cfg);
    if (conflict) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, conflict), apiErrorStatus(BusinessErrorCode.INVALID_PARAM));
  }
  const nextEnabled = p.enabled ? 0 : 1;
  db.update(plugins).set({ enabled: nextEnabled }).where(eq(plugins.id, p.id)).run();
  return c.json({ success: true });
});
// 删除插件(仅外置插件;内置核心插件不可删除)。删除目录 + 释放沙箱 + 反注册 + 删 DB 行。

app.delete("/v1/plugins/:id", adminMiddleware, (c) => {
  const id = c.req.param("id")!;
  const p = db.select().from(plugins).where(eq(plugins.id, id)).get() as any;
  if (!p) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.plugin.notFound"), 404);
  if (isBuiltinRow(p)) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.common.builtinPluginProtected"), 400);
  const sandbox = pluginSandboxes.get(p.id) || pluginSandboxes.get(p.name);
  if (sandbox) {
    try { sandbox.dispose(); } catch { /* ignore */ }
    pluginSandboxes.delete(p.id);
    pluginSandboxes.delete(p.name);
  }
  unregisterPlugin(p.id);
  unregisterPlugin(p.name);
  // 懒加载登记表也要清:否则同 id 重装后 ensurePluginLoaded 会命中已删目录的旧记录。
  forgetExternalPlugin(p.id);
  const dir = path.join(getDataDir(), "plugins", p.id);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  db.delete(plugins).where(eq(plugins.id, p.id)).run();
  // 删除插件时清掉它遗留的提醒,避免同 id 重装后弹出一条与当前状态无关的旧提醒。
  clearPluginNotices(p.id);
  // 插件卸载 → 其声明的逻辑歌单失效:立即重算保留期清理历史(窗口为全局默认窗口,无逐歌单覆盖);
  // 同时清理声明失效的物理副本与孤儿快照(逻辑 delete/卸载/声明失效才清快照)。
  try {
    smartShuffleAdmin.onPluginDeclarationsChanged();
  } catch (e: any) {
    log.warn(`[PLUGIN] 卸载后重算保留期失败(忽略): ${String(e?.message || e)}`);
  }
  try {
    pruneUndeclaredPluginPlaylists();
    pruneOrphanSnapshots();
  } catch (e: any) {
    log.warn(`[PLUGIN] 卸载后清理失效副本/快照失败(忽略): ${String(e?.message || e)}`);
  }
  log.info(`[PLUGIN] 已删除插件 ${p.id} (${p.name || ""})`);
  return c.json({ success: true });
});

// Plugin health:主动 ping(实现了 health() 的插件自检,带缓存) + 被动观测记录 + none。
// — see plugins/health.ts.

app.get("/v1/plugins/health", adminMiddleware, async (c) => c.json({ health: await pingAllHealth() }));

// Renderer plugins (device-casting capability).

app.get("/v1/plugins/renderers", adminMiddleware, (c) => c.json({ renderers: getRendererPlugins() }));

app.get("/v1/plugins/renderers/devices", adminMiddleware, async (c) => {
  try { return c.json({ devices: await discoverRenderers() }); }
  catch (e: any) { return c.json(apiError(BusinessErrorCode.UPSTREAM_ERROR, e.message || "errors.discovery.deviceFailed"), apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR)); }
});

// Scrobbler plugins (playback reporting).

app.get("/v1/plugins/scrobblers", adminMiddleware, (c) => c.json({ scrobblers: getScrobblerPlugins() }));

// ==================== Plugin marketplace (distribution registry) ====================

app.get("/v1/plugins/registry", adminMiddleware, async (c) => {
  try {
    // force=1:用户主动点「刷新」时绕过 SWR 缓存,等真实网络结果。
    const force = c.req.query("force") === "1";
    const [sources, marketplace, groups] = await Promise.all([
      Promise.resolve(listRegistries()),
      listMarketplace({ force }),
      collectRegistryGroups({ force }),
    ]);
    // 注册表来源:把本次拉取的错误状态(enrich)回传给前端,让"加载失败"的注册表显式可见,
    // 而不是像以前那样整组静默消失。前端据此在市场分组里给出网络/可达性提示。
    const regError = new Map(groups.map((g) => [g.registryUrl, g.error]));
    const registries = sources.map((r) => ({ ...r, error: regError.get(r.url) || null }));
    // 市场 = 注册表插件(官方内置核心插件不在此列出,只在「已安装」tab 展示)。
    const installedRows = db.select().from(plugins).all() as any[];
    const stateById = new Map(installedRows.map((p) => [p.id, p]));
    const merged = marketplace.map((m) => {
      const row = stateById.get(m.id);
      return { ...m, installed: !!row, installedVersion: row?.version, enabled: row?.enabled ?? 0 };
    });
    // cachedAt/stale:前端据此提示"显示的是 N 分钟前的缓存"。
    return c.json({ registries, plugins: merged, ...marketplaceCacheState() });
  } catch (e: any) {
    return c.json(apiError(BusinessErrorCode.UPSTREAM_ERROR, e.message || "errors.plugin.registryFetchFailed"), apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR));
  }
});

app.post("/v1/plugins/registry", adminMiddleware, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (!body?.url) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.common.registryUrlRequired"), 400);
  try { return c.json({ id: addRegistry(body.url) }); }
  catch (e: any) { return c.json(apiError(BusinessErrorCode.INVALID_PARAM, e.message || "errors.plugin.addFailed"), apiErrorStatus(BusinessErrorCode.INVALID_PARAM)); }
});

app.delete("/v1/plugins/registry/:id", adminMiddleware, (c) => {
  removeRegistry(c.req.param("id")!);
  return c.json({ success: true });
});

app.post("/v1/plugins/registry/install", adminMiddleware, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (!body?.downloadUrl) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.common.downloadUrlRequired"), 400);
  try {
    // sha256 可选:市场条目(plugin.json)带 sha256 时前端透传,后端校验不一致拒绝安装;
    // 不带则不校验(仅绑定本地包的完整性校验,不设签名门槛)。
    const r = body.sha256
      ? await installPlugin(body.downloadUrl, { expectedSha256: body.sha256 })
      : await installPlugin(body.downloadUrl);
    return c.json({ success: true, ...r });
  } catch (e: any) {
    return c.json(apiError(BusinessErrorCode.UPSTREAM_ERROR, e.message || "errors.plugin.installFailed"), apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR));
  }
});

// ==================== Wish ====================
// ==================== Wish (paginated) ====================

app.get("/v1/plugins/:id/job", adminMiddleware, (c) => {
  const id = c.req.param("id");
  if (!id) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.plugin.idRequired"), 400);
  const state = getPluginJobState(id);
  if (!state) return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.plugin.noTask"), 404);
  return c.json({ success: true, pluginId: id, running: state.running, job: state });
});

// GET /v1/plugins/:id/task-runs —— 该插件历史任务运行记录(落库 plugin_task_runs,最新在前)
app.get("/v1/plugins/:id/task-runs", adminMiddleware, (c) => {
  const id = c.req.param("id")!;
  const limit = Number(c.req.query("limit") || 20);
  return c.json({ success: true, pluginId: id, runs: listTaskRuns(limit, { pluginId: id }) });
});

// GET /v1/plugins/:id/logs —— 沙箱日志环形缓冲(最近 200 条,内存;重启清零)
app.get("/v1/plugins/:id/logs", adminMiddleware, (c) => {
  const id = c.req.param("id")!;
  const limit = Number(c.req.query("limit") || 100);
  return c.json({ success: true, pluginId: id, logs: getSandboxLogs(id, limit) });
});

// GET /v1/plugins/:id/metrics —— 插件调用指标(调用/失败/耗时/OOM/超时)
app.get("/v1/plugins/:id/metrics", adminMiddleware, (c) => {
  const id = c.req.param("id")!;
  return c.json({ success: true, pluginId: id, metrics: getPluginMetrics(id) });
});

// POST /v1/plugins/:id/dry-run —— 单方法试运行(管理员调试):body { method, args?, timeoutMs? }
// 在已加载的插件门面上直接调用指定方法并返回结果/耗时/沙箱错误码(不落库、不走任务通道)。
// 仅管理员;method 必须存在于 impl;args 必须是数组;timeoutMs 钳制 1s~120s。
app.post("/v1/plugins/:id/dry-run", adminMiddleware, async (c) => {
  const id = c.req.param("id")!;
  const body = await c.req.json().catch(() => ({}));
  const method = typeof body?.method === "string" ? body.method : "";
  if (!method) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.plugin.badActionMethod", { method: "" }), 400);
  const impl = getPluginImpl(id);
  const fn = impl?.[method];
  if (typeof fn !== "function") {
    return c.json(apiError(BusinessErrorCode.NOT_FOUND, `插件 ${id} 未暴露方法 ${method}`), 404);
  }
  const args = Array.isArray(body?.args) ? body.args : [];
  const timeoutMs = Math.min(120000, Math.max(1000, Number(body?.timeoutMs) || 20000));
  const t0 = Date.now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => fn.apply(impl, args)),
      new Promise((_, rej) => {
        timer = setTimeout(() => {
          const err: any = new Error(`试运行超时(${timeoutMs}ms)`);
          err.sandboxCode = "SANDBOX_TIMEOUT";
          err.hint = "可调大 timeoutMs(上限 120000)或改用插件任务通道";
          rej(err);
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
    return c.json({ success: true, method, ms: Date.now() - t0, result });
  } catch (e: any) {
    log.warn(`[PLUGIN] ${id} dry-run ${method} 失败: ${e?.message || e}`);
    return c.json({
      success: false, method, ms: Date.now() - t0,
      error: String(e?.message || e), sandboxCode: e?.sandboxCode, hint: e?.hint,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
});

// ==================== 插件 action(扫码登录等交互) ====================
const actionLog = createLogger("PLUGIN-ACTION");

// GET /v1/plugins/:id/runtime —— 插件运行时信息(配置页只读键值块)
//
// 由 manifest.runtimeInfo=true 的插件声明；内容来自插件的可选方法 runtimeInfo()。
// 纯只读探测：不改任何配置、不下发设备命令(方法本身由插件保证无副作用)。
// 前端只看 manifest 字段决定是否调用/渲染，不写死插件 id(守卫规则1)。
//
// 语义：
//   - 插件未注册 / 未启用 → 404，前端不渲染面板(静默)；
//   - manifest 未声明 runtimeInfo → 400，便于发现误配置；
//   - 实现未提供 runtimeInfo() → 返回空 info(前端显示「暂无信息」)；
//   - 方法抛错 → 500 + 错误信息，前端显示「获取失败」(不白屏)。
app.get("/v1/plugins/:id/runtime", adminMiddleware, async (c) => {
  const id = c.req.param("id");
  if (!id) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.plugin.idRequired"), 400);
  const manifest = getPluginManifest(id);
  if (!manifest) {
    return c.json(apiError(BusinessErrorCode.NOT_FOUND, "errors.plugin.notFound"), 404);
  }
  if (!manifest.runtimeInfo) {
    return c.json(
      apiError(BusinessErrorCode.INVALID_PARAM, "errors.plugin.noRuntimeInfo"),
      400,
    );
  }
  const impl = getPluginImpl(id);
  const fn = impl?.runtimeInfo;
  if (typeof fn !== "function") {
    return c.json({ success: true, info: {} });
  }
  try {
    const info = await fn.call(impl);
    // 归一化：只放标量，避免把任意对象塞给前端
    const out: Record<string, string | number | boolean> = {};
    if (info && typeof info === "object") {
      for (const [k, v] of Object.entries(info)) {
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
          out[String(k)] = v;
        } else if (v !== null && v !== undefined) {
          out[String(k)] = String(v);
        }
      }
    }
    return c.json({ success: true, info: out });
  } catch (e: any) {
    actionLog.error(`插件 ${id} runtimeInfo 失败: ${e?.message || e}`);
    return c.json(
      apiError(BusinessErrorCode.UPSTREAM_ERROR, e?.message || "errors.plugin.fetchFailed"),
      apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR),
    );
  }
});

// POST /v1/plugins/:id/action  body: { method: "startBind"|"pollBind"|"cancelBind", params?: object }
// 配置页 type:"action" 按钮的统一后端入口:调插件方法 → 归一化 QrPayload → 前端通用
// 扫码弹窗直显(弹窗零编码逻辑,守卫 check-frontend-no-qr.mjs)。
// 门禁三道(缺一即拒,白名单唯一真源 = plugins/qrAction.ts,不另立第二套):
//   ① method 在白名单内(与 sandbox.ts CAP_METHODS.qrLogin 对齐);
//   ② 插件已启用且 manifest.capabilities 声明 "qrLogin"(getEnabledByCapability 枚举);
//   ③ makeImpl 门面上真实存在该方法(插件未实现 → 不暴露)。
// 合规:此端点只触发插件自定义交互,不修改 apiKey/密码,非「鉴权写操作」,
// 无需 invalidateAuthCaches(与 /v1/recommend/refresh 同判)。
app.post("/v1/plugins/:id/action", adminMiddleware, async (c) => {
  const id = c.req.param("id");
  if (!id) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.plugin.idRequired"), 400);
  const body = await c.req.json().catch(() => ({}));
  const method = body?.method;
  if (!isQrActionMethod(method)) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.plugin.badActionMethod", { method: String(method ?? "") }), 400);
  }
  const reg = getEnabledByCapability("qrLogin").find((p) => p.manifest.id === id);
  if (!reg) {
    return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.plugin.noQrLogin"), 400);
  }
  const fn = reg.impl?.[method];
  if (typeof fn !== "function") {
    return c.json(apiError(BusinessErrorCode.UNAVAILABLE, "errors.plugin.noQrMethod", { method }), apiErrorStatus(BusinessErrorCode.UNAVAILABLE));
  }
  const params = typeof body?.params === "object" && body?.params !== null ? body.params : {};
  try {
    const result = await fn(params);
    if (method !== "startBind") return c.json({ success: true, result });
    // startBind:归一化 QrPayload(image 直显 / url|text 生成二维码 data URL / 失败保留 value)
    return c.json({ success: true, ...withImageDataUrl(result) });
  } catch (e: any) {
    // 插件方法抛错 → apiError 透出,不吞
    actionLog.error(`插件 ${id} action ${method} 失败: ${e?.message || e}`);
    return c.json(apiError(BusinessErrorCode.UPSTREAM_ERROR, e?.message || "errors.plugin.fetchFailed"), apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR));
  }
});

// 订阅解析回显(v5.1.15):插件配置弹窗单独展示订阅地址解析到的音源与可用性。
// 与扫码 action 不同,这里不限制 capability 白名单:任何实现 subscription() 的外置插件都能用,
// 但只暴露给管理员,且只回读不写配置。
app.get("/v1/plugins/:id/subscription", adminMiddleware, async (c) => {
  const id = c.req.param("id");
  if (!id) return c.json(apiError(BusinessErrorCode.INVALID_PARAM, "errors.plugin.idRequired"), 400);
  const reg = getEnabledByCapability("stream").find((p: any) => p.manifest?.id === id);
  if (!reg || typeof reg.impl?.subscription !== "function") {
    return c.json(apiError(BusinessErrorCode.NOT_FOUND, "插件不支持订阅回显"), 404);
  }
  try {
    const result = await reg.impl.subscription({});
    // v5.1.16: 前端按可用性分组回显 —— 可用源排前面(名称升序),不可用排后面,
    // 并附 total/usableCount 便于直接显示「共 N 个,可用 M 个」,不再依赖插件文案。
    const rows = Array.isArray((result as any)?.rows) ? [...(result as any).rows] : [];
    rows.sort((a: any, b: any) => {
      const ua = a?.usable === true ? 1 : 0;
      const ub = b?.usable === true ? 1 : 0;
      if (ua !== ub) return ub - ua;
      return String(a?.name || "").localeCompare(String(b?.name || ""));
    });
    const usableCount = rows.filter((r: any) => r?.usable === true).length;
    return c.json({ success: true, result: { ...(result as any), rows, total: rows.length, usableCount } });
  } catch (e: any) {
    return c.json(apiError(BusinessErrorCode.UPSTREAM_ERROR, e?.message || String(e)), apiErrorStatus(BusinessErrorCode.UPSTREAM_ERROR));
  }
});

// 外部音源预探测(播放前):批量检查歌曲是否有可用音源,供播放器在切歌前
// 提前确认下一首可播(含随机播放)。本地歌曲直接 ok(不探测);web 歌曲经
// ensurePlayableStream 探测原源(Range bytes=0-20000,失败自动换源并写回 DB),
// 结果按 songId 内存缓存(playableCache/fallbackCache),短时间内不重复探测。
//   POST /v1/stream/probe  body: { songIds: string[] }(≤MAX_PROBE_BATCH=20)
//   -> { success, results: [{ songId, ok, local?, fallback?, verdict, reason? }] }
//
// `verdict` 为四态(2026-09-11 新增,与预探测调度器同一套 `getCachedPlayability` 判据):
//   playable | unplayable | transient | unknown
// 客户端**只应在 verdict==="unplayable" 时预跳**;transient(网络抖动)/unknown(未探过)
// 必须照常播放,由播放失败兜底。`ok` 字段保留(向后兼容旧客户端)。
}
